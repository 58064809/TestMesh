import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  PromptPackageSnapshotSchema,
  type PromptPackageSnapshot,
} from "./registry.js";

export interface PromptPackageRecord {
  id: string;
  taskId: string;
  artifactType: string;
  artifactId: string;
  stage: PromptPackageSnapshot["stage"];
  packageSha256: string;
  snapshot: PromptPackageSnapshot;
  createdAt: string;
}

export class PromptPackagePostgresStore {
  private readonly schema: string;

  constructor(private readonly pool: pg.Pool, schema = "testmesh_business") {
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error(`PostgreSQL Schema 名称不合法：${schema}`);
    this.schema = schema;
  }

  async setup() {
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS ${this.schema};
      CREATE TABLE IF NOT EXISTS ${this.schema}.prompt_package_snapshots (
        id UUID PRIMARY KEY,
        task_id TEXT NOT NULL,
        artifact_type TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        package_sha256 CHAR(64) NOT NULL,
        snapshot_json JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (artifact_type, artifact_id)
      );
      CREATE INDEX IF NOT EXISTS prompt_package_snapshots_stage_created_idx
        ON ${this.schema}.prompt_package_snapshots(stage, created_at DESC);
    `);
  }

  async save(input: {
    taskId: string;
    artifactType: string;
    artifactId: string;
    snapshot: PromptPackageSnapshot;
  }): Promise<PromptPackageRecord> {
    const snapshot = PromptPackageSnapshotSchema.parse(input.snapshot);
    const existing = await this.findByArtifact(input.artifactType, input.artifactId);
    if (existing) {
      if (existing.packageSha256 !== snapshot.packageSha256) {
        throw new Error(`资产 ${input.artifactType}/${input.artifactId} 已绑定不同 Prompt Package，拒绝覆盖`);
      }
      return existing;
    }
    const result = await this.pool.query(`
      INSERT INTO ${this.schema}.prompt_package_snapshots
        (id, task_id, artifact_type, artifact_id, stage, package_sha256, snapshot_json)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
      RETURNING *
    `, [
      randomUUID(), input.taskId, input.artifactType, input.artifactId,
      snapshot.stage, snapshot.packageSha256, JSON.stringify(snapshot),
    ]);
    return mapRow(result.rows[0]);
  }

  async findByArtifact(artifactType: string, artifactId: string): Promise<PromptPackageRecord | null> {
    const result = await this.pool.query(`
      SELECT * FROM ${this.schema}.prompt_package_snapshots
      WHERE artifact_type = $1 AND artifact_id = $2
    `, [artifactType, artifactId]);
    return result.rowCount ? mapRow(result.rows[0]) : null;
  }

  async list(limit = 100): Promise<PromptPackageRecord[]> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 500);
    const result = await this.pool.query(`
      SELECT * FROM ${this.schema}.prompt_package_snapshots
      ORDER BY created_at DESC LIMIT $1
    `, [safeLimit]);
    return result.rows.map(mapRow);
  }
}

function mapRow(row: Record<string, unknown>): PromptPackageRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    artifactType: String(row.artifact_type),
    artifactId: String(row.artifact_id),
    stage: PromptPackageSnapshotSchema.shape.stage.parse(row.stage),
    packageSha256: String(row.package_sha256),
    snapshot: PromptPackageSnapshotSchema.parse(row.snapshot_json),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

