import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvaluatorCalibrationSampleSchema,
  RequirementGoldItemSchema,
  runControlledCodeEvaluator,
  runRequirementAnalysisDeterministicEvaluation,
} from "../server/prompt-engineering/requirement-analysis-evaluators.js";

const root = path.resolve(import.meta.dirname, "..");
const readJsonl = async (relative: string) => (await readFile(path.join(root, relative), "utf8"))
  .trim().split(/\r?\n/).map((line) => JSON.parse(line));

describe("requirement analysis evaluator datasets", () => {
  it("contains exactly 120 controlled calibration samples with the declared balance", async () => {
    const rows = (await readJsonl("evaluation/datasets/evaluator_benchmark/smart_shopping_v1.1/calibration_samples.jsonl"))
      .map((row) => EvaluatorCalibrationSampleSchema.parse(row));
    expect(rows).toHaveLength(120);
    expect(rows.filter((row) => row.evaluator_kind === "code")).toHaveLength(60);
    expect(rows.filter((row) => row.evaluator_kind === "llm_judge")).toHaveLength(60);
    expect(rows.filter((row) => row.expected.verdict === "PASS")).toHaveLength(50);
    expect(rows.filter((row) => row.expected.verdict === "FAIL")).toHaveLength(70);
  });

  it("classifies every controlled Code Evaluator sample exactly", async () => {
    const rows = (await readJsonl("evaluation/datasets/evaluator_benchmark/smart_shopping_v1.1/calibration_samples.jsonl"))
      .map((row) => EvaluatorCalibrationSampleSchema.parse(row))
      .filter((row) => row.evaluator_kind === "code");
    for (const row of rows) {
      const actual = runControlledCodeEvaluator(row);
      expect(actual.verdict, row.sample_id).toBe(row.expected.verdict);
      expect(actual.defectType, row.sample_id).toBe(row.expected.defect_type);
    }
  });

  it("keeps candidate gold explicitly pending human review", async () => {
    const manifest = JSON.parse(await readFile(path.join(root, "evaluation/datasets/requirement_analysis/smart_shopping_v1.1/manifest.json"), "utf8"));
    expect(manifest.annotation_status).toBe("pending_human_review");
    expect(manifest.source_document.status).toBe("under_review");
    expect(manifest.contamination_control).toContain("不得进入需求分析 Agent");
  });

  it("checks deterministic schema, IDs, references and literal fact assertions", async () => {
    const gold = (await readJsonl("evaluation/datasets/requirement_analysis/smart_shopping_v1.1/core_facts.jsonl"))
      .map((row) => RequirementGoldItemSchema.parse(row));
    const candidate = {
      summary: { id: "SUM-1", description: "首次推荐默认 3 款；明确数量只允许 1 至 5 的整数。", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 },
      features: [], requirements: [], actors: [], business_rules: [], flows: [], states: [], constraints: [], exceptions: [], open_questions: [],
      sources: [{ id: "SRC-1", description: "数量规则", origin: "explicit", source_refs: [], confidence: 1, source_file_id: "ATT-1", source_file_name: "prd.md", locator_type: "paragraph", locator: "段落1", excerpt: "未明确指定数量时，推荐3款。" }],
    };
    const result = runRequirementAnalysisDeterministicEvaluation({ candidate, goldItems: gold.slice(0, 2) });
    expect(result).toMatchObject({ schemaValid: true, uniqueIds: true, sourceReferencesValid: true });
    expect(result.deterministicFactCoverage).toBe(1);
  });

  it("rejects invented source references deterministically", async () => {
    const gold = (await readJsonl("evaluation/datasets/requirement_analysis/smart_shopping_v1.1/core_facts.jsonl"))
      .map((row) => RequirementGoldItemSchema.parse(row));
    const candidate = {
      summary: { id: "SUM-1", description: "默认推荐3款", origin: "explicit", source_refs: ["SRC-MISSING"], confidence: 1 },
      features: [], requirements: [], actors: [], business_rules: [], flows: [], states: [], constraints: [], exceptions: [], open_questions: [],
      sources: [{ id: "SRC-1", description: "数量规则", origin: "explicit", source_refs: [], confidence: 1, source_file_id: "ATT-1", source_file_name: "prd.md", locator_type: "paragraph", locator: "段落1", excerpt: "默认推荐3款" }],
    };
    expect(runRequirementAnalysisDeterministicEvaluation({ candidate, goldItems: gold.slice(0, 1) })).toMatchObject({
      schemaValid: true, sourceReferencesValid: false,
    });
  });
});
