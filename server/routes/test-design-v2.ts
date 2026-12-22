import { z } from "zod";
import { resolvePhoenixTraceUrl } from "../observability/phoenix.js";
import {
  buildCompactRequirementContext,
  computeCoverageMetrics,
  computeSuiteMetrics,
  generateTestCasesV2,
  generateTestStrategyV2,
  regenerateSingleTestCaseV2,
} from "../test-design/v2-engine.js";
import { TestCaseV2Schema, TestStrategyDocumentV2Schema, type TestDesignPlanRecord, type TestDesignSuiteRecord } from "../test-design/v2-schema.js";
import { exportTestSuiteCsv, exportTestSuiteFeature, exportTestSuiteMarkdown } from "../test-design/v2-exporters.js";
import { requirementFromBaseline } from "../test-design/v2-baseline.js";
import { ensureProjectAccess, listAccessibleProjectIds } from "../access-control/auth.js";
import { resolveEffectiveModelSettings } from "../system-settings/store.js";
import { resolveModelApiKey } from "../llm/model-factory.js";
import { PROJECT_APPROVER_ROLES, PROJECT_WRITE_ROLES, type ServerRouteContext } from "./context.js";

export function registerTestDesignV2Routes(ctx: ServerRouteContext): void {
  const {
    app,
    accessControlStore,
    systemSettingsStore,
    projectConfigStore,
    requirementAnalysisStore,
    testDesignV2Store,
  } = ctx;

  // ============================================================
  // Test Design v2 APIs (2-Stage Strategy -> Parallel Test Cases)
  // ============================================================
  async function planRequirements(plan: TestDesignPlanRecord) {
    if (!plan.baselineId) return (await requirementAnalysisStore.getAnalysis(plan.analysisId)).document;
    return requirementFromBaseline(plan.analysisId, await requirementAnalysisStore.getBaseline(plan.baselineId));
  }

  // Draft metrics follow the current source. Reading a legacy draft must not rewrite it or any approved snapshot.
  async function refreshDraftCoverage(plan: TestDesignPlanRecord, suites: TestDesignSuiteRecord[]) {
    if (plan.status !== "draft" && suites.every((suite) => suite.status !== "draft")) return;
    const context = buildCompactRequirementContext(await planRequirements(plan));
    if (plan.status === "draft") plan.document.coverage = computeCoverageMetrics(plan.document.scenarios, context);
    for (const suite of suites) {
      if (suite.status === "draft") suite.document.metrics.coverage = computeCoverageMetrics(suite.document.cases, context);
    }
  }

  const GenerateV2PlanInputSchema = z.object({
    sourceType: z.enum(["analysis", "baseline"]),
    analysisId: z.string().trim().min(1).optional(),
    baselineId: z.string().trim().min(1).optional(),
    title: z.string().trim().max(120).optional(),
    userGuidance: z.string().trim().max(2000).optional(),
  }).strict().refine(
    (value) => (value.sourceType === "analysis" ? Boolean(value.analysisId) && !value.baselineId : Boolean(value.baselineId) && !value.analysisId),
    "请选择有效来源（需求分析报告或冻结需求基线）",
  );

  app.get("/api/test-design-v2/plans", async (request, response) => {
    try {
      const projectId = typeof request.query.projectId === "string" ? request.query.projectId.trim() : "";
      if (projectId && !await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
      const allowedProjectIds = await listAccessibleProjectIds(accessControlStore, request.user);
      const plans = await testDesignV2Store.listPlans({ projectId, allowedProjectIds });
      const suites = plans.length > 0
        ? await testDesignV2Store.listSuites({ planIds: plans.map((item) => item.id) })
        : [];
      const suitesByPlan = new Map<string, typeof suites>();
      for (const suite of suites) {
        const list = suitesByPlan.get(suite.planId) ?? [];
        list.push(suite);
        suitesByPlan.set(suite.planId, list);
      }
      response.json(plans.map((plan) => ({
        ...plan,
        suites: (suitesByPlan.get(plan.id) ?? []).map((suite) => ({
          id: suite.id,
          version: suite.version,
          status: suite.status,
          model: suite.model,
          baselineId: suite.baselineId,
          durationMs: suite.durationMs,
          approvedBy: suite.approvedBy,
          approvedAt: suite.approvedAt,
          createdAt: suite.createdAt,
          metrics: suite.document.metrics,
        })),
      })));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取测试设计方案" });
    }
  });

  async function attachV2TraceUrl<T extends { traceProvider: string; traceProjectName: string; traceId: string; traceUrl?: string }>(record: T): Promise<T> {
    if (record.traceProvider === "phoenix" && record.traceId) {
      record.traceUrl = await resolvePhoenixTraceUrl({
        provider: "phoenix",
        projectName: record.traceProjectName,
        traceId: record.traceId,
      });
    }
    return record;
  }

  function buildPlanReferenceIndex(
    requirementDoc: Awaited<ReturnType<typeof planRequirements>>,
    plan: TestDesignPlanRecord,
    sourceFiles: Awaited<ReturnType<typeof requirementAnalysisStore.listSourceFiles>>,
  ) {
    const sources: Record<string, (typeof requirementDoc.sources)[number]> = {};
    for (const src of requirementDoc.sources) {
      sources[src.id] = src;
    }

    const sectionLabels: Record<string, string> = {
      features: "功能能力",
      actors: "参与角色",
      requirements: "功能需求",
      business_rules: "业务规则",
      constraints: "约束与契约",
      flows: "业务流程",
      states: "状态迁移",
      exceptions: "异常处理",
      open_questions: "评审裁决 / 待确认",
    };

    const assets: Record<string, {
      id: string;
      section: string;
      sectionLabel: string;
      title?: string;
      description: string;
      sourceRefs: string[];
      extra?: string[];
    }> = {};

    const addSection = (
      section: keyof typeof sectionLabels,
      items: Array<{
        id: string;
        description: string;
        source_refs: string[];
        name?: string;
        title?: string;
        acceptance_criteria?: string[];
      }>,
    ) => {
      for (const item of items) {
        const extra: string[] = [];
        if (item.acceptance_criteria?.length) {
          extra.push(...item.acceptance_criteria.map((c) => `验收标准：${c}`));
        }
        assets[item.id] = {
          id: item.id,
          section,
          sectionLabel: sectionLabels[section],
          ...(item.name || item.title ? { title: item.name || item.title } : {}),
          description: item.description,
          sourceRefs: item.source_refs,
          ...(extra.length ? { extra } : {}),
        };
      }
    };

    addSection("features", requirementDoc.features);
    addSection("actors", requirementDoc.actors);
    addSection("requirements", requirementDoc.requirements);
    addSection("business_rules", requirementDoc.business_rules);
    addSection("constraints", requirementDoc.constraints);
    addSection("flows", requirementDoc.flows);
    addSection("states", requirementDoc.states);
    addSection("exceptions", requirementDoc.exceptions);
    addSection("open_questions", requirementDoc.open_questions);

    // Compute uncovered baseline assets across plan scenarios
    const coveredIds = new Set<string>();
    for (const sc of plan.document.scenarios) {
      for (const ref of sc.trace_refs) coveredIds.add(ref);
    }
    const uncoveredFor = (section: "requirements" | "business_rules" | "constraints" | "exceptions" | "open_questions") =>
      requirementDoc[section]
        .filter((item) => !coveredIds.has(item.id))
        .map((item) => ({
          id: item.id,
          section,
          sectionLabel: sectionLabels[section],
          description: item.description,
          sourceRefs: item.source_refs,
        }));

    return {
      sources,
      assets,
      sourceFiles: sourceFiles.map((file) => ({
        sourceFileId: file.sourceFileId,
        filename: file.filename,
        mimeType: file.mimeType,
      })),
      uncoveredAssets: [
        ...uncoveredFor("requirements"),
        ...uncoveredFor("business_rules"),
        ...uncoveredFor("constraints"),
        ...uncoveredFor("exceptions"),
        ...uncoveredFor("open_questions"),
      ],
    };
  }

  app.get("/api/test-design-v2/plans/:id", async (request, response) => {
    try {
      const plan = await testDesignV2Store.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId)) return;
      const [suites, requirementDoc, sourceFiles] = await Promise.all([
        testDesignV2Store.listSuites({ planId: plan.id }),
        planRequirements(plan),
        requirementAnalysisStore.listSourceFiles(plan.analysisId).catch(() => []),
      ]);
      const context = buildCompactRequirementContext(requirementDoc);
      if (plan.status === "draft") plan.document.coverage = computeCoverageMetrics(plan.document.scenarios, context);
      for (const suite of suites) {
        if (suite.status === "draft") suite.document.metrics.coverage = computeCoverageMetrics(suite.document.cases, context);
      }
      await Promise.all([attachV2TraceUrl(plan), ...suites.map((suite) => attachV2TraceUrl(suite))]);
      const referenceIndex = buildPlanReferenceIndex(requirementDoc, plan, sourceFiles);
      response.json({ plan, suites, referenceIndex });
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "测试设计方案不存在" });
    }
  });

  app.get("/api/test-design-v2/jobs", async (request, response) => {
    try {
      const projectId = typeof request.query.projectId === "string" ? request.query.projectId.trim() : "";
      if (projectId && !await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
      const allowedProjectIds = await listAccessibleProjectIds(accessControlStore, request.user);
      const jobs = await testDesignV2Store.listJobs({ projectId, allowedProjectIds, limit: 15 });
      response.json(jobs);
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取后台任务列表" });
    }
  });

  app.get("/api/test-design-v2/jobs/:id", async (request, response) => {
    try {
      const job = await testDesignV2Store.getJob(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, job.projectId)) return;
      response.json(job);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "后台任务不存在" });
    }
  });

  app.post("/api/test-design-v2/plans/generate", async (request, response) => {
    const parsed = GenerateV2PlanInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "生成参数不合法" });
      return;
    }
    try {
      const baseline = parsed.data.baselineId ? await requirementAnalysisStore.getBaseline(parsed.data.baselineId) : null;
      const analysisId = baseline?.record.analysisId ?? parsed.data.analysisId!;
      const baselineId = baseline?.record.id ?? null;
      const { record: analysisRecord, document } = await requirementAnalysisStore.getAnalysis(analysisId);
      const projectId = analysisRecord.projectId;
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;

      const [systemSettings, project] = await Promise.all([
        systemSettingsStore.getSettings(),
        projectId ? projectConfigStore.getProject(projectId).catch(() => null) : Promise.resolve(null),
      ]);
      const modelSettings = resolveEffectiveModelSettings(systemSettings, project?.modelOverride);
      let apiKey: string;
      try {
        apiKey = resolveModelApiKey(modelSettings.model).apiKey;
      } catch (keyError) {
        response.status(503).json({ error: keyError instanceof Error ? keyError.message : "模型密钥未配置" });
        return;
      }
      const requirementDoc = baseline ? requirementFromBaseline(analysisId, baseline) : document;
      const actor = request.user!.displayName || request.user!.username;
      const title = parsed.data.title?.trim()
        || `${project?.name ? `${project.name} · ` : ""}${analysisRecord.summary.slice(0, 36)}`;

      const job = await testDesignV2Store.createJob({
        projectId,
        kind: "plan",
        sourceType: parsed.data.sourceType,
        analysisId,
        baselineId,
        title,
        model: modelSettings.model,
        stage: "queued",
        stageDetail: "后台任务已启动，正在准备 Stage 1A 策略分析...",
        createdBy: actor,
      });

      response.status(202).json({ job });

      void (async () => {
        try {
          const generated = await generateTestStrategyV2({
            requirementDoc,
            apiKey,
            modelSettings,
            userGuidance: parsed.data.userGuidance,
            onProgress: async (stage, detail) => {
              await testDesignV2Store.updateJobProgress(job.id, stage, detail).catch(() => {});
            },
          });
          await testDesignV2Store.updateJobProgress(job.id, "persisting", "结构化投影通过，正在保存测试策略方案...").catch(() => {});
          const saved = await testDesignV2Store.createPlan({
            projectId,
            sourceType: parsed.data.sourceType,
            analysisId,
            baselineId,
            title,
            model: modelSettings.model,
            document: generated.document,
            usage: generated.usage,
            durationMs: generated.durationMs,
            createdBy: actor,
            trace: generated.observability,
            promptVersion: generated.promptVersion,
            promptSha256: generated.promptSha256,
          });
          await testDesignV2Store.completeJob(job.id, {
            resultPlanId: saved.id,
            stageDetail: `已生成 ${saved.document.risks.length} 条风险与 ${saved.document.scenarios.length} 个原子场景`,
          });
        } catch (workerError) {
          const message = workerError instanceof Error ? workerError.message : "测试策略生成失败";
          console.error(`[TestDesignV2] plan job ${job.id} failed:`, workerError);
          await testDesignV2Store.failJob(job.id, message).catch(() => {});
        }
      })();
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试策略生成失败" });
    }
  });

  app.put("/api/test-design-v2/plans/:id", async (request, response) => {
    try {
      const plan = await testDesignV2Store.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId, [...PROJECT_WRITE_ROLES])) return;
      const parsed = TestStrategyDocumentV2Schema.safeParse(request.body?.document);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues[0]?.message ?? "策略文档格式不合法" });
        return;
      }
      const requirementDoc = await planRequirements(plan);
      const context = buildCompactRequirementContext(requirementDoc);
      const updatedDoc = {
        ...parsed.data,
        coverage: computeCoverageMetrics(parsed.data.scenarios, context),
      };
      response.json(await testDesignV2Store.updateDraftPlanDocument(plan.id, updatedDoc));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "策略更新失败" });
    }
  });

  app.post("/api/test-design-v2/plans/:id/bind-baseline", async (request, response) => {
    const baselineId = typeof request.body?.baselineId === "string" ? request.body.baselineId.trim() : "";
    if (!baselineId) {
      response.status(400).json({ error: "请选择要绑定的需求基线" });
      return;
    }
    try {
      const plan = await testDesignV2Store.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId, [...PROJECT_WRITE_ROLES])) return;
      const baseline = await requirementAnalysisStore.getBaseline(baselineId);
      const baseAnalysis = await requirementAnalysisStore.getAnalysis(baseline.record.analysisId);
      if (!await ensureProjectAccess(accessControlStore, request, response, baseAnalysis.record.projectId)) return;
      if (plan.projectId !== baseAnalysis.record.projectId) {
        response.status(409).json({ error: "不能跨项目绑定需求基线" });
        return;
      }
      requirementFromBaseline(plan.analysisId, baseline);
      response.json(await testDesignV2Store.bindPlanBaseline(plan.id, baselineId));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "绑定需求基线失败" });
    }
  });

  app.post("/api/test-design-v2/plans/:id/approve", async (request, response) => {
    try {
      const plan = await testDesignV2Store.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId, [...PROJECT_APPROVER_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.json(await testDesignV2Store.approvePlan(plan.id, actor));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试策略批准失败" });
    }
  });

  app.post("/api/test-design-v2/plans/:id/generate-cases", async (request, response) => {
    try {
      const plan = await testDesignV2Store.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId, [...PROJECT_WRITE_ROLES])) return;
      const [requirementDoc, systemSettings, project] = await Promise.all([
        planRequirements(plan),
        systemSettingsStore.getSettings(),
        plan.projectId ? projectConfigStore.getProject(plan.projectId).catch(() => null) : Promise.resolve(null),
      ]);
      const modelSettings = resolveEffectiveModelSettings(systemSettings, project?.modelOverride);
      let apiKey: string;
      try {
        apiKey = resolveModelApiKey(modelSettings.model).apiKey;
      } catch (keyError) {
        response.status(503).json({ error: keyError instanceof Error ? keyError.message : "模型密钥未配置" });
        return;
      }
      const actor = request.user!.displayName || request.user!.username;
      const job = await testDesignV2Store.createJob({
        projectId: plan.projectId,
        kind: "cases",
        planId: plan.id,
        sourceType: plan.sourceType,
        analysisId: plan.analysisId,
        baselineId: plan.baselineId,
        title: `${plan.title} · 用例集生成`,
        model: modelSettings.model,
        stage: "queued",
        stageDetail: `后台任务已启动，准备为 ${plan.document.scenarios.length} 条场景并行生成用例...`,
        createdBy: actor,
      });

      response.status(202).json({ job });

      void (async () => {
        try {
          const generated = await generateTestCasesV2({
            plan: plan.document,
            requirementDoc,
            apiKey,
            modelSettings,
            onProgress: async (stage, detail) => {
              await testDesignV2Store.updateJobProgress(job.id, stage, detail).catch(() => {});
            },
          });
          await testDesignV2Store.updateJobProgress(job.id, "persisting", "全部批次通过门禁校验，正在保存测试用例集...").catch(() => {});
          const saved = await testDesignV2Store.createSuite({
            planId: plan.id,
            projectId: plan.projectId,
            baselineId: plan.baselineId,
            model: modelSettings.model,
            document: generated.document,
            usage: generated.usage,
            durationMs: generated.durationMs,
            createdBy: actor,
            trace: generated.observability,
            promptVersion: generated.promptVersion,
            promptSha256: generated.promptSha256,
          });
          await testDesignV2Store.completeJob(job.id, {
            resultPlanId: plan.id,
            resultSuiteId: saved.id,
            stageDetail: `已生成 ${saved.document.cases.length} 条测试用例（Gherkin 通过率 ${saved.document.metrics.gherkin_pass_rate_pct}%）`,
          });
        } catch (workerError) {
          const message = workerError instanceof Error ? workerError.message : "测试用例生成失败";
          console.error(`[TestDesignV2] cases job ${job.id} failed:`, workerError);
          await testDesignV2Store.failJob(job.id, message).catch(() => {});
        }
      })();
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试用例生成失败" });
    }
  });

  app.get("/api/test-design-v2/suites/:id", async (request, response) => {
    try {
      const suite = await testDesignV2Store.getSuite(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, suite.projectId)) return;
      await refreshDraftCoverage(await testDesignV2Store.getPlan(suite.planId), [suite]);
      response.json(await attachV2TraceUrl(suite));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "测试用例集不存在" });
    }
  });

  app.put("/api/test-design-v2/suites/:id/cases/:caseId", async (request, response) => {
    try {
      const suite = await testDesignV2Store.getSuite(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, suite.projectId, [...PROJECT_WRITE_ROLES])) return;
      const parsedCase = TestCaseV2Schema.safeParse(request.body?.testCase);
      if (!parsedCase.success) {
        response.status(400).json({ error: parsedCase.error.issues[0]?.message ?? "测试用例格式不合法" });
        return;
      }
      if (parsedCase.data.id !== request.params.caseId) {
        response.status(400).json({ error: "用例编号与路径不一致" });
        return;
      }
      const index = suite.document.cases.findIndex((item) => item.id === request.params.caseId);
      if (index < 0) {
        response.status(404).json({ error: `测试用例 ${request.params.caseId} 不存在` });
        return;
      }
      const plan = await testDesignV2Store.getPlan(suite.planId);
      const requirementDoc = await planRequirements(plan);
      const context = buildCompactRequirementContext(requirementDoc);
      const updated = await testDesignV2Store.updateSingleCaseInDraftSuite(suite.id, (currentDoc) => {
        const idx = currentDoc.cases.findIndex((item) => item.id === request.params.caseId);
        if (idx < 0) throw new Error(`测试用例 ${request.params.caseId} 不存在`);
        const nextCases = [...currentDoc.cases];
        nextCases[idx] = parsedCase.data;
        return {
          ...currentDoc,
          cases: nextCases,
          metrics: computeSuiteMetrics(nextCases, context),
        };
      });
      response.json(updated);
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试用例保存失败" });
    }
  });

  app.post("/api/test-design-v2/suites/:id/cases/:caseId/regenerate", async (request, response) => {
    const instruction = typeof request.body?.instruction === "string" ? request.body.instruction.trim() : "";
    if (!instruction || instruction.length > 1000) {
      response.status(400).json({ error: "请填写 1~1000 字的重写要求" });
      return;
    }
    try {
      const suite = await testDesignV2Store.getSuite(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, suite.projectId, [...PROJECT_WRITE_ROLES])) return;
      if (suite.status !== "draft") {
        response.status(409).json({ error: "已冻结的测试用例集不可重写" });
        return;
      }
      const index = suite.document.cases.findIndex((item) => item.id === request.params.caseId);
      if (index < 0) {
        response.status(404).json({ error: `测试用例 ${request.params.caseId} 不存在` });
        return;
      }
      const plan = await testDesignV2Store.getPlan(suite.planId);
      const [requirementDoc, systemSettings, project] = await Promise.all([
        planRequirements(plan),
        systemSettingsStore.getSettings(),
        plan.projectId ? projectConfigStore.getProject(plan.projectId).catch(() => null) : Promise.resolve(null),
      ]);
      const modelSettings = resolveEffectiveModelSettings(systemSettings, project?.modelOverride);
      let apiKey: string;
      try {
        apiKey = resolveModelApiKey(modelSettings.model).apiKey;
      } catch (keyError) {
        response.status(503).json({ error: keyError instanceof Error ? keyError.message : "模型密钥未配置" });
        return;
      }
      const rewritten = await regenerateSingleTestCaseV2({
        existingCase: suite.document.cases[index],
        plan: plan.document,
        requirementDoc,
        instruction,
        apiKey,
        modelSettings,
      });
      const context = buildCompactRequirementContext(requirementDoc);
      const updated = await testDesignV2Store.updateSingleCaseInDraftSuite(
        suite.id,
        (currentDoc) => {
          const idx = currentDoc.cases.findIndex((item) => item.id === request.params.caseId);
          if (idx < 0) throw new Error(`测试用例 ${request.params.caseId} 不存在`);
          const nextCases = [...currentDoc.cases];
          nextCases[idx] = rewritten.testCase;
          return {
            ...currentDoc,
            cases: nextCases,
            metrics: computeSuiteMetrics(nextCases, context),
          };
        },
        rewritten.usage,
      );
      response.json(updated);
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "单条用例重写失败" });
    }
  });

  app.post("/api/test-design-v2/suites/:id/approve", async (request, response) => {
    try {
      const suite = await testDesignV2Store.getSuite(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, suite.projectId, [...PROJECT_APPROVER_ROLES])) return;
      const plan = await testDesignV2Store.getPlan(suite.planId);
      if (plan.status !== "approved") {
        response.status(409).json({ error: "请先批准所属测试策略，再正式冻结测试用例集" });
        return;
      }
      const bodyBaselineId = typeof request.body?.baselineId === "string" && request.body.baselineId.trim()
        ? request.body.baselineId.trim()
        : null;
      if (bodyBaselineId && suite.baselineId && bodyBaselineId !== suite.baselineId) {
        response.status(409).json({ error: "传入的需求基线与用例集已绑定的需求基线不一致" });
        return;
      }
      if (bodyBaselineId && plan.baselineId && bodyBaselineId !== plan.baselineId) {
        response.status(409).json({ error: "传入的需求基线与所属测试策略已绑定的需求基线不一致" });
        return;
      }
      const requestedBaselineId = suite.baselineId || plan.baselineId || bodyBaselineId;
      if (suite.baselineId && plan.baselineId && suite.baselineId !== plan.baselineId) {
        throw new Error("测试策略与用例集绑定的需求基线不一致");
      }
      let approvedContext: ReturnType<typeof buildCompactRequirementContext> | undefined;
      if (requestedBaselineId) {
        const baseline = await requirementAnalysisStore.getBaseline(requestedBaselineId);
        const baseAnalysis = await requirementAnalysisStore.getAnalysis(baseline.record.analysisId);
        if (!await ensureProjectAccess(accessControlStore, request, response, baseAnalysis.record.projectId)) return;
        if (suite.projectId !== baseAnalysis.record.projectId) {
          response.status(409).json({ error: "不能跨项目绑定需求基线" });
          return;
        }
        approvedContext = buildCompactRequirementContext(requirementFromBaseline(plan.analysisId, baseline));
        if (!plan.baselineId) {
          await testDesignV2Store.bindPlanBaseline(suite.planId, requestedBaselineId);
        }
      }
      const actor = request.user!.displayName || request.user!.username;
      response.json(await testDesignV2Store.approveSuite(suite.id, actor, requestedBaselineId, approvedContext));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试用例集冻结失败" });
    }
  });

  app.get("/api/test-design-v2/suites/:id/export/:format", async (request, response) => {
    try {
      const suite = await testDesignV2Store.getSuite(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, suite.projectId)) return;
      const plan = await testDesignV2Store.getPlan(suite.planId);
      const format = String(request.params.format).toLowerCase();
      const safePrefix = `testmesh-cases-v${suite.version}-${suite.id.slice(0, 8)}`;
      if (format === "markdown" || format === "md") {
        await refreshDraftCoverage(plan, [suite]);
        response.type("text/markdown; charset=utf-8");
        response.setHeader("Content-Disposition", `attachment; filename="${safePrefix}.md"`);
        response.send(exportTestSuiteMarkdown(plan, suite));
        return;
      }
      if (format === "csv") {
        response.type("text/csv; charset=utf-8");
        response.setHeader("Content-Disposition", `attachment; filename="${safePrefix}.csv"`);
        response.send(exportTestSuiteCsv(suite));
        return;
      }
      if (format === "feature" || format === "gherkin") {
        response.type("text/plain; charset=utf-8");
        response.setHeader("Content-Disposition", `attachment; filename="${safePrefix}.feature"`);
        response.send(exportTestSuiteFeature(suite, plan.title));
        return;
      }
      response.status(400).json({ error: "仅支持导出 markdown、csv 或 feature 格式" });
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "导出失败" });
    }
  });

}
