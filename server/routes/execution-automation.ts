import { inspectRepository } from "../repository.js";
import { inspectPlaywrightProject, runPlaywrightTest } from "../playwright.js";
import { runAndroidTest } from "../android.js";
import { runK6Test } from "../k6.js";
import { runZapBaseline } from "../zap.js";
import { FailureDiagnosisRequestSchema } from "../failure-triage/schema.js";
import { listUnifiedExecutionsAsync } from "../executions.js";
import type { ServerRouteContext } from "./context.js";

export function registerExecutionAutomationRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    store,
    projectConfigStore,
    testDesignStore,
    testDesignV2Store,
    apiAutomationV2Store,
    failureTriageStore,
    failureTriageService,
  } = ctx;

  async function resolveApprovedTestCaseIds(approvedVersionId: string): Promise<Set<string>> {
    const v2Suite = await testDesignV2Store.getApprovedSuite(approvedVersionId).catch(() => null);
    if (v2Suite) {
      return new Set(v2Suite.document.cases.map((item) => item.id));
    }
    const approved = await testDesignStore.getApprovedVersionById(approvedVersionId);
    return new Set(approved.snapshot.test_cases.map((item) => item.id));
  }

  app.get("/api/api-automation/approved-versions", async (_request, response) => {
    try {
      const [v2Suites, v1Versions] = await Promise.all([
        testDesignV2Store.listApprovedSuites(),
        testDesignStore.listApprovedVersions(),
      ]);
      const v2Mapped = v2Suites.map((suite) => ({
        id: suite.id,
        designId: suite.planId,
        version: suite.version,
        approvedBy: suite.approvedBy,
        approvedAt: suite.approvedAt ?? suite.updatedAt,
        source: "v2" as const,
        baselineId: suite.baselineId,
        testCases: suite.document.cases.map((tc) => ({
          id: tc.id,
          module: tc.module,
          title: tc.title,
          objective: tc.title,
          priority: tc.priority,
          preconditions: tc.preconditions,
          test_data: [tc.test_data],
          steps: tc.steps,
          gherkin: tc.gherkin,
          trace_refs: tc.trace_refs,
          risk_refs: tc.risk_refs,
          test_point_refs: [tc.scenario_id],
          source_refs: tc.source_refs,
          knowledge_refs: [],
        })),
      }));
      response.json([
        ...v2Mapped,
        ...v1Versions.map(({ record, snapshot }) => ({ ...record, testCases: snapshot.test_cases })),
      ]);
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取 Approved TestCase 版本" });
    }
  });

  app.get("/api/executions", async (_request, response) => {
    try {
      response.json(await listUnifiedExecutionsAsync(store, apiAutomationV2Store));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取统一执行记录" });
    }
  });

  app.post("/api/p03/repository/inspect", async (request, response) => {
    try {
      const repoPath = typeof request.body.repoPath === "string" ? request.body.repoPath : "";
      response.json(await inspectRepository(repoPath));
    } catch (error) {
      const message = error instanceof Error ? error.message : "仓库检查失败";
      response.status(400).json({ error: message });
    }
  });

  app.get("/api/ui-automation/runs", (_request, response) => {
    response.json(store.listUiTestRuns());
  });

  app.post("/api/ui-automation/repository", async (request, response) => {
    try {
      const repoPath = typeof request.body.repoPath === "string" ? request.body.repoPath : "";
      response.json(await inspectPlaywrightProject(repoPath));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "Playwright 仓库检查失败" });
    }
  });

  app.get("/api/ui-automation/runs/:id", (request, response) => {
    try {
      response.json(store.getUiTestRun(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "UI TestRun 不存在" });
    }
  });

  app.post("/api/ui-automation/runs", async (request, response) => {
    try {
      const projectId = typeof request.body.projectId === "string" ? request.body.projectId : "";
      const environmentId = typeof request.body.environmentId === "string" ? request.body.environmentId : "";
      const approvedVersionId = typeof request.body.approvedVersionId === "string" ? request.body.approvedVersionId : "";
      const approvedTestCaseIds = Array.isArray(request.body.approvedTestCaseIds)
        ? request.body.approvedTestCaseIds.filter((item: unknown): item is string => typeof item === "string")
        : [];
      const environment = await projectConfigStore.getEnvironment(projectId, environmentId);
      const validIds = await resolveApprovedTestCaseIds(approvedVersionId);
      if (approvedTestCaseIds.some((id: string) => !validIds.has(id))) throw new Error("关联用例不属于所选 Approved TestCase 版本");
      const run = await runPlaywrightTest(
        {
          repoPath: typeof request.body.repoPath === "string" ? request.body.repoPath : "",
          testFile: typeof request.body.testFile === "string" ? request.body.testFile : "",
          targetBaseUrl: environment.baseUrl,
          projectId,
          environmentId,
          approvedVersionId,
          approvedTestCaseIds,
          authorized: request.body.authorized === true,
        },
        store,
      );
      response.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Playwright UI 测试未启动";
      response.status(400).json({ error: `Playwright UI 测试未启动：${message}` });
    }
  });

  app.get("/api/ui-automation/runs/:id/artifacts/:artifactId", (request, response) => {
    try {
      const artifact = store.getUiTestArtifact(request.params.id, request.params.artifactId);
      response.download(artifact.path, artifact.name);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "Trace Evidence 不存在" });
    }
  });

  app.get("/api/failure-triage/runs", async (_request, response) => {
    try {
      response.json(await failureTriageService.listFailureRuns());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取失败 TestRun" });
    }
  });

  app.get("/api/failure-triages", async (_request, response) => {
    try {
      response.json(await failureTriageStore.list());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取缺陷定位记录" });
    }
  });

  app.get("/api/failure-triages/:id", async (request, response) => {
    try {
      response.json(await failureTriageStore.get(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "缺陷定位记录不存在" });
    }
  });

  app.post("/api/failure-triages", async (request, response) => {
    try {
      const parsed = FailureDiagnosisRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues[0]?.message ?? "缺陷定位输入不合法" });
        return;
      }
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        response.status(503).json({ error: "服务端未配置 OPENAI_API_KEY，缺陷定位已停止" });
        return;
      }
      response.status(201).json(await failureTriageService.analyze({ request: parsed.data, apiKey }));
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "缺陷定位失败" });
    }
  });

  app.get("/api/p04/android-runs", (_request, response) => {
    response.json(store.listAndroidTestRuns());
  });

  app.get("/api/p04/android-runs/:id", (request, response) => {
    try {
      response.json(store.getAndroidTestRun(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "Android TestRun 不存在" });
    }
  });

  app.post("/api/p04/android-runs", async (request, response) => {
    try {
      const run = await runAndroidTest(
        {
          repoPath: typeof request.body.repoPath === "string" ? request.body.repoPath : "",
          configFile: typeof request.body.configFile === "string" ? request.body.configFile : "",
          testFile: typeof request.body.testFile === "string" ? request.body.testFile : "",
          authorized: request.body.authorized === true,
        },
        store,
      );
      response.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Android Emulator 测试未启动";
      response.status(400).json({ error: `Android Emulator 测试未启动：${message}` });
    }
  });

  app.get("/api/p04/android-runs/:id/artifacts/:artifactId", (request, response) => {
    try {
      const artifact = store.getAndroidTestArtifact(request.params.id, request.params.artifactId);
      response.download(artifact.path, artifact.name);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "Android Evidence 不存在" });
    }
  });

  app.get("/api/p04/performance-runs", (_request, response) => {
    response.json(store.listPerformanceTestRuns());
  });

  app.get("/api/p04/performance-runs/:id", (request, response) => {
    try {
      response.json(store.getPerformanceTestRun(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "性能 TestRun 不存在" });
    }
  });

  app.post("/api/p04/performance-runs", async (request, response) => {
    try {
      const run = await runK6Test(
        {
          repoPath: typeof request.body.repoPath === "string" ? request.body.repoPath : "",
          scriptFile: typeof request.body.scriptFile === "string" ? request.body.scriptFile : "",
          authorized: request.body.authorized === true,
        },
        store,
      );
      response.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : "k6 性能测试未启动";
      response.status(400).json({ error: `k6 性能测试未启动：${message}` });
    }
  });

  app.get("/api/p04/performance-runs/:id/artifacts/:artifactId", (request, response) => {
    try {
      const artifact = store.getPerformanceTestArtifact(request.params.id, request.params.artifactId);
      response.download(artifact.path, artifact.name);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "性能测试 Evidence 不存在" });
    }
  });

  app.get("/api/p04/security-runs", (_request, response) => {
    response.json(store.listSecurityTestRuns());
  });

  app.get("/api/p04/security-runs/:id", (request, response) => {
    try {
      response.json(store.getSecurityTestRun(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "安全 TestRun 不存在" });
    }
  });

  app.post("/api/p04/security-runs", async (request, response) => {
    try {
      const run = await runZapBaseline(
        {
          targetUrl: typeof request.body.targetUrl === "string" ? request.body.targetUrl : "",
          authorized: request.body.authorized === true,
        },
        store,
      );
      response.json(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : "ZAP 安全测试未启动";
      response.status(400).json({ error: `ZAP 安全测试未启动：${message}` });
    }
  });

  app.get("/api/p04/security-runs/:id/artifacts/:artifactId", (request, response) => {
    try {
      const artifact = store.getSecurityTestArtifact(request.params.id, request.params.artifactId);
      response.download(artifact.path, artifact.name);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "安全测试 Evidence 不存在" });
    }
  });
}
