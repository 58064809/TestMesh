import express, { type ErrorRequestHandler } from "express";
import multer from "multer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import {
  MAX_FILE_BYTES,
  MAX_FILES,
  RequirementAnalysisValidationError,
  isAcceptedFilename,
} from "./analysis.js";
import { MAX_OPENAPI_BYTES } from "./openapi.js";
import { DomainStore, defaultDatabasePath } from "./store.js";
import { createAnalysisPostgresResources } from "./requirement-analysis/postgres.js";
import { RequirementAnalysisService } from "./requirement-analysis/service.js";
import { createDoclingClientFromEnvironment } from "./document-parsing/docling.js";
import { initializePhoenixTracing } from "./observability/phoenix.js";
import { TestDesignService } from "./test-design/service.js";
import { TestModelService } from "./test-design/test-model-service.js";
import { KnowledgeService } from "./knowledge/service.js";
import { QdrantKnowledgeIndex } from "./knowledge/qdrant.js";
import { FailureTriageService } from "./failure-triage/service.js";
import { QualityManagementService } from "./quality-management/service.js";
import { AiDatasetExportService } from "./ai-quality/dataset-export.js";
import { AiExperimentReadinessService } from "./ai-quality/experiment-readiness.js";
import { AiExperimentRunService } from "./ai-quality/experiment-run.js";
import { ProjectContractReadinessService } from "./ai-quality/project-contracts.js";
import { EvaluationSampleService } from "./ai-quality/evaluation-samples.js";
import { EvaluatorCalibrationService } from "./ai-quality/evaluator-calibration.js";
import { AiTestingV2Service } from "./ai-testing/service.js";
import { configureAuthentication, requireAuthenticated, requireRole } from "./access-control/auth.js";
import { FeishuMcpRequirementSourceConnector, SimulatedFeishuMcpClient } from "./requirement-analysis/source-connectors.js";
import type { ServerRouteContext } from "./routes/context.js";
import { registerSystemAdminRoutes } from "./routes/system-admin.js";
import { registerProjectsQualityKnowledgeRoutes } from "./routes/projects-quality-knowledge.js";
import { registerRequirementAnalysisRoutes } from "./routes/requirement-analysis.js";
import { registerLegacyAiQualityRoutes, seedLegacyAiQualityProfiles } from "./routes/legacy-ai-quality.js";
import { registerTestDesignV2Routes } from "./routes/test-design-v2.js";
import { registerAiTestingV2Routes } from "./routes/ai-testing-v2.js";
import { registerApiAutomationV2Routes } from "./routes/api-automation-v2.js";
import { registerLegacyTestDesignV1Routes } from "./routes/legacy-test-design-v1.js";
import { registerExecutionAutomationRoutes } from "./routes/execution-automation.js";

initializePhoenixTracing();

const app = express();
const port = Number(process.env.PORT ?? 3000);
const isProduction = process.env.NODE_ENV === "production";
const store = new DomainStore(defaultDatabasePath());
const analysisResources = await createAnalysisPostgresResources();
const requirementAnalysisStore = analysisResources.requirementAnalysisStore;
const aiQualityStore = analysisResources.aiQualityStore;
const testDesignStore = analysisResources.testDesignStore;
const testDesignV2Store = analysisResources.testDesignV2Store;
const aiTestingV2Store = analysisResources.aiTestingV2Store;
const apiAutomationV2Store = analysisResources.apiAutomationV2Store;
const testModelStore = analysisResources.testModelStore;
const testConditionStore = analysisResources.testConditionStore;
const knowledgeStore = analysisResources.knowledgeStore;
const projectConfigStore = analysisResources.projectConfigStore;
const failureTriageStore = analysisResources.failureTriageStore;
const qualityManagementStore = analysisResources.qualityManagementStore;
const promptPackageStore = analysisResources.promptPackageStore;
const accessControlStore = analysisResources.accessControlStore;
const systemSettingsStore = analysisResources.systemSettingsStore;
const requirementReviewAdjudicationStore = analysisResources.requirementReviewAdjudicationStore;
const requirementAnalysisService = new RequirementAnalysisService(analysisResources);
const simulatedFeishuConnector = new FeishuMcpRequirementSourceConnector(new SimulatedFeishuMcpClient());
const documentParser = createDoclingClientFromEnvironment();
const knowledgeService = new KnowledgeService(knowledgeStore, documentParser, new QdrantKnowledgeIndex());
const testModelService = new TestModelService(requirementAnalysisStore, testModelStore, documentParser, knowledgeService, projectConfigStore, promptPackageStore);
const testDesignService = new TestDesignService(requirementAnalysisStore, testDesignStore, documentParser, testModelStore, testConditionStore, promptPackageStore);
const aiDatasetExportService = new AiDatasetExportService(testDesignStore, aiQualityStore);
const aiExperimentReadinessService = new AiExperimentReadinessService(testDesignStore, aiQualityStore);
const aiExperimentRunService = new AiExperimentRunService(aiExperimentReadinessService, aiQualityStore);
const projectContractReadinessService = new ProjectContractReadinessService(projectConfigStore, knowledgeStore);
const evaluationSampleService = new EvaluationSampleService(testDesignStore, aiQualityStore);
const evaluatorCalibrationService = new EvaluatorCalibrationService(aiQualityStore);
const aiTestingV2Service = new AiTestingV2Service(aiTestingV2Store, testDesignV2Store);
const failureTriageService = new FailureTriageService(
  store,
  failureTriageStore,
  testDesignStore,
  promptPackageStore,
  apiAutomationV2Store,
  testDesignV2Store,
);
const qualityManagementService = new QualityManagementService(
  qualityManagementStore,
  projectConfigStore,
  requirementAnalysisStore,
  testDesignStore,
  testModelStore,
  aiQualityStore,
  failureTriageStore,
  store,
  testDesignV2Store,
  apiAutomationV2Store,
);

app.use(express.json({ limit: "768kb" }));
configureAuthentication({
  app,
  pool: analysisResources.pool,
  store: accessControlStore,
  settingsStore: systemSettingsStore,
  businessSchema: analysisResources.businessSchema,
  sessionSecret: process.env.TESTMESH_SESSION_SECRET ?? "",
  production: isProduction,
  secureCookies: process.env.TESTMESH_COOKIE_SECURE === undefined ? undefined : process.env.TESTMESH_COOKIE_SECURE === "true",
});
app.use("/api", (request, response, next) => {
  if (request.path === "/health") { next(); return; }
  requireAuthenticated(request, response, next);
});
app.use("/api", (request, response, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) { next(); return; }
  const isSelfService = request.path === "/auth/profile"
    || request.path === "/auth/password"
    || request.path === "/system-settings/check-dependencies";
  const isProjectScopedWithExplicitRbac =
    /^\/projects\/[^/]+\//.test(request.path)
    || /^\/analyses\/[^/]+/.test(request.path)
    || request.path === "/analyze"
    || request.path === "/analyze/feishu-simulated"
    || request.path === "/knowledge-search"
    || request.path.startsWith("/quality-management/")
    || request.path.startsWith("/test-design-v2/")
    || request.path.startsWith("/ai-testing/")
    || request.path.startsWith("/api-v2/");
  if (isSelfService || isProjectScopedWithExplicitRbac) {
    next();
    return;
  }
  requireRole(accessControlStore, ["admin", "product_owner", "tester", "approver"])(request, response, next);
});

const MAX_UPLOAD_FILES_HARD_LIMIT = MAX_FILES;
const MAX_UPLOAD_BYTES_HARD_LIMIT = Math.max(MAX_FILE_BYTES, 50 * 1024 * 1024);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES_HARD_LIMIT, files: MAX_UPLOAD_FILES_HARD_LIMIT },
  fileFilter: (_request, file, callback) => {
    if (!isAcceptedFilename(file.originalname)) {
      callback(new Error(`不支持的文件格式：${file.originalname}`));
      return;
    }
    callback(null, true);
  },
});

const openApiUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_OPENAPI_BYTES, files: 1 },
  fileFilter: (_request, file, callback) => {
    if (!/\.(json|ya?ml)$/i.test(file.originalname)) {
      callback(new Error(`OpenAPI 只支持 JSON/YAML：${file.originalname}`));
      return;
    }
    callback(null, true);
  },
});

const baselineUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1 },
  fileFilter: (_request, file, callback) => {
    if (!/\.(pdf|docx?|rtf|odt|md|txt|html?)$/i.test(file.originalname)) {
      callback(new Error(`获批 PRD 只接受 PDF、Word、RTF、ODT、Markdown、TXT 或 HTML：${file.originalname}`));
      return;
    }
    callback(null, true);
  },
});

const knowledgeUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1 },
  fileFilter: (_request, file, callback) => {
    if (!isAcceptedFilename(file.originalname)) {
      callback(new Error(`知识库不支持该文件格式：${file.originalname}`));
      return;
    }
    callback(null, true);
  },
});

const knowledgeBatchUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES_HARD_LIMIT, files: 20 },
  fileFilter: (_request, file, callback) => {
    if (!isAcceptedFilename(file.originalname)) {
      callback(new Error(`知识库不支持该文件格式：${file.originalname}`));
      return;
    }
    callback(null, true);
  },
});

const routeContext: ServerRouteContext = {
  app,
  store,
  analysisResources,
  requirementAnalysisStore,
  aiQualityStore,
  testDesignStore,
  testDesignV2Store,
  aiTestingV2Store,
  apiAutomationV2Store,
  testModelStore,
  testConditionStore,
  knowledgeStore,
  projectConfigStore,
  failureTriageStore,
  qualityManagementStore,
  promptPackageStore,
  accessControlStore,
  systemSettingsStore,
  requirementReviewAdjudicationStore,
  requirementAnalysisService,
  simulatedFeishuConnector,
  documentParser,
  knowledgeService,
  testModelService,
  testDesignService,
  aiDatasetExportService,
  aiExperimentReadinessService,
  aiExperimentRunService,
  projectContractReadinessService,
  evaluationSampleService,
  evaluatorCalibrationService,
  aiTestingV2Service,
  failureTriageService,
  qualityManagementService,
  upload,
  openApiUpload,
  baselineUpload,
  knowledgeUpload,
  knowledgeBatchUpload,
  maxUploadFilesHardLimit: MAX_UPLOAD_FILES_HARD_LIMIT,
  maxUploadBytesHardLimit: MAX_UPLOAD_BYTES_HARD_LIMIT,
};

await seedLegacyAiQualityProfiles(routeContext);

registerSystemAdminRoutes(routeContext);
registerProjectsQualityKnowledgeRoutes(routeContext);
registerRequirementAnalysisRoutes(routeContext);
registerLegacyAiQualityRoutes(routeContext);
registerTestDesignV2Routes(routeContext);
registerAiTestingV2Routes(routeContext);
registerApiAutomationV2Routes(routeContext);
registerLegacyTestDesignV1Routes(routeContext);
registerExecutionAutomationRoutes(routeContext);

if (isProduction) {
  const serverDir = path.dirname(fileURLToPath(import.meta.url));
  const clientDir = path.resolve(serverDir, "../client");
  app.use(express.static(clientDir));
  app.use((request, response, next) => {
    if (request.path.startsWith("/api/")) {
      next();
      return;
    }
    response.sendFile(path.join(clientDir, "index.html"));
  });
} else {
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: "spa",
  });
  app.use(vite.middlewares);
}

const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
  void _next;
  const message = error instanceof Error ? error.message : "未知错误";
  const isUploadError =
    error instanceof multer.MulterError ||
    message.startsWith("不支持的文件格式") ||
    message.startsWith("OpenAPI 只支持");
  const isAnalysisValidation = error instanceof RequirementAnalysisValidationError;
  const status = isUploadError ? 400 : isAnalysisValidation ? 422 : 502;
  response.status(status).json({
    error: isUploadError
      ? message
      : isAnalysisValidation
        ? `需求分析结构、来源或完成条件校验失败：${message}`
        : `需求分析运行失败：${message}`,
  });
};

app.use(errorHandler);

const httpServer = app.listen(port, () => {
  console.log(`TestMesh 需求分析运行中：http://localhost:${port}`);
});
httpServer.requestTimeout = 900_000;
httpServer.headersTimeout = 60_000;
