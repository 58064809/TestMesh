import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { RequirementAnalysisSchema, type RequirementAnalysis } from "./schema.js";
import { decisionEntries, decisionErrors, decisionPolicy } from "./decision-policy.js";
import type { SourceFile } from "./sources.js";
import { RequirementRuntimeEvidenceSchema, type RequirementRuntimeEvidence } from "./execution-evidence.js";

export type AnalysisReviewStatus = "accepted" | "rejected" | "merged" | "clarify";
export type AnalysisIssueType = "missing" | "ambiguity" | "conflict";
export const PENDING_PRD_REVISION = "待建立的新版本";

export interface AnalysisReviewInput {
  status: AnalysisReviewStatus;
  reviewer: string;
  reason: string;
  issueType: AnalysisIssueType | "";
  mergeInto: string;
  decision: string;
  decisionBy: string;
  verificationPlan?: string;
  prdRevision: string;
  amendment?: { description: string; sourceRefs: string[] };
}

export interface AnalysisReviewRecord extends AnalysisReviewInput {
  id: string;
  analysisId: string;
  itemId: string;
  createdAt: string;
}

export interface RequirementAnalysisRecord {
  id: string;
  taskId: string;
  artifactId: string;
  summary: string;
  model: string;
  status: "candidate" | "reviewing" | "baselined";
  createdAt: string;
  traceProvider: string;
  traceProjectName: string;
  traceId: string;
  projectId: string;
}

export interface RequirementBaselineRecord {
  id: string;
  analysisId: string;
  previousBaselineId: string | null;
  version: number;
  prdRevision: string;
  prdFilename: string;
  prdSha256: string;
  approvedBy: string;
  approvedAt: string;
}

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

type EvidenceItem = RequirementAnalysis["actors"][number];

function mergeEvidence<T extends EvidenceItem>(item: T, merged: { item: EvidenceItem }[]) {
  const sources = [item, ...merged.map((entry) => entry.item)];
  const knowledge = [...new Set(sources.flatMap((source) => source.knowledge_refs ?? []))];
  return {
    ...item,
    source_refs: [...new Set(sources.flatMap((source) => source.source_refs))],
    ...(knowledge.length ? { knowledge_refs: knowledge } : {}),
  };
}

export class RequirementAnalysisPostgresStore {
  private readonly schema: string;

  constructor(private readonly pool: pg.Pool, schema = "testmesh_business") {
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) {
      throw new Error(`PostgreSQL Schema 名称不合法：${schema}`);
    }
    this.schema = schema;
  }

  async setup(): Promise<void> {
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.requirement_analyses (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        artifact_id TEXT NOT NULL UNIQUE,
        summary TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('candidate', 'reviewing', 'baselined')),
        document_json JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.pool.query(`ALTER TABLE ${this.schema}.requirement_analyses ADD COLUMN IF NOT EXISTS trace_provider TEXT NOT NULL DEFAULT ''`);
    await this.pool.query(`ALTER TABLE ${this.schema}.requirement_analyses ADD COLUMN IF NOT EXISTS trace_project_name TEXT NOT NULL DEFAULT ''`);
    await this.pool.query(`ALTER TABLE ${this.schema}.requirement_analyses ADD COLUMN IF NOT EXISTS trace_id TEXT NOT NULL DEFAULT ''`);
    await this.pool.query(`ALTER TABLE ${this.schema}.requirement_analyses ADD COLUMN IF NOT EXISTS execution_json JSONB`);
    await this.pool.query(`ALTER TABLE ${this.schema}.requirement_analyses ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT ''`);
    await this.pool.query(`UPDATE ${this.schema}.requirement_analyses
      SET project_id = COALESCE(execution_json #>> '{project,id}', '')
      WHERE project_id = '' AND execution_json #>> '{project,id}' IS NOT NULL`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.analysis_source_files (
        analysis_id TEXT NOT NULL REFERENCES ${this.schema}.requirement_analyses(id) ON DELETE CASCADE,
        source_file_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        provenance TEXT NOT NULL,
        origin_json JSONB,
        file_bytes BYTEA NOT NULL,
        stored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (analysis_id, source_file_id)
      )
    `);
    await this.pool.query(`ALTER TABLE ${this.schema}.analysis_source_files ADD COLUMN IF NOT EXISTS origin_json JSONB`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.analysis_review_events (
        sequence BIGSERIAL PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        analysis_id TEXT NOT NULL REFERENCES ${this.schema}.requirement_analyses(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected', 'merged', 'clarify')),
        reviewer TEXT NOT NULL,
        reason TEXT NOT NULL,
        issue_type TEXT NOT NULL,
        merge_into TEXT NOT NULL,
        decision TEXT NOT NULL,
        decision_by TEXT NOT NULL,
        prd_revision TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.pool.query(`
      ALTER TABLE ${this.schema}.analysis_review_events
      ADD COLUMN IF NOT EXISTS verification_plan TEXT NOT NULL DEFAULT ''
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS analysis_review_events_latest
      ON ${this.schema}.analysis_review_events (analysis_id, item_id, sequence DESC)
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.analysis_amendment_events (
        sequence BIGSERIAL PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        analysis_id TEXT NOT NULL REFERENCES ${this.schema}.requirement_analyses(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        editor TEXT NOT NULL,
        reason TEXT NOT NULL,
        before_json JSONB NOT NULL,
        after_json JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.requirement_baselines (
        id TEXT PRIMARY KEY,
        analysis_id TEXT NOT NULL UNIQUE REFERENCES ${this.schema}.requirement_analyses(id) ON DELETE RESTRICT,
        previous_baseline_id TEXT UNIQUE REFERENCES ${this.schema}.requirement_baselines(id) ON DELETE RESTRICT,
        version INTEGER NOT NULL CHECK (version > 0),
        prd_revision TEXT NOT NULL,
        prd_filename TEXT NOT NULL,
        prd_sha256 TEXT NOT NULL,
        prd_file BYTEA NOT NULL,
        approved_by TEXT NOT NULL,
        approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        snapshot_json JSONB NOT NULL
      )
    `);
  }

  async saveAnalysis(input: {
    id?: string;
    taskId: string;
    artifactId: string;
    document: RequirementAnalysis;
    model: string;
    sources: SourceFile[];
    trace?: { provider: "phoenix"; projectName: string; traceId: string };
    runtimeEvidence?: RequirementRuntimeEvidence;
  }): Promise<RequirementAnalysisRecord> {
    const document = RequirementAnalysisSchema.parse(input.document);
    const sourceIds = new Set(input.sources.map((source) => source.id));
    if (sourceIds.size !== input.sources.length) throw new Error("来源文件 ID 不能重复");
    for (const source of document.sources) {
      if (!sourceIds.has(source.source_file_id)) {
        throw new Error(`分析引用了未保存的来源文件 ${source.source_file_id}`);
      }
    }
    const id = input.id ?? randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `INSERT INTO ${this.schema}.requirement_analyses
          (id, task_id, artifact_id, summary, model, status, document_json,
           trace_provider, trace_project_name, trace_id, execution_json, project_id)
         VALUES ($1, $2, $3, $4, $5, 'candidate', $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          id, input.taskId, input.artifactId, document.summary?.description ?? "", input.model, document,
          input.trace?.provider ?? "", input.trace?.projectName ?? "", input.trace?.traceId ?? "",
          input.runtimeEvidence ? RequirementRuntimeEvidenceSchema.parse(input.runtimeEvidence) : null,
          input.runtimeEvidence?.project?.id ?? "",
        ],
      );
      for (const source of input.sources) {
        await client.query(
          `INSERT INTO ${this.schema}.analysis_source_files
            (analysis_id, source_file_id, filename, mime_type, sha256, provenance, file_bytes, origin_json)
           VALUES ($1, $2, $3, $4, $5, 'at_analysis', $6, $7)`,
          [
            id,
            source.id,
            source.name,
            source.mimeType,
            createHash("sha256").update(source.buffer).digest("hex"),
            source.buffer,
            source.origin ?? { provider: "manual_upload", mode: "live" },
          ],
        );
      }
      await client.query("COMMIT");
      return this.parseAnalysisRow(inserted.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getAnalysis(id: string): Promise<{
    record: RequirementAnalysisRecord;
    document: RequirementAnalysis;
  }> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.requirement_analyses WHERE id = $1`,
      [id],
    );
    if (result.rowCount !== 1) throw new Error(`分析结果 ${id} 不存在`);
    return {
      record: this.parseAnalysisRow(result.rows[0]),
      document: RequirementAnalysisSchema.parse(result.rows[0].document_json),
    };
  }

  async findAnalysisByTask(taskId: string): Promise<RequirementAnalysisRecord | undefined> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.requirement_analyses WHERE task_id = $1`, [taskId]);
    return result.rows[0] ? this.parseAnalysisRow(result.rows[0]) : undefined;
  }

  async listAnalyses(): Promise<RequirementAnalysisRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.requirement_analyses ORDER BY created_at DESC`,
    );
    return result.rows.map((row) => this.parseAnalysisRow(row));
  }

  async listAnalysesPage(input: {
    limit: number;
    offset: number;
    search?: string;
    status?: "candidate" | "reviewing" | "baselined";
    projectId?: string;
    allowedProjectIds?: string[];
  }): Promise<{ records: RequirementAnalysisRecord[]; documents: Map<string, RequirementAnalysis>; total: number }> {
    if (input.allowedProjectIds && input.allowedProjectIds.length === 0) {
      return { records: [], documents: new Map(), total: 0 };
    }
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (input.search?.trim()) {
      values.push(`%${input.search.trim()}%`);
      conditions.push(`summary ILIKE $${values.length}`);
    }
    if (input.status) {
      values.push(input.status);
      conditions.push(`status = $${values.length}`);
    }
    if (input.projectId?.trim()) {
      values.push(input.projectId.trim());
      conditions.push(`project_id = $${values.length}`);
    }
    if (input.allowedProjectIds) {
      values.push(input.allowedProjectIds);
      conditions.push(`project_id = ANY($${values.length}::text[])`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countResult = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM ${this.schema}.requirement_analyses ${where}`,
      values,
    );
    values.push(input.limit, input.offset);
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.requirement_analyses ${where}
       ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return {
      records: result.rows.map((row) => this.parseAnalysisRow(row)),
      documents: new Map(result.rows.map((row) => [String(row.id), RequirementAnalysisSchema.parse(row.document_json)])),
      total: Number(countResult.rows[0]?.total ?? 0),
    };
  }

  async listLatestReviewStatuses(analysisIds: string[]): Promise<Map<string, Map<string, AnalysisReviewStatus>>> {
    if (analysisIds.length === 0) return new Map();
    const result = await this.pool.query(
      `SELECT DISTINCT ON (analysis_id, item_id) analysis_id, item_id, status
       FROM ${this.schema}.analysis_review_events
       WHERE analysis_id = ANY($1::text[])
       ORDER BY analysis_id, item_id, sequence DESC`,
      [analysisIds],
    );
    const grouped = new Map<string, Map<string, AnalysisReviewStatus>>();
    for (const row of result.rows) {
      const analysisId = String(row.analysis_id);
      const statuses = grouped.get(analysisId) ?? new Map<string, AnalysisReviewStatus>();
      statuses.set(String(row.item_id), row.status as AnalysisReviewStatus);
      grouped.set(analysisId, statuses);
    }
    return grouped;
  }

  async listSourceFiles(analysisId: string): Promise<Array<{
    sourceFileId: string;
    filename: string;
    mimeType: string;
    sha256: string;
    provenance: string;
    storedAt: string;
    origin: SourceFile["origin"];
  }>> {
    await this.getAnalysis(analysisId);
    const result = await this.pool.query(
      `SELECT source_file_id, filename, mime_type, sha256, provenance, stored_at, origin_json
       FROM ${this.schema}.analysis_source_files
       WHERE analysis_id = $1 ORDER BY stored_at, source_file_id`,
      [analysisId],
    );
    return result.rows.map((row) => ({
      sourceFileId: String(row.source_file_id),
      filename: String(row.filename),
      mimeType: String(row.mime_type),
      sha256: String(row.sha256),
      provenance: String(row.provenance),
      storedAt: this.iso(row.stored_at),
      origin: (row.origin_json ?? { provider: "manual_upload", mode: "live" }) as SourceFile["origin"],
    }));
  }

  async getRuntimeEvidence(analysisId: string): Promise<RequirementRuntimeEvidence | null> {
    const result = await this.pool.query(
      `SELECT execution_json FROM ${this.schema}.requirement_analyses WHERE id = $1`,
      [analysisId],
    );
    if (result.rowCount !== 1) throw new Error(`分析结果 ${analysisId} 不存在`);
    return result.rows[0].execution_json
      ? RequirementRuntimeEvidenceSchema.parse(result.rows[0].execution_json)
      : null;
  }

  async getSourceFile(analysisId: string, sourceFileId: string): Promise<{
    filename: string;
    mimeType: string;
    file: Buffer;
    sha256: string;
    provenance: string;
  }> {
    const result = await this.pool.query(
      `SELECT filename, mime_type, file_bytes, sha256, provenance
       FROM ${this.schema}.analysis_source_files
       WHERE analysis_id = $1 AND source_file_id = $2`,
      [analysisId, sourceFileId],
    );
    if (result.rowCount !== 1) throw new Error("原始来源文件不存在");
    const row = result.rows[0];
    return {
      filename: String(row.filename),
      mimeType: String(row.mime_type),
      file: Buffer.from(row.file_bytes),
      sha256: String(row.sha256),
      provenance: String(row.provenance),
    };
  }

  async listReviews(analysisId: string): Promise<AnalysisReviewRecord[]> {
    await this.getAnalysis(analysisId);
    const result = await this.pool.query(
      `SELECT DISTINCT ON (item_id) *
       FROM ${this.schema}.analysis_review_events
       WHERE analysis_id = $1
       ORDER BY item_id, sequence DESC`,
      [analysisId],
    );
    return result.rows.map((row) => this.parseReviewRow(row));
  }

  async listReviewHistory(analysisId: string, itemId: string): Promise<AnalysisReviewRecord[]> {
    const { document } = await this.getAnalysis(analysisId);
    if (!this.reviewSections(document).some(({ item }) => item.id === itemId)) {
      throw new Error("分析条目不存在，不能读取评审历史");
    }
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.analysis_review_events
       WHERE analysis_id = $1 AND item_id = $2 ORDER BY sequence DESC`,
      [analysisId, itemId],
    );
    return result.rows.map((row) => this.parseReviewRow(row));
  }

  async recordReview(
    analysisId: string,
    itemId: string,
    input: AnalysisReviewInput,
  ): Promise<AnalysisReviewRecord> {
    const { record, document } = await this.getAnalysis(analysisId);
    if (record.status === "baselined") {
      throw new Error("此分析已建立基线，评审记录已冻结；变更请基于新 PRD 创建新的需求分析");
    }
    const items = this.reviewSections(document);
    const current = items.find(({ item }) => item.id === itemId);
    if (!current) throw new Error(`分析条目 ${itemId} 不存在`);
    const normalized: AnalysisReviewInput = input.status === "accepted"
      ? { ...input }
      : { ...input, decision: "", decisionBy: "", verificationPlan: "", prdRevision: "" };
    if (normalized.status === "merged") {
      const target = items.find(({ item }) => item.id === normalized.mergeInto);
      if (!target || target.item.id === itemId || target.section !== current.section) {
        throw new Error("合并目标需为同类的其他分析条目");
      }
    } else if (normalized.mergeInto) {
      throw new Error("只有合并条目才能填写目标");
    }
    const values = {
      ...normalized,
      reviewer: normalized.reviewer.trim(),
      reason: normalized.reason.trim(),
      decision: normalized.decision.trim(),
      decisionBy: normalized.decisionBy.trim(),
      verificationPlan: normalized.verificationPlan?.trim() ?? "",
      prdRevision: normalized.prdRevision.trim(),
    };
    const sourceIds = new Set(document.sources.map((source) => source.id));
    const amended = input.amendment ? {
      ...current.item,
      description: input.amendment.description.trim(),
      source_refs: [...new Set(input.amendment.sourceRefs)],
    } : current.item;
    if (!amended.description) throw new Error("人工修正后的内容不能为空");
    const invalidSources = amended.source_refs.filter((id) => !sourceIds.has(id));
    if (invalidSources.length) throw new Error(`人工修正引用了不存在的原文：${invalidSources.join("、")}`);
    const changed = JSON.stringify(amended) !== JSON.stringify(current.item);
    if (changed && !values.reviewer) throw new Error("人工修正需求内容时必须填写评审人");
    if (changed && !values.reason) throw new Error("人工修正需求内容时必须填写修改理由");
    const nextDocument = changed ? this.replaceReviewItem(document, current.section, amended) : document;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(`SELECT status FROM ${this.schema}.requirement_analyses WHERE id = $1 FOR UPDATE`, [analysisId]);
      if (locked.rowCount !== 1 || locked.rows[0].status === "baselined") throw new Error("此分析已建立基线，不能人工修正");
      if (values.status === "accepted" || values.status === "rejected") {
        const reviews = await this.latestReviews(client, analysisId);
        const { item, merged } = decisionEntries(document.open_questions, reviews).find((entry) => entry.item.id === itemId)!;
        const errors = decisionErrors(decisionPolicy(item, values.issueType, merged), values);
        if (Object.keys(errors).length) throw new Error(Object.values(errors).join("，"));
      }
      if (changed) {
        await client.query(
          `UPDATE ${this.schema}.requirement_analyses SET document_json = $2, summary = $3 WHERE id = $1`,
          [analysisId, nextDocument, nextDocument.summary?.description ?? ""],
        );
        await client.query(
          `INSERT INTO ${this.schema}.analysis_amendment_events
            (id, analysis_id, item_id, editor, reason, before_json, after_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [randomUUID(), analysisId, itemId, values.reviewer, values.reason, current.item, amended],
        );
      }
      const result = await client.query(
        `INSERT INTO ${this.schema}.analysis_review_events
          (id, analysis_id, item_id, status, reviewer, reason, issue_type,
           merge_into, decision, decision_by, prd_revision, verification_plan)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [randomUUID(), analysisId, itemId, values.status, values.reviewer, values.reason,
          values.issueType, values.mergeInto, values.decision, values.decisionBy, values.prdRevision, values.verificationPlan],
      );
      await client.query(`UPDATE ${this.schema}.requirement_analyses SET status = 'reviewing' WHERE id = $1 AND status = 'candidate'`, [analysisId]);
      await client.query("COMMIT");
      return this.parseReviewRow(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listAmendments(analysisId: string, itemId?: string): Promise<Array<{
    id: string; analysisId: string; itemId: string; editor: string; reason: string;
    before: unknown; after: unknown; createdAt: string;
  }>> {
    await this.getAnalysis(analysisId);
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.analysis_amendment_events
       WHERE analysis_id = $1 AND ($2::text IS NULL OR item_id = $2) ORDER BY sequence DESC`,
      [analysisId, itemId ?? null],
    );
    return result.rows.map((row) => ({
      id: String(row.id), analysisId: String(row.analysis_id), itemId: String(row.item_id),
      editor: String(row.editor), reason: String(row.reason), before: row.before_json, after: row.after_json,
      createdAt: this.iso(row.created_at),
    }));
  }

  async listBaselines(allowedProjectIds?: string[]): Promise<RequirementBaselineRecord[]> {
    if (allowedProjectIds && allowedProjectIds.length === 0) return [];
    const result = allowedProjectIds
      ? await this.pool.query(
        `SELECT b.*
         FROM ${this.schema}.requirement_baselines b
         JOIN ${this.schema}.requirement_analyses a ON a.id = b.analysis_id
         WHERE a.project_id = ANY($1::text[])
         ORDER BY b.approved_at DESC`,
        [allowedProjectIds],
      )
      : await this.pool.query(
        `SELECT * FROM ${this.schema}.requirement_baselines ORDER BY approved_at DESC`,
      );
    return result.rows.map((row) => this.parseBaselineRow(row));
  }

  async createBaseline(analysisId: string, input: {
    prdRevision: string;
    approvedBy: string;
    previousBaselineId: string | null;
    prdFilename: string;
    prdFile: Buffer;
  }): Promise<RequirementBaselineRecord> {
    if (!input.prdRevision.trim() || input.prdRevision.trim() === PENDING_PRD_REVISION || !input.approvedBy.trim() || !input.prdFile.length) {
      throw new Error("建立基线需要 PRD 修订标识、批准人和评审后的 PRD 文件");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysisResult = await client.query(
        `SELECT * FROM ${this.schema}.requirement_analyses WHERE id = $1 FOR UPDATE`,
        [analysisId],
      );
      if (analysisResult.rowCount !== 1) throw new Error(`分析结果 ${analysisId} 不存在`);
      if (analysisResult.rows[0].status === "baselined") {
        throw new Error("此分析已建立基线；需求变化请重新分析新 PRD，不能覆盖旧基线");
      }
      const document = RequirementAnalysisSchema.parse(analysisResult.rows[0].document_json);
      let previousVersion = 0;
      if (input.previousBaselineId) {
        const previous = await client.query(
          `SELECT b.version, a.project_id
           FROM ${this.schema}.requirement_baselines b
           JOIN ${this.schema}.requirement_analyses a ON a.id = b.analysis_id
           WHERE b.id = $1`,
          [input.previousBaselineId],
        );
        if (previous.rowCount !== 1) throw new Error("前一需求基线不存在");
        const currentProjectId = String(analysisResult.rows[0].project_id ?? "");
        const prevProjectId = String(previous.rows[0].project_id ?? "");
        if (currentProjectId && prevProjectId && currentProjectId !== prevProjectId) {
          throw new Error("前一需求基线不属于当前项目，禁止跨项目建立基线链");
        }
        previousVersion = Number(previous.rows[0].version);
      }
      const reviews = await this.latestReviews(client, analysisId);
      const items = decisionEntries(document.open_questions, reviews);
      const byId = new Map(reviews.map((review) => [review.itemId, review]));
      const unfinished = items.filter(({ item }) => !byId.has(item.id) || byId.get(item.id)?.status === "clarify");
      if (unfinished.length) {
        throw new Error(`仍有 ${unfinished.length} 个需求问题未完成澄清，不能建立基线：${unfinished.map(({ item }) => item.id).join("、")}`);
      }
      const unresolved = items.flatMap(({ item, review, policy }) => {
        const errors = Object.values(decisionErrors(policy, review!));
        return errors.length ? [`${item.id}（${errors.join("，")}）`] : [];
      });
      if (unresolved.length) {
        throw new Error(`以下待确认问题尚未回写完整评审决策：${unresolved.join("、")}`);
      }
      const acceptedIds = new Set(items.filter(({ review }) => review?.status === "accepted").map(({ item }) => item.id));
      for (const { item } of items) {
        const review = byId.get(item.id)!;
        if (review.status === "accepted"
          && review.prdRevision
          && review.prdRevision !== PENDING_PRD_REVISION
          && review.prdRevision !== input.prdRevision.trim()) {
          throw new Error(`待确认问题 ${item.id} 的决策登记在 PRD ${review.prdRevision}，与上传的获批版本 ${input.prdRevision.trim()} 不一致`);
        }
        if (review.status === "merged" && !acceptedIds.has(review.mergeInto)) {
          throw new Error(`合并目标 ${review.mergeInto} 尚未接受`);
        }
      }
      const reviewedQuestions = items
        .filter(({ review }) => review?.status === "accepted")
        .map(({ item, merged, policy }) => {
          const review = byId.get(item.id)!;
          return {
            section: "open_questions",
            item: mergeEvidence(item, merged),
            mergedFrom: merged.map(({ item: mergedItem }) => mergedItem.id),
            review: {
              ...review,
              decisionRequired: policy.decisionRequired,
              prdRevision: review.prdRevision === PENDING_PRD_REVISION ? input.prdRevision.trim() : review.prdRevision,
            },
          };
        });
      const facts = this.extractedFactSections(document);
      const pendingFacts = facts.filter(({ item }) => byId.get(item.id)?.status === "clarify");
      if (pendingFacts.length) throw new Error(`历史评审仍有待澄清事实，不能建立基线：${pendingFacts.map(({ item }) => item.id).join("、")}`);
      const acceptedFacts = facts.filter(({ item }) => !byId.has(item.id) || byId.get(item.id)?.status === "accepted");
      for (const { section, item } of facts) {
        const review = byId.get(item.id);
        if (review?.status === "merged" && !acceptedFacts.some((entry) => entry.section === section && entry.item.id === review.mergeInto)) {
          throw new Error(`历史事实 ${item.id} 的合并目标 ${review.mergeInto} 不可冻结`);
        }
      }
      const extractedFacts = acceptedFacts.map(({ section, item }) => {
        const merged = facts.filter(({ section: sourceSection, item: source }) => sourceSection === section
          && byId.get(source.id)?.status === "merged" && byId.get(source.id)?.mergeInto === item.id);
        return {
          section,
          item: mergeEvidence(item, merged),
          mergedFrom: merged.map(({ item: source }) => source.id),
          review: byId.get(item.id) ?? {
            status: "accepted" as const,
            decision: "",
            decisionBy: input.approvedBy.trim(),
            prdRevision: input.prdRevision.trim(),
            evidence: "获批 PRD 已整体批准；结构化事实无需逐条审批",
          },
        };
      });
      const accepted = [...extractedFacts, ...reviewedQuestions];
      const problemList = document.open_questions.map((item) => {
        const review = byId.get(item.id)!;
        return {
          id: item.id,
          issueType: review.issueType || item.issue_type,
          description: item.description,
          disposition: review.status,
          mergeInto: review.mergeInto,
          decision: review.decision,
          decisionBy: review.decisionBy,
          verificationPlan: review.verificationPlan,
          knowledgeRefs: item.knowledge_refs ?? [],
          prdRevision: review.prdRevision === PENDING_PRD_REVISION
            ? input.prdRevision.trim()
            : review.prdRevision,
          sourceRefs: item.source_refs,
        };
      });
      const record = {
        id: randomUUID(),
        analysisId,
        previousBaselineId: input.previousBaselineId,
        version: previousVersion + 1,
        prdRevision: input.prdRevision.trim(),
        prdFilename: input.prdFilename,
        prdSha256: createHash("sha256").update(input.prdFile).digest("hex"),
        approvedBy: input.approvedBy.trim(),
      };
      const inserted = await client.query(
        `INSERT INTO ${this.schema}.requirement_baselines
          (id, analysis_id, previous_baseline_id, version, prd_revision, prd_filename,
           prd_sha256, prd_file, approved_by, snapshot_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          record.id, analysisId, record.previousBaselineId, record.version,
          record.prdRevision, record.prdFilename, record.prdSha256, input.prdFile,
          record.approvedBy, {
            accepted,
            problemList,
            reviews: reviews.map((review) => review.prdRevision === PENDING_PRD_REVISION
              ? { ...review, prdRevision: input.prdRevision.trim() }
              : review),
            sourceRefs: document.sources,
            ...(document.contracts ? { contracts: document.contracts } : {}),
            ...(document.report_markdown ? { reportMarkdown: document.report_markdown } : {}),
            ...(document.knowledge_evidence?.length ? { knowledgeEvidence: document.knowledge_evidence } : {}),
          },
        ],
      );
      await client.query(
        `UPDATE ${this.schema}.requirement_analyses SET status = 'baselined' WHERE id = $1`,
        [analysisId],
      );
      await client.query("COMMIT");
      return this.parseBaselineRow(inserted.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getBaseline(id: string): Promise<{
    record: RequirementBaselineRecord;
    snapshot: unknown;
    file: Buffer;
  }> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.schema}.requirement_baselines WHERE id = $1`,
      [id],
    );
    if (result.rowCount !== 1) throw new Error(`需求基线 ${id} 不存在`);
    const row = result.rows[0];
    return {
      record: this.parseBaselineRow(row),
      snapshot: row.snapshot_json,
      file: Buffer.from(row.prd_file),
    };
  }

  private async latestReviews(client: Queryable, analysisId: string): Promise<AnalysisReviewRecord[]> {
    const result = await client.query(
      `SELECT DISTINCT ON (item_id) *
       FROM ${this.schema}.analysis_review_events
       WHERE analysis_id = $1
       ORDER BY item_id, sequence DESC`,
      [analysisId],
    );
    return result.rows.map((row) => this.parseReviewRow(row));
  }

  private reviewSections(document: RequirementAnalysis): Array<{
    section: string;
    item: RequirementAnalysis["actors"][number];
  }> {
    return document.open_questions.map((item) => ({ section: "open_questions", item }));
  }

  private extractedFactSections(document: RequirementAnalysis): Array<{
    section: string;
    item: RequirementAnalysis["actors"][number];
  }> {
    const sections = [
      "features", "requirements", "actors", "business_rules", "flows", "states",
      "constraints", "exceptions",
    ] as const;
    return [
      ...(document.summary ? [{ section: "summary", item: document.summary }] : []),
      ...sections.flatMap((section) => document[section].map((item) => ({ section, item }))),
    ];
  }

  private replaceReviewItem(
    document: RequirementAnalysis,
    section: string,
    item: RequirementAnalysis["actors"][number],
  ): RequirementAnalysis {
    if (section === "summary") return RequirementAnalysisSchema.parse({ ...document, summary: item });
    const keys = ["features", "requirements", "actors", "business_rules", "flows", "states", "constraints", "exceptions", "open_questions"] as const;
    const key = keys.find((candidate) => candidate === section);
    if (!key) throw new Error(`不支持修正分析章节 ${section}`);
    return RequirementAnalysisSchema.parse({
      ...document,
      [key]: document[key].map((current) => current.id === item.id ? item : current),
    });
  }

  private parseAnalysisRow(row: Record<string, unknown>): RequirementAnalysisRecord {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      artifactId: String(row.artifact_id),
      summary: String(row.summary),
      model: String(row.model),
      status: row.status as RequirementAnalysisRecord["status"],
      createdAt: this.iso(row.created_at),
      traceProvider: String(row.trace_provider ?? ""),
      traceProjectName: String(row.trace_project_name ?? ""),
      traceId: String(row.trace_id ?? ""),
      projectId: String(row.project_id ?? ""),
    };
  }

  private parseReviewRow(row: Record<string, unknown>): AnalysisReviewRecord {
    return {
      id: String(row.id),
      analysisId: String(row.analysis_id),
      itemId: String(row.item_id),
      status: row.status as AnalysisReviewStatus,
      reviewer: String(row.reviewer),
      reason: String(row.reason),
      issueType: row.issue_type as AnalysisIssueType | "",
      mergeInto: String(row.merge_into),
      decision: String(row.decision),
      decisionBy: String(row.decision_by),
      verificationPlan: String(row.verification_plan),
      prdRevision: String(row.prd_revision),
      createdAt: this.iso(row.created_at),
    };
  }

  private parseBaselineRow(row: Record<string, unknown>): RequirementBaselineRecord {
    return {
      id: String(row.id),
      analysisId: String(row.analysis_id),
      previousBaselineId: row.previous_baseline_id ? String(row.previous_baseline_id) : null,
      version: Number(row.version),
      prdRevision: String(row.prd_revision),
      prdFilename: String(row.prd_filename),
      prdSha256: String(row.prd_sha256),
      approvedBy: String(row.approved_by),
      approvedAt: this.iso(row.approved_at),
    };
  }

  private iso(value: unknown): string {
    return value instanceof Date ? value.toISOString() : String(value);
  }
}
