import { createHash } from "node:crypto";
import {
  ValidVarNameSchema,
  assertNoSensitiveKeys,
  isSensitiveKey,
} from "./schema.js";

const MAX_GENERATED_ROWS = 50;
const MAX_STRING_LENGTH = 2000;
const MAX_BOUNDARY_OVERFLOW_LENGTH = 2001;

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
  columns: Array<{ name: string; description?: string }>;
  rows: Array<{
    id: string;
    name: string;
    enabled: boolean;
    tags: string[];
    variables: Record<string, unknown>;
  }>;
}

const DEFAULT_SCHEMA_MODES: readonly SchemaDataGenerationMode[] = [
  "normal",
  "boundary",
  "enum_sweep",
  "missing_required",
  "invalid_type",
];

const SCHEMA_MODE_LABELS_ZH: Record<SchemaDataGenerationMode, string> = {
  normal: "正常样例",
  boundary: "数值/长度边界",
  enum_sweep: "枚举遍历",
  missing_required: "缺失必填项",
  invalid_type: "异常类型",
};

function containsChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function buildDefaultSchemaDatasetName(
  endpointName: string,
  method: string,
  path: string,
): string {
  const trimmed = endpointName.trim();
  if (trimmed && containsChinese(trimmed)) {
    return `${trimmed} · 契约测试数据`;
  }
  return `接口契约数据 · ${method.toUpperCase()} ${path}`;
}

function buildDefaultSchemaDatasetDescription(
  endpointName: string,
  method: string,
  path: string,
  activeModes: SchemaDataGenerationMode[],
): string {
  const upperMethod = method.toUpperCase();
  const modeText = activeModes.map((m) => SCHEMA_MODE_LABELS_ZH[m] ?? m).join("、");
  const trimmed = endpointName.trim();
  if (trimmed && containsChinese(trimmed)) {
    return `基于接口「${trimmed}」（${upperMethod} ${path}）契约自动生成的确定性测试数据集，覆盖：${modeText}。`;
  }
  return `基于接口 ${upperMethod} ${path} 契约自动生成的确定性测试数据集，覆盖：${modeText}。`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripSensitiveKeysDeep(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveKeysDeep(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) continue;
    out[k] = stripSensitiveKeysDeep(v, depth + 1);
  }
  return out;
}

function resolveSchemaType(propSchema: Record<string, unknown>): string {
  const rawType = propSchema.type;
  if (typeof rawType === "string") return rawType;
  if (Array.isArray(rawType)) {
    const nonNull = rawType.find((t) => typeof t === "string" && t !== "null");
    if (typeof nonNull === "string") return nonNull;
  }
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    const first = propSchema.enum[0];
    if (typeof first === "number") return Number.isInteger(first) ? "integer" : "number";
    if (typeof first === "boolean") return "boolean";
    return "string";
  }
  if (isPlainObject(propSchema.properties)) return "object";
  if (propSchema.items !== undefined) return "array";
  return "string";
}

function inferSchemaFromSampleValue(value: unknown): Record<string, unknown> {
  if (typeof value === "number") {
    return { type: Number.isInteger(value) ? "integer" : "number", example: value };
  }
  if (typeof value === "boolean") {
    return { type: "boolean", example: value };
  }
  if (Array.isArray(value)) {
    return { type: "array", example: stripSensitiveKeysDeep(value) };
  }
  if (isPlainObject(value)) {
    return { type: "object", example: stripSensitiveKeysDeep(value) };
  }
  return { type: "string", example: value === null || value === undefined ? "" : String(value) };
}

function synthesizeBaselineValue(
  propName: string,
  propSchema: Record<string, unknown>,
  defaultBodyFallback: unknown,
  depth = 0,
): unknown {
  if (propSchema.example !== undefined) {
    return stripSensitiveKeysDeep(propSchema.example);
  }
  if (propSchema.default !== undefined) {
    return stripSensitiveKeysDeep(propSchema.default);
  }
  if (defaultBodyFallback !== undefined) {
    return stripSensitiveKeysDeep(defaultBodyFallback);
  }
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    return stripSensitiveKeysDeep(propSchema.enum[0]);
  }

  const schemaType = resolveSchemaType(propSchema);

  if (schemaType === "integer" || schemaType === "number") {
    const min =
      typeof propSchema.minimum === "number"
        ? propSchema.minimum
        : typeof propSchema.exclusiveMinimum === "number"
          ? schemaType === "integer"
            ? Math.floor(propSchema.exclusiveMinimum) + 1
            : propSchema.exclusiveMinimum + 1
          : undefined;
    const max =
      typeof propSchema.maximum === "number"
        ? propSchema.maximum
        : typeof propSchema.exclusiveMaximum === "number"
          ? schemaType === "integer"
            ? Math.ceil(propSchema.exclusiveMaximum) - 1
            : propSchema.exclusiveMaximum - 1
          : undefined;

    if (min !== undefined && max !== undefined && min <= max) {
      const mid = (min + max) / 2;
      return schemaType === "integer" ? Math.floor(mid) : Number(mid.toFixed(2));
    }
    if (min !== undefined) {
      return min > 10 ? min : Math.max(min, schemaType === "integer" ? 1 : 10);
    }
    if (max !== undefined) {
      return Math.min(max, 1);
    }
    return schemaType === "integer" ? 1 : 10.5;
  }

  if (schemaType === "boolean") {
    return true;
  }

  if (schemaType === "array") {
    if (depth >= 3) return [];
    const itemsSchema = isPlainObject(propSchema.items) ? propSchema.items : null;
    if (!itemsSchema) return [];
    const minItems =
      typeof propSchema.minItems === "number" && propSchema.minItems > 0
        ? Math.min(Math.floor(propSchema.minItems), 3)
        : 1;
    const sampleItem = synthesizeBaselineValue(`${propName}_item`, itemsSchema, undefined, depth + 1);
    return Array.from({ length: minItems }, () => sampleItem);
  }

  if (schemaType === "object") {
    if (depth >= 3 || !isPlainObject(propSchema.properties)) return {};
    const nested: Record<string, unknown> = {};
    for (const [childKey, childSchema] of Object.entries(propSchema.properties)) {
      if (isSensitiveKey(childKey) || !isPlainObject(childSchema)) continue;
      nested[childKey] = synthesizeBaselineValue(childKey, childSchema, undefined, depth + 1);
    }
    return nested;
  }

  // string
  const format = typeof propSchema.format === "string" ? propSchema.format.toLowerCase() : "";
  let str: string;
  if (format === "email") {
    str = "tester@example.com";
  } else if (format === "uuid") {
    str = "00000000-0000-4000-8000-000000000001";
  } else if (format === "date") {
    str = "2026-01-15";
  } else if (format === "date-time") {
    str = "2026-01-15T10:00:00.000Z";
  } else if (format === "uri" || format === "url") {
    str = "https://example.com/resource";
  } else {
    str = `sample_${propName}`;
  }

  const minLength =
    typeof propSchema.minLength === "number" && propSchema.minLength > 0
      ? Math.min(Math.floor(propSchema.minLength), MAX_STRING_LENGTH)
      : undefined;
  const maxLength =
    typeof propSchema.maxLength === "number" && propSchema.maxLength >= 0
      ? Math.min(Math.floor(propSchema.maxLength), MAX_STRING_LENGTH)
      : undefined;

  if (minLength !== undefined && str.length < minLength) {
    str = str.padEnd(minLength, "a");
  }
  if (maxLength !== undefined && str.length > maxLength) {
    str = str.slice(0, maxLength);
  }
  return str;
}

function extractSchemaProperties(
  requestSchema: Record<string, unknown> | null | undefined,
  defaultBody: unknown,
): {
  properties: Array<{ name: string; schema: Record<string, unknown> }>;
  requiredSet: Set<string>;
} {
  const propMap = new Map<string, Record<string, unknown>>();
  const requiredSet = new Set<string>();

  const ingestObjectSchema = (schemaObj: Record<string, unknown>): void => {
    if (Array.isArray(schemaObj.required)) {
      for (const req of schemaObj.required) {
        if (typeof req === "string") requiredSet.add(req);
      }
    }
    if (isPlainObject(schemaObj.properties)) {
      for (const [key, rawProp] of Object.entries(schemaObj.properties)) {
        if (isPlainObject(rawProp)) {
          propMap.set(key, rawProp);
        }
      }
    }
    if (Array.isArray(schemaObj.allOf)) {
      for (const sub of schemaObj.allOf) {
        if (isPlainObject(sub)) ingestObjectSchema(sub);
      }
    }
  };

  if (isPlainObject(requestSchema)) {
    ingestObjectSchema(requestSchema);
  }

  if (propMap.size === 0 && isPlainObject(defaultBody)) {
    for (const [key, val] of Object.entries(defaultBody)) {
      propMap.set(key, inferSchemaFromSampleValue(val));
    }
  }

  const properties: Array<{ name: string; schema: Record<string, unknown> }> = [];
  for (const [name, schema] of propMap.entries()) {
    if (isSensitiveKey(name)) continue;
    if (!ValidVarNameSchema.safeParse(name).success) continue;
    properties.push({ name, schema });
  }

  return { properties, requiredSet };
}

export function generateDatasetFromEndpointSchema(input: {
  endpointName: string;
  module?: string;
  method: string;
  path: string;
  requestSchema?: Record<string, unknown> | null;
  defaultBody?: unknown;
  modes?: SchemaDataGenerationMode[];
  datasetName?: string;
}): GeneratedDatasetDraft {
  const endpointLabel = input.endpointName.trim() || `${input.method.toUpperCase()} ${input.path}`;
  const datasetName =
    input.datasetName?.trim() ||
    buildDefaultSchemaDatasetName(input.endpointName, input.method, input.path);
  const moduleName = input.module?.trim() || "default";
  const activeModes: SchemaDataGenerationMode[] =
    input.modes && input.modes.length > 0
      ? Array.from(new Set(input.modes))
      : [...DEFAULT_SCHEMA_MODES];

  const { properties, requiredSet } = extractSchemaProperties(
    input.requestSchema,
    input.defaultBody,
  );

  if (properties.length === 0) {
    throw new Error(
      `接口 "${endpointLabel}" 缺少可用于生成数据集的非敏感请求体字段（已自动跳过敏感凭据或非法标识符字段）`,
    );
  }

  const defaultBodyObj = isPlainObject(input.defaultBody) ? input.defaultBody : undefined;
  const columns = properties.map(({ name, schema }) => ({
    name,
    ...(typeof schema.description === "string" && schema.description.trim()
      ? { description: schema.description.trim() }
      : {}),
  }));

  const baselineVariables: Record<string, unknown> = {};
  for (const { name, schema } of properties) {
    const fallback =
      defaultBodyObj && Object.prototype.hasOwnProperty.call(defaultBodyObj, name)
        ? defaultBodyObj[name]
        : undefined;
    baselineVariables[name] = synthesizeBaselineValue(name, schema, fallback);
  }
  assertNoSensitiveKeys(baselineVariables, `数据集 "${datasetName}" 基线行`);

  const rows: GeneratedDatasetDraft["rows"] = [];

  const pushRow = (name: string, tags: string[], variables: Record<string, unknown>): boolean => {
    if (rows.length >= MAX_GENERATED_ROWS) return false;
    assertNoSensitiveKeys(variables, `数据集 "${datasetName}" 生成行 "${name}"`);
    rows.push({
      id: `row_${String(rows.length + 1).padStart(2, "0")}`,
      name,
      enabled: true,
      tags,
      variables,
    });
    return true;
  };

  for (const mode of activeModes) {
    if (rows.length >= MAX_GENERATED_ROWS) break;

    if (mode === "normal") {
      pushRow("正常基线数据", ["normal"], { ...baselineVariables });
      continue;
    }

    if (mode === "boundary") {
      for (const { name, schema } of properties) {
        if (rows.length >= MAX_GENERATED_ROWS) break;
        const propType = resolveSchemaType(schema);

        if (propType === "number" || propType === "integer") {
          const minVal =
            typeof schema.minimum === "number"
              ? schema.minimum
              : typeof schema.exclusiveMinimum === "number"
                ? schema.exclusiveMinimum
                : undefined;
          const maxVal =
            typeof schema.maximum === "number"
              ? schema.maximum
              : typeof schema.exclusiveMaximum === "number"
                ? schema.exclusiveMaximum
                : undefined;

          if (minVal !== undefined || maxVal !== undefined) {
            const seenNums = new Set<number>();
            const candidates: Array<{ label: string; value: number }> = [];
            const addNum = (label: string, value: number) => {
              if (!seenNums.has(value)) {
                seenNums.add(value);
                candidates.push({ label, value });
              }
            };

            if (minVal !== undefined) {
              const isExclusiveMin =
                typeof schema.minimum !== "number" && typeof schema.exclusiveMinimum === "number";
              if (isExclusiveMin) {
                addNum(`排除下界(${minVal})`, minVal);
                addNum(`最小合法边界(${minVal + 1})`, minVal + 1);
              } else {
                addNum(`最小值(${minVal})`, minVal);
                addNum(`低于最小值(${minVal - 1})`, minVal - 1);
              }
            }
            if (maxVal !== undefined) {
              const isExclusiveMax =
                typeof schema.maximum !== "number" && typeof schema.exclusiveMaximum === "number";
              if (isExclusiveMax) {
                addNum(`排除上界(${maxVal})`, maxVal);
                addNum(`最大合法边界(${maxVal - 1})`, maxVal - 1);
              } else {
                addNum(`最大值(${maxVal})`, maxVal);
                addNum(`超过最大值(${maxVal + 1})`, maxVal + 1);
              }
            }
            addNum("零值(0)", 0);
            addNum("负值(-1)", -1);

            for (const c of candidates) {
              if (
                !pushRow(`边界-${name}-${c.label}`, ["boundary"], {
                  ...baselineVariables,
                  [name]: c.value,
                })
              ) {
                break;
              }
            }
          }
        } else if (propType === "string") {
          const minLen =
            typeof schema.minLength === "number" && schema.minLength >= 0
              ? Math.floor(schema.minLength)
              : undefined;
          const maxLen =
            typeof schema.maxLength === "number" && schema.maxLength >= 0
              ? Math.floor(schema.maxLength)
              : undefined;

          if (minLen !== undefined || maxLen !== undefined) {
            const seenLens = new Set<number>();
            const candidates: Array<{ label: string; len: number }> = [];
            const addLen = (label: string, rawLen: number, cap: number) => {
              const clamped = Math.min(Math.max(0, rawLen), cap);
              if (!seenLens.has(clamped)) {
                seenLens.add(clamped);
                candidates.push({ label, len: clamped });
              }
            };

            if (minLen !== undefined) {
              addLen(`最小长度(${minLen})`, minLen, MAX_STRING_LENGTH);
              if (minLen > 0) {
                addLen(`低于最小长度(${minLen - 1})`, minLen - 1, MAX_STRING_LENGTH);
              }
            }
            if (maxLen !== undefined) {
              if (maxLen <= MAX_STRING_LENGTH) {
                addLen(`最大长度(${maxLen})`, maxLen, MAX_STRING_LENGTH);
              } else {
                addLen(`最大长度截断(${MAX_STRING_LENGTH})`, MAX_STRING_LENGTH, MAX_STRING_LENGTH);
              }
              if (maxLen + 1 <= MAX_BOUNDARY_OVERFLOW_LENGTH) {
                addLen(`超出最大长度(${maxLen + 1})`, maxLen + 1, MAX_BOUNDARY_OVERFLOW_LENGTH);
              }
            }

            for (const c of candidates) {
              if (
                !pushRow(`边界-${name}-${c.label}`, ["boundary"], {
                  ...baselineVariables,
                  [name]: "a".repeat(c.len),
                })
              ) {
                break;
              }
            }
          }
        }
      }
      continue;
    }

    if (mode === "enum_sweep") {
      for (const { name, schema } of properties) {
        if (rows.length >= MAX_GENERATED_ROWS) break;
        if (!Array.isArray(schema.enum) || schema.enum.length === 0) continue;
        for (const enumVal of schema.enum) {
          const safeVal = stripSensitiveKeysDeep(enumVal);
          if (
            !pushRow(`枚举-${name}=${String(safeVal)}`, ["enum", name], {
              ...baselineVariables,
              [name]: safeVal,
            })
          ) {
            break;
          }
        }
      }
      continue;
    }

    if (mode === "missing_required") {
      for (const { name } of properties) {
        if (rows.length >= MAX_GENERATED_ROWS) break;
        if (!requiredSet.has(name)) continue;
        const nextVars: Record<string, unknown> = { ...baselineVariables };
        delete nextVars[name];
        pushRow(`缺必填项-${name}`, ["negative", "missing_required"], nextVars);
      }
      continue;
    }

    if (mode === "invalid_type") {
      for (const { name, schema } of properties) {
        if (rows.length >= MAX_GENERATED_ROWS) break;
        const propType = resolveSchemaType(schema);
        let invalidValue: unknown;
        if (propType === "number" || propType === "integer") {
          invalidValue = "invalid_number";
        } else if (propType === "string") {
          invalidValue = 12345;
        } else if (propType === "boolean") {
          invalidValue = "not_a_boolean";
        } else if (propType === "array") {
          invalidValue = "not_an_array";
        } else if (propType === "object") {
          invalidValue = "not_an_object";
        } else {
          continue;
        }
        pushRow(`非法类型-${name}`, ["negative", "invalid_type"], {
          ...baselineVariables,
          [name]: invalidValue,
        });
      }
    }
  }

  return {
    name: datasetName,
    module: moduleName,
    description: buildDefaultSchemaDatasetDescription(
      input.endpointName,
      input.method,
      input.path,
      activeModes,
    ),
    columns,
    rows,
  };
}

function deterministicUint32(seed: string): number {
  const digest = createHash("sha256").update(seed, "utf8").digest();
  return digest.readUInt32BE(0);
}

function deterministicUuidV4(seed: string): string {
  const bytes = Buffer.from(createHash("sha256").update(seed, "utf8").digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function formatUtcYyyymmdd(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function generateRuleValue(
  rule: DataFactoryFieldRule,
  datasetName: string,
  rowIndex: number,
  baseDate: Date,
): unknown {
  const seed = `${datasetName}:${rule.name}:${rowIndex}`;

  switch (rule.kind) {
    case "fixed":
      return rule.fixedValue !== undefined ? structuredClone(rule.fixedValue) : "";
    case "uuid":
      return deterministicUuidV4(seed);
    case "int_range": {
      const min = Math.trunc(rule.min ?? 0);
      const max = Math.trunc(rule.max ?? 100);
      const span = max - min + 1;
      const offset = deterministicUint32(seed) % span;
      return min + offset;
    }
    case "float_range": {
      const min = rule.min ?? 0;
      const max = rule.max ?? 100;
      const decimals = Math.min(Math.max(0, Math.floor(rule.decimals ?? 2)), 6);
      const ratio = deterministicUint32(seed) / 0xffffffff;
      const raw = min + ratio * (max - min);
      const rounded = Number(raw.toFixed(decimals));
      return Math.min(max, Math.max(min, rounded));
    }
    case "enum": {
      const values = rule.values!;
      return structuredClone(values[rowIndex % values.length]);
    }
    case "order_id": {
      const rawPrefix = rule.prefix?.trim() || "ORD";
      const prefix = rawPrefix.replace(/[-_]+$/, "") || "ORD";
      const yyyymmdd = formatUtcYyyymmdd(baseDate);
      const paddedIndex = String(rowIndex + 1).padStart(4, "0");
      return `${prefix}-${yyyymmdd}-${paddedIndex}`;
    }
    case "timestamp":
      return baseDate.getTime() + rowIndex * 1000;
    case "now_iso":
      return new Date(baseDate.getTime() + rowIndex * 1000).toISOString();
    case "sequence": {
      const start = Math.trunc(rule.min ?? 1);
      const num = start + rowIndex;
      const prefix = rule.prefix?.trim();
      return prefix ? `${prefix}${num}` : num;
    }
    case "string_length": {
      const len = Math.min(Math.floor(rule.length ?? 16), MAX_STRING_LENGTH);
      const prefix = rule.prefix?.trim() || "";
      if (!prefix) return "a".repeat(len);
      return prefix.length >= len ? prefix.slice(0, len) : prefix + "a".repeat(len - prefix.length);
    }
  }
}

export function generateDatasetFromFieldRules(input: {
  datasetName: string;
  module?: string;
  description?: string;
  count: number;
  rules: DataFactoryFieldRule[];
}): GeneratedDatasetDraft {
  const datasetName = input.datasetName.trim();
  if (!datasetName) {
    throw new Error("数据集名称不能为空");
  }
  if (!Number.isInteger(input.count) || input.count < 1 || input.count > MAX_GENERATED_ROWS) {
    throw new Error(`生成行数 count 必须为 1 到 ${MAX_GENERATED_ROWS} 之间的整数`);
  }
  if (!Array.isArray(input.rules) || input.rules.length === 0) {
    throw new Error("字段生成规则 rules 不能为空");
  }

  const seenNames = new Set<string>();
  for (const rule of input.rules) {
    const parsedName = ValidVarNameSchema.safeParse(rule.name);
    if (!parsedName.success) {
      throw new Error(
        `字段规则 "${rule.name}" 变量名非法：${parsedName.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    if (isSensitiveKey(rule.name)) {
      throw new Error(
        `字段规则 "${rule.name}" 属于敏感凭据字段，禁止持久化生成（敏感鉴权信息仅允许在运行时通过 runtimeAuth 传入）`,
      );
    }
    if (seenNames.has(rule.name)) {
      throw new Error(`字段规则中存在重复变量名："${rule.name}"`);
    }
    seenNames.add(rule.name);

    if (rule.kind === "enum" && (!Array.isArray(rule.values) || rule.values.length === 0)) {
      throw new Error(`枚举字段规则 "${rule.name}" 必须提供非空 values 列表`);
    }
    if (rule.kind === "int_range" || rule.kind === "float_range") {
      const min = rule.kind === "int_range" ? Math.trunc(rule.min ?? 0) : (rule.min ?? 0);
      const max = rule.kind === "int_range" ? Math.trunc(rule.max ?? 100) : (rule.max ?? 100);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
        throw new Error(`范围字段规则 "${rule.name}" 的 min (${min}) 不能大于 max (${max})`);
      }
    }
    if (rule.kind === "string_length" && rule.length !== undefined) {
      if (!Number.isFinite(rule.length) || rule.length < 0) {
        throw new Error(`定长字符串字段规则 "${rule.name}" 的 length 必须为非负数`);
      }
    }
  }

  const moduleName = input.module?.trim() || "default";
  const description =
    input.description?.trim() ||
    `基于 ${input.rules.length} 条字段规则自动生成的确定性数据集（共 ${input.count} 行）`;
  const columns = input.rules.map((rule) => ({
    name: rule.name,
    ...(rule.description?.trim() ? { description: rule.description.trim() } : {}),
  }));

  const baseDate = new Date();
  const rows: GeneratedDatasetDraft["rows"] = [];

  for (let i = 0; i < input.count; i += 1) {
    const rowName = `规则数据 #${i + 1}`;
    const variables: Record<string, unknown> = {};
    for (const rule of input.rules) {
      variables[rule.name] = generateRuleValue(rule, datasetName, i, baseDate);
    }
    assertNoSensitiveKeys(variables, `数据集 "${datasetName}" 生成行 "${rowName}"`);
    rows.push({
      id: `row_${String(i + 1).padStart(2, "0")}`,
      name: rowName,
      enabled: true,
      tags: ["generated", "rules"],
      variables,
    });
  }

  return {
    name: datasetName,
    module: moduleName,
    description,
    columns,
    rows,
  };
}
