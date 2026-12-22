import { parse as parseYaml } from "yaml";
import { MAX_OPENAPI_BYTES } from "../openapi.js";
import {
  type ApiHttpMethod,
  isAllowedSensitivePlaceholder,
  isSensitiveKey,
} from "./schema.js";

export interface ParsedOpenApiParameterV2 {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required: boolean;
  description?: string;
  schema?: Record<string, unknown>;
  example?: unknown;
}

export interface ParsedOpenApiOperationV2 {
  operationId?: string;
  method: ApiHttpMethod;
  path: string;
  name: string;
  module: string;
  summary?: string;
  deprecated: boolean;
  parameters: ParsedOpenApiParameterV2[];
  requestSchema: Record<string, unknown> | null;
  responseSchemas: Record<string, Record<string, unknown>>;
  defaultHeaders: Record<string, string>;
  defaultQuery: Record<string, string>;
  defaultBody: unknown;
}

export interface ParsedOpenApiSpecV2 {
  name: string;
  version: string;
  openapiVersion: string;
  operations: ParsedOpenApiOperationV2[];
}

type UnknownRecord = Record<string, unknown>;

const HTTP_METHODS: ReadonlyArray<{ lower: string; upper: ApiHttpMethod }> = [
  { lower: "get", upper: "GET" },
  { lower: "post", upper: "POST" },
  { lower: "put", upper: "PUT" },
  { lower: "patch", upper: "PATCH" },
  { lower: "delete", upper: "DELETE" },
  { lower: "head", upper: "HEAD" },
  { lower: "options", upper: "OPTIONS" },
];

const PARAMETER_LOCATIONS = new Set<ParsedOpenApiParameterV2["in"]>([
  "path",
  "query",
  "header",
  "cookie",
]);

const MAX_REF_DEPTH = 32;
const MAX_SYNTH_DEPTH = 8;

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function decodePointerSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  return decoded.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveLocalPointer(root: UnknownRecord, ref: string): unknown {
  if (!ref.startsWith("#/")) {
    return undefined;
  }
  const segments = ref.slice(2).split("/").map(decodePointerSegment);
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      current = current[idx];
    } else if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function resolveRefsDeep(
  node: unknown,
  root: UnknownRecord,
  activeRefs: Set<string>,
  depth: number,
): unknown {
  if (depth > MAX_REF_DEPTH || node === null || typeof node !== "object") {
    return node;
  }

  if (Array.isArray(node)) {
    return node.map((item) => resolveRefsDeep(item, root, activeRefs, depth + 1));
  }

  const recordNode = node as UnknownRecord;
  if (typeof recordNode.$ref === "string") {
    const ref = recordNode.$ref.trim();
    if (!ref.startsWith("#/")) {
      return { ...recordNode };
    }
    if (activeRefs.has(ref)) {
      // Stop gracefully on recursive schemas without infinite loop.
      return { $ref: ref };
    }
    const target = resolveLocalPointer(root, ref);
    if (target === undefined) {
      return { ...recordNode };
    }
    const nextActive = new Set(activeRefs);
    nextActive.add(ref);
    const resolvedTarget = resolveRefsDeep(target, root, nextActive, depth + 1);

    // Support OpenAPI 3.1 sibling properties alongside $ref.
    const siblings: UnknownRecord = {};
    let hasSiblings = false;
    for (const [key, val] of Object.entries(recordNode)) {
      if (key === "$ref") continue;
      hasSiblings = true;
      siblings[key] = resolveRefsDeep(val, root, activeRefs, depth + 1);
    }

    if (hasSiblings && isRecord(resolvedTarget)) {
      return { ...resolvedTarget, ...siblings };
    }
    return resolvedTarget;
  }

  const resolved: UnknownRecord = {};
  for (const [key, val] of Object.entries(recordNode)) {
    resolved[key] = resolveRefsDeep(val, root, activeRefs, depth + 1);
  }
  return resolved;
}

function extractFirstNamedExample(examples: unknown): unknown {
  if (!isRecord(examples)) return undefined;
  for (const entry of Object.values(examples)) {
    if (isRecord(entry) && entry.value !== undefined) {
      return entry.value;
    }
  }
  return undefined;
}

function pickPreferredMediaEntry(
  content: unknown,
): { mediaType: string; value: UnknownRecord } | null {
  if (!isRecord(content)) return null;
  const entries = Object.entries(content).filter(([, val]) => isRecord(val)) as Array<
    [string, UnknownRecord]
  >;
  if (entries.length === 0) return null;

  const exactJson = entries.find(([mt]) => mt.toLowerCase() === "application/json");
  if (exactJson) return { mediaType: exactJson[0], value: exactJson[1] };

  const jsonWithParams = entries.find(([mt]) =>
    mt.toLowerCase().startsWith("application/json;"),
  );
  if (jsonWithParams) return { mediaType: jsonWithParams[0], value: jsonWithParams[1] };

  const plusJson = entries.find(([mt]) => /^application\/[^;]+\+json/i.test(mt));
  if (plusJson) return { mediaType: plusJson[0], value: plusJson[1] };

  const withSchema = entries.find(([, val]) => isRecord(val.schema));
  if (withSchema) return { mediaType: withSchema[0], value: withSchema[1] };

  return { mediaType: entries[0][0], value: entries[0][1] };
}

function normalizePrimaryType(schema: UnknownRecord): string | undefined {
  if (typeof schema.type === "string") {
    return schema.type;
  }
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.find(
      (item): item is string => typeof item === "string" && item !== "null",
    );
    return nonNull ?? (typeof schema.type[0] === "string" ? schema.type[0] : undefined);
  }
  if (isRecord(schema.properties)) return "object";
  if (schema.items !== undefined) return "array";
  return undefined;
}

function synthesizeExampleFromSchema(schema: UnknownRecord, depth: number): unknown {
  if (depth > MAX_SYNTH_DEPTH) return null;
  if (typeof schema.$ref === "string") return null;

  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) {
    return schema.examples[0];
  }
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const merged: UnknownRecord = {};
    let hasObjectBranch = false;
    for (const branch of schema.allOf) {
      if (!isRecord(branch)) continue;
      const synthesized = synthesizeExampleFromSchema(branch, depth + 1);
      if (isRecord(synthesized)) {
        hasObjectBranch = true;
        Object.assign(merged, synthesized);
      }
    }
    if (hasObjectBranch) return merged;
  }

  const unionBranches = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (unionBranches && unionBranches.length > 0) {
    const firstNonNull = unionBranches.find(
      (branch) => isRecord(branch) && branch.type !== "null",
    );
    if (isRecord(firstNonNull)) {
      return synthesizeExampleFromSchema(firstNonNull, depth + 1);
    }
  }

  const primaryType = normalizePrimaryType(schema);
  switch (primaryType) {
    case "string":
      return "";
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "null":
      return null;
    case "array": {
      if (isRecord(schema.items)) {
        return [synthesizeExampleFromSchema(schema.items, depth + 1)];
      }
      return [];
    }
    case "object": {
      const out: UnknownRecord = {};
      if (isRecord(schema.properties)) {
        for (const [propName, propSchema] of Object.entries(schema.properties)) {
          if (isRecord(propSchema)) {
            out[propName] = synthesizeExampleFromSchema(propSchema, depth + 1);
          } else {
            out[propName] = null;
          }
        }
      }
      return out;
    }
    default:
      return null;
  }
}

function deriveModule(tags: unknown, apiPath: string): string {
  if (Array.isArray(tags)) {
    for (const tag of tags) {
      if (typeof tag === "string" && tag.trim()) {
        return tag.trim();
      }
    }
  }
  const segments = apiPath.split("/").filter(Boolean);
  for (const segment of segments) {
    if (/^v\d+(?:\.\d+)*$/i.test(segment)) continue;
    if (/^\{[^{}]+\}$/.test(segment)) continue;
    return segment;
  }
  return "default";
}

function parseParameterList(
  rawParams: unknown,
  root: UnknownRecord,
): ParsedOpenApiParameterV2[] {
  if (!Array.isArray(rawParams)) return [];
  const parsed: ParsedOpenApiParameterV2[] = [];
  for (const item of rawParams) {
    const resolved = resolveRefsDeep(item, root, new Set<string>(), 0);
    if (!isRecord(resolved)) continue;
    const name = typeof resolved.name === "string" ? resolved.name.trim() : "";
    const location =
      typeof resolved.in === "string"
        ? (resolved.in.trim() as ParsedOpenApiParameterV2["in"])
        : null;
    if (!name || !location || !PARAMETER_LOCATIONS.has(location)) continue;

    const schema = isRecord(resolved.schema) ? resolved.schema : undefined;
    const example =
      resolved.example !== undefined
        ? resolved.example
        : extractFirstNamedExample(resolved.examples) !== undefined
          ? extractFirstNamedExample(resolved.examples)
          : schema?.example !== undefined
            ? schema.example
            : Array.isArray(schema?.examples) && schema.examples.length > 0
              ? schema.examples[0]
              : schema?.default;

    parsed.push({
      name,
      in: location,
      required: location === "path" ? true : Boolean(resolved.required),
      ...(typeof resolved.description === "string" && resolved.description.trim()
        ? { description: resolved.description.trim() }
        : {}),
      ...(schema ? { schema } : {}),
      ...(example !== undefined ? { example } : {}),
    });
  }
  return parsed;
}

function mergeParameters(
  pathParams: ParsedOpenApiParameterV2[],
  opParams: ParsedOpenApiParameterV2[],
): ParsedOpenApiParameterV2[] {
  const map = new Map<string, ParsedOpenApiParameterV2>();
  for (const param of pathParams) {
    map.set(`${param.in}:${param.name}`, param);
  }
  for (const param of opParams) {
    map.set(`${param.in}:${param.name}`, param);
  }
  return Array.from(map.values());
}

function extractParameterDefaultString(param: ParsedOpenApiParameterV2): string | undefined {
  if (param.example !== undefined && param.example !== null) {
    return typeof param.example === "object"
      ? JSON.stringify(param.example)
      : String(param.example);
  }
  if (param.required && param.schema) {
    const synthesized = synthesizeExampleFromSchema(param.schema, 0);
    if (synthesized !== undefined && synthesized !== null) {
      return typeof synthesized === "object"
        ? JSON.stringify(synthesized)
        : String(synthesized);
    }
  }
  return undefined;
}

function sanitizeDefaultBody(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeDefaultBody(item, seen));
    }

    const out: UnknownRecord = {};
    for (const [key, child] of Object.entries(value as UnknownRecord)) {
      if (isSensitiveKey(key)) {
        if (child === null || child === undefined || isAllowedSensitivePlaceholder(child)) {
          out[key] = child;
        } else {
          out[key] = `\${${key}}`;
        }
      } else {
        out[key] = sanitizeDefaultBody(child, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function dereferenceShallow(node: unknown, root: UnknownRecord): unknown {
  let current = node;
  const seen = new Set<string>();
  while (isRecord(current) && typeof current.$ref === "string") {
    const ref = current.$ref.trim();
    if (!ref.startsWith("#/") || seen.has(ref)) break;
    seen.add(ref);
    const target = resolveLocalPointer(root, ref);
    if (target === undefined) break;
    current = target;
  }
  return current;
}

export function parseOpenApi3Rich(content: string): ParsedOpenApiSpecV2 {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("OpenAPI 文档内容不能为空");
  }
  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > MAX_OPENAPI_BYTES) {
    throw new Error(
      `OpenAPI 文档体积超过上限（最大 ${MAX_OPENAPI_BYTES} 字节，当前 ${byteLength} 字节）`,
    );
  }

  let raw: unknown;
  try {
    raw = parseYaml(content);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`OpenAPI JSON/YAML 解析失败：${detail}`, { cause: error });
  }

  if (!isRecord(raw)) {
    throw new Error("OpenAPI 文档根节点必须是对象");
  }

  if (typeof raw.swagger === "string" || typeof raw.swagger === "number") {
    const swaggerVersion =
      typeof raw.swagger === "number" && Number.isInteger(raw.swagger)
        ? `${raw.swagger}.0`
        : String(raw.swagger);
    throw new Error(
      `不支持 Swagger ${swaggerVersion} 文档：请先将文档转换为 OpenAPI 3.0.x 或 3.1.x 格式后再导入`,
    );
  }

  const openapiVersion = typeof raw.openapi === "string" ? raw.openapi.trim() : "";
  if (!/^3\.(0|1)(?:\.\d+)?(?:[-+].*)?$/.test(openapiVersion)) {
    throw new Error(
      `仅支持 OpenAPI 3.0.x / 3.1.x 文档，当前 openapi 版本无效：${openapiVersion || "缺失"}`,
    );
  }

  if (!isRecord(raw.info)) {
    throw new Error("OpenAPI 文档缺少有效的 info 对象");
  }
  const name =
    typeof raw.info.title === "string" && raw.info.title.trim()
      ? raw.info.title.trim()
      : "未命名 API";
  const version = typeof raw.info.version === "string" ? raw.info.version.trim() : "";

  if (!isRecord(raw.paths)) {
    throw new Error("OpenAPI 文档缺少有效的 paths 对象");
  }

  const operations: ParsedOpenApiOperationV2[] = [];
  const seenOperationIds = new Set<string>();

  for (const [apiPath, rawPathItem] of Object.entries(raw.paths)) {
    if (apiPath.startsWith("x-")) continue;
    const resolvedPathItem = dereferenceShallow(rawPathItem, raw);
    if (!isRecord(resolvedPathItem)) continue;

    const pathParams = parseParameterList(resolvedPathItem.parameters, raw);

    for (const { lower, upper } of HTTP_METHODS) {
      const rawOperation = resolvedPathItem[lower];
      if (rawOperation === undefined) continue;
      if (!isRecord(rawOperation)) {
        throw new Error(`OpenAPI operation ${upper} ${apiPath} 必须是对象`);
      }
      if (
        !apiPath.startsWith("/") ||
        apiPath.startsWith("//") ||
        apiPath.includes("://") ||
        apiPath.includes("\\") ||
        /[\r\n]/.test(apiPath)
      ) {
        throw new Error(
          `OpenAPI 路径 ${apiPath} 非法：必须是以单个 / 开头的相对路径且不能包含 // 前缀、:// 或反斜杠`,
        );
      }

      const operationId =
        typeof rawOperation.operationId === "string" && rawOperation.operationId.trim()
          ? rawOperation.operationId.trim()
          : undefined;
      if (operationId) {
        if (seenOperationIds.has(operationId)) {
          throw new Error(`OpenAPI operationId 必须唯一：重复出现 ${operationId}`);
        }
        seenOperationIds.add(operationId);
      }

      const summary =
        typeof rawOperation.summary === "string" && rawOperation.summary.trim()
          ? rawOperation.summary.trim()
          : undefined;
      const opName = summary ?? operationId ?? `${upper} ${apiPath}`;
      const moduleName = deriveModule(rawOperation.tags, apiPath);
      const deprecated = Boolean(rawOperation.deprecated);

      const opParams = parseParameterList(rawOperation.parameters, raw);
      const parameters = mergeParameters(pathParams, opParams);

      const defaultHeaders: Record<string, string> = {};
      const defaultQuery: Record<string, string> = {};
      for (const param of parameters) {
        if (param.in === "header") {
          if (isSensitiveKey(param.name)) continue;
          const val = extractParameterDefaultString(param);
          if (val !== undefined) {
            defaultHeaders[param.name] = val;
          }
        } else if (param.in === "query") {
          if (isSensitiveKey(param.name)) continue;
          const val = extractParameterDefaultString(param);
          if (val !== undefined) {
            defaultQuery[param.name] = val;
          }
        }
      }

      let requestSchema: Record<string, unknown> | null = null;
      let defaultBody: unknown = null;
      if (rawOperation.requestBody !== undefined) {
        const resolvedRequestBody = resolveRefsDeep(
          rawOperation.requestBody,
          raw,
          new Set<string>(),
          0,
        );
        if (isRecord(resolvedRequestBody)) {
          const preferred = pickPreferredMediaEntry(resolvedRequestBody.content);
          if (preferred) {
            if (isRecord(preferred.value.schema)) {
              requestSchema = preferred.value.schema;
            }
            if (preferred.value.example !== undefined) {
              defaultBody = preferred.value.example;
            } else if (extractFirstNamedExample(preferred.value.examples) !== undefined) {
              defaultBody = extractFirstNamedExample(preferred.value.examples);
            } else if (requestSchema) {
              defaultBody = synthesizeExampleFromSchema(requestSchema, 0);
            }
            if (defaultBody !== null && defaultBody !== undefined) {
              defaultBody = sanitizeDefaultBody(defaultBody);
            }
          }
        }
      }

      const responseSchemas: Record<string, Record<string, unknown>> = {};
      if (isRecord(rawOperation.responses)) {
        for (const [statusCode, rawResponse] of Object.entries(rawOperation.responses)) {
          const resolvedResponse = resolveRefsDeep(
            rawResponse,
            raw,
            new Set<string>(),
            0,
          );
          if (!isRecord(resolvedResponse)) continue;
          const preferred = pickPreferredMediaEntry(resolvedResponse.content);
          if (preferred && isRecord(preferred.value.schema)) {
            responseSchemas[statusCode] = preferred.value.schema;
          }
        }
      }

      operations.push({
        ...(operationId ? { operationId } : {}),
        method: upper,
        path: apiPath,
        name: opName,
        module: moduleName,
        ...(summary ? { summary } : {}),
        deprecated,
        parameters,
        requestSchema,
        responseSchemas,
        defaultHeaders,
        defaultQuery,
        defaultBody,
      });
    }
  }

  if (operations.length === 0) {
    throw new Error("OpenAPI 文档不包含任何可执行的 API operation");
  }

  return {
    name,
    version,
    openapiVersion,
    operations,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizePathForMatching(rawPath: string, stripQuery: boolean): string | null {
  let cleaned = rawPath.trim();
  if (!cleaned || !cleaned.startsWith("/")) {
    return null;
  }
  if (stripQuery) {
    const queryIdx = cleaned.indexOf("?");
    if (queryIdx !== -1) cleaned = cleaned.slice(0, queryIdx);
    const hashIdx = cleaned.indexOf("#");
    if (hashIdx !== -1) cleaned = cleaned.slice(0, hashIdx);
  }
  if (
    !cleaned.startsWith("/") ||
    cleaned.startsWith("//") ||
    cleaned.includes("://") ||
    cleaned.includes("\\") ||
    /[\r\n]/.test(cleaned)
  ) {
    return null;
  }
  if (cleaned.length > 1) {
    cleaned = cleaned.replace(/\/+$/, "");
  }
  return cleaned;
}

export function matchEndpointPathTemplate(
  templatePath: string,
  concretePath: string,
): boolean {
  const normalizedTemplate = normalizePathForMatching(templatePath, false);
  const normalizedConcrete = normalizePathForMatching(concretePath, true);
  if (!normalizedTemplate || !normalizedConcrete) return false;

  const templateSegments =
    normalizedTemplate === "/" ? [] : normalizedTemplate.slice(1).split("/");
  const concreteSegments =
    normalizedConcrete === "/" ? [] : normalizedConcrete.slice(1).split("/");

  if (templateSegments.length !== concreteSegments.length) {
    return false;
  }

  for (let i = 0; i < templateSegments.length; i += 1) {
    const tSeg = templateSegments[i];
    const cSeg = concreteSegments[i];
    if (!cSeg) return false;

    if (/^\{[^{}/]+\}$/.test(tSeg)) {
      continue;
    }
    if (/\{[^{}/]+\}/.test(tSeg)) {
      const pattern = tSeg
        .split(/(\{[^{}/]+\})/)
        .map((part) => (/^\{[^{}/]+\}$/.test(part) ? "[^/]+" : escapeRegExp(part)))
        .join("");
      if (!new RegExp(`^${pattern}$`).test(cSeg)) {
        return false;
      }
      continue;
    }
    if (tSeg !== cSeg) {
      return false;
    }
  }

  return true;
}
