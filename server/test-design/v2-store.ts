import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PhoenixTraceReference } from "../observability/phoenix.js";
import { computeSuiteMetrics, repairDeterministicGherkin, type CompactRequirementContext } from "./v2-engine.js";
import {
  TestCaseSuiteDocumentV2Schema,
  TestStrategyDocumentV2Schema,
  type TestCaseSuiteDocumentV2,
  type TestDesignPlanRecord,
  type TestDesignSuiteRecord,
  type TestDesignUsage,
  type TestDesignV2JobKind,
  type TestDesignV2JobRecord,
  type TestDesignV2JobStatus,
  type TestStrategyDocumentV2,
} from "./v2-schema.js";

const EMPTY_USAGE: TestDesignUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 };

export class TestDesignV2PostgresStore {
  constructor(private readonly pool: pg.Pool, private readonly schema = "testmesh_business") {}

  async setup(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.test_design_v2_plans (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        source_type TEXT NOT NULL CHECK (source_type IN ('analysis', 'baseline')),
        analysis_id TEXT NOT NULL,
        baseline_id TEXT,
        title TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved')),
        model TEXT NOT NULL,
        document_json JSONB NOT NULL,
        usage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        approved_by TEXT NOT NULL DEFAULT '',
        approved_at TIMESTAMPTZ,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, analysis_id, version)
      );
      CREATE INDEX IF NOT EXISTS test_design_v2_plans_project_idx
      ON ${this.schema}.test_design_v2_plans (project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.test_design_v2_suites (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES ${this.schema}.test_design_v2_plans(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        baseline_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved')),
        model TEXT NOT NULL,
        document_json JSONB NOT NULL,
        usage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        approved_by TEXT NOT NULL DEFAULT '',
        approved_at TIMESTAMPTZ,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (plan_id, version)
      );
      CREATE INDEX IF NOT EXISTS test_design_v2_suites_plan_idx
      ON ${this.schema}.test_design_v2_suites (plan_id, version DESC);
    `);
    await this.pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS test_design_v2_plans_version_uq
      ON ${this.schema}.test_design_v2_plans (project_id, analysis_id, version);
      CREATE UNIQUE INDEX IF NOT EXISTS test_design_v2_suites_version_uq
      ON ${this.schema}.test_design_v2_suites (plan_id, version);
      ALTER TABLE ${this.schema}.test_design_v2_plans
        ADD COLUMN IF NOT EXISTS trace_provider TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS trace_project_name TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS trace_id TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS prompt_version TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS prompt_sha256 TEXT NOT NULL DEFAULT '';
      ALTER TABLE ${this.schema}.test_design_v2_suites
        ADD COLUMN IF NOT EXISTS trace_provider TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS trace_project_name TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS trace_id TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS prompt_version TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS prompt_sha256 TEXT NOT NULL DEFAULT '';
      CREATE TABLE IF NOT EXISTS ${this.schema}.test_design_v2_jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('plan', 'cases')),
        plan_id TEXT,
        source_type TEXT NOT NULL DEFAULT '',
        analysis_id TEXT NOT NULL DEFAULT '',
        baseline_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        stage TEXT NOT NULL DEFAULT '',
        stage_detail TEXT NOT NULL DEFAULT '',
        result_plan_id TEXT,
        result_suite_id TEXT,
        error_message TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS test_design_v2_jobs_project_idx
      ON ${this.schema}.test_design_v2_jobs (project_id, created_at DESC);
      UPDATE ${this.schema}.test_design_v2_jobs
      SET status = 'failed',
          stage = 'interrupted',
          stage_detail = '服务端重启导致任务中断',
          error_message = '服务端重启导致后台任务中断，请重新发起生成',
          updated_at = NOW(),
          finished_at = NOW()
      WHERE status = 'running';
    `);
  }

  async createPlan(input: {
    projectId: string;
    sourceType: "analysis" | "baseline";
    analysisId: string;
    baselineId: string | null;
    title: string;
    model: string;
    document: TestStrategyDocumentV2;
    usage: TestDesignUsage;
    durationMs: number;
    createdBy: string;
    trace?: PhoenixTraceReference;
    promptVersion?: string;
    promptSha256?: string;
  }): Promise<TestDesignPlanRecord> {
    const validated = TestStrategyDocumentV2Schema.parse(input.document);
    const id = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `tdv2-plan:${input.projectId}:${input.analysisId}`,
      ]);
      const versionResult = await client.query(
        `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_version
         FROM ${this.schema}.test_design_v2_plans
         WHERE project_id = $1 AND analysis_id = $2`,
        [input.projectId, input.analysisId],
      );
      const version = Number(versionResult.rows[0]?.next_version ?? 1);
      const result = await client.query(
        `INSERT INTO ${this.schema}.test_design_v2_plans
          (id, project_id, source_type, analysis_id, baseline_id, title, version, status, model, document_json, usage_json, duration_ms, created_by, trace_provider, trace_project_name, trace_id, prompt_version, prompt_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16, $17)
         RETURNING *`,
        [
          id,
          input.projectId,
          input.sourceType,
          input.analysisId,
          input.baselineId,
          input.title.trim() || "测试策略方案",
          version,
          input.model,
          JSON.stringify(validated),
          JSON.stringify(input.usage),
          Math.max(0, Math.round(input.durationMs)),
          input.createdBy,
          input.trace?.provider ?? "",
          input.trace?.projectName ?? "",
          input.trace?.traceId ?? "",
          input.promptVersion ?? "",
          input.promptSha256 ?? "",
        ],
      );
      await client.query("COMMIT");
      return this.parsePlan(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listPlans(input: { projectId?: string; allowedProjectIds?: string[] } = {}): Promise<TestDesignPlanRecord[]> {
    if (input.allowedProjectIds && input.allowedProjectIds.length === 0) return [];
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (input.projectId?.trim()) {
      values.push(input.projectId.trim());
      conditions.push(`project_id = $${values.length}`);
    }
    if (input.allowedProjectIds) {
      values.push(input.allowedProjectIds);
      conditions.push(`project_id = ANY($${values.length}::text[])`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_plans ${where} ORDER BY created_at DESC LIMIT 100`,
      values,
    );
    return result.rows.map((row) => this.parsePlan(row));
  }

  async getPlan(id: string): Promise<TestDesignPlanRecord> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_plans WHERE id = $1`,
      [id],
    );
    if (result.rowCount !== 1) throw new Error(`测试策略方案 ${id} 不存在`);
    return this.parsePlan(result.rows[0]);
  }

  async listApprovedPlans(baselineId?: string): Promise<TestDesignPlanRecord[]> {
    const values: unknown[] = [];
    const conditions = ["status = 'approved'"];
    if (baselineId?.trim()) {
      values.push(baselineId.trim());
      conditions.push(`baseline_id = $${values.length}`);
    }
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_plans WHERE ${conditions.join(" AND ")} ORDER BY approved_at DESC NULLS LAST, created_at DESC LIMIT 100`,
      values,
    );
    return result.rows.map((row) => this.parsePlan(row));
  }

  async getApprovedPlan(id: string): Promise<TestDesignPlanRecord | null> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_plans WHERE id = $1 AND status = 'approved'`,
      [id],
    );
    return result.rowCount === 1 ? this.parsePlan(result.rows[0]) : null;
  }

  async updateDraftPlanDocument(id: string, document: TestStrategyDocumentV2): Promise<TestDesignPlanRecord> {
    const validated = TestStrategyDocumentV2Schema.parse(document);
    const result = await this.pool.query(
      `UPDATE ${this.schema}.test_design_v2_plans
       SET document_json = $2::jsonb, updated_at = NOW()
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [id, JSON.stringify(validated)],
    );
    if (result.rowCount !== 1) {
      throw new Error("测试策略不存在或已批准冻结，不可修改");
    }
    return this.parsePlan(result.rows[0]);
  }

  async bindPlanBaseline(id: string, baselineId: string): Promise<TestDesignPlanRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query(
        `SELECT * FROM ${this.schema}.test_design_v2_plans WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (current.rowCount !== 1) throw new Error(`测试策略方案 ${id} 不存在`);
      const existing = this.parsePlan(current.rows[0]);
      if (existing.baselineId && existing.baselineId !== baselineId) {
        throw new Error("该测试策略已绑定需求基线，不可覆盖为其他基线");
      }
      if (existing.status === "approved" && existing.baselineId) {
        await client.query("COMMIT");
        return existing;
      }
      const result = await client.query(
        `UPDATE ${this.schema}.test_design_v2_plans
         SET baseline_id = $2, source_type = 'baseline', updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id, baselineId],
      );
      await client.query(
        `UPDATE ${this.schema}.test_design_v2_suites
         SET baseline_id = $2, updated_at = NOW()
         WHERE plan_id = $1 AND baseline_id IS NULL AND status = 'draft'`,
        [id, baselineId],
      );
      await client.query("COMMIT");
      return this.parsePlan(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async approvePlan(id: string, approvedBy: string): Promise<TestDesignPlanRecord> {
    if (!approvedBy.trim()) throw new Error("缺少批准人身份");
    const result = await this.pool.query(
      `UPDATE ${this.schema}.test_design_v2_plans
       SET status = 'approved', approved_by = $2, approved_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [id, approvedBy.trim()],
    );
    if (result.rowCount === 1) return this.parsePlan(result.rows[0]);
    return this.getPlan(id);
  }

  async createSuite(input: {
    planId: string;
    projectId: string;
    baselineId: string | null;
    model: string;
    document: TestCaseSuiteDocumentV2;
    usage: TestDesignUsage;
    durationMs: number;
    createdBy: string;
    trace?: PhoenixTraceReference;
    promptVersion?: string;
    promptSha256?: string;
  }): Promise<TestDesignSuiteRecord> {
    const validated = TestCaseSuiteDocumentV2Schema.parse(input.document);
    const id = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`tdv2-suite:${input.planId}`]);
      const parent = await client.query(`SELECT project_id, baseline_id FROM ${this.schema}.test_design_v2_plans WHERE id = $1 FOR SHARE`, [input.planId]);
      if (parent.rows[0]?.project_id !== input.projectId || parent.rows[0].baseline_id !== input.baselineId) {
        throw new Error("生成期间策略的项目或需求基线发生变化，请刷新后重试");
      }
      const versionResult = await client.query(
        `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_version
         FROM ${this.schema}.test_design_v2_suites
         WHERE plan_id = $1`,
        [input.planId],
      );
      const version = Number(versionResult.rows[0]?.next_version ?? 1);
      const result = await client.query(
        `INSERT INTO ${this.schema}.test_design_v2_suites
          (id, plan_id, project_id, baseline_id, version, status, model, document_json, usage_json, duration_ms, created_by, trace_provider, trace_project_name, trace_id, prompt_version, prompt_sha256)
         VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13, $14, $15)
         RETURNING *`,
        [
          id,
          input.planId,
          input.projectId,
          input.baselineId,
          version,
          input.model,
          JSON.stringify(validated),
          JSON.stringify(input.usage),
          Math.max(0, Math.round(input.durationMs)),
          input.createdBy,
          input.trace?.provider ?? "",
          input.trace?.projectName ?? "",
          input.trace?.traceId ?? "",
          input.promptVersion ?? "",
          input.promptSha256 ?? "",
        ],
      );
      await client.query("COMMIT");
      return this.parseSuite(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listSuites(input: { planId?: string; planIds?: string[]; projectId?: string; allowedProjectIds?: string[] } = {}): Promise<TestDesignSuiteRecord[]> {
    if (input.allowedProjectIds && input.allowedProjectIds.length === 0) return [];
    if (input.planIds && input.planIds.length === 0) return [];
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (input.planId?.trim()) {
      values.push(input.planId.trim());
      conditions.push(`plan_id = $${values.length}`);
    }
    if (input.planIds?.length) {
      values.push(input.planIds);
      conditions.push(`plan_id = ANY($${values.length}::text[])`);
    }
    if (input.projectId?.trim()) {
      values.push(input.projectId.trim());
      conditions.push(`project_id = $${values.length}`);
    }
    if (input.allowedProjectIds) {
      values.push(input.allowedProjectIds);
      conditions.push(`project_id = ANY($${values.length}::text[])`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_suites ${where} ORDER BY version DESC, created_at DESC`,
      values,
    );
    return result.rows.map((row) => this.parseSuite(row));
  }

  async getSuite(id: string): Promise<TestDesignSuiteRecord> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_suites WHERE id = $1`,
      [id],
    );
    if (result.rowCount !== 1) throw new Error(`测试用例集 ${id} 不存在`);
    return this.parseSuite(result.rows[0]);
  }

  async listApprovedSuites(): Promise<TestDesignSuiteRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_suites WHERE status = 'approved' ORDER BY approved_at DESC NULLS LAST, created_at DESC LIMIT 100`,
    );
    return result.rows.map((row) => this.parseSuite(row));
  }

  async getApprovedSuite(id: string): Promise<TestDesignSuiteRecord | null> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_suites WHERE id = $1 AND status = 'approved'`,
      [id],
    );
    return result.rowCount === 1 ? this.parseSuite(result.rows[0]) : null;
  }

  async updateDraftSuiteDocument(id: string, document: TestCaseSuiteDocumentV2): Promise<TestDesignSuiteRecord> {
    const validated = TestCaseSuiteDocumentV2Schema.parse(document);
    const result = await this.pool.query(
      `UPDATE ${this.schema}.test_design_v2_suites
       SET document_json = $2::jsonb, updated_at = NOW()
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [id, JSON.stringify(validated)],
    );
    if (result.rowCount !== 1) {
      throw new Error("用例集不存在或已批准冻结，不可修改");
    }
    return this.parseSuite(result.rows[0]);
  }

  async updateSingleCaseInDraftSuite(
    id: string,
    updater: (current: TestCaseSuiteDocumentV2) => TestCaseSuiteDocumentV2,
    extraUsage?: TestDesignUsage,
  ): Promise<TestDesignSuiteRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const currentRes = await client.query(
        `SELECT * FROM ${this.schema}.test_design_v2_suites WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (currentRes.rowCount !== 1) throw new Error(`测试用例集 ${id} 不存在`);
      const current = this.parseSuite(currentRes.rows[0]);
      if (current.status !== "draft") throw new Error("已批准冻结的用例集不可修改");
      const nextDoc = TestCaseSuiteDocumentV2Schema.parse(updater(current.document));
      const nextUsage: TestDesignUsage = extraUsage
        ? {
          inputTokens: current.usage.inputTokens + extraUsage.inputTokens,
          outputTokens: current.usage.outputTokens + extraUsage.outputTokens,
          totalTokens: current.usage.totalTokens + extraUsage.totalTokens,
          calls: current.usage.calls + extraUsage.calls,
        }
        : current.usage;
      const updated = await client.query(
        `UPDATE ${this.schema}.test_design_v2_suites
         SET document_json = $2::jsonb, usage_json = $3::jsonb, updated_at = NOW()
         WHERE id = $1 AND status = 'draft'
         RETURNING *`,
        [id, JSON.stringify(nextDoc), JSON.stringify(nextUsage)],
      );
      await client.query("COMMIT");
      return this.parseSuite(updated.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async approveSuite(id: string, approvedBy: string, baselineId?: string | null, context?: CompactRequirementContext): Promise<TestDesignSuiteRecord> {
    if (!approvedBy.trim()) throw new Error("缺少批准人身份");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const currentRes = await client.query(
        `SELECT * FROM ${this.schema}.test_design_v2_suites WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (currentRes.rowCount !== 1) throw new Error(`测试用例集 ${id} 不存在`);
      const existing = this.parseSuite(currentRes.rows[0]);
      if (existing.status === "approved") {
        await client.query("COMMIT");
        return existing;
      }
      const parentPlan = await client.query(
        `SELECT status FROM ${this.schema}.test_design_v2_plans WHERE id = $1 FOR SHARE`,
        [existing.planId],
      );
      if (parentPlan.rows[0]?.status !== "approved") {
        throw new Error("请先批准所属测试策略，再正式冻结测试用例集");
      }
      if (!existing.document.cases.length) {
        throw new Error("测试用例集为空，无法冻结");
      }
      if (existing.baselineId && baselineId && existing.baselineId !== baselineId) {
        throw new Error("传入的需求基线与该用例集已绑定的需求基线不一致");
      }
      const effectiveBaselineId = existing.baselineId || baselineId || null;
      if (!effectiveBaselineId) {
        throw new Error("正式冻结测试用例集必须绑定已批准的 Requirement Baseline；草稿试生成用例可直接导出，或先绑定需求基线再冻结");
      }
      const badSteps = existing.document.cases
        .filter((item) => item.steps.some((step, idx) => step.order !== idx + 1))
        .map((item) => item.id);
      if (badSteps.length) {
        throw new Error("以下用例的步骤编号不连续，无法冻结：" + badSteps.join("、"));
      }
      const gherkinFailedIds: string[] = [];
      let gherkinValid = 0;
      let gherkinRepaired = 0;
      for (const item of existing.document.cases) {
        const check = repairDeterministicGherkin(item.gherkin);
        item.gherkin = check.gherkin;
        if (check.error) {
          gherkinFailedIds.push(item.id);
        } else if (check.repaired) {
          gherkinRepaired += 1;
        } else {
          gherkinValid += 1;
        }
      }
      if (gherkinFailedIds.length) {
        throw new Error("以下用例的中文 Gherkin 语法未通过官方校验，无法冻结：" + gherkinFailedIds.join("、"));
      }
      if (context) {
        existing.document.metrics = computeSuiteMetrics(existing.document.cases, context);
        if (gherkinRepaired > 0) {
          existing.document.metrics.gherkin_repaired_count = gherkinRepaired;
          existing.document.metrics.gherkin_valid_count = gherkinValid;
        }
        const invalid = existing.document.cases.filter((item) => !item.trace_refs.length
          || item.trace_refs.some((ref) => !context.validTraceIds.has(ref))
          || !item.source_refs.length || item.source_refs.some((ref) => !context.validSourceIds.has(ref)));
        if (invalid.length) throw new Error("以下用例缺少有效的基线引用：" + invalid.map((item) => item.id).join("、"));
      } else {
        existing.document.metrics.gherkin_valid_count = gherkinValid;
        existing.document.metrics.gherkin_repaired_count = gherkinRepaired;
        existing.document.metrics.gherkin_failed_ids = [];
        existing.document.metrics.gherkin_pass_rate_pct = 100;
      }
      const result = await client.query(
        `UPDATE ${this.schema}.test_design_v2_suites
         SET status = 'approved', baseline_id = $2, approved_by = $3, document_json = $4::jsonb, approved_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status = 'draft'
         RETURNING *`,
        [id, effectiveBaselineId, approvedBy.trim(), JSON.stringify(existing.document)],
      );
      await client.query("COMMIT");
      return this.parseSuite(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private parsePlan(row: Record<string, unknown>): TestDesignPlanRecord {
    const usage = (row.usage_json && typeof row.usage_json === "object" ? row.usage_json : EMPTY_USAGE) as Partial<TestDesignUsage>;
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      sourceType: row.source_type === "baseline" ? "baseline" : "analysis",
      analysisId: String(row.analysis_id),
      baselineId: row.baseline_id ? String(row.baseline_id) : null,
      title: String(row.title),
      version: Number(row.version),
      status: row.status === "approved" ? "approved" : "draft",
      model: String(row.model),
      document: TestStrategyDocumentV2Schema.parse(row.document_json),
      usage: {
        inputTokens: Number(usage.inputTokens ?? 0),
        outputTokens: Number(usage.outputTokens ?? 0),
        totalTokens: Number(usage.totalTokens ?? 0),
        calls: Number(usage.calls ?? 0),
      },
      durationMs: Number(row.duration_ms ?? 0),
      approvedBy: String(row.approved_by ?? ""),
      approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
      createdBy: String(row.created_by ?? ""),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
      traceProvider: String(row.trace_provider ?? ""),
      traceProjectName: String(row.trace_project_name ?? ""),
      traceId: String(row.trace_id ?? ""),
      promptVersion: String(row.prompt_version ?? ""),
      promptSha256: String(row.prompt_sha256 ?? ""),
    };
  }

  private parseSuite(row: Record<string, unknown>): TestDesignSuiteRecord {
    const usage = (row.usage_json && typeof row.usage_json === "object" ? row.usage_json : EMPTY_USAGE) as Partial<TestDesignUsage>;
    return {
      id: String(row.id),
      planId: String(row.plan_id),
      projectId: String(row.project_id),
      baselineId: row.baseline_id ? String(row.baseline_id) : null,
      version: Number(row.version),
      status: row.status === "approved" ? "approved" : "draft",
      model: String(row.model),
      document: TestCaseSuiteDocumentV2Schema.parse(row.document_json),
      usage: {
        inputTokens: Number(usage.inputTokens ?? 0),
        outputTokens: Number(usage.outputTokens ?? 0),
        totalTokens: Number(usage.totalTokens ?? 0),
        calls: Number(usage.calls ?? 0),
      },
      durationMs: Number(row.duration_ms ?? 0),
      approvedBy: String(row.approved_by ?? ""),
      approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
      createdBy: String(row.created_by ?? ""),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
      traceProvider: String(row.trace_provider ?? ""),
      traceProjectName: String(row.trace_project_name ?? ""),
      traceId: String(row.trace_id ?? ""),
      promptVersion: String(row.prompt_version ?? ""),
      promptSha256: String(row.prompt_sha256 ?? ""),
    };
  }

  async createJob(input: {
    projectId: string;
    kind: TestDesignV2JobKind;
    planId?: string | null;
    sourceType?: "analysis" | "baseline" | "";
    analysisId?: string;
    baselineId?: string | null;
    title: string;
    model: string;
    stage: string;
    stageDetail: string;
    createdBy: string;
  }): Promise<TestDesignV2JobRecord> {
    const id = randomUUID();
    const result = await this.pool.query(
      `INSERT INTO ${this.schema}.test_design_v2_jobs
        (id, project_id, kind, plan_id, source_type, analysis_id, baseline_id, title, model, status, stage, stage_detail, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', $10, $11, $12)
       RETURNING *`,
      [
        id,
        input.projectId,
        input.kind,
        input.planId ?? null,
        input.sourceType ?? "",
        input.analysisId ?? "",
        input.baselineId ?? null,
        input.title,
        input.model,
        input.stage,
        input.stageDetail,
        input.createdBy,
      ],
    );
    return this.parseJob(result.rows[0]);
  }

  async updateJobProgress(id: string, stage: string, stageDetail: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.test_design_v2_jobs
       SET stage = $2, stage_detail = $3, updated_at = NOW()
       WHERE id = $1 AND status = 'running'`,
      [id, stage, stageDetail],
    );
  }

  async completeJob(id: string, output: { resultPlanId?: string | null; resultSuiteId?: string | null; stageDetail?: string }): Promise<TestDesignV2JobRecord | null> {
    const result = await this.pool.query(
      `UPDATE ${this.schema}.test_design_v2_jobs
       SET status = 'completed',
           stage = 'completed',
           stage_detail = COALESCE($4, stage_detail),
           result_plan_id = COALESCE($2, result_plan_id),
           result_suite_id = COALESCE($3, result_suite_id),
           updated_at = NOW(),
           finished_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, output.resultPlanId ?? null, output.resultSuiteId ?? null, output.stageDetail ?? null],
    );
    return result.rowCount === 1 ? this.parseJob(result.rows[0]) : null;
  }

  async failJob(id: string, errorMessage: string): Promise<TestDesignV2JobRecord | null> {
    const result = await this.pool.query(
      `UPDATE ${this.schema}.test_design_v2_jobs
       SET status = 'failed',
           stage = 'failed',
           stage_detail = '生成失败',
           error_message = $2,
           updated_at = NOW(),
           finished_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, errorMessage.slice(0, 2000)],
    );
    return result.rowCount === 1 ? this.parseJob(result.rows[0]) : null;
  }

  async getJob(id: string): Promise<TestDesignV2JobRecord> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_jobs WHERE id = $1`,
      [id],
    );
    if (result.rowCount !== 1) throw new Error(`测试设计后台任务 ${id} 不存在`);
    return this.parseJob(result.rows[0]);
  }

  async listJobs(options: { projectId?: string; allowedProjectIds?: string[]; limit?: number } = {}): Promise<TestDesignV2JobRecord[]> {
    const params: unknown[] = [];
    const conditions: string[] = [];
    if (options.projectId) {
      params.push(options.projectId);
      conditions.push(`project_id = $${params.length}`);
    }
    if (options.allowedProjectIds) {
      if (options.allowedProjectIds.length === 0) return [];
      params.push(options.allowedProjectIds);
      conditions.push(`project_id = ANY($${params.length}::text[])`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    params.push(limit);
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.test_design_v2_jobs
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return result.rows.map((row) => this.parseJob(row));
  }

  private parseJob(row: Record<string, unknown>): TestDesignV2JobRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      kind: row.kind === "cases" ? "cases" : "plan",
      planId: row.plan_id ? String(row.plan_id) : null,
      sourceType: row.source_type === "baseline" ? "baseline" : row.source_type === "analysis" ? "analysis" : "",
      analysisId: String(row.analysis_id ?? ""),
      baselineId: row.baseline_id ? String(row.baseline_id) : null,
      title: String(row.title ?? ""),
      model: String(row.model ?? ""),
      status: (row.status === "completed" || row.status === "failed" ? row.status : "running") as TestDesignV2JobStatus,
      stage: String(row.stage ?? ""),
      stageDetail: String(row.stage_detail ?? ""),
      resultPlanId: row.result_plan_id ? String(row.result_plan_id) : null,
      resultSuiteId: row.result_suite_id ? String(row.result_suite_id) : null,
      errorMessage: String(row.error_message ?? ""),
      createdBy: String(row.created_by ?? ""),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
      finishedAt: row.finished_at ? new Date(String(row.finished_at)).toISOString() : null,
    };
  }
}
