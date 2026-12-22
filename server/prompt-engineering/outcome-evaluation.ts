import { z } from "zod";
import { RequirementAnalysisSchema, type RequirementAnalysis } from "../requirement-analysis/schema.js";

export const PromptOutcomeExpectedSchema = z.object({
  issueType: z.enum(["missing", "ambiguity", "conflict"]),
  terms: z.array(z.string().min(1)).min(1),
  paragraphs: z.array(z.number().int().positive()).min(1),
  summary: z.string().min(1),
  maximumAdditionalQuestions: z.number().int().nonnegative().optional(),
}).strict();

export interface PromptOutcomeSample {
  caseId: string;
  analysis: RequirementAnalysis;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  latencyMs: number;
}

export function evaluatePromptOutcome(sample: PromptOutcomeSample, expected: z.infer<typeof PromptOutcomeExpectedSchema>) {
  const schemaPass = RequirementAnalysisSchema.safeParse(sample.analysis).success;
  const matches = sample.analysis.open_questions.filter((item) => (
    item.issue_type === expected.issueType
    && expected.terms.some((term) => item.description.toLowerCase().includes(term.toLowerCase()))
  ));
  const sourceIds = new Set(matches.flatMap((item) => item.source_refs));
  const locators = sample.analysis.sources
    .filter((source) => sourceIds.has(source.id))
    .map((source) => source.locator);
  const evidenceLocated = matches.length > 0 && (
    expected.issueType === "missing"
    || expected.paragraphs.every((paragraph) => locators.some((locator) => locator.includes(String(paragraph))))
  );
  const additionalQuestionCount = Math.max(0, sample.analysis.open_questions.length - matches.length);
  const overreportingPass = expected.maximumAdditionalQuestions === undefined
    ? true
    : additionalQuestionCount <= expected.maximumAdditionalQuestions;
  return {
    caseId: sample.caseId,
    schemaPass,
    defectDetected: matches.length > 0,
    evidenceLocated,
    // Volume alone is not an overreporting oracle. Enforce a limit only when the
    // human-curated sample explicitly declares how many additional issues are valid.
    overreportingPass,
    openQuestionCount: sample.analysis.open_questions.length,
    additionalQuestionCount,
    totalTokens: sample.usage.totalTokens,
    latencyMs: sample.latencyMs,
  };
}

export type PromptOutcomeEvaluation = ReturnType<typeof evaluatePromptOutcome>;

export function summarizePromptOutcomes(rows: PromptOutcomeEvaluation[]) {
  if (rows.length === 0) throw new Error("Prompt Outcome 汇总至少需要一条结果");
  const ratio = (field: "schemaPass" | "defectDetected" | "evidenceLocated" | "overreportingPass") => (
    rows.filter((row) => row[field]).length / rows.length
  );
  const average = (field: "totalTokens" | "latencyMs") => (
    rows.reduce((sum, row) => sum + row[field], 0) / rows.length
  );
  return {
    sampleCount: rows.length,
    schemaPassRate: ratio("schemaPass"),
    defectDetectionRate: ratio("defectDetected"),
    evidenceLocationRate: ratio("evidenceLocated"),
    overreportingPassRate: ratio("overreportingPass"),
    averageTotalTokens: average("totalTokens"),
    averageLatencyMs: average("latencyMs"),
  };
}

export type PromptOutcomeSummary = ReturnType<typeof summarizePromptOutcomes>;

export function comparePromptOutcomeSummaries(baseline: PromptOutcomeSummary, candidate: PromptOutcomeSummary) {
  if (baseline.sampleCount !== candidate.sampleCount) throw new Error("baseline 与 candidate 必须使用相同样本数量");
  const checks = {
    schemaComplete: candidate.schemaPassRate === 1,
    detectionNotRegressed: candidate.defectDetectionRate >= baseline.defectDetectionRate,
    evidenceNotRegressed: candidate.evidenceLocationRate >= baseline.evidenceLocationRate,
    overreportingNotRegressed: candidate.overreportingPassRate >= baseline.overreportingPassRate,
    tokenBudget: baseline.averageTotalTokens === 0 || candidate.averageTotalTokens <= baseline.averageTotalTokens * 1.25,
    latencyBudget: baseline.averageLatencyMs === 0 || candidate.averageLatencyMs <= baseline.averageLatencyMs * 1.25,
  };
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
    deltas: {
      defectDetectionRate: candidate.defectDetectionRate - baseline.defectDetectionRate,
      evidenceLocationRate: candidate.evidenceLocationRate - baseline.evidenceLocationRate,
      overreportingPassRate: candidate.overreportingPassRate - baseline.overreportingPassRate,
      averageTotalTokens: candidate.averageTotalTokens - baseline.averageTotalTokens,
      averageLatencyMs: candidate.averageLatencyMs - baseline.averageLatencyMs,
    },
  };
}
