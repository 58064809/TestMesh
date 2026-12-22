import { describe, expect, it, vi } from "vitest";
import { KnowledgeService } from "../server/knowledge/service.js";
import type { KnowledgeDocumentRecord, KnowledgePostgresStore } from "../server/knowledge/postgres-store.js";
import type { QdrantKnowledgeIndex } from "../server/knowledge/qdrant.js";

vi.mock("@langchain/openai", () => ({
  OpenAIEmbeddings: class {
    async embedDocuments(texts: string[]) {
      return texts.map(() => Array.from({ length: 1536 }, () => 0.01));
    }
    async embedQuery() {
      return Array.from({ length: 1536 }, () => 0.01);
    }
  },
}));

function makeFakeStore() {
  const byId = new Map<string, KnowledgeDocumentRecord>();
  const bySha = new Map<string, KnowledgeDocumentRecord>();
  let seq = 1;
  const store = {
    async beginIndexing(input: { filename: string; mimeType: string; sha256: string; bytes: Buffer; embeddingModel: string }) {
      const existing = bySha.get(input.sha256);
      if (existing && existing.status === "indexed") {
        return { record: existing, reused: true };
      }
      const record: KnowledgeDocumentRecord = {
        id: `doc-${seq++}`,
        filename: input.filename,
        mimeType: input.mimeType,
        sha256: input.sha256,
        byteSize: input.bytes.length,
        status: "processing",
        chunkCount: 0,
        indexVersion: null,
        embeddingModel: input.embeddingModel,
        error: "",
        createdAt: new Date().toISOString(),
        indexedAt: null,
      };
      byId.set(record.id, record);
      bySha.set(input.sha256, record);
      return { record, reused: false };
    },
    async markIndexed(id: string, chunkCount: number, publication: { stage: () => Promise<void>; indexVersion: string }) {
      await publication.stage();
      const rec = byId.get(id)!;
      const updated: KnowledgeDocumentRecord = { ...rec, status: "indexed", chunkCount, indexVersion: publication.indexVersion, error: "", indexedAt: new Date().toISOString() };
      byId.set(id, updated);
      bySha.set(updated.sha256, updated);
      return updated;
    },
    async markFailed(id: string, error: string) {
      const rec = byId.get(id)!;
      const updated: KnowledgeDocumentRecord = { ...rec, status: "failed", error };
      byId.set(id, updated);
      bySha.set(updated.sha256, updated);
    },
    async list() {
      return [...byId.values()];
    },
  };
  return { store: store as unknown as KnowledgePostgresStore, byId };
}

describe("KnowledgeService.enqueueIngest async batch queue", () => {
  it("returns processing immediately and auto-binds in background after indexing completes", async () => {
    const { store, byId } = makeFakeStore();
    let releaseChunker!: () => void;
    const chunkGate = new Promise<void>((resolve) => { releaseChunker = resolve; });
    const chunker = {
      async chunk(input: { filename: string }) {
        await chunkGate;
        return [{
          index: 0,
          text: `chunk for ${input.filename}`,
          rawText: `chunk for ${input.filename}`,
          tokenCount: 10,
          headings: [],
          captions: [],
          docItems: [],
          pageNumbers: [1],
          metadata: {},
        }];
      },
    };
    const index = {
      stageDocument: vi.fn(async () => undefined),
      deleteDocument: vi.fn(async () => undefined),
      search: vi.fn(async () => []),
    } as unknown as QdrantKnowledgeIndex;

    const service = new KnowledgeService(store, chunker, index);
    const boundIds: string[] = [];

    const queued = await service.enqueueIngest(
      {
        filename: "policy.md",
        mimeType: "text/markdown",
        bytes: Buffer.from("# 制度规范\n改签需提前 2 小时"),
        apiKey: "sk-test",
      },
      async (indexed) => {
        boundIds.push(indexed.id);
      },
    );

    // Returned immediately while chunker is still blocked
    expect(queued.reused).toBe(false);
    expect(queued.record.status).toBe("processing");
    expect(boundIds).toEqual([]);

    // Release background chunker and wait for async worker to finish
    releaseChunker();
    await vi.waitFor(() => {
      expect(byId.get(queued.record.id)?.status).toBe("indexed");
      expect(boundIds).toEqual([queued.record.id]);
    });
    expect(byId.get(queued.record.id)?.chunkCount).toBe(1);
    expect(byId.get(queued.record.id)?.indexVersion).toBeTruthy();

    // Re-uploading identical bytes reuses existing index and invokes onIndexed immediately
    const reused = await service.enqueueIngest(
      {
        filename: "policy-copy.md",
        mimeType: "text/markdown",
        bytes: Buffer.from("# 制度规范\n改签需提前 2 小时"),
        apiKey: "sk-test",
      },
      async (indexed) => {
        boundIds.push(`reused:${indexed.id}`);
      },
    );
    expect(reused.reused).toBe(true);
    expect(reused.record.status).toBe("indexed");
    expect(boundIds).toEqual([queued.record.id, `reused:${queued.record.id}`]);
  });

  it("marks failed with real error and skips auto-binding when background indexing fails", async () => {
    const { store, byId } = makeFakeStore();
    const chunker = {
      async chunk() {
        throw new Error("Docling 解析超时");
      },
    };
    const index = {
      stageDocument: vi.fn(async () => undefined),
    } as unknown as QdrantKnowledgeIndex;

    const service = new KnowledgeService(store, chunker, index);
    const onIndexed = vi.fn(async () => undefined);

    const queued = await service.enqueueIngest(
      {
        filename: "broken.pdf",
        mimeType: "application/pdf",
        bytes: Buffer.from("bad-pdf-bytes"),
        apiKey: "sk-test",
      },
      onIndexed,
    );

    expect(queued.record.status).toBe("processing");
    await vi.waitFor(() => {
      expect(byId.get(queued.record.id)?.status).toBe("failed");
    });
    expect(byId.get(queued.record.id)?.error).toContain("Docling 解析超时");
    expect(onIndexed).not.toHaveBeenCalled();
  });
});
