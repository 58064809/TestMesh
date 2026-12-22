import { z } from "zod";
import {
  assessControlledBenchmarkReadiness,
  assessProfileReadiness,
  assessQuality,
  type AiQualityProfile,
} from "../ai-quality/profile.js";
import { AiDatasetExportInputSchema } from "../ai-quality/dataset-export.js";
import { AiExperimentRunInputSchema } from "../ai-quality/experiment-run.js";
import {
  EvaluationDatasetExportSchema,
  EvaluationSampleFreezeSchema,
  EvaluationSamplePayloadSchema,
  EvaluationSampleReviewSchema,
  EvaluationSampleSetInputSchema,
} from "../ai-quality/evaluation-samples.js";
import { EvaluatorCalibrationInputSchema } from "../ai-quality/evaluator-calibration.js";
import type { ServerRouteContext } from "./context.js";

const AiQualityApprovalSchema = z.object({
  approvedBy: z.string().trim().min(1),
  approvalNote: z.string().trim().default(""),
}).strict();

export async function seedLegacyAiQualityProfiles(ctx: Pick<ServerRouteContext, "aiQualityStore">): Promise<void> {
  const { aiQualityStore } = ctx;
  await aiQualityStore.seed({
    id: "ai-after-sales-prd-candidate-v1",
    name: "AI 售后系统 PRD 需求问题验收",
    version: "candidate-v1",
    targetName: "TestMesh AI 需求分析 Agent",
    targetVersion: "0.1.0",
    environment: "local",
    sourceAnalysisId: "e37d8907-00ee-4f31-a033-6775cccdc154",
    sourceFilename: "《AI售后系统产品方案 + PRD文档》.pdf",
    sourceSha256: "b3dd9367494d11cc39d1bfd80d1ae4c5e125814741d141442a11d648605b95e0",
    criteria: {
      minimumOpenQuestions: 8,
      requiredIssueTypes: ["missing", "ambiguity"],
      requiredTopicGroups: [["退款", "退货"], ["物流", "快递"], ["发票", "开票"], ["售后", "转人工", "人工客服"]],
      maximumAgentLatencyMs: 600_000,
      maximumTotalTokens: 300_000,
    },
    phoenix: {
      endpoint: process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006",
      projectName: process.env.PHOENIX_PROJECT_NAME ?? "testmesh-requirement-analysis",
      datasetId: "RGF0YXNldDox",
      experimentId: "RXhwZXJpbWVudDo1",
      traceId: "87115e87a7c2160638b8d430ca5482aa",
    },
  });

  await aiQualityStore.seed({
    id: "ai-after-sales-prd-candidate-v2",
    name: "AI 售后系统 PRD 需求问题验收",
    version: "candidate-v2",
    targetName: "TestMesh AI 需求分析 Agent",
    targetVersion: "0.1.0",
    environment: "local",
    sourceAnalysisId: "e37d8907-00ee-4f31-a033-6775cccdc154",
    sourceFilename: "《AI售后系统产品方案 + PRD文档》.pdf",
    sourceSha256: "b3dd9367494d11cc39d1bfd80d1ae4c5e125814741d141442a11d648605b95e0",
    criteria: {
      minimumOpenQuestions: 8,
      requiredIssueTypes: ["missing", "ambiguity"],
      requiredTopicGroups: [["退款", "退货"], ["物流", "快递"], ["发票", "开票"], ["售后", "转人工", "人工客服"]],
      maximumAgentLatencyMs: 600_000,
      maximumTotalTokens: 300_000,
      minimumControlledRecall: 0.9,
      minimumControlledRunSuccess: 1,
      maximumOverreportingReviewRate: 0.5,
    },
    phoenix: {
      endpoint: process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006",
      projectName: "Experiment-bec92a320e0f4bad27ab47ff",
      datasetId: "RGF0YXNldDox",
      experimentId: "RXhwZXJpbWVudDo1",
      traceId: "87115e87a7c2160638b8d430ca5482aa",
      controlledBenchmark: {
        datasetId: "RGF0YXNldDoy",
        datasetVersionId: "RGF0YXNldFZlcnNpb246Mg==",
        experimentId: "RXhwZXJpbWVudDo3",
        benchmarkVersion: "controlled-v0",
        dataClass: "controlled-synthetic",
        totalRuns: 20,
        successfulRuns: 19,
        detectedRuns: 19,
        overreportingReviewRuns: 12,
        averageOpenQuestions: 3.79,
        latencyP50Ms: 15_171,
        latencyP95Ms: 23_074,
        totalTokens: 182_449,
      },
    },
  });
}

export function registerLegacyAiQualityRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    requirementAnalysisStore,
    aiQualityStore,
    aiDatasetExportService,
    aiExperimentReadinessService,
    aiExperimentRunService,
    evaluationSampleService,
    evaluatorCalibrationService,
  } = ctx;

  async function qualityProfileView(profile: AiQualityProfile) {
    const endpoint = profile.phoenix.endpoint.replace(/\/$/, "");
    try {
      const { document } = await requirementAnalysisStore.getAnalysis(profile.sourceAnalysisId);
      const reviews = await requirementAnalysisStore.listReviews(profile.sourceAnalysisId);
      const reviewReadiness = assessProfileReadiness(document, reviews);
      const benchmarkBlockers = assessControlledBenchmarkReadiness(profile.criteria, profile.phoenix.controlledBenchmark);
      return {
        ...profile,
        readiness: {
          ...reviewReadiness,
          ready: reviewReadiness.ready && benchmarkBlockers.length === 0,
          blockers: [...reviewReadiness.blockers, ...benchmarkBlockers],
        },
        assessment: assessQuality(document, reviews, profile.phoenix.controlledBenchmark),
        phoenixLinks: {
          home: endpoint,
          datasets: `${endpoint}/datasets`,
          projects: `${endpoint}/projects`,
        },
      };
    } catch {
      return {
        ...profile,
        readiness: {
          ready: false,
          totalOpenQuestions: 0,
          reviewedOpenQuestions: 0,
          blockers: ["关联的真实需求分析不存在，请先完成验收样本分析"],
        },
        assessment: null,
        phoenixLinks: { home: endpoint, datasets: `${endpoint}/datasets`, projects: `${endpoint}/projects` },
      };
    }
  }

  app.get("/api/ai-quality/profiles", async (_request, response) => {
    try {
      const profiles = await aiQualityStore.list();
      response.json(await Promise.all(profiles.map(qualityProfileView)));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 AI 质量评测配置" });
    }
  });

  app.post("/api/ai-quality/profiles/:id/approve", async (request, response) => {
    try {
      const parsed = AiQualityApprovalSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: "请填写批准人" });
        return;
      }
      const profile = await aiQualityStore.get(request.params.id);
      const view = await qualityProfileView(profile);
      if (!view.readiness.ready) {
        response.status(409).json({ error: view.readiness.blockers.join("；") });
        return;
      }
      response.json(await qualityProfileView(await aiQualityStore.approve(
        request.params.id,
        parsed.data.approvedBy,
        parsed.data.approvalNote,
      )));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法批准 AI 质量评测配置" });
    }
  });

  app.get("/api/ai-quality/dataset-exports", async (_request, response) => {
    try {
      response.json(await aiDatasetExportService.list());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Phoenix Dataset 映射" });
    }
  });

  app.get("/api/ai-quality/dataset-exports/preview/:approvedVersionId", async (request, response) => {
    try {
      response.json(await aiDatasetExportService.preview(request.params.approvedVersionId));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法生成 Dataset 预览" });
    }
  });

  app.post("/api/ai-quality/dataset-exports", async (request, response) => {
    const parsed = AiDatasetExportInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Dataset 导出参数不合法" });
      return;
    }
    try {
      response.status(201).json(await aiDatasetExportService.export(
        parsed.data.approvedTestCaseVersionId,
        parsed.data.exportedBy,
      ));
    } catch (error) {
      response.status(502).json({ error: error instanceof Error ? error.message : "Phoenix Dataset 导出失败" });
    }
  });

  app.get("/api/ai-quality/evaluation-sample-sets", async (request, response) => {
    try {
      const approvedVersionId = typeof request.query.approvedVersionId === "string" ? request.query.approvedVersionId : undefined;
      response.json(await evaluationSampleService.list(approvedVersionId));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 AI 评测样本集" });
    }
  });

  app.get("/api/ai-quality/dataset-specifications/:approvedVersionId", async (request, response) => {
    try {
      response.json(await evaluationSampleService.specification(request.params.approvedVersionId));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法读取 Dataset 设计" });
    }
  });

  app.post("/api/ai-quality/evaluation-sample-sets", async (request, response) => {
    const parsed = EvaluationSampleSetInputSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message }); return; }
    try {
      response.status(201).json(await evaluationSampleService.create(parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法创建 AI 评测样本集" });
    }
  });

  app.get("/api/ai-quality/evaluation-sample-sets/:id/readiness", async (request, response) => {
    try {
      response.json(await evaluationSampleService.readiness(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法检查样本集准备度" });
    }
  });

  app.post("/api/ai-quality/evaluation-sample-sets/:id/samples", async (request, response) => {
    const parsed = EvaluationSamplePayloadSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message }); return; }
    try {
      response.status(201).json(await evaluationSampleService.saveSample(request.params.id, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法保存 AI 评测样本" });
    }
  });

  app.put("/api/ai-quality/evaluation-sample-sets/:id/samples/:sampleId", async (request, response) => {
    const parsed = EvaluationSamplePayloadSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message }); return; }
    try {
      response.json(await evaluationSampleService.saveSample(request.params.id, parsed.data, request.params.sampleId));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法修正 AI 评测样本" });
    }
  });

  app.post("/api/ai-quality/evaluation-sample-sets/:id/samples/:sampleId/review", async (request, response) => {
    const parsed = EvaluationSampleReviewSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message }); return; }
    try {
      response.json(await evaluationSampleService.reviewSample(request.params.id, request.params.sampleId, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法评审 AI 评测样本" });
    }
  });

  app.post("/api/ai-quality/evaluation-sample-sets/:id/freeze", async (request, response) => {
    const parsed = EvaluationSampleFreezeSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message }); return; }
    try {
      response.json(await evaluationSampleService.freeze(request.params.id, parsed.data.frozenBy));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "样本集未达到冻结条件" });
    }
  });

  app.post("/api/ai-quality/evaluation-sample-sets/:id/export", async (request, response) => {
    const parsed = EvaluationDatasetExportSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message }); return; }
    try {
      response.status(201).json(await evaluationSampleService.export(request.params.id, parsed.data.exportedBy));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "评测数据集同步失败" });
    }
  });

  app.get("/api/ai-quality/evaluator-calibrations", async (_request, response) => {
    try {
      response.json(await evaluatorCalibrationService.list());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Evaluator 校准记录" });
    }
  });

  app.post("/api/ai-quality/evaluator-calibrations", async (request, response) => {
    const parsed = EvaluatorCalibrationInputSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message }); return; }
    try {
      response.status(201).json(await evaluatorCalibrationService.calibrate(parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "Evaluator 校准失败" });
    }
  });

  app.get("/api/ai-quality/experiments/readiness/:datasetExportId", async (request, response) => {
    try {
      response.json(await aiExperimentReadinessService.inspect(request.params.datasetExportId));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法检查 AI Experiment 执行准备度" });
    }
  });

  app.get("/api/ai-quality/experiments", async (_request, response) => {
    try {
      response.json(await aiExperimentRunService.list());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Phoenix Experiment 映射" });
    }
  });

  app.post("/api/ai-quality/experiments", async (request, response) => {
    const parsed = AiExperimentRunInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Experiment 参数不合法" });
      return;
    }
    try {
      response.status(201).json(await aiExperimentRunService.run(parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "Phoenix Experiment 启动失败" });
    }
  });
}
