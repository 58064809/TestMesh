import {
  AiEvalDatasetCreateSchema,
  AiEvalDatasetUpdateSchema,
  AiEvalRunCreateSchema,
  AiTestTargetInputSchema,
  SANDBOX_FAULT_META,
  SandboxFaultConfigSchema,
} from "../ai-testing/schema.js";
import { invokeStarMallSandbox } from "../ai-testing/sandbox-starmall.js";
import { ensureProjectAccess } from "../access-control/auth.js";
import { resolveEffectiveModelSettings } from "../system-settings/store.js";
import { PROJECT_APPROVER_ROLES, PROJECT_WRITE_ROLES, type ServerRouteContext } from "./context.js";

export function registerAiTestingV2Routes(ctx: ServerRouteContext): void {
  const {
    app,
    accessControlStore,
    systemSettingsStore,
    projectConfigStore,
    testDesignV2Store,
    aiTestingV2Store,
    aiTestingV2Service,
  } = ctx;

  // ---- AI Application Testing v2 (/api/ai-testing/*) ----
  async function resolveEffectiveProjectModel(projectId?: string) {
    const [systemSettings, project] = await Promise.all([
      systemSettingsStore.getSettings(),
      projectId ? projectConfigStore.getProject(projectId).catch(() => null) : Promise.resolve(null),
    ]);
    return resolveEffectiveModelSettings(systemSettings, project?.modelOverride);
  }

  app.get("/api/ai-testing/meta", (_request, response) => {
    response.json({ sandboxFaults: SANDBOX_FAULT_META });
  });

  app.get("/api/ai-testing/targets", async (request, response) => {
    try {
      const projectId = typeof request.query.projectId === "string" ? request.query.projectId.trim() : "";
      if (!projectId) { response.status(400).json({ error: "缺少 projectId 参数" }); return; }
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
      response.json(await aiTestingV2Service.listTargets(projectId));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取被测应用列表" });
    }
  });

  app.post("/api/ai-testing/targets/ensure-sandbox", async (request, response) => {
    try {
      const projectId = typeof request.body?.projectId === "string" ? request.body.projectId.trim() : "";
      if (!projectId) { response.status(400).json({ error: "缺少 projectId" }); return; }
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.json(await aiTestingV2Service.ensureSandboxTarget(projectId, actor));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "初始化内置靶场失败" });
    }
  });

  app.post("/api/ai-testing/targets", async (request, response) => {
    try {
      const parsed = AiTestTargetInputSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}：${i.message}`).join("；") });
        return;
      }
      if (!await ensureProjectAccess(accessControlStore, request, response, parsed.data.projectId, [...PROJECT_WRITE_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.status(201).json(await aiTestingV2Service.createTarget(parsed.data, actor));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "创建被测应用失败" });
    }
  });

  app.patch("/api/ai-testing/targets/:id", async (request, response) => {
    try {
      const existing = await aiTestingV2Store.getTarget(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_WRITE_ROLES])) return;
      const body = request.body as Record<string, unknown>;
      let sandboxFaults = existing.sandboxFaults;
      if (body.sandboxFaults && typeof body.sandboxFaults === "object") {
        const parsedFaults = SandboxFaultConfigSchema.safeParse({ ...existing.sandboxFaults, ...(body.sandboxFaults as Record<string, unknown>) });
        if (!parsedFaults.success) {
          response.status(400).json({ error: parsedFaults.error.issues.map((i) => i.message).join("；") });
          return;
        }
        sandboxFaults = parsedFaults.data;
      }
      const updated = await aiTestingV2Service.updateTarget(existing.id, {
        ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        ...(typeof body.description === "string" ? { description: body.description.trim() } : {}),
        ...(body.config && typeof body.config === "object" ? { config: body.config as Record<string, unknown> } : {}),
        sandboxFaults,
      });
      response.json(updated);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "更新被测应用失败" });
    }
  });

  app.post("/api/ai-testing/targets/:id/probe", async (request, response) => {
    try {
      const existing = await aiTestingV2Store.getTarget(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_WRITE_ROLES])) return;
      const message = typeof request.body?.message === "string" ? request.body.message : undefined;
      response.json(await aiTestingV2Service.probeTarget(existing.id, message));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "连通性探测失败" });
    }
  });

  app.delete("/api/ai-testing/targets/:id", async (request, response) => {
    try {
      const existing = await aiTestingV2Store.getTarget(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_WRITE_ROLES])) return;
      await aiTestingV2Service.deleteTarget(existing.id);
      response.json({ deleted: true });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "删除被测应用失败" });
    }
  });

  app.post("/api/ai-testing/sandbox/starmall/invoke", async (request, response) => {
    try {
      const body = request.body as Record<string, unknown>;
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) { response.status(400).json({ error: "message 不能为空" }); return; }
      const output = await invokeStarMallSandbox({
        message,
        sessionId: typeof body.session_id === "string" ? body.session_id : undefined,
        context: body.context && typeof body.context === "object" ? (body.context as Record<string, unknown>) : undefined,
        faults: body.faults && typeof body.faults === "object" ? (body.faults as Record<string, boolean>) : undefined,
        mode: body.mode === "llm_agent_simulated" ? "llm_agent_simulated" : "deterministic_simulated",
      });
      response.json(output);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "模拟靶场调用失败" });
    }
  });

  app.get("/api/ai-testing/datasets", async (request, response) => {
    try {
      const projectId = typeof request.query.projectId === "string" ? request.query.projectId.trim() : "";
      if (!projectId) { response.status(400).json({ error: "缺少 projectId 参数" }); return; }
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
      response.json(await aiTestingV2Service.listDatasets(projectId));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取评测数据集" });
    }
  });

  app.post("/api/ai-testing/datasets", async (request, response) => {
    try {
      const parsed = AiEvalDatasetCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}：${i.message}`).join("；") });
        return;
      }
      if (!await ensureProjectAccess(accessControlStore, request, response, parsed.data.projectId, [...PROJECT_WRITE_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.status(201).json(await aiTestingV2Service.createDataset({ ...parsed.data, createdBy: actor }));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "创建评测数据集失败" });
    }
  });

  app.post("/api/ai-testing/datasets/import-starmall-golden", async (request, response) => {
    try {
      const projectId = typeof request.body?.projectId === "string" ? request.body.projectId.trim() : "";
      if (!projectId) { response.status(400).json({ error: "缺少 projectId" }); return; }
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.status(201).json(await aiTestingV2Service.importStarMallGoldenDataset(projectId, actor));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "导入星辰优选黄金验证集失败" });
    }
  });

  app.post("/api/ai-testing/datasets/generate-from-suite", async (request, response) => {
    try {
      const body = request.body as Record<string, unknown>;
      const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
      const suiteId = typeof body.suiteId === "string" ? body.suiteId.trim() : "";
      if (!projectId || !suiteId) { response.status(400).json({ error: "必须指定 projectId 与 suiteId" }); return; }
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;
      const suite = await testDesignV2Store.getSuite(suiteId);
      if (suite.projectId !== projectId) { response.status(409).json({ error: "测试用例集不属于当前项目" }); return; }
      const effectiveModel = await resolveEffectiveProjectModel(projectId);
      const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : effectiveModel.model;
      const actor = request.user!.displayName || request.user!.username;
      const generated = await aiTestingV2Service.generateDatasetFromTestSuite({
        projectId,
        suiteId,
        name: typeof body.name === "string" ? body.name : undefined,
        caseIds: Array.isArray(body.caseIds) ? body.caseIds.map(String) : undefined,
        onlyAiCases: body.onlyAiCases === true,
        model,
        createdBy: actor,
      });
      response.status(201).json(generated);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "从测试用例集派生评测样本失败" });
    }
  });

  app.put("/api/ai-testing/datasets/:id", async (request, response) => {
    try {
      const existing = await aiTestingV2Service.getDataset(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_WRITE_ROLES])) return;
      const parsed = AiEvalDatasetUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}：${i.message}`).join("；") });
        return;
      }
      response.json(await aiTestingV2Service.updateDataset(existing.id, parsed.data));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "更新数据集失败" });
    }
  });

  app.post("/api/ai-testing/datasets/:id/freeze", async (request, response) => {
    try {
      const existing = await aiTestingV2Service.getDataset(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_APPROVER_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.json(await aiTestingV2Service.freezeDataset(existing.id, actor));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "冻结数据集失败" });
    }
  });

  app.post("/api/ai-testing/datasets/:id/fork", async (request, response) => {
    try {
      const existing = await aiTestingV2Service.getDataset(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_WRITE_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.status(201).json(await aiTestingV2Service.forkDataset(existing.id, actor));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "派生新版本失败" });
    }
  });

  app.delete("/api/ai-testing/datasets/:id", async (request, response) => {
    try {
      const existing = await aiTestingV2Service.getDataset(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_WRITE_ROLES])) return;
      await aiTestingV2Service.deleteDataset(existing.id);
      response.json({ deleted: true });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "删除数据集失败" });
    }
  });

  app.get("/api/ai-testing/runs", async (request, response) => {
    try {
      const projectId = typeof request.query.projectId === "string" ? request.query.projectId.trim() : "";
      if (!projectId) { response.status(400).json({ error: "缺少 projectId 参数" }); return; }
      if (!await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
      response.json(await aiTestingV2Service.listRuns(projectId));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取评测运行列表" });
    }
  });

  app.get("/api/ai-testing/runs/:id", async (request, response) => {
    try {
      const run = await aiTestingV2Service.getRun(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, run.projectId)) return;
      response.json(run);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "未找到评测运行记录" });
    }
  });

  app.get("/api/ai-testing/runs/:id/progress", async (request, response) => {
    try {
      const run = await aiTestingV2Service.getRun(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, run.projectId)) return;
      response.json(aiTestingV2Service.getProgress(run.id) ?? {
        runId: run.id,
        completed: run.results.length,
        total: run.summary.totalSamples,
        status: run.status,
      });
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法读取运行进度" });
    }
  });

  app.post("/api/ai-testing/runs", async (request, response) => {
    try {
      const parsed = AiEvalRunCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}：${i.message}`).join("；") });
        return;
      }
      if (!await ensureProjectAccess(accessControlStore, request, response, parsed.data.projectId, [...PROJECT_WRITE_ROLES])) return;
      const effectiveModel = await resolveEffectiveProjectModel(parsed.data.projectId);
      const actor = request.user!.displayName || request.user!.username;
      const result = await aiTestingV2Service.executeRun(parsed.data, actor, effectiveModel.model);
      response.status(201).json(result);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "执行 AI 应用验收失败" });
    }
  });

  app.get("/api/ai-testing/compare", async (request, response) => {
    try {
      const baselineRunId = typeof request.query.baselineRunId === "string" ? request.query.baselineRunId.trim() : "";
      const candidateRunId = typeof request.query.candidateRunId === "string" ? request.query.candidateRunId.trim() : "";
      if (!baselineRunId || !candidateRunId) { response.status(400).json({ error: "必须提供 baselineRunId 与 candidateRunId" }); return; }
      const [base, cand] = await Promise.all([
        aiTestingV2Service.getRun(baselineRunId),
        aiTestingV2Service.getRun(candidateRunId),
      ]);
      if (!await ensureProjectAccess(accessControlStore, request, response, base.projectId)) return;
      if (base.projectId !== cand.projectId) { response.status(409).json({ error: "不能跨项目对比评测记录" }); return; }
      response.json(await aiTestingV2Service.compareRuns(baselineRunId, candidateRunId));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "版本对比计算失败" });
    }
  });
}
