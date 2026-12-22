import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { entrypoint, task, Command, isInterrupted } from "@langchain/langgraph";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { AnalysisPostgresResources } from "./postgres.js";
import { createOpenAIRequirementAnalysisModel, runRequirementAnalysisAgent } from "./agent.js";
import { requirementWorkflowSha256 } from "./workflow-version.js";
import {
  MODEL,
  REQUIREMENT_MODEL_TIMEOUT_MS,
  REQUIREMENT_STAGE1_REASONING_EFFORT,
  REQUIREMENT_STAGE2_REASONING_EFFORT,
} from "./config.js";
import { createRequirementEvidenceIndex, type SourceFile } from "./sources.js";
import { createRequirementReview } from "./review.js";
import { resolvePhoenixTraceUrl } from "../observability/phoenix.js";
import type { KnowledgeSearchHit } from "../knowledge/qdrant.js";
import { registerRequirementMaterials } from "./materials.js";

type RequirementAnalysisInput = {
  message: string;
  sources: SourceFile[];
  apiKey: string;
  requestedBy?: string;
  runId?: string;
  resume?: boolean;
  knowledgeScope?: string[];
  knowledgeSearch?: (query: string) => Promise<KnowledgeSearchHit[]>;
  historicalDefectSearch?: (query: string) => Promise<KnowledgeSearchHit[]>;
  project?: { id: string; name: string; boundKnowledgeDocuments: number };
  modelSettings?: {
    model: string;
    stage1ReasoningEffort: "low" | "medium" | "high";
    stage2ReasoningEffort: "low" | "medium" | "high";
  };
};

export class RequirementAnalysisService {
  constructor(private readonly resources: AnalysisPostgresResources) {}

  async start(input: RequirementAnalysisInput) {
    return trace.getTracer("testmesh.requirement-analysis").startActiveSpan("requirement_analysis", async (span) => {
      try {
        const response = await this.run(input);
        span.setAttributes({
          "testmesh.analysis.id": response.analysisId,
          "testmesh.analysis.source_count": input.sources.length,
          "testmesh.analysis.schema_version": response.result.schema_version ?? "v5",
        });
        return response;
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        if (error instanceof Error) span.recordException(error);
        throw error;
      } finally {
        span.end();
      }
    });
  }

  private async run(input: RequirementAnalysisInput) {
    const runId = input.runId ?? randomUUID();
    const identity = createHash("sha256").update(JSON.stringify([input.requestedBy, input.project?.id, runId])).digest("hex");
    const config = { configurable: { thread_id: "ra-compute:" + identity }, durability: "sync" as const };
    const evidenceIndex = createRequirementEvidenceIndex(input.sources);
    const materialRegistry = registerRequirementMaterials(input.sources);
    const evidenceIndexSha256 = createHash("sha256").update(JSON.stringify(evidenceIndex.entries)).digest("hex");
    const settings = {
      model: input.modelSettings?.model ?? MODEL,
      stage1ReasoningEffort: input.modelSettings?.stage1ReasoningEffort ?? REQUIREMENT_STAGE1_REASONING_EFFORT,
      stage2ReasoningEffort: input.modelSettings?.stage2ReasoningEffort ?? REQUIREMENT_STAGE2_REASONING_EFFORT,
      timeout: REQUIREMENT_MODEL_TIMEOUT_MS,
      streaming: true,
    } as const;
    const manifest = {
      runId,
      workflowSha256: requirementWorkflowSha256,
      settings,
      task: input.message,
      knowledgeScope: input.knowledgeScope ?? [],
      evidenceIndexSha256,
      materialRegistry,
      documents: input.sources.map(({ id, name, mimeType, scope, origin, parser, parsed, buffer, visualImages }) => ({
        id,
        name,
        mimeType,
        scope,
        origin,
        parser,
        schemaVersion: parsed?.schemaVersion,
        visualImageCount: visualImages?.length ?? 0,
        sha256: createHash("sha256").update(buffer).digest("hex"),
      })),
    };
    const fingerprint = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    trace.getActiveSpan()?.setAttributes({
      "testmesh.run.id": runId,
      "testmesh.workflow.sha256": requirementWorkflowSha256,
      "testmesh.input.sha256": fingerprint,
    });
    const lock = new pg.Client(this.resources.pool.options);
    await lock.connect();
    try {
      const acquired = await lock.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [config.configurable.thread_id]);
      if (!acquired.rows[0].ok) throw new Error("本次分析仍在执行，请稍后查看。");
      const graph = entrypoint({ name: "requirement_computation_v5", checkpointer: this.resources.checkpointer }, async (seed: { fingerprint: string; taskId: string; manifest: typeof manifest }) => {
        if (seed.fingerprint !== fingerprint) throw new Error("材料、知识绑定或运行配置已变化，请新建分析。");
        const result = await this.compute(input, evidenceIndex, seed.taskId, seed.manifest);
        return { ...result, fingerprint, taskId: seed.taskId, model: seed.manifest.settings.model };
      });
      const existing = await this.resources.checkpointer.getTuple(config);
      if (Boolean(existing) !== Boolean(input.resume)) {
        throw new Error(existing ? "该运行已存在，请使用恢复操作。" : "没有匹配当前账号、项目和运行编号的检查点。");
      }
      const state = existing ? await graph.getState(config) : undefined;
      const output = state && !state.next.length
        ? state.values
        : await graph.invoke(existing ? null : { fingerprint, taskId: randomUUID(), manifest }, config);
      if (!output || !("candidate" in output) || output.fingerprint !== fingerprint) {
        throw new Error("检查点与本次输入不一致，请核对材料及配置。");
      }
      return await this.publish(input, output);
    } finally {
      await lock.end();
    }
  }

  private async compute(
    input: RequirementAnalysisInput,
    evidenceIndex: ReturnType<typeof createRequirementEvidenceIndex>,
    taskId: string,
    manifest: {
      runId: string;
      settings: {
        model: string;
        stage1ReasoningEffort: "low" | "medium" | "high";
        stage2ReasoningEffort: "low" | "medium" | "high";
        timeout: number;
        streaming: boolean;
      };
    },
  ) {
    const checkpoint = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      try {
        return await task(name, work)();
      } catch (cause) {
        throw new Error(`需求分析步骤 ${name} 失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
    };
    const stage1Model = createOpenAIRequirementAnalysisModel(input.apiKey, {
      model: manifest.settings.model,
      reasoningEffort: manifest.settings.stage1ReasoningEffort,
      timeout: manifest.settings.timeout,
      streaming: manifest.settings.streaming,
    });
    const stage2Model = createOpenAIRequirementAnalysisModel(input.apiKey, {
      model: manifest.settings.model,
      reasoningEffort: manifest.settings.stage2ReasoningEffort,
      timeout: manifest.settings.timeout,
      streaming: manifest.settings.streaming,
    });
    const candidate = await runRequirementAnalysisAgent({
      ...input,
      runId: manifest.runId,
      evidenceIndex,
      taskId,
      model: stage1Model,
      projectionModel: stage2Model,
      checkpoint,
    });
    return {
      candidate,
      usage: candidate.usage,
      result: candidate.result,
      runtimeEvidence: candidate.runtimeEvidence,
    };
  }

  private async publish(
    input: RequirementAnalysisInput,
    output: Awaited<ReturnType<RequirementAnalysisService["compute"]>> & { taskId: string; model?: string },
  ) {
    const { candidate, usage, runtimeEvidence, result, taskId } = output;
    const analysis = await this.resources.requirementAnalysisStore.findAnalysisByTask(taskId)
      ?? await this.resources.requirementAnalysisStore.saveAnalysis({
        taskId,
        artifactId: randomUUID(),
        document: result,
        model: output.model ?? input.modelSettings?.model ?? MODEL,
        sources: input.sources,
        trace: candidate.observability,
        runtimeEvidence,
      });
    await this.resources.promptPackageStore.save({
      taskId,
      artifactType: "requirement_analysis",
      artifactId: analysis.id,
      snapshot: candidate.promptPackage,
    });
    const review = createRequirementReview(this.resources.checkpointer, this.resources.requirementAnalysisStore);
    const reviewConfig = { configurable: { thread_id: taskId } };
    const reviewState = await review.getState(reviewConfig);
    if (!reviewState.createdAt || (reviewState.next.length && !reviewState.tasks.some((step) => step.interrupts?.length))) {
      const paused = await review.invoke(reviewState.createdAt ? null : analysis.id, reviewConfig);
      if (!isInterrupted(paused)) throw new Error("需求分析没有停在人工评审恢复点");
    }
    return {
      ...candidate,
      usage,
      result,
      runtimeEvidence,
      analysisId: analysis.id,
      observability: candidate.observability ? {
        ...candidate.observability,
        traceUrl: await resolvePhoenixTraceUrl(candidate.observability),
      } : undefined,
    };
  }

  async createBaselineAndResume(analysisId: string, input: {
    prdRevision: string;
    approvedBy: string;
    previousBaselineId: string | null;
    prdFilename: string;
    prdFile: Buffer;
  }) {
    const store = this.resources.requirementAnalysisStore;
    const analysis = await store.getAnalysis(analysisId);
    const config = { configurable: { thread_id: analysis.record.taskId } };
    const review = createRequirementReview(this.resources.checkpointer, store);
    const state = await review.getState(config);
    if (!state.createdAt) {
      throw new Error("缺少官方评审检查点，请先执行 Harness 数据迁移；不会回退到旧 Harness");
    }
    const existing = (await store.listBaselines()).find((item) => item.analysisId === analysisId);
    if (existing && (
      existing.prdSha256 !== createHash("sha256").update(input.prdFile).digest("hex") ||
      existing.prdRevision !== input.prdRevision.trim() || existing.approvedBy !== input.approvedBy.trim() ||
      existing.previousBaselineId !== input.previousBaselineId || existing.prdFilename !== input.prdFilename
    )) throw new Error("已有不可覆盖的需求基线，本次提交与原批准内容不一致");
    if (state.next.length === 0) {
      if (!existing) throw new Error("评审检查点已结束，但没有对应的既有基线");
      return existing;
    }
    const baseline = existing ?? await store.createBaseline(analysisId, input);
    const completed = await review.invoke(new Command({ resume: baseline.id }), config);
    if (isInterrupted(completed) || completed.id !== baseline.id) {
      throw new Error("需求基线已保存，但官方评审检查点尚未完成，可重新提交相同批准内容恢复");
    }
    return baseline;
  }
}
