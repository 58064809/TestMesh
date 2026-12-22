import type pg from "pg";
import { z } from "zod";
import {
  MODEL,
  REQUIREMENT_STAGE1_REASONING_EFFORT,
  REQUIREMENT_STAGE2_REASONING_EFFORT,
} from "../requirement-analysis/config.js";

export const ReasoningEffortSchema = z.enum(["low", "medium", "high"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const RegistrationDefaultRoleSchema = z.enum(["product_owner", "tester", "approver", "viewer"]);
export type RegistrationDefaultRole = z.infer<typeof RegistrationDefaultRoleSchema>;

export const SystemSettingsInputSchema = z.object({
  registrationEnabled: z.boolean().default(true),
  registrationApprovalRequired: z.boolean().default(true),
  defaultNewUserRole: RegistrationDefaultRoleSchema.default("viewer"),
  defaultModel: z.string().trim().min(1, "请填写默认模型名称").max(120).default(MODEL),
  stage1ReasoningEffort: ReasoningEffortSchema.default(REQUIREMENT_STAGE1_REASONING_EFFORT),
  stage2ReasoningEffort: ReasoningEffortSchema.default(REQUIREMENT_STAGE2_REASONING_EFFORT),
  maxUploadFiles: z.number().int().min(1, "附件数量上限至少为 1").max(16, "单次上传上限不能超过 16（受多模态输入上限约束）").default(16),
  maxUploadFileMb: z.number().int().min(1, "单文件大小至少 1 MB").max(50, "单文件大小不能超过 50 MB").default(8),
}).strict();

export type SystemSettingsInput = z.infer<typeof SystemSettingsInputSchema>;

export interface SystemSettingsRecord extends SystemSettingsInput {
  updatedBy: string;
  updatedAt: string | null;
}

export const DEFAULT_SYSTEM_SETTINGS: SystemSettingsInput = {
  registrationEnabled: true,
  registrationApprovalRequired: true,
  defaultNewUserRole: "viewer",
  defaultModel: MODEL,
  stage1ReasoningEffort: REQUIREMENT_STAGE1_REASONING_EFFORT,
  stage2ReasoningEffort: REQUIREMENT_STAGE2_REASONING_EFFORT,
  maxUploadFiles: 16,
  maxUploadFileMb: 8,
};

export interface EffectiveModelSettings {
  model: string;
  stage1ReasoningEffort: ReasoningEffort;
  stage2ReasoningEffort: ReasoningEffort;
  source: "system" | "project_override";
}

export function resolveEffectiveModelSettings(
  system: SystemSettingsInput,
  projectOverride?: {
    enabled?: boolean;
    defaultModel?: string;
    stage1ReasoningEffort?: ReasoningEffort;
    stage2ReasoningEffort?: ReasoningEffort;
  } | null,
): EffectiveModelSettings {
  if (projectOverride?.enabled) {
    return {
      model: projectOverride.defaultModel?.trim() || system.defaultModel,
      stage1ReasoningEffort: projectOverride.stage1ReasoningEffort ?? system.stage1ReasoningEffort,
      stage2ReasoningEffort: projectOverride.stage2ReasoningEffort ?? system.stage2ReasoningEffort,
      source: "project_override",
    };
  }
  return {
    model: system.defaultModel,
    stage1ReasoningEffort: system.stage1ReasoningEffort,
    stage2ReasoningEffort: system.stage2ReasoningEffort,
    source: "system",
  };
}

export class SystemSettingsPostgresStore {
  constructor(private readonly pool: pg.Pool, private readonly schema = "testmesh_business") {}

  async setup(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.system_settings (
        id TEXT PRIMARY KEY,
        settings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  async getSettings(): Promise<SystemSettingsRecord> {
    const result = await this.pool.query(
      `SELECT settings_json, updated_by, updated_at FROM ${this.schema}.system_settings WHERE id = 'default'`,
    );
    if (result.rowCount !== 1) {
      return { ...DEFAULT_SYSTEM_SETTINGS, updatedBy: "", updatedAt: null };
    }
    const row = result.rows[0] as { settings_json?: unknown; updated_by?: unknown; updated_at?: unknown };
    const parsed = SystemSettingsInputSchema.safeParse({
      ...DEFAULT_SYSTEM_SETTINGS,
      ...(row.settings_json && typeof row.settings_json === "object" ? row.settings_json : {}),
    });
    return {
      ...(parsed.success ? parsed.data : DEFAULT_SYSTEM_SETTINGS),
      updatedBy: String(row.updated_by ?? ""),
      updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : null,
    };
  }

  async updateSettings(input: SystemSettingsInput, updatedBy: string): Promise<SystemSettingsRecord> {
    const validated = SystemSettingsInputSchema.parse(input);
    const result = await this.pool.query(
      `INSERT INTO ${this.schema}.system_settings (id, settings_json, updated_by, updated_at)
       VALUES ('default', $1::jsonb, $2, NOW())
       ON CONFLICT (id) DO UPDATE SET
         settings_json = EXCLUDED.settings_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING settings_json, updated_by, updated_at`,
      [JSON.stringify(validated), updatedBy],
    );
    const row = result.rows[0] as { updated_by?: unknown; updated_at?: unknown };
    return {
      ...validated,
      updatedBy: String(row.updated_by ?? updatedBy),
      updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
    };
  }
}
