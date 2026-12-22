import { QdrantClient } from "@qdrant/js-client-rest";
import type { ProjectKnowledgeAuthority } from "../project-config/schema.js";
import type { ActiveKnowledgeIndex } from "./postgres-store.js";

export const KNOWLEDGE_COLLECTION = "testmesh_knowledge";
export const KNOWLEDGE_VECTOR_SIZE = 1536;

export interface KnowledgeVectorChunk {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

export interface KnowledgeSearchHit {
  id: string;
  score: number;
  documentId: string;
  indexVersion?: string | null;
  filename: string;
  chunkId: string;
  text: string;
  headings: string[];
  pageNumbers: number[];
  docItems: string[];
  retrievalStrategy?: "hybrid_rrf";
  authority?: ProjectKnowledgeAuthority;
}

function versionCondition(indexVersion: string | null) {
  return indexVersion === null
    ? { is_empty: { key: "index_version" } }
    : { key: "index_version", match: { value: indexVersion } };
}

function indexFilter({ documentId, indexVersion }: ActiveKnowledgeIndex) {
  return { must: [{ key: "document_id", match: { value: documentId } }, versionCondition(indexVersion)] };
}

export class QdrantKnowledgeIndex {
  private readonly client: QdrantClient;
  private setupPromise?: Promise<void>;
  constructor(url = process.env.QDRANT_URL ?? "http://127.0.0.1:6333", client?: QdrantClient) {
    this.client = client ?? new QdrantClient({ url });
  }

  async setup(): Promise<void> {
    this.setupPromise ??= this.setupCollection().catch((error) => {
      this.setupPromise = undefined;
      throw error;
    });
    return this.setupPromise;
  }

  private async setupCollection(): Promise<void> {
    const collections = await this.client.getCollections();
    if (!collections.collections.some((item) => item.name === KNOWLEDGE_COLLECTION)) {
      await this.client.createCollection(KNOWLEDGE_COLLECTION, {
        vectors: { size: KNOWLEDGE_VECTOR_SIZE, distance: "Cosine" },
        on_disk_payload: true,
      });
    }
    const collection = await this.client.getCollection(KNOWLEDGE_COLLECTION);
    const payloadSchema = collection.payload_schema as Record<string, { data_type?: string; params?: Record<string, unknown> } | undefined>;
    const textParams = payloadSchema.text?.params;
    const scoring = textParams?.scoring;
    const hasBm25 = scoring === true || Boolean(scoring && typeof scoring === "object" && "type" in scoring && scoring.type === "bm25");
    if (textParams?.tokenizer !== "multilingual" || !hasBm25) {
      await this.client.createPayloadIndex(KNOWLEDGE_COLLECTION, {
        field_name: "text",
        field_schema: { type: "text", tokenizer: "multilingual", lowercase: true, scoring: { type: "bm25" } },
        wait: true,
      });
    }
    for (const field of ["document_id", "index_version"]) {
      if (payloadSchema[field]?.data_type === "keyword") continue;
      await this.client.createPayloadIndex(KNOWLEDGE_COLLECTION, {
        field_name: field,
        field_schema: "keyword",
        wait: true,
      });
    }
  }

  async stageDocument(documentId: string, indexVersion: string, chunks: KnowledgeVectorChunk[]): Promise<void> {
    await this.setup();
    const result = await this.client.upsert(KNOWLEDGE_COLLECTION, {
      wait: true,
      points: chunks.map(({ id, vector, payload }) => ({
        id, vector, payload: { ...payload, document_id: documentId, index_version: indexVersion },
      })),
    });
    if (result.status !== "completed") throw new Error(`Qdrant 写入未完成：${result.status}`);
    const { count } = await this.client.count(KNOWLEDGE_COLLECTION, {
      filter: indexFilter({ documentId, indexVersion }), exact: true,
    });
    if (count !== chunks.length) throw new Error(`Qdrant 新索引切片数量不符：${count}/${chunks.length}`);
  }

  async deleteDocument(documentId: string, keepVersion?: string | null): Promise<void> {
    await this.setup();
    const result = await this.client.delete(KNOWLEDGE_COLLECTION, {
      filter: {
        must: [{ key: "document_id", match: { value: documentId } }],
        ...(keepVersion === undefined ? {} : { must_not: [versionCondition(keepVersion)] }),
      },
      wait: true,
    });
    if (result.status !== "completed") throw new Error(`Qdrant 删除未完成：${result.status}`);
  }

  async search(queryText: string, vector: number[], limit: number, indexes: ActiveKnowledgeIndex[]): Promise<KnowledgeSearchHit[]> {
    if (!indexes.length) return [];
    await this.setup();
    const filter = { should: indexes.map(indexFilter) };
    const candidateLimit = Math.max(limit * 4, 20);
    const result = await this.client.query(KNOWLEDGE_COLLECTION, {
      prefetch: [
        { query: vector, limit: candidateLimit, filter },
        { query: { text: queryText }, using: "text", limit: candidateLimit, filter },
      ],
      query: { rrf: {} },
      limit,
      with_payload: true,
    });
    return result.points.map((hit) => {
      const payload = hit.payload ?? {};
      return {
        id: String(hit.id), score: hit.score, documentId: String(payload.document_id ?? ""),
        indexVersion: payload.index_version == null ? null : String(payload.index_version),
        filename: String(payload.filename ?? ""), chunkId: String(payload.chunk_id ?? ""), text: String(payload.text ?? ""),
        headings: arrayOfStrings(payload.headings), pageNumbers: arrayOfNumbers(payload.page_numbers), docItems: arrayOfStrings(payload.doc_items),
        retrievalStrategy: "hybrid_rrf",
      };
    });
  }
}

function arrayOfStrings(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
function arrayOfNumbers(value: unknown): number[] { return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : []; }
