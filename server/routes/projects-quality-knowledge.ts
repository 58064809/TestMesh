import { z } from "zod";
import { normalizeUploadFilename } from "../analysis.js";
import { inspectPlaywrightProject } from "../playwright.js";
import { ensureProjectAccess, listAccessibleProjectIds, requireRole } from "../access-control/auth.js";
import { ProjectMemberRoleSchema } from "../access-control/store.js";
import { KnowledgeDocumentConflict } from "../knowledge/postgres-store.js";
import {
  ProjectAutomationConfigInputSchema,
  ProjectEnvironmentInputSchema,
  ProjectInputSchema,
  ProjectKnowledgeAuthorityInputSchema,
  ProjectKnowledgeBindingInputSchema,
  ProjectKnowledgeBindingUpdateSchema,
  ProjectKnowledgeSyncConfigSchema,
  ProjectModelOverrideSchema,
} from "../project-config/schema.js";
import {
  ImprovementActionInputSchema,
  ImprovementActionUpdateSchema,
  QualityPlanApprovalSchema,
  QualityPlanInputSchema,
  RiskAcceptanceSchema,
} from "../quality-management/schema.js";
import { renderQualityReport } from "../quality-management/report.js";
import { PROJECT_ADMIN_ROLES, PROJECT_APPROVER_ROLES, PROJECT_WRITE_ROLES, type ServerRouteContext } from "./context.js";

const KnowledgeSearchSchema = z.object({
  projectId: z.string().trim().min(1),
  query: z.string().trim().min(2),
  limit: z.number().int().min(1).max(10).default(6),
}).strict();

export function registerProjectsQualityKnowledgeRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    accessControlStore,
    systemSettingsStore,
    projectConfigStore,
    qualityManagementStore,
    qualityManagementService,
    projectContractReadinessService,
    knowledgeService,
    knowledgeUpload,
    knowledgeBatchUpload,
  } = ctx;

  app.get("/api/projects", async (request, response) => {
    try {
      const all = await projectConfigStore.listProjects();
      if (request.user?.role === "admin") {
        response.json(all.map((project) => ({ ...project, currentUserRole: "admin" as const })));
        return;
      }
      const memberships = request.user ? await accessControlStore.listUserMemberships(request.user.id) : [];
      const roleMap = new Map(memberships.map((item) => [item.projectId, item.role]));
      response.json(
        all
          .filter((project) => roleMap.has(project.id))
          .map((project) => ({ ...project, currentUserRole: roleMap.get(project.id) })),
      );
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取项目配置" });
    }
  });

  app.post("/api/projects", async (request, response) => {
    const parsed = ProjectInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "项目配置不合法" });
      return;
    }
    try {
      const created = await projectConfigStore.createProject(parsed.data);
      await accessControlStore.upsertProjectMember(created.id, request.user!.id, "owner", request.user!.username);
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "create_project",
        resourceType: "project",
        resourceId: created.id,
        outcome: "allowed",
        details: { code: created.code },
      });
      response.status(201).json({ ...created, currentUserRole: request.user!.role === "admin" ? "admin" : "owner" });
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法创建项目" });
    }
  });

  app.put("/api/projects/:id", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, [...PROJECT_ADMIN_ROLES])) return;
    const parsed = ProjectInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "项目配置不合法" });
      return;
    }
    try {
      response.json(await projectConfigStore.updateProject(request.params.id, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法更新项目" });
    }
  });

  app.put("/api/projects/:id/model-override", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, [...PROJECT_ADMIN_ROLES])) return;
    const parsed = ProjectModelOverrideSchema.safeParse(request.body?.modelOverride ?? null);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "项目模型覆盖配置不合法" });
      return;
    }
    try {
      const updated = await projectConfigStore.updateModelOverride(request.params.id, parsed.data);
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "update_project_model_override",
        resourceType: "project",
        resourceId: request.params.id,
        outcome: "allowed",
        details: parsed.data,
      });
      response.json(updated);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "项目模型配置保存失败" });
    }
  });

  app.get("/api/projects/:id/members", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id)) return;
    try {
      await projectConfigStore.getProject(request.params.id);
      response.json(await accessControlStore.listProjectMembers(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法读取项目成员" });
    }
  });

  app.post("/api/projects/:id/members", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, ["owner"])) return;
    const parsed = z.object({ userId: z.string().trim().min(1), role: ProjectMemberRoleSchema }).strict().safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "成员参数不合法" });
      return;
    }
    try {
      await projectConfigStore.getProject(request.params.id);
      const member = await accessControlStore.upsertProjectMember(
        request.params.id,
        parsed.data.userId,
        parsed.data.role,
        request.user!.username,
      );
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "upsert_project_member",
        resourceType: "project",
        resourceId: request.params.id,
        outcome: "allowed",
        details: { targetUserId: parsed.data.userId, role: parsed.data.role },
      });
      response.status(201).json(member);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "添加项目成员失败" });
    }
  });

  app.put("/api/projects/:id/members/:userId", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, ["owner"])) return;
    const parsed = z.object({ role: ProjectMemberRoleSchema }).strict().safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "成员角色不合法" });
      return;
    }
    try {
      await projectConfigStore.getProject(request.params.id);
      const member = await accessControlStore.upsertProjectMember(
        request.params.id,
        request.params.userId,
        parsed.data.role,
        request.user!.username,
      );
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "update_project_member",
        resourceType: "project",
        resourceId: request.params.id,
        outcome: "allowed",
        details: { targetUserId: request.params.userId, role: parsed.data.role },
      });
      response.json(member);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "更新项目成员角色失败" });
    }
  });

  app.delete("/api/projects/:id/members/:userId", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, ["owner"])) return;
    try {
      await accessControlStore.removeProjectMember(request.params.id, request.params.userId);
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "remove_project_member",
        resourceType: "project",
        resourceId: request.params.id,
        outcome: "allowed",
        details: { targetUserId: request.params.userId },
      });
      response.status(204).end();
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "移除项目成员失败" });
    }
  });

  app.put("/api/projects/:id/automation-config", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, [...PROJECT_WRITE_ROLES])) return;
    const parsed = ProjectAutomationConfigInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "自动化配置不合法" });
      return;
    }
    try {
      if (parsed.data.uiRepositoryPath) await inspectPlaywrightProject(parsed.data.uiRepositoryPath);
      response.json(await projectConfigStore.updateAutomationConfig(request.params.id, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法更新自动化配置" });
    }
  });

  app.post("/api/projects/:id/environments", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, [...PROJECT_WRITE_ROLES])) return;
    const parsed = ProjectEnvironmentInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "环境配置不合法" });
      return;
    }
    try {
      response.status(201).json(await projectConfigStore.createEnvironment(request.params.id, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法创建环境" });
    }
  });

  app.put("/api/projects/:projectId/environments/:id", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.projectId, [...PROJECT_WRITE_ROLES])) return;
    const parsed = ProjectEnvironmentInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "环境配置不合法" });
      return;
    }
    try {
      response.json(await projectConfigStore.updateEnvironment(request.params.projectId, request.params.id, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法更新环境" });
    }
  });

  app.put("/api/projects/:id/knowledge-sync-config", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, [...PROJECT_WRITE_ROLES])) return;
    const parsed = ProjectKnowledgeSyncConfigSchema.safeParse(request.body?.config);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues.map((issue) => issue.message).join("；") });
      return;
    }
    try {
      response.json(await projectConfigStore.updateKnowledgeSyncConfig(request.params.id, parsed.data));
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "同步来源配置保存失败" });
    }
  });

  app.get("/api/projects/:id/knowledge-bindings", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id)) return;
    try {
      response.json(await projectConfigStore.listKnowledgeBindings(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法读取项目知识绑定" });
    }
  });

  app.post("/api/projects/:id/knowledge-bindings", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id, [...PROJECT_WRITE_ROLES])) return;
    const parsed = ProjectKnowledgeBindingInputSchema.safeParse({
      ...request.body, boundBy: request.user?.displayName || request.user?.username,
    });
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message ?? "知识绑定参数不合法" }); return; }
    try {
      response.status(201).json(await projectConfigStore.bindKnowledge(request.params.id, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "知识绑定失败" });
    }
  });

  app.patch("/api/projects/:projectId/knowledge-bindings/:bindingId", async (request, response) => {
    const { projectId, bindingId } = request.params;
    if (typeof projectId !== "string" || typeof bindingId !== "string") {
      response.status(400).json({ error: "知识绑定标识无效" });
      return;
    }
    if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;
    const parsed = ProjectKnowledgeBindingUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "知识绑定更新参数不合法" });
      return;
    }
    try {
      response.json(await projectConfigStore.updateKnowledgeBinding(projectId, bindingId, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "项目知识绑定更新失败" });
    }
  });

  app.put("/api/projects/:projectId/knowledge-bindings/:bindingId/authority", async (request, response) => {
    const { projectId, bindingId } = request.params;
    if (typeof projectId !== "string" || typeof bindingId !== "string") {
      response.status(400).json({ error: "知识绑定标识无效" });
      return;
    }
    if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_APPROVER_ROLES])) return;
    const parsed = z.object({ authority: ProjectKnowledgeAuthorityInputSchema.nullable(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/), expectedApprovedAt: z.iso.datetime().nullable() }).strict().safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message }); return;
    }
    try {
      const { authority, expectedSha256, expectedApprovedAt } = parsed.data;
      response.json(await projectConfigStore.setKnowledgeAuthority(projectId, bindingId, expectedSha256, expectedApprovedAt, authority ? {
        ...authority, approvedBy: request.user!.displayName || request.user!.username, approvedAt: new Date().toISOString(),
      } : null));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "正式依据登记失败" });
    }
  });

  app.delete("/api/projects/:projectId/knowledge-bindings/:bindingId", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.projectId, [...PROJECT_WRITE_ROLES])) return;
    try {
      await projectConfigStore.unbindKnowledge(request.params.projectId, request.params.bindingId);
      response.status(204).end();
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "解除知识绑定失败" });
    }
  });

  app.get("/api/projects/:id/ai-contract-readiness", async (request, response) => {
    if (!await ensureProjectAccess(accessControlStore, request, response, request.params.id)) return;
    try {
      response.json(await projectContractReadinessService.inspect(request.params.id));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法检查项目 AI 契约" });
    }
  });

  app.get("/api/quality-management/plans", async (request, response) => {
    try {
      const requestedProjectId = typeof request.query.projectId === "string" ? request.query.projectId.trim() : "";
      if (requestedProjectId) {
        if (!await ensureProjectAccess(accessControlStore, request, response, requestedProjectId)) return;
        response.json(await qualityManagementStore.listPlans(requestedProjectId));
        return;
      }
      const allowedProjectIds = await listAccessibleProjectIds(accessControlStore, request.user);
      const plans = await qualityManagementStore.listPlans();
      response.json(allowedProjectIds ? plans.filter((plan) => allowedProjectIds.includes(plan.projectId)) : plans);
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取质量计划" });
    }
  });

  app.post("/api/quality-management/plans", async (request, response) => {
    const parsed = QualityPlanInputSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message ?? "质量计划不合法" }); return; }
    if (!await ensureProjectAccess(accessControlStore, request, response, parsed.data.projectId, [...PROJECT_WRITE_ROLES])) return;
    try {
      await qualityManagementService.validatePlanAssets(parsed.data);
      response.status(201).json(await qualityManagementStore.createPlan(parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法创建质量计划" });
    }
  });

  app.put("/api/quality-management/plans/:id", async (request, response) => {
    const parsed = QualityPlanInputSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message ?? "质量计划不合法" }); return; }
    try {
      const existing = await qualityManagementStore.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, existing.projectId, [...PROJECT_WRITE_ROLES])) return;
      if (parsed.data.projectId !== existing.projectId) {
        if (!await ensureProjectAccess(accessControlStore, request, response, parsed.data.projectId, [...PROJECT_WRITE_ROLES])) return;
      }
      await qualityManagementService.validatePlanAssets(parsed.data);
      response.json(await qualityManagementStore.updatePlan(request.params.id, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法更新质量计划" });
    }
  });

  app.post("/api/quality-management/plans/:id/approve", async (request, response) => {
    const parsed = QualityPlanApprovalSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message ?? "批准信息不合法" }); return; }
    try {
      const plan = await qualityManagementStore.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId, [...PROJECT_APPROVER_ROLES])) return;
      await qualityManagementService.validatePlanAssets(plan);
      const actor = request.user!.displayName || request.user!.username;
      response.json(await qualityManagementStore.approvePlan(plan.id, actor, parsed.data.note));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法批准质量计划" });
    }
  });

  app.get("/api/quality-management/plans/:id/snapshot", async (request, response) => {
    try {
      const plan = await qualityManagementStore.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId)) return;
      response.json(await qualityManagementService.snapshot(plan));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "无法生成质量快照" });
    }
  });

  app.get("/api/quality-management/plans/:id/report.md", async (request, response) => {
    try {
      const plan = await qualityManagementStore.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId)) return;
      const snapshot = await qualityManagementService.snapshot(plan);
      const report = renderQualityReport(snapshot);
      const archived = await qualityManagementStore.saveReport(plan, snapshot, report);
      response.type("text/markdown; charset=utf-8");
      response.setHeader("ETag", `"${archived.contentSha256}"`);
      response.setHeader("X-TestMesh-Report-Id", archived.id);
      response.setHeader("Content-Disposition", `attachment; filename=quality-report-${request.params.id}.md`);
      response.send(report);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "质量报告生成失败" });
    }
  });

  app.get("/api/quality-management/plans/:id/reports", async (request, response) => {
    try {
      const plan = await qualityManagementStore.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId)) return;
      const reports = await qualityManagementStore.listReports(request.params.id);
      response.json(reports.map((report) => ({
        id: report.id,
        planId: report.planId,
        projectId: report.projectId,
        contentSha256: report.contentSha256,
        generatedAt: report.generatedAt,
      })));
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "质量报告记录读取失败" });
    }
  });

  app.get("/api/quality-management/reports/:id/report.md", async (request, response) => {
    try {
      const report = await qualityManagementStore.getReport(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, report.projectId)) return;
      response.type("text/markdown; charset=utf-8");
      response.setHeader("ETag", `"${report.contentSha256}"`);
      response.setHeader("Content-Disposition", `attachment; filename=quality-report-${report.id}.md`);
      response.send(report.markdown);
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "归档质量报告不存在" });
    }
  });

  app.post("/api/quality-management/plans/:id/release-gates", async (request, response) => {
    try {
      const plan = await qualityManagementStore.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId, [...PROJECT_WRITE_ROLES])) return;
      response.status(201).json(await qualityManagementService.evaluate(request.params.id));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "发布准入评估失败" });
    }
  });

  app.get("/api/quality-management/release-gates", async (request, response) => {
    const projectId = typeof request.query.projectId === "string" ? request.query.projectId : "";
    if (!projectId) { response.status(400).json({ error: "缺少 projectId" }); return; }
    if (!await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
    try { response.json(await qualityManagementStore.listGates(projectId)); }
    catch (error) { response.status(500).json({ error: error instanceof Error ? error.message : "无法读取准入记录" }); }
  });

  app.post("/api/quality-management/release-gates/:id/risk-acceptance", async (request, response) => {
    const parsed = RiskAcceptanceSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message ?? "风险接受信息不合法" }); return; }
    try {
      const gate = await qualityManagementStore.getGate(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, gate.projectId, [...PROJECT_APPROVER_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.json(await qualityManagementStore.acceptGateRisk(request.params.id, { ...parsed.data, acceptedBy: actor }));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法接受风险" });
    }
  });

  app.get("/api/quality-management/improvements", async (request, response) => {
    const projectId = typeof request.query.projectId === "string" ? request.query.projectId : "";
    if (!projectId) { response.status(400).json({ error: "缺少 projectId" }); return; }
    if (!await ensureProjectAccess(accessControlStore, request, response, projectId)) return;
    try { response.json(await qualityManagementStore.listImprovements(projectId)); }
    catch (error) { response.status(500).json({ error: error instanceof Error ? error.message : "无法读取改进项" }); }
  });

  app.post("/api/quality-management/plans/:id/improvements", async (request, response) => {
    const parsed = ImprovementActionInputSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message ?? "改进项不合法" }); return; }
    try {
      const plan = await qualityManagementStore.getPlan(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, plan.projectId, [...PROJECT_WRITE_ROLES])) return;
      response.status(201).json(await qualityManagementStore.createImprovement(plan, parsed.data));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法创建改进项" });
    }
  });

  app.put("/api/quality-management/improvements/:id", async (request, response) => {
    const parsed = ImprovementActionUpdateSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: parsed.error.issues[0]?.message ?? "改进项更新不合法" }); return; }
    try {
      const improvement = await qualityManagementStore.getImprovement(request.params.id);
      if (!await ensureProjectAccess(accessControlStore, request, response, improvement.projectId, [...PROJECT_WRITE_ROLES])) return;
      const actor = request.user!.displayName || request.user!.username;
      response.json(await qualityManagementStore.updateImprovement(request.params.id, { ...parsed.data, updatedBy: actor }));
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : "无法更新改进项" });
    }
  });

  app.get("/api/knowledge-documents", async (_request, response) => {
    try {
      response.json(await knowledgeService.list());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取项目知识" });
    }
  });

  app.post("/api/projects/:id/knowledge-documents/batch", knowledgeBatchUpload.array("files", 20), async (request, response) => {
    const projectId = String(request.params.id ?? "").trim();
    if (!await ensureProjectAccess(accessControlStore, request, response, projectId, [...PROJECT_WRITE_ROLES])) return;
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
      response.status(503).json({ error: "服务端未配置 OPENAI_API_KEY，知识向量化已停止" });
      return;
    }
    const files = (request.files ?? []) as Express.Multer.File[];
    if (!files.length) {
      response.status(400).json({ error: "请至少选择一个项目知识文件" });
      return;
    }
    try {
      await projectConfigStore.getProject(projectId);
      const systemSettings = await systemSettingsStore.getSettings();
      const maxBytes = systemSettings.maxUploadFileMb * 1024 * 1024;
      const roleSchema = ProjectKnowledgeBindingInputSchema.shape.role;
      const defaultRoleParsed = roleSchema.safeParse(typeof request.body.role === "string" ? request.body.role : "business_rules");
      if (!defaultRoleParsed.success) {
        response.status(400).json({ error: "知识用途不合法" });
        return;
      }
      const rawRoles = request.body.roles;
      const roleList = Array.isArray(rawRoles) ? rawRoles : typeof rawRoles === "string" ? [rawRoles] : [];
      const actor = request.user!.displayName || request.user!.username;

      const accepted: Array<{
        documentId: string;
        filename: string;
        role: z.infer<typeof roleSchema>;
        status: "processing" | "indexed" | "failed";
        reused: boolean;
        chunkCount: number;
      }> = [];
      const errors: Array<{ filename: string; error: string }> = [];

      for (const [index, file] of files.entries()) {
        const filename = normalizeUploadFilename(file.originalname);
        if (file.size > maxBytes) {
          errors.push({ filename, error: `超过单文件上限（${systemSettings.maxUploadFileMb} MB）` });
          continue;
        }
        const perFileRole = roleSchema.safeParse(roleList[index] ?? defaultRoleParsed.data);
        const role = perFileRole.success ? perFileRole.data : defaultRoleParsed.data;
        try {
          const result = await knowledgeService.enqueueIngest(
            {
              filename,
              mimeType: file.mimetype || "application/octet-stream",
              bytes: file.buffer,
              apiKey,
            },
            async (indexedRecord) => {
              await projectConfigStore.bindKnowledge(projectId, {
                documentId: indexedRecord.id,
                role,
                boundBy: actor,
              });
            },
          );
          accepted.push({
            documentId: result.record.id,
            filename: result.record.filename,
            role,
            status: result.record.status,
            reused: result.reused,
            chunkCount: result.record.chunkCount,
          });
        } catch (caught) {
          errors.push({
            filename,
            error: caught instanceof Error ? caught.message : "知识入库排队失败",
          });
        }
      }

      if (accepted.length === 0) {
        response.status(422).json({ error: errors[0]?.error ?? "批量入库失败", accepted, errors });
        return;
      }
      response.status(202).json({ accepted, errors });
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : "项目不存在" });
    }
  });

  app.post("/api/knowledge-documents", knowledgeUpload.single("file"), async (request, response) => {
    try {
      if (!request.file) throw new Error("请选择项目知识文件");
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) throw new Error("服务端未配置 OPENAI_API_KEY，知识向量化已停止");
      const result = await knowledgeService.ingest({
        filename: normalizeUploadFilename(request.file.originalname),
        mimeType: request.file.mimetype || "application/octet-stream",
        bytes: request.file.buffer,
        apiKey,
      });
      response.status(result.reused ? 200 : 201).json(result);
    } catch (error) {
      response.status(error instanceof KnowledgeDocumentConflict ? 409 : 422).json({ error: error instanceof Error ? error.message : "项目知识入库失败" });
    }
  });

  app.post("/api/knowledge-search", async (request, response) => {
    try {
      const parsed = KnowledgeSearchSchema.safeParse(request.body);
      if (!parsed.success) throw new Error("请输入至少 2 个字符的知识检索问题");
      if (!await ensureProjectAccess(accessControlStore, request, response, parsed.data.projectId)) return;
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) throw new Error("服务端未配置 OPENAI_API_KEY，知识检索已停止");
      const documentIds = (await projectConfigStore.listKnowledgeBindings(parsed.data.projectId))
        .filter((item) => item.documentStatus === "indexed")
        .map((item) => item.documentId);
      response.json(documentIds.length > 0
        ? await knowledgeService.search(parsed.data.query, apiKey, parsed.data.limit, documentIds)
        : []);
    } catch (error) {
      response.status(422).json({ error: error instanceof Error ? error.message : "项目知识检索失败" });
    }
  });

  app.post("/api/knowledge-documents/:id/reindex", requireRole(accessControlStore, ["admin"]), async (request, response) => {
    const id = String(request.params.id ?? "").trim();
    if (!id) {
      response.status(400).json({ error: "知识文档标识无效" });
      return;
    }
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
      response.status(503).json({ error: "服务端未配置 OPENAI_API_KEY，重建索引已停止" });
      return;
    }
    try {
      response.json(await knowledgeService.reindexDocument(id, apiKey));
    } catch (error) {
      response.status(error instanceof KnowledgeDocumentConflict ? 409 : 422).json({ error: error instanceof Error ? error.message : "重建索引失败" });
    }
  });

  app.delete("/api/knowledge-documents/:id", requireRole(accessControlStore, ["admin"]), async (request, response) => {
    const id = request.params.id;
    if (typeof id !== "string") {
      response.status(400).json({ error: "知识文档标识无效" });
      return;
    }
    try {
      if (!(await knowledgeService.remove(id))) {
        response.status(404).json({ error: "知识文档不存在" });
        return;
      }
      response.status(204).end();
    } catch (error) {
      response.status(error instanceof KnowledgeDocumentConflict ? 409 : 502)
        .json({ error: error instanceof Error ? error.message : "项目知识删除失败" });
    }
  });

}
