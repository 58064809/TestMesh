import { describe, expect, it } from "vitest";
import {
  comparePromptOutcomeSummaries,
  evaluatePromptOutcome,
  summarizePromptOutcomes,
} from "../server/prompt-engineering/outcome-evaluation.js";
import type { RequirementAnalysis } from "../server/requirement-analysis/schema.js";

function analysis(description: string, locator = "段落 2", questionCount = 1): RequirementAnalysis {
  return {
    summary: null,
    features: [], requirements: [], actors: [], business_rules: [], flows: [], states: [], constraints: [], exceptions: [],
    open_questions: Array.from({ length: questionCount }, (_, index) => ({
      id: `OQ-${index + 1}`,
      description: index === 0 ? description : `额外问题 ${index}`,
      issue_type: "ambiguity" as const,
      origin: "explicit" as const,
      source_refs: ["SRC-1"],
      confidence: 1,
    })),
    sources: [{
      id: "SRC-1", description: "原文", origin: "explicit", source_refs: [], confidence: 1,
      source_file_id: "ATT-1", source_file_name: "case.md", locator_type: "paragraph", locator, excerpt: "系统应尽快处理。",
    }],
  };
}

describe("prompt outcome evaluation", () => {
  it("evaluates controlled defect detection and evidence without an LLM judge", () => {
    const result = evaluatePromptOutcome({
      caseId: "A-1", analysis: analysis("尽快缺少量化时限"),
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, latencyMs: 100,
    }, { issueType: "ambiguity", terms: ["尽快", "时限"], paragraphs: [2], summary: "时限不明确" });
    expect(result).toMatchObject({ schemaPass: true, defectDetected: true, evidenceLocated: true, overreportingPass: true });
  });

  it("does not treat finding volume as overreporting without a human-curated limit", () => {
    const result = evaluatePromptOutcome({
      caseId: "A-many", analysis: analysis("尽快缺少量化时限", "段落 2", 8),
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, latencyMs: 100,
    }, { issueType: "ambiguity", terms: ["尽快", "时限"], paragraphs: [2], summary: "时限不明确" });
    expect(result).toMatchObject({ overreportingPass: true, openQuestionCount: 8, additionalQuestionCount: 7 });
  });

  it("blocks a candidate that regresses quality or exceeds the operating budget", () => {
    const baseline = summarizePromptOutcomes([
      { caseId: "1", schemaPass: true, defectDetected: true, evidenceLocated: true, overreportingPass: true, openQuestionCount: 1, totalTokens: 100, latencyMs: 100 },
      { caseId: "2", schemaPass: true, defectDetected: true, evidenceLocated: true, overreportingPass: true, openQuestionCount: 1, totalTokens: 100, latencyMs: 100 },
    ]);
    const candidate = summarizePromptOutcomes([
      { caseId: "1", schemaPass: true, defectDetected: true, evidenceLocated: true, overreportingPass: true, openQuestionCount: 1, totalTokens: 140, latencyMs: 140 },
      { caseId: "2", schemaPass: true, defectDetected: false, evidenceLocated: false, overreportingPass: true, openQuestionCount: 1, totalTokens: 140, latencyMs: 140 },
    ]);
    const comparison = comparePromptOutcomeSummaries(baseline, candidate);
    expect(comparison.passed).toBe(false);
    expect(comparison.checks).toMatchObject({ detectionNotRegressed: false, evidenceNotRegressed: false, tokenBudget: false, latencyBudget: false });
  });
});
