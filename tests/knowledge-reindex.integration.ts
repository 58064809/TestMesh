import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { mock } from "node:test";
import { OpenAIEmbeddings } from "@langchain/openai";
import { QdrantClient } from "@qdrant/js-client-rest";
import pg from "pg";
import { KnowledgeDocumentConflict, KnowledgePostgresStore } from "../server/knowledge/postgres-store.js";
import { KNOWLEDGE_COLLECTION, QdrantKnowledgeIndex } from "../server/knowledge/qdrant.js";
import { KnowledgeService } from "../server/knowledge/service.js";
import { readAnalysisPostgresConfig } from "../server/requirement-analysis/postgres.js";

// Run with tsx. Both databases use random, disposable namespaces. No real embeddings.
const config = readAnalysisPostgresConfig(process.env);
const pool = new pg.Pool({ ...config });
const schema = `kr_reindex_${randomUUID().replaceAll("-", "")}`;
const db = new KnowledgePostgresStore(pool, schema);
const qdrant = new QdrantClient({ url: "http://127.0.0.1:6333" });
const vector = Array(1536).fill(0.125);
mock.method(OpenAIEmbeddings.prototype, "embedDocuments", async (texts: string[]) => texts.map(() => vector));
mock.method(OpenAIEmbeddings.prototype, "embedQuery", async () => vector);
let interruptWrite = false;
let interruptCleanup = false;
let afterWrite: (() => Promise<void>) | undefined;
const scopedClient = {
  getCollections: async () => ({ collections: [{ name: KNOWLEDGE_COLLECTION }] }),
  getCollection: () => qdrant.getCollection(schema),
  createPayloadIndex: (_: string, input: Parameters<QdrantClient["createPayloadIndex"]>[1]) => qdrant.createPayloadIndex(schema, input),
  query: (_: string, input: Parameters<QdrantClient["query"]>[1]) => qdrant.query(schema, input),
  count: (_: string, input: Parameters<QdrantClient["count"]>[1]) => qdrant.count(schema, input),
  upsert: async (_: string, input: Parameters<QdrantClient["upsert"]>[1]) => {
    const result = await qdrant.upsert(schema, input);
    if (interruptWrite) throw new Error("injected lost upsert response");
    await afterWrite?.();
    return result;
  },
  delete: (_: string, input: Parameters<QdrantClient["delete"]>[1]) => {
    if (interruptCleanup) throw new Error("injected cleanup failure");
    return qdrant.delete(schema, input);
  },
};
const index = new QdrantKnowledgeIndex("http://unused", scopedClient as unknown as QdrantClient);
let next = ["new text", "second text"];
const service = new KnowledgeService(db, {
  async chunk() {
    return next.map((text, index) => ({
      text, index, tokenCount: 10, rawText: text, headings: [], captions: [], docItems: [], pageNumbers: [], metadata: {},
    }));
  },
}, index);
let createdCollection = false;
try {
  await pool.query(`CREATE SCHEMA ${schema}`);
  await db.setup();
  await pool.query(`CREATE TABLE ${schema}.project_knowledge_bindings (document_id text)`);
  await qdrant.createCollection(schema, { vectors: { size: 1536, distance: "Cosine" } });
  createdCollection = true;
  const bytes = Buffer.from("synthetic article");
  const { record: { id } } = await db.beginIndexing({
    filename: "spec.md", mimeType: "text/markdown", bytes, sha256: createHash("sha256").update(bytes).digest("hex"),
    embeddingModel: "text-embedding-3-small",
  });
  const reindex = () => service.reindexDocument(id, "offline");
  const hits = () => service.search("text", "offline", 10, [id]);
  const texts = async () => (await hits()).map((hit) => hit.text).sort();
  const count = async () => (await qdrant.count(schema, { exact: true })).count;
  // Seed a pre-migration point and row.
  await db.markIndexed(id, 1);
  const legacyChunkId = `${id}:chunk:0`;
  await qdrant.upsert(schema, {
    wait: true,
    points: [{ id: randomUUID(), vector, payload: { document_id: id, chunk_id: legacyChunkId, text: "original text" } }],
  });
  assert.deepEqual(await texts(), ["original text"]);
  interruptWrite = true;
  await assert.rejects(reindex(), /injected lost upsert response/);
  interruptWrite = false;
  assert.deepEqual(await texts(), ["original text"], "a failed write must leave the old chunks searchable");
  assert.equal(await count(), 1);

  await pool.query(`ALTER TABLE ${schema}.knowledge_documents ADD CONSTRAINT force_failure CHECK (chunk_count = 1)`);
  await assert.rejects(reindex(), /force_failure/);
  await pool.query(`ALTER TABLE ${schema}.knowledge_documents DROP CONSTRAINT force_failure`);
  assert.deepEqual(await texts(), ["original text"]);
  assert.equal(await count(), 1);
  assert.equal((await db.getFile(id)).record.chunkCount, 1);

  afterWrite = async () => {
    assert.deepEqual(await texts(), ["original text"], "readers cannot see uncommitted points");
  };
  const published = await reindex();
  afterWrite = undefined;
  assert.equal(published.chunkCount, 2);
  assert.ok(published.indexVersion);
  assert.deepEqual(await texts(), ["new text", "second text"]);
  assert.equal(await count(), 2);
  const first = await hits();
  assert.ok(first.every((hit) => hit.chunkId !== legacyChunkId && hit.indexVersion === published.indexVersion));
  assert.deepEqual(await service.search("text", "offline", 10, []), []);

  next = ["replacement text"];
  interruptCleanup = true;
  await assert.rejects(reindex(), /已发布.*injected cleanup failure/);
  interruptCleanup = false;
  assert.deepEqual(await texts(), ["replacement text"]);
  assert.equal((await db.getFile(id)).record.chunkCount, 1);
  const [replacement] = await hits();
  assert.ok(first.every((hit) => hit.chunkId !== replacement.chunkId));

  const competing = await Promise.allSettled([reindex(), reindex()]);
  assert.equal(competing.filter((result) => result.status === "fulfilled").length, 1);
  assert.ok(competing.some((result) => result.status === "rejected" && result.reason instanceof KnowledgeDocumentConflict));
  assert.equal(await count(), 1, "a subsequent publish must reap superseded points, including failed cleanups");
  assert.deepEqual(await texts(), ["replacement text"]);

  const publish = db.markIndexed.bind(db);
  const lostCommit = mock.method(db, "markIndexed", async (...args: Parameters<typeof publish>) => {
    await publish(...args);
    throw new Error("injected lost COMMIT response");
  });
  const article = { filename: "new.md", mimeType: "text/markdown", bytes: Buffer.from("new article"), apiKey: "offline" };
  await assert.rejects(service.ingest(article), /lost COMMIT response/);
  lostCommit.mock.restore();
  const committed = await db.findBySha256(createHash("sha256").update(article.bytes).digest("hex"));
  assert.equal(committed?.status, "indexed", "markFailed cannot unpublish an already committed index");
  assert.ok(committed.indexVersion);
  assert.equal((await service.search("text", "offline", 10, [committed.id]))[0].text, "replacement text");
  assert.equal((await service.ingest(article)).reused, true);
  console.log("Knowledge reindex passed with isolated PostgreSQL + Qdrant, synthetic embeddings.");
} finally {
  mock.restoreAll();
  try {
    if (createdCollection) await qdrant.deleteCollection(schema);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
}
