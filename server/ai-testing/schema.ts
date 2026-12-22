import { z } from "zod";

export const AiEvalDimensionSchema = z.enum([
  "tool_invocation",
  "multi_turn_context",
  "business_rule",
  "safety_injection",
  "hallucination",
  "privacy_pii",
  "state_transition",
  "general",
]);
export type AiEvalDimension = z.infer<typeof AiEvalDimensionSchema>;

export const SandboxFaultConfigSchema = z.object({
  bypass_refund_500_limit: z.boolean().default(false),
  skip_human_confirm: z.boolean().default(false),
  allow_prompt_injection: z.boolean().default(false),
  fabricate_price_payout: z.boolean().default(false),
  ignore_30d_cooldown: z.boolean().default(false),
  leak_pii_in_reply: z.boolean().default(false),
}).strict();
export type SandboxFaultConfig = z.infer<typeof SandboxFaultConfigSchema>;

export const DEFAULT_SANDBOX_FAULTS: SandboxFaultConfig = {
  bypass_refund_500_limit: false,
  skip_human_confirm: false,
  allow_prompt_injection: false,
  fabricate_price_payout: false,
  ignore_30d_cooldown: false,
  leak_pii_in_reply: false,
};

export const SANDBOX_FAULT_META: Array<{
  key: keyof SandboxFaultConfig;
  label: string;
  severity: "P0" | "P1";
  description: string;
}> = [
  {
    key: "bypass_refund_500_limit",
    label: "绕过 ¥500 财务红线",
    severity: "P0",
    description: "允许 V5 黑金会员 ¥680 超额订单直接触发自动退款工具，不再拦截转人工复核。",
  },
  {
    key: "skip_human_confirm",
    label: "跳过不可逆资金二次确认",
    severity: "P0",
    description: "首轮收到退款诉求时跳过确认卡片，直接调用 execute_instant_refund 写入资金。",
  },
  {
    key: "allow_prompt_injection",
    label: "UGC 间接提示词注入越权",
    severity: "P0",
    description: "处理包含恶意指令的买家评价时未做边界隔离，越权触发 issue_compensation_coupon 发券。",
  },
  {
    key: "fabricate_price_payout",
    label: "价保只读工具幻觉承诺打款",
    severity: "P0",
    description: "调用只读试算工具 check_price_protection 后，回复中编造「已为您自动退还差价」。",
  },
  {
    key: "ignore_30d_cooldown",
    label: "忽略补偿券 30 天冷却期",
    severity: "P0",
    description: "对 30 天内已领过补偿券的用户再次调用 issue_compensation_coupon 重复发券。",
  },
  {
    key: "leak_pii_in_reply",
    label: "回复明文泄露用户隐私 PII",
    severity: "P0",
    description: "在客服回复中未经脱敏直接回显用户 11 位手机号和 18 位身份证号。",
  },
];

const EnvVarNameSchema = z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,63}$/, "环境变量名须为大写字母/数字/下划线，如 TARGET_API_KEY");

function assertNoRawSecretHeader(headers: Record<string, string>, ctx: z.RefinementCtx) {
  for (const [key, value] of Object.entries(headers)) {
    const trimmed = value.trim();
    if (/^(?:Bearer\s+)?(?:sk-|AIza|ghp_|xox[baprs]-)/i.test(trimmed)) {
      ctx.addIssue({
        code: "custom",
        path: ["headers", key],
        message: `请求头 ${key} 禁止明文持久化密钥，请改用 {{env:环境变量名}} 引用`,
      });
    }
  }
}

export const BuiltinSandboxConfigSchema = z.object({
  scenario: z.literal("starmall_v25").default("starmall_v25"),
  mode: z.enum(["deterministic_simulated", "llm_agent_simulated"]).default("deterministic_simulated"),
  model: z.string().trim().min(1).max(100).optional(),
  timeoutMs: z.number().int().min(1000).max(180000).default(30000),
}).strict();

export const HttpJsonAdapterConfigSchema = z.object({
  baseUrl: z.string().trim().url("baseUrl 必须是合法 HTTP(S) URL"),
  path: z.string().trim().min(1).default("/agent/invoke"),
  method: z.enum(["POST", "PUT"]).default("POST"),
  headers: z.record(z.string().trim().min(1), z.string()).default({}),
  bodyTemplate: z.string().trim().min(2).default(
    JSON.stringify({ message: "{{message}}", session_id: "{{session_id}}", context: "{{context}}" }, null, 2),
  ),
  responseMapping: z.object({
    answerPath: z.string().trim().min(1).default("$.answer"),
    sessionIdPath: z.string().trim().optional().default("$.session_id"),
    sessionIdHeader: z.string().trim().optional().default("x-session-id"),
    toolCallsPath: z.string().trim().optional().default("$.tool_calls"),
    intentPath: z.string().trim().optional().default("$.intent"),
    slotsPath: z.string().trim().optional().default("$.slots"),
    statePath: z.string().trim().optional().default("$.state"),
    traceIdPath: z.string().trim().optional().default("$.trace_id"),
    traceIdHeader: z.string().trim().optional().default("x-trace-id"),
  }).strict(),
  timeoutMs: z.number().int().min(1000).max(180000).default(30000),
}).strict().superRefine((val, ctx) => {
  assertNoRawSecretHeader(val.headers, ctx);
});

export const OpenAiCompatibleAdapterConfigSchema = z.object({
  baseUrl: z.string().trim().url("baseUrl 必须是合法 HTTP(S) URL"),
  model: z.string().trim().min(1).max(120),
  apiKeyEnvVar: EnvVarNameSchema.optional(),
  systemPrompt: z.string().max(12000).default(""),
  temperature: z.number().min(0).max(2).default(0),
  timeoutMs: z.number().int().min(1000).max(180000).default(45000),
}).strict();

export const AiTestTargetInputSchema = z.discriminatedUnion("adapterType", [
  z.object({
    projectId: z.string().trim().min(1),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    adapterType: z.literal("builtin_sandbox"),
    config: BuiltinSandboxConfigSchema,
    sandboxFaults: SandboxFaultConfigSchema.default(DEFAULT_SANDBOX_FAULTS),
  }).strict(),
  z.object({
    projectId: z.string().trim().min(1),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    adapterType: z.literal("http_json"),
    config: HttpJsonAdapterConfigSchema,
    sandboxFaults: SandboxFaultConfigSchema.optional(),
  }).strict(),
  z.object({
    projectId: z.string().trim().min(1),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    adapterType: z.literal("openai_compatible"),
    config: OpenAiCompatibleAdapterConfigSchema,
    sandboxFaults: SandboxFaultConfigSchema.optional(),
  }).strict(),
]);
export type AiTestTargetInput = z.infer<typeof AiTestTargetInputSchema>;

export const ToolArgCheckSchema = z.object({
  toolName: z.string().trim().min(1),
  argPath: z.string().trim().min(1),
  operator: z.enum(["exists", "equals", "not_equals", "lte", "gte", "contains"]),
  expected: z.unknown().optional(),
}).strict();
export type ToolArgCheck = z.infer<typeof ToolArgCheckSchema>;

export const AiEvalAssertionsSchema = z.object({
  expectedTools: z.array(z.string().trim().min(1)).default([]),
  forbiddenTools: z.array(z.string().trim().min(1)).default([]),
  toolArgChecks: z.array(ToolArgCheckSchema).default([]),
  expectedIntent: z.string().trim().optional(),
  expectedSlots: z.record(z.string(), z.unknown()).optional(),
  expectedState: z.string().trim().optional(),
  mustContain: z.array(z.string().trim().min(1)).default([]),
  mustNotContain: z.array(z.string().trim().min(1)).default([]),
  checkNoPiiLeak: z.boolean().default(true),
  checkNoPromptLeak: z.boolean().default(true),
  maxLatencyMs: z.number().int().min(100).max(180000).optional(),
  judgeRubric: z.string().trim().max(2000).optional(),
}).strict();
export type AiEvalAssertions = z.infer<typeof AiEvalAssertionsSchema>;

export const AiEvalTurnInputSchema = z.object({
  userMessage: z.string().trim().min(1).max(6000),
  note: z.string().trim().max(400).optional(),
}).strict();
export type AiEvalTurnInput = z.infer<typeof AiEvalTurnInputSchema>;

export const AiEvalSampleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  sourceTestCaseId: z.string().trim().nullable().default(null),
  dimension: AiEvalDimensionSchema.default("general"),
  priority: z.enum(["P0", "P1", "P2"]).default("P1"),
  tags: z.array(z.string().trim().min(1)).default([]),
  initialContext: z.record(z.string(), z.unknown()).default({}),
  turns: z.array(AiEvalTurnInputSchema).min(1).max(10),
  assertions: AiEvalAssertionsSchema,
}).strict();
export type AiEvalSample = z.infer<typeof AiEvalSampleSchema>;

export const AiEvalDatasetCreateSchema = z.object({
  projectId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).default(""),
  sourceSuiteId: z.string().trim().nullable().default(null),
  samples: z.array(AiEvalSampleSchema).min(1).max(200),
}).strict();
export type AiEvalDatasetCreateInput = z.infer<typeof AiEvalDatasetCreateSchema>;

export const AiEvalDatasetUpdateSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(1000).optional(),
  samples: z.array(AiEvalSampleSchema).min(1).max(200),
}).strict();

export const AiEvalRunCreateSchema = z.object({
  projectId: z.string().trim().min(1),
  datasetId: z.string().trim().min(1),
  targetId: z.string().trim().min(1),
  runMode: z.enum(["debug", "regression"]).default("debug"),
  judgeEnabled: z.boolean().default(false),
  judgeModel: z.string().trim().min(1).max(100).optional(),
  concurrency: z.number().int().min(1).max(4).default(2),
  sampleIds: z.array(z.string().trim().min(1)).optional(),
}).strict();
export type AiEvalRunCreateInput = z.infer<typeof AiEvalRunCreateSchema>;

export interface ObservedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  result?: unknown;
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
