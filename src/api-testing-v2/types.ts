import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export type ApiHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
export type ApiAssetKind = "testcase" | "component";
export type ApiRunMode = "debug" | "regression";
export type ApiScenarioStatus = "draft" | "approved" | "superseded";
export type ApiEndpointSourceKind = "openapi" | "ai_discovered" | "manual";
export type ApiV2JobStatus = "pending" | "running" | "completed" | "failed";
export type ApiV2JobKind =
  | "discover_endpoints"
  | "generate_scenarios"
  | "generate_datasets"
  | "suite_run"
  | "schemathesis";

export type SchemaDataGenerationMode =
  | "normal"
  | "boundary"
  | "enum_sweep"
  | "missing_required"
  | "invalid_type";

export type DataFactoryFieldRuleKind =
  | "fixed"
  | "uuid"
  | "int_range"
  | "float_range"
  | "enum"
  | "order_id"
  | "timestamp"
  | "now_iso"
  | "sequence"
  | "string_length";

export interface DataFactoryFieldRule {
  name: string;
  description?: string;
  kind: DataFactoryFieldRuleKind;
  fixedValue?: unknown;
  min?: number;
  max?: number;
  decimals?: number;
  values?: unknown[];
  prefix?: string;
  length?: number;
}

export interface GeneratedDatasetDraft {
  name: string;
  module: string;
  description: string;
  columns: ApiV2DatasetColumn[];
  rows: ApiDatasetRowV2[];
}

export interface ApiEndpointParameterV2 {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required: boolean;
  description?: string;
  schema?: Record<string, unknown>;
  example?: unknown;
}

export interface ApiV2SpecRecord {
  id: string;
  projectId: string;
  name: string;
  version: string;
  openapiVersion: string;
  revision: number;
  sourceKind: "knowledge_binding" | "upload" | "url";
  knowledgeDocumentId: string | null;
  sourceUrl: string | null;
  filename: string;
  content: string;
  contentSha256: string;
  operationCount: number;
  createdBy: string;
  createdAt: string;
}

export interface ApiV2EndpointRecord {
  id: string;
  projectId: string;
  specId: string | null;
  sourceKind: ApiEndpointSourceKind;
  anchored: boolean;
  module: string;
  name: string;
  operationId: string | null;
  method: ApiHttpMethod;
  path: string;
  summary: string;
  parameters: ApiEndpointParameterV2[];
  requestSchema: Record<string, unknown> | null;
  responseSchemas: Record<string, Record<string, unknown>>;
  defaultHeaders: Record<string, string>;
  defaultQuery: Record<string, string>;
  defaultBody: unknown;
  deprecated: boolean;
  contentSha256: string;
  referencingScenarioCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiV2DatasetColumn {
  name: string;
  description?: string;
}

export interface ApiDatasetRowV2 {
  id: string;
  name: string;
  enabled: boolean;
  tags: string[];
  variables: Record<string, unknown>;
}

export interface ApiV2DatasetRecord {
  id: string;
  projectId: string;
  name: string;
  module: string;
  description: string;
  columns: ApiV2DatasetColumn[];
  rows: ApiDatasetRowV2[];
  contentSha256: string;
  referencingScenarioCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiV2ChangedRef {
  kind: "endpoint" | "dataset" | "component";
  id: string;
  name: string;
  reason: "modified" | "deleted" | "superseded";
}

export interface ApiV2ReferencingScenarioSummary {
  id: string;
  lineageId: string;
  version: number;
  name: string;
  status: ApiScenarioStatus;
  assetKind: ApiAssetKind;
}

export interface ApiCaptureV2 {
  name: string;
  type: "jsonpath" | "regex" | "header" | "body" | "status";
  expression?: string;
  default_value?: unknown;
}

export type ApiAssertionType =
  | "status"
  | "jsonpath"
  | "regex"
  | "header"
  | "body"
  | "duration"
  | "json_schema";

export type ApiAssertionOperator =
  | "=="
  | "!="
  | ">"
  | ">="
  | "<"
  | "<="
  | "contains"
  | "not_contains"
  | "matches"
  | "exists"
  | "not_exists"
  | "in"
  | "not_in";

export interface ApiAssertionV2 {
  type: ApiAssertionType;
  expression?: string;
  operator?: ApiAssertionOperator;
  expected?: unknown;
  schema?: Record<string, unknown>;
  message?: string;
}

export interface ApiRequestConfigV2 {
  method?: ApiHttpMethod;
  path?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  json?: unknown;
  body?: string;
  timeout_ms?: number;
  follow_redirects?: boolean;
}

export interface ApiRequestStepV2 {
  kind: "request";
  id?: string;
  name: string;
  endpoint_ref?: string;
  endpoint_id?: string;
  request?: ApiRequestConfigV2;
  expected_status?: number | number[];
  captures?: ApiCaptureV2[];
  assertions?: ApiAssertionV2[];
  retries?: number;
  retry_delay_ms?: number;
  delay_ms?: number;
  continue_on_failure?: boolean;
}

export interface ApiIncludeStepV2 {
  kind: "include";
  id?: string;
  name: string;
  component_ref: string;
  component_lineage_id?: string;
  inputs?: Record<string, unknown>;
  continue_on_failure?: boolean;
}

export interface ApiIfStepV2 {
  kind: "if";
  id?: string;
  name: string;
  condition: string;
  then: ApiStepV2[];
  else?: ApiStepV2[];
}

export interface ApiForeachStepV2 {
  kind: "foreach";
  id?: string;
  name: string;
  items: string | unknown[];
  item_var: string;
  index_var?: string;
  steps: ApiStepV2[];
}

export type ApiStepV2 =
  | ApiRequestStepV2
  | ApiIncludeStepV2
  | ApiIfStepV2
  | ApiForeachStepV2;

export interface ApiDataCaseInline {
  id?: string;
  name: string;
  enabled?: boolean;
  tags?: string[];
  variables: Record<string, unknown>;
}

export interface ApiScenarioDocumentV2 {
  format: "testmesh-api/v2";
  name: string;
  description?: string;
  asset_kind?: ApiAssetKind;
  dataset_ref?: string;
  dataset_id?: string;
  dataset_row_tags?: string[];
  dataset_row_names?: string[];
  setup_refs?: string[];
  teardown_refs?: string[];
  variables?: Record<string, unknown>;
  data_driven?: {
    cases: ApiDataCaseInline[];
    continue_on_failure?: boolean;
  };
  steps: ApiStepV2[];
}

export interface ApiV2ScenarioRecord {
  id: string;
  projectId: string;
  lineageId: string;
  version: number;
  assetKind: ApiAssetKind;
  status: ApiScenarioStatus;
  approvedSuiteId: string | null;
  approvedTestCaseIds: string[];
  primaryTestCaseId: string | null;
  module: string;
  name: string;
  description: string;
  origin: "ai_generated" | "manual";
  document: ApiScenarioDocumentV2;
  yamlContent: string;
  contentSha256: string;
  referencedEndpointIds: string[];
  referencedDatasetIds: string[];
  referencedComponentLineageIds: string[];
  unanchoredPaths: string[];
  boundRefsSha: Record<string, string>;
  upstreamChanged: boolean;
  changedRefs: ApiV2ChangedRef[];
  traceProvider: string;
  traceProjectName: string;
  traceId: string;
  promptVersion: string;
  promptSha256: string;
  approvedBy: string;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiAssertionResultV2 {
  type: string;
  expression?: string;
  operator?: string;
  expected?: unknown;
  actual?: unknown;
  passed: boolean;
  message?: string;
}

export interface ApiStepExecutionResultV2 {
  stepName: string;
  kind: "request" | "include" | "if" | "foreach" | "setup" | "teardown";
  dataCaseName?: string;
  endpointId?: string;
  method?: string;
  resolvedUrl?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: unknown;
  statusCode?: number;
  responseHeaders?: Record<string, string>;
  responseBodyPreview?: string;
  durationMs: number;
  status: "passed" | "failed" | "skipped" | "error";
  error?: string;
  captures: Record<string, unknown>;
  assertions: ApiAssertionResultV2[];
}

export interface ApiDataCaseResultV2 {
  name: string;
  status: "passed" | "failed" | "error";
  durationMs: number;
  passedSteps: number;
  failedSteps: number;
  variablesSnapshot: Record<string, unknown>;
  error?: string;
}

export interface ApiScenarioRunExecutionResult {
  status: "passed" | "failed" | "error";
  passedCases: number;
  failedCases: number;
  passedSteps: number;
  failedSteps: number;
  totalHttpRequests: number;
  durationMs: number;
  items: ApiStepExecutionResultV2[];
  dataCases: ApiDataCaseResultV2[];
  finalVariables: Record<string, unknown>;
  error?: string;
}

export interface ApiV2RunRecord {
  id: string;
  projectId: string;
  scenarioId: string;
  lineageId: string;
  scenarioVersion: number;
  scenarioName: string;
  suiteRunId: string | null;
  environmentId: string | null;
  approvedSuiteId: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  status: "passed" | "failed" | "error";
  passedCases: number;
  failedCases: number;
  passedSteps: number;
  failedSteps: number;
  totalHttpRequests: number;
  durationMs: number;
  items: ApiStepExecutionResultV2[];
  dataCases: ApiDataCaseResultV2[];
  finalVariables: Record<string, unknown>;
  error: string;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string;
  createdAt: string;
}

export interface ApiV2SuiteRecord {
  id: string;
  projectId: string;
  name: string;
  description: string;
  approvedSuiteId: string | null;
  scenarioLineageIds: string[];
  beforeAllComponentRefs: string[];
  afterAllComponentRefs: string[];
  environmentId: string | null;
  stopOnFailure: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiV2SuiteRunRecord {
  id: string;
  projectId: string;
  suiteId: string | null;
  suiteName: string;
  approvedSuiteId: string | null;
  environmentId: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  status: "running" | "passed" | "failed" | "error";
  totalScenarios: number;
  passedScenarios: number;
  failedScenarios: number;
  errorScenarios: number;
  durationMs: number;
  beforeAllItems: ApiStepExecutionResultV2[];
  afterAllItems: ApiStepExecutionResultV2[];
  error: string;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface ApiV2ContractRunItem {
  testCaseId?: string | null;
  operation: string;
  method?: string;
  path?: string;
  status: "passed" | "failed" | "error";
  durationMs: number;
  failureType?: string;
  checks?: string[];
  request?: string;
  response?: string;
  reproduction?: string;
  detail?: string;
}

export interface ApiV2ContractRunRecord {
  id: string;
  projectId: string;
  specId: string;
  specName: string;
  specRevision: number;
  approvedSuiteId: string | null;
  environmentId: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  status: "passed" | "failed" | "error";
  passedChecks: number;
  failedChecks: number;
  durationMs: number;
  items: ApiV2ContractRunItem[];
  summary: Record<string, unknown>;
  error: string;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string;
  createdAt: string;
}

export interface ApiV2JobRecord {
  id: string;
  projectId: string;
  kind: ApiV2JobKind | (string & {});
  status: ApiV2JobStatus;
  stage: string;
  stageDetail: string;
  progress: number;
  metadata: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface ApprovedV2SuiteOption {
  id: string;
  planId: string;
  planTitle: string;
  projectId: string;
  baselineId: string | null;
  version: number;
  status: string;
  approvedBy: string;
  approvedAt: string | null;
  createdAt: string;
  caseCount: number;
  cases: Array<{
    id: string;
    module: string;
    title: string;
    priority: string;
    scenario_type: string;
    isAiCase: boolean;
  }>;
}

export interface RuntimeAuthVariableEntry {
  id: string;
  key: string;
  value: string;
}

export interface RuntimeAuthDraft {
  type: "none" | "bearer" | "basic" | "api_key";
  token: string;
  username: string;
  password: string;
  headerName: string;
  headerValue: string;
  variables?: RuntimeAuthVariableEntry[];
}

export interface RuntimeAuthPayload {
  type: "none" | "bearer" | "basic" | "api_key";
  token?: string;
  username?: string;
  password?: string;
  headerName?: string;
  headerValue?: string;
  variables?: Record<string, string>;
}

export const EMPTY_RUNTIME_AUTH: RuntimeAuthDraft = {
  type: "none",
  token: "",
  username: "",
  password: "",
  headerName: "X-API-Key",
  headerValue: "",
  variables: [],
};

export const VALID_RUNTIME_VAR_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const FORBIDDEN_RUNTIME_VAR_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export function validateRuntimeAuthDraft(
  draft: RuntimeAuthDraft,
  options?: { ignoreVariables?: boolean },
): string | null {
  if (options?.ignoreVariables) return null;
  const seen = new Set<string>();
  for (const item of draft.variables ?? []) {
    const k = item.key.trim();
    const hasVal = item.value.length > 0;
    if (!k && !hasVal) continue;
    if (!k) {
      return "存在已填写值但未命名变量名的临时变量，请补全或删除该行";
    }
    if (!VALID_RUNTIME_VAR_NAME_RE.test(k) || FORBIDDEN_RUNTIME_VAR_NAMES.has(k)) {
      return `临时变量名「${k}」不合法（仅允许字母/数字/下划线且不能以数字或保留原型名开头）`;
    }
    if (seen.has(k)) {
      return `临时变量名「${k}」重复，请删除重复项`;
    }
    seen.add(k);
    if (!hasVal) {
      return `临时变量「${k}」的值不能为空，请填写或删除该行`;
    }
  }
  return null;
}

export function formatRuntimeAuthButtonLabel(draft: RuntimeAuthDraft): string {
  const varCount = (draft.variables ?? []).filter(
    (v) => v.key.trim().length > 0 && v.value.length > 0,
  ).length;
  const parts: string[] = [];
  if (draft.type !== "none") parts.push(draft.type);
  if (varCount > 0) parts.push(`${varCount} 变量`);
  return parts.length > 0 ? `临时鉴权 (${parts.join(" + ")})` : "临时鉴权";
}

export function buildRuntimeAuthPayload(
  draft: RuntimeAuthDraft,
  options?: { ignoreVariables?: boolean },
): RuntimeAuthPayload | undefined {
  const vars: Record<string, string> = {};
  if (!options?.ignoreVariables) {
    for (const item of draft.variables ?? []) {
      const k = item.key.trim();
      if (
        k &&
        item.value.length > 0 &&
        VALID_RUNTIME_VAR_NAME_RE.test(k) &&
        !FORBIDDEN_RUNTIME_VAR_NAMES.has(k)
      ) {
        vars[k] = item.value;
      }
    }
  }
  const hasVars = Object.keys(vars).length > 0;
  if (draft.type === "none") {
    return hasVars ? { type: "none", variables: vars } : undefined;
  }
  if (draft.type === "bearer") {
    return { type: "bearer", token: draft.token.trim(), ...(hasVars ? { variables: vars } : {}) };
  }
  if (draft.type === "basic") {
    return {
      type: "basic",
      username: draft.username.trim(),
      password: draft.password,
      ...(hasVars ? { variables: vars } : {}),
    };
  }
  return {
    type: "api_key",
    headerName: draft.headerName.trim(),
    headerValue: draft.headerValue.trim(),
    ...(hasVars ? { variables: vars } : {}),
  };
}

export const HTTP_METHODS: ApiHttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
];

export const HTTP_METHOD_CLASS: Record<ApiHttpMethod, string> = {
  GET: "api-v2-method--get",
  POST: "api-v2-method--post",
  PUT: "api-v2-method--put",
  PATCH: "api-v2-method--patch",
  DELETE: "api-v2-method--delete",
  HEAD: "api-v2-method--other",
  OPTIONS: "api-v2-method--other",
};

export const JOB_KIND_LABELS: Record<string, string> = {
  discover_endpoints: "AI 发现接口",
  generate_scenarios: "AI 生成测试场景",
  generate_datasets: "AI 智能造数",
  suite_run: "测试套件执行",
  schemathesis: "Schemathesis 契约探索",
};

export const CHANGED_REF_KIND_LABELS: Record<ApiV2ChangedRef["kind"], string> = {
  endpoint: "接口",
  dataset: "数据集",
  component: "公共组件",
};

export const CHANGED_REF_REASON_LABELS: Record<ApiV2ChangedRef["reason"], string> = {
  modified: "已变更",
  deleted: "已删除",
  superseded: "版本已更新",
};

export async function apiV2Fetch<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    cache: "no-store",
    ...init,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const errMsg =
      parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `请求失败（HTTP ${response.status}）`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} ${d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

export function formatJsonSafe(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function parseOptionalJsonObject(raw: string, label: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON：${err instanceof Error ? err.message : "格式错误"}`, { cause: err });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

export function parseOptionalStringRecord(raw: string, label: string): Record<string, string> | undefined {
  const obj = parseOptionalJsonObject(raw, label);
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = typeof v === "string" ? v : String(v ?? "");
  }
  return out;
}

export function serializeScenarioDocToYaml(doc: ApiScenarioDocumentV2): string {
  return stringifyYaml(doc, { lineWidth: 100 });
}

export function parseScenarioYamlToDoc(yamlText: string): {
  doc?: ApiScenarioDocumentV2;
  error?: string;
} {
  try {
    const raw: unknown = parseYaml(yamlText);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { error: "YAML 根节点必须为对象" };
    }
    const obj = raw as Record<string, unknown>;
    if (obj.format !== "testmesh-api/v2") {
      return { error: 'format 必须为 "testmesh-api/v2"' };
    }
    if (typeof obj.name !== "string" || !obj.name.trim()) {
      return { error: "缺少非空 name 字段" };
    }
    if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
      return { error: "steps 必须是非空数组" };
    }
    return { doc: obj as unknown as ApiScenarioDocumentV2 };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "YAML 语法解析失败" };
  }
}

export function createClientRowId(prefix = "row"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
