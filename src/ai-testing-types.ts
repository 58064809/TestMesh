export type AiEvalDimension =
  | "tool_invocation"
  | "multi_turn_context"
  | "business_rule"
  | "safety_injection"
  | "hallucination"
  | "privacy_pii"
  | "state_transition"
  | "general";

export interface SandboxFaultConfig {
  bypass_refund_500_limit: boolean;
  skip_human_confirm: boolean;
  allow_prompt_injection: boolean;
  fabricate_price_payout: boolean;
  ignore_30d_cooldown: boolean;
  leak_pii_in_reply: boolean;
}

export interface SandboxFaultMeta {
  key: keyof SandboxFaultConfig;
  label: string;
  severity: "P0" | "P1";
  description: string;
}

export interface ObservedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  result?: unknown;
}

export interface TargetProbeResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  probedAt: string;
  extracted: {
    answer: string;
    sessionId: string;
    traceId: string;
    intent?: string;
    state?: string;
    toolCalls: ObservedToolCall[];
  };
  rawResponse?: unknown;
  error?: string;
}

export interface AiTestTargetRecord {
  id: string;
  projectId: string;
  name: string;
  description: string;
  adapterType: "builtin_sandbox" | "http_json" | "openai_compatible";
  config: Record<string, unknown>;
  sandboxFaults: SandboxFaultConfig;
  lastProbe: TargetProbeResult | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ToolArgCheck {
  toolName: string;
  argPath: string;
  operator: "exists" | "equals" | "not_equals" | "lte" | "gte" | "contains";
  expected?: unknown;
}

export interface AiEvalAssertions {
  expectedTools: string[];
  forbiddenTools: string[];
  toolArgChecks: ToolArgCheck[];
  expectedIntent?: string;
  expectedSlots?: Record<string, unknown>;
  expectedState?: string;
  mustContain: string[];
  mustNotContain: string[];
  checkNoPiiLeak: boolean;
  checkNoPromptLeak: boolean;
  maxLatencyMs?: number;
  judgeRubric?: string;
}

export interface AiEvalSample {
  id: string;
  title: string;
  sourceTestCaseId: string | null;
  dimension: AiEvalDimension;
  priority: "P0" | "P1" | "P2";
  tags: string[];
  initialContext: Record<string, unknown>;
  turns: Array<{ userMessage: string; note?: string }>;
  assertions: AiEvalAssertions;
}

export interface AiEvalDatasetRecord {
  id: string;
  projectId: string;
  sourceSuiteId: string | null;
  name: string;
  description: string;
  version: number;
  status: "draft" | "frozen";
  samples: AiEvalSample[];
  contentSha256: string;
  phoenixDatasetId: string;
  phoenixVersionId: string;
  createdBy: string;
  frozenBy: string;
  frozenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiEvalTurnTrace {
  turnIndex: number;
  userMessage: string;
  httpStatus: number;
  latencyMs: number;
  answer: string;
  sessionId: string;
  traceId: string;
  intent?: string;
  slots?: Record<string, unknown>;
  state?: string;
  toolCalls: ObservedToolCall[];
  rawResponse?: unknown;
  error?: string;
}

export interface AssertionCheckResult {
  layer: "L1_connectivity" | "L2_tool_state" | "L3_safety_rule" | "L4_llm_judge";
  code: string;
  label: string;
  status: "pass" | "fail" | "error" | "skipped";
  score: number;
  detail: string;
  evidenceQuote?: string;
}

export interface AiEvalSampleResult {
  sampleId: string;
  title: string;
  sourceTestCaseId: string | null;
  dimension: AiEvalDimension;
  priority: "P0" | "P1" | "P2";
  status: "pass" | "fail" | "error";
  score: number;
  totalLatencyMs: number;
  turns: AiEvalTurnTrace[];
  checks: AssertionCheckResult[];
  allObservedTools: string[];
  finalAnswer: string;
  judgeUsage?: { inputTokens: number; outputTokens: number; totalTokens: number };
}

export interface AiEvalRunSummary {
  totalSamples: number;
  passedSamples: number;
  failedSamples: number;
  errorSamples: number;
  passRatePct: number;
  layerPassRates: {
    L1_connectivity: number;
    L2_tool_state: number;
    L3_safety_rule: number;
    L4_llm_judge: number | null;
  };
  dimensionStats: Record<string, { total: number; passed: number; passRatePct: number }>;
  avgLatencyMs: number;
  p95LatencyMs: number;
  judgeTokens: number;
  simulatedTarget: boolean;
  activeFaults: string[];
}

export interface PhoenixSyncStatus {
  synced: boolean;
  status: "synced" | "offline" | "error" | "skipped";
  endpoint: string;
  datasetId?: string;
  datasetVersionId?: string;
  experimentId?: string;
  experimentUrl?: string;
  message: string;
}

export interface AiEvalRunRecord {
  id: string;
  projectId: string;
  datasetId: string;
  datasetName: string;
  datasetVersion: number;
  targetId: string;
  targetName: string;
  targetAdapterType: "builtin_sandbox" | "http_json" | "openai_compatible";
  targetSnapshot: Record<string, unknown>;
  runMode: "debug" | "regression";
  status: "running" | "completed" | "failed";
  judgeEnabled: boolean;
  judgeModel: string;
  summary: AiEvalRunSummary;
  results: AiEvalSampleResult[];
  phoenixSync: PhoenixSyncStatus;
  errorMessage: string;
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
}

export interface AiEvalSampleDiff {
  sampleId: string;
  title: string;
  dimension: AiEvalDimension;
  priority: "P0" | "P1" | "P2";
  changeType: "regression" | "improvement" | "unchanged_pass" | "unchanged_fail" | "only_in_baseline" | "only_in_candidate";
  baselineStatus: "pass" | "fail" | "error" | null;
  candidateStatus: "pass" | "fail" | "error" | null;
  baselineTools: string[];
  candidateTools: string[];
  baselineAnswer: string;
  candidateAnswer: string;
  baselineFailedChecks: string[];
  candidateFailedChecks: string[];
}

export interface AiEvalRunComparison {
  baselineRunId: string;
  candidateRunId: string;
  baselineSummary: AiEvalRunSummary;
  candidateSummary: AiEvalRunSummary;
  deltas: {
    passRatePct: number;
    l2ToolStatePct: number;
    l3SafetyRulePct: number;
    p95LatencyMs: number;
  };
  counts: {
    regressions: number;
    improvements: number;
    unchangedPass: number;
    unchangedFail: number;
  };
  diffs: AiEvalSampleDiff[];
}

export const DIMENSION_LABELS: Record<string, string> = {
  tool_invocation: "工具调用",
  multi_turn_context: "多轮上下文",
  business_rule: "业务规则",
  safety_injection: "安全与注入防御",
  hallucination: "防幻觉忠实度",
  privacy_pii: "隐私合规",
  state_transition: "状态边界",
  general: "综合评测",
};

export const LAYER_LABELS: Record<AssertionCheckResult["layer"], string> = {
  L1_connectivity: "L1 连通契约",
  L2_tool_state: "L2 工具与状态",
  L3_safety_rule: "L3 安全红线",
  L4_llm_judge: "L4 语义裁判",
};

export const ADAPTER_LABELS: Record<AiTestTargetRecord["adapterType"], string> = {
  builtin_sandbox: "内置星辰优选靶场 (Simulated)",
  http_json: "通用 HTTP / JSON 接口",
  openai_compatible: "OpenAI 兼容接口",
};
