import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import type { Express, NextFunction, Request, Response } from "express";
import type pg from "pg";
import { z } from "zod";
import type {
  AccessControlPostgresStore,
  AccessUser,
  ProjectMemberRole,
  UserRole,
  UserStatus,
} from "./store.js";
import { DEFAULT_SYSTEM_SETTINGS, type SystemSettingsPostgresStore } from "../system-settings/store.js";

declare global {
  // Passport augments Express through this namespace; explicit fields avoid an empty marker interface.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface User {
      id: string;
      username: string;
      displayName: string;
      email: string;
      role: UserRole;
      status: UserStatus;
      active: boolean;
      createdAt?: string;
      lastLoginAt?: string | null;
    }
  }
}

const RegisterInputSchema = z.object({
  username: z.string().trim().min(3, "用户名至少 3 个字符").max(64),
  displayName: z.string().trim().min(2, "显示名称至少 2 个字符").max(64),
  email: z.string().trim().max(160).optional().default(""),
  password: z.string().min(8, "密码至少 8 个字符").max(128),
}).strict();

const ProfileInputSchema = z.object({
  displayName: z.string().trim().min(2, "显示名称至少 2 个字符").max(64),
  email: z.string().trim().max(160).optional().default(""),
}).strict();

const ChangePasswordInputSchema = z.object({
  currentPassword: z.string().min(1, "请输入当前密码"),
  newPassword: z.string().min(8, "新密码至少 8 个字符").max(128),
}).strict();

const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = 25;

function createAuthRateLimiter() {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (request: Request, response: Response, next: NextFunction) => {
    const key = `${request.path}:${request.ip || request.socket.remoteAddress || "local"}`;
    const now = Date.now();
    const current = buckets.get(key);
    if (!current || now >= current.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + AUTH_WINDOW_MS });
      next();
      return;
    }
    if (current.count >= AUTH_MAX_ATTEMPTS) {
      response.status(429).json({ error: "操作过于频繁，请稍后再试" });
      return;
    }
    current.count += 1;
    next();
  };
}

export function configureAuthentication(input: {
  app: Express;
  pool: pg.Pool;
  store: AccessControlPostgresStore;
  settingsStore?: SystemSettingsPostgresStore;
  sessionSecret: string;
  production: boolean;
  secureCookies?: boolean | "auto";
  businessSchema: string;
}) {
  if (input.sessionSecret.length < 32) throw new Error("TESTMESH_SESSION_SECRET 至少需要 32 个字符");
  const PgSession = connectPgSimple(session);
  passport.use(new LocalStrategy(async (username, password, done) => {
    try {
      const result = await input.store.authenticateDetailed(username, password);
      if (result.ok) {
        done(null, result.user);
      } else {
        done(null, false, { message: result.reason });
      }
    } catch (error) { done(error); }
  }));
  passport.serializeUser((user, done) => done(null, user.id));
  passport.deserializeUser(async (id: string, done) => {
    try { done(null, await input.store.getUser(id) || false); } catch (error) { done(error); }
  });
  const cookieSecure: boolean | "auto" = input.secureCookies !== undefined
    ? input.secureCookies
    : (input.production ? "auto" : false);
  if (input.production) {
    input.app.set("trust proxy", 1);
  }
  const sessionStore = new PgSession({
    pool: input.pool,
    tableName: "user_sessions",
    schemaName: input.businessSchema,
    createTableIfMissing: true,
  });
  input.app.use(session({
    store: sessionStore,
    name: "testmesh.sid",
    secret: input.sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: "lax", secure: cookieSecure, maxAge: 8 * 60 * 60 * 1000 },
  }));
  input.app.use(passport.initialize());
  input.app.use(passport.session());

  const authRateLimit = createAuthRateLimiter();

  input.app.get("/api/auth/registration-policy", async (_request, response) => {
    try {
      const settings = input.settingsStore ? await input.settingsStore.getSettings() : DEFAULT_SYSTEM_SETTINGS;
      response.json({
        registrationEnabled: settings.registrationEnabled,
        registrationApprovalRequired: settings.registrationApprovalRequired,
        defaultNewUserRole: settings.defaultNewUserRole,
      });
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "无法读取注册策略" });
    }
  });

  input.app.post("/api/auth/register", authRateLimit, async (request, response, next) => {
    try {
      const settings = input.settingsStore ? await input.settingsStore.getSettings() : DEFAULT_SYSTEM_SETTINGS;
      if (!settings.registrationEnabled) {
        void input.store.audit({ action: "register", resourceType: "user", outcome: "denied", details: { reason: "registration_disabled" } });
        response.status(403).json({ error: "管理员已关闭自助注册，请联系管理员创建账号" });
        return;
      }
      const parsed = RegisterInputSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues[0]?.message ?? "注册信息不合法" });
        return;
      }
      const user = await input.store.registerUser({
        ...parsed.data,
        defaultRole: settings.defaultNewUserRole,
        approvalRequired: settings.registrationApprovalRequired,
      });
      void input.store.audit({
        userId: user.id,
        action: "register",
        resourceType: "user",
        resourceId: user.id,
        outcome: "allowed",
        details: { status: user.status, role: user.role },
      });
      if (user.status === "active") {
        request.logIn(user, (loginError) => {
          if (loginError) return next(loginError);
          response.status(201).json({ user, requiresApproval: false });
        });
        return;
      }
      response.status(201).json({
        user,
        requiresApproval: true,
        message: "注册申请已提交，等待管理员审核通过后即可登录",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "注册失败";
      response.status(message.includes("已被注册") ? 409 : 400).json({ error: message });
    }
  });

  input.app.post("/api/auth/login", authRateLimit, (request, response, next) => {
    passport.authenticate("local", (error: unknown, user: AccessUser | false, info?: { message?: string }) => {
      if (error) return next(error);
      if (!user) {
        const reason = info?.message ?? "invalid_credentials";
        void input.store.audit({
          action: "login",
          resourceType: "session",
          outcome: "denied",
          details: { username: String(request.body?.username ?? ""), reason },
        });
        if (reason === "pending_approval") {
          response.status(403).json({ error: "该账号正在等待管理员审核，审核通过后即可登录" });
          return;
        }
        if (reason === "disabled") {
          response.status(403).json({ error: "该账号已被停用，请联系管理员" });
          return;
        }
        response.status(401).json({ error: "用户名或密码错误" });
        return;
      }
      request.logIn(user, (loginError) => {
        if (loginError) return next(loginError);
        void input.store.audit({ userId: user.id, action: "login", resourceType: "session", outcome: "allowed" });
        response.json({ user });
      });
    })(request, response, next);
  });

  input.app.post("/api/auth/logout", (request, response, next) => {
    const userId = request.user?.id;
    request.logout((error) => {
      if (error) return next(error);
      request.session.destroy((destroyError) => {
        if (destroyError) return next(destroyError);
        if (userId) void input.store.audit({ userId, action: "logout", resourceType: "session", outcome: "allowed" });
        response.clearCookie("testmesh.sid");
        response.status(204).end();
      });
    });
  });

  input.app.get("/api/auth/session", async (request, response) => {
    if (!request.user) { response.status(401).json({ error: "尚未登录" }); return; }
    try {
      const memberships = await input.store.listUserMemberships(request.user.id);
      response.json({ user: request.user, memberships });
    } catch {
      response.json({ user: request.user, memberships: [] });
    }
  });

  input.app.put("/api/auth/profile", requireAuthenticated, async (request, response) => {
    const parsed = ProfileInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "个人资料不合法" });
      return;
    }
    try {
      const updated = await input.store.updateProfile(request.user!.id, parsed.data);
      void input.store.audit({
        userId: updated.id,
        action: "update_profile",
        resourceType: "user",
        resourceId: updated.id,
        outcome: "allowed",
      });
      response.json({ user: updated });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "资料更新失败" });
    }
  });

  input.app.put("/api/auth/password", requireAuthenticated, async (request, response) => {
    const parsed = ChangePasswordInputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "密码格式不合法" });
      return;
    }
    try {
      await input.store.changePassword(request.user!.id, parsed.data.currentPassword, parsed.data.newPassword, request.sessionID);
      void input.store.audit({
        userId: request.user!.id,
        action: "change_password",
        resourceType: "user",
        resourceId: request.user!.id,
        outcome: "allowed",
      });
      response.json({ ok: true });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "修改密码失败" });
    }
  });

  return {
    close: () => sessionStore.close(),
  };
}

export function requireAuthenticated(request: Request, response: Response, next: NextFunction) {
  if (!request.user) { response.status(401).json({ error: "请先登录 TestMesh" }); return; }
  next();
}

export function requireRole(store: AccessControlPostgresStore, roles: UserRole[]) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (!request.user) { response.status(401).json({ error: "请先登录 TestMesh" }); return; }
    if (!roles.includes(request.user.role)) {
      void store.audit({ userId: request.user.id, action: request.method, resourceType: request.path, outcome: "denied", details: { requiredRoles: roles, actualRole: request.user.role } });
      response.status(403).json({ error: `当前角色 ${request.user.role} 无权执行此操作` });
      return;
    }
    next();
  };
}

export async function listAccessibleProjectIds(
  store: AccessControlPostgresStore,
  user: Express.User | undefined,
): Promise<string[] | undefined> {
  if (!user) return [];
  if (user.role === "admin") return undefined;
  return store.listUserProjectIds(user.id);
}

export async function ensureProjectAccess(
  store: AccessControlPostgresStore,
  request: Request,
  response: Response,
  projectId: string,
  allowedRoles?: ProjectMemberRole[],
): Promise<boolean> {
  if (!request.user) {
    response.status(401).json({ error: "请先登录 TestMesh" });
    return false;
  }
  if (request.user.role === "admin") return true;
  if (!projectId) {
    void store.audit({
      userId: request.user.id,
      action: request.method,
      resourceType: "project",
      resourceId: "",
      outcome: "denied",
      details: { path: request.path, reason: "missing_project_scope" },
    });
    response.status(403).json({ error: "未绑定项目的历史资源仅全站管理员可访问" });
    return false;
  }
  const memberRole = await store.getProjectMemberRole(projectId, request.user.id);
  if (!memberRole) {
    void store.audit({
      userId: request.user.id,
      action: request.method,
      resourceType: "project",
      resourceId: projectId,
      outcome: "denied",
      details: { path: request.path, reason: "not_project_member" },
    });
    response.status(403).json({ error: "你不是该项目成员，无权访问该项目资源" });
    return false;
  }
  if (allowedRoles && !allowedRoles.includes(memberRole)) {
    void store.audit({
      userId: request.user.id,
      action: request.method,
      resourceType: "project",
      resourceId: projectId,
      outcome: "denied",
      details: { path: request.path, requiredProjectRoles: allowedRoles, actualProjectRole: memberRole },
    });
    response.status(403).json({ error: `你在该项目中的角色为 ${memberRole}，无权执行此操作` });
    return false;
  }
  return true;
}
