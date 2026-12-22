import type express from "express";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { createSources, normalizeUploadFilename } from "../analysis.js";
import { REQUIREMENT_ANALYSIS_TASK } from "../requirement-analysis/prompt.js";
import { parseAnalysisSources } from "../document-parsing/parse-sources.js";
import { projectRetrievalScope } from "../requirement-analysis/retrieval.js";
import { resolvePhoenixTraceUrl } from "../observability/phoenix.js";
import { resolveEffectiveModelSettings } from "../system-settings/store.js";
import { resolveModelApiKey } from "../llm/model-factory.js";
import { ensureProjectAccess, listAccessibleProjectIds, requireRole } from "../access-control/auth.js";
import { StaleAssetRevisionError } from "../access-control/content-revision.js";
import { projectKnowledgeDate } from "../project-config/schema.js";
import {
  RequirementReviewAdjudicationApproveSchema,
  RequirementReviewAdjudicationSaveSchema,
  RequirementReviewBenchmarkApproveSchema,
  RequirementReviewEvaluationCreateSchema,
} from "../prompt-engineering/requirement-review-adjudication-store.js";
import { PROJECT_APPROVER_ROLES, PROJECT_WRITE_ROLES, type ServerRouteContext } from "./context.js";

const AnalysisReviewInputSchema = z.object({
  status: z.enum(["accepted", "rejected", "merged", "clarify"]),
  reviewer: z.string().default(""),
  reason: z.string().default(""),
  issueType: z.union([z.enum(["missing", "ambiguity", "conflict"]), z.literal("")]).default(""),
  mergeInto: z.string().default(""),
  decision: z.string().default(""),
  decisionBy: z.string().default(""),
  prdRevision: z.string().default(""),
  verificationPlan: z.string().default(""),
  amendment: z.object({
    description: z.string().trim().min(1),
    sourceRefs: z.array(z.string().min(1)),
  }).strict().optional(),
}).strict();

export function registerRequirementAnalysisRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    accessControlStore,
    systemSettingsStore,
    projectConfigStore,
    knowledgeStore,
    knowledgeService,
    documentParser,
    requirementAnalysisStore,
    requirementAnalysisService,
    simulatedFeishuConnector,
    requirementReviewAdjudicationStore,
    upload,
    baselineUpload,
    maxUploadFilesHardLimit: MAX_UPLOAD_FILES_HARD_LIMIT,
  } = ctx;

  async function loadRequirementProjectContext(projectId: string, uploaded: ReturnType<typeof createSources>) {
    const [project, bindings, authoritySources, referenceSources, systemSettings] = await Promise.all([
      projectConfigStore.getProject(projectId), projectConfigStore.listKnowledgeBindings(projectId),
      projectConfigStore.listActiveKnowledgeSources(projectId, projectKnowledgeDate()),
      projectConfigStore.listReferenceKnowledgeSources(projectId),
      systemSettingsStore.getSettings(),
    ]);
    const modelSettings = resolveEffectiveModelSettings(systemSettings, project.modelOverride);
    const { apiKey } = resolveModelApiKey(modelSettings.model);
    const active = new Map(authoritySources.map((source) => [source.documentId, source.authority]));
    const policySources = createSources([], authoritySources.map((source) => ({ originalname: source.filename, mimetype: source.mimeType, buffer: source.bytes,
      origin: { provider: "project_knowledge", mode: "live", externalId: source.documentId, revision: source.authority.revision, authority: source.authority },
    }))).map((source, index) => ({ ...source, id: `POL-${index + 1}` }));
    const suspended = new Set(bindings.filter((binding) => binding.authority && !active.has(binding.documentId)).map((binding) => binding.documentId));
    const fullTextDocumentIds = new Set([
      ...active.keys(),
      ...referenceSources.map((source) => source.documentId),
    ]);
    const uploadedSha256s = new Set(
      uploaded.map((source) => createHash("sha256").update(source.buffer).digest("hex")),
    );
    // RAG pool strictly excludes: suspended/expired authority docs, docs already injected in full text (POL-*/REF-*),
    // and docs identical (by SHA-256) to files uploaded directly for this analysis run.
    const ragEligibleBindings = bindings.filter(
      (binding) => binding.documentStatus === "indexed"
        && !suspended.has(binding.documentId)
        && !fullTextDocumentIds.has(binding.documentId)
        && !uploadedSha256s.has(binding.sha256),
    );
    const embeddingApiKey = process.env.OPENAI_API_KEY?.trim() || "";
    if (ragEligibleBindings.length && !embeddingApiKey) {
      throw new Error("项目已绑定按需 RAG 知识库，知识向量检索需要服务端配置 OPENAI_API_KEY");
    }
    const retrieval = await projectRetrievalScope(ragEligibleBindings,
      (ids) => knowledgeStore.listActiveIndexes(ids),
      (query, limit, ids) => knowledgeService.search(query, embeddingApiKey, limit, ids));
    const references = createSources([], referenceSources.map((source) => ({ originalname: source.filename, mimetype: source.mimeType, buffer: source.bytes,
      origin: { provider: "project_knowledge", mode: "live", externalId: source.documentId, materialRole: source.role },
    }))).map((source, index) => ({ ...source, id: `REF-${index + 1}` }));
    return {
      apiKey,
      sources: await parseAnalysisSources([...uploaded, ...policySources, ...references], documentParser),
      project: { id: project.id, name: project.name, boundKnowledgeDocuments: retrieval.knowledgeScope.length },
      modelSettings: {
        model: modelSettings.model,
        stage1ReasoningEffort: modelSettings.stage1ReasoningEffort,
        stage2ReasoningEffort: modelSettings.stage2ReasoningEffort,
      },
      ...retrieval,
    };
  }

  const reviewRunOptions = z.object({
    runId: z.string().uuid().optional(),
    resume: z.union([z.boolean(), z.enum(["true", "false"])]).transform((flag) => flag === true || flag === "true").optional(),
  }).refine((options) => !options.resume || Boolean(options.runId), "恢复分析需要原运行编号");

  function analysisRunOptions(request: express.Request, response: express.Response) {
    const options = reviewRunOptions.parse(request.body);
    const runId = options.runId ?? randomUUID();
    response.setHeader("X-TestMesh-Run-Id", runId);
    return { ...options, runId, requestedBy: request.user!.id };
  }

  app.post(
    "/api/analyze",
    upload.fields([
      { name: "attachments", maxCount: MAX_UPLOAD_FILES_HARD_LIMIT },
      { name: "knowledge", maxCount: MAX_UPLOAD_FILES_HARD_LIMIT },
    ]),
    async (request, response, next) => {
      try {
        const systemSettings = await systemSettingsStore.getSettings();
        const files = (request.files ?? {}) as Record<string, Express.Multer.File[]>;
        const attachments = files.attachments ?? [];
        const knowledge = files.knowledge ?? [];
        if (attachments.length + knowledge.length > systemSettings.maxUploadFiles) {
          response.status(400).json({ error: `当前系统配置限制单次最多上传 ${systemSettings.maxUploadFiles} 个文件` });
          return;
        }
        const maxBytes = systemSettings.maxUploadFileMb * 1024 * 1024;
        const oversized = [...attachments, ...knowledge].find((item) => item.size > maxBytes);
        if (oversized) {
          response.status(400).json({ error: `文件 ${oversized.originalname} 超过当前系统限制（${systemSettings.maxUploadFileMb} MB）` });
          return;
        }

        if (attachments.length + knowledge.length === 0) { response.status(400).json({ error: "请上传本次需求原始资料" }); return; }
        const projectId = typeof request.body.projectId === "string" ? request.body.projectId.trim() : "";
        if (!projectId) { response.status(400).json({ error: "请选择需求所属项目；项目决定 RAG 知识隔离范围" }); return; }
        if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;
        const roles = z.union([z.string(), z.array(z.string())]).optional().parse(request.body.attachmentRoles);
        const supplementalRoles = z.union([z.string(), z.array(z.string())]).optional().parse(request.body.knowledgeRoles);
        const priorities = z.union([z.string(), z.array(z.string())]).optional().parse(request.body.attachmentPriorities);
        const supplementalPriorities = z.union([z.string(), z.array(z.string())]).optional().parse(request.body.knowledgePriorities);
        const role = z.enum(["prd", "policy", "runtime_prompt", "contract", "openapi", "tool_registry", "example", "faq", "release_note", "demo_data", "reference"]);
        const at = (values: string | string[] | undefined, index: number) => (typeof values === "string" ? [values] : values)?.[index];
        const register = (items: Express.Multer.File[], values: string | string[] | undefined, ranks: string | string[] | undefined, defaultRole: "prd" | "reference") =>
          items.map((file, index) => {
            const rank = at(ranks, index);
            return { ...file, origin: { provider: "manual_upload" as const, mode: "live" as const,
              materialRole: role.parse(at(values, index) ?? defaultRole),
              materialPriority: rank ? z.coerce.number().int().min(1).max(99).parse(rank) : undefined } };
          });
        const context = await loadRequirementProjectContext(projectId, createSources(register(attachments, roles, priorities, "prd"), register(knowledge, supplementalRoles, supplementalPriorities, "reference")));
        const analysis = await requirementAnalysisService.start({
          message: REQUIREMENT_ANALYSIS_TASK,
          ...context,
          ...analysisRunOptions(request, response),
        });
        response.json({
          ...analysis,
          model: context.modelSettings.model,
          sources: context.sources.map((source) => ({
            id: source.id,
            name: source.name,
            mimeType: source.mimeType,
            scope: source.scope,
            capability: source.capability,
            capabilityNote: source.capabilityNote,
            origin: source.origin,
          })),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  app.post("/api/analyze/feishu-simulated", async (request, response, next) => {
    try {
      const document = await simulatedFeishuConnector.fetch("mock-feishu-smart-shopping-prd-v1");
      const projectId = typeof request.body.projectId === "string" ? request.body.projectId.trim() : "";
      if (!projectId) { response.status(400).json({ error: "请选择需求所属项目；项目决定 RAG 知识隔离范围" }); return; }
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;
      const context = await loadRequirementProjectContext(projectId, createSources([document], []));
      const analysis = await requirementAnalysisService.start({
        message: REQUIREMENT_ANALYSIS_TASK,
        ...context,
        ...analysisRunOptions(request, response),
      });
      response.json({
        ...analysis,
        model: context.modelSettings.model,
        simulated: true,
        sources: context.sources.map((source) => ({
          id: source.id, name: source.name, mimeType: source.mimeType, scope: source.scope,
          capability: source.capability, capabilityNote: source.capabilityNote, origin: source.origin,
        })),
      });
    } catch (error) { next(error); }
  });

  app.get("/api/requirement-review-evaluations", async (_request, response) => {
    try {
      response.json(await requirementReviewAdjudicationStore.list());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取需求审查评估" });
    }
  });

  app.post("/api/requirement-review-evaluations", async (request, response) => {
    const parsed = RequirementReviewEvaluationCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "评估资产格式不正确" });
      return;
    }
    try {
      response.status(201).json(await requirementReviewAdjudicationStore.create(parsed.data, request.user!.username));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法创建需求审查评估" });
    }
  });

  app.get("/api/requirement-review-evaluations/:id", async (request, response) => {
    try {
      response.json(await requirementReviewAdjudicationStore.get(String(request.params.id)));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "需求审查评估不存在" });
    }
  });

  app.put("/api/requirement-review-evaluations/:id/adjudication", async (request, response) => {
    const parsed = RequirementReviewAdjudicationSaveSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "人工裁决格式不正确" });
      return;
    }
    try {
      response.json(await requirementReviewAdjudicationStore.saveDraft(String(request.params.id), parsed.data, request.user!.username));
    } catch (error) {
      response.status(error instanceof StaleAssetRevisionError ? 409 : 400).json({
        error: error instanceof Error ? error.message : "无法保存人工裁决",
      });
    }
  });

  app.post(
    "/api/requirement-review-evaluations/:id/approve-benchmark",
    requireRole(accessControlStore, ["admin", "approver"]),
    async (request, response) => {
      const parsed = RequirementReviewBenchmarkApproveSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Benchmark 批准参数不正确" });
        return;
      }
      try {
        response.json(await requirementReviewAdjudicationStore.approveBenchmark(String(request.params.id), parsed.data, request.user!.username));
      } catch (error) {
        response.status(error instanceof StaleAssetRevisionError ? 409 : 400).json({
          error: error instanceof Error ? error.message : "无法批准 Benchmark",
        });
      }
    },
  );

  app.post(
    "/api/requirement-review-evaluations/:id/approve",
    requireRole(accessControlStore, ["admin", "approver"]),
    async (request, response) => {
      const parsed = RequirementReviewAdjudicationApproveSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues[0]?.message ?? "批准参数不正确" });
        return;
      }
      try {
        response.json(await requirementReviewAdjudicationStore.approve(String(request.params.id), parsed.data, request.user!.username));
      } catch (error) {
        response.status(error instanceof StaleAssetRevisionError ? 409 : 400).json({
          error: error instanceof Error ? error.message : "无法批准人工裁决",
        });
      }
    },
  );

  async function ensureAnalysisProjectAccess(
    request: express.Request,
    response: express.Response,
    analysisId: string,
    allowedRoles?: Array<"owner" | "product_owner" | "tester" | "approver" | "viewer">,
  ): Promise<boolean> {
    if (request.user?.role === "admin") return true;
    try {
      const { record } = await requirementAnalysisStore.getAnalysis(analysisId);
      return ensureProjectAccess(accessControlStore, request, response, record.projectId, allowedRoles);
    } catch {
      response.status(404).json({ error: "分析结果不存在或无权访问" });
      return false;
    }
  }

  app.get("/api/analyses", async (request, response) => {
    const page = Math.max(1, Number.parseInt(String(request.query.page ?? "1"), 10) || 1);
    const pageSize = Math.min(50, Math.max(1, Number.parseInt(String(request.query.pageSize ?? "10"), 10) || 10));
    const search = String(request.query.search ?? "").trim();
    const projectId = String(request.query.projectId ?? "").trim();
    const requestedStatus = String(request.query.status ?? "");
    const status = ["candidate", "reviewing", "baselined"].includes(requestedStatus)
      ? requestedStatus as "candidate" | "reviewing" | "baselined"
      : undefined;
    try {
      if (projectId && !await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
      const allowedProjectIds = await listAccessibleProjectIds(accessControlStore, request.user);
      const { records, documents, total } = await requirementAnalysisStore.listAnalysesPage({
        limit: pageSize,
        offset: (page - 1) * pageSize,
        search,
        status,
        projectId,
        allowedProjectIds,
      });
      const latestReviews = await requirementAnalysisStore.listLatestReviewStatuses(records.map((record) => record.id));
      response.json({ items: await Promise.all(records.map(async (record) => {
        const document = documents.get(record.id);
        if (!document) throw new Error(`分析结果 ${record.id} 缺少结构化正文`);
        const traceUrl = record.traceProvider === "phoenix" && record.traceId ? await resolvePhoenixTraceUrl({
          provider: "phoenix",
          projectName: record.traceProjectName,
          traceId: record.traceId,
        }) : "";
        const itemIds = document.open_questions.map((item) => item.id);
        const latest = latestReviews.get(record.id) ?? new Map();
        return {
          ...record,
          protocol: "current",
          traceUrl,
          reviewSummary: {
            total: itemIds.length,
            pending: itemIds.filter((id) => !latest.has(id) || latest.get(id) === "clarify").length,
            accepted: itemIds.filter((id) => latest.get(id) === "accepted").length,
            rejected: itemIds.filter((id) => latest.get(id) === "rejected").length,
            merged: itemIds.filter((id) => latest.get(id) === "merged").length,
          },
        };
      })), total, page, pageSize });
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取分析列表" });
    }
  });

  app.get("/api/analyses/:id", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id)) return;
    try {
      const { document } = await requirementAnalysisStore.getAnalysis(request.params.id);
      response.json(document);
    } catch (error) {
      const message = error instanceof Error ? error.message : "分析结果不存在";
      response.status(404).json({ error: message });
    }
  });

  app.get("/api/analyses/:id/reviews", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id)) return;
    try {
      response.json(await requirementAnalysisStore.listReviews(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "分析结果不存在" });
    }
  });

  app.get("/api/analyses/:id/reviews/:itemId/history", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id)) return;
    try {
      response.json(await requirementAnalysisStore.listReviewHistory(request.params.id, request.params.itemId));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "评审历史不存在" });
    }
  });

  app.get("/api/analyses/:id/amendments", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id)) return;
    try {
      response.json(await requirementAnalysisStore.listAmendments(
        request.params.id,
        typeof request.query.itemId === "string" ? request.query.itemId : undefined,
      ));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "人工修正记录不存在" });
    }
  });

  app.get("/api/analyses/:id/source-files", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id)) return;
    try {
      response.json(await requirementAnalysisStore.listSourceFiles(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "原文件目录不存在" });
    }
  });

  app.get("/api/analyses/:id/runtime-evidence", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id)) return;
    try {
      response.json(await requirementAnalysisStore.getRuntimeEvidence(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "运行证据不存在" });
    }
  });

  app.get("/api/analyses/:id/source-files/:sourceFileId", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id)) return;
    try {
      const source = await requirementAnalysisStore.getSourceFile(request.params.id, request.params.sourceFileId);
      const forceDownload = request.query.download === "1" || request.query.download === "true";
      const encodedName = encodeURIComponent(source.filename);
      const isPdf = source.mimeType === "application/pdf" || /\.pdf$/i.test(source.filename);
      const isSafeRasterImage = /^image\/(png|jpeg|jpg|webp|gif|bmp)$/i.test(source.mimeType);
      const isTextLike = !isPdf && !isSafeRasterImage && (
        source.mimeType.startsWith("text/")
        || /^application\/(json|ld\+json|x-ndjson|yaml|x-yaml|xml|javascript)$/i.test(source.mimeType)
        || /\.(md|markdown|txt|json|jsonl|ya?ml|csv|xml|html?|svg)$/i.test(source.filename)
      );

      response.setHeader("X-Content-Type-Options", "nosniff");
      if (forceDownload) {
        response.type(source.mimeType);
        response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodedName}`);
        response.send(source.file);
        return;
      }
      if (isPdf) {
        response.type("application/pdf");
        response.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodedName}`);
        response.send(source.file);
        return;
      }
      if (isSafeRasterImage) {
        response.type(source.mimeType);
        response.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodedName}`);
        response.send(source.file);
        return;
      }
      if (isTextLike) {
        // Serve text-like files as text/plain inline to prevent browser auto-download and HTML/SVG XSS.
        response.type("text/plain; charset=utf-8");
        response.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodedName}`);
        response.send(source.file);
        return;
      }
      response.type(source.mimeType);
      response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodedName}`);
      response.send(source.file);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "原始来源文件不存在" });
    }
  });

  app.put("/api/analyses/:id/reviews/:itemId", async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, request.params.id, [...PROJECT_WRITE_ROLES])) return;
    try {
      const parsed = AnalysisReviewInputSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "评审信息不完整或格式不正确" });
        return;
      }
      const actor = request.user!.displayName || request.user!.username;
      response.json(await requirementAnalysisStore.recordReview(request.params.id, request.params.itemId, { ...parsed.data, reviewer: actor }));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "评审记录无效" });
    }
  });

  app.get("/api/requirement-baselines", async (request, response) => {
    try {
      const allowedProjectIds = await listAccessibleProjectIds(accessControlStore, request.user);
      response.json(await requirementAnalysisStore.listBaselines(allowedProjectIds));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取需求基线" });
    }
  });

  function buildAutoBaselineSnapshotMarkdown(input: {
    analysisId: string;
    prdRevision: string;
    approvedBy: string;
    document: Awaited<ReturnType<typeof requirementAnalysisStore.getAnalysis>>["document"];
    reviews: Awaited<ReturnType<typeof requirementAnalysisStore.listReviews>>;
    sourceFiles: Awaited<ReturnType<typeof requirementAnalysisStore.listSourceFiles>>;
  }): string {
    const latestReviewById = new Map(input.reviews.map((review) => [review.itemId, review]));
    const statusLabel: Record<string, string> = {
      accepted: "已接受并裁决",
      rejected: "已驳回（不进入基线）",
      merged: "已合并",
      clarify: "待澄清",
    };
    const lines: string[] = [
      `# 需求基线定稿快照（${input.prdRevision}）`,
      "",
      `- **修订标识**：${input.prdRevision}`,
      `- **冻结批准人**：${input.approvedBy}`,
      `- **来源需求分析 ID**：${input.analysisId}`,
      `- **原始输入文件**：${input.sourceFiles.map((file) => `${file.filename} (${file.sourceFileId})`).join("、") || "无"}`,
      "",
      "## 一、需求基线摘要",
      "",
      input.document.summary?.description || input.document.executive_summary?.scope || "（无摘要）",
      "",
      `## 二、已冻结评审裁决清单（共 ${input.document.open_questions.length} 项）`,
      "",
    ];
    for (const item of input.document.open_questions) {
      const review = latestReviewById.get(item.id);
      const status = review ? (statusLabel[review.status] ?? review.status) : "未记录";
      lines.push(`### ${item.id} · ${status}`, "");
      lines.push(item.description, "");
      if (review?.status === "accepted") {
        if (review.decision) lines.push(`- **正式裁决**：${review.decision}`);
        if (review.verificationPlan) lines.push(`- **验证约定**：${review.verificationPlan}`);
        if (review.decisionBy) lines.push(`- **决策人**：${review.decisionBy}`);
        lines.push("");
      } else if (review?.status === "merged" && review.mergeInto) {
        lines.push(`- **合并至**：${review.mergeInto}`, "");
      } else if (review?.reason) {
        lines.push(`- **评审理由**：${review.reason}`, "");
      }
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  app.post("/api/analyses/:id/baselines", baselineUpload.single("reviewedPrd"), async (request, response) => {
    if (!await ensureAnalysisProjectAccess(request, response, String(request.params.id), [...PROJECT_APPROVER_ROLES])) return;
    try {
      const analysisId = String(request.params.id);
      const prdRevision = String(request.body.prdRevision ?? "").trim();
      const actor = request.user!.displayName || request.user!.username;
      const file = request.file;
      let prdFilename: string;
      let prdFile: Buffer;
      if (file) {
        prdFilename = normalizeUploadFilename(file.originalname);
        prdFile = file.buffer;
      } else {
        const [{ document }, reviews, sourceFiles] = await Promise.all([
          requirementAnalysisStore.getAnalysis(analysisId),
          requirementAnalysisStore.listReviews(analysisId),
          requirementAnalysisStore.listSourceFiles(analysisId),
        ]);
        const safeRevision = (prdRevision || "v1").replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, "-");
        prdFilename = `需求基线快照-${safeRevision}.md`;
        prdFile = Buffer.from(
          buildAutoBaselineSnapshotMarkdown({
            analysisId,
            prdRevision: prdRevision || "v1",
            approvedBy: actor,
            document,
            reviews,
            sourceFiles,
          }),
          "utf8",
        );
      }
      const record = await requirementAnalysisService.createBaselineAndResume(analysisId, {
        prdRevision,
        approvedBy: actor,
        previousBaselineId: request.body.previousBaselineId ? String(request.body.previousBaselineId) : null,
        prdFilename,
        prdFile,
      });
      response.status(201).json(record);
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法建立需求基线" });
    }
  });

  app.get("/api/requirement-baselines/:id", async (request, response) => {
    try {
      const { record, snapshot } = await requirementAnalysisStore.getBaseline(request.params.id);
      if (!await ensureAnalysisProjectAccess(request, response, record.analysisId)) return;
      response.json({ ...record, snapshot });
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "需求基线不存在" });
    }
  });

  app.get("/api/requirement-baselines/:id/prd", async (request, response) => {
    try {
      const { record, file } = await requirementAnalysisStore.getBaseline(request.params.id);
      if (!await ensureAnalysisProjectAccess(request, response, record.analysisId)) return;
      response.attachment(record.prdFilename);
      response.send(file);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "需求基线不存在" });
    }
  });

}
