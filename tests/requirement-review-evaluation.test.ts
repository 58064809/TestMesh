import { describe, expect, it } from "vitest";
import {
  buildRequirementReviewAdjudicationWorksheet,
  compareDirectAndReviewed,
  evaluateAdjudicatedRequirementReview,
  evaluateRequirementReview,
  RequirementReviewAdjudicationSchema,
  RequirementReviewBenchmarkSchema,
} from "../server/prompt-engineering/requirement-review-evaluation.js";

const benchmark = RequirementReviewBenchmarkSchema.parse({
  name: "review", version: "candidate", status: "pending-human-approval", limitations: ["not approved"],
  findings: [
    { id: "R-1", classification: "review_question", issueType: "missing", terms: ["澄清", "上下文"], minimumTermMatches: 2, summary: "缺口" },
    { id: "FP-1", classification: "false_positive", issueType: "missing", terms: ["失败", "重试", "未定义"], minimumTermMatches: 3, summary: "已有规则" },
  ],
});

describe("requirement review comparison gate", () => {
  it("scores recall and known false positives without using a fixed finding count", () => {
    const result = evaluateRequirementReview({ findings: [{
      id: "F-1", classification: "review_question", issue_type: "missing", origin: "inferred",
      description: "澄清期间的上下文更新没有规定", source_refs: [], confidence: 0.8,
    }] }, benchmark);
    expect(result).toMatchObject({ recall: 1, knownFalsePositiveRate: 0, detectedIds: ["R-1"] });
  });

  it("does not promote C when it is worse than the direct baseline", () => {
    const direct = evaluateRequirementReview({ findings: [{
      id: "F-1", classification: "review_question", issue_type: "missing", origin: "inferred",
      description: "澄清期间的上下文更新没有规定", source_refs: [], confidence: 0.8,
    }] }, benchmark);
    const reviewed = evaluateRequirementReview({ findings: [] }, benchmark);
    expect(compareDirectAndReviewed({
      direct, reviewed, directTokens: 100, reviewedTokens: 50, directLatencyMs: 100, reviewedLatencyMs: 80,
    })).toMatchObject({ passed: false, decision: "comparable", checks: { recallNotWorse: false, completeCandidateRecall: false } });
  });

  it("refuses to make a formal comparison while novel findings remain unjudged", () => {
    const direct = evaluateRequirementReview({ findings: [] }, benchmark);
    const reviewed = evaluateRequirementReview({ findings: [{
      id: "F-NOVEL", classification: "conditional_risk", issue_type: "missing", origin: "inferred",
      description: "并发审批版本锁定未定义", source_refs: [], confidence: 0.8,
    }] }, benchmark);
    expect(compareDirectAndReviewed({
      direct, reviewed, directTokens: 100, reviewedTokens: 100, directLatencyMs: 100, reviewedLatencyMs: 100,
    })).toMatchObject({ passed: false, decision: "requires-human-adjudication", checks: { adjudicationComplete: false } });
  });

  it("never reuses one reported finding to inflate recall across multiple gold findings", () => {
    const overlapping = RequirementReviewBenchmarkSchema.parse({
      name: "overlap", version: "candidate", status: "pending-human-approval", limitations: ["calibration"],
      findings: [
        { id: "R-1", classification: "review_question", issueType: "missing", terms: ["澄清", "上下文"], minimumTermMatches: 2, summary: "缺口一" },
        { id: "R-2", classification: "review_question", issueType: "missing", terms: ["更新", "条件"], minimumTermMatches: 2, summary: "缺口二" },
      ],
    });
    const result = evaluateRequirementReview({ findings: [{
      id: "F-ONE", classification: "review_question", issue_type: "missing", origin: "inferred",
      description: "澄清期间上下文更新条件未定义", source_refs: [], confidence: 0.8,
    }] }, overlapping);
    expect(result.recall).toBe(0.5);
    expect(result.detectedIds).toHaveLength(1);
  });

  it("preserves a previous gold mapping after augmenting-path reassignment", () => {
    const reassignment = RequirementReviewBenchmarkSchema.parse({
      name: "reassignment", version: "candidate", status: "pending-human-approval", limitations: ["calibration"],
      findings: [
        { id: "R-FLEX", classification: "review_question", issueType: "missing", terms: ["共同", "条件"], minimumTermMatches: 2, summary: "可匹配两个候选" },
        { id: "R-ONLY", classification: "review_question", issueType: "missing", terms: ["专属", "共同"], minimumTermMatches: 2, summary: "只能匹配第一个候选" },
      ],
    });
    const result = evaluateRequirementReview({ findings: [
      { id: "F-A", classification: "review_question", issue_type: "missing", origin: "inferred", description: "专属共同条件", source_refs: [], confidence: 0.8 },
      { id: "F-B", classification: "review_question", issue_type: "missing", origin: "inferred", description: "共同条件", source_refs: [], confidence: 0.8 },
    ] }, reassignment);
    expect(result).toMatchObject({ recall: 1, detectedIds: ["R-FLEX", "R-ONLY"], unjudgedCount: 0 });
  });

  it("keeps unmatched output pending human adjudication instead of calling it correct or false", () => {
    const result = evaluateRequirementReview({ findings: [{
      id: "F-EXTRA", classification: "conditional_risk", issue_type: "missing", origin: "inferred",
      description: "并发写入时版本号处理未说明", source_refs: [], confidence: 0.7,
    }] }, benchmark);
    expect(result).toMatchObject({ recall: 0, knownFalsePositiveRate: 0, unjudgedCount: 1, unjudgedFindingIds: ["F-EXTRA"] });
  });

  it("accepts an explicitly adjudicated equivalent taxonomy without weakening term matching", () => {
    const flexible = RequirementReviewBenchmarkSchema.parse({
      name: "flexible", version: "candidate", status: "pending-human-approval", limitations: ["calibration"],
      findings: [{
        id: "R-1", classification: "review_question", acceptableClassifications: ["review_question", "conditional_risk"],
        issueType: "missing", acceptableIssueTypes: ["missing", "ambiguity"],
        terms: ["继续推荐", "重复"], minimumTermMatches: 2, summary: "继续推荐语义",
      }],
    });
    const result = evaluateRequirementReview({ findings: [{
      id: "F-1", classification: "conditional_risk", issue_type: "ambiguity", origin: "inferred",
      description: "继续推荐是否排除重复商品不明确", source_refs: ["SRC-1"], confidence: 0.8,
    }] }, flexible);
    expect(result).toMatchObject({ recall: 1, classificationAccuracy: 1, unjudgedCount: 0 });
  });

  it("accepts calibrated semantic paraphrase alternatives without globally weakening matching", () => {
    const paraphrase = RequirementReviewBenchmarkSchema.parse({
      name: "paraphrase", version: "candidate", status: "pending-human-approval", limitations: ["calibration"],
      findings: [{
        id: "R-1", classification: "review_question", issueType: "ambiguity",
        terms: ["轻量", "同义", "85g", "表达"], minimumTermMatches: 2,
        termAlternatives: [["重量", "近义"]], summary: "轻量表达覆盖",
      }],
    });
    const result = evaluateRequirementReview({ findings: [{
      id: "F-1", classification: "review_question", issue_type: "ambiguity", origin: "inferred",
      description: "重量近义输入的映射范围没有定义", source_refs: ["SRC-1"], confidence: 0.8,
    }] }, paraphrase);
    expect(result).toMatchObject({ recall: 1, detectedIds: ["R-1"], unjudgedCount: 0 });
  });

  it("uses complete one-to-one human adjudication for formal precision and recall", () => {
    const approvedBenchmark = RequirementReviewBenchmarkSchema.parse({ ...benchmark, status: "approved" });
    const output = { findings: [
      { id: "F-MATCH", classification: "review_question" as const, issue_type: "missing" as const, origin: "inferred" as const, description: "澄清上下文", source_refs: [], confidence: 0.8 },
      { id: "F-NOVEL", classification: "conditional_risk" as const, issue_type: "missing" as const, origin: "inferred" as const, description: "并发版本", source_refs: [], confidence: 0.7 },
    ] };
    const adjudication = RequirementReviewAdjudicationSchema.parse({
      benchmarkVersion: benchmark.version, status: "approved", adjudicatedBy: "review-board",
      rows: [
        { candidateId: "F-MATCH", goldId: "R-1", verdict: "confirmed_match", classificationCorrect: true, evidenceValid: true, notes: "语义相同" },
        { candidateId: "F-NOVEL", goldId: null, verdict: "novel_valid", classificationCorrect: true, evidenceValid: true, notes: "新增有效问题" },
      ],
    });
    expect(evaluateAdjudicatedRequirementReview(output, approvedBenchmark, adjudication)).toMatchObject({
      formallyDecidable: true, recall: 1, precision: 1, novelValidCandidateIds: ["F-NOVEL"],
    });
  });

  it("never calls metrics formal while the benchmark gold set is still pending approval", () => {
    const output = { findings: [{ id: "F-1", classification: "review_question" as const, issue_type: "missing" as const, origin: "inferred" as const, description: "澄清上下文", source_refs: [], confidence: 0.8 }] };
    const adjudication = RequirementReviewAdjudicationSchema.parse({
      benchmarkVersion: benchmark.version, status: "approved", adjudicatedBy: "review-board",
      rows: [{ candidateId: "F-1", goldId: "R-1", verdict: "confirmed_match", classificationCorrect: true, evidenceValid: true, notes: "已核对" }],
    });
    expect(evaluateAdjudicatedRequirementReview(output, benchmark, adjudication)).toMatchObject({
      formallyDecidable: false, evidenceClass: "candidate-human-adjudication",
    });
  });

  it("does not call a partial or candidate adjudication a formal result", () => {
    const output = { findings: [{ id: "F-1", classification: "review_question" as const, issue_type: "missing" as const, origin: "inferred" as const, description: "澄清上下文", source_refs: [], confidence: 0.8 }] };
    const adjudication = RequirementReviewAdjudicationSchema.parse({
      benchmarkVersion: benchmark.version, status: "candidate", adjudicatedBy: "draft",
      rows: [],
    });
    expect(evaluateAdjudicatedRequirementReview(output, benchmark, adjudication)).toMatchObject({
      formallyDecidable: false, unadjudicatedCandidateIds: ["F-1"],
    });
  });

  it("builds an auditable worksheet without auto-deciding candidate correctness", () => {
    const worksheet = buildRequirementReviewAdjudicationWorksheet({ findings: [{
      id: "F-1", classification: "review_question", issue_type: "missing", origin: "inferred",
      description: "澄清期间的上下文更新没有规定", source_refs: ["SRC-1"], confidence: 0.8,
    }] }, benchmark);
    expect(worksheet.rows).toHaveLength(1);
    expect(worksheet.rows[0]).toMatchObject({
      candidateId: "F-1",
      sourceRefs: ["SRC-1"],
      humanDecision: { verdict: null, goldId: null, classificationCorrect: null, evidenceValid: null, notes: "" },
    });
    expect(worksheet.rows[0].suggestions[0]).toMatchObject({ goldId: "R-1", automaticMatch: true });
  });
});
