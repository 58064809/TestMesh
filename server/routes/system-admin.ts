import { z } from "zod";
import { MODEL } from "../analysis.js";
import { SCHEMATHESIS_VERSION } from "../schemathesis.js";
import { PLAYWRIGHT_VERSION } from "../playwright.js";
import { APPIUM_VERSION, UIAUTOMATOR2_VERSION, WDIO_VERSION } from "../android.js";
import { K6_VERSION } from "../k6.js";
import { ZAP_VERSION } from "../zap.js";
import { requireRole } from "../access-control/auth.js";
import { ProjectMemberRoleSchema, UserRoleSchema, UserStatusSchema } from "../access-control/store.js";
import { SystemSettingsInputSchema } from "../system-settings/store.js";
import { DEFAULT_GEMINI_BASE_URL } from "../llm/model-factory.js";
import type { ServerRouteContext } from "./context.js";

export function registerSystemAdminRoutes(ctx: ServerRouteContext): void {
  const { app, analysisResources, accessControlStore, systemSettingsStore, projectConfigStore } = ctx;

  app.get("/api/health", (_request, response) => {
    response.json({
      ok: true,
      phase: "AT02 UI Automation",
      model: MODEL,
      schemathesisVersion: SCHEMATHESIS_VERSION,
      playwrightVersion: PLAYWRIGHT_VERSION,
      playwrightRunner: "local Node subprocess",
      appiumVersion: APPIUM_VERSION,
      uiautomator2Version: UIAUTOMATOR2_VERSION,
      webdriverioVersion: WDIO_VERSION,
      k6Version: K6_VERSION,
      zapVersion: ZAP_VERSION,
      openaiConfigured: Boolean(process.env.OPENAI_API_KEY),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
      documentParser: "Docling Serve v1",
      testDesignHarness: "Deep Agents createDeepAgent",
      testCaseFormat: "Cucumber Gherkin 42.0.1 (zh-CN)",
      doclingServeUrl: process.env.DOCLING_SERVE_URL ?? "http://127.0.0.1:5001",
      phoenixEnabled: process.env.PHOENIX_ENABLED === "true",
      phoenixEndpoint: process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006",
      knowledgeIndex: "Qdrant 1.19.2",
      knowledgeChunker: "Docling HybridChunker",
      knowledgeEmbedding: "text-embedding-3-small",
    });
  });

  async function probeDependencyHealth() {
    const probeHttp = async (input: { id: string; name: string; url: string; required: boolean }) => {
      const startedAt = Date.now();
      try {
        const result = await fetch(input.url, { signal: AbortSignal.timeout(2_500) });
        return { ...input, status: result.ok ? "ready" as const : "degraded" as const, httpStatus: result.status, latencyMs: Date.now() - startedAt };
      } catch (error) {
        return { ...input, status: "unavailable" as const, latencyMs: Date.now() - startedAt, error: error instanceof Error ? error.message : "连接失败" };
      }
    };
    const phoenixEndpoint = (process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006").replace(/\/$/, "");
    const doclingEndpoint = (process.env.DOCLING_SERVE_URL ?? "http://127.0.0.1:5001").replace(/\/$/, "");
    const qdrantEndpoint = (process.env.QDRANT_URL ?? "http://127.0.0.1:6333").replace(/\/$/, "");
    const [postgres, docling, phoenix, qdrant] = await Promise.all([
      analysisResources.pool.query("SELECT 1").then(() => ({ id: "postgres", name: "PostgreSQL", required: true, status: "ready" as const })).catch((error: unknown) => ({ id: "postgres", name: "PostgreSQL", required: true, status: "unavailable" as const, error: error instanceof Error ? error.message : "数据库连接失败" })),
      probeHttp({ id: "docling", name: "Docling", url: `${doclingEndpoint}/health`, required: true }),
      probeHttp({ id: "phoenix", name: "Phoenix", url: `${phoenixEndpoint}/healthz`, required: process.env.PHOENIX_ENABLED === "true" }),
      probeHttp({ id: "qdrant", name: "Qdrant", url: `${qdrantEndpoint}/healthz`, required: true }),
    ]);
    const hasOpenAi = Boolean(process.env.OPENAI_API_KEY);
    const hasGemini = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
    const services = [postgres, docling, phoenix, qdrant, {
      id: "openai", name: "OpenAI API", required: !hasGemini,
      status: hasOpenAi ? "configured" as const : "unavailable" as const,
    }, {
      id: "gemini", name: "Google AI Studio (Gemini)", required: false,
      status: hasGemini ? "configured" as const : "unavailable" as const,
    }];
    return {
      ok: services.every((service) => !service.required || service.status === "ready" || service.status === "configured"),
      checkedAt: new Date().toISOString(),
      services,
    };
  }

  function sanitizeEndpointOrigin(raw?: string): string {
    if (!raw?.trim()) return "默认官方端点";
    try {
      const parsed = new URL(raw.trim());
      return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    } catch {
      return "自定义端点（已配置）";
    }
  }

  app.get("/api/health/dependencies", async (_request, response) => {
    response.json(await probeDependencyHealth());
  });

  app.get("/api/system-settings", async (_request, response) => {
    try {
      const settings = await systemSettingsStore.getSettings();
      response.json({
        settings,
        runtime: {
          openaiConfigured: Boolean(process.env.OPENAI_API_KEY),
          openaiBaseUrl: sanitizeEndpointOrigin(process.env.OPENAI_BASE_URL),
          geminiConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
          geminiBaseUrl: sanitizeEndpointOrigin(process.env.GEMINI_BASE_URL ?? DEFAULT_GEMINI_BASE_URL),
          doclingServeUrl: sanitizeEndpointOrigin(process.env.DOCLING_SERVE_URL ?? "http://127.0.0.1:5001"),
          qdrantUrl: sanitizeEndpointOrigin(process.env.QDRANT_URL ?? "http://127.0.0.1:6333"),
          phoenixEnabled: process.env.PHOENIX_ENABLED === "true",
          phoenixEndpoint: sanitizeEndpointOrigin(process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006"),
          businessSchema: analysisResources.businessSchema,
          nodeVersion: process.version,
        },
      });
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取系统配置" });
    }
  });

  app.put("/api/system-settings", requireRole(accessControlStore, ["admin"]), async (request, response) => {
    const parsed = SystemSettingsInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "系统配置不合法" });
      return;
    }
    try {
      const updated = await systemSettingsStore.updateSettings(parsed.data, request.user!.displayName || request.user!.username);
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "update_system_settings",
        resourceType: "system_settings",
        resourceId: "default",
        outcome: "allowed",
        details: parsed.data,
      });
      response.json({ settings: updated });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "系统配置保存失败" });
    }
  });

  app.post("/api/system-settings/check-dependencies", async (_request, response) => {
    response.json(await probeDependencyHealth());
  });

  app.get("/api/users/directory", async (request, response) => {
    try {
      if (request.user?.role !== "admin") {
        const memberships = request.user ? await accessControlStore.listUserMemberships(request.user.id) : [];
        const isAnyProjectOwner = memberships.some((item) => item.role === "owner");
        if (!isAnyProjectOwner) {
          response.status(403).json({ error: "仅管理员或项目负责人可浏览成员目录" });
          return;
        }
      }
      const users = await accessControlStore.listUsers();
      response.json(
        users
          .filter((item) => item.status === "active")
          .map(({ id, username, displayName, role }) => ({ id, username, displayName, role })),
      );
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取成员目录" });
    }
  });

  const AdminCreateUserSchema = z.object({
    username: z.string().trim().min(3, "用户名至少 3 个字符").max(64),
    displayName: z.string().trim().min(2, "显示名称至少 2 个字符").max(64),
    email: z.string().trim().max(160).optional().default(""),
    password: z.string().min(8, "密码至少 8 个字符").max(128),
    role: UserRoleSchema,
    status: UserStatusSchema.optional().default("active"),
    projectAssignments: z.array(z.object({
      projectId: z.string().trim().min(1),
      role: ProjectMemberRoleSchema,
    }).strict()).max(50).optional().default([]),
  }).strict();

  const AdminUpdateUserSchema = z.object({
    displayName: z.string().trim().min(2).max(64).optional(),
    email: z.string().trim().max(160).optional(),
    role: UserRoleSchema.optional(),
    status: UserStatusSchema.optional(),
    projectAssignments: z.array(z.object({
      projectId: z.string().trim().min(1),
      role: ProjectMemberRoleSchema,
    }).strict()).max(50).optional(),
  }).strict();

  app.get("/api/admin/users", requireRole(accessControlStore, ["admin"]), async (_request, response) => {
    try {
      response.json(await accessControlStore.listUsers());
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取账号列表" });
    }
  });

  app.post("/api/admin/users", requireRole(accessControlStore, ["admin"]), async (request, response) => {
    const parsed = AdminCreateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "账号信息不合法" });
      return;
    }
    try {
      const created = await accessControlStore.createUser(parsed.data);
      for (const assignment of parsed.data.projectAssignments) {
        await projectConfigStore.getProject(assignment.projectId);
        await accessControlStore.upsertProjectMember(assignment.projectId, created.id, assignment.role, request.user!.username);
      }
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "admin_create_user",
        resourceType: "user",
        resourceId: created.id,
        outcome: "allowed",
        details: { username: created.username, role: created.role, status: created.status },
      });
      response.status(201).json(created);
    } catch (error) {
      const message = error instanceof Error ? error.message : "创建账号失败";
      response.status(message.includes("已被注册") ? 409 : 400).json({ error: message });
    }
  });

  app.put("/api/admin/users/:id", requireRole(accessControlStore, ["admin"]), async (request, response) => {
    const parsed = AdminUpdateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "更新参数不合法" });
      return;
    }
    try {
      const updated = await accessControlStore.updateUser(String(request.params.id), parsed.data);
      if (parsed.data.projectAssignments?.length) {
        for (const assignment of parsed.data.projectAssignments) {
          await projectConfigStore.getProject(assignment.projectId);
          await accessControlStore.upsertProjectMember(assignment.projectId, updated.id, assignment.role, request.user!.username);
        }
      }
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "admin_update_user",
        resourceType: "user",
        resourceId: updated.id,
        outcome: "allowed",
        details: { role: updated.role, status: updated.status },
      });
      response.json(updated);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "更新账号失败" });
    }
  });

  app.post("/api/admin/users/:id/reset-password", requireRole(accessControlStore, ["admin"]), async (request, response) => {
    const parsed = z.object({ newPassword: z.string().min(8, "新密码至少 8 个字符").max(128) }).strict().safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "新密码格式不合法" });
      return;
    }
    try {
      const updated = await accessControlStore.resetPassword(String(request.params.id), parsed.data.newPassword);
      void accessControlStore.audit({
        userId: request.user!.id,
        action: "admin_reset_password",
        resourceType: "user",
        resourceId: updated.id,
        outcome: "allowed",
      });
      response.json({ ok: true, user: updated });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "重置密码失败" });
    }
  });

  app.get("/api/admin/audit-events", requireRole(accessControlStore, ["admin"]), async (request, response) => {
    try {
      const limit = Math.min(100, Math.max(1, Number.parseInt(String(request.query.limit ?? "30"), 10) || 30));
      const offset = Math.max(0, Number.parseInt(String(request.query.offset ?? "0"), 10) || 0);
      const outcomeRaw = String(request.query.outcome ?? "");
      const outcome = ["allowed", "denied", "conflict"].includes(outcomeRaw)
        ? outcomeRaw as "allowed" | "denied" | "conflict"
        : undefined;
      response.json(await accessControlStore.listAuditEvents({ limit, offset, outcome }));
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取审计日志" });
    }
  });
}
