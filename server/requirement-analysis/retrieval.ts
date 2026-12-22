import { createHash } from "node:crypto";
import { z } from "zod";
import type { KnowledgeSearchHit } from "../knowledge/qdrant.js";
import { ProjectKnowledgeAuthorityInputSchema } from "../project-config/schema.js";

export type KnowledgePoolKind = "regular" | "historical_defect";

/** Pin both the retrieval pools and index generations to the computation manifest. */
export async function projectRetrievalScope(
  bindings: readonly { documentId: string; role: string }[],
  activeIndexes: (ids: string[]) => Promise<{ documentId: string; indexVersion: string | null }[]>,
  search: (query: string, limit: number, ids: string[]) => Promise<KnowledgeSearchHit[]>,
) {
  const ids = [...new Set(bindings.map((b) => b.documentId))].sort();
  const history = new Set(bindings.filter((b) => b.role === "historical_defect").map((b) => b.documentId));
  const versions = new Map((ids.length ? await activeIndexes(ids) : []).map((index) => [index.documentId, index.indexVersion]));
  if (ids.some((id) => !versions.has(id))) throw new Error("知识索引已变更，请刷新项目绑定后重新分析");
  const poolSearch = (scope: string[], limit: number) => !scope.length ? undefined : async (query: string) => {
    const hits = await search(query, limit, scope);
    const current = await activeIndexes(scope);
    if (current.length !== scope.length || [...current, ...hits].some((row) =>
      !scope.includes(row.documentId) || versions.get(row.documentId) !== row.indexVersion)) {
      throw new Error("分析期间知识索引版本已变更，请新建分析以免混用不同版本");
    }
    return hits;
  };
  return {
    knowledgeScope: ids.map((id) => [history.has(id) ? "history" : "knowledge", id, versions.get(id) ?? "legacy"].join(":")),
    knowledgeSearch: poolSearch(ids.filter((id) => !history.has(id)), 8),
    historicalDefectSearch: poolSearch(ids.filter((id) => history.has(id)), 4),
  };
}

export interface FrozenKnowledgeEvidence extends KnowledgeSearchHit {
  ref: string; // Stable K1..Kn assigned once in Stage 1
  rank: number; // 1-based retrieval rank
  pool: KnowledgePoolKind;
  contentHash: string; // sha256:<hex>
}

// Old reports contain only a preview. Never manufacture a K number or digest for those rows.
const KnowledgePreviewSchema = z.object({
  chunkId: z.string().min(1), documentId: z.string(), filename: z.string(),
  score: z.number(), textPreview: z.string(), headings: z.array(z.string()),
}).strict();

export const FrozenKnowledgeChunkSchema = z.union([
  KnowledgePreviewSchema.extend({
    ref: z.string(), rank: z.number().int().positive(), pool: z.enum(["regular", "historical_defect"]),
    text: z.string().min(1), contentHash: z.string(),
    pageNumbers: z.array(z.number()), docItems: z.array(z.string()),
    authority: ProjectKnowledgeAuthorityInputSchema.safeExtend({
      approvedBy: z.string(), approvedAt: z.string(),
    }).optional(),
  }).refine((item) => item.ref === `K${item.rank}` && item.contentHash === hashEvidenceContent(item.text)
    && item.textPreview === item.text.slice(0, 500), "知识证据编号、摘要或内容哈希不一致"),
  KnowledgePreviewSchema,
]);

export function knowledgeSnapshotEntry(hit: FrozenKnowledgeEvidence) {
  const { ref, rank, pool, chunkId, documentId, filename, headings, pageNumbers, docItems, score, contentHash, text, authority } = hit;
  return { ref, rank, pool, chunkId, documentId, filename, headings, pageNumbers, docItems, score, contentHash, text, authority };
}

export function storedKnowledgeEntry(hit: FrozenKnowledgeEvidence) {
  return { ...knowledgeSnapshotEntry(hit), textPreview: hit.text.slice(0, 500) };
}

export interface BalancedRetrievalOptions {
  topK?: number;
  regularMin?: number;
  historicalMin?: number;
  preferredMaxPerDocument?: number;
  minScore?: number;
}

function dedupeKeepMaxScore(hits: KnowledgeSearchHit[]): KnowledgeSearchHit[] {
  const byChunk = new Map<string, KnowledgeSearchHit>();
  for (const hit of hits) {
    const prev = byChunk.get(hit.chunkId);
    if (prev && (hit.text !== prev.text || hit.documentId !== prev.documentId)) {
      throw new Error(`同一知识片段 ${hit.chunkId} 在检索中返回了不同内容，请检查索引版本`);
    }
    if (!prev || hit.score > prev.score) {
      byChunk.set(hit.chunkId, hit);
    }
  }
  return [...byChunk.values()].sort((a, b) => b.score - a.score);
}

/**
 * Selects up to `topK` unique knowledge chunks from mutually-exclusive regular
 * and historical-defect pools using soft minimum quotas, dynamic backfill, and
 * soft per-document diversity (relaxed if needed to fill high-signal slots).
 */
export function selectBalancedKnowledgeHits(input: {
  regularHits: KnowledgeSearchHit[];
  historicalHits: KnowledgeSearchHit[];
  options?: BalancedRetrievalOptions;
}): Array<KnowledgeSearchHit & { pool: KnowledgePoolKind }> {
  const topK = input.options?.topK ?? 10;
  const regularMin = input.options?.regularMin ?? 5;
  const historicalMin = input.options?.historicalMin ?? 2;
  const preferredMaxPerDocument = input.options?.preferredMaxPerDocument ?? 3;
  const minScore = input.options?.minScore ?? 0.15;

  const historicalDocumentIds = new Set(input.historicalHits.map((h) => h.documentId));
  const candidates = dedupeKeepMaxScore([...input.regularHits, ...input.historicalHits]).filter((h) => h.score >= minScore);
  const historicalDedup = candidates.filter((h) => historicalDocumentIds.has(h.documentId));
  const regularDedup = candidates.filter((h) => !historicalDocumentIds.has(h.documentId));

  const selected: Array<KnowledgeSearchHit & { pool: KnowledgePoolKind }> = [];
  const selectedIds = new Set<string>();
  const perDocCount = new Map<string, number>();

  const tryPick = (hit: KnowledgeSearchHit, pool: KnowledgePoolKind, enforceDocCap: boolean): boolean => {
    if (selected.length >= topK || selectedIds.has(hit.chunkId)) return false;
    const docCount = perDocCount.get(hit.documentId) ?? 0;
    if (enforceDocCap && docCount >= preferredMaxPerDocument) return false;
    selected.push({ ...hit, pool });
    selectedIds.add(hit.chunkId);
    perDocCount.set(hit.documentId, docCount + 1);
    return true;
  };

  // Phase 1: Satisfy soft minimum quota for regular knowledge (with doc diversity)
  let regularPicked = 0;
  for (const hit of regularDedup) {
    if (regularPicked >= regularMin) break;
    if (tryPick(hit, "regular", true)) regularPicked += 1;
  }

  // Phase 2: Satisfy soft minimum quota for historical defects (with doc diversity)
  let historicalPicked = 0;
  for (const hit of historicalDedup) {
    if (historicalPicked >= historicalMin) break;
    if (tryPick(hit, "historical_defect", true)) historicalPicked += 1;
  }

  // Phase 3: Dynamic backfill by highest score across both pools (with doc diversity)
  const combined: Array<KnowledgeSearchHit & { pool: KnowledgePoolKind }> = [
    ...regularDedup.map((h) => ({ ...h, pool: "regular" as const })),
    ...historicalDedup.map((h) => ({ ...h, pool: "historical_defect" as const })),
  ].sort((a, b) => b.score - a.score);

  for (const candidate of combined) {
    if (selected.length >= topK) break;
    tryPick(candidate, candidate.pool, true);
  }

  // Phase 4: Relax per-document cap if relevant candidates remain and slots are still open
  for (const candidate of combined) {
    if (selected.length >= topK) break;
    tryPick(candidate, candidate.pool, false);
  }

  return selected.sort((a, b) => b.score - a.score);
}

export function hashEvidenceContent(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}
