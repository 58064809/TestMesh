import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { KnowledgeDocumentConflict, KnowledgePostgresStore } from "../server/knowledge/postgres-store.js";
import { ProjectConfigPostgresStore } from "../server/project-config/postgres-store.js";
import { ProjectKnowledgeAuthorityInputSchema, ProjectKnowledgeSyncConfigSchema } from "../server/project-config/schema.js";
import { readAnalysisPostgresConfig } from "../server/requirement-analysis/postgres.js";

const config = readAnalysisPostgresConfig(process.env);
const pool = new pg.Pool({
  host: config.host, port: config.port, user: config.user, password: config.password, database: config.database,
});
const schema = `knowledge_acceptance_${randomUUID().replaceAll("-", "")}`;
const documents = new KnowledgePostgresStore(pool, schema);
const projects = new ProjectConfigPostgresStore(pool, schema);
const input = (text: string) => ({
  filename: "same-name.md", mimeType: "text/markdown", bytes: Buffer.from(text),
  sha256: createHash("sha256").update(text).digest("hex"), embeddingModel: "integration-test",
});

try {
  await pool.query(`CREATE SCHEMA ${schema}`);
  await documents.setup();
  await projects.setup();
  const a = await projects.createProject({ code: "test-a", name: "项目 A", description: "" });
  const b = await projects.createProject({ code: "test-b", name: "项目 B", description: "" });
  const settings = { system: "Confluence", sourceUrl: "https://docs.example.invalid/space", scope: "已发布文档" };
  assert.deepEqual((await projects.updateKnowledgeSyncConfig(a.id, settings)).knowledgeSyncConfig, settings);
  assert.equal((await projects.getProject(b.id)).knowledgeSyncConfig, null);
  assert.equal((await projects.updateKnowledgeSyncConfig(a.id, null)).knowledgeSyncConfig, null);
  assert.equal(ProjectKnowledgeSyncConfigSchema.safeParse({ ...settings, sourceUrl: "https://user:secret@example.invalid/" }).success, false);

  const payload = input("版本一");
  const competing = await Promise.allSettled([documents.beginIndexing(payload), documents.beginIndexing(payload)]);
  const reservation = competing.find((result) => result.status === "fulfilled");
  assert.ok(reservation?.status === "fulfilled");
  assert.equal(competing.filter((result) => result.status === "fulfilled").length, 1);
  const { id } = reservation.value.record;
  let indexRemovals = 0;
  const removeIndex = async () => { indexRemovals += 1; };
  await assert.rejects(documents.deleteUnbound(id, removeIndex), KnowledgeDocumentConflict);
  await documents.markIndexed(id, 1);
  const duplicate = await documents.beginIndexing({ ...payload, filename: "renamed.md" });
  assert.equal(duplicate.reused, true);
  assert.equal(duplicate.record.id, id);
  const different = await documents.beginIndexing(input("版本二"));
  assert.notEqual(different.record.id, id);
  await documents.markFailed(different.record.id, "受控失败");
  assert.equal((await documents.beginIndexing(input("版本二"))).record.id, different.record.id);

  const bindingInput = { documentId: id, role: "business_rules" as const, boundBy: "验收" };
  const first = await projects.bindKnowledge(a.id, bindingInput);
  assert.equal((await projects.bindKnowledge(a.id, bindingInput)).id, first.id);
  const second = await projects.bindKnowledge(b.id, bindingInput);
  assert.equal((await documents.list()).find((item) => item.id === id)?.bindingCount, 2);
  const authority = { documentKey: "OPS-01", revision: "2.3", effectiveFrom: "2026-11-15", effectiveUntil: "2026-11-30", scope: "公开查询规则", approvedBy: "审批人", approvedAt: "2026-11-10T04:00:00.000Z" };
  assert.equal(ProjectKnowledgeAuthorityInputSchema.safeParse({ documentKey: "OPS-01", revision: "2.3", effectiveFrom: "2026-11-30", effectiveUntil: "2026-11-30", scope: "公开查询" }).success, false);
  assert.equal((await projects.listActiveKnowledgeSources(a.id, "2026-11-15")).length, 0);
  await assert.rejects(projects.setKnowledgeAuthority(a.id, first.id, "f".repeat(64), null, authority), /文件版本/);
  await assert.rejects(projects.setKnowledgeAuthority(b.id, first.id, payload.sha256, null, authority), /知识绑定/);
  const approved = await projects.setKnowledgeAuthority(a.id, first.id, payload.sha256, null, authority);
  assert.deepEqual(approved.authority, authority);
  await assert.rejects(projects.setKnowledgeAuthority(a.id, first.id, payload.sha256, null, null), /已变更/);
  await assert.rejects(projects.unbindKnowledge(a.id, first.id), /正式依据/);
  assert.equal((await projects.listActiveKnowledgeSources(a.id, "2026-11-14")).length, 0);
  const [active] = await projects.listActiveKnowledgeSources(a.id, "2026-11-15");
  assert.deepEqual(active.bytes, payload.bytes);
  assert.equal(active.authority.revision, "2.3");
  assert.equal((await projects.listActiveKnowledgeSources(a.id, "2026-11-30")).length, 0);
  assert.equal((await projects.listActiveKnowledgeSources(b.id, "2026-11-15")).length, 0);
  await documents.markIndexed(different.record.id, 1);
  const newer = await projects.bindKnowledge(a.id, { ...bindingInput, documentId: different.record.id });
  await assert.rejects(projects.setKnowledgeAuthority(a.id, newer.id, input("版本二").sha256, null, { ...authority, revision: "2.4" }), /已登记/);
  await projects.setKnowledgeAuthority(a.id, first.id, payload.sha256, authority.approvedAt, null);
  assert.equal((await projects.listActiveKnowledgeSources(a.id, "2026-11-15")).length, 0);
  await projects.unbindKnowledge(a.id, first.id);
  await assert.rejects(documents.deleteUnbound(id, removeIndex), KnowledgeDocumentConflict);
  assert.equal(indexRemovals, 0);
  await projects.unbindKnowledge(b.id, second.id);
  await assert.rejects(documents.deleteUnbound(id, async () => { throw new Error("索引服务不可用"); }), /索引服务不可用/);
  assert.equal((await documents.getFile(id)).record.id, id);
  assert.equal(await documents.deleteUnbound(id, removeIndex), true);
  assert.equal(await documents.deleteUnbound(id, removeIndex), false);
  assert.equal(indexRemovals, 1);
  console.log("知识管理 PostgreSQL 验收通过");
} finally {
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
}
