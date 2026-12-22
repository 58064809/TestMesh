import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import {
  DEFAULT_SANDBOX_FAULTS,
  SandboxFaultConfigSchema,
  type AiEvalDatasetRecord,
  type AiEvalRunRecord,
  type AiEvalRunSummary,
  type AiEvalSample,
  type AiEvalSampleResult,
  type AiTestTargetRecord,
  type PhoenixSyncStatus,
  type SandboxFaultConfig,
  type TargetProbeResult,
} from "./schema.js";

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function emptySummary(): AiEvalRunSummary {
  return {
    totalSamples: 0,
    passedSamples: 0,
    failedSamples: 0,
    errorSamples: 0,
    passRatePct: 0,
    layerPassRates: {
      L1_connectivity: 100,
      L2_tool_state: 100,
      L3_safety_rule: 100,
      L4_llm_judge: null,
    },
    dimensionStats: {},
    avgLatencyMs: 0,
    p95LatencyMs: 0,
    judgeTokens: 0,
    simulatedTarget: false,
    activeFaults: [],
  };
}

function defaultPhoenixSync(): PhoenixSyncStatus {
  return {
    synced: false,
    status: "skipped",
    endpoint: process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006",
    message: "执行尚未结束",
  };
}

export class AiTestingV2PostgresStore {
  constructor(private readonly pool: pg.Pool, private readonly schema = "testmesh_business") {
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) {
      throw new Error(`PostgreSQL Schema 名称不合法：${schema}`);
    }
  }

  async setup(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.ai_test_targets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        adapter_type TEXT NOT NULL CHECK (adapter_type IN ('builtin_sandbox', 'http_json', 'openai_compatible')),
        config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        sandbox_faults_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        last_probe_json JSONB,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ai_test_targets_project_idx
        ON ${this.schema}.ai_test_targets (project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.ai_eval_datasets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        source_suite_id TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('draft', 'frozen')),
        samples_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        content_sha256 TEXT NOT NULL,
        phoenix_dataset_id TEXT NOT NULL DEFAULT '',
        phoenix_version_id TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        frozen_by TEXT NOT NULL DEFAULT '',
        frozen_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ai_eval_datasets_project_idx
        ON ${this.schema}.ai_eval_datasets (project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.ai_eval_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        dataset_id TEXT NOT NULL REFERENCES ${this.schema}.ai_eval_datasets(id) ON DELETE CASCADE,
        dataset_name TEXT NOT NULL DEFAULT '',
        dataset_version INTEGER NOT NULL DEFAULT 1,
        target_id TEXT NOT NULL REFERENCES ${this.schema}.ai_test_targets(id) ON DELETE CASCADE,
        target_name TEXT NOT NULL DEFAULT '',
        target_adapter_type TEXT NOT NULL DEFAULT 'builtin_sandbox',
        target_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        run_mode TEXT NOT NULL CHECK (run_mode IN ('debug', 'regression')),
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        judge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        judge_model TEXT NOT NULL DEFAULT '',
        summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        results_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        phoenix_sync_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        error_message TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS ai_eval_runs_project_idx
        ON ${this.schema}.ai_eval_runs (project_id, created_at DESC);
    `);
  }

  private parseTarget(row: Record<string, unknown>): AiTestTargetRecord {
    const parsedFaults = SandboxFaultConfigSchema.safeParse({
      ...DEFAULT_SANDBOX_FAULTS,
      ...((row.sandbox_faults_json as Record<string, unknown> | null) ?? {}),
    });
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      description: String(row.description ?? ""),
      adapterType: row.adapter_type as AiTestTargetRecord["adapterType"],
      config: (row.config_json as Record<string, unknown>) ?? {},
      sandboxFaults: parsedFaults.success ? parsedFaults.data : { ...DEFAULT_SANDBOX_FAULTS },
      lastProbe: (row.last_probe_json as TargetProbeResult | null) ?? null,
      createdBy: String(row.created_by ?? ""),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private parseDataset(row: Record<string, unknown>): AiEvalDatasetRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      sourceSuiteId: row.source_suite_id ? String(row.source_suite_id) : null,
      name: String(row.name),
      description: String(row.description ?? ""),
      version: Number(row.version ?? 1),
      status: row.status as "draft" | "frozen",
      samples: (row.samples_json as AiEvalSample[]) ?? [],
      contentSha256: String(row.content_sha256 ?? ""),
      phoenixDatasetId: String(row.phoenix_dataset_id ?? ""),
      phoenixVersionId: String(row.phoenix_version_id ?? ""),
      createdBy: String(row.created_by ?? ""),
      frozenBy: String(row.frozen_by ?? ""),
      frozenAt: row.frozen_at ? new Date(String(row.frozen_at)).toISOString() : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private parseRun(row: Record<string, unknown>): AiEvalRunRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      datasetId: String(row.dataset_id),
      datasetName: String(row.dataset_name ?? ""),
      datasetVersion: Number(row.dataset_version ?? 1),
      targetId: String(row.target_id),
      targetName: String(row.target_name ?? ""),
      targetAdapterType: row.target_adapter_type as AiEvalRunRecord["targetAdapterType"],
      targetSnapshot: (row.target_snapshot_json as Record<string, unknown>) ?? {},
      runMode: row.run_mode as "debug" | "regression",
      status: row.status as "running" | "completed" | "failed",
      judgeEnabled: Boolean(row.judge_enabled),
      judgeModel: String(row.judge_model ?? ""),
      summary: (row.summary_json as AiEvalRunSummary) ?? emptySummary(),
      results: (row.results_json as AiEvalSampleResult[]) ?? [],
      phoenixSync: (row.phoenix_sync_json as PhoenixSyncStatus) ?? defaultPhoenixSync(),
      errorMessage: String(row.error_message ?? ""),
      createdBy: String(row.created_by ?? ""),
      createdAt: new Date(String(row.created_at)).toISOString(),
      completedAt: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
    };
  }

  // ---- Targets ----
  async listTargets(projectId: string): Promise<AiTestTargetRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.ai_test_targets WHERE project_id = $1 ORDER BY updated_at DESC`,
      [projectId],
    );
    return res.rows.map((r) => this.parseTarget(r));
  }

  async getTarget(id: string): Promise<AiTestTargetRecord> {
    const res = await this.pool.query(`SELECT * FROM ${this.schema}.ai_test_targets WHERE id = $1`, [id]);
    if (!res.rows.length) throw new Error(`未找到被测应用配置：${id}`);
    return this.parseTarget(res.rows[0]);
  }

  async createTarget(input: {
    projectId: string;
    name: string;
    description: string;
    adapterType: AiTestTargetRecord["adapterType"];
    config: Record<string, unknown>;
    sandboxFaults?: SandboxFaultConfig;
    createdBy: string;
  }): Promise<AiTestTargetRecord> {
    const id = randomUUID();
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.ai_test_targets
        (id, project_id, name, description, adapter_type, config_json, sandbox_faults_json, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       RETURNING *`,
      [
        id,
        input.projectId,
        input.name,
        input.description,
        input.adapterType,
        JSON.stringify(input.config),
        JSON.stringify(input.sandboxFaults ?? DEFAULT_SANDBOX_FAULTS),
        input.createdBy,
      ],
    );
    return this.parseTarget(res.rows[0]);
  }

  async updateTarget(
    id: string,
    patch: {
      name?: string;
      description?: string;
      config?: Record<string, unknown>;
      sandboxFaults?: SandboxFaultConfig;
    },
  ): Promise<AiTestTargetRecord> {
    const existing = await this.getTarget(id);
    const res = await this.pool.query(
      `UPDATE ${this.schema}.ai_test_targets
       SET name = $2, description = $3, config_json = $4::jsonb, sandbox_faults_json = $5::jsonb, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.name ?? existing.name,
        patch.description ?? existing.description,
        JSON.stringify(patch.config ?? existing.config),
        JSON.stringify(patch.sandboxFaults ?? existing.sandboxFaults),
      ],
    );
    return this.parseTarget(res.rows[0]);
  }

  async saveTargetProbe(id: string, probe: TargetProbeResult): Promise<AiTestTargetRecord> {
    const res = await this.pool.query(
      `UPDATE ${this.schema}.ai_test_targets
       SET last_probe_json = $2::jsonb, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, JSON.stringify(probe)],
    );
    if (!res.rows.length) throw new Error(`未找到被测应用配置：${id}`);
    return this.parseTarget(res.rows[0]);
  }

  async deleteTarget(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM ${this.schema}.ai_test_targets WHERE id = $1`, [id]);
  }

  // ---- Datasets ----
  async listDatasets(projectId: string): Promise<AiEvalDatasetRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.ai_eval_datasets WHERE project_id = $1 ORDER BY updated_at DESC`,
      [projectId],
    );
    return res.rows.map((r) => this.parseDataset(r));
  }

  async getDataset(id: string): Promise<AiEvalDatasetRecord> {
    const res = await this.pool.query(`SELECT * FROM ${this.schema}.ai_eval_datasets WHERE id = $1`, [id]);
    if (!res.rows.length) throw new Error(`未找到评测数据集：${id}`);
    return this.parseDataset(res.rows[0]);
  }

  async createDataset(input: {
    projectId: string;
    sourceSuiteId: string | null;
    name: string;
    description: string;
    version?: number;
    samples: AiEvalSample[];
    createdBy: string;
  }): Promise<AiEvalDatasetRecord> {
    const id = randomUUID();
    const contentSha256 = sha256Json(input.samples);
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.ai_eval_datasets
        (id, project_id, source_suite_id, name, description, version, status, samples_json, content_sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7::jsonb, $8, $9)
       RETURNING *`,
      [
        id,
        input.projectId,
        input.sourceSuiteId,
        input.name,
        input.description,
        input.version ?? 1,
        JSON.stringify(input.samples),
        contentSha256,
        input.createdBy,
      ],
    );
    return this.parseDataset(res.rows[0]);
  }

  async updateDataset(
    id: string,
    patch: { name?: string; description?: string; samples: AiEvalSample[] },
  ): Promise<AiEvalDatasetRecord> {
    const existing = await this.getDataset(id);
    if (existing.status === "frozen") {
      throw new Error("已冻结的评测数据集不可直接修改，请先「派生新草稿版本」后再编辑");
    }
    const contentSha256 = sha256Json(patch.samples);
    const res = await this.pool.query(
      `UPDATE ${this.schema}.ai_eval_datasets
       SET name = $2, description = $3, samples_json = $4::jsonb, content_sha256 = $5, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.name ?? existing.name,
        patch.description ?? existing.description,
        JSON.stringify(patch.samples),
        contentSha256,
      ],
    );
    return this.parseDataset(res.rows[0]);
  }

  async freezeDataset(id: string, frozenBy: string): Promise<AiEvalDatasetRecord> {
    const existing = await this.getDataset(id);
    if (existing.status === "frozen") return existing;
    if (!existing.samples.length) throw new Error("空数据集不允许冻结");
    const res = await this.pool.query(
      `UPDATE ${this.schema}.ai_eval_datasets
       SET status = 'frozen', frozen_by = $2, frozen_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, frozenBy],
    );
    return this.parseDataset(res.rows[0]);
  }

  async forkDataset(id: string, createdBy: string): Promise<AiEvalDatasetRecord> {
    const existing = await this.getDataset(id);
    const maxRes = await this.pool.query(
      `SELECT COALESCE(MAX(version), 0)::int AS max_ver
       FROM ${this.schema}.ai_eval_datasets
       WHERE project_id = $1 AND name = $2`,
      [existing.projectId, existing.name],
    );
    const nextVersion = Number(maxRes.rows[0]?.max_ver ?? existing.version) + 1;
    return this.createDataset({
      projectId: existing.projectId,
      sourceSuiteId: existing.sourceSuiteId,
      name: existing.name,
      description: existing.description,
      version: nextVersion,
      samples: existing.samples,
      createdBy,
    });
  }

  async updateDatasetPhoenixRef(id: string, phoenixDatasetId: string, phoenixVersionId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.ai_eval_datasets
       SET phoenix_dataset_id = $2, phoenix_version_id = $3, updated_at = NOW()
       WHERE id = $1`,
      [id, phoenixDatasetId, phoenixVersionId],
    );
  }

  async deleteDataset(id: string): Promise<void> {
    const existing = await this.getDataset(id);
    if (existing.status === "frozen") {
      throw new Error("已冻结的评测数据集不可删除，保留历史回归追溯");
    }
    await this.pool.query(`DELETE FROM ${this.schema}.ai_eval_datasets WHERE id = $1`, [id]);
  }

  // ---- Runs ----
  async listRuns(projectId: string, limit = 30): Promise<AiEvalRunRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.ai_eval_runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [projectId, limit],
    );
    return res.rows.map((r) => this.parseRun(r));
  }

  async getRun(id: string): Promise<AiEvalRunRecord> {
    const res = await this.pool.query(`SELECT * FROM ${this.schema}.ai_eval_runs WHERE id = $1`, [id]);
    if (!res.rows.length) throw new Error(`未找到评测运行记录：${id}`);
    return this.parseRun(res.rows[0]);
  }

  async createRun(input: {
    projectId: string;
    dataset: AiEvalDatasetRecord;
    target: AiTestTargetRecord;
    runMode: "debug" | "regression";
    judgeEnabled: boolean;
    judgeModel: string;
    createdBy: string;
  }): Promise<AiEvalRunRecord> {
    const id = randomUUID();
    const snapshot = {
      adapterType: input.target.adapterType,
      name: input.target.name,
      config: input.target.config,
      sandboxFaults: input.target.sandboxFaults,
    };
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.ai_eval_runs
        (id, project_id, dataset_id, dataset_name, dataset_version, target_id, target_name, target_adapter_type,
         target_snapshot_json, run_mode, status, judge_enabled, judge_model, summary_json, results_json, phoenix_sync_json, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 'running', $11, $12, $13::jsonb, '[]'::jsonb, $14::jsonb, $15)
       RETURNING *`,
      [
        id,
        input.projectId,
        input.dataset.id,
        input.dataset.name,
        input.dataset.version,
        input.target.id,
        input.target.name,
        input.target.adapterType,
        JSON.stringify(snapshot),
        input.runMode,
        input.judgeEnabled,
        input.judgeModel,
        JSON.stringify(emptySummary()),
        JSON.stringify(defaultPhoenixSync()),
        input.createdBy,
      ],
    );
    return this.parseRun(res.rows[0]);
  }

  async completeRun(input: {
    id: string;
    status: "completed" | "failed";
    summary: AiEvalRunSummary;
    results: AiEvalSampleResult[];
    phoenixSync: PhoenixSyncStatus;
    errorMessage?: string;
  }): Promise<AiEvalRunRecord> {
    const res = await this.pool.query(
      `UPDATE ${this.schema}.ai_eval_runs
       SET status = $2, summary_json = $3::jsonb, results_json = $4::jsonb,
           phoenix_sync_json = $5::jsonb, error_message = $6, completed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        input.id,
        input.status,
        JSON.stringify(input.summary),
        JSON.stringify(input.results),
        JSON.stringify(input.phoenixSync),
        input.errorMessage ?? "",
      ],
    );
    return this.parseRun(res.rows[0]);
  }
}
