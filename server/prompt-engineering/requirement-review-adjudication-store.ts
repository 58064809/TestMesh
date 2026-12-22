import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { contentSha256, StaleAssetRevisionError } from "../access-control/content-revision.js";
import { CandidateFindingSchema, CandidateRequirementReviewSchema } from "./review-adjudication-types.js";
import {
  RequirementReviewAdjudicationSchema,
  RequirementReviewBenchmarkSchema,
  buildRequirementReviewAdjudicationWorksheet,
  evaluateAdjudicatedRequirementReview,
} from "./requirement-review-evaluation.js";

const VerdictSchema = z.enum([
  "confirmed_match", "novel_valid", "invalid", "duplicate", "known_false_positive",
]);

export const RequirementReviewAdjudicationDraftRowSchema = z.object({
  candidateId: z.string().min(1),
  goldId: z.string().min(1).nullable(),
  verdict: VerdictSchema.nullable(),
  classificationCorrect: z.boolean().nullable(),
  evidenceValid: z.boolean().nullable(),
  notes: z.string(),
}).strict();

export const RequirementReviewOutputSchema = z.object({ findings: z.array(CandidateFindingSchema) }).strict();

export const RequirementReviewEvaluationCreateSchema = z.object({
  analysisId: z.string().trim().min(1).nullable().default(null),
  name: z.string().trim().min(1),
  model: z.string().trim().min(1),
  variant: z.enum(["direct", "testmesh"]),
  benchmark: RequirementReviewBenchmarkSchema,
  output: RequirementReviewOutputSchema,
}).strict().superRefine((value, context) => {
  if (value.variant !== "testmesh") return;
  const strict = CandidateRequirementReviewSchema.safeParse(value.output);
  if (!strict.success) {
    for (const issue of strict.error.issues) context.addIssue({ ...issue, path: ["output", ...issue.path] });
  }
});

export const RequirementReviewAdjudicationSaveSchema = z.object({
  expectedRevision: z.number().int().positive(),
  expectedContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  rows: z.array(RequirementReviewAdjudicationDraftRowSchema),
}).strict();

export const RequirementReviewAdjudicationApproveSchema = z.object({
  expectedRevision: z.number().int().positive(),
  expectedContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export const RequirementReviewBenchmarkApproveSchema = RequirementReviewAdjudicationApproveSchema;

export type RequirementReviewAdjudicationDraftRow = z.infer<typeof RequirementReviewAdjudicationDraftRowSchema>;
export type RequirementReviewEvaluationCreate = z.infer<typeof RequirementReviewEvaluationCreateSchema>;

export interface RequirementReviewEvaluationRecord {
  id: string;
  analysisId: string | null;
  name: string;
  model: string;
  variant: "direct" | "testmesh";
  benchmark: z.infer<typeof RequirementReviewBenchmarkSchema>;
  output: z.infer<typeof RequirementReviewOutputSchema>;
  worksheet: ReturnType<typeof buildRequirementReviewAdjudicationWorksheet>;
  contentSha256: string;
  revision: number;
  status: "candidate" | "approved";
  rows: RequirementReviewAdjudicationDraftRow[];
  metrics: ReturnType<typeof evaluateAdjudicatedRequirementReview> | null;
  createdBy: string;
  lastEditedBy: string;
  approvedBy: string | null;
  benchmarkApprovedBy: string | null;
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
  benchmarkApprovedAt: string | null;
}

function assertUniqueIds(ids: string[], label: string) {
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  if (duplicates.length) throw new Error(`${label} ID 重复：${duplicates.join("、")}`);
}

function validateDraftRows(
  rows: RequirementReviewAdjudicationDraftRow[],
  output: z.infer<typeof RequirementReviewOutputSchema>,
  benchmark: z.infer<typeof RequirementReviewBenchmarkSchema>,
  requireComplete: boolean,
) {
  const candidateIds = output.findings.map((item) => item.id);
  const rowIds = rows.map((item) => item.candidateId);
  assertUniqueIds(rowIds, "裁决候选");
  const missing = candidateIds.filter((id) => !rowIds.includes(id));
  const unknown = rowIds.filter((id) => !candidateIds.includes(id));
  if (missing.length || unknown.length) {
    throw new Error(`裁决行必须与候选问题一一对应：missing=${missing.join(",")}; unknown=${unknown.join(",")}`);
  }
  const goldById = new Map(benchmark.findings.map((item) => [item.id, item]));
  for (const row of rows) {
    const fields = [row.verdict, row.classificationCorrect, row.evidenceValid];
    const partiallyFilled = fields.some((item) => item !== null) && fields.some((item) => item === null);
    if (partiallyFilled) throw new Error(`候选 ${row.candidateId} 的裁决字段没有填写完整`);
    if (requireComplete && fields.some((item) => item === null)) throw new Error(`候选 ${row.candidateId} 尚未完成裁决`);
    if (!row.verdict) {
      if (row.goldId !== null) throw new Error(`候选 ${row.candidateId} 尚未裁决，不能绑定 Gold`);
      continue;
    }
    if (row.verdict === "confirmed_match") {
      const gold = row.goldId ? goldById.get(row.goldId) : undefined;
      if (!gold || gold.classification === "false_positive") {
        throw new Error(`候选 ${row.candidateId} 的 confirmed_match 必须绑定有效正向 Gold`);
      }
    } else if (row.verdict === "known_false_positive") {
      const gold = row.goldId ? goldById.get(row.goldId) : undefined;
      if (!gold || gold.classification !== "false_positive") {
        throw new Error(`候选 ${row.candidateId} 的 known_false_positive 必须绑定已知反例 Gold`);
      }
    } else if (row.goldId !== null) {
      throw new Error(`候选 ${row.candidateId} 的 ${row.verdict} 不应绑定 Gold`);
    }
  }
}

export class RequirementReviewAdjudicationPostgresStore {
  private readonly schema: string;

  constructor(private readonly pool: pg.Pool, schema = "testmesh_business") {
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error(`PostgreSQL Schema 名称不合法：${schema}`);
    this.schema = schema;
  }

  async setup() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.requirement_review_evaluations (
        id TEXT PRIMARY KEY,
        analysis_id TEXT NULL REFERENCES ${this.schema}.requirement_analyses(id) ON DELETE RESTRICT,
        name TEXT NOT NULL,
        model TEXT NOT NULL,
        variant TEXT NOT NULL CHECK (variant IN ('direct', 'testmesh')),
        benchmark_json JSONB NOT NULL,
        output_json JSONB NOT NULL,
        worksheet_json JSONB NOT NULL,
        content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
        status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'approved')),
        adjudication_rows_json JSONB NOT NULL,
        metrics_json JSONB,
        created_by TEXT NOT NULL,
        last_edited_by TEXT NOT NULL,
        approved_by TEXT,
        benchmark_approved_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        approved_at TIMESTAMPTZ
        ,benchmark_approved_at TIMESTAMPTZ
      )
    `);
    await this.pool.query(`ALTER TABLE ${this.schema}.requirement_review_evaluations
      ADD COLUMN IF NOT EXISTS benchmark_approved_by TEXT`);
    await this.pool.query(`ALTER TABLE ${this.schema}.requirement_review_evaluations
      ADD COLUMN IF NOT EXISTS benchmark_approved_at TIMESTAMPTZ`);
    await this.pool.query(`CREATE INDEX IF NOT EXISTS requirement_review_evaluations_created_idx
      ON ${this.schema}.requirement_review_evaluations (created_at DESC)`);
    await this.pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS requirement_review_evaluations_identity_idx
      ON ${this.schema}.requirement_review_evaluations (name, variant, content_sha256)`);
  }

  async create(raw: RequirementReviewEvaluationCreate, actor: string): Promise<RequirementReviewEvaluationRecord> {
    const input = RequirementReviewEvaluationCreateSchema.parse(raw);
    if (input.benchmark.status !== "pending-human-approval") {
      throw new Error("新建评估只能引用待批准 Benchmark；请通过独立审批确认金标");
    }
    assertUniqueIds(input.output.findings.map((item) => item.id), "候选问题");
    assertUniqueIds(input.benchmark.findings.map((item) => item.id), "Benchmark");
    const worksheet = buildRequirementReviewAdjudicationWorksheet(input.output, input.benchmark);
    const rows = worksheet.rows.map((item) => RequirementReviewAdjudicationDraftRowSchema.parse({
      candidateId: item.candidateId, goldId: null, verdict: null,
      classificationCorrect: null, evidenceValid: null, notes: "",
    }));
    const hash = contentSha256({ benchmark: input.benchmark, output: input.output });
    const result = await this.pool.query(
      `INSERT INTO ${this.schema}.requirement_review_evaluations
       (id, analysis_id, name, model, variant, benchmark_json, output_json, worksheet_json,
        content_sha256, adjudication_rows_json, created_by, last_edited_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)
       ON CONFLICT (name, variant, content_sha256) DO UPDATE SET name=EXCLUDED.name
       RETURNING *`,
      [randomUUID(), input.analysisId, input.name, input.model, input.variant, input.benchmark,
        input.output, worksheet, hash, JSON.stringify(rows), actor],
    );
    return this.parse(result.rows[0]);
  }

  async list(): Promise<RequirementReviewEvaluationRecord[]> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.requirement_review_evaluations ORDER BY created_at DESC`);
    return result.rows.map((row) => this.parse(row));
  }

  async get(id: string): Promise<RequirementReviewEvaluationRecord> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.requirement_review_evaluations WHERE id=$1`, [id]);
    if (result.rowCount !== 1) throw new Error(`需求审查评估 ${id} 不存在`);
    return this.parse(result.rows[0]);
  }

  async saveDraft(id: string, raw: z.infer<typeof RequirementReviewAdjudicationSaveSchema>, actor: string) {
    const input = RequirementReviewAdjudicationSaveSchema.parse(raw);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const currentResult = await client.query(`SELECT * FROM ${this.schema}.requirement_review_evaluations WHERE id=$1 FOR UPDATE`, [id]);
      if (currentResult.rowCount !== 1) throw new Error(`需求审查评估 ${id} 不存在`);
      const current = this.parse(currentResult.rows[0]);
      this.assertMutableRevision(current, input.expectedRevision, input.expectedContentSha256);
      validateDraftRows(input.rows, current.output, current.benchmark, false);
      const updated = await client.query(
        `UPDATE ${this.schema}.requirement_review_evaluations
         SET adjudication_rows_json=$2, revision=revision+1, last_edited_by=$3, updated_at=NOW()
         WHERE id=$1 RETURNING *`,
        [id, JSON.stringify(input.rows), actor],
      );
      await client.query("COMMIT");
      return this.parse(updated.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async approveBenchmark(id: string, raw: z.infer<typeof RequirementReviewBenchmarkApproveSchema>, actor: string) {
    const input = RequirementReviewBenchmarkApproveSchema.parse(raw);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const currentResult = await client.query(`SELECT * FROM ${this.schema}.requirement_review_evaluations WHERE id=$1 FOR UPDATE`, [id]);
      if (currentResult.rowCount !== 1) throw new Error(`需求审查评估 ${id} 不存在`);
      const current = this.parse(currentResult.rows[0]);
      this.assertMutableRevision(current, input.expectedRevision, input.expectedContentSha256);
      if (current.benchmarkApprovedBy) throw new Error("Benchmark 已批准，不能重复批准");
      const updated = await client.query(
        `UPDATE ${this.schema}.requirement_review_evaluations
         SET benchmark_approved_by=$2, benchmark_approved_at=NOW(), revision=revision+1,
             last_edited_by=$2, updated_at=NOW() WHERE id=$1 RETURNING *`,
        [id, actor],
      );
      await client.query("COMMIT");
      return this.parse(updated.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async approve(id: string, raw: z.infer<typeof RequirementReviewAdjudicationApproveSchema>, actor: string) {
    const input = RequirementReviewAdjudicationApproveSchema.parse(raw);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const currentResult = await client.query(`SELECT * FROM ${this.schema}.requirement_review_evaluations WHERE id=$1 FOR UPDATE`, [id]);
      if (currentResult.rowCount !== 1) throw new Error(`需求审查评估 ${id} 不存在`);
      const current = this.parse(currentResult.rows[0]);
      this.assertMutableRevision(current, input.expectedRevision, input.expectedContentSha256);
      if (!current.benchmarkApprovedBy) throw new Error("Benchmark 尚未人工批准，不能生成正式指标");
      validateDraftRows(current.rows, current.output, current.benchmark, true);
      const approvedBenchmark = RequirementReviewBenchmarkSchema.parse({ ...current.benchmark, status: "approved" });
      const adjudication = RequirementReviewAdjudicationSchema.parse({
        benchmarkVersion: approvedBenchmark.version,
        status: "approved",
        adjudicatedBy: actor,
        rows: current.rows,
      });
      const metrics = evaluateAdjudicatedRequirementReview(current.output, approvedBenchmark, adjudication);
      if (!metrics.formallyDecidable) throw new Error("裁决尚不完整，不能生成正式指标");
      const updated = await client.query(
        `UPDATE ${this.schema}.requirement_review_evaluations
         SET status='approved', metrics_json=$2, revision=revision+1, approved_by=$3,
             last_edited_by=$3, approved_at=NOW(), updated_at=NOW()
         WHERE id=$1 RETURNING *`,
        [id, metrics, actor],
      );
      await client.query("COMMIT");
      return this.parse(updated.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async deleteAllForTests() {
    await this.pool.query(`TRUNCATE TABLE ${this.schema}.requirement_review_evaluations`);
  }

  private assertMutableRevision(current: RequirementReviewEvaluationRecord, revision: number, hash: string) {
    if (current.status === "approved") throw new Error("已批准的需求审查评估不可修改");
    if (current.revision !== revision || current.contentSha256 !== hash) throw new StaleAssetRevisionError();
  }

  private parse(row: Record<string, unknown>): RequirementReviewEvaluationRecord {
    const benchmark = RequirementReviewBenchmarkSchema.parse(row.benchmark_json);
    const output = RequirementReviewOutputSchema.parse(row.output_json);
    if (row.variant === "testmesh") CandidateRequirementReviewSchema.parse(output);
    return {
      id: String(row.id), analysisId: row.analysis_id ? String(row.analysis_id) : null,
      name: String(row.name), model: String(row.model), variant: row.variant as "direct" | "testmesh",
      benchmark, output,
      worksheet: buildRequirementReviewAdjudicationWorksheet(output, benchmark),
      contentSha256: String(row.content_sha256), revision: Number(row.revision),
      status: row.status as "candidate" | "approved",
      rows: z.array(RequirementReviewAdjudicationDraftRowSchema).parse(row.adjudication_rows_json),
      metrics: row.metrics_json ? row.metrics_json as RequirementReviewEvaluationRecord["metrics"] : null,
      createdBy: String(row.created_by), lastEditedBy: String(row.last_edited_by),
      approvedBy: row.approved_by ? String(row.approved_by) : null,
      benchmarkApprovedBy: row.benchmark_approved_by ? String(row.benchmark_approved_by) : null,
      createdAt: new Date(String(row.created_at)).toISOString(), updatedAt: new Date(String(row.updated_at)).toISOString(),
      approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
      benchmarkApprovedAt: row.benchmark_approved_at ? new Date(String(row.benchmark_approved_at)).toISOString() : null,
    };
  }
}
