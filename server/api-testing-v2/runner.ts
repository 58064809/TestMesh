import {
  API_V2_DEFAULT_TIMEOUT_MS,
  API_V2_MAX_FOREACH_ITEMS,
  API_V2_MAX_HTTP_REQUESTS,
  API_V2_MAX_NESTING_DEPTH,
  REDACTED_PLACEHOLDER,
  RelativePathSchema,
  RuntimeAuthInputSchema,
  isSensitiveKey,
  redactHeaders,
  redactSensitiveText,
  redactSensitiveTextOrJson,
  redactSensitiveValueDeep,
  validateTargetBaseUrl,
  type ApiAssertionV2,
  type ApiCaptureV2,
  type ApiHttpMethod,
  type ApiIncludeStepV2,
  type ApiRequestStepV2,
  type ApiScenarioDocumentV2,
  type ApiStepV2,
  type RuntimeAuthInput,
} from "./schema.js";
import {
  deepEqual,
  evaluateCondition,
  evaluateJsonPath,
  evaluateVariablesInOrder,
  interpolateValue,
  resolveVariablePath,
  validateJsonSchemaSubset,
  type GeneratorContext,
} from "./expression.js";

const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BODY_PREVIEW_CHARS = 32 * 1024;
const FORBIDDEN_VAR_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ResolvedEndpointV2 {
  id: string;
  method: ApiHttpMethod;
  path: string;
  defaultHeaders?: Record<string, string>;
  defaultQuery?: Record<string, string>;
  defaultBody?: unknown;
  responseSchemas?: Record<string, Record<string, unknown>>;
}

export interface ResolvedDatasetV2 {
  id: string;
  name: string;
  rows: Array<{
    id: string;
    name: string;
    enabled: boolean;
    tags: string[];
    variables: Record<string, unknown>;
  }>;
}

export interface ResolvedComponentV2 {
  lineageId: string;
  id: string;
  name: string;
  document: ApiScenarioDocumentV2;
}

export interface RunApiScenarioV2Input {
  document: ApiScenarioDocumentV2;
  baseUrl: string;
  envVariables?: Record<string, unknown>;
  envHeaders?: Record<string, string>;
  runtimeAuth?: RuntimeAuthInput;
  endpointsById?: Record<string, ResolvedEndpointV2>;
  endpointsByKey?: Record<string, ResolvedEndpointV2>;
  datasetsById?: Record<string, ResolvedDatasetV2>;
  datasetsByName?: Record<string, ResolvedDatasetV2>;
  componentsByLineageId?: Record<string, ResolvedComponentV2>;
  componentsByName?: Record<string, ResolvedComponentV2>;
  beforeAllComponentRefs?: string[];
  afterAllComponentRefs?: string[];
  generatorCtx?: GeneratorContext;
  fetchImpl?: typeof fetch;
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

export interface RunComponentRefsV2Input {
  componentRefs: string[];
  phase: "setup" | "teardown";
  baseUrl: string;
  variables: Record<string, unknown>;
  envHeaders?: Record<string, string>;
  runtimeAuth?: RuntimeAuthInput;
  endpointsById?: Record<string, ResolvedEndpointV2>;
  endpointsByKey?: Record<string, ResolvedEndpointV2>;
  componentsByLineageId?: Record<string, ResolvedComponentV2>;
  componentsByName?: Record<string, ResolvedComponentV2>;
  generatorCtx?: GeneratorContext;
  fetchImpl?: typeof fetch;
  dataCaseName?: string;
}

export interface RunComponentRefsV2Result {
  status: "passed" | "failed" | "error";
  items: ApiStepExecutionResultV2[];
  variables: Record<string, unknown>;
  totalHttpRequests: number;
  durationMs: number;
  error?: string;
}

class HardCapExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HardCapExceededError";
  }
}

interface RunnerRuntimeState {
  normalizedBaseUrl: string;
  baseUrlOrigin: string;
  envHeaders?: Record<string, string>;
  runtimeAuthHeaders: Record<string, string>;
  endpointsById: Record<string, ResolvedEndpointV2>;
  endpointsByKey: Record<string, ResolvedEndpointV2>;
  componentsByLineageId: Record<string, ResolvedComponentV2>;
  componentsByName: Record<string, ResolvedComponentV2>;
  generatorCtx?: GeneratorContext;
  fetchImpl: typeof fetch;
  totalHttpRequests: number;
  items: ApiStepExecutionResultV2[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildRuntimeAuthHeaders(runtimeAuth?: RuntimeAuthInput): Record<string, string> {
  if (!runtimeAuth) return {};
  const parsed = RuntimeAuthInputSchema.parse(runtimeAuth);
  switch (parsed.type) {
    case "none":
      return {};
    case "bearer":
      return { Authorization: `Bearer ${parsed.token!.trim()}` };
    case "basic": {
      const credentials = `${parsed.username ?? ""}:${parsed.password ?? ""}`;
      return {
        Authorization: `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`,
      };
    }
    case "api_key":
      return { [parsed.headerName!.trim()]: parsed.headerValue!.trim() };
    case "custom_headers":
      return { ...(parsed.headers ?? {}) };
  }
}

function buildRuntimeAuthVariables(runtimeAuth?: RuntimeAuthInput): Record<string, string> {
  if (!runtimeAuth?.variables) return {};
  const parsed = RuntimeAuthInputSchema.parse(runtimeAuth);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.variables ?? {})) {
    if (FORBIDDEN_VAR_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function collectRuntimeSecretLiterals(runtimeAuth?: RuntimeAuthInput): string[] {
  if (!runtimeAuth) return [];
  const raw: string[] = [];
  const push = (val?: string): void => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length >= 4) raw.push(trimmed);
    }
  };
  push(runtimeAuth.token);
  push(runtimeAuth.password);
  push(runtimeAuth.headerValue);
  for (const v of Object.values(runtimeAuth.headers ?? {})) {
    push(v);
  }
  for (const v of Object.values(runtimeAuth.variables ?? {})) {
    push(v);
  }
  return Array.from(new Set(raw)).sort((a, b) => b.length - a.length);
}

function redactStepItemsWithSecrets(
  items: ApiStepExecutionResultV2[],
  secretLiterals: readonly string[],
): ApiStepExecutionResultV2[] {
  if (secretLiterals.length === 0) return items;
  return items.map((item) => ({
    ...item,
    ...(item.resolvedUrl ? { resolvedUrl: redactSensitiveText(item.resolvedUrl, secretLiterals) } : {}),
    ...(item.requestHeaders
      ? {
          requestHeaders: Object.fromEntries(
            Object.entries(item.requestHeaders).map(([k, v]) => [
              k,
              redactSensitiveText(v, secretLiterals),
            ]),
          ),
        }
      : {}),
    ...(item.responseHeaders
      ? {
          responseHeaders: Object.fromEntries(
            Object.entries(item.responseHeaders).map(([k, v]) => [
              k,
              redactSensitiveText(v, secretLiterals),
            ]),
          ),
        }
      : {}),
    ...(item.requestBody !== undefined
      ? {
          requestBody:
            typeof item.requestBody === "string"
              ? redactSensitiveTextOrJson(item.requestBody, secretLiterals)
              : redactSensitiveValueDeep(item.requestBody, secretLiterals),
        }
      : {}),
    ...(item.responseBodyPreview !== undefined
      ? { responseBodyPreview: redactSensitiveTextOrJson(item.responseBodyPreview, secretLiterals) }
      : {}),
    captures: redactSensitiveValueDeep(item.captures, secretLiterals) as Record<string, unknown>,
    assertions: item.assertions.map((a) => ({
      ...a,
      ...(a.expected !== undefined
        ? { expected: redactSensitiveValueDeep(a.expected, secretLiterals) }
        : {}),
      ...(a.actual !== undefined ? { actual: redactSensitiveValueDeep(a.actual, secretLiterals) } : {}),
      ...(a.message ? { message: redactSensitiveText(a.message, secretLiterals) } : {}),
    })),
    ...(item.error ? { error: redactSensitiveText(item.error, secretLiterals) } : {}),
  }));
}

function redactRuntimeAuthVariableSnapshot(
  vars: Record<string, unknown>,
  runtimeAuthVarKeys: ReadonlySet<string>,
  secretLiterals: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (runtimeAuthVarKeys.has(k)) {
      out[k] = REDACTED_PLACEHOLDER;
    } else if (secretLiterals.length > 0) {
      out[k] = redactSensitiveValueDeep(v, secretLiterals);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function mergeHeadersCaseInsensitive(
  ...layers: Array<Record<string, string> | undefined>
): Record<string, string> {
  const byLower = new Map<string, { key: string; value: string }>();
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      const lower = key.toLowerCase();
      byLower.set(lower, { key, value });
    }
  }
  const merged: Record<string, string> = {};
  for (const { key, value } of byLower.values()) {
    merged[key] = value;
  }
  return merged;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, targetName: string): boolean {
  const lower = targetName.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  targetName: string,
): string | undefined {
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function interpolateStringRecord(
  record: Record<string, string>,
  vars: Record<string, unknown>,
  generatorCtx?: GeneratorContext,
): Record<string, string> {
  const interpolated = interpolateValue(record, vars, generatorCtx) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(interpolated)) {
    out[k] = typeof v === "string" ? v : v === null ? "null" : typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  return out;
}

function redactRequestHeadersWithAuth(
  outboundHeaders: Record<string, string>,
  runtimeAuthHeaders: Record<string, string>,
): Record<string, string> {
  const redacted = redactHeaders(outboundHeaders);
  const authKeysLower = new Set(
    Object.keys(runtimeAuthHeaders).map((k) => k.toLowerCase()),
  );
  for (const key of Object.keys(redacted)) {
    if (authKeysLower.has(key.toLowerCase())) {
      redacted[key] = REDACTED_PLACEHOLDER;
    }
  }
  return redacted;
}

function resolveComponent(
  ref: string,
  lineageId: string | undefined,
  componentsByLineageId: Record<string, ResolvedComponentV2>,
  componentsByName: Record<string, ResolvedComponentV2>,
): ResolvedComponentV2 | undefined {
  if (lineageId && Object.prototype.hasOwnProperty.call(componentsByLineageId, lineageId)) {
    return componentsByLineageId[lineageId];
  }
  if (Object.prototype.hasOwnProperty.call(componentsByLineageId, ref)) {
    return componentsByLineageId[ref];
  }
  if (Object.prototype.hasOwnProperty.call(componentsByName, ref)) {
    return componentsByName[ref];
  }
  return undefined;
}

function resolveEndpoint(
  step: ApiRequestStepV2,
  endpointsById: Record<string, ResolvedEndpointV2>,
  endpointsByKey: Record<string, ResolvedEndpointV2>,
): ResolvedEndpointV2 | undefined {
  if (step.endpoint_id) {
    if (Object.prototype.hasOwnProperty.call(endpointsById, step.endpoint_id)) {
      return endpointsById[step.endpoint_id];
    }
    throw new Error(`Endpoint not found by id: ${step.endpoint_id}`);
  }
  if (step.endpoint_ref) {
    if (Object.prototype.hasOwnProperty.call(endpointsByKey, step.endpoint_ref)) {
      return endpointsByKey[step.endpoint_ref];
    }
    if (Object.prototype.hasOwnProperty.call(endpointsById, step.endpoint_ref)) {
      return endpointsById[step.endpoint_ref];
    }
    throw new Error(`Endpoint not found by ref: ${step.endpoint_ref}`);
  }
  return undefined;
}

// ============================================================================
// Pre-Flight Static Graph Validation (Cycles & Nesting Depth <= 3)
// ============================================================================

interface ActiveComponentEntry {
  key: string;
  label: string;
}

function validateComponentRefPreflight(
  ref: string,
  lineageId: string | undefined,
  depth: number,
  activeStack: readonly ActiveComponentEntry[],
  componentsByLineageId: Record<string, ResolvedComponentV2>,
  componentsByName: Record<string, ResolvedComponentV2>,
): string | null {
  const comp = resolveComponent(ref, lineageId, componentsByLineageId, componentsByName);
  if (!comp) {
    return `Referenced component not found: ${lineageId ?? ref}`;
  }

  const compKey = comp.lineageId || comp.id || comp.name;
  if (activeStack.some((entry) => entry.key === compKey)) {
    const chain = [...activeStack.map((e) => e.label), comp.name].join(" -> ");
    return `Cyclic component include detected: ${chain}`;
  }

  const nextDepth = depth + 1;
  if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
    return `Control-flow / component nesting depth exceeds max ${API_V2_MAX_NESTING_DEPTH} at component "${comp.name}" (depth ${nextDepth})`;
  }

  const nextStack = [...activeStack, { key: compKey, label: comp.name }];

  for (const setupRef of comp.document.setup_refs ?? []) {
    const err = validateComponentRefPreflight(
      setupRef,
      undefined,
      nextDepth,
      nextStack,
      componentsByLineageId,
      componentsByName,
    );
    if (err) return err;
  }

  const stepsErr = validateStepsPreflight(
    comp.document.steps,
    nextDepth,
    nextStack,
    componentsByLineageId,
    componentsByName,
  );
  if (stepsErr) return stepsErr;

  for (const teardownRef of comp.document.teardown_refs ?? []) {
    const err = validateComponentRefPreflight(
      teardownRef,
      undefined,
      nextDepth,
      nextStack,
      componentsByLineageId,
      componentsByName,
    );
    if (err) return err;
  }

  return null;
}

function validateStepsPreflight(
  steps: readonly ApiStepV2[],
  depth: number,
  activeStack: readonly ActiveComponentEntry[],
  componentsByLineageId: Record<string, ResolvedComponentV2>,
  componentsByName: Record<string, ResolvedComponentV2>,
): string | null {
  for (const step of steps) {
    if (step.kind === "if") {
      const nextDepth = depth + 1;
      if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
        return `Control-flow / component nesting depth exceeds max ${API_V2_MAX_NESTING_DEPTH} at if step "${step.name}" (depth ${nextDepth})`;
      }
      const thenErr = validateStepsPreflight(
        step.then,
        nextDepth,
        activeStack,
        componentsByLineageId,
        componentsByName,
      );
      if (thenErr) return thenErr;
      if (step.else && step.else.length > 0) {
        const elseErr = validateStepsPreflight(
          step.else,
          nextDepth,
          activeStack,
          componentsByLineageId,
          componentsByName,
        );
        if (elseErr) return elseErr;
      }
    } else if (step.kind === "foreach") {
      const nextDepth = depth + 1;
      if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
        return `Control-flow / component nesting depth exceeds max ${API_V2_MAX_NESTING_DEPTH} at foreach step "${step.name}" (depth ${nextDepth})`;
      }
      if (Array.isArray(step.items) && step.items.length > API_V2_MAX_FOREACH_ITEMS) {
        return `foreach step "${step.name}" exceeds max ${API_V2_MAX_FOREACH_ITEMS} items (got ${step.items.length})`;
      }
      const bodyErr = validateStepsPreflight(
        step.steps,
        nextDepth,
        activeStack,
        componentsByLineageId,
        componentsByName,
      );
      if (bodyErr) return bodyErr;
    } else if (step.kind === "include") {
      const includeErr = validateComponentRefPreflight(
        step.component_ref,
        step.component_lineage_id,
        depth,
        activeStack,
        componentsByLineageId,
        componentsByName,
      );
      if (includeErr) return includeErr;
    }
  }
  return null;
}

function validateScenarioGraphPreflight(
  doc: ApiScenarioDocumentV2,
  beforeAllRefs: readonly string[],
  afterAllRefs: readonly string[],
  componentsByLineageId: Record<string, ResolvedComponentV2>,
  componentsByName: Record<string, ResolvedComponentV2>,
): string | null {
  const initialStack: ActiveComponentEntry[] = [];
  if (
    doc.asset_kind === "component" &&
    Object.prototype.hasOwnProperty.call(componentsByName, doc.name)
  ) {
    const selfComp = componentsByName[doc.name];
    initialStack.push({
      key: selfComp.lineageId || selfComp.id || selfComp.name,
      label: selfComp.name,
    });
  }

  for (const ref of beforeAllRefs) {
    const err = validateComponentRefPreflight(
      ref,
      undefined,
      0,
      initialStack,
      componentsByLineageId,
      componentsByName,
    );
    if (err) return err;
  }

  for (const ref of doc.setup_refs ?? []) {
    const err = validateComponentRefPreflight(
      ref,
      undefined,
      0,
      initialStack,
      componentsByLineageId,
      componentsByName,
    );
    if (err) return err;
  }

  const stepsErr = validateStepsPreflight(
    doc.steps,
    0,
    initialStack,
    componentsByLineageId,
    componentsByName,
  );
  if (stepsErr) return stepsErr;

  for (const ref of doc.teardown_refs ?? []) {
    const err = validateComponentRefPreflight(
      ref,
      undefined,
      0,
      initialStack,
      componentsByLineageId,
      componentsByName,
    );
    if (err) return err;
  }

  for (const ref of afterAllRefs) {
    const err = validateComponentRefPreflight(
      ref,
      undefined,
      0,
      initialStack,
      componentsByLineageId,
      componentsByName,
    );
    if (err) return err;
  }

  return null;
}

// ============================================================================
// Response Reading, Captures & Assertions
// ============================================================================

async function readResponseTextCapped(response: Response): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength > MAX_RESPONSE_BODY_BYTES) {
      return buf.subarray(0, MAX_RESPONSE_BODY_BYTES).toString("utf8");
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = MAX_RESPONSE_BODY_BYTES - totalBytes;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function isMultiMatchJsonPath(expr: string): boolean {
  return expr.includes("[*]") || expr.includes(".*") || expr.includes("..");
}

function compareAssertionOperator(
  operator: NonNullable<ApiAssertionV2["operator"]>,
  actual: unknown,
  expected: unknown,
  found: boolean,
): boolean {
  switch (operator) {
    case "exists":
      return found && actual !== undefined;
    case "not_exists":
      return !found || actual === undefined;
    case "==":
      return deepEqual(actual, expected);
    case "!=":
      return !deepEqual(actual, expected);
    case ">":
      if (typeof actual === "number" && typeof expected === "number") return actual > expected;
      if (typeof actual === "string" && typeof expected === "string") return actual > expected;
      return false;
    case ">=":
      if (typeof actual === "number" && typeof expected === "number") return actual >= expected;
      if (typeof actual === "string" && typeof expected === "string") return actual >= expected;
      return false;
    case "<":
      if (typeof actual === "number" && typeof expected === "number") return actual < expected;
      if (typeof actual === "string" && typeof expected === "string") return actual < expected;
      return false;
    case "<=":
      if (typeof actual === "number" && typeof expected === "number") return actual <= expected;
      if (typeof actual === "string" && typeof expected === "string") return actual <= expected;
      return false;
    case "contains":
      if (typeof actual === "string" && typeof expected === "string") {
        return actual.includes(expected);
      }
      if (Array.isArray(actual)) {
        return actual.some((item) => deepEqual(item, expected));
      }
      return false;
    case "not_contains":
      if (typeof actual === "string" && typeof expected === "string") {
        return !actual.includes(expected);
      }
      if (Array.isArray(actual)) {
        return !actual.some((item) => deepEqual(item, expected));
      }
      return false;
    case "matches":
      if (typeof actual !== "string") return false;
      return new RegExp(String(expected)).test(actual);
    case "in":
      if (Array.isArray(expected)) return expected.some((item) => deepEqual(actual, item));
      if (typeof expected === "string" && typeof actual === "string") {
        return expected.includes(actual);
      }
      return false;
    case "not_in":
      if (Array.isArray(expected)) return !expected.some((item) => deepEqual(actual, item));
      if (typeof expected === "string" && typeof actual === "string") {
        return !expected.includes(actual);
      }
      return false;
  }
}

function evaluateStepAssertions(params: {
  step: ApiRequestStepV2;
  endpoint?: ResolvedEndpointV2;
  statusCode: number;
  durationMs: number;
  rawResponseHeaders: Record<string, string>;
  responseText: string;
  getParsedJson: () => { ok: boolean; value: unknown; error?: string };
  vars: Record<string, unknown>;
  generatorCtx?: GeneratorContext;
}): { assertions: ApiAssertionResultV2[]; hasNonRetryableError: boolean } {
  const results: ApiAssertionResultV2[] = [];
  let hasNonRetryableError = false;
  const {
    step,
    endpoint,
    statusCode,
    durationMs,
    rawResponseHeaders,
    responseText,
    getParsedJson,
    vars,
    generatorCtx,
  } = params;

  if (step.expected_status !== undefined) {
    const allowed = Array.isArray(step.expected_status)
      ? step.expected_status
      : [step.expected_status];
    const passed = allowed.includes(statusCode);
    results.push({
      type: "status",
      operator: allowed.length === 1 ? "==" : "in",
      expected: step.expected_status,
      actual: statusCode,
      passed,
      message: passed
        ? undefined
        : `Expected status ${allowed.join(" or ")}, got ${statusCode}`,
    });
  }

  for (const assertion of step.assertions ?? []) {
    try {
      const expected =
        assertion.expected !== undefined
          ? interpolateValue(assertion.expected, vars, generatorCtx)
          : undefined;

      if (assertion.type === "json_schema") {
        const schema =
          assertion.schema ??
          endpoint?.responseSchemas?.[String(statusCode)] ??
          endpoint?.responseSchemas?.default;
        if (!schema) {
          results.push({
            type: "json_schema",
            passed: false,
            message:
              assertion.message ??
              `No JSON Schema found for status ${statusCode} on endpoint ${endpoint?.id ?? step.endpoint_ref ?? step.name}`,
          });
          continue;
        }
        const parsed = getParsedJson();
        if (!parsed.ok) {
          results.push({
            type: "json_schema",
            passed: false,
            message: assertion.message
              ? `${assertion.message}: Response body is not valid JSON (${parsed.error ?? "parse error"})`
              : `Response body is not valid JSON (${parsed.error ?? "parse error"})`,
          });
          continue;
        }
        const validation = validateJsonSchemaSubset(parsed.value, schema);
        results.push({
          type: "json_schema",
          passed: validation.valid,
          message: validation.valid
            ? assertion.message
            : assertion.message
              ? `${assertion.message}: ${validation.errors.join("; ")}`
              : validation.errors.join("; "),
        });
        continue;
      }

      if (assertion.type === "status") {
        const op = assertion.operator ?? "==";
        const passed = compareAssertionOperator(op, statusCode, expected, true);
        results.push({
          type: "status",
          operator: op,
          expected,
          actual: statusCode,
          passed,
          message: passed
            ? undefined
            : assertion.message ??
              `Status assertion failed: ${statusCode} ${op} ${JSON.stringify(expected)}`,
        });
        continue;
      }

      if (assertion.type === "duration") {
        const op = assertion.operator ?? "<=";
        const passed = compareAssertionOperator(op, durationMs, expected, true);
        results.push({
          type: "duration",
          operator: op,
          expected,
          actual: durationMs,
          passed,
          message: passed
            ? undefined
            : assertion.message ??
              `Duration assertion failed: ${durationMs}ms ${op} ${JSON.stringify(expected)}`,
        });
        continue;
      }

      if (assertion.type === "header") {
        const headerName = assertion.expression ?? "";
        const headerVal = getHeaderCaseInsensitive(rawResponseHeaders, headerName);
        const found = headerVal !== undefined;
        const op = assertion.operator ?? (expected === undefined ? "exists" : "==");
        const sensitive = isSensitiveKey(headerName);
        const safeActual = sensitive && headerVal !== undefined ? REDACTED_PLACEHOLDER : headerVal;
        const safeExpected = sensitive && expected !== undefined ? REDACTED_PLACEHOLDER : expected;
        const passed = compareAssertionOperator(op, headerVal, expected, found);
        results.push({
          type: "header",
          expression: headerName,
          operator: op,
          expected: safeExpected,
          actual: safeActual,
          passed,
          message: passed
            ? undefined
            : assertion.message ??
              `Header "${headerName}" assertion failed (${op} ${JSON.stringify(safeExpected)})`,
        });
        continue;
      }

      if (assertion.type === "body") {
        const op = assertion.operator ?? "contains";
        const passed = compareAssertionOperator(op, responseText, expected, true);
        results.push({
          type: "body",
          operator: op,
          expected,
          actual: responseText.slice(0, 256),
          passed,
          message: passed
            ? undefined
            : assertion.message ?? `Body assertion failed (${op} ${JSON.stringify(expected)})`,
        });
        continue;
      }

      if (assertion.type === "regex") {
        const pattern = assertion.expression ?? (expected !== undefined ? String(expected) : "");
        const regex = new RegExp(pattern);
        const matched = regex.test(responseText);
        const negated = assertion.operator === "!=" || assertion.operator === "not_contains";
        const passed = negated ? !matched : matched;
        results.push({
          type: "regex",
          expression: pattern,
          operator: assertion.operator ?? "matches",
          expected,
          actual: matched,
          passed,
          message: passed
            ? undefined
            : assertion.message ?? `Regex assertion /${pattern}/ failed`,
        });
        continue;
      }

      if (assertion.type === "jsonpath") {
        const expr = assertion.expression ?? "";
        const parsed = getParsedJson();
        if (!parsed.ok) {
          results.push({
            type: "jsonpath",
            expression: expr,
            operator: assertion.operator,
            expected,
            passed: false,
            message: `Response body is not valid JSON (${parsed.error ?? "parse error"})`,
          });
          continue;
        }
        const matches = evaluateJsonPath(parsed.value, expr);
        const found = matches.length > 0;
        const actual = !found
          ? undefined
          : isMultiMatchJsonPath(expr)
            ? matches
            : matches[0];
        const op = assertion.operator ?? (expected === undefined ? "exists" : "==");
        const passed = compareAssertionOperator(op, actual, expected, found);
        const sensitiveExpr = isSensitiveKey(expr);
        const safeExpected =
          sensitiveExpr && expected !== undefined ? REDACTED_PLACEHOLDER : expected;
        const safeActual = sensitiveExpr && actual !== undefined ? REDACTED_PLACEHOLDER : actual;
        results.push({
          type: "jsonpath",
          expression: expr,
          operator: op,
          expected: safeExpected,
          actual: safeActual,
          passed,
          message: passed
            ? undefined
            : assertion.message ??
              (op === "not_exists"
                ? `JSONPath "${expr}" 预期不存在，但实际返回 ${JSON.stringify(safeActual)}`
                : op === "exists"
                  ? `JSONPath "${expr}" 预期存在，但响应中未找到该字段`
                  : `JSONPath "${expr}" assertion failed: actual=${JSON.stringify(safeActual)} ${op} expected=${JSON.stringify(safeExpected)}`),
        });
      }
    } catch (err) {
      hasNonRetryableError = true;
      const sensitiveHeader =
        assertion.type === "header" && isSensitiveKey(assertion.expression ?? "");
      results.push({
        type: assertion.type,
        expression: assertion.expression,
        operator: assertion.operator,
        expected:
          sensitiveHeader && assertion.expected !== undefined
            ? REDACTED_PLACEHOLDER
            : assertion.expected,
        passed: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { assertions: results, hasNonRetryableError };
}

function evaluateStepCaptures(params: {
  captures: readonly ApiCaptureV2[];
  statusCode: number;
  rawResponseHeaders: Record<string, string>;
  responseText: string;
  getParsedJson: () => { ok: boolean; value: unknown; error?: string };
}): { captured: Record<string, unknown>; errors: string[] } {
  const captured: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const cap of params.captures) {
    if (FORBIDDEN_VAR_KEYS.has(cap.name)) {
      errors.push(`Forbidden capture variable name: ${cap.name}`);
      continue;
    }

    let found = false;
    let value: unknown = undefined;

    if (cap.type === "status") {
      found = true;
      value = params.statusCode;
    } else if (cap.type === "body") {
      found = true;
      value = params.responseText;
    } else if (cap.type === "header") {
      const headerName = cap.expression ?? "";
      const headerVal = getHeaderCaseInsensitive(params.rawResponseHeaders, headerName);
      if (headerVal !== undefined) {
        found = true;
        value = headerVal;
      }
    } else if (cap.type === "regex") {
      const pattern = cap.expression ?? "";
      try {
        const match = new RegExp(pattern).exec(params.responseText);
        if (match) {
          found = true;
          value = match[1] ?? match[0];
        }
      } catch (err) {
        errors.push(
          `Invalid regex in capture "${cap.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
    } else if (cap.type === "jsonpath") {
      const expr = cap.expression ?? "";
      const parsed = params.getParsedJson();
      if (parsed.ok) {
        try {
          const matches = evaluateJsonPath(parsed.value, expr);
          if (matches.length > 0) {
            found = true;
            value = isMultiMatchJsonPath(expr) ? matches : matches[0];
          }
        } catch (err) {
          errors.push(
            `JSONPath error in capture "${cap.name}": ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
      }
    }

    if (found) {
      captured[cap.name] = value;
    } else if (cap.default_value !== undefined) {
      captured[cap.name] = cap.default_value;
    } else {
      errors.push(
        `Capture "${cap.name}" (${cap.type}${cap.expression ? `: ${cap.expression}` : ""}) matched no value`,
      );
    }
  }

  return { captured, errors };
}

// ============================================================================
// Step Execution
// ============================================================================

async function executeRequestStep(
  step: ApiRequestStepV2,
  vars: Record<string, unknown>,
  state: RunnerRuntimeState,
  dataCaseName: string | undefined,
): Promise<{ result: ApiStepExecutionResultV2; capturedVars: Record<string, unknown> }> {
  const startTime = Date.now();
  let endpoint: ResolvedEndpointV2 | undefined;
  let method: string | undefined;
  let resolvedUrl: string | undefined;
  let safeRequestHeaders: Record<string, string> | undefined;
  let requestBodyForResult: unknown = undefined;

  try {
    endpoint = resolveEndpoint(step, state.endpointsById, state.endpointsByKey);
    method = step.request?.method ?? endpoint?.method;
    if (!method) {
      throw new Error(`Request step "${step.name}" has no HTTP method`);
    }

    // Resolve and validate relative path (SSRF guard after interpolation!)
    let rawPath: string | undefined;
    let usedEndpointPath = false;
    if (step.request?.path !== undefined) {
      rawPath = step.request.path;
    } else if (endpoint?.path !== undefined) {
      rawPath = endpoint.path;
      usedEndpointPath = true;
    }
    if (!rawPath) {
      throw new Error(`Request step "${step.name}" has no request path`);
    }

    const interpolatedPathRaw = interpolateValue(rawPath, vars, state.generatorCtx);
    let resolvedPath =
      typeof interpolatedPathRaw === "string"
        ? interpolatedPathRaw
        : String(interpolatedPathRaw);

    if (usedEndpointPath) {
      resolvedPath = resolvedPath.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (full, name: string) => {
        if (!FORBIDDEN_VAR_KEYS.has(name) && Object.prototype.hasOwnProperty.call(vars, name)) {
          return encodeURIComponent(String(vars[name]));
        }
        return full;
      });
    }

    const pathValidation = RelativePathSchema.safeParse(resolvedPath);
    if (!pathValidation.success) {
      throw new Error(
        `Resolved request path "${redactSensitiveText(resolvedPath)}" failed relative-path validation: ${pathValidation.error.issues.map((i) => i.message).join("; ")}`,
      );
    }

    const urlObj = new URL(`${state.normalizedBaseUrl}${resolvedPath}`);
    if (urlObj.origin !== state.baseUrlOrigin) {
      throw new Error(
        `Resolved request URL origin "${urlObj.origin}" escaped baseUrl origin "${state.baseUrlOrigin}"`,
      );
    }

    // Merge & interpolate query parameters
    if (endpoint?.defaultQuery) {
      const interpolatedDefaultQuery = interpolateValue(
        endpoint.defaultQuery,
        vars,
        state.generatorCtx,
      ) as Record<string, unknown>;
      for (const [k, v] of Object.entries(interpolatedDefaultQuery)) {
        urlObj.searchParams.set(k, String(v));
      }
    }
    if (step.request?.query) {
      const interpolatedStepQuery = interpolateValue(
        step.request.query,
        vars,
        state.generatorCtx,
      ) as Record<string, unknown>;
      for (const [k, v] of Object.entries(interpolatedStepQuery)) {
        urlObj.searchParams.set(k, String(v));
      }
    }
    resolvedUrl = urlObj.toString();

    // Interpolate & merge headers (envHeaders -> defaultHeaders -> runtimeAuth -> step headers)
    const envHeaders = state.envHeaders
      ? interpolateStringRecord(state.envHeaders, vars, state.generatorCtx)
      : undefined;
    const defaultHeaders = endpoint?.defaultHeaders
      ? interpolateStringRecord(endpoint.defaultHeaders, vars, state.generatorCtx)
      : undefined;
    const stepHeaders = step.request?.headers
      ? interpolateStringRecord(step.request.headers, vars, state.generatorCtx)
      : undefined;
    const outboundHeaders = mergeHeadersCaseInsensitive(
      envHeaders,
      defaultHeaders,
      state.runtimeAuthHeaders,
      stepHeaders,
    );

    // Prepare request body
    const canHaveBody = method !== "GET" && method !== "HEAD";
    let fetchBody: string | undefined;
    if (step.request?.body !== undefined) {
      const interpolatedBody = interpolateValue(step.request.body, vars, state.generatorCtx);
      const bodyStr =
        typeof interpolatedBody === "string" ? interpolatedBody : JSON.stringify(interpolatedBody);
      requestBodyForResult = bodyStr;
      if (canHaveBody) {
        fetchBody = bodyStr;
      }
    } else if (
      step.request?.json !== undefined ||
      (canHaveBody && endpoint?.defaultBody !== undefined && endpoint.defaultBody !== null)
    ) {
      const stepJsonInterpolated =
        step.request?.json !== undefined
          ? interpolateValue(step.request.json, vars, state.generatorCtx)
          : undefined;
      const hasDefaultBody =
        endpoint?.defaultBody !== undefined && endpoint.defaultBody !== null;
      const shouldUseDefaultBody =
        hasDefaultBody &&
        (stepJsonInterpolated === undefined || isPlainObject(stepJsonInterpolated));
      const defaultBodyInterpolated = shouldUseDefaultBody
        ? interpolateValue(endpoint?.defaultBody, vars, state.generatorCtx)
        : undefined;

      let mergedJson: unknown;
      if (stepJsonInterpolated !== undefined) {
        if (isPlainObject(stepJsonInterpolated) && isPlainObject(defaultBodyInterpolated)) {
          mergedJson = { ...defaultBodyInterpolated, ...stepJsonInterpolated };
        } else {
          mergedJson = stepJsonInterpolated;
        }
      } else {
        mergedJson = defaultBodyInterpolated;
      }

      requestBodyForResult = mergedJson;
      if (canHaveBody && mergedJson !== undefined) {
        fetchBody = JSON.stringify(mergedJson);
        if (!hasHeaderCaseInsensitive(outboundHeaders, "content-type")) {
          outboundHeaders["Content-Type"] = "application/json";
        }
      }
    }

    // ALWAYS redact request headers (including all runtimeAuth headers) BEFORE calling fetch
    safeRequestHeaders = redactRequestHeadersWithAuth(
      outboundHeaders,
      state.runtimeAuthHeaders,
    );

    if (step.delay_ms && step.delay_ms > 0) {
      await sleep(step.delay_ms);
    }

    const timeoutMs = step.request?.timeout_ms ?? API_V2_DEFAULT_TIMEOUT_MS;
    const maxAttempts = 1 + (step.retries ?? 0);
    const retryDelayMs = step.retry_delay_ms ?? 0;

    let finalResult: ApiStepExecutionResultV2 | null = null;
    let finalCaptured: Record<string, unknown> = {};

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (state.totalHttpRequests >= API_V2_MAX_HTTP_REQUESTS) {
        throw new HardCapExceededError(
          `Exceeded max HTTP requests per run (${API_V2_MAX_HTTP_REQUESTS})`,
        );
      }
      state.totalHttpRequests += 1;
      const attemptStart = Date.now();

      try {
        const response = await state.fetchImpl(resolvedUrl, {
          method,
          headers: outboundHeaders,
          body: fetchBody,
          redirect: step.request?.follow_redirects === false ? "manual" : "follow",
          signal: AbortSignal.timeout(timeoutMs),
        });

        const rawResponseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          rawResponseHeaders[key] = value;
        });
        const safeResponseHeaders = redactHeaders(rawResponseHeaders);

        const responseText = await readResponseTextCapped(response);
        const attemptDurationMs = Date.now() - attemptStart;
        const responseBodyPreview =
          responseText.length > MAX_RESPONSE_BODY_PREVIEW_CHARS
            ? responseText.slice(0, MAX_RESPONSE_BODY_PREVIEW_CHARS)
            : responseText;

        let jsonCache: { ok: boolean; value: unknown; error?: string } | null = null;
        const getParsedJson = () => {
          if (jsonCache) return jsonCache;
          try {
            jsonCache = { ok: true, value: JSON.parse(responseText) as unknown };
          } catch (err) {
            jsonCache = {
              ok: false,
              value: undefined,
              error: err instanceof Error ? err.message : String(err),
            };
          }
          return jsonCache;
        };

        const assertionEval = evaluateStepAssertions({
          step,
          endpoint,
          statusCode: response.status,
          durationMs: attemptDurationMs,
          rawResponseHeaders,
          responseText,
          getParsedJson,
          vars,
          generatorCtx: state.generatorCtx,
        });
        const assertions = assertionEval.assertions;

        const captureEval = evaluateStepCaptures({
          captures: step.captures ?? [],
          statusCode: response.status,
          rawResponseHeaders,
          responseText,
          getParsedJson,
        });

        const allAssertionsPassed = assertions.every((a) => a.passed);
        const hasCaptureErrors = captureEval.errors.length > 0;

        let stepStatus: "passed" | "failed" | "error";
        let stepError: string | undefined;
        if (!allAssertionsPassed) {
          stepStatus = "failed";
          stepError = assertions
            .filter((a) => !a.passed)
            .map((a) => a.message ?? `${a.type} assertion failed`)
            .join("; ");
        } else if (hasCaptureErrors) {
          stepStatus = "error";
          stepError = captureEval.errors.join("; ");
        } else {
          stepStatus = "passed";
        }

        finalResult = {
          stepName: step.name,
          kind: "request",
          dataCaseName,
          endpointId: endpoint?.id,
          method,
          resolvedUrl,
          requestHeaders: safeRequestHeaders,
          requestBody: requestBodyForResult,
          statusCode: response.status,
          responseHeaders: safeResponseHeaders,
          responseBodyPreview,
          durationMs: attemptDurationMs,
          status: stepStatus,
          error: stepError,
          captures: captureEval.captured,
          assertions,
        };
        finalCaptured = captureEval.captured;

        if (
          stepStatus === "passed" ||
          assertionEval.hasNonRetryableError ||
          attempt === maxAttempts - 1
        ) {
          break;
        }
      } catch (err) {
        if (err instanceof HardCapExceededError) {
          throw err;
        }
        const attemptDurationMs = Date.now() - attemptStart;
        const message = err instanceof Error ? err.message : String(err);
        finalResult = {
          stepName: step.name,
          kind: "request",
          dataCaseName,
          endpointId: endpoint?.id,
          method,
          resolvedUrl,
          requestHeaders: safeRequestHeaders,
          requestBody: requestBodyForResult,
          durationMs: attemptDurationMs,
          status: "error",
          error: message,
          captures: {},
          assertions: [],
        };
        finalCaptured = {};
        if (attempt === maxAttempts - 1) {
          break;
        }
      }

      if (retryDelayMs > 0) {
        await sleep(retryDelayMs);
      }
    }

    // Apply captures from final attempt into vars
    for (const [k, v] of Object.entries(finalCaptured)) {
      vars[k] = v;
    }

    const out = finalResult!;
    state.items.push(out);
    return { result: out, capturedVars: finalCaptured };
  } catch (err) {
    if (err instanceof HardCapExceededError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const errorResult: ApiStepExecutionResultV2 = {
      stepName: step.name,
      kind: "request",
      dataCaseName,
      endpointId: endpoint?.id,
      method,
      resolvedUrl,
      requestHeaders: safeRequestHeaders,
      requestBody: requestBodyForResult,
      durationMs: Date.now() - startTime,
      status: "error",
      error: message,
      captures: {},
      assertions: [],
    };
    state.items.push(errorResult);
    return { result: errorResult, capturedVars: {} };
  }
}

async function executeComponentExecution(params: {
  component: ResolvedComponentV2;
  stepName: string;
  recordKind: "include" | "setup" | "teardown";
  inputs?: Record<string, unknown>;
  vars: Record<string, unknown>;
  depth: number;
  activeStack: readonly ActiveComponentEntry[];
  state: RunnerRuntimeState;
  dataCaseName: string | undefined;
}): Promise<{ ok: boolean; status: "passed" | "failed" | "error"; error?: string; capturedVars: Record<string, unknown> }> {
  const { component, stepName, recordKind, inputs, vars, depth, activeStack, state, dataCaseName } =
    params;
  const startTime = Date.now();
  const compKey = component.lineageId || component.id || component.name;

  if (activeStack.some((e) => e.key === compKey)) {
    const chain = [...activeStack.map((e) => e.label), component.name].join(" -> ");
    const msg = `Cyclic component include detected: ${chain}`;
    state.items.push({
      stepName,
      kind: recordKind,
      dataCaseName,
      durationMs: Date.now() - startTime,
      status: "error",
      error: msg,
      captures: {},
      assertions: [],
    });
    return { ok: false, status: "error", error: msg, capturedVars: {} };
  }

  const nextDepth = depth + 1;
  if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
    const msg = `Control-flow / component nesting depth exceeds max ${API_V2_MAX_NESTING_DEPTH} at "${component.name}"`;
    state.items.push({
      stepName,
      kind: recordKind,
      dataCaseName,
      durationMs: Date.now() - startTime,
      status: "error",
      error: msg,
      captures: {},
      assertions: [],
    });
    return { ok: false, status: "error", error: msg, capturedVars: {} };
  }

  const interpolatedInputs: Record<string, unknown> = {};
  if (inputs) {
    try {
      for (const [k, v] of Object.entries(inputs)) {
        if (FORBIDDEN_VAR_KEYS.has(k)) {
          throw new Error(`Forbidden input variable name: ${k}`);
        }
        interpolatedInputs[k] = interpolateValue(v, vars, state.generatorCtx);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.items.push({
        stepName,
        kind: recordKind,
        dataCaseName,
        durationMs: Date.now() - startTime,
        status: "error",
        error: msg,
        captures: {},
        assertions: [],
      });
      return { ok: false, status: "error", error: msg, capturedVars: {} };
    }
  }

  // Apply explicit include inputs first so component variables can reference passed inputs,
  // while never letting component default variables overwrite explicitly passed inputs.
  const compVars: Record<string, unknown> = {
    ...vars,
    ...interpolatedInputs,
  };
  if (component.document.variables) {
    const remainingCompVars: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(component.document.variables)) {
      if (!Object.prototype.hasOwnProperty.call(interpolatedInputs, k)) {
        remainingCompVars[k] = v;
      }
    }
    try {
      evaluateVariablesInOrder(compVars, remainingCompVars, state.generatorCtx);
    } catch (err) {
      const errMsg = `Component "${component.name}" variable evaluation error: ${err instanceof Error ? err.message : String(err)}`;
      state.items.push({
        stepName,
        kind: recordKind,
        dataCaseName,
        durationMs: Date.now() - startTime,
        status: "error",
        error: errMsg,
        captures: {},
        assertions: [],
      });
      return { ok: false, status: "error", error: errMsg, capturedVars: {} };
    }
  }
  const capturedFromComponent: Record<string, unknown> = {};
  const nextStack = [...activeStack, { key: compKey, label: component.name }];

  let compStatus: "passed" | "failed" | "error" = "passed";
  let compError: string | undefined;
  let hardCapHit = false;
  let teardownHardCapError: HardCapExceededError | null = null;

  try {
    // Component setup_refs
    for (const setupRef of component.document.setup_refs ?? []) {
      const setupComp = resolveComponent(
        setupRef,
        undefined,
        state.componentsByLineageId,
        state.componentsByName,
      );
      if (!setupComp) {
        compStatus = "error";
        compError = `Setup component not found: ${setupRef}`;
        break;
      }
      const setupRes = await executeComponentExecution({
        component: setupComp,
        stepName: setupComp.name,
        recordKind: "setup",
        vars: compVars,
        depth: nextDepth,
        activeStack: nextStack,
        state,
        dataCaseName,
      });
      Object.assign(capturedFromComponent, setupRes.capturedVars);
      if (!setupRes.ok) {
        compStatus = setupRes.status;
        compError = setupRes.error;
        break;
      }
    }

    // Component main steps
    if (compStatus === "passed") {
      const stepsRes = await executeStepList({
        steps: component.document.steps,
        vars: compVars,
        depth: nextDepth,
        activeStack: nextStack,
        state,
        dataCaseName,
        capturedAccumulator: capturedFromComponent,
      });
      if (!stepsRes.ok) {
        compStatus = stepsRes.status;
        compError = stepsRes.error;
      }
    }
  } catch (err) {
    if (err instanceof HardCapExceededError) {
      hardCapHit = true;
      throw err;
    }
    compStatus = "error";
    compError = err instanceof Error ? err.message : String(err);
  } finally {
    // Merge captured variables back into parent vars even on partial failure
    for (const [k, v] of Object.entries(capturedFromComponent)) {
      vars[k] = v;
    }
    if (!hardCapHit && (component.document.teardown_refs?.length ?? 0) > 0) {
      for (const teardownRef of component.document.teardown_refs ?? []) {
        const tdComp = resolveComponent(
          teardownRef,
          undefined,
          state.componentsByLineageId,
          state.componentsByName,
        );
        if (!tdComp) {
          if (compStatus === "passed") {
            compStatus = "error";
            compError = `Teardown component not found: ${teardownRef}`;
          }
          continue;
        }
        try {
          const tdRes = await executeComponentExecution({
            component: tdComp,
            stepName: tdComp.name,
            recordKind: "teardown",
            vars: compVars,
            depth: nextDepth,
            activeStack: nextStack,
            state,
            dataCaseName,
          });
          Object.assign(capturedFromComponent, tdRes.capturedVars);
          for (const [k, v] of Object.entries(tdRes.capturedVars)) {
            vars[k] = v;
          }
          if (!tdRes.ok && compStatus === "passed") {
            compStatus = tdRes.status;
            compError = tdRes.error;
          }
        } catch (err) {
          if (err instanceof HardCapExceededError) {
            teardownHardCapError = err;
            break;
          }
          if (compStatus === "passed") {
            compStatus = "error";
            compError = err instanceof Error ? err.message : String(err);
          }
        }
      }
    }
  }

  if (teardownHardCapError) {
    throw teardownHardCapError;
  }

  state.items.push({
    stepName,
    kind: recordKind,
    dataCaseName,
    durationMs: Date.now() - startTime,
    status: compStatus,
    error: compError,
    captures: capturedFromComponent,
    assertions: [],
  });

  return {
    ok: compStatus === "passed",
    status: compStatus,
    error: compError,
    capturedVars: capturedFromComponent,
  };
}

async function executeIncludeStep(
  step: ApiIncludeStepV2,
  vars: Record<string, unknown>,
  depth: number,
  activeStack: readonly ActiveComponentEntry[],
  state: RunnerRuntimeState,
  dataCaseName: string | undefined,
  capturedAccumulator: Record<string, unknown>,
): Promise<{ ok: boolean; status: "passed" | "failed" | "error"; error?: string }> {
  const comp = resolveComponent(
    step.component_ref,
    step.component_lineage_id,
    state.componentsByLineageId,
    state.componentsByName,
  );
  if (!comp) {
    const msg = `Referenced component not found: ${step.component_lineage_id ?? step.component_ref}`;
    state.items.push({
      stepName: step.name,
      kind: "include",
      dataCaseName,
      durationMs: 0,
      status: "error",
      error: msg,
      captures: {},
      assertions: [],
    });
    return { ok: false, status: "error", error: msg };
  }

  const res = await executeComponentExecution({
    component: comp,
    stepName: step.name,
    recordKind: "include",
    inputs: step.inputs,
    vars,
    depth,
    activeStack,
    state,
    dataCaseName,
  });
  Object.assign(capturedAccumulator, res.capturedVars);
  return { ok: res.ok, status: res.status, error: res.error };
}

async function executeStepList(params: {
  steps: readonly ApiStepV2[];
  vars: Record<string, unknown>;
  depth: number;
  activeStack: readonly ActiveComponentEntry[];
  state: RunnerRuntimeState;
  dataCaseName: string | undefined;
  capturedAccumulator: Record<string, unknown>;
}): Promise<{ ok: boolean; status: "passed" | "failed" | "error"; error?: string }> {
  const { steps, vars, depth, activeStack, state, dataCaseName, capturedAccumulator } = params;
  let overallStatus: "passed" | "failed" | "error" = "passed";
  let firstError: string | undefined;

  for (const step of steps) {
    if (step.kind === "request") {
      const { result, capturedVars } = await executeRequestStep(step, vars, state, dataCaseName);
      Object.assign(capturedAccumulator, capturedVars);
      if (result.status !== "passed") {
        if (result.status === "error" || overallStatus === "passed") {
          overallStatus = result.status === "error" ? "error" : "failed";
        }
        if (!firstError) firstError = result.error;
        if (!step.continue_on_failure) {
          return { ok: false, status: overallStatus, error: firstError };
        }
      }
    } else if (step.kind === "include") {
      const res = await executeIncludeStep(
        step,
        vars,
        depth,
        activeStack,
        state,
        dataCaseName,
        capturedAccumulator,
      );
      if (!res.ok) {
        if (res.status === "error" || overallStatus === "passed") {
          overallStatus = res.status;
        }
        if (!firstError) firstError = res.error;
        if (!step.continue_on_failure) {
          return { ok: false, status: overallStatus, error: firstError };
        }
      }
    } else if (step.kind === "if") {
      const startTime = Date.now();
      const nextDepth = depth + 1;
      if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
        const msg = `Control-flow nesting depth exceeds max ${API_V2_MAX_NESTING_DEPTH} at if step "${step.name}"`;
        state.items.push({
          stepName: step.name,
          kind: "if",
          dataCaseName,
          durationMs: Date.now() - startTime,
          status: "error",
          error: msg,
          captures: {},
          assertions: [],
        });
        return { ok: false, status: "error", error: msg };
      }

      let conditionResult: boolean;
      try {
        conditionResult = evaluateCondition(step.condition, vars);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        state.items.push({
          stepName: step.name,
          kind: "if",
          dataCaseName,
          durationMs: Date.now() - startTime,
          status: "error",
          error: msg,
          captures: {},
          assertions: [],
        });
        return { ok: false, status: "error", error: msg };
      }

      const branchSteps = conditionResult ? step.then : (step.else ?? []);
      if (branchSteps.length === 0) {
        state.items.push({
          stepName: step.name,
          kind: "if",
          dataCaseName,
          durationMs: Date.now() - startTime,
          status: "skipped",
          captures: {},
          assertions: [],
        });
        continue;
      }

      const branchRes = await executeStepList({
        steps: branchSteps,
        vars,
        depth: nextDepth,
        activeStack,
        state,
        dataCaseName,
        capturedAccumulator,
      });

      state.items.push({
        stepName: step.name,
        kind: "if",
        dataCaseName,
        durationMs: Date.now() - startTime,
        status: branchRes.status,
        error: branchRes.error,
        captures: {},
        assertions: [],
      });

      if (!branchRes.ok) {
        return { ok: false, status: branchRes.status, error: branchRes.error };
      }
    } else if (step.kind === "foreach") {
      const startTime = Date.now();
      const nextDepth = depth + 1;
      if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
        const msg = `Control-flow nesting depth exceeds max ${API_V2_MAX_NESTING_DEPTH} at foreach step "${step.name}"`;
        state.items.push({
          stepName: step.name,
          kind: "foreach",
          dataCaseName,
          durationMs: Date.now() - startTime,
          status: "error",
          error: msg,
          captures: {},
          assertions: [],
        });
        return { ok: false, status: "error", error: msg };
      }

      let resolvedItems: unknown;
      try {
        if (Array.isArray(step.items)) {
          resolvedItems = interpolateValue(step.items, vars, state.generatorCtx);
        } else if (step.items.includes("${")) {
          resolvedItems = interpolateValue(step.items, vars, state.generatorCtx);
        } else {
          const found = resolveVariablePath(step.items, vars);
          if (!found.found) {
            throw new Error(`Missing foreach items variable: ${step.items}`);
          }
          resolvedItems = found.value;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        state.items.push({
          stepName: step.name,
          kind: "foreach",
          dataCaseName,
          durationMs: Date.now() - startTime,
          status: "error",
          error: msg,
          captures: {},
          assertions: [],
        });
        return { ok: false, status: "error", error: msg };
      }

      if (!Array.isArray(resolvedItems)) {
        const msg = `foreach step "${step.name}" items must resolve to an array`;
        state.items.push({
          stepName: step.name,
          kind: "foreach",
          dataCaseName,
          durationMs: Date.now() - startTime,
          status: "error",
          error: msg,
          captures: {},
          assertions: [],
        });
        return { ok: false, status: "error", error: msg };
      }

      if (resolvedItems.length > API_V2_MAX_FOREACH_ITEMS) {
        const msg = `foreach step "${step.name}" has ${resolvedItems.length} items, exceeding max ${API_V2_MAX_FOREACH_ITEMS}`;
        state.items.push({
          stepName: step.name,
          kind: "foreach",
          dataCaseName,
          durationMs: Date.now() - startTime,
          status: "error",
          error: msg,
          captures: {},
          assertions: [],
        });
        return { ok: false, status: "error", error: msg };
      }

      const hadPrevItem = Object.prototype.hasOwnProperty.call(vars, step.item_var);
      const prevItemVal = vars[step.item_var];
      const hadPrevIdx = step.index_var
        ? Object.prototype.hasOwnProperty.call(vars, step.index_var)
        : false;
      const prevIdxVal = step.index_var ? vars[step.index_var] : undefined;

      let loopStatus: "passed" | "failed" | "error" = "passed";
      let loopError: string | undefined;

      try {
        for (let idx = 0; idx < resolvedItems.length; idx += 1) {
          vars[step.item_var] = resolvedItems[idx];
          if (step.index_var) {
            vars[step.index_var] = idx;
          }

          const iterRes = await executeStepList({
            steps: step.steps,
            vars,
            depth: nextDepth,
            activeStack,
            state,
            dataCaseName,
            capturedAccumulator,
          });
          if (!iterRes.ok) {
            loopStatus = iterRes.status;
            loopError = iterRes.error;
            break;
          }
        }
      } finally {
        if (hadPrevItem) vars[step.item_var] = prevItemVal;
        else delete vars[step.item_var];
        if (step.index_var) {
          if (hadPrevIdx) vars[step.index_var] = prevIdxVal;
          else delete vars[step.index_var];
        }
      }

      state.items.push({
        stepName: step.name,
        kind: "foreach",
        dataCaseName,
        durationMs: Date.now() - startTime,
        status: loopStatus,
        error: loopError,
        captures: {},
        assertions: [],
      });

      if (loopStatus !== "passed") {
        return { ok: false, status: loopStatus, error: loopError };
      }
    }
  }

  return { ok: overallStatus === "passed", status: overallStatus, error: firstError };
}

// ============================================================================
// Exported Component Refs Runner (for Suite before_all / after_all)
// ============================================================================

export async function runComponentRefsV2(
  input: RunComponentRefsV2Input,
): Promise<RunComponentRefsV2Result> {
  const startedAt = Date.now();
  const normalizedBaseUrl = validateTargetBaseUrl(input.baseUrl);
  const baseUrlOrigin = new URL(normalizedBaseUrl).origin;
  const runtimeAuthHeaders = buildRuntimeAuthHeaders(input.runtimeAuth);
  const runtimeAuthVariables = buildRuntimeAuthVariables(input.runtimeAuth);
  const runtimeAuthVarKeys = new Set(Object.keys(runtimeAuthVariables));
  const runtimeSecretLiterals = collectRuntimeSecretLiterals(input.runtimeAuth);

  const componentsByLineageId = input.componentsByLineageId ?? {};
  const componentsByName = input.componentsByName ?? {};

  for (const ref of input.componentRefs) {
    const preflightErr = validateComponentRefPreflight(
      ref,
      undefined,
      0,
      [],
      componentsByLineageId,
      componentsByName,
    );
    if (preflightErr) {
      return {
        status: "error",
        items: [],
        variables: { ...input.variables },
        totalHttpRequests: 0,
        durationMs: Date.now() - startedAt,
        error: preflightErr,
      };
    }
  }

  const state: RunnerRuntimeState = {
    normalizedBaseUrl,
    baseUrlOrigin,
    envHeaders: input.envHeaders,
    runtimeAuthHeaders,
    endpointsById: input.endpointsById ?? {},
    endpointsByKey: input.endpointsByKey ?? {},
    componentsByLineageId,
    componentsByName,
    generatorCtx: input.generatorCtx,
    fetchImpl: input.fetchImpl ?? globalThis.fetch,
    totalHttpRequests: 0,
    items: [],
  };

  const workingVars: Record<string, unknown> = {
    ...input.variables,
    ...runtimeAuthVariables,
  };
  let overallStatus: "passed" | "failed" | "error" = "passed";
  let overallError: string | undefined;

  try {
    for (const ref of input.componentRefs) {
      const comp = resolveComponent(ref, undefined, componentsByLineageId, componentsByName);
      if (!comp) {
        overallStatus = "error";
        overallError = `Referenced component not found: ${ref}`;
        break;
      }
      const res = await executeComponentExecution({
        component: comp,
        stepName: comp.name,
        recordKind: input.phase,
        vars: workingVars,
        depth: 0,
        activeStack: [],
        state,
        dataCaseName: input.dataCaseName,
      });
      if (!res.ok) {
        if (res.status === "error" || overallStatus === "passed") {
          overallStatus = res.status;
        }
        if (!overallError) {
          overallError = res.error;
        }
        if (input.phase === "setup") break;
      }
    }
  } catch (err) {
    overallStatus = "error";
    overallError = err instanceof Error ? err.message : String(err);
  }

  return {
    status: overallStatus,
    items: redactStepItemsWithSecrets(state.items, runtimeSecretLiterals),
    variables: redactRuntimeAuthVariableSnapshot(
      workingVars,
      runtimeAuthVarKeys,
      runtimeSecretLiterals,
    ),
    totalHttpRequests: state.totalHttpRequests,
    durationMs: Date.now() - startedAt,
    error: overallError ? redactSensitiveText(overallError, runtimeSecretLiterals) : undefined,
  };
}

// ============================================================================
// Main Scenario Runner
// ============================================================================

interface ResolvedRunCase {
  name: string;
  variables: Record<string, unknown>;
}

function resolveDataCases(input: RunApiScenarioV2Input): {
  ok: true;
  cases: ResolvedRunCase[];
  continueOnFailure: boolean;
} | {
  ok: false;
  error: string;
} {
  const doc = input.document;
  const datasetsById = input.datasetsById ?? {};
  const datasetsByName = input.datasetsByName ?? {};

  if (doc.dataset_id || doc.dataset_ref) {
    const dataset =
      (doc.dataset_id && Object.prototype.hasOwnProperty.call(datasetsById, doc.dataset_id)
        ? datasetsById[doc.dataset_id]
        : undefined) ??
      (doc.dataset_ref && Object.prototype.hasOwnProperty.call(datasetsById, doc.dataset_ref)
        ? datasetsById[doc.dataset_ref]
        : undefined) ??
      (doc.dataset_ref && Object.prototype.hasOwnProperty.call(datasetsByName, doc.dataset_ref)
        ? datasetsByName[doc.dataset_ref]
        : undefined);

    if (!dataset) {
      return {
        ok: false,
        error: `Dataset not found: ${doc.dataset_id ?? doc.dataset_ref}`,
      };
    }
    const enabledRows = dataset.rows.filter((row) => row.enabled === true);
    if (enabledRows.length === 0) {
      return {
        ok: false,
        error: `Dataset "${dataset.name}" has 0 enabled rows`,
      };
    }

    const wantedTags = new Set(
      (doc.dataset_row_tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
    );
    const wantedNames = new Set(
      (doc.dataset_row_names ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean),
    );

    let filteredRows = enabledRows;
    if (wantedTags.size > 0) {
      filteredRows = filteredRows.filter((row) =>
        (row.tags ?? []).some((tag) => wantedTags.has(tag.trim().toLowerCase())),
      );
    }
    if (wantedNames.size > 0) {
      filteredRows = filteredRows.filter((row) =>
        wantedNames.has(row.name.trim().toLowerCase()),
      );
    }

    if (filteredRows.length === 0) {
      const filterDesc: string[] = [];
      if (wantedTags.size > 0) {
        filterDesc.push(`标签 dataset_row_tags=[${doc.dataset_row_tags!.join(", ")}]`);
      }
      if (wantedNames.size > 0) {
        filterDesc.push(`名称 dataset_row_names=[${doc.dataset_row_names!.join(", ")}]`);
      }
      return {
        ok: false,
        error: `数据集 "${dataset.name}" 中没有匹配筛选条件（${filterDesc.join(" 且 ")}）的启用数据行`,
      };
    }

    return {
      ok: true,
      cases: filteredRows.map((row) => ({ name: row.name, variables: row.variables })),
      continueOnFailure: doc.data_driven?.continue_on_failure ?? true,
    };
  }

  if (doc.data_driven?.cases && doc.data_driven.cases.length > 0) {
    const enabledCases = doc.data_driven.cases.filter((c) => c.enabled !== false);
    if (enabledCases.length === 0) {
      return { ok: false, error: "data_driven has 0 enabled cases" };
    }
    return {
      ok: true,
      cases: enabledCases.map((c) => ({ name: c.name, variables: c.variables })),
      continueOnFailure: doc.data_driven.continue_on_failure ?? true,
    };
  }

  return {
    ok: true,
    cases: [{ name: "default", variables: {} }],
    continueOnFailure: true,
  };
}

export async function runApiScenarioV2(
  input: RunApiScenarioV2Input,
): Promise<ApiScenarioRunExecutionResult> {
  const startedAt = Date.now();
  const normalizedBaseUrl = validateTargetBaseUrl(input.baseUrl);
  const baseUrlOrigin = new URL(normalizedBaseUrl).origin;
  const runtimeAuthHeaders = buildRuntimeAuthHeaders(input.runtimeAuth);
  const runtimeAuthVariables = buildRuntimeAuthVariables(input.runtimeAuth);
  const runtimeAuthVarKeys = new Set(Object.keys(runtimeAuthVariables));
  const runtimeSecretLiterals = collectRuntimeSecretLiterals(input.runtimeAuth);

  const componentsByLineageId = input.componentsByLineageId ?? {};
  const componentsByName = input.componentsByName ?? {};
  const beforeAllRefs = input.beforeAllComponentRefs ?? [];
  const afterAllRefs = input.afterAllComponentRefs ?? [];

  // 1. Pre-flight static validation of component graph (cycles & nesting > 3) BEFORE any HTTP call
  const preflightErr = validateScenarioGraphPreflight(
    input.document,
    beforeAllRefs,
    afterAllRefs,
    componentsByLineageId,
    componentsByName,
  );
  if (preflightErr) {
    return {
      status: "error",
      passedCases: 0,
      failedCases: 0,
      passedSteps: 0,
      failedSteps: 0,
      totalHttpRequests: 0,
      durationMs: Date.now() - startedAt,
      items: [],
      dataCases: [],
      finalVariables: {},
      error: preflightErr,
    };
  }

  // 2. Resolve data cases BEFORE issuing any HTTP request
  const casesResolution = resolveDataCases(input);
  if (!casesResolution.ok) {
    return {
      status: "error",
      passedCases: 0,
      failedCases: 0,
      passedSteps: 0,
      failedSteps: 0,
      totalHttpRequests: 0,
      durationMs: Date.now() - startedAt,
      items: [],
      dataCases: [],
      finalVariables: {},
      error: casesResolution.error,
    };
  }

  const state: RunnerRuntimeState = {
    normalizedBaseUrl,
    baseUrlOrigin,
    envHeaders: input.envHeaders,
    runtimeAuthHeaders,
    endpointsById: input.endpointsById ?? {},
    endpointsByKey: input.endpointsByKey ?? {},
    componentsByLineageId,
    componentsByName,
    generatorCtx: input.generatorCtx,
    fetchImpl: input.fetchImpl ?? globalThis.fetch,
    totalHttpRequests: 0,
    items: [],
  };

  const dataCasesResults: ApiDataCaseResultV2[] = [];
  const sharedBeforeAllVars: Record<string, unknown> = {
    ...(input.envVariables ?? {}),
    ...runtimeAuthVariables,
  };
  let finalVariables: Record<string, unknown> = { ...sharedBeforeAllVars };
  let topLevelError: string | undefined;
  let hardCapAborted = false;
  let beforeAllFailed = false;
  let afterAllStatus: "passed" | "failed" | "error" = "passed";

  try {
    // Optional Suite before_all components
    for (const ref of beforeAllRefs) {
      const comp = resolveComponent(ref, undefined, componentsByLineageId, componentsByName)!;
      const res = await executeComponentExecution({
        component: comp,
        stepName: comp.name,
        recordKind: "setup",
        vars: sharedBeforeAllVars,
        depth: 0,
        activeStack: [],
        state,
        dataCaseName: "__before_all__",
      });
      if (!res.ok) {
        beforeAllFailed = true;
        topLevelError = res.error ?? `before_all component "${comp.name}" failed`;
        break;
      }
    }

    // Run each data case
    if (!beforeAllFailed) {
      for (const dataCase of casesResolution.cases) {
        const caseStart = Date.now();
        const itemsStartIndex = state.items.length;
        const caseVars: Record<string, unknown> = { ...sharedBeforeAllVars };
        const capturedAccumulator: Record<string, unknown> = {};

        let caseStatus: "passed" | "failed" | "error" = "passed";
        let caseError: string | undefined;
        let caseHardCapHit = false;

        try {
          // Single-pass ordered evaluation of scenario variables & dataset row variables
          // (supports ${timestamp()}, ${uuid()}, ${sha256(concat(...))}, etc.)
          evaluateVariablesInOrder(caseVars, input.document.variables, state.generatorCtx);
          evaluateVariablesInOrder(caseVars, dataCase.variables, state.generatorCtx);

          // setup_refs
          for (const setupRef of input.document.setup_refs ?? []) {
            const comp = resolveComponent(
              setupRef,
              undefined,
              componentsByLineageId,
              componentsByName,
            )!;
            const setupRes = await executeComponentExecution({
              component: comp,
              stepName: comp.name,
              recordKind: "setup",
              vars: caseVars,
              depth: 0,
              activeStack: [],
              state,
              dataCaseName: dataCase.name,
            });
            if (!setupRes.ok) {
              caseStatus = setupRes.status;
              caseError = setupRes.error;
              break;
            }
          }

          // main steps
          if (caseStatus === "passed") {
            const mainRes = await executeStepList({
              steps: input.document.steps,
              vars: caseVars,
              depth: 0,
              activeStack: [],
              state,
              dataCaseName: dataCase.name,
              capturedAccumulator,
            });
            if (!mainRes.ok) {
              caseStatus = mainRes.status;
              caseError = mainRes.error;
            }
          }
        } catch (err) {
          if (err instanceof HardCapExceededError) {
            caseHardCapHit = true;
            hardCapAborted = true;
            caseStatus = "error";
            caseError = err.message;
            topLevelError = err.message;
          } else {
            caseStatus = "error";
            caseError = err instanceof Error ? err.message : String(err);
          }
        } finally {
          // ALWAYS execute teardown_refs even when setup or main steps failed (unless 500 cap aborted run)
          if (!caseHardCapHit && (input.document.teardown_refs?.length ?? 0) > 0) {
            for (const teardownRef of input.document.teardown_refs ?? []) {
              const comp = resolveComponent(
                teardownRef,
                undefined,
                componentsByLineageId,
                componentsByName,
              )!;
              try {
                const tdRes = await executeComponentExecution({
                  component: comp,
                  stepName: comp.name,
                  recordKind: "teardown",
                  vars: caseVars,
                  depth: 0,
                  activeStack: [],
                  state,
                  dataCaseName: dataCase.name,
                });
                if (!tdRes.ok && caseStatus === "passed") {
                  caseStatus = tdRes.status;
                  caseError = tdRes.error;
                }
              } catch (err) {
                if (err instanceof HardCapExceededError) {
                  hardCapAborted = true;
                  caseStatus = "error";
                  caseError = err.message;
                  topLevelError = err.message;
                  break;
                }
                if (caseStatus === "passed") {
                  caseStatus = "error";
                  caseError = err instanceof Error ? err.message : String(err);
                }
              }
            }
          }
        }

        const caseItems = state.items.slice(itemsStartIndex);
        const casePassedSteps = caseItems.filter((i) => i.status === "passed").length;
        const caseFailedSteps = caseItems.filter(
          (i) => i.status === "failed" || i.status === "error",
        ).length;

        finalVariables = { ...caseVars };

        dataCasesResults.push({
          name: dataCase.name,
          status: caseStatus,
          durationMs: Date.now() - caseStart,
          passedSteps: casePassedSteps,
          failedSteps: caseFailedSteps,
          variablesSnapshot: redactRuntimeAuthVariableSnapshot(
            caseVars,
            runtimeAuthVarKeys,
            runtimeSecretLiterals,
          ),
          error: caseError ? redactSensitiveText(caseError, runtimeSecretLiterals) : undefined,
        });

        if (hardCapAborted) {
          break;
        }
        if (caseStatus !== "passed" && !casesResolution.continueOnFailure) {
          break;
        }
      }
    }
  } catch (err) {
    if (err instanceof HardCapExceededError) {
      hardCapAborted = true;
    }
    topLevelError = err instanceof Error ? err.message : String(err);
  } finally {
    // Optional Suite after_all components (run unless 500 HTTP cap aborted the run)
    if (!hardCapAborted && afterAllRefs.length > 0) {
      for (const ref of afterAllRefs) {
        const comp = resolveComponent(ref, undefined, componentsByLineageId, componentsByName)!;
        try {
          const res = await executeComponentExecution({
            component: comp,
            stepName: comp.name,
            recordKind: "teardown",
            vars: finalVariables,
            depth: 0,
            activeStack: [],
            state,
            dataCaseName: "__after_all__",
          });
          if (!res.ok) {
            if (res.status === "error" || afterAllStatus === "passed") {
              afterAllStatus = res.status;
            }
            if (!topLevelError) topLevelError = res.error;
          }
        } catch (err) {
          afterAllStatus = "error";
          if (!topLevelError) {
            topLevelError = err instanceof Error ? err.message : String(err);
          }
          if (err instanceof HardCapExceededError) {
            break;
          }
        }
      }
    }
  }

  const passedCases = dataCasesResults.filter((c) => c.status === "passed").length;
  const failedCases = dataCasesResults.filter((c) => c.status !== "passed").length;
  const passedSteps = state.items.filter((i) => i.status === "passed").length;
  const failedSteps = state.items.filter(
    (i) => i.status === "failed" || i.status === "error",
  ).length;

  let overallStatus: "passed" | "failed" | "error" = "passed";
  if (
    hardCapAborted ||
    beforeAllFailed ||
    afterAllStatus === "error" ||
    dataCasesResults.some((c) => c.status === "error") ||
    state.items.some((i) => i.status === "error")
  ) {
    overallStatus = "error";
  } else if (failedCases > 0 || afterAllStatus === "failed" || failedSteps > 0) {
    overallStatus = "failed";
  }

  const derivedError =
    topLevelError ??
    dataCasesResults.find((c) => c.error)?.error ??
    state.items.find((i) => i.error)?.error;

  return {
    status: overallStatus,
    passedCases,
    failedCases,
    passedSteps,
    failedSteps,
    totalHttpRequests: state.totalHttpRequests,
    durationMs: Date.now() - startedAt,
    items: redactStepItemsWithSecrets(state.items, runtimeSecretLiterals),
    dataCases: dataCasesResults,
    finalVariables: redactRuntimeAuthVariableSnapshot(
      finalVariables,
      runtimeAuthVarKeys,
      runtimeSecretLiterals,
    ),
    error:
      overallStatus === "passed"
        ? undefined
        : derivedError
          ? redactSensitiveText(derivedError, runtimeSecretLiterals)
          : undefined,
  };
}
