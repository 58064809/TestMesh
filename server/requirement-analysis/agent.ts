import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage, SystemMessage, isAIMessage, isToolMessage } from "@langchain/core/messages";
import { createChatModel, extractModelName } from "../llm/model-factory.js";
import {
  hashEvidenceContent,
  knowledgeSnapshotEntry,
  storedKnowledgeEntry,
  selectBalancedKnowledgeHits,
  type FrozenKnowledgeEvidence,
} from "./retrieval.js";
import { createMiddleware, MiddlewareError, tool } from "langchain";
import { z } from "zod";
import { traceAgent } from "@arizeai/phoenix-otel";
import { CompositeBackend, createDeepAgent, FilesystemBackend, StateBackend } from "deepagents";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import {
  MAX_OUTPUT_TOKENS,
  MODEL,
  REQUIREMENT_STAGE1_REASONING_EFFORT,
  REQUIREMENT_STAGE2_REASONING_EFFORT,
} from "./config.js";
import {
  createV5ProjectionSchema,
  type RequirementAnalysis,
  type V5Projection,
} from "./schema.js";
import { REQUIREMENT_PROJECTION_INSTRUCTIONS } from "./prompt.js";
import { selectRequirementAnalysisSkills, type SkillActivationDecision } from "./skill-selection.js";
import {
  MAX_FILES,
  buildMultimodalRequirementContent,
  createRequirementEvidenceIndex,
  type SourceFile,
} from "./sources.js";
import { collectRequirementContracts } from "./contracts.js";
import { registerRequirementMaterials } from "./materials.js";
import {
  RequirementAnalysisValidationError,
  bindV5Projection,
  validateRequirementAnalysis,
} from "./validation.js";
import { currentPhoenixTraceReference, type PhoenixTraceReference } from "../observability/phoenix.js";
import {
  buildBasePromptOnlyExperimentPackage,
  buildPromptPackage,
  promptPackageMetadata,
  type PromptPackageSnapshot,
} from "../prompt-engineering/registry.js";
import type { KnowledgeSearchHit } from "../knowledge/qdrant.js";
import type { RequirementRuntimeEvidence, ToolExecutionEvidence } from "./execution-evidence.js";
import { PROMPT_RULES } from "../prompt-engineering/rules.js";
import { requirementWorkflowSha256 } from "./workflow-version.js";
import "./harness-profile.js";

const SKILL_ROOT = fileURLToPath(new URL("./skills/", import.meta.url));

export interface RequirementAnalysisAgentResult {
  taskId: string;
  result: RequirementAnalysis;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  skillActivations: SkillActivationDecision[];
  promptPackage: PromptPackageSnapshot;
  observability?: PhoenixTraceReference;
  runtimeEvidence: RequirementRuntimeEvidence;
}

export function createOpenAIRequirementAnalysisModel(
  apiKey: string,
  options: {
    model?: string;
    timeout?: number;
    maxTokens?: number;
    reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
    streaming?: boolean;
  } = {},
): BaseChatModel {
  return createChatModel({
    apiKey,
    model: options.model ?? MODEL,
    maxTokens: options.maxTokens ?? MAX_OUTPUT_TOKENS,
    timeout: options.timeout,
    reasoningEffort: options.reasoningEffort ?? REQUIREMENT_STAGE1_REASONING_EFFORT,
    streaming: options.streaming ?? false,
  });
}

function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object" || !("content" in message)) return "";
  const content = (message as { content: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === "string" ? block : block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : ""))
      .join("");
  }
  return "";
}

function readUsage(message: unknown): { inputTokens: number; outputTokens: number; totalTokens: number } {
  if (!message || !isAIMessage(message as never) || !(message as { usage_metadata?: unknown }).usage_metadata) {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  }
  const usage = (message as { usage_metadata: { input_tokens?: number; output_tokens?: number; total_tokens?: number } }).usage_metadata;
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    totalTokens: usage.total_tokens ?? 0,
  };
}

function readSkillPathArg(argsJson: string): string | undefined {
  try {
    const parsed = JSON.parse(argsJson) as { file_path?: string; path?: string };
    return parsed.file_path ?? parsed.path;
  } catch {
    return undefined;
  }
}

async function runRequirementAnalysisAgentImpl(input: {
  taskId?: string;
  runId?: string;
  message: string;
  sources: SourceFile[];
  model: BaseChatModel;
  projectionModel?: BaseChatModel;
  modelSettings?: { stage1ReasoningEffort: string; stage2ReasoningEffort: string };
  requestedBy?: string;
  checkpointer?: BaseCheckpointSaver;
  evidenceIndex?: ReturnType<typeof createRequirementEvidenceIndex>;
  promptExperimentVariant?: "candidate" | "baseline-pre-pe01";
  knowledgeSearch?: (query: string) => Promise<KnowledgeSearchHit[]>;
  historicalDefectSearch?: (query: string) => Promise<KnowledgeSearchHit[]>;
  project?: { id: string; name: string; boundKnowledgeDocuments: number };
  checkpoint?: <T>(name: string, work: () => Promise<T>) => Promise<T>;
}): Promise<RequirementAnalysisAgentResult> {
  if (input.sources.length === 0) throw new Error("至少需要上传一个 PRD、文档或图片来源");
  if (input.sources.filter((file) => file.origin?.provider !== "project_knowledge").length > MAX_FILES) {
    throw new Error(`单次最多上传 ${MAX_FILES} 个文件`);
  }

  const runStartedAt = new Date();
  const taskId = input.taskId ?? randomUUID();
  const observability = currentPhoenixTraceReference();
  const evidence = input.evidenceIndex ?? createRequirementEvidenceIndex(input.sources);
  if (!evidence.entries.length) throw new RequirementAnalysisValidationError("上传资料没有可引用的原文段落或文档元素");

  const evidenceIndexSha256 = createHash("sha256").update(JSON.stringify(evidence.entries)).digest("hex");
  const materialRegistry = registerRequirementMaterials(input.sources);
  const contracts = collectRequirementContracts(input.sources);
  const skillActivations = selectRequirementAnalysisSkills(input.sources);
  const promptPackage = input.promptExperimentVariant === "baseline-pre-pe01"
    ? buildBasePromptOnlyExperimentPackage({
      stage: "requirement_analysis",
      skillRoot: SKILL_ROOT,
      skillActivations,
    })
    : buildPromptPackage({
      stage: "requirement_analysis",
      skillRoot: SKILL_ROOT,
      skillActivations,
    });

  const skills = skillActivations.filter((item) => item.applicable).map((item) => `/skills/${item.skill_id}/`);
  const selectedSkills = promptPackage.snapshot.skills.map(({ id, version, reason, description, sha256 }) => ({
    id,
    version,
    reason,
    description,
    sha256,
    content: readFileSync(join(SKILL_ROOT, id, "SKILL.md"), "utf8"),
  }));
  const skillBodies = new Map(selectedSkills.map(({ id, content }) => [
    id,
    content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim(),
  ]));
  const hasRag = Boolean(input.knowledgeSearch || input.historicalDefectSearch);
  const stage = input.checkpoint ?? (<T>(_name: string, work: () => Promise<T>) => work());

  // Stage 1: Unconstrained Deep Expert Multimodal Analysis (Deep Agents createDeepAgent)
  const stage1Output = await stage("stage1_expert_analysis", async () => {
    let frozenSnapshot: FrozenKnowledgeEvidence[] = [];
    const retrievalQueries: Array<{ query: string; candidateCount: number; returnedChunkIds: string[] }> = [];
    const skillModelInput: Record<string, { catalogMetadata: boolean; instructionBody: boolean }> = {};
    let knowledgeSearchAttempted = false;
    const knowledgeTool = hasRag ? tool(async ({ queries }) => {
      if (knowledgeSearchAttempted) throw new RequirementAnalysisValidationError("项目知识只允许一次批量检索，请合并查询词");
      knowledgeSearchAttempted = true;
      const regularPoolHits: KnowledgeSearchHit[] = [];
      const historicalPoolHits: KnowledgeSearchHit[] = [];
      for (const query of queries) {
        const [kbHits, defectHits] = await Promise.all([
          input.knowledgeSearch ? input.knowledgeSearch(query) : Promise.resolve([]),
          input.historicalDefectSearch ? input.historicalDefectSearch(query) : Promise.resolve([]),
        ]);
        regularPoolHits.push(...kbHits);
        historicalPoolHits.push(...defectHits);
        const combined = [...kbHits, ...defectHits];
        retrievalQueries.push({
          query,
          candidateCount: combined.length,
          returnedChunkIds: combined.map((hit) => hit.chunkId),
        });
      }
      frozenSnapshot = selectBalancedKnowledgeHits({
        regularHits: regularPoolHits,
        historicalHits: historicalPoolHits,
      }).map((hit, index) => ({
        ...hit, ref: `K${index + 1}`, rank: index + 1, contentHash: hashEvidenceContent(hit.text),
      }));
      return JSON.stringify(frozenSnapshot.map(knowledgeSnapshotEntry));
    }, {
      name: "search_project_knowledge",
      description: "按本次需求涉及的具体业务实体、接口、状态或流程，一次性传入 1-4 个精准查询词，检索项目存量系统规则、架构契约与历史缺陷复盘，用于发现与存量系统的冲突及历史事故重演风险。",
      schema: z.object({ queries: z.array(z.string().min(2)).min(1).max(4) }),
    }) : undefined;

    const extraInstructions: string[] = [];
    if (skills.length > 0) {
      extraInstructions.push(`已装配本轮高信号专项 Skill（${skills.join("、")}）。请先调用 read_file 读取对应 SKILL.md，再输出最终专家分析报告。`);
    }
    if (knowledgeTool) {
      extraInstructions.push("项目已绑定存量系统知识与历史缺陷库。请完整阅读本次资料后，基于核心业务实体、接口与关键流程，单次调用 search_project_knowledge 传入 2-4 个精准查询词，重点排查“与存量系统规则/契约冲突”和“历史线上故障重演风险”，引用时标明 [K#] 与 chunkId。注意：历史缺陷/事故复盘证据仅用于风险推导与防复发预警，不得未经核验直接当成现行需求事实。如同时需读取专项 Skill，请在同一轮并行调用工具。");
    } else {
      extraInstructions.push("当前项目未绑定已索引的项目知识库，不得声称检索过历史需求或历史缺陷。");
    }

    const multimodal = buildMultimodalRequirementContent(input.message, input.sources, evidence, {
      includeImages: true,
      extraText: extraInstructions.join("\n"),
    });

    // Do NOT attach PostgresSaver checkpointer to the Stage 1 multimodal thread so
    // megabytes of high-detail base64 PNGs are never serialized into deepagents_checkpoint.
    // Stage 1 output text + metadata are checkpointed cleanly by the outer LangGraph task().
    const agent = createDeepAgent({
      name: "requirement_analysis",
      model: input.model,
      backend: new CompositeBackend(new StateBackend(), {
        "/skills/": new FilesystemBackend({ rootDir: SKILL_ROOT, virtualMode: true }),
      }),
      skills,
      permissions: [
        ...skills.map((skill) => ({ operations: ["read" as const], paths: [`${skill}**`] })),
        { operations: ["read" as const, "write" as const], paths: ["/**"], mode: "deny" as const },
      ],
      tools: knowledgeTool ? [knowledgeTool] : [],
      systemPrompt: promptPackage.systemPrompt,
      middleware: [createMiddleware({
        name: "RequirementSkillObservation",
        wrapModelCall: (request, handler) => {
          // Deep Agents can turn tool errors into messages. Do not continue with an empty or partial snapshot.
          const failed = request.messages.find((message) => isToolMessage(message)
            && message.name === "search_project_knowledge" && message.status === "error");
          if (failed) throw new RequirementAnalysisValidationError(`项目知识检索失败：${extractMessageText(failed)}`);
          const normalizeNewlines = (value: string) => value.replace(/\r\n/g, "\n");
          const systemText = normalizeNewlines(request.systemMessage.text);
          const messagesText = normalizeNewlines(
            (request.messages ?? []).map((message) => extractMessageText(message)).join("\n"),
          );
          const modelInputText = `${systemText}\n${messagesText}`;
          for (const [id, body] of skillBodies) {
            const normalizedBody = normalizeNewlines(body);
            const prev = skillModelInput[id];
            skillModelInput[id] = {
              catalogMetadata: Boolean(prev?.catalogMetadata
                || (systemText.includes(`- **${id}**:`) && systemText.includes(`/skills/${id}/SKILL.md`))),
              instructionBody: Boolean(prev?.instructionBody || (normalizedBody && modelInputText.includes(normalizedBody))),
            };
          }
          return handler(request);
        },
      })],
    });

    const startedAt = Date.now();
    const response = await agent.invoke({
      messages: [new HumanMessage({ contentBlocks: multimodal.contentBlocks as never })],
    }, {
      metadata: {
        requested_by: input.requestedBy ?? "local-user",
        "testmesh.stage": "requirement_analysis_v5_stage1",
        ...promptPackageMetadata(promptPackage.snapshot),
      },
    }).catch((error: unknown) => {
      let cause = error;
      while (cause instanceof MiddlewareError && cause.cause) cause = cause.cause;
      if (cause instanceof RequirementAnalysisValidationError) throw cause;
      throw error;
    });
    const completedAt = Date.now();

    const aiMessages = response.messages.filter(isAIMessage);
    const reportMarkdown = extractMessageText(aiMessages[aiMessages.length - 1]).trim();
    if (!reportMarkdown) {
      throw new RequirementAnalysisValidationError("需求分析 Stage 1 未返回有效的专家分析报告");
    }

    const usage = aiMessages.reduce((total, message) => {
      const current = readUsage(message);
      return {
        inputTokens: total.inputTokens + current.inputTokens,
        outputTokens: total.outputTokens + current.outputTokens,
        totalTokens: total.totalTokens + current.totalTokens,
      };
    }, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });

    const callArguments = new Map<string, { name: string; arguments: string }>();
    for (const message of aiMessages) {
      for (const call of message.tool_calls ?? []) {
        callArguments.set(call.id ?? "", { name: call.name, arguments: JSON.stringify(call.args ?? {}) });
      }
    }
    const toolExecutions: ToolExecutionEvidence[] = response.messages.filter(isToolMessage).map((message) => {
      const call = callArguments.get(message.tool_call_id);
      const output = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
      return {
        name: message.name || call?.name || "unknown_tool",
        callId: message.tool_call_id,
        status: message.status === "error" ? "error" : "success",
        arguments: call?.arguments ?? "{}",
        outputPreview: output.slice(0, 500),
      };
    });

    return {
      reportMarkdown,
      usage,
      callCount: aiMessages.length,
      startedAt,
      completedAt,
      toolExecutions,
      skillModelInput,
      knowledgeSearchAttempted,
      retrievalQueries,
      retrievedHits: frozenSnapshot,
      imageEvidenceNumbers: multimodal.imageEvidenceNumbers,
      attachedImages: multimodal.attachedImages,
    };
  });

  // Stage 2: Single Structured Projection + Lightweight Counter-Verification
  const projectionSchema = createV5ProjectionSchema(evidence.entries.length);
  const responseSchemaSha256 = createHash("sha256").update(JSON.stringify(z.toJSONSchema(projectionSchema))).digest("hex");

  const stage2Output = await stage("stage2_projection_verification", async () => {
    const startedAt = Date.now();
    const textOnly = buildMultimodalRequirementContent(
      "以下是完整原文的确定性证据索引（仅文本摘录，供反证与编号锚定）。",
      input.sources,
      evidence,
      { includeImages: false },
    );
    const knowledgeBlock = stage1Output.retrievedHits.length > 0
      ? `本次冻结的项目知识库检索证据快照（与 Stage 1 严格同源，严禁引用快照外的 chunkId）：\n${JSON.stringify(stage1Output.retrievedHits.map(knowledgeSnapshotEntry))}`
      : "本次无项目知识检索命中，所有 knowledge_refs 必须为空数组。";
    const projectionModel = input.projectionModel ?? input.model;
    const reply = await projectionModel
      .withStructuredOutput(projectionSchema, { name: "requirement_analysis_v5_projection", includeRaw: true })
      .invoke([
        new SystemMessage(REQUIREMENT_PROJECTION_INSTRUCTIONS),
        new HumanMessage({
          contentBlocks: [
            ...textOnly.contentBlocks,
            { type: "text", text: knowledgeBlock },
            {
              type: "text",
              text: `image_evidence_numbers（涉及图像/页图原图，严禁因纯文本未出现而误判已回答或删除）：${JSON.stringify(stage1Output.imageEvidenceNumbers)}`,
            },
            { type: "text", text: `=== Stage 1 专家分析报告 ===\n\n${stage1Output.reportMarkdown}` },
          ] as never,
        }),
      ], {
        metadata: {
          requested_by: input.requestedBy ?? "local-user",
          "testmesh.stage": "requirement_analysis_v5_stage2",
          ...promptPackageMetadata(promptPackage.snapshot),
        },
      });
    const completedAt = Date.now();
    let projected: V5Projection;
    try {
      projected = projectionSchema.parse(reply.parsed);
    } catch (error) {
      throw new RequirementAnalysisValidationError(
        error instanceof Error ? `结构化投影契约校验失败：${error.message}` : "结构化投影契约校验失败",
      );
    }
    return {
      projected,
      usage: readUsage(reply.raw),
      startedAt,
      completedAt,
    };
  });

  // Stage 3: Pure Deterministic Guardrails & Citation Binding (0 LLM calls)
  const stage3StartedAt = Date.now();
  const retrievedMap = new Map(stage1Output.retrievedHits.map((hit) => [hit.chunkId, hit]));
  let bound: ReturnType<typeof bindV5Projection>;
  try {
    bound = bindV5Projection({
      projected: stage2Output.projected,
      reportMarkdown: stage1Output.reportMarkdown,
      evidence,
      files: input.sources,
      contracts,
      retrievedKnowledge: retrievedMap,
      imageEvidenceNumbers: stage1Output.imageEvidenceNumbers,
    });
    validateRequirementAnalysis(bound.document, input.sources, evidence);
  } catch (error) {
    throw new RequirementAnalysisValidationError(
      error instanceof Error ? error.message : "结构与原文证据校验失败",
    );
  }
  const stage3CompletedAt = Date.now();

  const totalUsage = {
    inputTokens: stage1Output.usage.inputTokens + stage2Output.usage.inputTokens,
    outputTokens: stage1Output.usage.outputTokens + stage2Output.usage.outputTokens,
    totalTokens: stage1Output.usage.totalTokens + stage2Output.usage.totalTokens,
  };
  const totalCalls = stage1Output.callCount + 1;

  const feishu = input.sources.find((source) => source.origin?.provider === "feishu_mcp");
  const sourceMode = feishu
    ? (feishu.origin?.mode === "simulated" ? "feishu_mcp_simulated" as const : "feishu_mcp_live" as const)
    : "manual_upload" as const;

  const skillEvidence = selectedSkills.map(({ id }) => {
    const loadCalls = stage1Output.toolExecutions.filter((execution) =>
      execution.name === "read_file"
      && execution.status === "success"
      && readSkillPathArg(execution.arguments) === `/skills/${id}/SKILL.md`
      && !/^(?:error|file not found|permission denied)\b/i.test(execution.outputPreview));
    return {
      skillId: id,
      mounted: skills.includes(`/skills/${id}/`),
      modelInput: stage1Output.skillModelInput[id],
      loaded: loadCalls.length > 0,
      loadCallIds: loadCalls.map((execution) => execution.callId),
      applicationEvidence: loadCalls.length > 0 ? "recorded" as const : "not_recorded" as const,
      note: loadCalls.length > 0
        ? "已通过 read_file 成功加载专项 Skill 并在 Stage 1 专家分析中生效。"
        : "模型未调用 read_file 读取该 Skill，目录元数据已提供。",
    };
  });

  const passedRuleEvidence: Record<string, string> = {
    "evidence-grounding": "全部引用编号、原文摘录与项目知识片段已通过 Stage 3 确定性校验。",
    "stage-boundary": "结构化结果已通过 requirement-analysis/v5 阶段 Schema 校验。",
  };
  const ruleEvaluations = promptPackage.snapshot.rules.map(({ id }) => ({
    ruleId: id,
    compiled: true,
    evaluation: (passedRuleEvidence[id] ? "passed" : "not_observed") as "passed" | "not_observed",
    evidence: passedRuleEvidence[id] ?? "规则已编译进 System Prompt。",
  }));

  const ragState = !hasRag
    ? "not_configured" as const
    : !stage1Output.knowledgeSearchAttempted
      ? "configured_not_retrieved" as const
      : stage1Output.retrievedHits.length === 0
        ? "retrieved_no_result" as const
        : bound.citedKnowledgeIds.length > 0
          ? "cited" as const
          : "retrieved_result" as const;

  const runtimeEvidence: RequirementRuntimeEvidence = {
    sourceMode,
    project: input.project,
    promptPackageSha256: promptPackage.snapshot.packageSha256,
    promptVersion: promptPackage.snapshot.promptVersion,
    outputSchema: promptPackage.snapshot.outputSchema,
    responseSchemaSha256,
    evidenceIndexSha256,
    workflowSha256: requirementWorkflowSha256,
    reasoningEffort: {
      stage1: input.modelSettings?.stage1ReasoningEffort ?? REQUIREMENT_STAGE1_REASONING_EFFORT,
      stage2: input.modelSettings?.stage2ReasoningEffort ?? REQUIREMENT_STAGE2_REASONING_EFFORT,
    },
    runId: input.runId,
    materialRegistry,
    rules: promptPackage.snapshot.rules.map(({ id, version, severity, sha256 }) => {
      const definition = PROMPT_RULES.find((item) => item.id === id);
      return {
        id, version, severity, sha256,
        title: definition?.title, content: definition?.content, source: definition?.source, appliesTo: definition?.appliesTo,
      };
    }),
    selectedSkills,
    inputAssets: input.sources.map((source) => ({
      sourceFileId: source.id,
      filename: source.name,
      mimeType: source.mimeType,
      scope: source.scope,
      byteSize: source.buffer.byteLength,
      sha256: createHash("sha256").update(source.buffer).digest("hex"),
      provider: source.origin?.provider ?? "manual_upload",
      mode: source.origin?.mode ?? "live",
      revision: source.origin?.revision,
      externalId: source.origin?.externalId,
      materialRole: source.origin?.materialRole,
      materialPriority: source.origin?.materialPriority,
    })),
    llm: {
      model: extractModelName(input.model, MODEL),
      callCount: totalCalls,
      inputTokens: totalUsage.inputTokens,
      outputTokens: totalUsage.outputTokens,
      totalTokens: totalUsage.totalTokens,
      durationMs: stage3CompletedAt - runStartedAt.getTime(),
    },
    skillEvidence,
    ruleEvaluations,
    filteredAnswered: bound.filteredAnswered,
    multimodal: {
      attachedImagesCount: stage1Output.attachedImages.length,
      imageEvidenceNumbers: stage1Output.imageEvidenceNumbers,
      citedImageEvidence: bound.citedImageEvidence,
      attachedImages: stage1Output.attachedImages,
    },
    stageTimings: {
      stage1Ms: stage1Output.completedAt - stage1Output.startedAt,
      stage2Ms: stage2Output.completedAt - stage2Output.startedAt,
      stage3Ms: stage3CompletedAt - stage3StartedAt,
    },
    ...(bound.warnings.length ? { validationWarnings: bound.warnings } : {}),
    workflow: [
      {
        node: "stage1_expert_analysis",
        label: "专家多模态深度分析",
        status: "completed",
        startedAt: new Date(stage1Output.startedAt).toISOString(),
        completedAt: new Date(stage1Output.completedAt).toISOString(),
        durationMs: stage1Output.completedAt - stage1Output.startedAt,
        detail: `调用 ${stage1Output.callCount} 次，附带 ${stage1Output.attachedImages.length} 张高清视觉图，工具执行 ${stage1Output.toolExecutions.length} 次，消耗 ${stage1Output.usage.totalTokens} tokens。`,
      },
      {
        node: "stage2_projection_verification",
        label: "结构化投影与轻量反证",
        status: "completed",
        startedAt: new Date(stage2Output.startedAt).toISOString(),
        completedAt: new Date(stage2Output.completedAt).toISOString(),
        durationMs: stage2Output.completedAt - stage2Output.startedAt,
        detail: `提炼 ${bound.document.features.length} 项能力、${bound.document.open_questions.length} 项待决策/风险条目，过滤 ${bound.filteredAnswered.length} 条原文已回答项，消耗 ${stage2Output.usage.totalTokens} tokens。`,
      },
      {
        node: "stage3_deterministic_guardrails",
        label: "确定性引用与契约校验",
        status: "completed",
        startedAt: new Date(stage3StartedAt).toISOString(),
        completedAt: new Date(stage3CompletedAt).toISOString(),
        durationMs: stage3CompletedAt - stage3StartedAt,
        detail: `绑定 ${bound.document.sources.length} 处原文证据（含 ${bound.citedImageEvidence.length} 处图元引用）与 ${bound.citedKnowledgeIds.length} 条项目知识快照，确定性校验通过。`,
      },
      {
        node: "human_review",
        label: "决策优先人工评审",
        status: "waiting_review",
        startedAt: new Date(stage3CompletedAt).toISOString(),
        detail: "专家报告与结构化候选资产已就绪；请聚焦待决策问题与风险完成人工拍板后冻结需求基线。",
      },
    ],
    availableTools: [
      ...(skills.length ? ["read_file"] : []),
      ...(hasRag ? ["search_project_knowledge"] : []),
    ],
    toolExecutions: stage1Output.toolExecutions,
    knowledgeEvidence: stage1Output.retrievedHits.map(storedKnowledgeEntry),
    rag: {
      enabled: hasRag,
      retrievalAttempted: stage1Output.knowledgeSearchAttempted,
      state: ragState,
      queries: stage1Output.retrievalQueries,
      returnedToAgentChunkIds: stage1Output.retrievedHits.map((hit) => hit.chunkId),
      citedChunkIds: bound.citedKnowledgeIds,
      reason: !hasRag
        ? "当前项目未绑定已索引的项目知识库"
        : !stage1Output.knowledgeSearchAttempted
          ? "项目知识库已装配，但模型判断本轮无需检索"
          : bound.citedKnowledgeIds.length > 0
            ? `精准检索命中 ${stage1Output.retrievedHits.length} 条知识，已引用 ${bound.citedKnowledgeIds.length} 条作为冲突/历史风险依据`
            : stage1Output.retrievedHits.length > 0
              ? `精准检索命中 ${stage1Output.retrievedHits.length} 条知识，本轮未发现直接冲突`
              : "已按业务实体发起检索，未命中相关项目知识",
    },
  };

  return {
    taskId,
    result: bound.document,
    usage: totalUsage,
    skillActivations,
    promptPackage: promptPackage.snapshot,
    observability,
    runtimeEvidence,
  };
}

export const runRequirementAnalysisAgent = traceAgent(runRequirementAnalysisAgentImpl, {
  name: "testmesh.requirement_analysis",
  processInput: (input: Parameters<typeof runRequirementAnalysisAgentImpl>[0]) => ({
    "testmesh.task.id": input.taskId ?? "generated",
    "testmesh.requested_by": input.requestedBy ?? "local-user",
    "testmesh.source.count": input.sources.length,
    "testmesh.source.ids": input.sources.map((source) => source.id),
    "testmesh.prompt.experiment_variant": input.promptExperimentVariant ?? "candidate",
  }),
  processOutput: (output) => ({
    "testmesh.task.id": output.taskId,
    "testmesh.feature.count": output.result.features.length,
    "testmesh.requirement.count": output.result.requirements.length,
    "testmesh.open_question.count": output.result.open_questions.length,
    "testmesh.prompt.package_sha256": output.promptPackage.packageSha256,
    "testmesh.tool.execution_count": output.runtimeEvidence.toolExecutions.length,
    "testmesh.rag.hit_count": output.runtimeEvidence.knowledgeEvidence.length,
    "llm.token_count.total": output.usage.totalTokens,
  }),
});
