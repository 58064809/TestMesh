import { createHash } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

export { validateTargetBaseUrl } from "../openapi.js";

export const API_V2_YAML_FORMAT = "testmesh-api/v2" as const;
export const API_V2_MAX_YAML_BYTES = 512 * 1024;
export const API_V2_MAX_NESTING_DEPTH = 3;
export const API_V2_MAX_HTTP_REQUESTS = 500;
export const API_V2_MAX_FOREACH_ITEMS = 100;
export const API_V2_DEFAULT_TIMEOUT_MS = 15_000;
export const API_V2_MAX_TIMEOUT_MS = 120_000;
export const REDACTED_PLACEHOLDER = "***REDACTED***";

export const VALID_VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_VAR_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export const ValidVarNameSchema = z
  .string()
  .regex(
    VALID_VAR_NAME_REGEX,
    "变量名必须匹配标识符规范 ^[A-Za-z_][A-Za-z0-9_]*$",
  )
  .refine(
    (value) => !FORBIDDEN_VAR_NAMES.has(value),
    "变量名不能使用保留标识符（__proto__ / constructor / prototype）",
  );

function hasNoForbiddenOwnKeys(val: unknown): boolean {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_VAR_NAMES.has(key)) return false;
  }
  return true;
}

const SafeUnknownVarRecordSchema = z
  .custom<Record<string, unknown>>(
    hasNoForbiddenOwnKeys,
    "变量对象不合法或包含保留标识符（__proto__ / constructor / prototype）",
  )
  .pipe(z.record(ValidVarNameSchema, z.unknown()));

const SafeNonEmptyStringVarRecordSchema = z
  .custom<Record<string, string>>(
    hasNoForbiddenOwnKeys,
    "变量对象不合法或包含保留标识符（__proto__ / constructor / prototype）",
  )
  .pipe(z.record(ValidVarNameSchema, z.string().min(1, "临时变量值不能为空")));

export const RelativePathSchema = z
  .string()
  .min(1, "请求路径不能为空")
  .refine(
    (value) =>
      value.startsWith("/") &&
      !value.startsWith("//") &&
      !value.includes("://") &&
      !value.includes("\\") &&
      !/[\r\n]/.test(value),
    {
      message:
        "请求路径必须是相对路径（必须以单个 / 开头，且不能包含 // 前缀、://、反斜杠或换行符）",
    },
  );

export const ApiHttpMethodSchema = z.enum([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
export type ApiHttpMethod = z.infer<typeof ApiHttpMethodSchema>;

export const ApiAssetKindSchema = z.enum(["testcase", "component"]);
export type ApiAssetKind = z.infer<typeof ApiAssetKindSchema>;

export const ApiRunModeSchema = z.enum(["debug", "regression"]);
export type ApiRunMode = z.infer<typeof ApiRunModeSchema>;

export const ApiScenarioStatusSchema = z.enum(["draft", "approved", "superseded"]);
export type ApiScenarioStatus = z.infer<typeof ApiScenarioStatusSchema>;

export const ApiCaptureV2Schema = z.object({
  name: ValidVarNameSchema,
  type: z.enum(["jsonpath", "regex", "header", "body", "status"]),
  expression: z.string().optional(),
  default_value: z.unknown().optional(),
});
export type ApiCaptureV2 = z.infer<typeof ApiCaptureV2Schema>;

export const ApiAssertionV2Schema = z.object({
  type: z.enum([
    "status",
    "jsonpath",
    "regex",
    "header",
    "body",
    "duration",
    "json_schema",
  ]),
  expression: z.string().optional(),
  operator: z
    .enum([
      "==",
      "!=",
      ">",
      ">=",
      "<",
      "<=",
      "contains",
      "not_contains",
      "matches",
      "exists",
      "not_exists",
      "in",
      "not_in",
    ])
    .optional(),
  expected: z.unknown().optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  message: z.string().optional(),
});
export type ApiAssertionV2 = z.infer<typeof ApiAssertionV2Schema>;

export const ApiRequestConfigV2Schema = z.object({
  method: ApiHttpMethodSchema.optional(),
  path: RelativePathSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  query: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
  json: z.unknown().optional(),
  body: z.string().optional(),
  timeout_ms: z.number().int().min(1).max(API_V2_MAX_TIMEOUT_MS).optional(),
  follow_redirects: z.boolean().optional(),
});
export type ApiRequestConfigV2 = z.infer<typeof ApiRequestConfigV2Schema>;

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

const StatusCodeSchema = z.number().int().min(100).max(599);

const ApiRequestStepBaseSchema = z.object({
  kind: z.literal("request"),
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "步骤名称不能为空"),
  endpoint_ref: z.string().trim().min(1).optional(),
  endpoint_id: z.string().trim().min(1).optional(),
  request: ApiRequestConfigV2Schema.optional(),
  expected_status: z
    .union([StatusCodeSchema, z.array(StatusCodeSchema).min(1)])
    .optional(),
  captures: z.array(ApiCaptureV2Schema).optional(),
  assertions: z.array(ApiAssertionV2Schema).optional(),
  retries: z.number().int().min(0).max(5).optional(),
  retry_delay_ms: z.number().int().min(0).max(10_000).optional(),
  delay_ms: z.number().int().min(0).max(30_000).optional(),
  continue_on_failure: z.boolean().optional(),
});

const ApiIncludeStepBaseSchema = z.object({
  kind: z.literal("include"),
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "步骤名称不能为空"),
  component_ref: z.string().trim().min(1, "component_ref 不能为空"),
  component_lineage_id: z.string().trim().min(1).optional(),
  inputs: z.record(ValidVarNameSchema, z.unknown()).optional(),
  continue_on_failure: z.boolean().optional(),
});

const ApiIfStepBaseSchema = z.object({
  kind: z.literal("if"),
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "步骤名称不能为空"),
  condition: z.string().trim().min(1, "if 条件表达式不能为空"),
  then: z.array(z.lazy(() => ApiStepV2Schema)).min(1, "if.then 至少包含一个步骤"),
  else: z.array(z.lazy(() => ApiStepV2Schema)).optional(),
});

const ApiForeachStepBaseSchema = z.object({
  kind: z.literal("foreach"),
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "步骤名称不能为空"),
  items: z.union([
    z.string().trim().min(1),
    z.array(z.unknown()).max(API_V2_MAX_FOREACH_ITEMS),
  ]),
  item_var: ValidVarNameSchema,
  index_var: ValidVarNameSchema.optional(),
  steps: z
    .array(z.lazy(() => ApiStepV2Schema))
    .min(1, "foreach.steps 至少包含一个步骤"),
});

export const ApiStepV2Schema: z.ZodType<ApiStepV2, ApiStepV2> = z
  .discriminatedUnion("kind", [
    ApiRequestStepBaseSchema,
    ApiIncludeStepBaseSchema,
    ApiIfStepBaseSchema,
    ApiForeachStepBaseSchema,
  ])
  .superRefine((step, ctx) => {
    if (step.kind === "request") {
      const hasEndpointRef = Boolean(step.endpoint_ref?.trim());
      const hasEndpointId = Boolean(step.endpoint_id?.trim());
      const hasInlineMethodAndPath = Boolean(
        step.request?.method && step.request?.path,
      );
      if (!hasEndpointRef && !hasEndpointId && !hasInlineMethodAndPath) {
        ctx.addIssue({
          code: "custom",
          path: ["request"],
          message:
            "request 步骤必须提供 endpoint_ref、endpoint_id，或同时提供 request.method 和 request.path",
        });
      }
    }
  });

export const ApiDataCaseInlineSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "数据用例名称不能为空"),
  enabled: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  variables: SafeUnknownVarRecordSchema,
});
export type ApiDataCaseInline = z.infer<typeof ApiDataCaseInlineSchema>;

function validateControlFlowNesting(
  steps: readonly ApiStepV2[],
  depth: number,
  pathPrefix: Array<string | number>,
  ctx: z.RefinementCtx,
): void {
  steps.forEach((step, index) => {
    const stepPath = [...pathPrefix, index];
    if (step.kind === "if") {
      const nextDepth = depth + 1;
      if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
        ctx.addIssue({
          code: "custom",
          path: stepPath,
          message: `控制流嵌套深度超过上限（最大允许 ${API_V2_MAX_NESTING_DEPTH} 层，当前第 ${nextDepth} 层）`,
        });
        return;
      }
      validateControlFlowNesting(step.then, nextDepth, [...stepPath, "then"], ctx);
      if (step.else && step.else.length > 0) {
        validateControlFlowNesting(step.else, nextDepth, [...stepPath, "else"], ctx);
      }
    } else if (step.kind === "foreach") {
      const nextDepth = depth + 1;
      if (nextDepth > API_V2_MAX_NESTING_DEPTH) {
        ctx.addIssue({
          code: "custom",
          path: stepPath,
          message: `控制流嵌套深度超过上限（最大允许 ${API_V2_MAX_NESTING_DEPTH} 层，当前第 ${nextDepth} 层）`,
        });
        return;
      }
      validateControlFlowNesting(step.steps, nextDepth, [...stepPath, "steps"], ctx);
    }
  });
}

export const ApiScenarioDocumentV2Schema = z
  .object({
    format: z.literal(API_V2_YAML_FORMAT),
    name: z.string().trim().min(1, "场景名称不能为空"),
    description: z.string().optional(),
    asset_kind: ApiAssetKindSchema.default("testcase"),
    dataset_ref: z.string().trim().min(1).optional(),
    dataset_id: z.string().trim().min(1).optional(),
    dataset_row_tags: z.array(z.string().trim().min(1)).optional(),
    dataset_row_names: z.array(z.string().trim().min(1)).optional(),
    setup_refs: z.array(z.string().trim().min(1)).optional(),
    teardown_refs: z.array(z.string().trim().min(1)).optional(),
    variables: SafeUnknownVarRecordSchema.optional(),
    data_driven: z
      .object({
        cases: z.array(ApiDataCaseInlineSchema),
        continue_on_failure: z.boolean().optional(),
      })
      .optional(),
    steps: z.array(ApiStepV2Schema).min(1, "场景至少包含一个步骤"),
  })
  .superRefine((doc, ctx) => {
    validateControlFlowNesting(doc.steps, 0, ["steps"], ctx);
  });

export type ApiScenarioDocumentV2 = z.output<typeof ApiScenarioDocumentV2Schema>;
export type ApiScenarioDocumentV2Input = z.input<typeof ApiScenarioDocumentV2Schema>;

export const ApiDatasetRowV2Schema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  tags: z.array(z.string()).default([]),
  variables: SafeUnknownVarRecordSchema,
});
export type ApiDatasetRowV2 = z.infer<typeof ApiDatasetRowV2Schema>;

export const ApiDatasetInputSchema = z.object({
  name: z.string().trim().min(1, "数据集名称不能为空"),
  module: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  columns: z
    .array(
      z.object({
        name: ValidVarNameSchema,
        description: z.string().optional(),
      }),
    )
    .optional(),
  rows: z.array(ApiDatasetRowV2Schema),
});
export type ApiDatasetInput = z.infer<typeof ApiDatasetInputSchema>;

export const ApiEndpointParameterInputSchema = z.object({
  name: z.string().trim().min(1),
  in: z.enum(["path", "query", "header", "cookie"]),
  required: z.boolean().default(false),
  description: z.string().optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  example: z.unknown().optional(),
});

export const ApiEndpointInputSchema = z.object({
  specId: z.string().trim().min(1).optional(),
  sourceKind: z.enum(["openapi", "ai_discovered", "manual"]),
  anchored: z.boolean().optional(),
  module: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, "接口名称不能为空"),
  operationId: z.string().trim().min(1).optional(),
  method: ApiHttpMethodSchema,
  path: RelativePathSchema,
  summary: z.string().optional(),
  parameters: z.array(ApiEndpointParameterInputSchema).optional(),
  requestSchema: z.record(z.string(), z.unknown()).nullable().optional(),
  responseSchemas: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .optional(),
  defaultHeaders: z.record(z.string(), z.string()).optional(),
  defaultQuery: z.record(z.string(), z.string()).optional(),
  defaultBody: z.unknown().optional(),
  deprecated: z.boolean().optional(),
});
export type ApiEndpointInput = z.infer<typeof ApiEndpointInputSchema>;

export const RuntimeAuthInputSchema = z
  .object({
    type: z.enum(["none", "bearer", "basic", "api_key", "custom_headers"]),
    token: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    headerName: z.string().optional(),
    headerValue: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    variables: SafeNonEmptyStringVarRecordSchema.optional(),
  })
  .superRefine((auth, ctx) => {
    if (auth.type === "bearer" && !auth.token?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["token"],
        message: "bearer 鉴权必须提供非空 token",
      });
    }
    if (auth.type === "basic" && !auth.username?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["username"],
        message: "basic 鉴权必须提供非空 username",
      });
    }
    if (auth.type === "api_key") {
      if (!auth.headerName?.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["headerName"],
          message: "api_key 鉴权必须提供非空 headerName",
        });
      }
      if (!auth.headerValue?.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["headerValue"],
          message: "api_key 鉴权必须提供非空 headerValue",
        });
      }
    }
    if (
      auth.type === "custom_headers" &&
      (!auth.headers || Object.keys(auth.headers).length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["headers"],
        message: "custom_headers 鉴权必须提供至少一个请求头",
      });
    }
  });
export type RuntimeAuthInput = z.infer<typeof RuntimeAuthInputSchema>;

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const loc = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${loc}${issue.message}`;
    })
    .join("; ");
}

export function parseScenarioYamlV2(yamlContent: string): ApiScenarioDocumentV2 {
  if (typeof yamlContent !== "string" || !yamlContent.trim()) {
    throw new Error("YAML 内容不能为空");
  }
  const byteLength = Buffer.byteLength(yamlContent, "utf8");
  if (byteLength > API_V2_MAX_YAML_BYTES) {
    throw new Error(
      `YAML 体积超过 512 KB 上限（${byteLength} > ${API_V2_MAX_YAML_BYTES} 字节）`,
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = parseYaml(yamlContent);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`场景 YAML 解析失败：${detail}`, { cause: error });
  }

  const result = ApiScenarioDocumentV2Schema.safeParse(parsedRaw);
  if (!result.success) {
    throw new Error(`场景 YAML 校验失败：${formatZodIssues(result.error)}`);
  }
  return result.data;
}

export function serializeScenarioYamlV2(doc: ApiScenarioDocumentV2Input): string {
  const result = ApiScenarioDocumentV2Schema.safeParse(doc);
  if (!result.success) {
    throw new Error(`场景文档序列化校验失败：${formatZodIssues(result.error)}`);
  }
  const serialized = stringifyYaml(result.data, { lineWidth: 0 });
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > API_V2_MAX_YAML_BYTES) {
    throw new Error(
      `序列化后的 YAML 体积超过 512 KB 上限（${byteLength} > ${API_V2_MAX_YAML_BYTES} 字节）`,
    );
  }
  return serialized;
}

const SENSITIVE_KEY_REGEX =
  /(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|bearer)/i;

export function isSensitiveKey(key: string): boolean {
  const normalized = key.trim();
  if (!normalized) return false;
  return SENSITIVE_KEY_REGEX.test(normalized);
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isSensitiveKey(key) ? REDACTED_PLACEHOLDER : value;
  }
  return out;
}

function redactLiteralValues(text: string, extraLiterals?: readonly string[]): string {
  if (!text || !extraLiterals || extraLiterals.length === 0) return text;
  let out = text;
  for (const literal of extraLiterals) {
    if (literal.length >= 4 && out.includes(literal)) {
      out = out.split(literal).join(REDACTED_PLACEHOLDER);
    }
  }
  return out;
}

export function redactSensitiveText(text: string, extraLiterals?: readonly string[]): string {
  if (!text) return text;
  let out = text
    // URL userinfo (scheme://user:pass@host)
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+@)/g, `$1${REDACTED_PLACEHOLDER}@`)
    // URL query parameters with sensitive names
    .replace(
      /([?&])([A-Za-z0-9_%.-]+)=([^&#\s'"`]*)/g,
      (match, sep: string, paramName: string) =>
        isSensitiveKey(paramName) ? `${sep}${paramName}=${REDACTED_PLACEHOLDER}` : match,
    )
    // Header-like lines
    .replace(
      /(^|[\r\n])(\s*[A-Za-z0-9_-]*(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential)[A-Za-z0-9_-]*\s*:\s*)([^\r\n]+)/gi,
      `$1$2${REDACTED_PLACEHOLDER}`,
    )
    // Bearer / Basic tokens
    .replace(/(\b(?:Bearer|Basic)\s+)(?!\*\*\*REDACTED\*\*\*)([^\s"',;]+)/gi, `$1${REDACTED_PLACEHOLDER}`)
    // JSON string/number/boolean sensitive fields
    .replace(
      /("(?:[^"\\]*(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|bearer)[^"\\]*)"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|\d+(?:\.\d+)?|true|false)/gi,
      `$1"${REDACTED_PLACEHOLDER}"`,
    )
    // Form-encoded or key=value pairs (including start of string)
    .replace(
      /(^|[?&\s;,])([A-Za-z0-9_-]*(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential)[A-Za-z0-9_-]*\s*=\s*)([^\s&;,"']+)/gi,
      `$1$2${REDACTED_PLACEHOLDER}`,
    );
  out = redactLiteralValues(out, extraLiterals);
  return out;
}

export function redactSensitiveValueDeep(
  value: unknown,
  extraLiterals?: readonly string[],
  seen = new Set<object>(),
): unknown {
  if (typeof value === "string") {
    return redactSensitiveText(value, extraLiterals);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSensitiveValueDeep(item, extraLiterals, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key)
        ? REDACTED_PLACEHOLDER
        : redactSensitiveValueDeep(child, extraLiterals, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactSensitiveTextOrJson(text: string, extraLiterals?: readonly string[]): string {
  if (!text) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(redactSensitiveValueDeep(parsed, extraLiterals));
    }
  } catch {
    // Non-JSON or truncated JSON preview; fall through to text redaction
  }
  return redactSensitiveText(text, extraLiterals);
}

function collectSensitivePaths(
  value: unknown,
  prefix: string,
  seen: Set<object>,
  hits: string[],
): void {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        collectSensitivePaths(item, `${prefix}[${index}]`, seen, hits);
      });
      return;
    }

    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isSensitiveKey(key)) {
        hits.push(path);
      }
      collectSensitivePaths(child, path, seen, hits);
    }
  } finally {
    seen.delete(value);
  }
}

export function assertNoSensitiveKeys(
  record: Record<string, unknown>,
  contextLabel: string,
): void {
  const hits: string[] = [];
  collectSensitivePaths(record, "", new Set<object>(), hits);
  if (hits.length > 0) {
    throw new Error(
      `${contextLabel} 禁止持久化敏感凭据字段：${hits.join("、")}（敏感鉴权信息仅允许在运行时通过 runtimeAuth 临时传入）`,
    );
  }
}

const FULL_TEMPLATE_PLACEHOLDER_REGEX =
  /^(?:(?:Bearer|Basic)\s+)?(?:\$\{[^{}]+\})(?:\s*[:/_.-]?\s*\$\{[^{}]+\})*$/i;

export function isAllowedSensitivePlaceholder(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed === REDACTED_PLACEHOLDER || FULL_TEMPLATE_PLACEHOLDER_REGEX.test(trimmed);
}

const RAW_TEXT_CREDENTIAL_KV_RE =
  /(?:^|[?&\r\n\s;,])([A-Za-z0-9_-]*(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential)[A-Za-z0-9_-]*)\s*[:=]\s*([^\s&;\r\n,"']+)/gi;
const RAW_TEXT_BEARER_BASIC_RE = /\b(?:Bearer|Basic)\s+([^\s"',;\r\n]+)/gi;

function assertRawTextNoHardcodedSecrets(rawText: string, contextLabel: string): void {
  RAW_TEXT_CREDENTIAL_KV_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RAW_TEXT_CREDENTIAL_KV_RE.exec(rawText)) !== null) {
    const fieldName = match[1];
    const fieldValue = match[2];
    if (!isAllowedSensitivePlaceholder(fieldValue)) {
      throw new Error(
        `${contextLabel} 禁止硬编码敏感凭据字段：${fieldName}（请改用运行时 runtimeAuth、变量模板 \${...} 或 ${REDACTED_PLACEHOLDER}）`,
      );
    }
  }
  RAW_TEXT_BEARER_BASIC_RE.lastIndex = 0;
  while ((match = RAW_TEXT_BEARER_BASIC_RE.exec(rawText)) !== null) {
    const tokenVal = match[1];
    if (!isAllowedSensitivePlaceholder(tokenVal)) {
      throw new Error(
        `${contextLabel} 禁止硬编码 Bearer/Basic 凭据（请改用运行时 runtimeAuth 或变量模板 \${...}）`,
      );
    }
  }
}

function collectHardcodedSensitivePaths(
  value: unknown,
  prefix: string,
  seen: Set<object>,
  hits: string[],
): void {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        collectHardcodedSensitivePaths(item, `${prefix}[${index}]`, seen, hits);
      });
      return;
    }

    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isSensitiveKey(key)) {
        if (child !== null && child !== undefined && !isAllowedSensitivePlaceholder(child)) {
          hits.push(path);
        }
      } else {
        collectHardcodedSensitivePaths(child, path, seen, hits);
      }
    }
  } finally {
    seen.delete(value);
  }
}

export function assertNoHardcodedSensitiveLiterals(
  value: unknown,
  contextLabel: string,
): void {
  const hits: string[] = [];
  collectHardcodedSensitivePaths(value, "", new Set<object>(), hits);
  if (hits.length > 0) {
    throw new Error(
      `${contextLabel} 禁止硬编码敏感凭据字段：${hits.join("、")}（请改用运行时 runtimeAuth、变量模板 \${...} 或 ${REDACTED_PLACEHOLDER}）`,
    );
  }
}

export function assertScenarioNoPersistedSecrets(
  doc: ApiScenarioDocumentV2,
  contextLabel = "场景",
): void {
  if (doc.variables && Object.keys(doc.variables).length > 0) {
    assertNoSensitiveKeys(doc.variables, `${contextLabel} variables`);
  }
  if (doc.data_driven?.cases) {
    for (const dataCase of doc.data_driven.cases) {
      if (Object.keys(dataCase.variables).length > 0) {
        assertNoSensitiveKeys(
          dataCase.variables,
          `${contextLabel} data_driven 用例 "${dataCase.name}"`,
        );
      }
    }
  }

  const visitSteps = (steps: readonly ApiStepV2[]): void => {
    for (const step of steps) {
      if (step.kind === "request") {
        if (step.request?.headers) {
          for (const [headerName, headerVal] of Object.entries(step.request.headers)) {
            if (isSensitiveKey(headerName) && !isAllowedSensitivePlaceholder(headerVal)) {
              throw new Error(
                `${contextLabel} 步骤 "${step.name}" 的请求头 "${headerName}" 禁止硬编码敏感凭据（请改用运行时 runtimeAuth 或变量模板 \${...}）`,
              );
            }
          }
        }
        if (step.request?.query) {
          for (const [queryName, queryVal] of Object.entries(step.request.query)) {
            if (isSensitiveKey(queryName) && !isAllowedSensitivePlaceholder(queryVal)) {
              throw new Error(
                `${contextLabel} 步骤 "${step.name}" 的查询参数 "${queryName}" 禁止硬编码敏感凭据`,
              );
            }
          }
        }
        if (step.request?.json !== undefined && step.request?.json !== null) {
          if (typeof step.request.json === "object") {
            assertNoHardcodedSensitiveLiterals(
              step.request.json,
              `${contextLabel} 步骤 "${step.name}" 请求体 json`,
            );
          } else if (typeof step.request.json === "string" && step.request.json.trim()) {
            assertRawTextNoHardcodedSecrets(
              step.request.json,
              `${contextLabel} 步骤 "${step.name}" 请求体 json`,
            );
          }
        }
        if (typeof step.request?.body === "string" && step.request.body.trim()) {
          let parsedBody: unknown;
          try {
            parsedBody = JSON.parse(step.request.body);
          } catch {
            parsedBody = undefined;
          }
          if (parsedBody && typeof parsedBody === "object") {
            assertNoHardcodedSensitiveLiterals(
              parsedBody,
              `${contextLabel} 步骤 "${step.name}" 请求体 body`,
            );
          } else {
            assertRawTextNoHardcodedSecrets(
              step.request.body,
              `${contextLabel} 步骤 "${step.name}" 请求体 body`,
            );
          }
        }
      } else if (step.kind === "include") {
        if (step.inputs) {
          assertNoHardcodedSensitiveLiterals(
            step.inputs,
            `${contextLabel} 组件步骤 "${step.name}" 输入参数`,
          );
        }
      } else if (step.kind === "if") {
        visitSteps(step.then);
        if (step.else) visitSteps(step.else);
      } else if (step.kind === "foreach") {
        visitSteps(step.steps);
      }
    }
  };

  visitSteps(doc.steps);
}

export interface ApiScenarioReferencesV2 {
  endpointRefs: string[];
  endpointIds: string[];
  datasetRefs: string[];
  datasetIds: string[];
  componentRefs: string[];
  componentLineageIds: string[];
  inlinePaths: string[];
}

export function extractScenarioReferences(
  doc: ApiScenarioDocumentV2Input,
): ApiScenarioReferencesV2 {
  const endpointRefs = new Set<string>();
  const endpointIds = new Set<string>();
  const datasetRefs = new Set<string>();
  const datasetIds = new Set<string>();
  const componentRefs = new Set<string>();
  const componentLineageIds = new Set<string>();
  const inlinePaths = new Set<string>();

  if (doc.dataset_ref?.trim()) datasetRefs.add(doc.dataset_ref.trim());
  if (doc.dataset_id?.trim()) datasetIds.add(doc.dataset_id.trim());
  for (const ref of doc.setup_refs ?? []) {
    if (ref.trim()) componentRefs.add(ref.trim());
  }
  for (const ref of doc.teardown_refs ?? []) {
    if (ref.trim()) componentRefs.add(ref.trim());
  }

  const visitSteps = (steps: readonly ApiStepV2[]): void => {
    for (const step of steps) {
      if (step.kind === "request") {
        if (step.endpoint_ref?.trim()) endpointRefs.add(step.endpoint_ref.trim());
        if (step.endpoint_id?.trim()) endpointIds.add(step.endpoint_id.trim());
        if (step.request?.path?.trim()) inlinePaths.add(step.request.path.trim());
      } else if (step.kind === "include") {
        if (step.component_ref.trim()) componentRefs.add(step.component_ref.trim());
        if (step.component_lineage_id?.trim()) {
          componentLineageIds.add(step.component_lineage_id.trim());
        }
      } else if (step.kind === "if") {
        visitSteps(step.then);
        if (step.else) visitSteps(step.else);
      } else if (step.kind === "foreach") {
        visitSteps(step.steps);
      }
    }
  };

  visitSteps(doc.steps);

  return {
    endpointRefs: Array.from(endpointRefs).sort(),
    endpointIds: Array.from(endpointIds).sort(),
    datasetRefs: Array.from(datasetRefs).sort(),
    datasetIds: Array.from(datasetIds).sort(),
    componentRefs: Array.from(componentRefs).sort(),
    componentLineageIds: Array.from(componentLineageIds).sort(),
    inlinePaths: Array.from(inlinePaths).sort(),
  };
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    const serialized = (value as { toJSON: () => unknown }).toJSON();
    if (serialized !== value) {
      return canonicalizeValue(serialized);
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryVal]) => entryVal !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sortedObj: Record<string, unknown> = {};
  for (const [key, entryVal] of entries) {
    sortedObj[key] = canonicalizeValue(entryVal);
  }
  return sortedObj;
}

export function computeContentSha256(value: unknown): string {
  const payload =
    typeof value === "string"
      ? value
      : value === undefined
        ? "undefined"
        : JSON.stringify(canonicalizeValue(value));
  return createHash("sha256").update(payload, "utf8").digest("hex");
}
