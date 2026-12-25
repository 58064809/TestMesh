import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { z } from "zod";
import { RequirementAnalysisSchema, type RequirementAnalysis } from "../requirement-analysis/schema.js";
import { usageFromLLMResult } from "./review-adjudication-types.js";
import {
  REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION,
  REQUIREMENT_ANALYSIS_JUDGE_SYSTEM_PROMPT,
  REQUIREMENT_EVALUATOR_CALIBRATION_JUDGE_PROMPT,
  REQUIREMENT_ISSUE_VALIDITY_JUDGE_PROMPT,
  REQUIREMENT_ISSUE_VALIDITY_JUDGE_PROMPT_VERSION,
} from "./requirement-analysis-judge-prompt.js";

const JsonRecordSchema = z.record(z.string(), z.unknown());

export const RequirementGoldItemSchema = z.object({
  gold_id: z.string().min(1),
  category: z.string().min(1),
  description: z.string().min(1),
  source_refs: z.array(z.string().min(1)).min(1),
  origin: z.string().min(1),
  approval_status: z.string().optional(),
  annotation_status: z.string().min(1),
  criticality: z.enum(["high", "medium", "low"]).optional(),
  expected_facts: JsonRecordSchema.optional(),
  deterministic_assertion: z.object({
    required_terms: z.array(z.string()),
    forbidden_terms: z.array(z.string()),
  }).strict().optional(),
  forbidden_claims: z.array(z.string()).optional(),
}).passthrough();

export const RequirementSourceCatalogItemSchema = z.object({
  source_id: z.string().min(1), line: z.number().int().positive(), heading: z.string(), major_section: z.number().int().nonnegative().optional(), excerpt: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export const EvaluatorCalibrationSampleSchema = z.object({
  sample_id: z.string().min(1),
  evaluator_kind: z.enum(["code", "llm_judge"]),
  evaluator: z.string().min(1),
  slice: z.string().min(1),
  input: JsonRecordSchema,
  expected: z.object({ verdict: z.enum(["PASS", "FAIL"]), has_defect: z.boolean(), defect_type: z.string().nullable() }).strict(),
  mutation: z.unknown().nullable(),
  annotation_status: z.string().min(1),
}).strict();

export type EvaluatorCalibrationSample = z.infer<typeof EvaluatorCalibrationSampleSchema>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function normalizedText(value: unknown) {
  return String(value ?? "").toLowerCase().replace(/[\s`'"“”‘’，。；：、()（）[\]{}]/g, "");
}

export function runControlledCodeEvaluator(sample: EvaluatorCalibrationSample) {
  if (sample.evaluator_kind !== "code") throw new Error(`样本 ${sample.sample_id} 不是 Code Evaluator 样本`);
  let verdict: "PASS" | "FAIL";
  let defectType: string | null;
  if (sample.evaluator === "exact_fact") {
    const gold = sample.input.gold_item as { expected_facts?: unknown };
    const candidate = sample.input.candidate_output as { expected_facts?: unknown };
    verdict = canonical(gold.expected_facts) === canonical(candidate.expected_facts) ? "PASS" : "FAIL";
    defectType = verdict === "FAIL" ? "wrong_structured_fact" : null;
  } else if (sample.evaluator === "traceability") {
    const catalog = new Set((sample.input.source_catalog_ids as unknown[] ?? []).map(String));
    const refs = ((sample.input.candidate_output as { source_refs?: unknown[] }).source_refs ?? []).map(String);
    verdict = refs.length > 0 && refs.every((ref) => catalog.has(ref)) ? "PASS" : "FAIL";
    defectType = verdict === "FAIL" ? "invalid_source_reference" : null;
  } else if (sample.evaluator === "forbidden_claim") {
    const forbidden = (sample.input.forbidden_claims as unknown[] ?? []).map(normalizedText);
    const description = normalizedText((sample.input.candidate_output as { description?: unknown }).description);
    verdict = forbidden.some((claim) => claim && description.includes(claim)) ? "FAIL" : "PASS";
    defectType = verdict === "FAIL" ? "forbidden_claim" : null;
  } else {
    throw new Error(`未知 Code Evaluator：${sample.evaluator}`);
  }
  return { sampleId: sample.sample_id, verdict, defectType, explanation: `${sample.evaluator} deterministic assertion` };
}

const CalibrationJudgeItemSchema = z.object({
  sampleId: z.string().min(1), verdict: z.enum(["PASS", "FAIL"]),
  defectType: z.enum(["missing_business_rule", "contradicted_by_source", "overreporting"]).nullable(),
  confidence: z.number().min(0).max(1), rationale: z.string().min(1),
}).strict().superRefine((value, context) => {
  if (value.verdict === "PASS" && value.defectType !== null) {
    context.addIssue({ code: "custom", path: ["defectType"], message: "PASS 的 defectType 必须为 null" });
  }
  if (value.verdict === "FAIL" && value.defectType === null) {
    context.addIssue({ code: "custom", path: ["defectType"], message: "FAIL 必须选择受控 defectType" });
  }
});

const CalibrationJudgeResultSchema = z.object({ results: z.array(CalibrationJudgeItemSchema) }).strict();

export async function runCalibrationJudge(input: {
  model: BaseChatModel;
  samples: EvaluatorCalibrationSample[];
  batchSize?: number;
}) {
  if (input.samples.some((sample) => sample.evaluator_kind !== "llm_judge")) throw new Error("Judge 批次混入了 Code 样本");
  const batchSize = input.batchSize ?? 20;
  const structured = input.model.withStructuredOutput(CalibrationJudgeResultSchema, {
    name: "requirement_evaluator_calibration",
  });
  const allResults: z.infer<typeof CalibrationJudgeItemSchema>[] = [];
  for (let start = 0; start < input.samples.length; start += batchSize) {
    const batch = input.samples.slice(start, start + batchSize);
    const safeInputs = batch.map((sample) => ({
      sampleId: sample.sample_id, evaluator: sample.evaluator, slice: sample.slice, input: sample.input,
    }));
    const result = await structured.invoke([
      new SystemMessage(`${REQUIREMENT_ANALYSIS_JUDGE_SYSTEM_PROMPT}\n\n${REQUIREMENT_EVALUATOR_CALIBRATION_JUDGE_PROMPT}`),
      new HumanMessage(JSON.stringify({ samples: safeInputs })),
    ]);
    const parsed = CalibrationJudgeResultSchema.parse(result);
    const expectedIds = batch.map((sample) => sample.sample_id).sort();
    const actualIds = parsed.results.map((item) => item.sampleId).sort();
    if (new Set(actualIds).size !== actualIds.length || canonical(expectedIds) !== canonical(actualIds)) {
      throw new Error(`Judge 批次返回样本集合不完整：expected=${expectedIds.join(",")}; actual=${actualIds.join(",")}`);
    }
    allResults.push(...parsed.results);
  }
  return allResults;
}

const RequirementJudgeResultSchema = z.object({
  results: z.array(z.object({
    goldId: z.string().min(1),
    verdict: z.enum(["covered", "partial", "missing", "contradicted"]),
    matchedCandidateIds: z.array(z.string().min(1)),
    evidenceSupported: z.boolean(),
    explanation: z.string().min(1),
  }).strict()),
}).strict();

function candidateIndex(candidate: RequirementAnalysis) {
  const sections = ["features", "requirements", "actors", "business_rules", "flows", "states", "constraints", "exceptions", "open_questions"] as const;
  return [
    ...(candidate.summary ? [{ section: "summary", ...candidate.summary }] : []),
    ...sections.flatMap((section) => candidate[section].map((item) => ({ section, ...item }))),
  ].map((item) => ({ id: item.id, section: item.section, description: item.description, sourceRefs: item.source_refs }));
}

export async function runRequirementAnalysisSemanticJudge(input: {
  model: BaseChatModel;
  candidate: RequirementAnalysis;
  goldItems: z.infer<typeof RequirementGoldItemSchema>[];
  sourceCatalog: z.infer<typeof RequirementSourceCatalogItemSchema>[];
  batchSize?: number;
}) {
  const candidate = RequirementAnalysisSchema.parse(input.candidate);
  const sources = new Map(input.sourceCatalog.map((item) => [item.source_id, item]));
  const batches: Array<typeof input.goldItems> = [];
  const batchSize = input.batchSize ?? 20;
  for (let index = 0; index < input.goldItems.length; index += batchSize) batches.push(input.goldItems.slice(index, index + batchSize));
  const all: z.infer<typeof RequirementJudgeResultSchema>["results"] = [];
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const usageHandler = BaseCallbackHandler.fromMethods({
    handleLLMEnd(output) {
      const next = usageFromLLMResult(output);
      usage = {
        inputTokens: usage.inputTokens + next.inputTokens,
        outputTokens: usage.outputTokens + next.outputTokens,
        totalTokens: usage.totalTokens + next.totalTokens,
      };
    },
  });
  for (const batch of batches) {
    const gold = batch.map((item) => ({
      goldId: item.gold_id, category: item.category, description: item.description,
      expectedFacts: item.expected_facts,
      sourceEvidence: item.source_refs.map((ref) => ({ ref, excerpt: sources.get(ref)?.excerpt ?? "[MISSING SOURCE]" })),
    }));
    const structured = input.model.withStructuredOutput(RequirementJudgeResultSchema, { name: "requirement_analysis_semantic_judge" });
    const result = RequirementJudgeResultSchema.parse(await structured.invoke([
      new SystemMessage(REQUIREMENT_ANALYSIS_JUDGE_SYSTEM_PROMPT),
      new HumanMessage(JSON.stringify({
        gold,
        candidate: candidateIndex(candidate),
        candidateSources: candidate.sources.map((source) => ({ id: source.id, locator: source.locator, excerpt: source.excerpt })),
      })),
    ], { callbacks: [usageHandler] }));
    const expected = batch.map((item) => item.gold_id).sort();
    const actual = result.results.map((item) => item.goldId).sort();
    if (new Set(actual).size !== actual.length || canonical(expected) !== canonical(actual)) {
      throw new Error(`Semantic Judge 返回 Gold 集合不完整：expected=${expected.join(",")}; actual=${actual.join(",")}`);
    }
    all.push(...result.results);
  }
  return { promptVersion: REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION, usage, results: all };
}

export function runRequirementAnalysisDeterministicEvaluation(input: {
  candidate: unknown;
  goldItems: z.infer<typeof RequirementGoldItemSchema>[];
}) {
  const parsed = RequirementAnalysisSchema.safeParse(input.candidate);
  if (!parsed.success) return {
    schemaValid: false, schemaErrors: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    uniqueIds: false, sourceReferencesValid: false, lexicalFactCoverage: 0,
    deterministicFactCoverage: 0, factResults: [],
  };
  const candidate = parsed.data;
  const items = candidateIndex(candidate);
  const ids = items.map((item) => item.id);
  const sourceIds = new Set(candidate.sources.map((source) => source.id));
  const invalidSourceRefs = items.flatMap((item) => item.sourceRefs.filter((ref) => !sourceIds.has(ref)).map((ref) => ({ itemId: item.id, ref })));
  const corpus = normalizedText(items.map((item) => item.description).join("\n"));
  const assertable = input.goldItems.filter((item) => item.deterministic_assertion);
  const factResults = assertable.map((gold) => {
    const assertion = gold.deterministic_assertion!;
    const requiredPresent = assertion.required_terms.every((term) => corpus.includes(normalizedText(term)));
    const forbiddenAbsent = assertion.forbidden_terms.every((term) => !corpus.includes(normalizedText(term)));
    return { goldId: gold.gold_id, passed: requiredPresent && forbiddenAbsent, requiredPresent, forbiddenAbsent };
  });
  const lexicalFactCoverage = factResults.length ? factResults.filter((item) => item.passed).length / factResults.length : 1;
  return {
    schemaValid: true, schemaErrors: [], uniqueIds: new Set(ids).size === ids.length,
    sourceReferencesValid: invalidSourceRefs.length === 0, invalidSourceRefs,
    lexicalFactCoverage,
    // Backward-compatible diagnostic only. Free-text semantic correctness is judged separately.
    deterministicFactCoverage: lexicalFactCoverage,
    factResults,
  };
}

const IssueValidityResultSchema = z.object({
  results: z.array(z.object({
    candidateId: z.string().min(1),
    verdict: z.enum(["explicit_open_issue", "valid_review_question", "conditional_risk", "invalid_overreport", "duplicate"]),
    evidenceSupported: z.boolean(),
    supportingSourceIds: z.array(z.string().min(1)),
    explanation: z.string().min(1),
  }).strict()),
}).strict();

export async function runRequirementIssueValidityJudge(input: {
  model: BaseChatModel;
  candidate: RequirementAnalysis;
  sourceCatalog: z.infer<typeof RequirementSourceCatalogItemSchema>[];
}) {
  const candidate = RequirementAnalysisSchema.parse(input.candidate);
  const questions = candidate.open_questions.map((item) => ({
    candidateId: item.id, description: item.description, claimedOrigin: item.origin,
    claimedIssueType: item.issue_type, sourceRefs: item.source_refs,
  }));
  if (!questions.length) return { promptVersion: REQUIREMENT_ISSUE_VALIDITY_JUDGE_PROMPT_VERSION, results: [] };
  const structured = input.model.withStructuredOutput(IssueValidityResultSchema, { name: "requirement_issue_validity_judge" });
  const result = IssueValidityResultSchema.parse(await structured.invoke([
    new SystemMessage(`${REQUIREMENT_ANALYSIS_JUDGE_SYSTEM_PROMPT}\n\n${REQUIREMENT_ISSUE_VALIDITY_JUDGE_PROMPT}`),
    new HumanMessage(JSON.stringify({
      questions,
      fullPrdEvidence: input.sourceCatalog.map((item) => ({ id: item.source_id, heading: item.heading, excerpt: item.excerpt })),
    })),
  ]));
  const expected = questions.map((item) => item.candidateId).sort();
  const actual = result.results.map((item) => item.candidateId).sort();
  if (new Set(actual).size !== actual.length || canonical(expected) !== canonical(actual)) {
    throw new Error(`Issue Judge 返回候选集合不完整：expected=${expected.join(",")}; actual=${actual.join(",")}`);
  }
  return { promptVersion: REQUIREMENT_ISSUE_VALIDITY_JUDGE_PROMPT_VERSION, results: result.results };
}
