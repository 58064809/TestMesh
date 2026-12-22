import { z } from "zod";
import { resolvePhoenixTraceUrl } from "../observability/phoenix.js";
import { BaselineSnapshotSchema, TestCaseSchema, TestModelDocumentSchema } from "../test-design/schema.js";
import { ASSET_SCHEMA_VERSIONS, PROMPT_VERSIONS, TestConditionSetDocumentSchema } from "../test-design/asset-contracts.js";
import { TEST_DESIGN_PROMPT_REGISTRY } from "../test-design/prompt-registry.js";
import { runTestConditionAgent } from "../test-design/test-condition-agent.js";
import { createOpenAITestDesignModel } from "../test-design/agent.js";
import { listPromptEngineeringRegistry } from "../prompt-engineering/registry.js";
import { readLatestPromptOutcomeReport } from "../prompt-engineering/outcome-report.js";
import { requireRole } from "../access-control/auth.js";
import type { ServerRouteContext } from "./context.js";

const TestDesignRequestSchema = z.object({
  baselineId: z.string().trim().min(1),
  approvedTestModelVersionId: z.string().trim().min(1),
  approvedTestConditionVersionId: z.string().trim().min(1),
  regenerate: z.boolean().default(false),
}).strict();

const TestModelRequestSchema = z.object({
  baselineId: z.string().trim().min(1),
  projectId: z.string().trim().optional(),
  requestedBy: z.string().trim().default(""),
}).strict();

const TestModelAmendmentSchema = z.object({
  document: TestModelDocumentSchema,
  reason: z.string().trim().min(1),
  expectedContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

const TestModelApprovalSchema = z.object({ expectedContentSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const TestConditionCreateSchema = z.object({ baselineId: z.string().trim().min(1), approvedTestModelVersionId: z.string().trim().min(1) }).strict();
const TestConditionApprovalSchema = z.object({}).strict();

const TestCaseReviewInputSchema = z.object({
  status: z.enum(["accepted", "rejected"]),
  reviewer: z.string().trim().min(1),
  reason: z.string().default(""),
  amendedTestCase: TestCaseSchema.optional(),
}).strict();

const TestCaseApprovalSchema = z.object({}).strict();

export function registerLegacyTestDesignV1Routes(ctx: ServerRouteContext): void {
  const {
    app,
    accessControlStore,
    requirementAnalysisStore,
    testModelStore,
    testModelService,
    testConditionStore,
    testDesignStore,
    testDesignService,
    testDesignV2Store,
    promptPackageStore,
  } = ctx;

  app.get("/api/test-models", async (request, response) => {
    try {
      response.json(await testModelStore.list(typeof request.query.baselineId === "string" ? request.query.baselineId : undefined));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取测试模型" });
    }
  });

  app.get("/api/test-models/approved-versions", async (request, response) => {
    try {
      const baselineId = typeof request.query.baselineId === "string" ? request.query.baselineId : undefined;
      const [v2Plans, v1Models] = await Promise.all([
        testDesignV2Store.listApprovedPlans(baselineId),
        testModelStore.listApprovedVersions(baselineId),
      ]);
      const v2Mapped = v2Plans.map((plan) => ({
        id: plan.id,
        testModelId: plan.id,
        baselineId: plan.baselineId ?? "",
        version: plan.version,
        approvedBy: plan.approvedBy,
        approvedAt: plan.approvedAt ?? plan.updatedAt,
        source: "v2" as const,
        title: plan.title,
      }));
      response.json([...v2Mapped, ...v1Models]);
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Approved Test Model" });
    }
  });

  app.post("/api/test-models", async (request, response) => {
    try {
      const parsed = TestModelRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "请选择已建立的需求基线" });
        return;
      }
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        response.status(503).json({ error: "服务端未配置 OPENAI_API_KEY，测试建模已停止" });
        return;
      }
      response.status(201).json(await testModelService.generate({ ...parsed.data, apiKey }));
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "测试建模失败" });
    }
  });

  app.post("/api/test-models/simulation-reference", async (request, response) => {
    try {
      const parsed = TestModelRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "请选择智能导购模拟需求基线" });
        return;
      }
      response.status(201).json(await testModelService.createSimulationReference(parsed.data));
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "无法加载模拟参考模型" });
    }
  });

  app.get("/api/test-models/simulation-reference-readiness", async (request, response) => {
    const baselineId = typeof request.query.baselineId === "string" ? request.query.baselineId.trim() : "";
    if (!baselineId) { response.status(400).json({ error: "请选择需求基线" }); return; }
    try {
      response.json(await testModelService.inspectSimulationReference(baselineId));
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "无法检查模拟参考模型就绪状态" });
    }
  });

  app.get("/api/test-models/:id", async (request, response) => {
    try {
      response.json(await testModelStore.get(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "测试模型不存在" });
    }
  });

  app.put("/api/test-models/:id", requireRole(accessControlStore, ["admin", "tester", "approver"]), async (request, response) => {
    try {
      const parsed = TestModelAmendmentSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues.map((item) => item.message).join("；") });
        return;
      }
      response.json(await testModelStore.amend(String(request.params.id), { ...parsed.data, editor: request.user!.displayName }));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试模型修正失败" });
    }
  });

  app.post("/api/test-models/:id/approve", requireRole(accessControlStore, ["admin", "approver"]), async (request, response) => {
    try {
      const parsed = TestModelApprovalSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "缺少审核页面中的测试模型内容指纹，请刷新后重试" });
        return;
      }
      const approved = await testModelStore.approve(String(request.params.id), request.user!.displayName, parsed.data.expectedContentSha256);
      await accessControlStore.audit({ userId: request.user!.id, action: "approve", resourceType: "test_model", resourceId: String(request.params.id), outcome: "allowed", details: { expectedContentSha256: parsed.data.expectedContentSha256 } });
      response.status(201).json(approved);
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试模型批准失败" });
    }
  });

  app.get("/api/test-design/prompt-registry", (_request, response) => {
    response.json({ schemaVersions: ASSET_SCHEMA_VERSIONS, promptVersions: PROMPT_VERSIONS, stages: TEST_DESIGN_PROMPT_REGISTRY });
  });

  app.get("/api/prompt-engineering/registry", (_request, response) => {
    response.json(listPromptEngineeringRegistry());
  });

  app.get("/api/prompt-engineering/packages", async (request, response) => {
    try {
      const artifactType = typeof request.query.artifactType === "string" ? request.query.artifactType : "";
      const artifactId = typeof request.query.artifactId === "string" ? request.query.artifactId : "";
      if (artifactType || artifactId) {
        if (!artifactType || !artifactId) {
          response.status(400).json({ error: "按资产查询 Prompt Package 时必须同时提供 artifactType 和 artifactId" });
          return;
        }
        response.json(await promptPackageStore.findByArtifact(artifactType, artifactId));
        return;
      }
      const limit = typeof request.query.limit === "string" ? Number(request.query.limit) : 100;
      response.json(await promptPackageStore.list(Number.isFinite(limit) ? limit : 100));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Prompt Package" });
    }
  });

  app.get("/api/prompt-engineering/outcome-report", async (_request, response) => {
    try {
      response.json(await readLatestPromptOutcomeReport());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Prompt Outcome 报告" });
    }
  });

  app.get("/api/test-conditions", async (request, response) => {
    try {
      response.json(await testConditionStore.list(typeof request.query.baselineId === "string" ? request.query.baselineId : undefined));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取测试条件" });
    }
  });

  app.get("/api/test-conditions/approved-versions", async (request, response) => {
    try {
      response.json(await testConditionStore.listApprovedVersions(typeof request.query.baselineId === "string" ? request.query.baselineId : undefined));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Approved TestCondition" });
    }
  });

  app.post("/api/test-conditions", async (request, response) => {
    try {
      const parsed = TestConditionCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "请选择需求基线和 Approved Test Model" });
        return;
      }
      const approvedModel = await testModelStore.getApprovedVersion(parsed.data.approvedTestModelVersionId);
      if (approvedModel.record.baselineId !== parsed.data.baselineId) throw new Error("Approved Test Model 与需求基线不一致");
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        response.status(503).json({ error: "服务端未配置 OPENAI_API_KEY，测试条件生成已停止" });
        return;
      }
      const baselineResult = await requirementAnalysisStore.getBaseline(parsed.data.baselineId);
      const baseline = BaselineSnapshotSchema.parse(baselineResult.snapshot);
      const generated = await runTestConditionAgent({
        baselineId: parsed.data.baselineId,
        baseline,
        approvedModel: approvedModel.snapshot,
        model: createOpenAITestDesignModel(apiKey),
      });
      const record = await testConditionStore.create({
        ...parsed.data,
        document: TestConditionSetDocumentSchema.parse({
          schemaVersion: ASSET_SCHEMA_VERSIONS.testCondition,
          baselineId: parsed.data.baselineId,
          approvedTestModelVersionId: parsed.data.approvedTestModelVersionId,
          objective: approvedModel.snapshot.test_analysis.objective,
          conditions: generated.conditions,
          generation: {
            mode: "prompt",
            promptVersion: PROMPT_VERSIONS.testCondition,
            note: "由独立 TestCondition Prompt 从 Approved TestModel 生成，并通过结构、追溯与覆盖校验。",
          },
        }),
      });
      await promptPackageStore.save({
        taskId: generated.taskId,
        artifactType: "test_condition_set",
        artifactId: record.id,
        snapshot: generated.promptPackage,
      });
      response.status(201).json({ record, promptPackage: generated.promptPackage, skillActivations: generated.skillActivations });
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "测试条件建立失败" });
    }
  });

  app.post("/api/test-conditions/:id/approve", requireRole(accessControlStore, ["admin", "approver"]), async (request, response) => {
    try {
      const parsed = TestConditionApprovalSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "审批请求格式无效" });
        return;
      }
      const approved = await testConditionStore.approve(String(request.params.id), request.user!.displayName);
      await accessControlStore.audit({ userId: request.user!.id, action: "approve", resourceType: "test_condition", resourceId: String(request.params.id), outcome: "allowed" });
      response.status(201).json(approved);
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "测试条件批准失败" });
    }
  });

  app.get("/api/test-designs", async (_request, response) => {
    try {
      const designs = await testDesignStore.listDesigns();
      response.json(await Promise.all(designs.map(async (design) => {
        const [reviews, approved, traceUrl] = await Promise.all([
          testDesignStore.listReviews(design.id),
          testDesignStore.getApprovedVersion(design.id),
          design.traceProvider === "phoenix" && design.traceId
            ? resolvePhoenixTraceUrl({ provider: "phoenix", projectName: design.traceProjectName, traceId: design.traceId })
            : Promise.resolve(""),
        ]);
        const accepted = reviews.filter((item) => item.status === "accepted").length;
        const rejected = reviews.filter((item) => item.status === "rejected").length;
        return {
          ...design,
          traceUrl,
          reviewSummary: {
            total: design.document.test_cases.length,
            pending: design.document.test_cases.length - reviews.length,
            accepted,
            rejected,
          },
          approvedVersion: approved?.record ?? null,
        };
      })));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取测试设计" });
    }
  });

  app.post("/api/test-designs", async (request, response) => {
    try {
      const parsed = TestDesignRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "请选择需求基线和 Approved Test Model" });
        return;
      }
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        response.status(503).json({ error: "服务端未配置 OPENAI_API_KEY，测试设计已停止" });
        return;
      }
      const result = await testDesignService.generate({ baselineId: parsed.data.baselineId, approvedTestModelVersionId: parsed.data.approvedTestModelVersionId, approvedTestConditionVersionId: parsed.data.approvedTestConditionVersionId, regenerate: parsed.data.regenerate, apiKey });
      response.status(result.reused ? 200 : 201).json(result);
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "测试设计生成失败" });
    }
  });

  app.get("/api/test-designs/:id", async (request, response) => {
    try {
      const design = await testDesignStore.getDesign(request.params.id);
      const [reviews, amendments, approved, baseline] = await Promise.all([
        testDesignStore.listReviews(design.id),
        testDesignStore.listAmendments(design.id),
        testDesignStore.getApprovedVersion(design.id),
        requirementAnalysisStore.getBaseline(design.baselineId),
      ]);
      response.json({ ...design, reviews, amendments, approvedVersion: approved?.record ?? null, baselineSources: BaselineSnapshotSchema.parse(baseline.snapshot).sourceRefs });
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "测试设计不存在" });
    }
  });

  app.put("/api/test-designs/:id/reviews/:testCaseId", async (request, response) => {
    try {
      const parsed = TestCaseReviewInputSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "请填写评审人并选择处理结果" });
        return;
      }
      response.json(await testDesignStore.recordReview(request.params.id, request.params.testCaseId, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "TestCase 评审失败" });
    }
  });

  app.post("/api/test-designs/:id/approve", requireRole(accessControlStore, ["admin", "approver"]), async (request, response) => {
    try {
      const parsed = TestCaseApprovalSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "审批请求格式无效" });
        return;
      }
      const approved = await testDesignStore.approve(String(request.params.id), request.user!.displayName);
      await accessControlStore.audit({ userId: request.user!.id, action: "approve", resourceType: "test_case_set", resourceId: String(request.params.id), outcome: "allowed" });
      response.status(201).json(approved);
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法批准 TestCase 版本" });
    }
  });
}
