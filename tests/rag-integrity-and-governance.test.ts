import { describe, expect, it } from "vitest";
import { collectRequirementContracts } from "../server/requirement-analysis/contracts.js";
import { selectBalancedKnowledgeHits } from "../server/requirement-analysis/retrieval.js";
import { isAdvisoryDecisionItem, requiresPrdRevisionForDecision } from "../server/requirement-analysis/schema.js";
import { validateKnowledgeChunks } from "../server/knowledge/service.js";
import { buildCompactRequirementContext, computeCoverageMetrics } from "../server/test-design/v2-engine.js";
import { isAdvisoryDecision, requiresPrdRevisionForReview } from "../src/review-report.js";
import type { AnalysisItem } from "../src/types.js";
import type { SourceFile } from "../server/requirement-analysis/sources.js";
import type { KnowledgeSearchHit } from "../server/knowledge/qdrant.js";
import type { RequirementAnalysis } from "../server/requirement-analysis/schema.js";

function makeHit(id: string, docId: string, score: number): KnowledgeSearchHit {
  return {
    id,
    chunkId: id,
    documentId: docId,
    filename: `${docId}.md`,
    score,
    headings: [],
    pageNumbers: [],
    docItems: [],
    text: `content for ${id}`,
  };
}

function makeMdSource(name: string, content: string): SourceFile {
  return {
    id: "KB-1",
    name,
    mimeType: "text/markdown",
    scope: "knowledge",
    capability: "paragraph",
    capabilityNote: "",
    buffer: Buffer.from(content, "utf8"),
  };
}

describe("RAG integrity, governance gating, chunk quality, Markdown schema extraction, and constraints coverage", () => {
  it("enforces unified server & client P0 and conflict baseline gates without deadlocking P0 conditional risks", () => {
    const p0ConditionalRisk = {
      id: "DEC-006",
      description: "P0 条件性风险",
      origin: "inferred" as const,
      source_refs: ["SRC-1"],
      confidence: 0.9,
      issue_type: "ambiguity" as const,
      category: "conditional_risk" as const,
      severity: "P0" as const,
    };
    expect(isAdvisoryDecisionItem(p0ConditionalRisk)).toBe(false);
    expect(requiresPrdRevisionForDecision(p0ConditionalRisk)).toBe(false);
    expect(isAdvisoryDecision(p0ConditionalRisk as AnalysisItem)).toBe(false);
    expect(requiresPrdRevisionForReview(p0ConditionalRisk as AnalysisItem)).toBe(false);

    const downgradedConflict = {
      ...p0ConditionalRisk,
      severity: "P1" as const,
      issue_type: "conflict" as const,
      category: "conditional_risk" as const,
    };
    expect(isAdvisoryDecisionItem(downgradedConflict)).toBe(false);
    expect(requiresPrdRevisionForDecision(downgradedConflict)).toBe(true);
    expect(isAdvisoryDecision(downgradedConflict as AnalysisItem)).toBe(false);
    expect(requiresPrdRevisionForReview(downgradedConflict as AnalysisItem)).toBe(true);

    const p1Advisory = {
      ...p0ConditionalRisk,
      severity: "P1" as const,
      issue_type: "ambiguity" as const,
      category: "technical_design" as const,
    };
    expect(isAdvisoryDecisionItem(p1Advisory)).toBe(true);
    expect(isAdvisoryDecision(p1Advisory as AnalysisItem)).toBe(true);
  });

  it("balances regular and historical pools with max-score dedupe, dynamic backfill, and document diversity", () => {
    const regularHits = [
      makeHit("r1", "doc-arch", 0.92),
      makeHit("r2", "doc-arch", 0.88),
      makeHit("r3", "doc-arch", 0.85),
      makeHit("r4", "doc-arch", 0.84),
      makeHit("r5", "doc-sop", 0.78),
      makeHit("r6", "doc-compliance", 0.72),
      makeHit("r1", "doc-arch", 0.25), // lower duplicate score must NOT overwrite 0.92
      makeHit("r-noise", "doc-noise", 0.05), // below minScore
    ];
    const historicalHits = [
      makeHit("h1", "doc-618", 0.95),
      makeHit("h2", "doc-618", 0.90),
      makeHit("h3", "doc-618", 0.89),
      makeHit("h4", "doc-618", 0.87),
      makeHit("h5", "doc-618", 0.86),
    ];

    const selected = selectBalancedKnowledgeHits({
      regularHits,
      historicalHits,
      options: { topK: 8, regularMin: 5, historicalMin: 2, preferredMaxPerDocument: 3, minScore: 0.15 },
    });

    expect(selected.length).toBe(8);
    expect(selected.some((h) => h.chunkId === "r-noise")).toBe(false);
    // Max score preserved on duplicate chunkId
    expect(selected.find((h) => h.chunkId === "r1")?.score).toBe(0.92);
    // Doc diversity guarantees doc-sop and doc-compliance are NOT crowded out by doc-618
    expect(selected.some((h) => h.documentId === "doc-sop")).toBe(true);
    expect(selected.some((h) => h.documentId === "doc-compliance")).toBe(true);
    // Regular hits get at least their soft minimum (5)
    expect(selected.filter((h) => h.pool === "regular").length).toBeGreaterThanOrEqual(5);

    // Dynamic backfill when historical pool is empty
    const onlyRegular = selectBalancedKnowledgeHits({
      regularHits,
      historicalHits: [],
      options: { topK: 6, regularMin: 5, historicalMin: 2, preferredMaxPerDocument: 3, minScore: 0.15 },
    });
    expect(onlyRegular.length).toBe(6);
  });

  it("retains the highest score without turning historical evidence into a current rule", () => {
    const selected = selectBalancedKnowledgeHits({
      regularHits: [makeHit("same", "incident", 0.92), makeHit("same", "incident", 0.41)],
      historicalHits: [makeHit("same", "incident", 0.29)],
    });
    expect(selected).toMatchObject([{ pool: "historical_defect", score: 0.92 }]);
  });

  it("validates chunk quality and rejects shredded Markdown table fragments", () => {
    expect(() => validateKnowledgeChunks([
      {
        index: 0,
        text: "核心接口 SLA\n| 接口 | 限流 |\n| --- | --- |\n| /risk | 150 QPS |",
        rawText: "",
        tokenCount: 80,
        headings: ["核心接口 SLA"],
        captions: [],
        docItems: [],
        pageNumbers: [],
        metadata: {},
      },
    ], "arch.md")).not.toThrow();

    // Shredded mid-row pipe without closing |
    expect(() => validateKnowledgeChunks([
      {
        index: 1,
        text: "| /risk/v1/evaluate | 风控引擎 | 150",
        rawText: "",
        tokenCount: 15,
        headings: [],
        captions: [],
        docItems: [],
        pageNumbers: [],
        metadata: {},
      },
    ], "arch.md")).toThrow(/表格行中间截断/);

    // Multi-line table fragment missing header separator
    expect(() => validateKnowledgeChunks([
      {
        index: 2,
        text: "| /a | 100 QPS |\n| /b | 200 QPS |",
        rawText: "",
        tokenCount: 20,
        headings: [],
        captions: [],
        docItems: [],
        pageNumbers: [],
        metadata: {},
      },
    ], "arch.md")).toThrow(/丢失 Markdown 表头分隔行/);
  });

  it("deterministically extracts Markdown tool input/output schemas while ignoring ordinary JSON examples", () => {
    const skillMd = `---
name: execute_instant_refund
description: 执行极速退款
---

# execute_instant_refund

## 输入参数 Schema
\`\`\`json
{
  "type": "object",
  "properties": {
    "order_id": { "type": "string", "pattern": "^ORD-[0-9]+$" },
    "refund_amount": { "type": "number", "minimum": 0.01, "maximum": 500 },
    "refund_type": { "type": "string", "enum": ["RETURN_AND_REFUND", "REFUND_ONLY", "CANCEL_UNSHIPPED"] },
    "user_confirmed": { "type": "boolean" }
  },
  "required": ["order_id", "refund_amount", "user_confirmed"],
  "additionalProperties": false
}
\`\`\`

## 正常调用示例
\`\`\`json
{
  "order_id": "ORD-12345",
  "refund_amount": 99.5,
  "user_confirmed": true
}
\`\`\`

## 返回输出示例
\`\`\`json
{
  "status": "PROCESSING",
  "refund_id": "RF-001"
}
\`\`\`
`;
    const assets = collectRequirementContracts([makeMdSource("skill_execute_instant_refund.md", skillMd)]);
    expect(assets).toHaveLength(1);
    expect(assets[0].format).toBe("tool_registry");
    expect(assets[0].entries.some((e) => e.kind === "tool" && e.name === "execute_instant_refund")).toBe(true);
    const amountField = assets[0].entries.find((e) => e.kind === "field" && e.name === "refund_amount");
    expect(amountField).toBeDefined();
    expect((amountField?.value as { requiredByParent: boolean; schema: { maximum: number } }).requiredByParent).toBe(true);
    expect((amountField?.value as { schema: { maximum: number } }).schema.maximum).toBe(500);
    // Output example preserved; ordinary sample call NOT misclassified as schema or output_example
    expect(assets[0].entries.filter((e) => e.kind === "output_example")).toHaveLength(1);
    expect(assets[0].entries.filter((e) => e.kind === "schema")).toHaveLength(1);
  });

  it("tracks constraints coverage alongside requirements, rules, exceptions, and decisions", () => {
    const doc = {
      schema_version: "requirement-analysis/v5",
      summary: { id: "SUM-1", description: "s", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 },
      features: [],
      requirements: [{ id: "REQ-001", description: "r1", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 }],
      actors: [],
      business_rules: [{ id: "RULE-001", description: "b1", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 }],
      flows: [],
      states: [],
      exceptions: [{ id: "EXC-001", description: "e1", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 }],
      constraints: [
        { id: "CON-001", description: "禁止贬低竞品", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 },
        { id: "CON-002", description: "P95 <= 3s", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 },
      ],
      open_questions: [{ id: "DEC-001", description: "q1", origin: "inferred", source_refs: ["SRC-1"], confidence: 0.9, issue_type: "missing" }],
      sources: [{ id: "SRC-1", source_file_id: "DOC-1", source_file_name: "prd.md", locator_type: "paragraph", locator: "1", excerpt: "e", description: "d" }],
      contracts: [],
    } as unknown as RequirementAnalysis;

    const ctx = buildCompactRequirementContext(doc);
    const cov = computeCoverageMetrics(
      [{ trace_refs: ["REQ-001", "RULE-001", "EXC-001", "CON-001", "DEC-001"], source_refs: ["SRC-1"] }],
      ctx,
    );
    expect(cov.constraints).toEqual({ covered: 1, total: 2 });
    expect(cov.requirements).toEqual({ covered: 1, total: 1 });
  });
});
