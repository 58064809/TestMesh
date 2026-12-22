import type { Request, RequestHandler, Response } from "express";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { normalizeUploadFilename } from "../analysis.js";
import { ensureProjectAccess } from "../access-control/auth.js";
import {
  discoverApiEndpointsWithAi,
  generateApiScenariosFromSuiteV2,
  generateDatasetsWithAi,
  repairApiScenarioWithAi,
} from "../api-testing-v2/ai-generator.js";
import {
  generateDatasetFromEndpointSchema,
  generateDatasetFromFieldRules,
  type DataFactoryFieldRule,
  type GeneratedDatasetDraft,
} from "../api-testing-v2/data-factory.js";
import { parseOpenApi3Rich } from "../api-testing-v2/openapi-parser.js";
import {
  runApiScenarioV2,
  runComponentRefsV2,
  type ApiScenarioRunExecutionResult,
  type ApiStepExecutionResultV2,
  type ResolvedComponentV2,
  type ResolvedDatasetV2,
  type ResolvedEndpointV2,
} from "../api-testing-v2/runner.js";
import {
  API_V2_YAML_FORMAT,
  ApiAssetKindSchema,
  ApiDatasetInputSchema,
  ApiEndpointInputSchema,
  ApiRequestConfigV2Schema,
  ApiRunModeSchema,
  ApiScenarioDocumentV2Schema,
  ApiScenarioStatusSchema,
  REDACTED_PLACEHOLDER,
  RuntimeAuthInputSchema,
  assertScenarioNoPersistedSecrets,
  computeContentSha256,
  isSensitiveKey,
  parseScenarioYamlV2,
  redactHeaders,
  serializeScenarioYamlV2,
  type ApiDatasetRowV2,
  type ApiRunMode,
  type ApiScenarioDocumentV2,
  type RuntimeAuthInput,
} from "../api-testing-v2/schema.js";
import {
  resolveContractRunModeV2,
  runSchemathesisV2,
  type RunSchemathesisV2Input,
} from "../api-testing-v2/schemathesis-runner.js";
import {
  ApiV2StoreError,
  type ApiV2JobStatus,
  type ApiV2ScenarioRecord,
  type ApiV2SpecRecord,
} from "../api-testing-v2/store.js";
import { createChatModel, resolveModelApiKey } from "../llm/model-factory.js";
import { MAX_OPENAPI_BYTES, parseHeaderLines, validateTargetBaseUrl } from "../openapi.js";
import { resolveEffectiveModelSettings } from "../system-settings/store.js";
import { PROJECT_APPROVER_ROLES, PROJECT_WRITE_ROLES, type ServerRouteContext } from "./context.js";

const IMPORT_URL_TIMEOUT_MS = 10_000;
const IMPORT_URL_MAX_BYTES = MAX_OPENAPI_BYTES; // 2 * 1024 * 1024
const IMPORT_URL_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_KNOWLEDGE_SNIPPET_CHARS = 24_000;
const MAX_KNOWLEDGE_SNIPPET_DOCS = 8;

export interface ApiAutomationV2RouteDeps {
  fetchImpl?: typeof fetch;
  schemathesisExecuteImpl?: RunSchemathesisV2Input["executeImpl"];
  modelFactory?: typeof createChatModel;
}

class RouteHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RouteHttpError";
    this.statusCode = statusCode;
  }
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const loc = issue.path.length > 0 ? `${issue.path.join(".")}：` : "";
      return `${loc}${issue.message}`;
    })
    .join("；");
}

function sendError(response: Response, error: unknown, fallbackMessage: string, defaultStatus = 400): void {
  if (error instanceof RouteHttpError) {
    response.status(error.statusCode).json({ error: error.message });
    return;
  }
  if (error instanceof ApiV2StoreError) {
    response.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof z.ZodError) {
    response.status(400).json({ error: formatZodError(error) || fallbackMessage });
    return;
  }
  const message = error instanceof Error ? error.message : fallbackMessage;
  response.status(defaultStatus).json({ error: message || fallbackMessage });
}

function getActor(request: Request): string {
  return request.user!.displayName || request.user!.username;
}

function readQueryString(request: Request, key: string): string {
  const val = request.query[key];
  return typeof val === "string" ? val.trim() : "";
}

function readOptionalPositiveInt(raw: string, fallback?: number): number | undefined {
  if (!raw) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new RouteHttpError(400, `分页/数量参数不合法：${raw}`);
  }
  return num;
}

function extractProjectIdFromRequest(request: Request): string {
  const queryProjectId = readQueryString(request, "projectId");
  const bodyObj = request.body && typeof request.body === "object" ? (request.body as Record<string, unknown>) : null;
  const bodyProjectId = typeof bodyObj?.projectId === "string" ? bodyObj.projectId.trim() : "";

  if (queryProjectId && bodyProjectId && queryProjectId !== bodyProjectId) {
    throw new RouteHttpError(400, "请求 query 与 body 中的 projectId 不一致");
  }
  return bodyProjectId || queryProjectId;
}

function parseRuntimeAuthInput(raw: unknown): RuntimeAuthInput | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = RuntimeAuthInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RouteHttpError(400, `runtimeAuth 参数不合法：${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

function validateSafeRemoteUrl(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RouteHttpError(400, `${label} 不是合法的 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RouteHttpError(400, `${label} 仅支持 http:// 或 https:// 协议`);
  }
  if (parsed.username || parsed.password) {
    throw new RouteHttpError(400, `${label} 禁止嵌入账号或密码凭据`);
  }
  return parsed;
}

async function readResponseWithByteLimit(res: globalThis.Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new RouteHttpError(400, `OpenAPI 响应体积超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`);
    }
  }

  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new RouteHttpError(400, `OpenAPI 响应体积超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`);
    }
    return buf.toString("utf8");
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RouteHttpError(400, `OpenAPI 响应体积超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function safeFetchOpenApiFromUrl(
  rawUrl: string,
  fetchImpl: typeof fetch,
): Promise<{ content: string; finalUrl: string; filename: string }> {
  let currentUrl = validateSafeRemoteUrl(rawUrl, "OpenAPI URL");
  const timeoutSignal = AbortSignal.timeout(IMPORT_URL_TIMEOUT_MS);

  for (let hop = 0; hop <= IMPORT_URL_MAX_REDIRECTS; hop += 1) {
    let res: globalThis.Response;
    try {
      res = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: timeoutSignal,
        headers: {
          Accept: "application/yaml, application/x-yaml, text/yaml, application/json, text/plain, */*",
        },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new RouteHttpError(400, `拉取远程 OpenAPI 失败：${detail}`, { cause: error });
    }

    if (REDIRECT_STATUS_CODES.has(res.status)) {
      await res.body?.cancel().catch(() => undefined);
      const location = res.headers.get("location");
      if (!location) {
        throw new RouteHttpError(400, `远程 OpenAPI 返回重定向 HTTP ${res.status}，但缺少 Location 头`);
      }
      if (hop >= IMPORT_URL_MAX_REDIRECTS) {
        throw new RouteHttpError(400, `远程 OpenAPI 重定向次数超过上限（最多 ${IMPORT_URL_MAX_REDIRECTS} 次）`);
      }
      let nextUrlRaw: string;
      try {
        nextUrlRaw = new URL(location, currentUrl).toString();
      } catch {
        throw new RouteHttpError(400, "重定向目标 URL 非法");
      }
      currentUrl = validateSafeRemoteUrl(nextUrlRaw, "重定向目标 URL");
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new RouteHttpError(400, `拉取远程 OpenAPI 失败：HTTP ${res.status}`);
    }

    const content = await readResponseWithByteLimit(res, IMPORT_URL_MAX_BYTES);
    const baseName = path.posix.basename(currentUrl.pathname) || "remote-openapi.yaml";
    const filename = baseName === "/" ? "remote-openapi.yaml" : baseName;
    currentUrl.hash = "";
    return {
      content,
      finalUrl: currentUrl.toString(),
      filename,
    };
  }

  throw new RouteHttpError(400, "远程 OpenAPI 拉取失败");
}

function assertScenarioHasNoPersistedSecrets(doc: ApiScenarioDocumentV2): void {
  assertScenarioNoPersistedSecrets(doc, "场景");
}

function redactSensitiveValue(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSensitiveValue(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        out[key] = REDACTED_PLACEHOLDER;
      } else {
        out[key] = redactSensitiveValue(child, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function redactSensitiveRecord(record: Record<string, unknown>): Record<string, unknown> {
  return redactSensitiveValue(record) as Record<string, unknown>;
}

function redactSensitiveText(text: string): string {
  return text
    .replace(
      /(^|[\r\n])(\s*[A-Za-z0-9_-]*(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential)[A-Za-z0-9_-]*\s*:\s*)([^\r\n]+)/gi,
      `$1$2${REDACTED_PLACEHOLDER}`,
    )
    .replace(/(\b(?:Bearer|Basic)\s+)([^\s"',;]+)/gi, `$1${REDACTED_PLACEHOLDER}`)
    .replace(
      /("(?:[^"\\]*(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|bearer)[^"\\]*)"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|\d+(?:\.\d+)?|true|false)/gi,
      `$1"${REDACTED_PLACEHOLDER}"`,
    )
    .replace(
      /(\b[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential)[A-Za-z0-9_-]*\s*=\s*)([^\s&;,"']+)/gi,
      `$1${REDACTED_PLACEHOLDER}`,
    );
}

function redactSensitiveTextOrJson(text: string): string {
  if (!text) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(redactSensitiveValue(parsed));
    }
  } catch {
    // Non-JSON or truncated JSON preview; fall through to regex redaction
  }
  return redactSensitiveText(text);
}

function redactRequestBody(body: unknown): unknown {
  if (typeof body === "string") {
    return redactSensitiveTextOrJson(body);
  }
  return redactSensitiveValue(body);
}

function sanitizeStepItemsForPersistence(items: ApiStepExecutionResultV2[]): ApiStepExecutionResultV2[] {
  return items.map((item) => ({
    ...item,
    ...(item.requestHeaders ? { requestHeaders: redactHeaders(item.requestHeaders) } : {}),
    ...(item.responseHeaders ? { responseHeaders: redactHeaders(item.responseHeaders) } : {}),
    ...(item.requestBody !== undefined ? { requestBody: redactRequestBody(item.requestBody) } : {}),
    ...(item.responseBodyPreview !== undefined
      ? { responseBodyPreview: redactSensitiveTextOrJson(item.responseBodyPreview) }
      : {}),
    captures: redactSensitiveRecord(item.captures),
    assertions: item.assertions.map((asrt) => {
      if (asrt.type === "body" && typeof asrt.actual === "string") {
        return { ...asrt, actual: redactSensitiveTextOrJson(asrt.actual) };
      }
      if (
        (asrt.type === "jsonpath" || asrt.type === "header") &&
        asrt.expression &&
        isSensitiveKey(asrt.expression)
      ) {
        return {
          ...asrt,
          ...(asrt.actual !== undefined ? { actual: REDACTED_PLACEHOLDER } : {}),
          ...(asrt.expected !== undefined ? { expected: REDACTED_PLACEHOLDER } : {}),
        };
      }
      if (asrt.actual !== null && typeof asrt.actual === "object") {
        return { ...asrt, actual: redactSensitiveValue(asrt.actual) };
      }
      return asrt;
    }),
  }));
}

function sanitizeRunResultForPersistence(
  result: ApiScenarioRunExecutionResult,
): ApiScenarioRunExecutionResult {
  return {
    ...result,
    items: sanitizeStepItemsForPersistence(result.items),
    dataCases: result.dataCases.map((dc) => ({
      ...dc,
      variablesSnapshot: redactSensitiveRecord(dc.variablesSnapshot),
    })),
    finalVariables: redactSensitiveRecord(result.finalVariables),
  };
}

function parseAndSyncScenarioPayload(body: Record<string, unknown>): {
  document: ApiScenarioDocumentV2;
  yamlContent: string;
} {
  const hasDoc = body.document !== undefined && body.document !== null;
  const hasYaml = typeof body.yamlContent === "string";

  if (!hasDoc && !hasYaml) {
    throw new RouteHttpError(400, "必须提供场景 document 或 yamlContent");
  }

  let document: ApiScenarioDocumentV2;
  let yamlContent: string;

  if (hasDoc) {
    const parsed = ApiScenarioDocumentV2Schema.safeParse(body.document);
    if (!parsed.success) {
      throw new RouteHttpError(400, `场景文档校验失败：${formatZodError(parsed.error)}`);
    }
    document = parsed.data;
    assertScenarioHasNoPersistedSecrets(document);
    if (hasYaml) {
      const yamlDoc = parseScenarioYamlV2(body.yamlContent as string);
      assertScenarioHasNoPersistedSecrets(yamlDoc);
      if (computeContentSha256(document) !== computeContentSha256(yamlDoc)) {
        throw new RouteHttpError(400, "同时提供的 document 与 yamlContent 内容不一致，请保持两者同步或仅传递其一");
      }
      yamlContent = body.yamlContent as string;
    } else {
      yamlContent = serializeScenarioYamlV2(document);
    }
  } else {
    document = parseScenarioYamlV2(body.yamlContent as string);
    assertScenarioHasNoPersistedSecrets(document);
    yamlContent = body.yamlContent as string;
  }

  return { document, yamlContent };
}

function extractBaselineContextForDiscovery(snapshot: unknown): {
  summary: string;
  snippets: Array<{ title: string; content: string }>;
} {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { summary: "", snippets: [] };
  }
  const snap = snapshot as Record<string, unknown>;
  const snippets: Array<{ title: string; content: string }> = [];
  let summary = "";

  if (typeof snap.reportMarkdown === "string" && snap.reportMarkdown.trim()) {
    const trimmed = snap.reportMarkdown.trim();
    summary = trimmed.slice(0, 4_000);
    snippets.push({
      title: "需求基线报告",
      content: trimmed.slice(0, MAX_KNOWLEDGE_SNIPPET_CHARS),
    });
  }

  if (snap.contracts !== undefined && snap.contracts !== null) {
    const serialized =
      typeof snap.contracts === "string" ? snap.contracts : JSON.stringify(snap.contracts, null, 2);
    if (serialized.trim()) {
      snippets.push({
        title: "需求基线契约资产",
        content: serialized.slice(0, MAX_KNOWLEDGE_SNIPPET_CHARS),
      });
    }
  }

  if (!summary && Array.isArray(snap.accepted)) {
    const lines = snap.accepted
      .slice(0, 40)
      .map((entry) => {
        if (!entry || typeof entry !== "object") return "";
        const rec = entry as Record<string, unknown>;
        const item = rec.item as Record<string, unknown> | undefined;
        return typeof item?.description === "string" ? `- ${item.description}` : "";
      })
      .filter(Boolean);
    summary = lines.join("\n").slice(0, 4_000);
  }

  return { summary, snippets };
}

async function runBoundedConcurrencyWithStop<T>(
  items: readonly T[],
  concurrency: number,
  shouldStop: () => boolean,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, items.length));

  async function runNext(): Promise<void> {
    while (cursor < items.length) {
      if (shouldStop()) return;
      const idx = cursor;
      cursor += 1;
      await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runNext()));
}

const ImportUrlBodySchema = z.object({
  projectId: z.string().trim().min(1, "缺少 projectId"),
  url: z.string().trim().min(1, "请提供 OpenAPI URL"),
  name: z.string().trim().max(200).optional(),
});

const SuiteCreateBodySchema = z.object({
  projectId: z.string().trim().min(1, "缺少 projectId"),
  name: z.string().trim().min(1, "测试套件名称不能为空").max(160),
  description: z.string().max(2000).optional(),
  approvedSuiteId: z.string().trim().min(1).nullable().optional(),
  scenarioLineageIds: z.array(z.string().trim().min(1)).optional(),
  beforeAllComponentRefs: z.array(z.string().trim().min(1)).optional(),
  beforeAllComponentLineageIds: z.array(z.string().trim().min(1)).optional(),
  afterAllComponentRefs: z.array(z.string().trim().min(1)).optional(),
  afterAllComponentLineageIds: z.array(z.string().trim().min(1)).optional(),
  environmentId: z.string().trim().min(1).nullable().optional(),
  stopOnFailure: z.boolean().optional(),
});

const SuiteUpdateBodySchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).optional(),
  approvedSuiteId: z.string().trim().min(1).nullable().optional(),
  scenarioLineageIds: z.array(z.string().trim().min(1)).optional(),
  beforeAllComponentRefs: z.array(z.string().trim().min(1)).optional(),
  beforeAllComponentLineageIds: z.array(z.string().trim().min(1)).optional(),
  afterAllComponentRefs: z.array(z.string().trim().min(1)).optional(),
  afterAllComponentLineageIds: z.array(z.string().trim().min(1)).optional(),
  environmentId: z.string().trim().min(1).nullable().optional(),
  stopOnFailure: z.boolean().optional(),
});

const GenerateScenariosBodySchema = z.object({
  projectId: z.string().trim().min(1, "缺少 projectId"),
  approvedSuiteId: z.string().trim().min(1, "请选择已批准的测试用例集 approvedSuiteId"),
  testCaseIds: z.array(z.string().trim().min(1)).min(1, "至少需要选择 1 条测试用例"),
  includeSuggestedDatasets: z.boolean().optional(),
});

const SchemaDataGenerationModeSchema = z.enum([
  "normal",
  "boundary",
  "enum_sweep",
  "missing_required",
  "invalid_type",
]);

const DataFactoryFieldRuleSchema = z.object({
  name: z.string().trim().min(1, "字段名不能为空"),
  description: z.string().max(500).optional(),
  kind: z.enum([
    "fixed",
    "uuid",
    "int_range",
    "float_range",
    "enum",
    "order_id",
    "timestamp",
    "now_iso",
    "sequence",
    "string_length",
  ]),
  fixedValue: z.unknown().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  decimals: z.number().int().min(0).max(6).optional(),
  values: z.array(z.unknown()).optional(),
  prefix: z.string().max(40).optional(),
  length: z.number().int().min(0).max(2000).optional(),
});

const DatasetSaveModeSchema = z.enum(["preview", "create", "append"]);

const GenerateDatasetFromSchemaBodySchema = z.discriminatedUnion("source", [
  z.object({
    projectId: z.string().trim().min(1, "缺少 projectId"),
    source: z.literal("endpoint"),
    endpointId: z.string().trim().min(1, "请选择目标接口 endpointId"),
    modes: z.array(SchemaDataGenerationModeSchema).optional(),
    datasetName: z.string().trim().max(160).optional(),
    saveMode: DatasetSaveModeSchema.optional(),
    targetDatasetId: z.string().trim().min(1).optional(),
  }),
  z.object({
    projectId: z.string().trim().min(1, "缺少 projectId"),
    source: z.literal("rules"),
    datasetName: z.string().trim().min(1, "数据集名称不能为空").max(160),
    module: z.string().trim().max(120).optional(),
    description: z.string().max(2000).optional(),
    count: z.number().int().min(1, "生成行数至少为 1").max(50, "单次最多生成 50 行"),
    rules: z.array(DataFactoryFieldRuleSchema).min(1, "至少需要提供 1 条字段生成规则"),
    saveMode: DatasetSaveModeSchema.optional(),
    targetDatasetId: z.string().trim().min(1).optional(),
  }),
]);

const GenerateDatasetsJobBodySchema = z.object({
  projectId: z.string().trim().min(1, "缺少 projectId"),
  approvedSuiteId: z.string().trim().min(1, "请选择已批准的测试用例集 approvedSuiteId"),
  testCaseIds: z.array(z.string().trim().min(1)).optional(),
  module: z.string().trim().max(120).optional(),
  userHint: z.string().trim().max(2000).optional(),
});

function mergeDatasetColumnsAndRows(
  existingColumns: Array<{ name: string; description?: string }>,
  existingRows: ApiDatasetRowV2[],
  incomingColumns: Array<{ name: string; description?: string }> | undefined,
  incomingRows: ApiDatasetRowV2[],
  options: { skipDuplicateRows: boolean },
): {
  columns: Array<{ name: string; description?: string }>;
  rows: ApiDatasetRowV2[];
  addedRowCount: number;
} {
  const columns = [...existingColumns];
  const seenColNames = new Set(existingColumns.map((col) => col.name));
  for (const col of incomingColumns ?? []) {
    if (!seenColNames.has(col.name)) {
      seenColNames.add(col.name);
      columns.push(col);
    }
  }

  const rows: ApiDatasetRowV2[] = [...existingRows];
  const seenRowIds = new Set(existingRows.map((row) => row.id));
  const seenRowNames = new Set(existingRows.map((row) => row.name.trim()));
  const seenRowVarHashes = new Set(
    existingRows.map((row) => computeContentSha256(row.variables)),
  );

  let addedRowCount = 0;
  for (const row of incomingRows) {
    const varHash = computeContentSha256(row.variables);
    const trimmedName = row.name.trim();
    if (
      options.skipDuplicateRows &&
      (seenRowNames.has(trimmedName) || seenRowVarHashes.has(varHash))
    ) {
      continue;
    }

    let nextId = row.id;
    while (seenRowIds.has(nextId)) {
      nextId = `${row.id}_${randomUUID().slice(0, 6)}`;
    }
    seenRowIds.add(nextId);
    seenRowNames.add(trimmedName);
    seenRowVarHashes.add(varHash);
    rows.push({ ...row, id: nextId });
    addedRowCount += 1;
  }

  return { columns, rows, addedRowCount };
}

const SchemathesisJobBodySchema = z.object({
  projectId: z.string().trim().min(1, "缺少 projectId"),
  specId: z.string().trim().min(1, "缺少 specId"),
  environmentId: z.string().trim().min(1, "必须指定测试环境 environmentId"),
  approvedSuiteId: z.string().trim().min(1).nullable().optional(),
  runMode: ApiRunModeSchema.optional(),
  includeOperationIds: z.array(z.string().trim().min(1)).optional(),
  includePathRegex: z.string().trim().max(500).optional(),
  operationLinks: z.record(z.string(), z.string()).optional(),
  maxExamples: z.number().int().min(1).max(100).optional(),
  headers: z.unknown().optional(),
  runtimeAuth: z.unknown().optional(),
});

export function registerApiAutomationV2Routes(
  ctx: ServerRouteContext,
  deps?: ApiAutomationV2RouteDeps,
): void {
  const {
    app,
    apiAutomationV2Store,
    accessControlStore,
    projectConfigStore,
    knowledgeStore,
    testDesignV2Store,
    requirementAnalysisStore,
    systemSettingsStore,
    openApiUpload,
  } = ctx;

  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;

  const optionalOpenApiUpload: RequestHandler = (request, response, next) => {
    if (!request.user) {
      response.status(401).json({ error: "请先登录 TestMesh" });
      return;
    }
    if (request.is("multipart/form-data")) {
      openApiUpload.single("file")(request, response, (err) => {
        if (err) {
          response.status(400).json({ error: err instanceof Error ? err.message : "OpenAPI 文件上传失败" });
          return;
        }
        next();
      });
      return;
    }
    next();
  };

  async function requireProjectAccess(
    request: Request,
    response: Response,
    mode: "read" | "write" | "approve",
    explicitProjectId?: string,
  ): Promise<string | null> {
    if (!request.user) {
      response.status(401).json({ error: "请先登录 TestMesh" });
      return null;
    }
    let projectId: string;
    try {
      projectId = explicitProjectId !== undefined ? explicitProjectId.trim() : extractProjectIdFromRequest(request);
    } catch (error) {
      sendError(response, error, "缺少 projectId 参数", 400);
      return null;
    }
    if (!projectId) {
      response.status(400).json({ error: "缺少 projectId 参数" });
      return null;
    }
    const roles =
      mode === "read"
        ? undefined
        : mode === "approve"
          ? [...PROJECT_APPROVER_ROLES]
          : [...PROJECT_WRITE_ROLES];
    const allowed = await ensureProjectAccess(accessControlStore, request, response, projectId, roles);
    return allowed ? projectId : null;
  }

  async function resolveExecutionEnvironment(projectId: string, environmentId: string | null | undefined) {
    const trimmedEnvId = typeof environmentId === "string" ? environmentId.trim() : "";
    if (!trimmedEnvId) {
      throw new RouteHttpError(400, "必须指定测试环境 environmentId");
    }
    let env;
    try {
      env = await projectConfigStore.getEnvironment(projectId, trimmedEnvId);
    } catch (error) {
      throw new RouteHttpError(
        400,
        error instanceof Error ? error.message : `测试环境 ${trimmedEnvId} 不存在或不属于当前项目`,
        { cause: error },
      );
    }
    let targetBaseUrl: string;
    try {
      targetBaseUrl = validateTargetBaseUrl(env.baseUrl);
    } catch (error) {
      throw new RouteHttpError(
        400,
        error instanceof Error ? error.message : "测试环境 Base URL 不合法",
        { cause: error },
      );
    }
    const envVariables: Record<string, unknown> = { baseUrl: targetBaseUrl };
    for (const item of env.variables ?? []) {
      if (item.name && item.name !== "baseUrl") {
        envVariables[item.name] = item.value;
      }
    }
    const envHeaders: Record<string, string> = {};
    for (const h of env.headers ?? []) {
      if (h.name?.trim()) {
        envHeaders[h.name.trim()] = h.value;
      }
    }
    return {
      environment: env,
      targetBaseUrl,
      envVariables,
      envHeaders,
    };
  }

  async function loadProjectExecutionContext(
    projectId: string,
    runMode: ApiRunMode,
  ): Promise<{
    endpointsById: Record<string, ResolvedEndpointV2>;
    endpointsByKey: Record<string, ResolvedEndpointV2>;
    datasetsById: Record<string, ResolvedDatasetV2>;
    datasetsByName: Record<string, ResolvedDatasetV2>;
    componentsByLineageId: Record<string, ResolvedComponentV2>;
    componentsByName: Record<string, ResolvedComponentV2>;
  }> {
    const [endpoints, datasets, components] = await Promise.all([
      apiAutomationV2Store.listEndpoints(projectId),
      apiAutomationV2Store.listDatasets(projectId),
      apiAutomationV2Store.listScenarios(projectId, {
        assetKind: "component",
        ...(runMode === "regression" ? { status: "approved" as const } : {}),
      }),
    ]);

    const endpointsById: Record<string, ResolvedEndpointV2> = {};
    const endpointsByKey: Record<string, ResolvedEndpointV2> = {};
    for (const ep of endpoints) {
      const resolved: ResolvedEndpointV2 = {
        id: ep.id,
        method: ep.method,
        path: ep.path,
        defaultHeaders: ep.defaultHeaders,
        defaultQuery: ep.defaultQuery,
        defaultBody: ep.defaultBody,
        responseSchemas: ep.responseSchemas,
      };
      endpointsById[ep.id] = resolved;
      endpointsByKey[`${ep.method.toUpperCase()} ${ep.path}`] = resolved;
      if (ep.operationId && !Object.prototype.hasOwnProperty.call(endpointsByKey, ep.operationId)) {
        endpointsByKey[ep.operationId] = resolved;
      }
      if (ep.name && !Object.prototype.hasOwnProperty.call(endpointsByKey, ep.name)) {
        endpointsByKey[ep.name] = resolved;
      }
    }

    const datasetsById: Record<string, ResolvedDatasetV2> = {};
    const datasetsByName: Record<string, ResolvedDatasetV2> = {};
    for (const ds of datasets) {
      const resolved: ResolvedDatasetV2 = {
        id: ds.id,
        name: ds.name,
        rows: ds.rows,
      };
      datasetsById[ds.id] = resolved;
      datasetsByName[ds.name] = resolved;
    }

    // Group components by lineageId: regression uses approved only; debug uses latest (draft > approved).
    const selectedByLineage = new Map<string, ApiV2ScenarioRecord>();
    for (const comp of components) {
      if (comp.status === "superseded") continue;
      if (runMode === "regression" && comp.status !== "approved") continue;
      const prev = selectedByLineage.get(comp.lineageId);
      if (!prev) {
        selectedByLineage.set(comp.lineageId, comp);
      } else if (runMode === "debug") {
        if (comp.status === "draft" && prev.status !== "draft") {
          selectedByLineage.set(comp.lineageId, comp);
        } else if (comp.version > prev.version && comp.status === prev.status) {
          selectedByLineage.set(comp.lineageId, comp);
        }
      }
    }

    const componentsByLineageId: Record<string, ResolvedComponentV2> = {};
    const componentsByName: Record<string, ResolvedComponentV2> = {};
    for (const comp of selectedByLineage.values()) {
      const resolved: ResolvedComponentV2 = {
        lineageId: comp.lineageId,
        id: comp.id,
        name: comp.name,
        document: comp.document,
      };
      componentsByLineageId[comp.lineageId] = resolved;
      const existingByName = componentsByName[comp.name];
      if (!existingByName || comp.status === "approved") {
        componentsByName[comp.name] = resolved;
      }
    }

    return {
      endpointsById,
      endpointsByKey,
      datasetsById,
      datasetsByName,
      componentsByLineageId,
      componentsByName,
    };
  }

  async function resolveProjectModelSettings(projectId: string) {
    const [systemSettings, project] = await Promise.all([
      systemSettingsStore.getSettings(),
      projectConfigStore.getProject(projectId).catch(() => null),
    ]);
    const modelSettings = resolveEffectiveModelSettings(systemSettings, project?.modelOverride);
    if (!deps?.modelFactory) {
      try {
        resolveModelApiKey(modelSettings.model);
      } catch (keyError) {
        throw new RouteHttpError(
          503,
          keyError instanceof Error ? keyError.message : "模型 API Key 未配置",
          { cause: keyError },
        );
      }
    }
    return modelSettings;
  }

  // ==========================================================================
  // 1. API 库 (Specs & Endpoints)
  // ==========================================================================

  app.get("/api/api-v2/specs", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const specs = await apiAutomationV2Store.listSpecs(projectId);
      response.json({ specs });
    } catch (error) {
      sendError(response, error, "无法读取 OpenAPI 规范列表", 500);
    }
  });

  app.post("/api/api-v2/specs/upload", optionalOpenApiUpload, async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body && typeof request.body === "object"
        ? request.body
        : {}) as Record<string, unknown>;

      let content: string;
      let filename: string;
      if (request.file) {
        content = request.file.buffer.toString("utf8");
        filename = normalizeUploadFilename(request.file.originalname);
      } else if (typeof body.content === "string" && body.content.trim()) {
        content = body.content;
        filename =
          typeof body.filename === "string" && body.filename.trim()
            ? body.filename.trim()
            : "openapi.yaml";
      } else {
        throw new RouteHttpError(400, "请上传 OpenAPI 文件或提供非空 content");
      }

      const parsed = parseOpenApi3Rich(content);
      const actor = getActor(request);
      const result = await apiAutomationV2Store.importOpenApiSpec({
        projectId,
        sourceKind: "upload",
        filename,
        content,
        parsed,
        createdBy: actor,
      });
      response.status(201).json(result);
    } catch (error) {
      sendError(response, error, "OpenAPI 导入失败", 400);
    }
  });

  app.post("/api/api-v2/specs/import-url", async (request, response) => {
    try {
      if (!request.user) {
        response.status(401).json({ error: "请先登录 TestMesh" });
        return;
      }
      const parsedBody = ImportUrlBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        response.status(400).json({ error: formatZodError(parsedBody.error) });
        return;
      }
      const projectId = await requireProjectAccess(request, response, "write", parsedBody.data.projectId);
      if (!projectId) return;

      const fetched = await safeFetchOpenApiFromUrl(parsedBody.data.url, fetchImpl);
      const parsedSpec = parseOpenApi3Rich(fetched.content);
      if (parsedBody.data.name?.trim()) {
        parsedSpec.name = parsedBody.data.name.trim();
      }
      const actor = getActor(request);
      const result = await apiAutomationV2Store.importOpenApiSpec({
        projectId,
        sourceKind: "url",
        sourceUrl: fetched.finalUrl,
        filename: fetched.filename,
        content: fetched.content,
        parsed: parsedSpec,
        createdBy: actor,
      });
      response.status(201).json(result);
    } catch (error) {
      sendError(response, error, "从 URL 导入 OpenAPI 失败", 400);
    }
  });

  app.post("/api/api-v2/specs/sync-knowledge", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;

      const bindings = await projectConfigStore.listKnowledgeBindings(projectId);
      const seenDocIds = new Set<string>();
      const primaryBindings = bindings.filter((b) => b.role === "openapi");
      const secondaryBindings = bindings.filter(
        (b) => b.role !== "openapi" && /\.(ya?ml|json)$/i.test(b.filename),
      );

      const candidateQueue: Array<{
        documentId: string;
        filename: string;
        explicitOpenApiRole: boolean;
      }> = [];
      for (const b of primaryBindings) {
        if (seenDocIds.has(b.documentId)) continue;
        seenDocIds.add(b.documentId);
        candidateQueue.push({
          documentId: b.documentId,
          filename: b.filename,
          explicitOpenApiRole: true,
        });
      }
      for (const b of secondaryBindings) {
        if (seenDocIds.has(b.documentId)) continue;
        seenDocIds.add(b.documentId);
        candidateQueue.push({
          documentId: b.documentId,
          filename: b.filename,
          explicitOpenApiRole: false,
        });
      }

      if (candidateQueue.length === 0) {
        const msg = "当前项目未绑定任何 OpenAPI（role=openapi）或 YAML/JSON 格式的知识库文档，无法同步";
        response.status(400).json({
          error: msg,
          message: msg,
          syncedCount: 0,
          skippedCount: 0,
          specs: [],
          errors: [],
        });
        return;
      }

      const existingSpecs = await apiAutomationV2Store.listSpecs(projectId);
      const existingByDocAndSha = new Set(
        existingSpecs
          .filter((s) => s.knowledgeDocumentId)
          .map((s) => `${s.knowledgeDocumentId}:${s.contentSha256}`),
      );

      const actor = getActor(request);
      const syncedSpecs: ApiV2SpecRecord[] = [];
      const errors: Array<{ documentId: string; filename: string; error: string }> = [];
      let skippedCount = 0;
      let recognizedOpenApiCount = 0;

      for (const item of candidateQueue) {
        try {
          const { bytes } = await knowledgeStore.getFile(item.documentId);
          const content = bytes.toString("utf8");

          let parsed;
          try {
            parsed = parseOpenApi3Rich(content);
          } catch (parseErr) {
            if (!item.explicitOpenApiRole) {
              // Non-openapi role YAML/JSON file that isn't an OpenAPI 3.x document
              continue;
            }
            throw parseErr;
          }

          recognizedOpenApiCount += 1;
          const sha = computeContentSha256(content);
          if (existingByDocAndSha.has(`${item.documentId}:${sha}`)) {
            skippedCount += 1;
            continue;
          }

          const imported = await apiAutomationV2Store.importOpenApiSpec({
            projectId,
            sourceKind: "knowledge_binding",
            knowledgeDocumentId: item.documentId,
            filename: item.filename,
            content,
            parsed,
            createdBy: actor,
          });
          syncedSpecs.push(imported.spec);
          existingByDocAndSha.add(`${item.documentId}:${sha}`);
        } catch (docError) {
          skippedCount += 1;
          errors.push({
            documentId: item.documentId,
            filename: item.filename,
            error: docError instanceof Error ? docError.message : "OpenAPI 解析或导入失败",
          });
        }
      }

      if (recognizedOpenApiCount === 0 && errors.length === 0) {
        const msg = "当前项目知识库中未发现有效的 OpenAPI 3.x 文档，请绑定 role=openapi 的规范文件后重试";
        response.status(400).json({
          error: msg,
          message: msg,
          syncedCount: 0,
          skippedCount: 0,
          specs: [],
          errors: [],
        });
        return;
      }

      response.json({
        syncedCount: syncedSpecs.length,
        skippedCount,
        specs: syncedSpecs,
        errors,
      });
    } catch (error) {
      sendError(response, error, "同步知识库 OpenAPI 失败", 400);
    }
  });

  app.get("/api/api-v2/endpoints", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const moduleFilter = readQueryString(request, "module") || undefined;
      const sourceKind = readQueryString(request, "sourceKind") || undefined;
      const search = readQueryString(request, "search") || undefined;
      const endpoints = await apiAutomationV2Store.listEndpoints(projectId, {
        module: moduleFilter,
        sourceKind,
        search,
      });
      response.json({ endpoints });
    } catch (error) {
      sendError(response, error, "无法读取 API 接口库", 500);
    }
  });

  app.get("/api/api-v2/endpoints/:id/impact", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const endpoint = await apiAutomationV2Store.getEndpoint(projectId, request.params.id);
      if (!endpoint) {
        response.status(404).json({ error: `接口 ${request.params.id} 不存在` });
        return;
      }
      const referencingScenarios = await apiAutomationV2Store.findReferencingScenariosForEndpoint(
        projectId,
        endpoint.id,
      );
      response.json({ endpoint, referencingScenarios });
    } catch (error) {
      sendError(response, error, "无法查询接口影响范围", 500);
    }
  });

  app.post("/api/api-v2/endpoints", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const rawBody = { ...((request.body ?? {}) as Record<string, unknown>) };
      delete rawBody.projectId;
      const parsed = ApiEndpointInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        response.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }
      const actor = getActor(request);
      const endpoint = await apiAutomationV2Store.upsertEndpoint({
        ...parsed.data,
        projectId,
        createdBy: actor,
      });
      response.status(201).json({ endpoint });
    } catch (error) {
      sendError(response, error, "创建接口失败", 400);
    }
  });

  app.put("/api/api-v2/endpoints/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const rawBody = { ...((request.body ?? {}) as Record<string, unknown>) };
      delete rawBody.projectId;
      const parsed = ApiEndpointInputSchema.partial().safeParse(rawBody);
      if (!parsed.success) {
        response.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }
      const endpoint = await apiAutomationV2Store.updateEndpoint(projectId, request.params.id, parsed.data);
      response.json({ endpoint });
    } catch (error) {
      sendError(response, error, "更新接口失败", 400);
    }
  });

  app.delete("/api/api-v2/endpoints/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const deleted = await apiAutomationV2Store.deleteEndpoint(projectId, request.params.id);
      if (!deleted) {
        response.status(404).json({ error: `接口 ${request.params.id} 不存在` });
        return;
      }
      response.json({ deleted: true });
    } catch (error) {
      sendError(response, error, "删除接口失败", 400);
    }
  });

  app.post("/api/api-v2/endpoints/:id/quick-send", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const envCtx = await resolveExecutionEnvironment(
        projectId,
        typeof body.environmentId === "string" ? body.environmentId : "",
      );
      const runtimeAuth = parseRuntimeAuthInput(body.runtimeAuth);

      const endpoint = await apiAutomationV2Store.getEndpoint(projectId, request.params.id);
      if (!endpoint) {
        response.status(404).json({ error: `接口 ${request.params.id} 不存在` });
        return;
      }

      let requestOverride;
      if (body.request !== undefined && body.request !== null) {
        const parsedReq = ApiRequestConfigV2Schema.partial().safeParse(body.request);
        if (!parsedReq.success) {
          response.status(400).json({ error: formatZodError(parsedReq.error) });
          return;
        }
        requestOverride = parsedReq.data;
      }

      const resolvedEndpoint: ResolvedEndpointV2 = {
        id: endpoint.id,
        method: endpoint.method,
        path: endpoint.path,
        defaultHeaders: endpoint.defaultHeaders,
        defaultQuery: endpoint.defaultQuery,
        defaultBody: endpoint.defaultBody,
        responseSchemas: endpoint.responseSchemas,
      };

      const quickDoc: ApiScenarioDocumentV2 = {
        format: API_V2_YAML_FORMAT,
        name: `QuickSend: ${endpoint.name}`,
        asset_kind: "testcase",
        steps: [
          {
            kind: "request",
            name: endpoint.name,
            endpoint_id: endpoint.id,
            ...(requestOverride ? { request: requestOverride } : {}),
          },
        ],
      };

      // Intentionally NEVER persists to api_v2_runs or OPA
      const result = await runApiScenarioV2({
        document: quickDoc,
        baseUrl: envCtx.targetBaseUrl,
        envVariables: envCtx.envVariables,
        envHeaders: envCtx.envHeaders,
        runtimeAuth,
        endpointsById: { [endpoint.id]: resolvedEndpoint },
        fetchImpl,
      });

      const safeQuickResult: ApiScenarioRunExecutionResult = {
        ...result,
        items: result.items.map((item) => ({
          ...item,
          ...(item.requestBody !== undefined ? { requestBody: redactRequestBody(item.requestBody) } : {}),
        })),
      };

      response.json({ result: safeQuickResult });
    } catch (error) {
      sendError(response, error, "Quick-Send 执行失败", 400);
    }
  });

  app.post("/api/api-v2/jobs/discover-endpoints", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const baselineId = typeof body.baselineId === "string" && body.baselineId.trim()
        ? body.baselineId.trim()
        : undefined;

      if (baselineId) {
        const baseline = await requirementAnalysisStore.getBaseline(baselineId);
        const analysis = await requirementAnalysisStore.getAnalysis(baseline.record.analysisId);
        if (analysis.record.projectId && analysis.record.projectId !== projectId) {
          response.status(409).json({ error: "所选需求基线不属于当前项目" });
          return;
        }
      }

      const modelSettings = await resolveProjectModelSettings(projectId);
      const actor = getActor(request);
      const job = await apiAutomationV2Store.createJob({
        projectId,
        kind: "discover_endpoints",
        status: "running",
        stage: "queued",
        stageDetail: "后台任务已启动，正在整理需求基线与知识库接口契约...",
        progress: 5,
        metadata: {
          baselineId: baselineId ?? null,
          model: modelSettings.model,
        },
        createdBy: actor,
      });

      response.status(202).json({ job });

      void (async () => {
        try {
          let baselineSummary = "";
          const contractSnippets: Array<{ title: string; content: string }> = [];

          let targetBaselineId = baselineId;
          if (!targetBaselineId) {
            const baselines = await requirementAnalysisStore.listBaselines([projectId]).catch(() => []);
            targetBaselineId = baselines[0]?.id;
          }

          if (targetBaselineId) {
            const baseline = await requirementAnalysisStore.getBaseline(targetBaselineId);
            const extracted = extractBaselineContextForDiscovery(baseline.snapshot);
            baselineSummary = extracted.summary;
            contractSnippets.push(...extracted.snippets);
          }

          const bindings = await projectConfigStore.listKnowledgeBindings(projectId).catch(() => []);
          const relevantBindings = bindings.filter(
            (b) =>
              b.role === "openapi" ||
              b.role === "agent_contract" ||
              b.role === "business_rules" ||
              /\.(md|txt|ya?ml|json)$/i.test(b.filename),
          );
          for (const binding of relevantBindings.slice(0, MAX_KNOWLEDGE_SNIPPET_DOCS)) {
            try {
              const { bytes } = await knowledgeStore.getFile(binding.documentId);
              const text = bytes.toString("utf8").trim();
              if (text) {
                contractSnippets.push({
                  title: `${binding.role}: ${binding.filename}`,
                  content: text.slice(0, MAX_KNOWLEDGE_SNIPPET_CHARS),
                });
              }
            } catch {
              // Skip unreadable document while continuing discovery
            }
          }

          const existing = await apiAutomationV2Store.listEndpoints(projectId);
          await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
            stage: "discovering",
            stageDetail: `正在调用模型从 ${contractSnippets.length} 份契约片段中发现候选接口...`,
            progress: 35,
          }).catch(() => {});

          const discovered = await discoverApiEndpointsWithAi({
            projectId,
            modelSettings,
            baselineSummary: baselineSummary || undefined,
            contractSnippets,
            existingEndpoints: existing.map((ep) => ({
              method: ep.method,
              path: ep.path,
              name: ep.name,
            })),
            modelFactory: deps?.modelFactory,
          });

          await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
            stage: "persisting",
            stageDetail: `已发现 ${discovered.endpoints.length} 个接口，正在写入 API 接口库...`,
            progress: 80,
          }).catch(() => {});

          const savedEndpoints = [];
          for (const ep of discovered.endpoints) {
            const saved = await apiAutomationV2Store.upsertEndpoint({
              ...ep,
              sourceKind: "ai_discovered",
              anchored: false,
              projectId,
              createdBy: actor,
            });
            savedEndpoints.push(saved);
          }

          await apiAutomationV2Store.completeJob(
            projectId,
            job.id,
            {
              createdCount: savedEndpoints.length,
              endpoints: savedEndpoints,
              usage: discovered.usage,
            },
            `已完成 AI 接口发现，共入库 ${savedEndpoints.length} 个接口`,
          );
        } catch (workerError) {
          const message = workerError instanceof Error ? workerError.message : "AI 接口发现失败";
          console.error(`[ApiV2] discover-endpoints job ${job.id} failed:`, workerError);
          await apiAutomationV2Store.failJob(projectId, job.id, message).catch(() => {});
        }
      })();
    } catch (error) {
      sendError(response, error, "启动 AI 接口发现任务失败", 400);
    }
  });

  // ==========================================================================
  // 2. 测试数据 (Datasets)
  // ==========================================================================

  app.get("/api/api-v2/datasets", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const datasets = await apiAutomationV2Store.listDatasets(projectId);
      response.json({ datasets });
    } catch (error) {
      sendError(response, error, "无法读取测试数据集列表", 500);
    }
  });

  app.get("/api/api-v2/datasets/:id/impact", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const dataset = await apiAutomationV2Store.getDataset(projectId, request.params.id);
      if (!dataset) {
        response.status(404).json({ error: `数据集 ${request.params.id} 不存在` });
        return;
      }
      const referencingScenarios = await apiAutomationV2Store.findReferencingScenariosForDataset(
        projectId,
        dataset.id,
      );
      response.json({ dataset, referencingScenarios });
    } catch (error) {
      sendError(response, error, "无法查询数据集影响范围", 500);
    }
  });

  app.post("/api/api-v2/datasets", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const rawBody = { ...((request.body ?? {}) as Record<string, unknown>) };
      delete rawBody.projectId;
      const parsed = ApiDatasetInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        response.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }
      const actor = getActor(request);
      const dataset = await apiAutomationV2Store.createDataset({
        ...parsed.data,
        projectId,
        createdBy: actor,
      });
      response.status(201).json({ dataset });
    } catch (error) {
      sendError(response, error, "创建数据集失败", 400);
    }
  });

  app.put("/api/api-v2/datasets/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const rawBody = { ...((request.body ?? {}) as Record<string, unknown>) };
      delete rawBody.projectId;
      const parsed = ApiDatasetInputSchema.partial().safeParse(rawBody);
      if (!parsed.success) {
        response.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }
      const dataset = await apiAutomationV2Store.updateDataset(projectId, request.params.id, parsed.data);
      response.json({ dataset });
    } catch (error) {
      sendError(response, error, "更新数据集失败", 400);
    }
  });

  app.delete("/api/api-v2/datasets/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const deleted = await apiAutomationV2Store.deleteDataset(projectId, request.params.id);
      if (!deleted) {
        response.status(404).json({ error: `数据集 ${request.params.id} 不存在` });
        return;
      }
      response.json({ deleted: true });
    } catch (error) {
      sendError(response, error, "删除数据集失败", 400);
    }
  });

  app.post("/api/api-v2/datasets/generate-from-schema", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;

      const parsedBody = GenerateDatasetFromSchemaBodySchema.safeParse({
        ...((request.body ?? {}) as Record<string, unknown>),
        projectId,
      });
      if (!parsedBody.success) {
        response.status(400).json({ error: formatZodError(parsedBody.error) });
        return;
      }

      const input = parsedBody.data;
      const saveMode = input.saveMode ?? "preview";
      let draft: GeneratedDatasetDraft;

      if (input.source === "endpoint") {
        const endpoint = await apiAutomationV2Store.getEndpoint(projectId, input.endpointId);
        if (!endpoint) {
          response.status(404).json({ error: `接口 ${input.endpointId} 不存在` });
          return;
        }
        draft = generateDatasetFromEndpointSchema({
          endpointName: endpoint.name,
          module: endpoint.module,
          method: endpoint.method,
          path: endpoint.path,
          requestSchema: endpoint.requestSchema,
          defaultBody: endpoint.defaultBody,
          modes: input.modes,
          datasetName: input.datasetName,
        });
      } else {
        draft = generateDatasetFromFieldRules({
          datasetName: input.datasetName,
          module: input.module,
          description: input.description,
          count: input.count,
          rules: input.rules as DataFactoryFieldRule[],
        });
      }

      if (saveMode === "preview") {
        response.json({ draft });
        return;
      }

      const actor = getActor(request);
      if (saveMode === "create") {
        try {
          const dataset = await apiAutomationV2Store.createDataset({
            ...draft,
            projectId,
            createdBy: actor,
          });
          response.status(201).json({ draft, dataset });
          return;
        } catch (createErr) {
          if (createErr instanceof ApiV2StoreError && createErr.statusCode === 409) {
            response.status(409).json({
              error: "数据集名称已存在，请换个名称或选择追加到现有数据集",
              code: createErr.code,
            });
            return;
          }
          throw createErr;
        }
      }

      // saveMode === "append"
      const targetDatasetId = input.targetDatasetId?.trim();
      if (!targetDatasetId) {
        response.status(400).json({ error: "追加模式必须指定 targetDatasetId" });
        return;
      }
      const existing = await apiAutomationV2Store.getDataset(projectId, targetDatasetId);
      if (!existing) {
        response.status(404).json({ error: `目标数据集 ${targetDatasetId} 不存在` });
        return;
      }
      const merged = mergeDatasetColumnsAndRows(
        existing.columns,
        existing.rows,
        draft.columns,
        draft.rows,
        { skipDuplicateRows: false },
      );
      const dataset = await apiAutomationV2Store.updateDataset(projectId, existing.id, {
        columns: merged.columns,
        rows: merged.rows,
      });
      response.json({ draft, dataset });
    } catch (error) {
      sendError(response, error, "基于 Schema/规则生成测试数据集失败", 400);
    }
  });

  app.post("/api/api-v2/jobs/generate-datasets", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;

      const parsedBody = GenerateDatasetsJobBodySchema.safeParse({
        ...((request.body ?? {}) as Record<string, unknown>),
        projectId,
      });
      if (!parsedBody.success) {
        response.status(400).json({ error: formatZodError(parsedBody.error) });
        return;
      }

      const { approvedSuiteId, module: moduleFilter, userHint } = parsedBody.data;
      const approvedSuite = await testDesignV2Store.getApprovedSuite(approvedSuiteId);
      if (!approvedSuite) {
        response.status(400).json({ error: "所选测试用例集不存在或尚未批准冻结" });
        return;
      }
      if (approvedSuite.projectId !== projectId) {
        response.status(409).json({ error: "所选测试用例集不属于当前项目" });
        return;
      }

      const allCases = approvedSuite.document.cases;
      let selectedCases = allCases;
      if (parsedBody.data.testCaseIds && parsedBody.data.testCaseIds.length > 0) {
        const uniqueIds = Array.from(new Set(parsedBody.data.testCaseIds));
        const caseById = new Map(allCases.map((tc) => [tc.id, tc]));
        const missingIds = uniqueIds.filter((id) => !caseById.has(id));
        if (missingIds.length > 0) {
          response.status(400).json({ error: `以下测试用例 ID 不属于所选用例集：${missingIds.join("、")}` });
          return;
        }
        selectedCases = uniqueIds.map((id) => caseById.get(id)!);
      } else {
        const scoped = moduleFilter
          ? allCases.filter((tc) => tc.module === moduleFilter)
          : allCases;
        const nonPureAi = scoped.filter((tc) => tc.ai_evaluation === null);
        selectedCases = (nonPureAi.length > 0 ? nonPureAi : scoped).slice(0, 30);
      }

      if (selectedCases.length === 0) {
        response.status(400).json({ error: "所选范围内没有可用于 AI 造数的测试用例" });
        return;
      }

      const modelSettings = await resolveProjectModelSettings(projectId);
      const actor = getActor(request);
      const job = await apiAutomationV2Store.createJob({
        projectId,
        kind: "generate_datasets",
        status: "running",
        stage: "queued",
        stageDetail: `后台任务已启动，准备基于 ${selectedCases.length} 条测试用例智能生成测试数据集...`,
        progress: 5,
        metadata: {
          approvedSuiteId,
          testCaseIds: selectedCases.map((tc) => tc.id),
          module: moduleFilter ?? null,
          model: modelSettings.model,
        },
        createdBy: actor,
      });

      response.status(202).json({ job });

      void (async () => {
        try {
          const [endpoints, existingDatasets] = await Promise.all([
            apiAutomationV2Store.listEndpoints(projectId),
            apiAutomationV2Store.listDatasets(projectId),
          ]);

          await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
            stage: "generating",
            stageDetail: `正在调用模型为 ${selectedCases.length} 条测试用例设计共享测试数据集...`,
            progress: 35,
          }).catch(() => {});

          const generated = await generateDatasetsWithAi({
            projectId,
            approvedSuiteId,
            testCases: selectedCases,
            endpoints: endpoints.map((ep) => ({
              id: ep.id,
              method: ep.method,
              path: ep.path,
              name: ep.name,
              module: ep.module,
              summary: ep.summary,
              requestSchema: ep.requestSchema,
              responseSchemas: ep.responseSchemas,
              defaultBody: ep.defaultBody,
            })),
            existingDatasets: existingDatasets.map((ds) => ({
              name: ds.name,
              module: ds.module,
              columns: ds.columns,
            })),
            userHint,
            modelSettings,
            modelFactory: deps?.modelFactory,
          });

          await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
            stage: "persisting",
            stageDetail: `已生成 ${generated.datasets.length} 个测试数据集，正在写入数据集库...`,
            progress: 80,
          }).catch(() => {});

          const existingByName = new Map(existingDatasets.map((ds) => [ds.name, ds]));
          const createdDatasetIds: string[] = [];
          const updatedDatasetIds: string[] = [];

          for (const dsInput of generated.datasets) {
            const normalizedInput = {
              ...dsInput,
              module: dsInput.module || moduleFilter || "default",
            };
            let existing = existingByName.get(normalizedInput.name);
            if (!existing) {
              try {
                const created = await apiAutomationV2Store.createDataset({
                  ...normalizedInput,
                  projectId,
                  createdBy: actor,
                });
                createdDatasetIds.push(created.id);
                existingByName.set(created.name, created);
                continue;
              } catch (createErr) {
                if (createErr instanceof ApiV2StoreError && createErr.statusCode === 409) {
                  const refreshed = await apiAutomationV2Store.listDatasets(projectId);
                  existing = refreshed.find((item) => item.name === normalizedInput.name);
                  if (existing) {
                    existingByName.set(existing.name, existing);
                  } else {
                    throw createErr;
                  }
                } else {
                  throw createErr;
                }
              }
            }

            if (existing) {
              const merged = mergeDatasetColumnsAndRows(
                existing.columns,
                existing.rows,
                normalizedInput.columns,
                normalizedInput.rows,
                { skipDuplicateRows: true },
              );
              if (merged.addedRowCount > 0 || merged.columns.length > existing.columns.length) {
                const updated = await apiAutomationV2Store.updateDataset(projectId, existing.id, {
                  columns: merged.columns,
                  rows: merged.rows,
                });
                existingByName.set(updated.name, updated);
                if (!updatedDatasetIds.includes(updated.id)) {
                  updatedDatasetIds.push(updated.id);
                }
              }
            }
          }

          await apiAutomationV2Store.completeJob(
            projectId,
            job.id,
            {
              createdDatasetIds,
              updatedDatasetIds,
              count: createdDatasetIds.length + updatedDatasetIds.length,
              usage: generated.usage,
            },
            `已完成 AI 测试数据生成：新建 ${createdDatasetIds.length} 个，追加更新 ${updatedDatasetIds.length} 个数据集`,
          );
        } catch (workerError) {
          const message = workerError instanceof Error ? workerError.message : "AI 测试数据生成失败";
          console.error(`[ApiV2] generate-datasets job ${job.id} failed:`, workerError);
          await apiAutomationV2Store.failJob(projectId, job.id, message).catch(() => {});
        }
      })();
    } catch (error) {
      sendError(response, error, "启动 AI 测试数据生成任务失败", 400);
    }
  });

  // ==========================================================================
  // 3. TestCase & 公共组件 (Scenarios & Runs)
  // ==========================================================================

  app.get("/api/api-v2/scenarios", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const assetKindRaw = readQueryString(request, "assetKind");
      const statusRaw = readQueryString(request, "status");
      const approvedSuiteId = readQueryString(request, "approvedSuiteId") || undefined;
      const moduleFilter = readQueryString(request, "module") || undefined;
      const includeSuperseded = readQueryString(request, "includeSuperseded") === "true";

      const assetKind = assetKindRaw ? ApiAssetKindSchema.parse(assetKindRaw) : undefined;
      const status = statusRaw ? ApiScenarioStatusSchema.parse(statusRaw) : undefined;

      const scenarios = await apiAutomationV2Store.listScenarios(projectId, {
        assetKind,
        status,
        approvedSuiteId,
        module: moduleFilter,
        includeSuperseded,
      });
      response.json({ scenarios });
    } catch (error) {
      sendError(response, error, "无法读取场景列表", 400);
    }
  });

  app.get("/api/api-v2/scenarios/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const scenario = await apiAutomationV2Store.getScenario(projectId, request.params.id);
      if (!scenario) {
        response.status(404).json({ error: `场景 ${request.params.id} 不存在` });
        return;
      }
      const [versions, recentRuns] = await Promise.all([
        apiAutomationV2Store.listScenarioLineageVersions(projectId, scenario.lineageId),
        apiAutomationV2Store.listRuns(projectId, { lineageId: scenario.lineageId, limit: 20 }),
      ]);
      response.json({ scenario, versions, recentRuns });
    } catch (error) {
      sendError(response, error, "无法读取场景详情", 500);
    }
  });

  app.post("/api/api-v2/scenarios", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const { document, yamlContent } = parseAndSyncScenarioPayload(body);

      const assetKind =
        body.assetKind !== undefined
          ? ApiAssetKindSchema.parse(body.assetKind)
          : document.asset_kind ?? "testcase";
      let syncedDocument = document;
      let syncedYamlContent = yamlContent;
      if (syncedDocument.asset_kind !== assetKind) {
        syncedDocument = { ...syncedDocument, asset_kind: assetKind };
        syncedYamlContent = serializeScenarioYamlV2(syncedDocument);
      }
      const approvedSuiteId =
        typeof body.approvedSuiteId === "string" && body.approvedSuiteId.trim()
          ? body.approvedSuiteId.trim()
          : null;
      const approvedTestCaseIds = Array.isArray(body.approvedTestCaseIds)
        ? body.approvedTestCaseIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      const moduleName = typeof body.module === "string" && body.module.trim() ? body.module.trim() : "default";
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : syncedDocument.name;
      const description =
        typeof body.description === "string" ? body.description : (syncedDocument.description ?? "");
      const origin = body.origin === "ai_generated" ? "ai_generated" : "manual";
      const actor = getActor(request);

      const scenario = await apiAutomationV2Store.createScenarioDraft({
        projectId,
        assetKind,
        approvedSuiteId,
        approvedTestCaseIds,
        module: moduleName,
        name,
        description,
        origin,
        document: syncedDocument,
        yamlContent: syncedYamlContent,
        createdBy: actor,
      });
      response.status(201).json({ scenario });
    } catch (error) {
      sendError(response, error, "创建场景草稿失败", 400);
    }
  });

  app.put("/api/api-v2/scenarios/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;

      let syncedDoc: { document: ApiScenarioDocumentV2; yamlContent: string } | undefined;
      if (body.document !== undefined || body.yamlContent !== undefined) {
        syncedDoc = parseAndSyncScenarioPayload(body);
      }

      const patch = {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(typeof body.module === "string" ? { module: body.module } : {}),
        ...(body.approvedSuiteId !== undefined
          ? {
              approvedSuiteId:
                typeof body.approvedSuiteId === "string" && body.approvedSuiteId.trim()
                  ? body.approvedSuiteId.trim()
                  : null,
            }
          : {}),
        ...(Array.isArray(body.approvedTestCaseIds)
          ? {
              approvedTestCaseIds: body.approvedTestCaseIds.filter(
                (item): item is string => typeof item === "string" && item.trim().length > 0,
              ),
            }
          : {}),
        ...(Array.isArray(body.unanchoredPaths)
          ? {
              unanchoredPaths: body.unanchoredPaths.filter(
                (item): item is string => typeof item === "string",
              ),
            }
          : {}),
        ...(syncedDoc ? { document: syncedDoc.document, yamlContent: syncedDoc.yamlContent } : {}),
      };

      const scenario = await apiAutomationV2Store.updateScenarioDraft(projectId, request.params.id, patch);
      response.json({ scenario });
    } catch (error) {
      sendError(response, error, "更新场景草稿失败", 400);
    }
  });

  app.post("/api/api-v2/scenarios/:id/derive", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const actor = getActor(request);
      const scenario = await apiAutomationV2Store.deriveDraftFromApproved(projectId, request.params.id, actor);
      response.status(201).json({ scenario });
    } catch (error) {
      sendError(response, error, "派生新草稿失败", 400);
    }
  });

  app.post("/api/api-v2/scenarios/:id/approve", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "approve");
      if (!projectId) return;
      const actor = getActor(request);
      const scenario = await apiAutomationV2Store.approveScenario(projectId, request.params.id, actor);
      response.json({ scenario });
    } catch (error) {
      sendError(response, error, "审批场景失败", 400);
    }
  });

  app.delete("/api/api-v2/scenarios/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const deleted = await apiAutomationV2Store.deleteDraftScenario(projectId, request.params.id);
      if (!deleted) {
        response.status(404).json({ error: `场景 ${request.params.id} 不存在` });
        return;
      }
      response.json({ deleted: true });
    } catch (error) {
      if (error instanceof ApiV2StoreError && error.code === "IMMUTABLE_SCENARIO") {
        response.status(400).json({ error: error.message, code: error.code });
        return;
      }
      sendError(response, error, "删除场景草稿失败", 400);
    }
  });

  app.post("/api/api-v2/scenarios/:id/run", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const runMode: ApiRunMode =
        body.runMode !== undefined ? ApiRunModeSchema.parse(body.runMode) : "debug";
      const runtimeAuth = parseRuntimeAuthInput(body.runtimeAuth);
      const envCtx = await resolveExecutionEnvironment(
        projectId,
        typeof body.environmentId === "string" ? body.environmentId : "",
      );

      const scenario = await apiAutomationV2Store.getScenario(projectId, request.params.id);
      if (!scenario) {
        response.status(404).json({ error: `场景 ${request.params.id} 不存在` });
        return;
      }

      // Drafts and superseded versions can ONLY execute in debug mode
      if (runMode === "regression" && scenario.status !== "approved") {
        response.status(400).json({
          error: "仅已批准（approved）版本的场景允许执行 regression 回归运行；草稿或已替代版本仅支持 debug 调试运行",
        });
        return;
      }

      const execCtx = await loadProjectExecutionContext(projectId, runMode);
      const startedAt = new Date();
      const result = await runApiScenarioV2({
        document: scenario.document,
        baseUrl: envCtx.targetBaseUrl,
        envVariables: envCtx.envVariables,
        envHeaders: envCtx.envHeaders,
        runtimeAuth,
        endpointsById: execCtx.endpointsById,
        endpointsByKey: execCtx.endpointsByKey,
        datasetsById: execCtx.datasetsById,
        datasetsByName: execCtx.datasetsByName,
        componentsByLineageId: execCtx.componentsByLineageId,
        componentsByName: execCtx.componentsByName,
        fetchImpl,
      });
      const finishedAt = new Date();

      const actor = getActor(request);
      const run = await apiAutomationV2Store.saveRun({
        projectId,
        scenarioId: scenario.id,
        lineageId: scenario.lineageId,
        scenarioVersion: scenario.version,
        scenarioName: scenario.name,
        environmentId: envCtx.environment.id,
        approvedSuiteId: scenario.approvedSuiteId,
        runMode,
        targetBaseUrl: envCtx.targetBaseUrl,
        triggeredBy: actor,
        result: sanitizeRunResultForPersistence(result),
        startedAt,
        finishedAt,
      });

      response.json({ run });
    } catch (error) {
      sendError(response, error, "执行场景失败", 400);
    }
  });

  app.post("/api/api-v2/scenarios/:id/ai-fix", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const runId = typeof body.runId === "string" && body.runId.trim() ? body.runId.trim() : undefined;
      const userHint = typeof body.userHint === "string" && body.userHint.trim() ? body.userHint.trim() : undefined;

      const scenario = await apiAutomationV2Store.getScenario(projectId, request.params.id);
      if (!scenario) {
        response.status(404).json({ error: `场景 ${request.params.id} 不存在` });
        return;
      }
      if (scenario.status !== "draft") {
        response.status(409).json({ error: "仅草稿（draft）状态的场景允许 AI 修复，请先从已批准版本派生草稿" });
        return;
      }

      let failedRun = null;
      if (runId) {
        const candidate = await apiAutomationV2Store.getRun(projectId, runId);
        if (!candidate || (candidate.scenarioId !== scenario.id && candidate.lineageId !== scenario.lineageId)) {
          response.status(404).json({ error: `未找到关联的运行记录 ${runId}` });
          return;
        }
        if (candidate.status === "passed") {
          response.status(400).json({ error: "指定的运行记录已通过，无需 AI 修复" });
          return;
        }
        failedRun = candidate;
      } else {
        const recentRuns = await apiAutomationV2Store.listRuns(projectId, {
          scenarioId: scenario.id,
          limit: 20,
        });
        failedRun = recentRuns.find((r) => r.status !== "passed") ?? null;
        if (!failedRun) {
          response.status(400).json({ error: "该草稿尚无失败的运行记录，请先执行一次调试运行后再发起 AI 修复" });
          return;
        }
      }

      const modelSettings = await resolveProjectModelSettings(projectId);
      const [endpoints, datasets] = await Promise.all([
        apiAutomationV2Store.listEndpoints(projectId),
        apiAutomationV2Store.listDatasets(projectId),
      ]);

      const repaired = await repairApiScenarioWithAi({
        projectId,
        scenario: {
          id: scenario.id,
          name: scenario.name,
          module: scenario.module,
          document: scenario.document,
          yamlContent: scenario.yamlContent,
        },
        failedRun: {
          status: failedRun.status,
          targetBaseUrl: failedRun.targetBaseUrl,
          error: failedRun.error,
          items: failedRun.items,
        },
        endpoints: endpoints.map((ep) => ({
          id: ep.id,
          method: ep.method,
          path: ep.path,
          name: ep.name,
          requestSchema: ep.requestSchema,
          responseSchemas: ep.responseSchemas,
          defaultBody: ep.defaultBody,
        })),
        datasets: datasets.map((ds) => ({
          id: ds.id,
          name: ds.name,
          columns: ds.columns,
        })),
        userHint,
        modelSettings,
        modelFactory: deps?.modelFactory,
      });

      const updated = await apiAutomationV2Store.updateScenarioDraft(projectId, scenario.id, {
        document: repaired.document,
        yamlContent: repaired.yamlContent,
        unanchoredPaths: repaired.unanchoredPaths,
      });

      response.json({
        scenario: updated,
        changeSummary: repaired.changeSummary,
        usage: repaired.usage,
      });
    } catch (error) {
      sendError(response, error, "AI 修复场景失败", 400);
    }
  });

  app.post("/api/api-v2/jobs/generate-scenarios", async (request, response) => {
    try {
      if (!request.user) {
        response.status(401).json({ error: "请先登录 TestMesh" });
        return;
      }
      const parsedBody = GenerateScenariosBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        response.status(400).json({ error: formatZodError(parsedBody.error) });
        return;
      }
      const { projectId: rawProjectId, approvedSuiteId, includeSuggestedDatasets } = parsedBody.data;
      const testCaseIds = Array.from(new Set(parsedBody.data.testCaseIds));
      const projectId = await requireProjectAccess(request, response, "write", rawProjectId);
      if (!projectId) return;

      const approvedSuite = await testDesignV2Store.getApprovedSuite(approvedSuiteId);
      if (!approvedSuite) {
        response.status(400).json({ error: "所选测试用例集不存在或尚未批准冻结" });
        return;
      }
      if (approvedSuite.projectId !== projectId) {
        response.status(409).json({ error: "所选测试用例集不属于当前项目" });
        return;
      }

      const caseById = new Map(approvedSuite.document.cases.map((tc) => [tc.id, tc]));
      const missingIds = testCaseIds.filter((id) => !caseById.has(id));
      if (missingIds.length > 0) {
        response.status(400).json({ error: `以下测试用例 ID 不属于所选用例集：${missingIds.join("、")}` });
        return;
      }
      const selectedCases = testCaseIds.map((id) => caseById.get(id)!);

      const modelSettings = await resolveProjectModelSettings(projectId);
      const actor = getActor(request);
      const saveSuggested = includeSuggestedDatasets !== false;

      const job = await apiAutomationV2Store.createJob({
        projectId,
        kind: "generate_scenarios",
        status: "running",
        stage: "queued",
        stageDetail: `后台任务已启动，准备为 ${selectedCases.length} 条测试用例生成 API 自动化场景...`,
        progress: 5,
        metadata: {
          approvedSuiteId,
          testCaseIds,
          includeSuggestedDatasets: saveSuggested,
          model: modelSettings.model,
        },
        createdBy: actor,
      });

      response.status(202).json({ job });

      void (async () => {
        try {
          const [endpoints, datasets, components] = await Promise.all([
            apiAutomationV2Store.listEndpoints(projectId),
            apiAutomationV2Store.listDatasets(projectId),
            apiAutomationV2Store.listScenarios(projectId, { assetKind: "component" }),
          ]);

          const uniqueComponentsByLineage = new Map<string, ApiV2ScenarioRecord>();
          for (const comp of components) {
            if (comp.status === "superseded") continue;
            const prev = uniqueComponentsByLineage.get(comp.lineageId);
            if (
              !prev ||
              comp.version > prev.version ||
              (comp.version === prev.version && comp.status === "approved")
            ) {
              uniqueComponentsByLineage.set(comp.lineageId, comp);
            }
          }

          const generated = await generateApiScenariosFromSuiteV2({
            projectId,
            approvedSuiteId,
            testCases: selectedCases,
            endpoints: endpoints.map((ep) => ({
              id: ep.id,
              method: ep.method,
              path: ep.path,
              name: ep.name,
              module: ep.module,
              summary: ep.summary,
              requestSchema: ep.requestSchema,
              responseSchemas: ep.responseSchemas,
              defaultBody: ep.defaultBody,
            })),
            datasets: datasets.map((ds) => {
              const enabledRows = ds.rows.filter((r) => r.enabled !== false);
              return {
                id: ds.id,
                name: ds.name,
                module: ds.module,
                columns: ds.columns,
                sampleRow: enabledRows[0]?.variables ?? ds.rows[0]?.variables,
                rows: enabledRows.slice(0, 30).map((r) => ({
                  name: r.name,
                  tags: r.tags ?? [],
                  variables: r.variables,
                })),
              };
            }),
            components: Array.from(uniqueComponentsByLineage.values()).map((comp) => ({
              lineageId: comp.lineageId,
              name: comp.name,
              description: comp.description,
            })),
            modelSettings,
            modelFactory: deps?.modelFactory,
            onProgress: async (p) => {
              const pct = p.total > 0 ? 10 + Math.round((p.completed / p.total) * 70) : 50;
              await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
                stage: "generating",
                stageDetail: p.message,
                progress: pct,
              }).catch(() => {});
            },
          });

          await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
            stage: "persisting",
            stageDetail: `已生成 ${generated.generated.length} 条场景，正在保存数据集与草稿...`,
            progress: 85,
          }).catch(() => {});

          const createdDatasetIds: string[] = [];
          if (saveSuggested && generated.suggestedDatasets.length > 0) {
            const existingNames = new Set(datasets.map((ds) => ds.name));
            for (const suggested of generated.suggestedDatasets) {
              if (existingNames.has(suggested.name)) continue;
              try {
                const createdDs = await apiAutomationV2Store.createDataset({
                  ...suggested,
                  projectId,
                  createdBy: actor,
                });
                createdDatasetIds.push(createdDs.id);
                existingNames.add(createdDs.name);
              } catch (dsError) {
                if (dsError instanceof ApiV2StoreError && dsError.statusCode === 409) {
                  continue;
                }
                throw dsError;
              }
            }
          }

          const scenarioIds: string[] = [];
          for (const item of generated.generated) {
            const saved = await apiAutomationV2Store.upsertAiScenarioDraft({
              projectId,
              assetKind: "testcase",
              approvedSuiteId,
              approvedTestCaseIds: [item.testCaseId],
              primaryTestCaseId: item.testCaseId,
              module: item.module,
              name: item.document.name,
              description: item.document.description,
              origin: "ai_generated",
              document: item.document,
              yamlContent: item.yamlContent,
              unanchoredPaths: item.unanchoredPaths,
              trace: generated.observability ?? undefined,
              promptVersion: generated.promptVersion,
              promptSha256: generated.promptSha256,
              createdBy: actor,
            });
            scenarioIds.push(saved.id);
          }

          await apiAutomationV2Store.completeJob(
            projectId,
            job.id,
            {
              scenarioIds,
              createdDatasetIds,
              count: scenarioIds.length,
              usage: generated.usage,
            },
            `已成功生成并保存 ${scenarioIds.length} 条 API 场景草稿`,
          );
        } catch (workerError) {
          const message = workerError instanceof Error ? workerError.message : "AI 场景生成失败";
          console.error(`[ApiV2] generate-scenarios job ${job.id} failed:`, workerError);
          await apiAutomationV2Store.failJob(projectId, job.id, message).catch(() => {});
        }
      })();
    } catch (error) {
      sendError(response, error, "启动 AI 场景生成任务失败", 400);
    }
  });

  app.get("/api/api-v2/runs", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const scenarioId = readQueryString(request, "scenarioId") || undefined;
      const lineageId = readQueryString(request, "lineageId") || undefined;
      const suiteRunId = readQueryString(request, "suiteRunId") || undefined;
      const runModeRaw = readQueryString(request, "runMode");
      const runMode = runModeRaw ? ApiRunModeSchema.parse(runModeRaw) : undefined;
      const limit = readOptionalPositiveInt(readQueryString(request, "limit"));

      const runs = await apiAutomationV2Store.listRuns(projectId, {
        scenarioId,
        lineageId,
        suiteRunId,
        runMode,
        limit,
      });
      response.json({ runs });
    } catch (error) {
      sendError(response, error, "无法读取运行记录列表", 400);
    }
  });

  app.get("/api/api-v2/runs/:id", async (request, response) => {
    try {
      if (!request.user) {
        response.status(401).json({ error: "请先登录 TestMesh" });
        return;
      }
      const queryProjectId = readQueryString(request, "projectId");
      if (queryProjectId) {
        const allowed = await ensureProjectAccess(accessControlStore, request, response, queryProjectId);
        if (!allowed) return;
        const run = await apiAutomationV2Store.getRun(queryProjectId, request.params.id);
        if (!run) {
          response.status(404).json({ error: `运行记录 ${request.params.id} 不存在` });
          return;
        }
        response.json({ run });
        return;
      }

      const run = await apiAutomationV2Store.getRunById(request.params.id);
      if (!run) {
        response.status(404).json({ error: `运行记录 ${request.params.id} 不存在` });
        return;
      }
      const allowed = await ensureProjectAccess(accessControlStore, request, response, run.projectId);
      if (!allowed) return;
      response.json({ run });
    } catch (error) {
      sendError(response, error, "无法读取运行记录详情", 500);
    }
  });

  // ==========================================================================
  // 4. Test Suite (Suites & Suite Runs)
  // ==========================================================================

  app.get("/api/api-v2/suites", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const suites = await apiAutomationV2Store.listSuites(projectId);
      response.json({ suites });
    } catch (error) {
      sendError(response, error, "无法读取测试套件列表", 500);
    }
  });

  app.post("/api/api-v2/suites", async (request, response) => {
    try {
      if (!request.user) {
        response.status(401).json({ error: "请先登录 TestMesh" });
        return;
      }
      const parsed = SuiteCreateBodySchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }
      const projectId = await requireProjectAccess(request, response, "write", parsed.data.projectId);
      if (!projectId) return;

      const actor = getActor(request);
      const suite = await apiAutomationV2Store.createSuite({
        projectId,
        name: parsed.data.name,
        description: parsed.data.description,
        approvedSuiteId: parsed.data.approvedSuiteId ?? null,
        scenarioLineageIds: parsed.data.scenarioLineageIds ?? [],
        beforeAllComponentRefs:
          parsed.data.beforeAllComponentRefs ?? parsed.data.beforeAllComponentLineageIds ?? [],
        afterAllComponentRefs:
          parsed.data.afterAllComponentRefs ?? parsed.data.afterAllComponentLineageIds ?? [],
        environmentId: parsed.data.environmentId ?? null,
        stopOnFailure: parsed.data.stopOnFailure ?? false,
        createdBy: actor,
      });
      response.status(201).json({ suite });
    } catch (error) {
      sendError(response, error, "创建测试套件失败", 400);
    }
  });

  app.put("/api/api-v2/suites/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const parsed = SuiteUpdateBodySchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }

      const beforeAll =
        parsed.data.beforeAllComponentRefs !== undefined
          ? parsed.data.beforeAllComponentRefs
          : parsed.data.beforeAllComponentLineageIds;
      const afterAll =
        parsed.data.afterAllComponentRefs !== undefined
          ? parsed.data.afterAllComponentRefs
          : parsed.data.afterAllComponentLineageIds;

      const suite = await apiAutomationV2Store.updateSuite(projectId, request.params.id, {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
        ...(parsed.data.approvedSuiteId !== undefined
          ? { approvedSuiteId: parsed.data.approvedSuiteId }
          : {}),
        ...(parsed.data.scenarioLineageIds !== undefined
          ? { scenarioLineageIds: parsed.data.scenarioLineageIds }
          : {}),
        ...(beforeAll !== undefined ? { beforeAllComponentRefs: beforeAll } : {}),
        ...(afterAll !== undefined ? { afterAllComponentRefs: afterAll } : {}),
        ...(parsed.data.environmentId !== undefined ? { environmentId: parsed.data.environmentId } : {}),
        ...(parsed.data.stopOnFailure !== undefined ? { stopOnFailure: parsed.data.stopOnFailure } : {}),
      });
      response.json({ suite });
    } catch (error) {
      sendError(response, error, "更新测试套件失败", 400);
    }
  });

  app.delete("/api/api-v2/suites/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const deleted = await apiAutomationV2Store.deleteSuite(projectId, request.params.id);
      if (!deleted) {
        response.status(404).json({ error: `测试套件 ${request.params.id} 不存在` });
        return;
      }
      response.json({ deleted: true });
    } catch (error) {
      sendError(response, error, "删除测试套件失败", 400);
    }
  });

  app.post("/api/api-v2/suites/:id/run", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "write");
      if (!projectId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const runMode: ApiRunMode =
        body.runMode !== undefined ? ApiRunModeSchema.parse(body.runMode) : "debug";
      const runtimeAuth = parseRuntimeAuthInput(body.runtimeAuth);

      const suite = await apiAutomationV2Store.getSuite(projectId, request.params.id);
      if (!suite) {
        response.status(404).json({ error: `测试套件 ${request.params.id} 不存在` });
        return;
      }

      const effectiveEnvId =
        typeof body.environmentId === "string" && body.environmentId.trim()
          ? body.environmentId.trim()
          : suite.environmentId;
      const envCtx = await resolveExecutionEnvironment(projectId, effectiveEnvId);

      if (suite.scenarioLineageIds.length === 0) {
        response.status(400).json({ error: "测试套件未包含任何场景，无法运行" });
        return;
      }

      // Resolve exact target version per lineage BEFORE returning 202
      const resolvedScenarios: ApiV2ScenarioRecord[] = [];
      const missingLineages: string[] = [];
      for (const lineageId of suite.scenarioLineageIds) {
        if (runMode === "regression") {
          const approved = await apiAutomationV2Store.getActiveApprovedByLineage(projectId, lineageId);
          if (!approved) {
            missingLineages.push(lineageId);
          } else {
            resolvedScenarios.push(approved);
          }
        } else {
          const versions = await apiAutomationV2Store.listScenarioLineageVersions(projectId, lineageId);
          const active =
            versions.find((v) => v.status === "draft") ??
            versions.find((v) => v.status === "approved") ??
            null;
          if (!active) {
            missingLineages.push(lineageId);
          } else {
            resolvedScenarios.push(active);
          }
        }
      }

      if (missingLineages.length > 0) {
        response.status(400).json({
          error:
            runMode === "regression"
              ? `regression 回归模式要求所有场景均已批准，以下谱系缺少 approved 版本：${missingLineages.join("、")}`
              : `以下场景谱系不存在或无可执行版本：${missingLineages.join("、")}`,
        });
        return;
      }

      const requestedConcurrency =
        typeof body.concurrency === "number" && Number.isFinite(body.concurrency)
          ? Math.round(body.concurrency)
          : suite.stopOnFailure
            ? 1
            : 3;
      const effectiveConcurrency = Math.min(6, Math.max(1, requestedConcurrency));

      const actor = getActor(request);
      const suiteStartedAt = new Date();
      const suiteRun = await apiAutomationV2Store.createSuiteRun({
        projectId,
        suiteId: suite.id,
        suiteName: suite.name,
        approvedSuiteId: suite.approvedSuiteId,
        environmentId: envCtx.environment.id,
        runMode,
        targetBaseUrl: envCtx.targetBaseUrl,
        totalScenarios: resolvedScenarios.length,
        triggeredBy: actor,
        startedAt: suiteStartedAt,
      });

      const job = await apiAutomationV2Store.createJob({
        projectId,
        kind: "suite_run",
        status: "running",
        stage: "queued",
        stageDetail: `套件 "${suite.name}" 已启动，共 ${resolvedScenarios.length} 个场景待执行...`,
        progress: 0,
        metadata: {
          suiteId: suite.id,
          suiteName: suite.name,
          suiteRunId: suiteRun.id,
          environmentId: envCtx.environment.id,
          runMode,
          totalScenarios: resolvedScenarios.length,
          concurrency: effectiveConcurrency,
        },
        createdBy: actor,
      });

      response.status(202).json({ job, suiteRun });

      void (async () => {
        const startedMs = suiteStartedAt.getTime();
        let beforeAllItems: ApiStepExecutionResultV2[] = [];
        let afterAllItems: ApiStepExecutionResultV2[] = [];
        let beforeAllFailed = false;
        let suiteError = "";
        let passedScenarios = 0;
        let failedScenarios = 0;
        let errorScenarios = 0;
        const runIds: string[] = [];

        try {
          const execCtx = await loadProjectExecutionContext(projectId, runMode);
          let sharedVars: Record<string, unknown> = { ...envCtx.envVariables };

          try {
            if (suite.beforeAllComponentRefs.length > 0) {
              await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
                stage: "before_all",
                stageDetail: "正在执行 suite before_all 前置组件...",
                progress: 5,
              }).catch(() => {});

              const beforeRes = await runComponentRefsV2({
                componentRefs: suite.beforeAllComponentRefs,
                phase: "setup",
                baseUrl: envCtx.targetBaseUrl,
                variables: sharedVars,
                envHeaders: envCtx.envHeaders,
                runtimeAuth,
                endpointsById: execCtx.endpointsById,
                endpointsByKey: execCtx.endpointsByKey,
                componentsByLineageId: execCtx.componentsByLineageId,
                componentsByName: execCtx.componentsByName,
                fetchImpl,
                dataCaseName: "__before_all__",
              });
              beforeAllItems = beforeRes.items;
              sharedVars = { ...sharedVars, ...beforeRes.variables };
              if (beforeRes.status !== "passed") {
                beforeAllFailed = true;
                suiteError = beforeRes.error ?? "before_all 前置组件执行失败";
              }
            }

            if (!beforeAllFailed) {
              let stopTriggered = false;
              let completedCount = 0;
              const total = resolvedScenarios.length;

              await runBoundedConcurrencyWithStop(
                resolvedScenarios,
                effectiveConcurrency,
                () => stopTriggered,
                async (scenario) => {
                  if (stopTriggered) return;
                  const scenStart = new Date();
                  const scenRes = await runApiScenarioV2({
                    document: scenario.document,
                    baseUrl: envCtx.targetBaseUrl,
                    envVariables: { ...sharedVars },
                    envHeaders: envCtx.envHeaders,
                    runtimeAuth,
                    endpointsById: execCtx.endpointsById,
                    endpointsByKey: execCtx.endpointsByKey,
                    datasetsById: execCtx.datasetsById,
                    datasetsByName: execCtx.datasetsByName,
                    componentsByLineageId: execCtx.componentsByLineageId,
                    componentsByName: execCtx.componentsByName,
                    fetchImpl,
                  });
                  const scenEnd = new Date();

                  const savedRun = await apiAutomationV2Store.saveRun({
                    projectId,
                    scenarioId: scenario.id,
                    lineageId: scenario.lineageId,
                    scenarioVersion: scenario.version,
                    scenarioName: scenario.name,
                    suiteRunId: suiteRun.id,
                    environmentId: envCtx.environment.id,
                    approvedSuiteId: suite.approvedSuiteId ?? scenario.approvedSuiteId,
                    runMode,
                    targetBaseUrl: envCtx.targetBaseUrl,
                    triggeredBy: actor,
                    result: sanitizeRunResultForPersistence(scenRes),
                    startedAt: scenStart,
                    finishedAt: scenEnd,
                  });
                  runIds.push(savedRun.id);

                  if (scenRes.status === "passed") {
                    passedScenarios += 1;
                  } else if (scenRes.status === "failed") {
                    failedScenarios += 1;
                    if (suite.stopOnFailure) stopTriggered = true;
                  } else {
                    errorScenarios += 1;
                    if (suite.stopOnFailure) stopTriggered = true;
                  }

                  completedCount += 1;
                  await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
                    stage: "running_scenarios",
                    stageDetail: `已执行 ${completedCount} / ${total} 个场景（通过 ${passedScenarios}，失败 ${failedScenarios}，异常 ${errorScenarios}）`,
                    progress: 10 + Math.round((completedCount / total) * 80),
                  }).catch(() => {});
                },
              );
            }
          } finally {
            if (suite.afterAllComponentRefs.length > 0) {
              await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
                stage: "after_all",
                stageDetail: "正在执行 suite after_all 后置清理组件...",
                progress: 92,
              }).catch(() => {});
              try {
                const afterRes = await runComponentRefsV2({
                  componentRefs: suite.afterAllComponentRefs,
                  phase: "teardown",
                  baseUrl: envCtx.targetBaseUrl,
                  variables: { ...sharedVars },
                  envHeaders: envCtx.envHeaders,
                  runtimeAuth,
                  endpointsById: execCtx.endpointsById,
                  endpointsByKey: execCtx.endpointsByKey,
                  componentsByLineageId: execCtx.componentsByLineageId,
                  componentsByName: execCtx.componentsByName,
                  fetchImpl,
                  dataCaseName: "__after_all__",
                });
                afterAllItems = afterRes.items;
                if (afterRes.status !== "passed" && !suiteError) {
                  suiteError = afterRes.error ?? "after_all 后置清理组件执行失败";
                }
              } catch (afterErr) {
                const msg = afterErr instanceof Error ? afterErr.message : String(afterErr);
                if (!suiteError) suiteError = `after_all 执行异常：${msg}`;
              }
            }
          }

          const finalStatus: "passed" | "failed" | "error" =
            beforeAllFailed || errorScenarios > 0
              ? "error"
              : failedScenarios > 0 || Boolean(suiteError)
                ? "failed"
                : "passed";

          await apiAutomationV2Store.finishSuiteRun(projectId, suiteRun.id, {
            status: finalStatus,
            totalScenarios: resolvedScenarios.length,
            passedScenarios,
            failedScenarios,
            errorScenarios,
            durationMs: Math.max(0, Date.now() - startedMs),
            beforeAllItems: sanitizeStepItemsForPersistence(beforeAllItems),
            afterAllItems: sanitizeStepItemsForPersistence(afterAllItems),
            error: suiteError,
          });

          await apiAutomationV2Store.completeJob(
            projectId,
            job.id,
            {
              suiteRunId: suiteRun.id,
              status: finalStatus,
              totalScenarios: resolvedScenarios.length,
              passedScenarios,
              failedScenarios,
              errorScenarios,
              runIds,
            },
            `套件运行完成：通过 ${passedScenarios} / 失败 ${failedScenarios} / 异常 ${errorScenarios}`,
          );
        } catch (workerError) {
          const message = workerError instanceof Error ? workerError.message : "测试套件运行失败";
          console.error(`[ApiV2] suite-run job ${job.id} failed:`, workerError);
          await apiAutomationV2Store.finishSuiteRun(projectId, suiteRun.id, {
            status: "error",
            totalScenarios: resolvedScenarios.length,
            passedScenarios,
            failedScenarios,
            errorScenarios: Math.max(errorScenarios, 1),
            durationMs: Math.max(0, Date.now() - startedMs),
            beforeAllItems: sanitizeStepItemsForPersistence(beforeAllItems),
            afterAllItems: sanitizeStepItemsForPersistence(afterAllItems),
            error: message,
          }).catch(() => {});
          await apiAutomationV2Store.failJob(projectId, job.id, message).catch(() => {});
        }
      })();
    } catch (error) {
      sendError(response, error, "启动测试套件运行失败", 400);
    }
  });

  app.get("/api/api-v2/suite-runs", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const suiteId = readQueryString(request, "suiteId") || undefined;
      const runModeRaw = readQueryString(request, "runMode");
      const runMode = runModeRaw ? ApiRunModeSchema.parse(runModeRaw) : undefined;
      const limit = readOptionalPositiveInt(readQueryString(request, "limit"));
      const suiteRuns = await apiAutomationV2Store.listSuiteRuns(projectId, {
        suiteId,
        runMode,
        limit,
      });
      response.json({ suiteRuns });
    } catch (error) {
      sendError(response, error, "无法读取套件运行历史", 400);
    }
  });

  app.get("/api/api-v2/suite-runs/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const suiteRun = await apiAutomationV2Store.getSuiteRun(projectId, request.params.id);
      if (!suiteRun) {
        response.status(404).json({ error: `套件运行记录 ${request.params.id} 不存在` });
        return;
      }
      const runs = await apiAutomationV2Store.listRuns(projectId, {
        suiteRunId: suiteRun.id,
        limit: 500,
      });
      response.json({ suiteRun, runs });
    } catch (error) {
      sendError(response, error, "无法读取套件运行详情", 500);
    }
  });

  // ==========================================================================
  // 5. 契约探索 & 后台任务 (Contract Runs & Jobs)
  // ==========================================================================

  app.get("/api/api-v2/contract-runs", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const specId = readQueryString(request, "specId") || undefined;
      const limit = readOptionalPositiveInt(readQueryString(request, "limit"));
      const contractRuns = await apiAutomationV2Store.listContractRuns(projectId, {
        specId,
        limit,
      });
      response.json({ contractRuns });
    } catch (error) {
      sendError(response, error, "无法读取契约探测历史", 400);
    }
  });

  app.post("/api/api-v2/jobs/schemathesis", async (request, response) => {
    try {
      if (!request.user) {
        response.status(401).json({ error: "请先登录 TestMesh" });
        return;
      }
      const parsedBody = SchemathesisJobBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        response.status(400).json({ error: formatZodError(parsedBody.error) });
        return;
      }
      const input = parsedBody.data;
      const projectId = await requireProjectAccess(request, response, "write", input.projectId);
      if (!projectId) return;

      const envCtx = await resolveExecutionEnvironment(projectId, input.environmentId);
      const runtimeAuth = parseRuntimeAuthInput(input.runtimeAuth);

      const spec = await apiAutomationV2Store.getSpec(projectId, input.specId);
      if (!spec) {
        response.status(404).json({ error: `OpenAPI Spec ${input.specId} 不存在` });
        return;
      }

      const normalizedApprovedSuiteId = input.approvedSuiteId?.trim() || null;
      if (normalizedApprovedSuiteId) {
        const suite = await testDesignV2Store.getApprovedSuite(normalizedApprovedSuiteId);
        if (!suite) {
          response.status(400).json({ error: "所选 approvedSuiteId 不存在或尚未批准冻结" });
          return;
        }
        if (suite.projectId !== projectId) {
          response.status(409).json({ error: "所选 approvedSuiteId 不属于当前项目" });
          return;
        }
      }

      const effectiveRunMode = resolveContractRunModeV2(normalizedApprovedSuiteId, input.runMode);
      const reqHeaders = parseHeaderLines(input.headers);
      const mergedHeaderMap = new Map<string, { name: string; value: string }>();
      for (const h of envCtx.environment.headers ?? []) {
        if (h.name?.trim()) {
          mergedHeaderMap.set(h.name.trim().toLowerCase(), { name: h.name.trim(), value: h.value });
        }
      }
      for (const h of reqHeaders) {
        mergedHeaderMap.set(h.name.toLowerCase(), h);
      }
      const mergedHeaders = Array.from(mergedHeaderMap.values());

      const actor = getActor(request);
      const job = await apiAutomationV2Store.createJob({
        projectId,
        kind: "schemathesis",
        status: "running",
        stage: "queued",
        stageDetail: `后台契约探测任务已启动（${spec.name}，模式：${effectiveRunMode}）...`,
        progress: 5,
        metadata: {
          specId: spec.id,
          specName: spec.name,
          environmentId: envCtx.environment.id,
          approvedSuiteId: normalizedApprovedSuiteId,
          runMode: effectiveRunMode,
        },
        createdBy: actor,
      });

      response.status(202).json({ job });

      void (async () => {
        try {
          await apiAutomationV2Store.updateJobProgress(projectId, job.id, {
            stage: "running",
            stageDetail: `正在对 ${envCtx.targetBaseUrl} 执行 Schemathesis 契约探测...`,
            progress: 25,
          }).catch(() => {});

          const contractRun = await runSchemathesisV2(
            {
              projectId,
              specId: spec.id,
              environmentId: envCtx.environment.id,
              targetBaseUrl: envCtx.targetBaseUrl,
              approvedSuiteId: normalizedApprovedSuiteId,
              runMode: effectiveRunMode,
              includeOperationIds: input.includeOperationIds,
              includePathRegex: input.includePathRegex,
              operationLinks: input.operationLinks,
              maxExamples: input.maxExamples,
              headers: mergedHeaders,
              runtimeAuth,
              triggeredBy: actor,
              executeImpl: deps?.schemathesisExecuteImpl,
            },
            apiAutomationV2Store,
          );

          await apiAutomationV2Store.completeJob(
            projectId,
            job.id,
            {
              contractRunId: contractRun.id,
              status: contractRun.status,
              passedChecks: contractRun.passedChecks,
              failedChecks: contractRun.failedChecks,
            },
            `契约探测完成：通过 ${contractRun.passedChecks} / 失败 ${contractRun.failedChecks}`,
          );
        } catch (workerError) {
          const message = workerError instanceof Error ? workerError.message : "Schemathesis 契约探测失败";
          console.error(`[ApiV2] schemathesis job ${job.id} failed:`, workerError);
          await apiAutomationV2Store.failJob(projectId, job.id, message).catch(() => {});
        }
      })();
    } catch (error) {
      sendError(response, error, "启动 Schemathesis 契约探测任务失败", 400);
    }
  });

  app.get("/api/api-v2/jobs", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const kind = readQueryString(request, "kind") || undefined;
      const statusRaw = readQueryString(request, "status");
      let status: ApiV2JobStatus | undefined;
      if (statusRaw) {
        if (!["pending", "running", "completed", "failed"].includes(statusRaw)) {
          throw new RouteHttpError(
            400,
            `任务状态参数 status 不合法：${statusRaw}（仅支持 pending、running、completed、failed）`,
          );
        }
        status = statusRaw as ApiV2JobStatus;
      }
      const limit = readOptionalPositiveInt(readQueryString(request, "limit"));
      const jobs = await apiAutomationV2Store.listJobs(projectId, { kind, status, limit });
      response.json({ jobs });
    } catch (error) {
      sendError(response, error, "无法读取后台任务列表", 400);
    }
  });

  app.get("/api/api-v2/jobs/:id", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const job = await apiAutomationV2Store.getJob(projectId, request.params.id);
      if (!job) {
        response.status(404).json({ error: `后台任务 ${request.params.id} 不存在` });
        return;
      }
      response.json({ job });
    } catch (error) {
      sendError(response, error, "无法读取后台任务详情", 500);
    }
  });

  // ==========================================================================
  // 6. Frozen V2 Suites Helper (for Tab 3/4/5 picker)
  // ==========================================================================

  app.get("/api/api-v2/approved-v2-suites", async (request, response) => {
    try {
      const projectId = await requireProjectAccess(request, response, "read");
      if (!projectId) return;
      const [allSuites, plans] = await Promise.all([
        testDesignV2Store.listSuites({ projectId }),
        testDesignV2Store.listPlans({ projectId }),
      ]);
      const planTitleById = new Map(plans.map((p) => [p.id, p.title]));
      const suites = allSuites
        .filter((suite) => suite.status === "approved")
        .map((suite) => ({
          id: suite.id,
          planId: suite.planId,
          planTitle: planTitleById.get(suite.planId) ?? "",
          projectId: suite.projectId,
          baselineId: suite.baselineId,
          version: suite.version,
          status: suite.status,
          approvedBy: suite.approvedBy,
          approvedAt: suite.approvedAt,
          createdAt: suite.createdAt,
          caseCount: suite.document.cases.length,
          cases: suite.document.cases.map((tc) => ({
            id: tc.id,
            module: tc.module,
            title: tc.title,
            priority: tc.priority,
            scenario_type: tc.scenario_type,
            isAiCase: tc.ai_evaluation !== null,
          })),
        }));
      response.json({ suites });
    } catch (error) {
      sendError(response, error, "无法读取已批准测试用例集列表", 500);
    }
  });
}
