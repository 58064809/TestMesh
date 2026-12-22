import { z } from "zod";
import type { CandidateRequirementReview } from "./review-adjudication-types.js";

const GoldFindingSchema = z.object({
  id: z.string().min(1),
  classification: z.enum(["explicit_open_issue", "review_question", "conditional_risk", "false_positive"]),
  issueType: z.enum(["missing", "ambiguity", "conflict"]),
  acceptableIssueTypes: z.array(z.enum(["missing", "ambiguity", "conflict"])).min(1).optional(),
  acceptableClassifications: z.array(z.enum(["explicit_open_issue", "review_question", "conditional_risk"])).min(1).optional(),
  terms: z.array(z.string().min(1)).min(2),
  termAlternatives: z.array(z.array(z.string().min(1)).min(2)).min(1).optional(),
  minimumTermMatches: z.number().int().positive().default(2),
  summary: z.string().min(1),
}).strict();

export const RequirementReviewBenchmarkSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  status: z.enum(["pending-human-approval", "approved"]),
  limitations: z.array(z.string().min(1)).min(1),
  findings: z.array(GoldFindingSchema).min(1),
}).strict();

export type RequirementReviewBenchmark = z.infer<typeof RequirementReviewBenchmarkSchema>;

export const RequirementReviewAdjudicationSchema = z.object({
  benchmarkVersion: z.string().min(1),
  status: z.enum(["candidate", "approved"]),
  adjudicatedBy: z.string().min(1),
  rows: z.array(z.object({
    candidateId: z.string().min(1),
    goldId: z.string().min(1).nullable(),
    verdict: z.enum(["confirmed_match", "novel_valid", "invalid", "duplicate", "known_false_positive"]),
    classificationCorrect: z.boolean(),
    evidenceValid: z.boolean(),
    notes: z.string(),
  }).strict()),
}).strict();

export type RequirementReviewAdjudication = z.infer<typeof RequirementReviewAdjudicationSchema>;

function matchCount(description: string, finding: z.infer<typeof GoldFindingSchema>) {
  const text = description.toLowerCase();
  return finding.terms.filter((term) => text.includes(term.toLowerCase())).length;
}

function matches(description: string, finding: z.infer<typeof GoldFindingSchema>) {
  const text = description.toLowerCase();
  return matchCount(description, finding) >= Math.min(finding.minimumTermMatches, finding.terms.length)
    || (finding.termAlternatives ?? []).some((terms) => terms.every((term) => text.includes(term.toLowerCase())));
}

function matchScore(description: string, finding: z.infer<typeof GoldFindingSchema>) {
  const regular = matchCount(description, finding);
  return matches(description, finding) ? Math.max(regular, finding.minimumTermMatches) : regular;
}

export function buildRequirementReviewAdjudicationWorksheet(
  output: CandidateRequirementReview,
  benchmark: RequirementReviewBenchmark,
) {
  return {
    benchmark: {
      name: benchmark.name,
      version: benchmark.version,
      status: benchmark.status,
      limitations: benchmark.limitations,
    },
    instructions: [
      "自动建议只用于定位可能的金标或已知反例，不代表裁决结果。",
      "每个 candidate 必须人工选择 confirmed_match、novel_valid、invalid、duplicate 或 known_false_positive。",
      "confirmed_match 必须填写唯一 goldId；novel_valid/invalid/duplicate/known_false_positive 的 goldId 规则由裁决 Schema 校验。",
      "裁决者必须核对 sourceRefs 对应原文，不能只阅读候选描述。",
    ],
    rows: output.findings.map((candidate) => {
      const suggestions = benchmark.findings.map((finding) => ({
        goldId: finding.id,
        classification: finding.classification,
        issueType: finding.issueType,
        summary: finding.summary,
        lexicalScore: matchScore(candidate.description, finding),
        automaticMatch: (finding.acceptableIssueTypes ?? [finding.issueType]).includes(candidate.issue_type)
          && matches(candidate.description, finding),
      })).filter((item) => item.lexicalScore > 0)
        .sort((left, right) => Number(right.automaticMatch) - Number(left.automaticMatch)
          || right.lexicalScore - left.lexicalScore
          || left.goldId.localeCompare(right.goldId));
      return {
        candidateId: candidate.id,
        classification: candidate.classification,
        issueType: candidate.issue_type,
        origin: candidate.origin,
        description: candidate.description,
        sourceRefs: candidate.source_refs,
        confidence: candidate.confidence,
        suggestions,
        humanDecision: {
          verdict: null,
          goldId: null,
          classificationCorrect: null,
          evidenceValid: null,
          notes: "",
        },
      };
    }),
  };
}

function oneToOneMatches(
  output: CandidateRequirementReview,
  expected: Array<z.infer<typeof GoldFindingSchema>>,
) {
  const edges = expected.map((finding) => output.findings
    .map((candidate, candidateIndex) => ({ candidate, candidateIndex, score: matchScore(candidate.description, finding) }))
    .filter(({ candidate }) => (finding.acceptableIssueTypes ?? [finding.issueType]).includes(candidate.issue_type)
      && matches(candidate.description, finding))
    .sort((left, right) => right.score - left.score));
  const candidateOwner = new Map<number, number>();
  const expectedCandidate = new Map<number, number>();
  const assign = (expectedIndex: number, visited: Set<number>): boolean => {
    for (const edge of edges[expectedIndex]) {
      if (visited.has(edge.candidateIndex)) continue;
      visited.add(edge.candidateIndex);
      const previousOwner = candidateOwner.get(edge.candidateIndex);
      if (previousOwner === undefined || assign(previousOwner, visited)) {
        candidateOwner.set(edge.candidateIndex, expectedIndex);
        expectedCandidate.set(expectedIndex, edge.candidateIndex);
        return true;
      }
    }
    return false;
  };
  for (const expectedIndex of expected.keys()) assign(expectedIndex, new Set());
  return expected.map((finding, expectedIndex) => ({
    finding,
    candidate: expectedCandidate.has(expectedIndex) ? output.findings[expectedCandidate.get(expectedIndex)!] : undefined,
    candidateIndex: expectedCandidate.get(expectedIndex),
  }));
}

export function evaluateRequirementReview(
  output: CandidateRequirementReview,
  benchmark: RequirementReviewBenchmark,
) {
  const expected = benchmark.findings.filter((finding) => finding.classification !== "false_positive");
  const forbidden = benchmark.findings.filter((finding) => finding.classification === "false_positive");
  const matched = oneToOneMatches(output, expected);
  const falsePositives = forbidden.flatMap((finding) => output.findings
    .filter((item) => (finding.acceptableIssueTypes ?? [finding.issueType]).includes(item.issue_type) && matches(item.description, finding))
    .map((candidate) => ({ finding, candidate })));
  const detected = matched.filter((item) => item.candidate);
  const matchedCandidateIndexes = new Set(detected.map((item) => item.candidateIndex));
  const knownFalsePositiveCandidateIndexes = new Set(falsePositives.map(({ candidate }) => output.findings.indexOf(candidate)));
  const originCorrect = detected.filter(({ finding, candidate }) => (
    finding.classification === "explicit_open_issue"
      ? candidate!.classification === "explicit_open_issue" && candidate!.origin === "explicit"
      : (finding.acceptableClassifications ?? [finding.classification]).some((classification) => classification === candidate!.classification)
        && candidate!.origin === "inferred"
  ));
  const evidenceValid = detected.filter(({ candidate }) => (
    candidate!.issue_type === "missing"
      ? candidate!.source_refs.length >= 1
      : (candidate!.issue_type === "ambiguity" && candidate!.source_refs.length >= 1)
      || (candidate!.issue_type === "conflict" && new Set(candidate!.source_refs).size >= 2)
  ));
  const ratio = (count: number, total: number) => total === 0 ? 1 : count / total;
  return {
    expectedCount: expected.length,
    reportedCount: output.findings.length,
    detectedIds: detected.map(({ finding }) => finding.id),
    missedIds: matched.filter((item) => !item.candidate).map(({ finding }) => finding.id),
    knownFalsePositiveIds: falsePositives.map(({ finding }) => finding.id),
    unjudgedFindingIds: output.findings
      .map((finding, index) => ({ finding, index }))
      .filter(({ index }) => !matchedCandidateIndexes.has(index) && !knownFalsePositiveCandidateIndexes.has(index))
      .map(({ finding }) => finding.id),
    unjudgedCount: output.findings.length - new Set([...matchedCandidateIndexes, ...knownFalsePositiveCandidateIndexes]).size,
    recall: ratio(detected.length, expected.length),
    classificationAccuracy: ratio(originCorrect.length, detected.length),
    evidenceValidity: ratio(evidenceValid.length, detected.length),
    knownFalsePositiveRate: forbidden.length === 0 ? 0 : new Set(falsePositives.map(({ finding }) => finding.id)).size / forbidden.length,
  };
}

export function evaluateAdjudicatedRequirementReview(
  output: CandidateRequirementReview,
  benchmark: RequirementReviewBenchmark,
  adjudication: RequirementReviewAdjudication,
) {
  if (adjudication.benchmarkVersion !== benchmark.version) throw new Error("裁决表与 Benchmark 版本不一致");
  const outputIds = new Set(output.findings.map((finding) => finding.id));
  const rowIds = adjudication.rows.map((row) => row.candidateId);
  const duplicateRows = [...new Set(rowIds.filter((id, index) => rowIds.indexOf(id) !== index))];
  const unknownCandidates = rowIds.filter((id) => !outputIds.has(id));
  const unadjudicatedCandidates = [...outputIds].filter((id) => !rowIds.includes(id));
  if (duplicateRows.length || unknownCandidates.length) {
    throw new Error(`裁决表候选映射无效：duplicate=${duplicateRows.join(",")}; unknown=${unknownCandidates.join(",")}`);
  }
  const expected = benchmark.findings.filter((finding) => finding.classification !== "false_positive");
  const expectedIds = new Set(expected.map((finding) => finding.id));
  const matchedRows = adjudication.rows.filter((row) => row.verdict === "confirmed_match");
  const invalidGoldIds = matchedRows.flatMap((row) => row.goldId && !expectedIds.has(row.goldId) ? [row.goldId] : []);
  const matchedGoldIds = matchedRows.flatMap((row) => row.goldId ? [row.goldId] : []);
  const duplicateGoldMatches = [...new Set(matchedGoldIds.filter((id, index) => matchedGoldIds.indexOf(id) !== index))];
  if (invalidGoldIds.length || duplicateGoldMatches.length || matchedRows.some((row) => !row.goldId)) {
    throw new Error(`裁决表金标映射无效：invalid=${invalidGoldIds.join(",")}; duplicate=${duplicateGoldMatches.join(",")}`);
  }
  const validRows = adjudication.rows.filter((row) => row.verdict === "confirmed_match" || row.verdict === "novel_valid");
  const ratio = (count: number, total: number) => total === 0 ? 1 : count / total;
  return {
    evidenceClass: adjudication.status === "approved" && benchmark.status === "approved"
      ? "human-approved"
      : "candidate-human-adjudication",
    formallyDecidable: benchmark.status === "approved"
      && adjudication.status === "approved"
      && unadjudicatedCandidates.length === 0,
    expectedCount: expected.length,
    reportedCount: output.findings.length,
    matchedGoldIds,
    missedGoldIds: expected.map((finding) => finding.id).filter((id) => !matchedGoldIds.includes(id)),
    novelValidCandidateIds: adjudication.rows.filter((row) => row.verdict === "novel_valid").map((row) => row.candidateId),
    invalidCandidateIds: adjudication.rows.filter((row) => row.verdict === "invalid" || row.verdict === "known_false_positive").map((row) => row.candidateId),
    duplicateCandidateIds: adjudication.rows.filter((row) => row.verdict === "duplicate").map((row) => row.candidateId),
    unadjudicatedCandidateIds: unadjudicatedCandidates,
    recall: ratio(new Set(matchedGoldIds).size, expected.length),
    precision: ratio(validRows.length, output.findings.length),
    classificationAccuracy: ratio(validRows.filter((row) => row.classificationCorrect).length, validRows.length),
    evidenceValidity: ratio(validRows.filter((row) => row.evidenceValid).length, validRows.length),
    duplicateRate: ratio(adjudication.rows.filter((row) => row.verdict === "duplicate").length, output.findings.length),
  };
}

export function compareDirectAndReviewed(input: {
  direct: ReturnType<typeof evaluateRequirementReview>;
  reviewed: ReturnType<typeof evaluateRequirementReview>;
  directTokens: number;
  reviewedTokens: number;
  directLatencyMs: number;
  reviewedLatencyMs: number;
}) {
  const adjudicationComplete = input.direct.unjudgedCount === 0 && input.reviewed.unjudgedCount === 0;
  const checks = {
    adjudicationComplete,
    recallNotWorse: input.reviewed.recall >= input.direct.recall,
    classificationNotWorse: input.reviewed.classificationAccuracy >= input.direct.classificationAccuracy,
    completeCandidateRecall: input.reviewed.recall === 1,
    evidenceStrictlyBetter: input.reviewed.evidenceValidity > input.direct.evidenceValidity,
    knownFalsePositivesNotWorse: input.reviewed.knownFalsePositiveRate <= input.direct.knownFalsePositiveRate,
    noKnownFalsePositive: input.reviewed.knownFalsePositiveRate === 0,
  };
  return {
    passed: adjudicationComplete && Object.values(checks).every(Boolean),
    decision: adjudicationComplete ? "comparable" : "requires-human-adjudication",
    checks,
    costs: {
      directTokens: input.directTokens,
      reviewedTokens: input.reviewedTokens,
      tokenRatio: input.directTokens === 0 ? null : input.reviewedTokens / input.directTokens,
      directLatencyMs: input.directLatencyMs,
      reviewedLatencyMs: input.reviewedLatencyMs,
      latencyRatio: input.directLatencyMs === 0 ? null : input.reviewedLatencyMs / input.directLatencyMs,
    },
  };
}
