import { randomUUID } from "node:crypto";
import type pg from "pg";

export type KnowledgeDocumentStatus = "processing" | "indexed" | "failed";

export interface ActiveKnowledgeIndex {
  documentId: string;
  /** Null denotes documents indexed before versioned publication. */
  indexVersion: string | null;
}

export interface KnowledgeDocumentRecord {
  id: string;
  filename: string;
  mimeType: string;
  sha256: string;
  byteSize: number;
  status: KnowledgeDocumentStatus;
  chunkCount: number;
  indexVersion: string | null;
  embeddingModel: string;
  error: string;
  createdAt: string;
  indexedAt: string | null;
  bindingCount?: number;
}

export class KnowledgeDocumentConflict extends Error {}

export class KnowledgePostgresStore {
  constructor(private readonly pool: pg.Pool, private readonly schema: string) {}

  async setup(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.knowledge_documents (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL UNIQUE,
        byte_size INTEGER NOT NULL,
        file_bytes BYTEA NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('processing', 'indexed', 'failed')),
        chunk_count INTEGER NOT NULL DEFAULT 0,
        embedding_model TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        indexed_at TIMESTAMPTZ
      );
      ALTER TABLE ${this.schema}.knowledge_documents ADD COLUMN IF NOT EXISTS index_version UUID
    `);
  }

  async beginIndexing(input: { filename: string; mimeType: string; sha256: string; bytes: Buffer; embeddingModel: string }): Promise<{ record: KnowledgeDocumentRecord; reused: boolean }> {
    const result = await this.pool.query(`
      INSERT INTO ${this.schema}.knowledge_documents
        (id, filename, mime_type, sha256, byte_size, file_bytes, status, embedding_model)
      VALUES ($1, $2, $3, $4, $5, $6, 'processing', $7)
      ON CONFLICT (sha256) DO UPDATE SET status = 'processing', error = ''
      WHERE knowledge_documents.status = 'failed'
      RETURNING *
    `, [randomUUID(), input.filename, input.mimeType, input.sha256, input.bytes.length, input.bytes, input.embeddingModel]);
    if (result.rows[0]) return { record: mapRow(result.rows[0]), reused: false };
    const existing = await this.findBySha256(input.sha256);
    if (existing?.status === "indexed") return { record: existing, reused: true };
    throw new KnowledgeDocumentConflict("相同内容正在建立索引或状态已变更，请刷新列表后再试。");
  }

  async listActiveIndexes(documentIds: string[]): Promise<ActiveKnowledgeIndex[]> {
    if (!documentIds.length) return [];
    const result = await this.pool.query<ActiveKnowledgeIndex>(`
      SELECT id AS "documentId", index_version AS "indexVersion" FROM ${this.schema}.knowledge_documents
      WHERE id = ANY($1::text[]) AND status = 'indexed' ORDER BY id
    `, [documentIds]);
    return result.rows;
  }

  // Both staging and garbage collection must take this lock. Readers see the
  // committed version until COMMIT, even while Qdrant is accepting new points.
  private async withLockedDocument<T>(
    id: string,
    operation: (client: pg.PoolClient, current: { status: KnowledgeDocumentStatus; index_version: string | null }) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(`
        SELECT status, index_version FROM ${this.schema}.knowledge_documents WHERE id = $1 FOR UPDATE
      `, [id]);
      if (!rows[0]) throw new KnowledgeDocumentConflict("知识文档已删除，请刷新后重试。");
      const result = await operation(client, rows[0]);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async markIndexed(id: string, chunkCount: number, publication?: {
    previous: KnowledgeDocumentRecord;
    indexVersion: string;
    stage: () => Promise<void>;
  }): Promise<KnowledgeDocumentRecord> {
    return this.withLockedDocument(id, async (client, current) => {
      if (current.status !== (publication?.previous.status ?? "processing")
        || current.index_version !== (publication?.previous.indexVersion ?? null)) {
        throw new KnowledgeDocumentConflict("知识文档的索引版本或状态已变更，请刷新后重试。");
      }
      await publication?.stage();
      const { rows } = await client.query(`
        UPDATE ${this.schema}.knowledge_documents
        SET status = 'indexed', chunk_count = $2, index_version = $3, error = '', indexed_at = clock_timestamp()
        WHERE id = $1 RETURNING *
      `, [id, chunkCount, publication?.indexVersion ?? null]);
      return mapRow(rows[0]);
    });
  }

  async pruneIndexes(id: string, prune: (activeVersion: string | null) => Promise<void>): Promise<void> {
    // Re-read after commit/rollback, including ambiguous COMMIT responses.
    await this.withLockedDocument(id, (_, current) => prune(current.index_version));
  }

  async markFailed(id: string, error: string): Promise<void> {
    // A lost COMMIT acknowledgement must never demote a published version.
    await this.pool.query(`
      UPDATE ${this.schema}.knowledge_documents SET status = 'failed', error = $2
      WHERE id = $1 AND status = 'processing'
    `, [id, error.slice(0, 2_000)]);
  }

  async recordBindingError(record: KnowledgeDocumentRecord, error: string): Promise<void> {
    await this.pool.query(`
      UPDATE ${this.schema}.knowledge_documents SET error = $2
      WHERE id = $1 AND status = 'indexed' AND index_version IS NOT DISTINCT FROM $3
    `, [record.id, error.slice(0, 2_000), record.indexVersion]);
  }

  async list(): Promise<KnowledgeDocumentRecord[]> {
    const result = await this.pool.query(`
      SELECT d.id, d.filename, d.mime_type, d.sha256, d.byte_size, d.status, d.chunk_count, d.index_version,
             d.embedding_model, d.error, d.created_at, d.indexed_at,
             (SELECT count(*) FROM ${this.schema}.project_knowledge_bindings b WHERE b.document_id = d.id) AS binding_count
      FROM ${this.schema}.knowledge_documents d ORDER BY d.created_at DESC
    `);
    return result.rows.map(mapRow);
  }

  async findBySha256(sha256: string): Promise<KnowledgeDocumentRecord | null> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.knowledge_documents WHERE sha256 = $1`, [sha256]);
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  async getFile(id: string): Promise<{ record: KnowledgeDocumentRecord; bytes: Buffer }> {
    const result = await this.pool.query(`SELECT * FROM ${this.schema}.knowledge_documents WHERE id = $1`, [id]);
    if (!result.rows[0]) throw new Error("知识文档不存在");
    return { record: mapRow(result.rows[0]), bytes: result.rows[0].file_bytes as Buffer };
  }

  async deleteUnbound(id: string, removeIndex: () => Promise<void>): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT status FROM ${this.schema}.knowledge_documents WHERE id = $1 FOR UPDATE`, [id]);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return false;
      }
      if (rows[0].status === "processing") throw new KnowledgeDocumentConflict("文档正在建立索引，完成后才能删除。");
      const bound = await client.query(`SELECT 1 FROM ${this.schema}.project_knowledge_bindings WHERE document_id = $1 LIMIT 1`, [id]);
      if (bound.rowCount) throw new KnowledgeDocumentConflict("文档仍被项目绑定。请先解除所有项目的绑定，再删除原文和索引。");
      await client.query(`DELETE FROM ${this.schema}.knowledge_documents WHERE id = $1`, [id]);
      await removeIndex();
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapRow(row: Record<string, unknown>): KnowledgeDocumentRecord {
  return {
    id: String(row.id), filename: String(row.filename), mimeType: String(row.mime_type), sha256: String(row.sha256),
    byteSize: Number(row.byte_size), status: row.status as KnowledgeDocumentStatus, chunkCount: Number(row.chunk_count),
    indexVersion: row.index_version == null ? null : String(row.index_version),
    embeddingModel: String(row.embedding_model), error: String(row.error ?? ""),
    createdAt: new Date(String(row.created_at)).toISOString(), indexedAt: row.indexed_at ? new Date(String(row.indexed_at)).toISOString() : null,
    ...(row.binding_count === undefined ? {} : { bindingCount: Number(row.binding_count) }),
  };
}
