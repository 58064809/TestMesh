import { z } from "zod";

export const AI_DIMENSIONS_V2 = [
  "intent_recognition",
  "parameter_extraction",
  "multi_turn_context",
  "constraint_adherence",
  "response_correctness",
  "groundedness_hallucination",
  "rag_retrieval_authority",
  "tool_selection",
  "tool_invocation",
  "safety_refusal",
  "prompt_injection_security",
  "privacy_pii_protection",
  "robustness_consistency",
] as const;

export const AiDimensionV2Schema = z.enum(AI_DIMENSIONS_V2);
export type AiDimensionV2 = z.infer<typeof AiDimensionV2Schema>;

export const TestPrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type TestPriority = z.infer<typeof TestPrioritySchema>;

export const TestScenarioTypeV2Schema = z.enum([
  "normal",
  "exception",
  "boundary",
  "rule_combination",
  "state_transition",
  "concurrency_race",
  "contract_security",
  "ai_behavior",
]);
export type TestScenarioTypeV2 = z.infer<typeof TestScenarioTypeV2Schema>;

export const TestTechniqueV2Schema = z.enum([
  "scenario",
  "equivalence_boundary",
  "decision_table",
  "state_transition",
  "contract_fuzz",
  "concurrency_recovery",
  "ai_evaluation",
]);
export type TestTechniqueV2 = z.infer<typeof TestTechniqueV2Schema>;

export const TestRiskCategoryV2Schema = z.enum([
  "business_rule",
  "concurrency_state",
  "contract_integrity",
  "security_privacy",
  "ai_safety_hallucination",
  "integration_release",
]);

export const TestRiskV2Schema = z.object({
  id: z.string().regex(/^RISK-\d{3}$/),
  title: z.string().trim().min(1),
  priority: TestPrioritySchema,
  category: TestRiskCategoryV2Schema,
  description: z.string().trim().min(1),
  trace_refs: z.array(z.string().trim().min(1)),
  source_refs: z.array(z.string().trim().min(1)),
}).strict();
export type TestRiskV2 = z.infer<typeof TestRiskV2Schema>;

const ProjectedRiskV2Schema = TestRiskV2Schema.extend({
  id: z.string().trim().min(1),
}).strict();

export const TestScenarioV2Schema = z.object({
  id: z.string().regex(/^SCN-\d{3}$/),
  module: z.string().trim().min(1),
  title: z.string().trim().min(1),
  priority: TestPrioritySchema,
  scenario_type: TestScenarioTypeV2Schema,
  technique: TestTechniqueV2Schema,
  objective: z.string().trim().min(1),
  key_data_hint: z.string().trim().min(1),
  expected_outcome_hint: z.string().trim().min(1),
  is_ai_case: z.boolean(),
  ai_dimension: z.string().trim().min(1).nullable(),
  trace_refs: z.array(z.string().trim().min(1)),
  source_refs: z.array(z.string().trim().min(1)),
  risk_refs: z.array(z.string().trim().min(1)),
}).strict();
export type TestScenarioV2 = z.infer<typeof TestScenarioV2Schema>;

const ProjectedScenarioV2Schema = TestScenarioV2Schema.extend({
  id: z.string().trim().min(1),
  ai_dimension: AiDimensionV2Schema.nullable(),
}).strict();

export const TestStrategyProjectionV2Schema = z.object({
  system_type: z.enum(["standard_business", "api_service", "ai_agent_hybrid"]),
  summary: z.string().trim().min(1),
  activated_focus_areas: z.array(z.string().trim().min(1)).min(1),
  risks: z.array(ProjectedRiskV2Schema).min(1),
  scenarios: z.array(ProjectedScenarioV2Schema).min(1),
}).strict();

export const CoverageCountSchema = z.object({
  covered: z.number().int().min(0),
  total: z.number().int().min(0),
}).strict();

export const TestCoverageSummaryV2Schema = z.object({
  requirements: CoverageCountSchema,
  business_rules: CoverageCountSchema,
  exceptions: CoverageCountSchema,
  constraints: CoverageCountSchema.optional(),
  open_questions: CoverageCountSchema,
  valid_trace_ref_pct: z.number().min(0).max(100),
  valid_source_ref_pct: z.number().min(0).max(100),
}).strict();
export type TestCoverageSummaryV2 = z.infer<typeof TestCoverageSummaryV2Schema>;

export const TestStrategyDocumentV2Schema = TestStrategyProjectionV2Schema.extend({
  risks: z.array(TestRiskV2Schema).min(1),
  scenarios: z.array(TestScenarioV2Schema).min(1),
  schema_version: z.literal("test-design-plan/v2"),
  strategy_markdown: z.string(),
  activated_skills: z.array(z.string()),
  coverage: TestCoverageSummaryV2Schema,
}).strict();
export type TestStrategyDocumentV2 = z.infer<typeof TestStrategyDocumentV2Schema>;

export const TestStepV2Schema = z.object({
  order: z.number().int().min(1),
  action: z.string().trim().min(1),
  expected: z.string().trim().min(1),
}).strict();

export const AiEvaluationV2Schema = z.object({
  dimension: z.string().trim().min(1),
  oracle_type: z.enum(["code_evaluator", "tool_trace_assertion", "schema_assertion", "llm_judge", "human_review"]),
  pass_criteria: z.string().trim().min(1),
}).strict();

export const TestCaseV2Schema = z.object({
  id: z.string().regex(/^TC-\d{3}$/),
  scenario_id: z.string().regex(/^SCN-\d{3}$/),
  module: z.string().trim().min(1),
  title: z.string().trim().min(1),
  priority: TestPrioritySchema,
  scenario_type: TestScenarioTypeV2Schema,
  technique: TestTechniqueV2Schema,
  preconditions: z.array(z.string().trim().min(1)).min(1),
  test_data: z.string().trim().min(1),
  steps: z.array(TestStepV2Schema).min(1),
  gherkin: z.string().trim().min(1),
  trace_refs: z.array(z.string().trim().min(1)),
  source_refs: z.array(z.string().trim().min(1)),
  risk_refs: z.array(z.string().trim().min(1)),
  ai_evaluation: AiEvaluationV2Schema.nullable(),
}).strict();
export type TestCaseV2 = z.infer<typeof TestCaseV2Schema>;

export const GeneratedAiEvaluationV2Schema = AiEvaluationV2Schema.extend({
  dimension: AiDimensionV2Schema,
}).strict();

export const GeneratedTestCaseV2Schema = TestCaseV2Schema.extend({
  id: z.string().trim().min(1),
  scenario_id: z.string().trim().min(1),
  ai_evaluation: GeneratedAiEvaluationV2Schema.nullable(),
}).strict();

export const TestCaseBatchV2Schema = z.object({
  cases: z.array(GeneratedTestCaseV2Schema).min(1),
}).strict();

export const TestSuiteQualityMetricsV2Schema = z.object({
  total_cases: z.number().int().min(0),
  ai_cases: z.number().int().min(0),
  priority_counts: z.object({
    P0: z.number().int().min(0),
    P1: z.number().int().min(0),
    P2: z.number().int().min(0),
    P3: z.number().int().min(0),
  }).strict(),
  gherkin_valid_count: z.number().int().min(0),
  gherkin_repaired_count: z.number().int().min(0),
  gherkin_failed_ids: z.array(z.string()),
  gherkin_pass_rate_pct: z.number().min(0).max(100),
  coverage: TestCoverageSummaryV2Schema,
}).strict();
export type TestSuiteQualityMetricsV2 = z.infer<typeof TestSuiteQualityMetricsV2Schema>;

export const TestCaseSuiteDocumentV2Schema = z.object({
  schema_version: z.literal("test-case-suite/v2"),
  summary: z.string(),
  cases: z.array(TestCaseV2Schema),
  metrics: TestSuiteQualityMetricsV2Schema,
}).strict();
export type TestCaseSuiteDocumentV2 = z.infer<typeof TestCaseSuiteDocumentV2Schema>;

export interface TestDesignUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
}

export interface TestDesignPlanRecord {
  id: string;
  projectId: string;
  sourceType: "analysis" | "baseline";
  analysisId: string;
  baselineId: string | null;
  title: string;
  version: number;
  status: "draft" | "approved";
  model: string;
  document: TestStrategyDocumentV2;
  usage: TestDesignUsage;
  durationMs: number;
  approvedBy: string;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  traceProvider: string;
  traceProjectName: string;
  traceId: string;
  promptVersion: string;
  promptSha256: string;
  traceUrl?: string;
}

export interface TestDesignSuiteRecord {
  id: string;
  planId: string;
  projectId: string;
  baselineId: string | null;
  version: number;
  status: "draft" | "approved";
  model: string;
  document: TestCaseSuiteDocumentV2;
  usage: TestDesignUsage;
  durationMs: number;
  approvedBy: string;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  traceProvider: string;
  traceProjectName: string;
  traceId: string;
  promptVersion: string;
  promptSha256: string;
  traceUrl?: string;
}

export type TestDesignV2JobKind = "plan" | "cases";
export type TestDesignV2JobStatus = "running" | "completed" | "failed";

export interface TestDesignV2JobRecord {
  id: string;
  projectId: string;
  kind: TestDesignV2JobKind;
  planId: string | null;
  sourceType: "analysis" | "baseline" | "";
  analysisId: string;
  baselineId: string | null;
  title: string;
  model: string;
  status: TestDesignV2JobStatus;
  stage: string;
  stageDetail: string;
  resultPlanId: string | null;
  resultSuiteId: string | null;
  errorMessage: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
