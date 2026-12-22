import { randomBytes } from "node:crypto";
import express from "express";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import {
  DEFAULT_SYSTEM_SETTINGS,
  SystemSettingsInputSchema,
  SystemSettingsPostgresStore,
  resolveEffectiveModelSettings,
} from "../server/system-settings/store.js";
import { ProjectModelOverrideSchema } from "../server/project-config/schema.js";
import { configureAuthentication, ensureProjectAccess, listAccessibleProjectIds } from "../server/access-control/auth.js";
import { AccessControlPostgresStore, type AccessUser, type ProjectMemberRole } from "../server/access-control/store.js";
import { readAnalysisPostgresConfig } from "../server/requirement-analysis/postgres.js";

function makeMockResponse() {
  let statusCode = 200;
  let body: unknown;
  const response = {
    status(code: number) {
      statusCode = code;
      return response;
    },
    json(payload: unknown) {
      body = payload;
      return response;
    },
  } as unknown as Response;
  return { response, getStatus: () => statusCode, getBody: () => body };
}

describe("system settings & model override contracts", () => {
  it("validates system settings and rejects credential or unknown fields", () => {
    const valid = SystemSettingsInputSchema.parse({
      registrationEnabled: true,
      registrationApprovalRequired: true,
      defaultNewUserRole: "viewer",
      defaultModel: "gpt-6.2-sol",
      stage1ReasoningEffort: "high",
      stage2ReasoningEffort: "low",
      maxUploadFiles: 12,
      maxUploadFileMb: 12,
    });
    expect(valid.maxUploadFiles).toBe(12);
    expect(valid.maxUploadFileMb).toBe(12);

    // Reject admin as self-registration default role
    expect(SystemSettingsInputSchema.safeParse({ ...DEFAULT_SYSTEM_SETTINGS, defaultNewUserRole: "admin" }).success).toBe(false);
    // Reject credential persistence
    expect(SystemSettingsInputSchema.safeParse({ ...DEFAULT_SYSTEM_SETTINGS, apiKey: "sk-secret" }).success).toBe(false);
    expect(SystemSettingsInputSchema.safeParse({ ...DEFAULT_SYSTEM_SETTINGS, openaiApiKey: "sk-secret" }).success).toBe(false);
    // Reject out-of-range upload limits (> 16 exceeds multimodal ceiling)
    expect(SystemSettingsInputSchema.safeParse({ ...DEFAULT_SYSTEM_SETTINGS, maxUploadFiles: 17 }).success).toBe(false);
    expect(SystemSettingsInputSchema.safeParse({ ...DEFAULT_SYSTEM_SETTINGS, maxUploadFileMb: 0 }).success).toBe(false);
  });

  it("resolves effective model settings from system defaults and optional project override", () => {
    const system = {
      ...DEFAULT_SYSTEM_SETTINGS,
      defaultModel: "gpt-6.2-sol",
      stage1ReasoningEffort: "high" as const,
      stage2ReasoningEffort: "low" as const,
    };

    expect(resolveEffectiveModelSettings(system, null)).toEqual({
      model: "gpt-6.2-sol",
      stage1ReasoningEffort: "high",
      stage2ReasoningEffort: "low",
      source: "system",
    });

    expect(resolveEffectiveModelSettings(system, { enabled: false, defaultModel: "other-model" })).toEqual({
      model: "gpt-6.2-sol",
      stage1ReasoningEffort: "high",
      stage2ReasoningEffort: "low",
      source: "system",
    });

    expect(resolveEffectiveModelSettings(system, {
      enabled: true,
      defaultModel: "gpt-6.2-fast",
      stage1ReasoningEffort: "medium",
    })).toEqual({
      model: "gpt-6.2-fast",
      stage1ReasoningEffort: "medium",
      stage2ReasoningEffort: "low",
      source: "project_override",
    });
  });

  it("validates project model override schema strictly", () => {
    expect(ProjectModelOverrideSchema.safeParse(null).success).toBe(true);
    expect(ProjectModelOverrideSchema.safeParse({ enabled: true, defaultModel: "gpt-6.2-sol", stage1ReasoningEffort: "high" }).success).toBe(true);
    expect(ProjectModelOverrideSchema.safeParse({ enabled: true, apiKey: "sk-nope" }).success).toBe(false);
  });
});

describe("project-level RBAC access control", () => {
  const adminUser: AccessUser = { id: "u-admin", username: "admin", displayName: "管理员", email: "", role: "admin", status: "active", active: true };
  const testerUser: AccessUser = { id: "u-tester", username: "tester1", displayName: "测试甲", email: "", role: "tester", status: "active", active: true };

  function makeFakeStore(roles: Record<string, ProjectMemberRole | null>) {
    const audits: Array<Record<string, unknown>> = [];
    const store = {
      getProjectMemberRole: vi.fn(async (projectId: string, userId: string) => roles[`${projectId}:${userId}`] ?? null),
      listUserProjectIds: vi.fn(async (userId: string) =>
        Object.entries(roles)
          .filter(([key, value]) => key.endsWith(`:${userId}`) && value !== null)
          .map(([key]) => key.split(":")[0]),
      ),
      audit: vi.fn(async (event: Record<string, unknown>) => { audits.push(event); }),
    } as unknown as AccessControlPostgresStore;
    return { store, audits };
  }

  it("grants full-site admin access to any project without explicit membership", async () => {
    const { store } = makeFakeStore({});
    expect(await listAccessibleProjectIds(store, adminUser)).toBeUndefined();

    const mockRes = makeMockResponse();
    const ok = await ensureProjectAccess(store, { user: adminUser, method: "PUT", path: "/api/projects/p1" } as Request, mockRes.response, "p1", ["owner"]);
    expect(ok).toBe(true);
    expect(mockRes.getStatus()).toBe(200);
  });

  it("blocks non-members with 403 and records a denied audit event", async () => {
    const { store, audits } = makeFakeStore({ "p1:u-tester": "tester" });
    expect(await listAccessibleProjectIds(store, testerUser)).toEqual(["p1"]);

    const mockRes = makeMockResponse();
    const ok = await ensureProjectAccess(store, { user: testerUser, method: "GET", path: "/api/projects/p2" } as Request, mockRes.response, "p2");
    expect(ok).toBe(false);
    expect(mockRes.getStatus()).toBe(403);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ outcome: "denied", resourceType: "project", resourceId: "p2" });
  });

  it("enforces project-level role restrictions for viewer vs owner", async () => {
    const { store, audits } = makeFakeStore({
      "p1:u-tester": "viewer",
      "p2:u-tester": "owner",
    });

    // Viewer can read p1
    const readRes = makeMockResponse();
    expect(await ensureProjectAccess(store, { user: testerUser, method: "GET", path: "/api/projects/p1" } as Request, readRes.response, "p1")).toBe(true);

    // Viewer cannot write p1
    const writeRes = makeMockResponse();
    expect(await ensureProjectAccess(store, { user: testerUser, method: "POST", path: "/api/projects/p1/environments" } as Request, writeRes.response, "p1", ["owner", "tester"])).toBe(false);
    expect(writeRes.getStatus()).toBe(403);
    expect(audits).toHaveLength(1);

    // Owner can manage p2
    const ownerRes = makeMockResponse();
    expect(await ensureProjectAccess(store, { user: testerUser, method: "POST", path: "/api/projects/p2/members" } as Request, ownerRes.response, "p2", ["owner"])).toBe(true);

    // Fail-closed when projectId is empty for non-admin
    const emptyProjRes = makeMockResponse();
    expect(await ensureProjectAccess(store, { user: testerUser, method: "GET", path: "/api/analyses/legacy" } as Request, emptyProjRes.response, "")).toBe(false);
    expect(emptyProjRes.getStatus()).toBe(403);
  });
});

const hasLocalPostgres = Boolean(process.env.PG_LOCAL_PASSWORD);

describe.skipIf(!hasLocalPostgres)("platform foundation PostgreSQL integration", () => {
  it("persists registration approval lifecycle, last-admin guard, project members, and system settings", async () => {
    const config = readAnalysisPostgresConfig(process.env);
    const schema = `tm_pf_${randomBytes(4).toString("hex")}`;
    const pool = new pg.Pool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      const accessStore = new AccessControlPostgresStore(pool, schema);
      const settingsStore = new SystemSettingsPostgresStore(pool, schema);
      await accessStore.setup();
      await settingsStore.setup();

      // 1. Admin creation & last-admin protection
      const admin = await accessStore.createUser({
        username: "rootadmin",
        displayName: "系统管理员",
        email: "admin@testmesh.local",
        password: "AdminPassword123",
        role: "admin",
      });
      await expect(accessStore.updateUser(admin.id, { status: "disabled" })).rejects.toThrow("至少需保留一名启用状态的管理员");

      // 2. Pending registration blocked at login until approved
      const pending = await accessStore.registerUser({
        username: "alice_qa",
        displayName: "爱丽丝",
        email: "alice@testmesh.local",
        password: "AlicePassword9",
        defaultRole: "viewer",
        approvalRequired: true,
      });
      expect(pending.status).toBe("pending");
      expect(await accessStore.authenticateDetailed("alice_qa", "AlicePassword9")).toEqual({ ok: false, reason: "pending_approval" });

      // Approve & upgrade role
      const approved = await accessStore.updateUser(pending.id, { status: "active", role: "tester" });
      expect(approved.status).toBe("active");
      const authOk = await accessStore.authenticateDetailed("alice_qa", "AlicePassword9");
      expect(authOk.ok).toBe(true);

      // 3. Password change & profile update
      await accessStore.updateProfile(approved.id, { displayName: "爱丽丝QA", email: "alice2@testmesh.local" });
      await accessStore.changePassword(approved.id, "AlicePassword9", "NewAlicePass88");
      expect((await accessStore.authenticateDetailed("alice_qa", "AlicePassword9")).ok).toBe(false);
      expect((await accessStore.authenticateDetailed("alice_qa", "NewAlicePass88")).ok).toBe(true);

      // 4. Project membership isolation & one-time backfill marker
      await accessStore.backfillProjectMembers(["proj-legacy"]);
      expect(await accessStore.getProjectMemberRole("proj-legacy", approved.id)).toBe("tester");
      // Second call (e.g. after restart) must NOT backfill new admin-only projects
      await accessStore.backfillProjectMembers(["proj-legacy", "proj-admin-only"]);
      expect(await accessStore.getProjectMemberRole("proj-admin-only", approved.id)).toBeNull();

      await accessStore.upsertProjectMember("proj-1", approved.id, "owner", admin.username);
      expect(await accessStore.getProjectMemberRole("proj-1", approved.id)).toBe("owner");
      expect(await accessStore.listUserProjectIds(approved.id)).toContain("proj-1");
      await accessStore.removeProjectMember("proj-1", approved.id);
      expect(await accessStore.getProjectMemberRole("proj-1", approved.id)).toBeNull();

      // 5. System settings persistence
      const initialSettings = await settingsStore.getSettings();
      expect(initialSettings.registrationEnabled).toBe(true);
      const updatedSettings = await settingsStore.updateSettings({
        ...DEFAULT_SYSTEM_SETTINGS,
        registrationApprovalRequired: false,
        defaultModel: "gpt-6.2-custom",
        maxUploadFiles: 12,
      }, admin.displayName);
      expect(updatedSettings.defaultModel).toBe("gpt-6.2-custom");
      expect((await settingsStore.getSettings()).maxUploadFiles).toBe(12);

      // 6. Real HTTP session cookie persistence in production mode over local HTTP (secure: "auto")
      const app = express();
      app.use(express.json());
      const authHandle = configureAuthentication({
        app,
        pool,
        store: accessStore,
        settingsStore,
        businessSchema: schema,
        sessionSecret: "0123456789abcdef0123456789abcdef",
        production: true,
        secureCookies: undefined,
      });
      const server = await new Promise<import("node:http").Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const base = `http://127.0.0.1:${port}`;
        const loginRes = await fetch(`${base}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Connection: "close" },
          body: JSON.stringify({ username: "rootadmin", password: "AdminPassword123" }),
        });
        expect(loginRes.status).toBe(200);
        const setCookie = loginRes.headers.get("set-cookie") ?? "";
        expect(setCookie).toContain("testmesh.sid=");
        const sidCookie = setCookie.split(";")[0];
        const sessionRes = await fetch(`${base}/api/auth/session`, {
          headers: { Cookie: sidCookie, Connection: "close" },
        });
        expect(sessionRes.status).toBe(200);
        const sessionBody = await sessionRes.json() as { user?: { username?: string } };
        expect(sessionBody.user?.username).toBe("rootadmin");
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        authHandle.close();
      }
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await pool.end();
    }
  }, 25_000);
});
