import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { OpenAIEmbeddings } from "@langchain/openai";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { Tiktoken } from "js-tiktoken/lite";
import cl100k from "js-tiktoken/ranks/cl100k_base";
import { parseDocument } from "yaml";
import type { DoclingChunk, DocumentChunker } from "../document-parsing/docling.js";
import { KnowledgeDocumentConflict, type KnowledgeDocumentRecord, type KnowledgePostgresStore } from "./postgres-store.js";
import { KNOWLEDGE_VECTOR_SIZE, QdrantKnowledgeIndex, type KnowledgeSearchHit } from "./qdrant.js";

export const KNOWLEDGE_EMBEDDING_MODEL = "text-embedding-3-small";
export const MAX_EMBEDDING_INPUT_TOKENS = 8_191;

const structuredTextSplitter = new RecursiveCharacterTextSplitter({ chunkSize: 1_000, chunkOverlap: 100 });

let embeddingTokenizer: Tiktoken | undefined;

function validateMarkdownTables(chunk: DoclingChunk, label: string): void {
  const tableRefs = chunk.docItems.filter((ref) => ref.startsWith("#/tables/"));
  if (chunk.docItems.length && !tableRefs.length) return;
  let fence = "";
  const rows = chunk.text.split(/\r?\n/).map((raw) => {
    const line = raw.trim();
    const marker = /^(`{3,}|~{3,})/.exec(line)?.[0];
    if (marker && !fence) fence = marker;
    else if (fence && marker?.startsWith(fence)) fence = "";
    if (fence || !line.startsWith("|")) return null;
    if (line.length === 1 || !line.endsWith("|") || line.endsWith("\\|")) {
      throw new Error(`${label}出现表格行中间截断，已拒绝入库`);
    }
    return line.slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
  });
  const separator = (row: string[] | null | undefined) => row?.every((cell) => /^:?-+:?$/.test(cell));
  let tables = 0;
  let width = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) {
      width = 0;
      continue;
    }
    if (separator(row)) throw new Error(`${label}丢失 Markdown 表头，已拒绝入库`);
    if (separator(rows[i + 1])) {
      width = row.length;
      if (rows[i + 1]?.length !== width || !rows[i + 2]) throw new Error(`${label}表格分隔行或数据行不完整`);
      tables++;
      i++;
    } else if (!width) {
      throw new Error(`${label}丢失 Markdown 表头分隔行，已拒绝入库`);
    } else if (row.length !== width) {
      throw new Error(`${label}表格行列数与表头不符，已拒绝入库`);
    }
  }
  if (tables < tableRefs.length) throw new Error(`${label}缺少 Docling 标记的表格，已拒绝入库`);
}

export function validateKnowledgeChunks(chunks: DoclingChunk[], filename: string): void {
  if (!chunks.length) {
    throw new Error(`知识文档 ${filename} 未生成任何有效切片`);
  }
  const seen = new Set<number>();
  for (const chunk of chunks) {
    const label = `知识文档 ${filename} 第 ${chunk.index} 个切片`;
    if (!Number.isSafeInteger(chunk.index) || chunk.index < 0 || seen.has(chunk.index)) {
      throw new Error(`${label}序号无效或重复，已拒绝入库`);
    }
    seen.add(chunk.index);
    if (!chunk.text.trim()) throw new Error(`${label}为空，已拒绝入库`);
    // Docling's token count is not the embedding model's count. UTF-8 bytes
    // bound byte-pair tokens from above, so only tokenize potentially large inputs.
    if (Buffer.byteLength(chunk.text) > MAX_EMBEDDING_INPUT_TOKENS) {
      embeddingTokenizer ??= new Tiktoken(cl100k);
      const count = embeddingTokenizer.encode(chunk.text, [], []).length;
      if (count > MAX_EMBEDDING_INPUT_TOKENS) {
        throw new Error(`${label}超出 Embedding 预算（${count} > ${MAX_EMBEDDING_INPUT_TOKENS}）`);
      }
    }
    if (!/\.(jsonl?|ya?ml)$/i.test(filename)) validateMarkdownTables(chunk, label);
  }
}

export async function chunkStructuredKnowledge(input: { filename: string; bytes: Buffer }): Promise<DoclingChunk[]> {
  const filename = input.filename.toLowerCase();
  const format = filename.endsWith(".jsonl") ? "jsonl" : filename.endsWith(".json") ? "json" : "yaml";
  let text = input.bytes.toString("utf8");
  if (format === "json") {
    try { text = JSON.stringify(JSON.parse(text), null, 2); }
    catch (error) { throw new Error(`JSON 知识文件无效：${error instanceof Error ? error.message : "解析失败"}`, { cause: error }); }
  } else if (format === "jsonl") {
    const lines = text.trimEnd().split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      try { JSON.parse(line); }
      catch { throw new Error(`JSONL 知识文件第 ${index + 1} 行不是有效的 JSON`); }
    }
  } else {
    const document = parseDocument(text);
    if (document.errors.length) throw new Error(`YAML 知识文件无效：${document.errors[0].message}`);
    if (!document.contents) throw new Error("YAML 知识文件为空");
  }
  const parts = await structuredTextSplitter.splitText(text);
  if (parts.length === 0) throw new Error(`${format.toUpperCase()} 知识文件为空`);
  return parts.map((part, index) => ({
    index, text: part, rawText: part, tokenCount: null,
    headings: [], captions: [], docItems: [], pageNumbers: [],
    metadata: { source_format: format, filename: input.filename },
  }));
}

export class KnowledgeService {
  private readonly pendingQueue: Array<() => Promise<void>> = [];
  private activeWorkers = 0;
  private readonly maxConcurrentWorkers = 3;

  constructor(
    private readonly store: KnowledgePostgresStore,
    private readonly chunker: DocumentChunker,
    private readonly index: QdrantKnowledgeIndex,
  ) {}

  list(): Promise<KnowledgeDocumentRecord[]> { return this.store.list(); }

  async remove(id: string): Promise<boolean> {
    return this.store.deleteUnbound(id, () => this.index.deleteDocument(id));
  }

  private async buildIndexedPoints(
    record: KnowledgeDocumentRecord,
    indexVersion: string,
    input: { filename: string; mimeType: string; bytes: Buffer; apiKey: string },
  ) {
    const original = { bytes: input.bytes, filename: record.filename, mimeType: record.mimeType };
    const chunks = /\.(jsonl?|ya?ml)$/i.test(record.filename)
      ? await chunkStructuredKnowledge(original)
      : await this.chunker.chunk(original);
    validateKnowledgeChunks(chunks, record.filename);
    const embeddings = new OpenAIEmbeddings({ apiKey: input.apiKey, model: KNOWLEDGE_EMBEDDING_MODEL, stripNewLines: false });
    const vectors = await embeddings.embedDocuments(chunks.map((chunk) => chunk.text));
    if (vectors.length !== chunks.length || vectors.some((vector) =>
      vector.length !== KNOWLEDGE_VECTOR_SIZE || !vector.every(Number.isFinite))) {
      throw new Error(`Embedding 向量数量、维度或数值无效，预期 ${chunks.length} 个 ${KNOWLEDGE_VECTOR_SIZE} 维向量`);
    }
    return chunks.map((chunk, index) => ({
      id: randomUUID(),
      vector: vectors[index],
      payload: {
        filename: record.filename, sha256: record.sha256,
        chunk_id: `${record.id}:${indexVersion}:chunk:${chunk.index}`, chunk_index: chunk.index, text: chunk.text,
        raw_text: chunk.rawText, headings: chunk.headings, captions: chunk.captions,
        page_numbers: chunk.pageNumbers, doc_items: chunk.docItems, metadata: chunk.metadata,
      },
    }));
  }

  private async runIndexingPipeline(
    record: KnowledgeDocumentRecord,
    input: { filename: string; mimeType: string; bytes: Buffer; apiKey: string },
  ): Promise<KnowledgeDocumentRecord> {
    const indexVersion = randomUUID();
    const prune = () => this.store.pruneIndexes(record.id, (active) => this.index.deleteDocument(record.id, active));
    let staged = false;
    let published: KnowledgeDocumentRecord;
    try {
      const points = await this.buildIndexedPoints(record, indexVersion, input);
      published = await this.store.markIndexed(record.id, points.length, {
        previous: record,
        indexVersion,
        stage: async () => {
          staged = true;
          await this.index.stageDocument(record.id, indexVersion, points);
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "知识入库失败";
      if (record.status === "processing") await this.store.markFailed(record.id, message);
      if (staged) {
        try {
          await prune();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], `${message}。清理未发布索引失败：${String(cleanupError)}`, { cause: cleanupError });
        }
      }
      throw error;
    }
    if (record.status === "indexed" || record.indexVersion !== null) {
      try {
        await prune();
      } catch (error) {
        throw new Error(`新索引已发布，清理旧索引失败：${String(error)}`, { cause: error });
      }
    }
    return published;
  }

  async reindexDocument(id: string, apiKey: string): Promise<KnowledgeDocumentRecord> {
    const { record, bytes } = await this.store.getFile(id);
    if (record.status !== "indexed") throw new KnowledgeDocumentConflict("仅已完成索引的知识文档可重建。");
    return this.runIndexingPipeline(record, {
      filename: record.filename,
      mimeType: record.mimeType,
      bytes,
      apiKey,
    });
  }

  private pumpQueue(): void {
    while (this.activeWorkers < this.maxConcurrentWorkers && this.pendingQueue.length > 0) {
      const job = this.pendingQueue.shift()!;
      this.activeWorkers += 1;
      void job().finally(() => {
        this.activeWorkers -= 1;
        this.pumpQueue();
      });
    }
  }

  async ingest(input: { filename: string; mimeType: string; bytes: Buffer; apiKey: string }): Promise<{ record: KnowledgeDocumentRecord; reused: boolean }> {
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const reservation = await this.store.beginIndexing({ ...input, sha256, embeddingModel: KNOWLEDGE_EMBEDDING_MODEL });
    if (reservation.reused) return reservation;
    return { record: await this.runIndexingPipeline(reservation.record, input), reused: false };
  }

  async enqueueIngest(
    input: { filename: string; mimeType: string; bytes: Buffer; apiKey: string },
    onIndexed?: (record: KnowledgeDocumentRecord) => Promise<void>,
  ): Promise<{ record: KnowledgeDocumentRecord; reused: boolean }> {
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const reservation = await this.store.beginIndexing({ ...input, sha256, embeddingModel: KNOWLEDGE_EMBEDDING_MODEL });
    if (reservation.reused) {
      if (onIndexed) await onIndexed(reservation.record);
      return reservation;
    }
    this.pendingQueue.push(async () => {
      try {
        const indexed = await this.runIndexingPipeline(reservation.record, input);
        if (onIndexed) {
          try {
            await onIndexed(indexed);
          } catch (bindError) {
            await this.store.recordBindingError(
              indexed,
              `索引完成但自动绑定项目失败：${bindError instanceof Error ? bindError.message : "未知错误"}`,
            );
          }
        }
      } catch {
        // Error is already recorded on the knowledge document via store.markFailed.
      }
    });
    this.pumpQueue();
    return { record: reservation.record, reused: false };
  }

  async search(query: string, apiKey: string, limit = 6, documentIds: string[] = []): Promise<KnowledgeSearchHit[]> {
    let active = await this.store.listActiveIndexes(documentIds);
    if (!active.length) return [];
    const embeddings = new OpenAIEmbeddings({ apiKey, model: KNOWLEDGE_EMBEDDING_MODEL });
    const vector = await embeddings.embedQuery(query);
    // A concurrent publisher can prune an old version during a search. Re-read
    // the pointer and repeat the same query once without paying for embedding again.
    for (let attempt = 0; attempt < 2; attempt++) {
      const hits = await this.index.search(query, vector, limit, active);
      const current = await this.store.listActiveIndexes(documentIds);
      if (isDeepStrictEqual(active, current)) return hits;
      active = current;
    }
    throw new KnowledgeDocumentConflict("检索期间知识索引持续变更，请重新检索。");
  }
}
