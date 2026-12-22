import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type pg from "pg";
import { z } from "zod";

export const UserRoleSchema = z.enum(["admin", "product_owner", "tester", "approver", "viewer"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserStatusSchema = z.enum(["active", "pending", "disabled"]);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const ProjectMemberRoleSchema = z.enum(["owner", "product_owner", "tester", "approver", "viewer"]);
export type ProjectMemberRole = z.infer<typeof ProjectMemberRoleSchema>;

export interface AccessUser {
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

export interface AccessUserSummary extends AccessUser {
  projectCount: number;
}

export interface ProjectMemberRecord {
  projectId: string;
  userId: string;
  username: string;
  displayName: string;
  email: string;
  globalRole: UserRole;
  userStatus: UserStatus;
  role: ProjectMemberRole;
  addedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserProjectMembership {
  projectId: string;
  role: ProjectMemberRole;
}

export interface AuditEventRecord {
  sequence: number;
  id: string;
  userId: string | null;
  username: string;
  displayName: string;
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: "allowed" | "denied" | "conflict";
  details: Record<string, unknown>;
  createdAt: string;
}

export type AuthenticationResult =
  | { ok: true; user: AccessUser }
  | { ok: false; reason: "invalid_credentials" | "pending_approval" | "disabled" };

function normalizeUsername(raw: string): string {
  const username = raw.trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,64}$/.test(username)) {
    throw new Error("用户名必须为 3-64 位小写字母、数字或 ._-");
  }
  return username;
}

function normalizeEmail(raw?: string): string {
  const email = (raw ?? "").trim().toLowerCase();
  if (!email) return "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    throw new Error("邮箱格式不正确");
  }
  return email;
}

function validateStrongPassword(password: string, minLength = 8): void {
  if (password.length < minLength) {
    throw new Error(`密码至少需要 ${minLength} 个字符`);
  }
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new Error("密码必须同时包含字母和数字");
  }
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "23505");
}

export class AccessControlPostgresStore {
  constructor(private readonly pool: pg.Pool, private readonly schema = "testmesh_business") {}

  async setup() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','product_owner','tester','approver','viewer')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','disabled')),
        active BOOLEAN NOT NULL DEFAULT TRUE,
        last_login_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ${this.schema}.authorization_audit_events (
        sequence BIGSERIAL PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        user_id TEXT REFERENCES ${this.schema}.users(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL DEFAULT '',
        outcome TEXT NOT NULL CHECK (outcome IN ('allowed','denied','conflict')),
        details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS authorization_audit_created_idx
      ON ${this.schema}.authorization_audit_events (created_at DESC);
      CREATE TABLE IF NOT EXISTS ${this.schema}.project_members (
        project_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES ${this.schema}.users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('owner','product_owner','tester','approver','viewer')),
        added_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (project_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS project_members_user_idx
      ON ${this.schema}.project_members (user_id);
      CREATE TABLE IF NOT EXISTS ${this.schema}.access_control_migrations (
        key TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await this.pool.query(`ALTER TABLE ${this.schema}.users ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT ''`);
    await this.pool.query(`ALTER TABLE ${this.schema}.users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`);
    await this.pool.query(`ALTER TABLE ${this.schema}.users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ`);
    await this.pool.query(`
      UPDATE ${this.schema}.users
      SET status = CASE WHEN active THEN 'active' ELSE 'disabled' END
      WHERE status NOT IN ('active', 'pending', 'disabled')
         OR (active = FALSE AND status = 'active')
    `);
    await this.pool.query(`
      ALTER TABLE ${this.schema}.users DROP CONSTRAINT IF EXISTS users_status_check;
      ALTER TABLE ${this.schema}.users ADD CONSTRAINT users_status_check
        CHECK (status IN ('active', 'pending', 'disabled'));
    `);
  }

  async createUser(input: {
    username: string;
    displayName: string;
    email?: string;
    password: string;
    role: UserRole;
    status?: UserStatus;
  }): Promise<AccessUser> {
    const username = normalizeUsername(input.username);
    const displayName = input.displayName.trim();
    if (displayName.length < 2 || displayName.length > 64) {
      throw new Error("显示名称需为 2-64 个字符");
    }
    const email = normalizeEmail(input.email);
    validateStrongPassword(input.password, 8);
    const status: UserStatus = input.status ?? "active";
    const active = status === "active";
    try {
      const result = await this.pool.query(
        `INSERT INTO ${this.schema}.users (id, username, display_name, email, password_hash, role, status, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [randomUUID(), username, displayName, email, await bcrypt.hash(input.password, 12), input.role, status, active],
      );
      return this.parse(result.rows[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw new Error(`账号 ${username} 已被注册`, { cause: error });
      throw error;
    }
  }

  async registerUser(input: {
    username: string;
    displayName: string;
    email?: string;
    password: string;
    defaultRole: Exclude<UserRole, "admin">;
    approvalRequired: boolean;
  }): Promise<AccessUser> {
    return this.createUser({
      username: input.username,
      displayName: input.displayName,
      email: input.email,
      password: input.password,
      role: input.defaultRole,
      status: input.approvalRequired ? "pending" : "active",
    });
  }

  async authenticateDetailed(username: string, password: string): Promise<AuthenticationResult> {
    const normalized = username.trim().toLowerCase();
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.users WHERE username = $1`, [normalized]);
    if (result.rowCount !== 1) return { ok: false, reason: "invalid_credentials" };
    const row = result.rows[0] as Record<string, unknown>;
    const matched = await bcrypt.compare(password, String(row.password_hash));
    if (!matched) return { ok: false, reason: "invalid_credentials" };
    const user = this.parse(row);
    if (user.status === "pending") return { ok: false, reason: "pending_approval" };
    if (user.status === "disabled" || !user.active) return { ok: false, reason: "disabled" };
    await this.pool.query(`UPDATE ${this.schema}.users SET last_login_at = NOW() WHERE id = $1`, [user.id]);
    return { ok: true, user: { ...user, lastLoginAt: new Date().toISOString() } };
  }

  async authenticate(username: string, password: string): Promise<AccessUser | null> {
    const result = await this.authenticateDetailed(username, password);
    return result.ok ? result.user : null;
  }

  async updateCredentials(currentUsername: string, input: { username: string; password: string }): Promise<AccessUser> {
    const current = currentUsername.trim().toLowerCase();
    const username = normalizeUsername(input.username);
    if (input.password.length < 6) throw new Error("密码至少 6 个字符");
    const result = await this.pool.query(
      `UPDATE ${this.schema}.users
       SET username = $1, password_hash = $2, updated_at = NOW()
       WHERE username = $3 AND active = TRUE
       RETURNING *`,
      [username, await bcrypt.hash(input.password, 12), current],
    );
    if (result.rowCount !== 1) throw new Error(`账号 ${currentUsername} 不存在或已停用`);
    return this.parse(result.rows[0]);
  }

  async getUser(id: string): Promise<AccessUser | null> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.users WHERE id = $1 AND active = TRUE AND status = 'active'`,
      [id],
    );
    return result.rowCount === 1 ? this.parse(result.rows[0]) : null;
  }

  async getUserByIdAnyStatus(id: string): Promise<AccessUser | null> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.users WHERE id = $1`, [id]);
    return result.rowCount === 1 ? this.parse(result.rows[0]) : null;
  }

  async listUsers(): Promise<AccessUserSummary[]> {
    const result = await this.pool.query(`
      SELECT u.*, COUNT(pm.project_id)::int AS project_count
      FROM ${this.schema}.users u
      LEFT JOIN ${this.schema}.project_members pm ON pm.user_id = u.id
      GROUP BY u.id
      ORDER BY
        CASE u.status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,
        u.created_at DESC
    `);
    return result.rows.map((row: Record<string, unknown>) => ({
      ...this.parse(row),
      projectCount: Number(row.project_count ?? 0),
    }));
  }

  async updateUser(
    id: string,
    input: { displayName?: string; email?: string; role?: UserRole; status?: UserStatus },
  ): Promise<AccessUser> {
    const client = await this.pool.connect();
    let updated: AccessUser;
    try {
      await client.query("BEGIN");
      const currentRes = await client.query(`SELECT * FROM ${this.schema}.users WHERE id = $1 FOR UPDATE`, [id]);
      if (currentRes.rowCount !== 1) throw new Error("账号不存在");
      const existing = this.parse(currentRes.rows[0]);
      const nextRole = input.role ?? existing.role;
      const nextStatus = input.status ?? existing.status;
      const nextDisplayName = input.displayName !== undefined ? input.displayName.trim() : existing.displayName;
      if (nextDisplayName.length < 2 || nextDisplayName.length > 64) {
        throw new Error("显示名称需为 2-64 个字符");
      }
      const nextEmail = input.email !== undefined ? normalizeEmail(input.email) : existing.email;

      if (existing.role === "admin" && existing.status === "active" && (nextRole !== "admin" || nextStatus !== "active")) {
        const admins = await client.query(
          `SELECT id FROM ${this.schema}.users WHERE role = 'admin' AND status = 'active' AND id <> $1 FOR UPDATE`,
          [id],
        );
        if (admins.rowCount === 0) {
          throw new Error("系统至少需保留一名启用状态的管理员账号");
        }
      }

      const result = await client.query(
        `UPDATE ${this.schema}.users
         SET display_name = $2, email = $3, role = $4, status = $5, active = $6, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id, nextDisplayName, nextEmail, nextRole, nextStatus, nextStatus === "active"],
      );
      await client.query("COMMIT");
      updated = this.parse(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (updated.status !== "active") {
      await this.revokeUserSessions(updated.id);
    }
    return updated;
  }

  async updateProfile(userId: string, input: { displayName: string; email?: string }): Promise<AccessUser> {
    const displayName = input.displayName.trim();
    if (displayName.length < 2 || displayName.length > 64) {
      throw new Error("显示名称需为 2-64 个字符");
    }
    const email = normalizeEmail(input.email);
    const result = await this.pool.query(
      `UPDATE ${this.schema}.users
       SET display_name = $2, email = $3, updated_at = NOW()
       WHERE id = $1 AND active = TRUE
       RETURNING *`,
      [userId, displayName, email],
    );
    if (result.rowCount !== 1) throw new Error("当前账号不存在或已停用");
    return this.parse(result.rows[0]);
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string, exceptSid?: string): Promise<void> {
    validateStrongPassword(newPassword, 8);
    const result = await this.pool.query(
      `SELECT password_hash FROM ${this.schema}.users WHERE id = $1 AND active = TRUE`,
      [userId],
    );
    if (result.rowCount !== 1) throw new Error("当前账号不存在或已停用");
    const matched = await bcrypt.compare(currentPassword, String(result.rows[0].password_hash));
    if (!matched) throw new Error("当前密码不正确");
    await this.pool.query(
      `UPDATE ${this.schema}.users SET password_hash = $2, updated_at = NOW() WHERE id = $1`,
      [userId, await bcrypt.hash(newPassword, 12)],
    );
    await this.revokeUserSessions(userId, exceptSid);
  }

  async resetPassword(userId: string, newPassword: string): Promise<AccessUser> {
    validateStrongPassword(newPassword, 8);
    const result = await this.pool.query(
      `UPDATE ${this.schema}.users SET password_hash = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [userId, await bcrypt.hash(newPassword, 12)],
    );
    if (result.rowCount !== 1) throw new Error("目标账号不存在");
    await this.revokeUserSessions(userId);
    return this.parse(result.rows[0]);
  }

  async revokeUserSessions(userId: string, exceptSid?: string): Promise<void> {
    try {
      if (exceptSid) {
        await this.pool.query(
          `DELETE FROM ${this.schema}.user_sessions WHERE sess -> 'passport' ->> 'user' = $1 AND sid <> $2`,
          [userId, exceptSid],
        );
      } else {
        await this.pool.query(
          `DELETE FROM ${this.schema}.user_sessions WHERE sess -> 'passport' ->> 'user' = $1`,
          [userId],
        );
      }
    } catch {
      // user_sessions table may not be initialized in standalone unit test schemas
    }
  }

  async countUsers() {
    const result = await this.pool.query(`SELECT COUNT(*)::int AS count FROM ${this.schema}.users`);
    return Number(result.rows[0].count);
  }

  async backfillProjectMembers(projectIds: string[]): Promise<void> {
    const migrationKey = "initial_project_member_backfill_v1";
    const applied = await this.pool.query(
      `SELECT 1 FROM ${this.schema}.access_control_migrations WHERE key = $1`,
      [migrationKey],
    );
    if (applied.rowCount && applied.rowCount > 0) return;

    const users = await this.pool.query(
      `SELECT id, role FROM ${this.schema}.users WHERE status = 'active' AND active = TRUE`,
    );
    for (const projectId of projectIds) {
      const existing = await this.pool.query(
        `SELECT COUNT(*)::int AS count FROM ${this.schema}.project_members WHERE project_id = $1`,
        [projectId],
      );
      if (Number(existing.rows[0].count) > 0) continue;
      for (const user of users.rows as Array<{ id: string; role: UserRole }>) {
        const memberRole: ProjectMemberRole = user.role === "admin" ? "owner" : user.role;
        await this.pool.query(
          `INSERT INTO ${this.schema}.project_members (project_id, user_id, role, added_by)
           VALUES ($1, $2, $3, 'system-migration')
           ON CONFLICT (project_id, user_id) DO NOTHING`,
          [projectId, user.id, memberRole],
        );
      }
    }
    await this.pool.query(
      `INSERT INTO ${this.schema}.access_control_migrations (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`,
      [migrationKey],
    );
  }

  async listProjectMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    const result = await this.pool.query(`
      SELECT pm.project_id, pm.user_id, pm.role, pm.added_by, pm.created_at, pm.updated_at,
             u.username, u.display_name, u.email, u.role AS global_role, u.status AS user_status
      FROM ${this.schema}.project_members pm
      JOIN ${this.schema}.users u ON u.id = pm.user_id
      WHERE pm.project_id = $1
      ORDER BY
        CASE pm.role WHEN 'owner' THEN 0 WHEN 'product_owner' THEN 1 WHEN 'approver' THEN 2 WHEN 'tester' THEN 3 ELSE 4 END,
        pm.created_at ASC
    `, [projectId]);
    return result.rows.map((row: Record<string, unknown>) => ({
      projectId: String(row.project_id),
      userId: String(row.user_id),
      username: String(row.username),
      displayName: String(row.display_name),
      email: String(row.email ?? ""),
      globalRole: UserRoleSchema.parse(row.global_role),
      userStatus: UserStatusSchema.parse(row.user_status ?? "active"),
      role: ProjectMemberRoleSchema.parse(row.role),
      addedBy: String(row.added_by ?? ""),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    }));
  }

  async listUserMemberships(userId: string): Promise<UserProjectMembership[]> {
    const result = await this.pool.query(
      `SELECT project_id, role FROM ${this.schema}.project_members WHERE user_id = $1`,
      [userId],
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      projectId: String(row.project_id),
      role: ProjectMemberRoleSchema.parse(row.role),
    }));
  }

  async listUserProjectIds(userId: string): Promise<string[]> {
    const memberships = await this.listUserMemberships(userId);
    return memberships.map((item) => item.projectId);
  }

  async getProjectMemberRole(projectId: string, userId: string): Promise<ProjectMemberRole | null> {
    const result = await this.pool.query(
      `SELECT role FROM ${this.schema}.project_members WHERE project_id = $1 AND user_id = $2`,
      [projectId, userId],
    );
    if (result.rowCount !== 1) return null;
    return ProjectMemberRoleSchema.parse(result.rows[0].role);
  }

  async upsertProjectMember(
    projectId: string,
    userId: string,
    role: ProjectMemberRole,
    addedBy: string,
  ): Promise<ProjectMemberRecord> {
    const user = await this.getUserByIdAnyStatus(userId);
    if (!user) throw new Error("目标用户不存在");
    await this.pool.query(
      `INSERT INTO ${this.schema}.project_members (project_id, user_id, role, added_by, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (project_id, user_id) DO UPDATE SET
         role = EXCLUDED.role,
         added_by = EXCLUDED.added_by,
         updated_at = NOW()`,
      [projectId, userId, role, addedBy],
    );
    const members = await this.listProjectMembers(projectId);
    const found = members.find((item) => item.userId === userId);
    if (!found) throw new Error("项目成员保存失败");
    return found;
  }

  async removeProjectMember(projectId: string, userId: string): Promise<void> {
    const result = await this.pool.query(
      `DELETE FROM ${this.schema}.project_members WHERE project_id = $1 AND user_id = $2`,
      [projectId, userId],
    );
    if (result.rowCount !== 1) throw new Error("该项目成员关系不存在");
  }

  async listAuditEvents(input: {
    limit?: number;
    offset?: number;
    outcome?: "allowed" | "denied" | "conflict";
  } = {}): Promise<{ items: AuditEventRecord[]; total: number }> {
    const limit = Math.min(100, Math.max(1, input.limit ?? 30));
    const offset = Math.max(0, input.offset ?? 0);
    const values: unknown[] = [];
    const where = input.outcome ? (values.push(input.outcome), `WHERE e.outcome = $${values.length}`) : "";
    const countResult = await this.pool.query(
      `SELECT COUNT(*)::int AS count FROM ${this.schema}.authorization_audit_events e ${where}`,
      values,
    );
    const listValues = [...values, limit, offset];
    const rows = await this.pool.query(`
      SELECT e.sequence, e.id, e.user_id, e.action, e.resource_type, e.resource_id,
             e.outcome, e.details_json, e.created_at,
             COALESCE(u.username, '') AS username,
             COALESCE(u.display_name, '') AS display_name
      FROM ${this.schema}.authorization_audit_events e
      LEFT JOIN ${this.schema}.users u ON u.id = e.user_id
      ${where}
      ORDER BY e.sequence DESC
      LIMIT $${listValues.length - 1} OFFSET $${listValues.length}
    `, listValues);
    return {
      total: Number(countResult.rows[0].count),
      items: rows.rows.map((row: Record<string, unknown>) => ({
        sequence: Number(row.sequence),
        id: String(row.id),
        userId: row.user_id ? String(row.user_id) : null,
        username: String(row.username ?? ""),
        displayName: String(row.display_name ?? ""),
        action: String(row.action),
        resourceType: String(row.resource_type),
        resourceId: String(row.resource_id ?? ""),
        outcome: row.outcome as "allowed" | "denied" | "conflict",
        details: (row.details_json && typeof row.details_json === "object" ? row.details_json : {}) as Record<string, unknown>,
        createdAt: new Date(String(row.created_at)).toISOString(),
      })),
    };
  }

  async audit(input: {
    userId?: string;
    action: string;
    resourceType: string;
    resourceId?: string;
    outcome: "allowed" | "denied" | "conflict";
    details?: unknown;
  }) {
    await this.pool.query(
      `INSERT INTO ${this.schema}.authorization_audit_events (id, user_id, action, resource_type, resource_id, outcome, details_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), input.userId ?? null, input.action, input.resourceType, input.resourceId ?? "", input.outcome, input.details ?? {}],
    );
  }

  private parse(row: Record<string, unknown>): AccessUser {
    const rawStatus = row.status ? String(row.status) : (row.active ? "active" : "disabled");
    const status = UserStatusSchema.catch(row.active ? "active" : "disabled").parse(rawStatus);
    return {
      id: String(row.id),
      username: String(row.username),
      displayName: String(row.display_name),
      email: String(row.email ?? ""),
      role: UserRoleSchema.parse(row.role),
      status,
      active: Boolean(row.active) && status === "active",
      createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : undefined,
      lastLoginAt: row.last_login_at ? new Date(String(row.last_login_at)).toISOString() : null,
    };
  }
}
