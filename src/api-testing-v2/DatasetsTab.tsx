import {
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  ExperimentOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RightOutlined,
  RobotOutlined,
  SaveOutlined,
  SearchOutlined,
  TableOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Checkbox,
  Collapse,
  Drawer,
  Empty,
  Flex,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ProjectEnvironmentRecord } from "../types";
import {
  apiV2Fetch,
  createClientRowId,
  formatDurationMs,
  formatJsonSafe,
  type ApiDatasetRowV2,
  type ApiScenarioRunExecutionResult,
  type ApiV2DatasetRecord,
  type ApiV2EndpointRecord,
  type ApiV2JobRecord,
  type ApiV2ReferencingScenarioSummary,
  type ApprovedV2SuiteOption,
  type DataFactoryFieldRule,
  type DataFactoryFieldRuleKind,
  type GeneratedDatasetDraft,
  type SchemaDataGenerationMode,
} from "./types";

const { Text } = Typography;
const { TextArea } = Input;

const VALID_VAR_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const FORBIDDEN_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const SENSITIVE_FIELD_RE =
  /(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|bearer)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGeneratableFieldName(name: string): boolean {
  return (
    VALID_VAR_NAME_RE.test(name) &&
    !FORBIDDEN_FIELD_NAMES.has(name) &&
    !SENSITIVE_FIELD_RE.test(name)
  );
}

function hasRawSchemaProperties(schema: Record<string, unknown> | null | undefined): boolean {
  if (!isPlainRecord(schema)) return false;
  if (isPlainRecord(schema.properties) && Object.keys(schema.properties).length > 0) {
    return true;
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (isPlainRecord(sub) && hasRawSchemaProperties(sub)) return true;
    }
  }
  return false;
}

function hasSchemaProperties(schema: Record<string, unknown> | null | undefined): boolean {
  if (!isPlainRecord(schema)) return false;
  if (isPlainRecord(schema.properties)) {
    for (const key of Object.keys(schema.properties)) {
      if (isGeneratableFieldName(key)) return true;
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (isPlainRecord(sub) && hasSchemaProperties(sub)) return true;
    }
  }
  return false;
}

function endpointHasGeneratableFields(ep: ApiV2EndpointRecord): boolean {
  if (hasRawSchemaProperties(ep.requestSchema)) {
    return hasSchemaProperties(ep.requestSchema);
  }
  if (isPlainRecord(ep.defaultBody)) {
    for (const key of Object.keys(ep.defaultBody)) {
      if (isGeneratableFieldName(key)) return true;
    }
  }
  return false;
}

const BUILTIN_EXPRESSION_SNIPPETS: Array<{ label: string; expr: string; desc: string }> = [
  { label: "秒级时间戳", expr: "${timestamp()}", desc: "返回整数 Unix 秒级时间戳" },
  { label: "毫秒时间戳", expr: "${timestamp_ms()}", desc: "返回整数 Unix 毫秒时间戳" },
  { label: "ISO 时间", expr: "${now_iso()}", desc: "当前 ISO-8601 字符串" },
  { label: "时间偏移", expr: "${timestamp_offset(-3600)}", desc: "秒级偏移（如 -3600 为 1 小时前）" },
  { label: "UUID", expr: "${uuid()}", desc: "随机 UUID v4" },
  { label: "随机整数", expr: "${random_int(1, 100)}", desc: "闭区间安全随机整数" },
  { label: "MD5", expr: "${md5(order_id)}", desc: "小写 hex MD5 摘要" },
  { label: "SHA256", expr: "${sha256(concat(order_id, ':', ts))}", desc: "拼接后计算 SHA256 hex" },
  { label: "HMAC-SHA256", expr: "${hmac_sha256(concat(order_id, ':', ts), app_secret)}", desc: "配合临时变量中的密钥签名" },
  { label: "Base64 编码", expr: "${base64_encode(order_id)}", desc: "UTF-8 转 Base64" },
  { label: "URL 编码", expr: "${url_encode(summary)}", desc: "encodeURIComponent 编码" },
];

const SCHEMA_GENERATION_MODES: Array<{ value: SchemaDataGenerationMode; label: string }> = [
  { value: "normal", label: "正常样例 (normal)" },
  { value: "boundary", label: "数值/长度边界 (boundary)" },
  { value: "enum_sweep", label: "枚举遍历 (enum_sweep)" },
  { value: "missing_required", label: "缺失必填项 (missing_required)" },
  { value: "invalid_type", label: "异常类型 (invalid_type)" },
];

const FIELD_RULE_KIND_OPTIONS: Array<{ value: DataFactoryFieldRuleKind; label: string }> = [
  { value: "fixed", label: "固定值" },
  { value: "uuid", label: "UUID" },
  { value: "int_range", label: "随机整数" },
  { value: "float_range", label: "随机小数" },
  { value: "enum", label: "枚举轮询" },
  { value: "order_id", label: "订单号" },
  { value: "timestamp", label: "时间戳" },
  { value: "now_iso", label: "ISO 时间" },
  { value: "sequence", label: "递增序号" },
  { value: "string_length", label: "定长字符串" },
];

interface DatasetsTabProps {
  projectId: string;
  datasets: ApiV2DatasetRecord[];
  endpoints: ApiV2EndpointRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  approvedV2Suites: ApprovedV2SuiteOption[];
  onRefresh: () => Promise<void>;
  onJobStarted: (job: ApiV2JobRecord) => void;
  onOpenScenario: (scenarioId: string) => void;
}

interface EditableRow {
  id: string;
  name: string;
  enabled: boolean;
  tags: string[];
  variablesText: string;
}

type VarValueKind = "string" | "number" | "boolean" | "json";

function detectVarKind(value: unknown): VarValueKind {
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "json";
}

function parseVariablesObject(
  variablesText: string,
): { ok: true; obj: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(variablesText.trim() || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "variables 必须是 JSON 对象（例如 {\"order_id\": \"ORD-1\"}）" };
    }
    return { ok: true, obj: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "JSON 格式错误" };
  }
}

function convertValueToKind(current: unknown, nextKind: VarValueKind): unknown {
  if (nextKind === "string") {
    if (typeof current === "string") return current;
    if (current === null || current === undefined) return "";
    return typeof current === "object" ? JSON.stringify(current) : String(current);
  }
  if (nextKind === "number") {
    if (typeof current === "number" && Number.isFinite(current)) return current;
    const n = Number(current);
    return Number.isFinite(n) ? n : 0;
  }
  if (nextKind === "boolean") {
    if (typeof current === "boolean") return current;
    if (typeof current === "string") return current.trim().toLowerCase() === "true";
    return Boolean(current);
  }
  if (typeof current === "object") return current;
  return {};
}

interface EditableFieldRule {
  id: string;
  name: string;
  description: string;
  kind: DataFactoryFieldRuleKind;
  fixedValueText: string;
  min?: number;
  max?: number;
  decimals?: number;
  valuesText: string;
  prefix: string;
  length?: number;
}

function createDefaultFieldRule(overrides?: Partial<EditableFieldRule>): EditableFieldRule {
  return {
    id: createClientRowId("rule"),
    name: "",
    description: "",
    kind: "fixed",
    fixedValueText: "",
    min: 1,
    max: 100,
    decimals: 2,
    valuesText: "",
    prefix: "ORD",
    length: 12,
    ...overrides,
  };
}

function parseRuleLiteral(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  const num = Number(trimmed);
  if (!Number.isNaN(num) && trimmed === String(num)) return num;
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function buildFieldRulesPayload(rules: EditableFieldRule[]): DataFactoryFieldRule[] {
  const out: DataFactoryFieldRule[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const r = rules[i];
    const fieldName = r.name.trim();
    if (!fieldName) {
      throw new Error(`第 ${i + 1} 条字段规则缺少字段名`);
    }
    const item: DataFactoryFieldRule = {
      name: fieldName,
      kind: r.kind,
      ...(r.description.trim() ? { description: r.description.trim() } : {}),
    };
    if (r.kind === "fixed") {
      item.fixedValue = parseRuleLiteral(r.fixedValueText);
    } else if (r.kind === "int_range") {
      item.min = r.min ?? 1;
      item.max = r.max ?? 100;
    } else if (r.kind === "float_range") {
      item.min = r.min ?? 0;
      item.max = r.max ?? 100;
      item.decimals = r.decimals ?? 2;
    } else if (r.kind === "enum") {
      const vals = r.valuesText
        .split(/[,，]/)
        .map((v) => v.trim())
        .filter(Boolean)
        .map(parseRuleLiteral);
      if (vals.length === 0) {
        throw new Error(`字段「${fieldName}」的枚举值列表不能为空`);
      }
      item.values = vals;
    } else if (r.kind === "order_id") {
      if (r.prefix.trim()) item.prefix = r.prefix.trim();
    } else if (r.kind === "sequence") {
      if (r.prefix.trim()) item.prefix = r.prefix.trim();
      if (r.min !== undefined) item.min = r.min;
    } else if (r.kind === "string_length") {
      item.length = r.length ?? 12;
      if (r.prefix.trim()) item.prefix = r.prefix.trim();
    }
    out.push(item);
  }
  return out;
}

function toEditableRows(rows: ApiDatasetRowV2[]): EditableRow[] {
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    tags: (row.tags ?? []).map((t) => t.trim()).filter(Boolean),
    variablesText: formatJsonSafe(row.variables ?? {}),
  }));
}

interface DatasetRowCardProps {
  row: EditableRow;
  index: number;
  allTagOptions: Array<{ value: string; label: string }>;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onUpdate: (patch: Partial<EditableRow>) => void;
  onDuplicate: () => void;
  onRemove: () => void;
  onDraftErrorChange: (rowId: string, error: string | null) => void;
}

function DatasetRowCard({
  row,
  index,
  allTagOptions,
  collapsed,
  onToggleCollapse,
  onUpdate,
  onDuplicate,
  onRemove,
  onDraftErrorChange,
}: DatasetRowCardProps) {
  const [varEditorMode, setVarEditorMode] = useState<"kv" | "json">("kv");
  const [jsonFieldDrafts, setJsonFieldDrafts] = useState<Record<string, string>>({});
  const [numberFieldDrafts, setNumberFieldDrafts] = useState<Record<string, string>>({});
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [keyError, setKeyError] = useState<string>("");

  const parsedVars = useMemo(() => parseVariablesObject(row.variablesText), [row.variablesText]);
  const entries = useMemo(
    () => (parsedVars.ok ? Object.entries(parsedVars.obj) : []),
    [parsedVars],
  );
  const effectiveMode = parsedVars.ok ? varEditorMode : "json";

  const kvDraftError = useMemo(() => {
    if (!parsedVars.ok) return null;
    for (const [k, raw] of Object.entries(numberFieldDrafts)) {
      if (!Object.prototype.hasOwnProperty.call(parsedVars.obj, k)) continue;
      if (raw.trim() === "" || !Number.isFinite(Number(raw))) {
        return `字段「${k}」的数字格式不合法，请修正后再保存`;
      }
    }
    for (const [k, raw] of Object.entries(jsonFieldDrafts)) {
      if (!Object.prototype.hasOwnProperty.call(parsedVars.obj, k)) continue;
      try {
        JSON.parse(raw);
      } catch {
        return `字段「${k}」的 JSON 语法有误，请修正后再保存`;
      }
    }
    return null;
  }, [jsonFieldDrafts, numberFieldDrafts, parsedVars]);

  useEffect(() => {
    onDraftErrorChange(row.id, kvDraftError);
  }, [kvDraftError, onDraftErrorChange, row.id]);

  useEffect(() => {
    return () => {
      onDraftErrorChange(row.id, null);
    };
  }, [onDraftErrorChange, row.id]);

  function commitObject(nextObj: Record<string, unknown>) {
    onUpdate({ variablesText: JSON.stringify(nextObj, null, 2) });
  }

  function handleRenameKey(oldKey: string, nextKeyRaw: string) {
    if (!parsedVars.ok) return;
    const nextKey = nextKeyRaw.trim();
    const clearKeyDraft = () =>
      setKeyDrafts((prev) => {
        if (!(oldKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[oldKey];
        return copy;
      });

    if (nextKey === oldKey) {
      clearKeyDraft();
      setKeyError("");
      return;
    }
    if (!nextKey) {
      clearKeyDraft();
      setKeyError(`字段「${oldKey}」的变量名不能为空，已还原`);
      return;
    }
    if (FORBIDDEN_FIELD_NAMES.has(nextKey)) {
      clearKeyDraft();
      setKeyError(`不允许使用保留属性名「${nextKey}」，已还原`);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(parsedVars.obj, nextKey)) {
      clearKeyDraft();
      setKeyError(`变量名「${nextKey}」已存在，已还原为「${oldKey}」`);
      return;
    }

    setKeyError("");
    clearKeyDraft();
    setJsonFieldDrafts((prev) => {
      if (!(oldKey in prev)) return prev;
      const copy = { ...prev };
      copy[nextKey] = copy[oldKey];
      delete copy[oldKey];
      return copy;
    });
    setNumberFieldDrafts((prev) => {
      if (!(oldKey in prev)) return prev;
      const copy = { ...prev };
      copy[nextKey] = copy[oldKey];
      delete copy[oldKey];
      return copy;
    });

    const nextObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsedVars.obj)) {
      nextObj[k === oldKey ? nextKey : k] = v;
    }
    commitObject(nextObj);
  }

  function handleChangeValue(key: string, value: unknown) {
    if (!parsedVars.ok) return;
    commitObject({ ...parsedVars.obj, [key]: value });
  }

  function handleChangeKind(key: string, currentVal: unknown, nextKind: VarValueKind) {
    if (!parsedVars.ok) return;
    setJsonFieldDrafts((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setNumberFieldDrafts((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    handleChangeValue(key, convertValueToKind(currentVal, nextKind));
  }

  function handleRemoveField(key: string) {
    if (!parsedVars.ok) return;
    setJsonFieldDrafts((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setNumberFieldDrafts((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setKeyDrafts((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setKeyError("");
    const nextObj = { ...parsedVars.obj };
    delete nextObj[key];
    commitObject(nextObj);
  }

  function handleAddField() {
    if (!parsedVars.ok) return;
    let idx = Object.keys(parsedVars.obj).length + 1;
    let candidate = `var_${idx}`;
    while (Object.prototype.hasOwnProperty.call(parsedVars.obj, candidate)) {
      idx += 1;
      candidate = `var_${idx}`;
    }
    commitObject({ ...parsedVars.obj, [candidate]: "" });
  }

  function handleFormatJson() {
    if (!parsedVars.ok) return;
    onUpdate({ variablesText: JSON.stringify(parsedVars.obj, null, 2) });
  }

  return (
    <div className={`api-v2-dataset-row-card${row.enabled ? "" : " is-disabled"}`}>
      {/* Row Header */}
      <Flex align="center" gap={8} wrap className="api-v2-dataset-row-header">
        <Button
          size="small"
          type="text"
          icon={collapsed ? <RightOutlined /> : <DownOutlined />}
          onClick={onToggleCollapse}
          aria-label={collapsed ? "展开数据行" : "收起数据行"}
        />
        <span className="asset-id-chip tabular-nums">#{String(index + 1).padStart(2, "0")}</span>
        <Switch
          size="small"
          checked={row.enabled}
          onChange={(checked) => onUpdate({ enabled: checked })}
        />
        <Input
          size="small"
          style={{ flex: "1 1 260px", minWidth: 180 }}
          value={row.name}
          onChange={(e) => onUpdate({ name: e.target.value })}
          placeholder="输入清晰的数据行名称（例如：V5超额退款边界）"
        />
        {!row.enabled && <Tag style={{ margin: 0, fontSize: 11 }}>已禁用</Tag>}
        <span className="asset-id-chip tabular-nums">{entries.length} 字段</span>
        <Space size={2}>
          <Button
            size="small"
            type="text"
            icon={<CopyOutlined />}
            title="复制此行"
            onClick={onDuplicate}
          />
          <Button
            size="small"
            type="text"
            danger
            icon={<DeleteOutlined />}
            title="删除此行"
            onClick={onRemove}
          />
        </Space>
      </Flex>

      {/* Collapsed Quick Preview */}
      {collapsed ? (
        row.tags.length > 0 && (
          <Flex gap={6} wrap style={{ paddingLeft: 32 }}>
            {row.tags.map((tag) => (
              <Tag key={tag} style={{ margin: 0, fontSize: 11.5 }}>{tag}</Tag>
            ))}
          </Flex>
        )
      ) : (
        <Space direction="vertical" size={10} style={{ width: "100%" }}>
          {/* Tags Row (Full Width, Multi-tag Chips, Zero Horizontal Scroll) */}
          <div className="api-v2-dataset-row-section">
            <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
              标签（用于 TestCase 按 <Text code>dataset_row_tags</Text> 精准筛选，输入后回车或逗号新增）
            </Text>
            <Select
              mode="tags"
              size="small"
              style={{ width: "100%" }}
              tokenSeparators={[",", "，"]}
              placeholder="添加或选择标签（例如：TC-014、boundary、over500）"
              value={row.tags}
              onChange={(vals) =>
                onUpdate({
                  tags: Array.from(new Set(vals.map((v) => v.trim()).filter(Boolean))),
                })
              }
              options={allTagOptions}
            />
          </div>

          {/* Variables Section */}
          <div className="api-v2-dataset-row-section">
            <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 6 }}>
              <Space size={8} wrap>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  变量 Variables（{entries.length} 个字段）
                </Text>
                {!parsedVars.ok && (
                  <Tag color="error" style={{ margin: 0, fontSize: 11 }}>
                    JSON 语法错误
                  </Tag>
                )}
              </Space>
              <Space size={6} wrap>
                {effectiveMode === "kv" ? (
                  <Button size="small" icon={<PlusOutlined />} onClick={handleAddField}>
                    添加变量
                  </Button>
                ) : (
                  <Button size="small" disabled={!parsedVars.ok} onClick={handleFormatJson}>
                    格式化 JSON
                  </Button>
                )}
                <Segmented<"kv" | "json">
                  size="small"
                  value={effectiveMode}
                  onChange={(val) => {
                    if (val === "kv" && !parsedVars.ok) return;
                    if (val === "json" && kvDraftError) return;
                    if (val === "kv") {
                      setJsonFieldDrafts({});
                      setNumberFieldDrafts({});
                      setKeyDrafts({});
                      setKeyError("");
                    }
                    setVarEditorMode(val);
                  }}
                  options={[
                    { value: "kv", label: "键值编辑", icon: <TableOutlined />, disabled: !parsedVars.ok },
                    { value: "json", label: "JSON 源码", icon: <CodeOutlined />, disabled: Boolean(kvDraftError) },
                  ]}
                />
              </Space>
            </Flex>

            {effectiveMode === "kv" && (kvDraftError || keyError) && (
              <Alert
                type={kvDraftError ? "error" : "warning"}
                showIcon
                style={{ marginBottom: 8 }}
                message={kvDraftError || keyError}
              />
            )}

            {effectiveMode === "kv" ? (
              entries.length === 0 ? (
                <div className="api-v2-empty-inline" style={{ padding: 12 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    当前行暂无变量字段，点击上方「添加变量」或切换到「JSON 源码」直接粘贴对象。
                  </Text>
                </div>
              ) : (
                <div className="api-v2-dataset-kv-grid">
                  {entries.map(([key, val]) => {
                    const kind = detectVarKind(val);
                    const isLongString = kind === "string" && typeof val === "string" && (val.length > 60 || val.includes("\n"));
                    const numberDraft = numberFieldDrafts[key];
                    const jsonDraft = jsonFieldDrafts[key];
                    const jsonDraftInvalid =
                      jsonDraft !== undefined &&
                      (() => {
                        try {
                          JSON.parse(jsonDraft);
                          return false;
                        } catch {
                          return true;
                        }
                      })();

                    return (
                      <div key={key} className="api-v2-dataset-kv-row">
                        <Input
                          size="small"
                          className="mono-text api-v2-dataset-kv-key"
                          value={keyDrafts[key] !== undefined ? keyDrafts[key] : key}
                          onChange={(e) => {
                            setKeyError("");
                            setKeyDrafts((prev) => ({ ...prev, [key]: e.target.value }));
                          }}
                          onBlur={(e) => handleRenameKey(key, e.target.value)}
                          onPressEnter={(e) => handleRenameKey(key, e.currentTarget.value)}
                          placeholder="变量名"
                        />
                        <Select<VarValueKind>
                          size="small"
                          className="api-v2-dataset-kv-type"
                          value={kind}
                          onChange={(nextKind) => handleChangeKind(key, val, nextKind)}
                          options={[
                            { value: "string", label: "string" },
                            { value: "number", label: "number" },
                            { value: "boolean", label: "boolean" },
                            { value: "json", label: "json" },
                          ]}
                        />
                        <div className="api-v2-dataset-kv-val">
                          {kind === "boolean" ? (
                            <Select<"true" | "false">
                              size="small"
                              style={{ width: 120 }}
                              value={val ? "true" : "false"}
                              onChange={(b) => handleChangeValue(key, b === "true")}
                              options={[
                                { value: "true", label: "true" },
                                { value: "false", label: "false" },
                              ]}
                            />
                          ) : kind === "number" ? (
                            <Input
                              size="small"
                              className="mono-text"
                              status={
                                numberDraft !== undefined &&
                                (numberDraft.trim() === "" || !Number.isFinite(Number(numberDraft)))
                                  ? "error"
                                  : undefined
                              }
                              value={numberDraft !== undefined ? numberDraft : String(val)}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setNumberFieldDrafts((prev) => ({ ...prev, [key]: raw }));
                                if (raw.trim() !== "" && Number.isFinite(Number(raw))) {
                                  handleChangeValue(key, Number(raw));
                                }
                              }}
                              onBlur={() => {
                                setNumberFieldDrafts((prev) => {
                                  if (!(key in prev)) return prev;
                                  const raw = prev[key];
                                  if (raw.trim() === "" || !Number.isFinite(Number(raw))) {
                                    return prev;
                                  }
                                  const copy = { ...prev };
                                  delete copy[key];
                                  return copy;
                                });
                              }}
                            />
                          ) : kind === "json" ? (
                            <TextArea
                              size="small"
                              className="mono-text"
                              autoSize={{ minRows: 2, maxRows: 8 }}
                              status={jsonDraftInvalid ? "error" : undefined}
                              value={jsonDraft !== undefined ? jsonDraft : JSON.stringify(val, null, 2)}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setJsonFieldDrafts((prev) => ({ ...prev, [key]: raw }));
                                try {
                                  const parsed: unknown = JSON.parse(raw);
                                  handleChangeValue(key, parsed);
                                } catch {
                                  // keep editing draft until valid JSON
                                }
                              }}
                            />
                          ) : isLongString ? (
                            <div style={{ width: "100%" }}>
                              <TextArea
                                size="small"
                                className="mono-text"
                                autoSize={{ minRows: 2, maxRows: 8 }}
                                value={String(val)}
                                onChange={(e) => handleChangeValue(key, e.target.value)}
                              />
                              <Text type="secondary" style={{ fontSize: 11 }} className="tabular-nums">
                                长度：{String(val).length} 字符
                              </Text>
                            </div>
                          ) : (
                            <Input
                              size="small"
                              className="mono-text"
                              value={String(val)}
                              onChange={(e) => handleChangeValue(key, e.target.value)}
                            />
                          )}
                        </div>
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          title={`删除字段 ${key}`}
                          onClick={() => handleRemoveField(key)}
                        />
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              <div>
                {!parsedVars.ok && (
                  <Alert
                    type="error"
                    showIcon
                    style={{ marginBottom: 6 }}
                    message={parsedVars.error}
                  />
                )}
                <TextArea
                  autoSize={{ minRows: 4, maxRows: 14 }}
                  size="small"
                  className="mono-text"
                  status={!parsedVars.ok ? "error" : undefined}
                  value={row.variablesText}
                  onChange={(e) => onUpdate({ variablesText: e.target.value })}
                  placeholder='{"order_id": "ORD-V5-NORMAL", "refund_amount": 320}'
                />
              </div>
            )}
          </div>
        </Space>
      )}
    </div>
  );
}

interface DatasetDetailPaneProps {
  projectId: string;
  dataset: ApiV2DatasetRecord;
  endpoints: ApiV2EndpointRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  onRefresh: () => Promise<void>;
  onDeleted: () => void;
  onOpenScenario: (scenarioId: string) => void;
}

function DatasetDetailPane({
  projectId,
  dataset,
  endpoints,
  environments,
  defaultEnvironmentId,
  onRefresh,
  onDeleted,
  onOpenScenario,
}: DatasetDetailPaneProps) {
  const { message } = AntdApp.useApp();

  const [name, setName] = useState(dataset.name);
  const [moduleName, setModuleName] = useState(dataset.module || "default");
  const [description, setDescription] = useState(dataset.description || "");
  const [rows, setRows] = useState<EditableRow[]>(() => toEditableRows(dataset.rows));
  const [rowSearch, setRowSearch] = useState("");
  const [rowTagFilter, setRowTagFilter] = useState<string>("");
  const [collapsedRowIds, setCollapsedRowIds] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [rowDraftErrors, setRowDraftErrors] = useState<Record<string, string>>({});

  const handleRowDraftError = useCallback((rowId: string, error: string | null) => {
    setRowDraftErrors((prev) => {
      if (!error) {
        if (!(rowId in prev)) return prev;
        const copy = { ...prev };
        delete copy[rowId];
        return copy;
      }
      if (prev[rowId] === error) return prev;
      return { ...prev, [rowId]: error };
    });
  }, []);

  const [impactScenarios, setImpactScenarios] = useState<ApiV2ReferencingScenarioSummary[]>([]);
  const [impactLoading, setImpactLoading] = useState(true);

  // Environment preparation (Quick Send) bar state
  const [prepEnvId, setPrepEnvId] = useState<string>(defaultEnvironmentId || environments[0]?.id || "");
  const [prepEndpointId, setPrepEndpointId] = useState<string>("");
  const [prepBodyJson, setPrepBodyJson] = useState<string>("");
  const [prepRunning, setPrepRunning] = useState(false);
  const [prepError, setPrepError] = useState("");
  const [prepResult, setPrepResult] = useState<ApiScenarioRunExecutionResult | null>(null);

  useEffect(() => {
    let active = true;
    void apiV2Fetch<{ dataset: ApiV2DatasetRecord; referencingScenarios: ApiV2ReferencingScenarioSummary[] }>(
      `/api/api-v2/datasets/${encodeURIComponent(dataset.id)}/impact?projectId=${encodeURIComponent(projectId)}`,
    )
      .then((res) => {
        if (active) setImpactScenarios(res.referencingScenarios);
      })
      .catch(() => {
        if (active) setImpactScenarios([]);
      })
      .finally(() => {
        if (active) setImpactLoading(false);
      });
    return () => {
      active = false;
    };
  }, [dataset.id, projectId]);

  const allTags = useMemo(() => {
    const tagSet = new Set<string>();
    for (const r of rows) {
      for (const t of r.tags) {
        if (t.trim()) tagSet.add(t.trim());
      }
    }
    return Array.from(tagSet).sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [rows]);

  const allTagOptions = useMemo(
    () => allTags.map((t) => ({ value: t, label: t })),
    [allTags],
  );

  const visibleRowEntries = useMemo(() => {
    const q = rowSearch.trim().toLowerCase();
    return rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => {
        if (rowTagFilter && !row.tags.includes(rowTagFilter)) return false;
        if (!q) return true;
        const haystack = `${row.name} ${row.tags.join(" ")} ${row.variablesText}`.toLowerCase();
        return haystack.includes(q);
      });
  }, [rows, rowSearch, rowTagFilter]);

  const enabledRowCount = useMemo(() => rows.filter((r) => r.enabled).length, [rows]);

  const allVisibleCollapsed = useMemo(
    () =>
      visibleRowEntries.length > 0 &&
      visibleRowEntries.every(({ row }) => Boolean(collapsedRowIds[row.id])),
    [visibleRowEntries, collapsedRowIds],
  );

  function updateRow(rowId: string, patch: Partial<EditableRow>) {
    setRows((prev) => prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)));
  }

  function addRow() {
    const newId = createClientRowId("case");
    setRows((prev) => [
      ...prev,
      {
        id: newId,
        name: `用例行 ${prev.length + 1}`,
        enabled: true,
        tags: [],
        variablesText: "{}",
      },
    ]);
  }

  function duplicateRow(source: EditableRow) {
    const newId = createClientRowId("case");
    setRows((prev) => {
      const idx = prev.findIndex((r) => r.id === source.id);
      const clone: EditableRow = {
        ...source,
        id: newId,
        name: `${source.name}（副本）`,
        tags: [...source.tags],
      };
      if (idx === -1) return [...prev, clone];
      return [...prev.slice(0, idx + 1), clone, ...prev.slice(idx + 1)];
    });
  }

  function removeRow(rowId: string) {
    setRows((prev) => prev.filter((r) => r.id !== rowId));
    setCollapsedRowIds((prev) => {
      if (!(rowId in prev)) return prev;
      const copy = { ...prev };
      delete copy[rowId];
      return copy;
    });
    setRowDraftErrors((prev) => {
      if (!(rowId in prev)) return prev;
      const copy = { ...prev };
      delete copy[rowId];
      return copy;
    });
  }

  function toggleAllCollapsed() {
    if (allVisibleCollapsed) {
      setCollapsedRowIds({});
      return;
    }
    const next: Record<string, boolean> = { ...collapsedRowIds };
    for (const { row } of visibleRowEntries) {
      next[row.id] = true;
    }
    setCollapsedRowIds(next);
  }

  async function handleSave() {
    if (!name.trim()) {
      setSaveError("数据集名称不能为空");
      return;
    }
    for (let idx = 0; idx < rows.length; idx += 1) {
      const r = rows[idx];
      const draftErr = rowDraftErrors[r.id];
      if (draftErr) {
        const msg = `第 ${idx + 1} 行「${r.name || r.id}」存在未修正的输入错误：${draftErr}`;
        setSaveError(msg);
        message.error(msg);
        return;
      }
    }
    setSaving(true);
    setSaveError("");
    try {
      const parsedRows: ApiDatasetRowV2[] = rows.map((row, idx) => {
        if (!row.name.trim()) {
          throw new Error(`第 ${idx + 1} 行名称不能为空`);
        }
        let variables: unknown;
        try {
          variables = JSON.parse(row.variablesText.trim() || "{}");
        } catch (err) {
          throw new Error(
            `第 ${idx + 1} 行「${row.name}」的 variables 不是合法 JSON：${err instanceof Error ? err.message : "格式错误"}`,
            { cause: err },
          );
        }
        if (!variables || typeof variables !== "object" || Array.isArray(variables)) {
          throw new Error(`第 ${idx + 1} 行「${row.name}」的 variables 必须是 JSON 对象`);
        }
        const tags = row.tags.map((t) => t.trim()).filter(Boolean);
        return {
          id: row.id,
          name: row.name.trim(),
          enabled: row.enabled,
          tags,
          variables: variables as Record<string, unknown>,
        };
      });

      const columnNames = new Set<string>();
      for (const r of parsedRows) {
        for (const k of Object.keys(r.variables)) {
          columnNames.add(k);
        }
      }

      await apiV2Fetch(`/api/api-v2/datasets/${encodeURIComponent(dataset.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          name: name.trim(),
          module: moduleName.trim() || "default",
          description,
          columns: Array.from(columnNames).map((col) => ({ name: col })),
          rows: parsedRows,
        }),
      });
      message.success("测试数据集已保存");
      await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存数据集失败";
      setSaveError(msg);
      message.error(msg);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      await apiV2Fetch(
        `/api/api-v2/datasets/${encodeURIComponent(dataset.id)}?projectId=${encodeURIComponent(projectId)}`,
        { method: "DELETE" },
      );
      message.success("数据集已删除");
      onDeleted();
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "删除数据集失败");
    } finally {
      setDeleting(false);
    }
  }

  async function handleRunEnvPrep() {
    const targetEnvId = prepEnvId || defaultEnvironmentId || environments[0]?.id || "";
    if (!targetEnvId) {
      setPrepError("请先选择测试环境");
      return;
    }
    if (!prepEndpointId) {
      setPrepError("请先选择要调用的接口（如重置或种子数据接口）");
      return;
    }
    setPrepRunning(true);
    setPrepError("");
    try {
      let parsedBody: unknown = undefined;
      if (prepBodyJson.trim()) {
        try {
          parsedBody = JSON.parse(prepBodyJson);
        } catch (err) {
          throw new Error(
            `JSON Body 格式错误：${err instanceof Error ? err.message : "非法 JSON"}`,
            { cause: err },
          );
        }
      }
      const res = await apiV2Fetch<{ result: ApiScenarioRunExecutionResult }>(
        `/api/api-v2/endpoints/${encodeURIComponent(prepEndpointId)}/quick-send`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            environmentId: targetEnvId,
            ...(parsedBody !== undefined ? { request: { json: parsedBody } } : {}),
          }),
        },
      );
      setPrepResult(res.result);
      const firstStep = res.result.items[0];
      if (firstStep?.statusCode && firstStep.statusCode >= 200 && firstStep.statusCode < 300) {
        message.success(`环境准备调用成功（HTTP ${firstStep.statusCode}）`);
      } else {
        message.warning(`环境准备调用返回 HTTP ${firstStep?.statusCode ?? "ERR"}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "执行环境准备失败";
      setPrepError(msg);
      message.error(msg);
    } finally {
      setPrepRunning(false);
    }
  }

  const prepStep = prepResult?.items[0];

  return (
    <div className="api-v2-detail-stack">
      {/* Metadata */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 12 }}>
          <Text strong style={{ fontSize: 14 }}>数据集配置</Text>
          <Space size={8}>
            <Button
              type="primary"
              size="small"
              icon={<SaveOutlined />}
              loading={saving}
              onClick={() => void handleSave()}
            >
              保存更改
            </Button>
            <Popconfirm
              title="确定删除该数据集？"
              description="若存在场景引用该数据集，对应场景将标记为上游变更。"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => void handleDelete()}
            >
              <Button size="small" danger icon={<DeleteOutlined />} loading={deleting}>
                删除
              </Button>
            </Popconfirm>
          </Space>
        </Flex>

        {saveError && (
          <Alert
            type="error"
            showIcon
            closable
            onClose={() => setSaveError("")}
            style={{ marginBottom: 12 }}
            message="保存校验失败"
            description={saveError}
          />
        )}

        <div className="api-v2-two-col" style={{ marginBottom: 10 }}>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>数据集名称</Text>
            <Input size="small" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>所属模块</Text>
            <Input size="small" value={moduleName} onChange={(e) => setModuleName(e.target.value)} />
          </div>
        </div>
        <div>
          <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>说明</Text>
          <TextArea
            size="small"
            autoSize={{ minRows: 2, maxRows: 5 }}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="描述该数据集覆盖的等价类/边界值组合"
          />
        </div>
      </div>

      {/* Impact */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
          <Text strong style={{ fontSize: 13 }}>影响面（引用该数据集的场景）</Text>
          <span className="asset-id-chip tabular-nums">引用 {impactScenarios.length}</span>
        </Flex>
        {impactLoading ? (
          <Spin size="small" />
        ) : impactScenarios.length === 0 ? (
          <Text type="secondary" style={{ fontSize: 12.5 }}>暂无 TestCase 引用此数据集。</Text>
        ) : (
          <Flex gap={8} wrap>
            {impactScenarios.map((sc) => (
              <button
                key={sc.id}
                type="button"
                className="api-v2-impact-chip"
                onClick={() => onOpenScenario(sc.id)}
              >
                <span className={`geist-dot geist-dot--${sc.status === "approved" ? "ok" : "warn"}`} />
                <span>{sc.name}</span>
                <span className="mono-text" style={{ color: "var(--tm-text-muted)" }}>v{sc.version}</span>
              </button>
            ))}
          </Flex>
        )}
      </div>

      {/* Environment Data Preparation (Quick Send) */}
      <Collapse
        size="small"
        items={[
          {
            key: "env-prep",
            label: (
              <Flex align="center" gap={8}>
                <Text strong style={{ fontSize: 13 }}>环境造数 / 重置（可选）</Text>
                <Text type="secondary" style={{ fontSize: 12 }}>快捷调用接口准备沙盒或重置测试状态</Text>
              </Flex>
            ),
            children: (
              <Space direction="vertical" size={10} style={{ width: "100%" }}>
                <Flex gap={8} wrap align="center">
                  <Select
                    size="small"
                    aria-label="环境准备测试环境"
                    placeholder="选择测试环境"
                    style={{ minWidth: 190 }}
                    value={prepEnvId || undefined}
                    onChange={setPrepEnvId}
                    options={environments.map((env) => ({
                      value: env.id,
                      label: `${env.name} (${env.baseUrl})`,
                    }))}
                  />
                  <Select
                    size="small"
                    showSearch
                    allowClear
                    aria-label="选择准备接口"
                    placeholder="从 API 库选择接口（如 POST /v1/admin/reset）"
                    style={{ flex: "1 1 280px" }}
                    optionFilterProp="label"
                    value={prepEndpointId || undefined}
                    onChange={(epId) => {
                      setPrepEndpointId(epId ?? "");
                      const ep = endpoints.find((item) => item.id === epId);
                      setPrepBodyJson(
                        ep && ep.defaultBody !== undefined && ep.defaultBody !== null
                          ? formatJsonSafe(ep.defaultBody)
                          : "",
                      );
                      setPrepError("");
                    }}
                    options={endpoints.map((ep) => ({
                      value: ep.id,
                      label: `${ep.method} ${ep.path} — ${ep.name}`,
                    }))}
                  />
                  <Button
                    size="small"
                    type="primary"
                    icon={<PlayCircleOutlined />}
                    loading={prepRunning}
                    disabled={environments.length === 0 || !prepEndpointId}
                    onClick={() => void handleRunEnvPrep()}
                  >
                    执行环境准备
                  </Button>
                </Flex>

                <div>
                  <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                    请求 Body (JSON，可选)
                  </Text>
                  <TextArea
                    rows={3}
                    size="small"
                    className="mono-text"
                    value={prepBodyJson}
                    onChange={(e) => setPrepBodyJson(e.target.value)}
                    placeholder='{"seed": "default"}'
                  />
                </div>

                {prepError && <Alert type="error" showIcon message={prepError} />}

                {prepStep && (
                  <div className="api-v2-quick-result">
                    <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 6 }}>
                      <Space size={8} wrap>
                        <Tag
                          color={
                            prepStep.statusCode && prepStep.statusCode >= 200 && prepStep.statusCode < 300
                              ? "green"
                              : prepStep.statusCode && prepStep.statusCode >= 400
                                ? "red"
                                : "orange"
                          }
                          style={{ margin: 0 }}
                        >
                          HTTP {prepStep.statusCode ?? "ERR"}
                        </Tag>
                        <Text className="mono-text" style={{ fontSize: 12 }}>
                          {prepStep.method} {prepStep.resolvedUrl}
                        </Text>
                      </Space>
                      <span className="asset-id-chip tabular-nums">{formatDurationMs(prepStep.durationMs)}</span>
                    </Flex>
                    {prepStep.error && (
                      <Alert type="error" showIcon message={prepStep.error} style={{ marginBottom: 6 }} />
                    )}
                    <pre className="api-v2-code-pre">
                      {prepStep.responseBodyPreview ? formatJsonSafe(prepStep.responseBodyPreview) : "(空响应)"}
                    </pre>
                  </div>
                )}
              </Space>
            ),
          },
        ]}
      />

      {/* Editable Data Rows (Wide Structured Row Cards) */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="flex-start" gap={10} wrap style={{ marginBottom: 12 }}>
          <div>
            <Space size={8} wrap>
              <Text strong style={{ fontSize: 13 }}>
                数据行（共 {rows.length} 行 · 已启用 {enabledRowCount} 行）
              </Text>
              {(rowSearch.trim() || rowTagFilter) && (
                <span className="asset-id-chip tabular-nums">
                  筛选显示 {visibleRowEntries.length} / {rows.length}
                </span>
              )}
            </Space>
            <div style={{ marginTop: 2 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                禁止在测试数据中保存 <Text code>password</Text>、<Text code>token</Text>、<Text code>secret</Text> 等敏感凭据字段（服务端强校验拦截）；支持填写 <Text code>{"${timestamp()}"}</Text>、<Text code>{"${sha256(...)}"}</Text> 等动态函数，执行前按字段顺序单次求值。
              </Text>
            </div>
          </div>
          <Space size={6} wrap>
            {visibleRowEntries.length > 0 && (
              <Button size="small" onClick={toggleAllCollapsed}>
                {allVisibleCollapsed ? "全部展开" : "全部收起"}
              </Button>
            )}
            <Button size="small" type="primary" icon={<PlusOutlined />} onClick={addRow}>
              添加数据行
            </Button>
          </Space>
        </Flex>

        <Collapse
          size="small"
          style={{ marginBottom: 12 }}
          items={[
            {
              key: "expr-cheatsheet",
              label: (
                <Flex align="center" gap={8} wrap>
                  <Text strong style={{ fontSize: 12 }}>动态函数速查（点击复制）</Text>
                  <Text type="secondary" style={{ fontSize: 11.5 }}>
                    时间戳 · 时间偏移 · MD5 / SHA256 / HMAC-SHA256 · Base64 · 字符串拼接（后声明字段可引用前声明字段）
                  </Text>
                </Flex>
              ),
              children: (
                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                  <Flex gap={6} wrap>
                    {BUILTIN_EXPRESSION_SNIPPETS.map((item) => (
                      <button
                        key={item.expr}
                        type="button"
                        className="api-v2-tag-filter-chip mono-text"
                        title={`${item.label}：${item.desc}（点击复制）`}
                        onClick={() => {
                          void (async () => {
                            try {
                              if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                                await navigator.clipboard.writeText(item.expr);
                                message.success(`已复制 ${item.expr}`);
                              } else {
                                message.warning(`浏览器未开放剪贴板权限，请手动复制：${item.expr}`);
                              }
                            } catch {
                              message.warning(`复制失败，请手动复制：${item.expr}`);
                            }
                          })();
                        }}
                      >
                        <span>{item.label}:</span>
                        <span style={{ marginLeft: 4 }}>{item.expr}</span>
                      </button>
                    ))}
                  </Flex>
                  <Text type="secondary" style={{ fontSize: 11.5 }}>
                    签名密钥请勿写入数据集，可在 TestCase / Test Suite 的「临时鉴权 → + 临时变量」中传入（如 <Text code>app_secret</Text>），运行时自动参与签名且结果全程脱敏。
                  </Text>
                </Space>
              ),
            },
          ]}
        />

        {(rows.length > 1 || Boolean(rowSearch.trim()) || Boolean(rowTagFilter)) && (
          <Space direction="vertical" size={8} style={{ width: "100%", marginBottom: 12 }}>
            <Input
              allowClear
              size="small"
              prefix={<SearchOutlined />}
              placeholder="按行名称、标签或变量值筛选数据行..."
              value={rowSearch}
              onChange={(e) => setRowSearch(e.target.value)}
            />
            {allTags.length > 0 && (
              <Flex align="center" gap={6} wrap>
                <Text type="secondary" style={{ fontSize: 11.5 }}>按标签快筛：</Text>
                <button
                  type="button"
                  className={`api-v2-tag-filter-chip${rowTagFilter === "" ? " is-active" : ""}`}
                  onClick={() => setRowTagFilter("")}
                >
                  全部 ({rows.length})
                </button>
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className={`api-v2-tag-filter-chip${rowTagFilter === tag ? " is-active" : ""}`}
                    onClick={() => setRowTagFilter((prev) => (prev === tag ? "" : tag))}
                  >
                    {tag}
                  </button>
                ))}
              </Flex>
            )}
          </Space>
        )}

        {rows.length === 0 ? (
          <div className="api-v2-empty-inline">
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无数据行，点击右上角「添加数据行」" />
          </div>
        ) : visibleRowEntries.length === 0 ? (
          <div className="api-v2-empty-inline">
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配当前筛选条件的数据行" />
          </div>
        ) : (
          <div className="api-v2-dataset-row-list">
            {visibleRowEntries.map(({ row, index }) => (
              <DatasetRowCard
                key={row.id}
                row={row}
                index={index}
                allTagOptions={allTagOptions}
                collapsed={Boolean(collapsedRowIds[row.id])}
                onToggleCollapse={() =>
                  setCollapsedRowIds((prev) => ({
                    ...prev,
                    [row.id]: !prev[row.id],
                  }))
                }
                onUpdate={(patch) => updateRow(row.id, patch)}
                onDuplicate={() => duplicateRow(row)}
                onRemove={() => removeRow(row.id)}
                onDraftErrorChange={handleRowDraftError}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function DatasetsTab({
  projectId,
  datasets,
  endpoints,
  environments,
  defaultEnvironmentId,
  approvedV2Suites,
  onRefresh,
  onJobStarted,
  onOpenScenario,
}: DatasetsTabProps) {
  const { message } = AntdApp.useApp();
  const [selectedId, setSelectedId] = useState("");

  // Manual create modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newModule, setNewModule] = useState("default");
  const [newDescription, setNewDescription] = useState("");
  const [creating, setCreating] = useState(false);

  // Rule / Schema Data Factory modal (zero LLM cost)
  const [factoryOpen, setFactoryOpen] = useState(false);
  const [factorySource, setFactorySource] = useState<"endpoint" | "rules">("endpoint");
  const [factoryEndpointId, setFactoryEndpointId] = useState<string>("");
  const [factoryModes, setFactoryModes] = useState<SchemaDataGenerationMode[]>([
    "normal",
    "boundary",
    "enum_sweep",
    "missing_required",
  ]);
  const [rulesDatasetName, setRulesDatasetName] = useState<string>("自定义规则测试数据集");
  const [rulesModule, setRulesModule] = useState<string>("default");
  const [rulesDescription, setRulesDescription] = useState<string>("");
  const [rulesCount, setRulesCount] = useState<number>(10);
  const [fieldRules, setFieldRules] = useState<EditableFieldRule[]>(() => [
    createDefaultFieldRule({ name: "order_id", kind: "order_id", prefix: "ORD" }),
    createDefaultFieldRule({ name: "amount", kind: "float_range", min: 1, max: 999, decimals: 2 }),
  ]);
  const [previewing, setPreviewing] = useState(false);
  const [previewDraft, setPreviewDraft] = useState<GeneratedDatasetDraft | null>(null);
  const [factoryError, setFactoryError] = useState<string>("");
  const [saveAction, setSaveAction] = useState<"create" | "append">("create");
  const [saveDatasetName, setSaveDatasetName] = useState<string>("");
  const [saveDatasetNameTouched, setSaveDatasetNameTouched] = useState<boolean>(false);
  const [appendTargetDatasetId, setAppendTargetDatasetId] = useState<string>("");
  const [committingFactory, setCommittingFactory] = useState(false);

  // AI Smart Data Generation drawer
  const [aiGenOpen, setAiGenOpen] = useState(false);
  const [aiGenSuiteId, setAiGenSuiteId] = useState<string>("");
  const [aiGenCaseSearch, setAiGenCaseSearch] = useState<string>("");
  const [aiGenSelectedTcIds, setAiGenSelectedTcIds] = useState<string[]>([]);
  const [aiGenModule, setAiGenModule] = useState<string>("");
  const [aiGenHint, setAiGenHint] = useState<string>("");
  const [aiGenerating, setAiGenerating] = useState(false);

  const activeDataset = useMemo(() => {
    if (selectedId) {
      const found = datasets.find((ds) => ds.id === selectedId);
      if (found) return found;
    }
    return datasets[0] ?? null;
  }, [datasets, selectedId]);

  const activeAiSuite = useMemo(
    () => approvedV2Suites.find((s) => s.id === (aiGenSuiteId || approvedV2Suites[0]?.id)),
    [aiGenSuiteId, approvedV2Suites],
  );

  const filteredAiCases = useMemo(() => {
    if (!activeAiSuite) return [];
    const q = aiGenCaseSearch.trim().toLowerCase();
    if (!q) return activeAiSuite.cases;
    return activeAiSuite.cases.filter((tc) =>
      `${tc.id} ${tc.module} ${tc.title} ${tc.priority}`.toLowerCase().includes(q),
    );
  }, [activeAiSuite, aiGenCaseSearch]);

  async function handleCreate() {
    if (!newName.trim()) {
      message.warning("请输入数据集名称");
      return;
    }
    setCreating(true);
    try {
      const res = await apiV2Fetch<{ dataset: ApiV2DatasetRecord }>("/api/api-v2/datasets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          name: newName.trim(),
          module: newModule.trim() || "default",
          description: newDescription.trim(),
          rows: [
            {
              id: createClientRowId("case"),
              name: "默认数据行",
              enabled: true,
              tags: ["default"],
              variables: {},
            },
          ],
        }),
      });
      setSelectedId(res.dataset.id);
      setCreateOpen(false);
      setNewName("");
      setNewModule("default");
      setNewDescription("");
      message.success("数据集已创建");
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "创建数据集失败");
    } finally {
      setCreating(false);
    }
  }

  const factoryEndpointOptions = useMemo(() => {
    const generatable: Array<{ value: string; label: string; disabled?: boolean }> = [];
    const nonGeneratable: Array<{ value: string; label: string; disabled?: boolean }> = [];
    for (const ep of endpoints) {
      const canGenerate = endpointHasGeneratableFields(ep);
      const baseLabel = `${ep.method} ${ep.path} — ${ep.name} (${ep.module})`;
      if (canGenerate) {
        generatable.push({ value: ep.id, label: baseLabel });
      } else {
        nonGeneratable.push({
          value: ep.id,
          label: `${baseLabel} [无请求体字段，不可契约造数]`,
          disabled: true,
        });
      }
    }
    return {
      options: [...generatable, ...nonGeneratable],
      firstGeneratableId: generatable[0]?.value ?? "",
      hasAnyGeneratable: generatable.length > 0,
    };
  }, [endpoints]);

  function openDataFactoryModal() {
    setFactoryError("");
    setPreviewDraft(null);
    setFactoryEndpointId((prev) => {
      const prevEp = endpoints.find((ep) => ep.id === prev);
      if (prevEp && endpointHasGeneratableFields(prevEp)) return prev;
      return factoryEndpointOptions.firstGeneratableId;
    });
    setAppendTargetDatasetId(activeDataset?.id ?? datasets[0]?.id ?? "");
    setSaveAction("create");
    setSaveDatasetName("");
    setSaveDatasetNameTouched(false);
    setFactoryOpen(true);
  }

  function updateFieldRule(ruleId: string, patch: Partial<EditableFieldRule>) {
    setFieldRules((prev) => prev.map((r) => (r.id === ruleId ? { ...r, ...patch } : r)));
  }

  function addFieldRule() {
    setFieldRules((prev) => [
      ...prev,
      createDefaultFieldRule({ name: `field_${prev.length + 1}` }),
    ]);
  }

  function removeFieldRule(ruleId: string) {
    setFieldRules((prev) => prev.filter((r) => r.id !== ruleId));
  }

  function buildFactoryRequestBody(saveMode: "preview" | "create" | "append"): Record<string, unknown> {
    if (factorySource === "endpoint") {
      if (!factoryEndpointId) {
        throw new Error("请先从 API 库选择一个接口");
      }
      if (factoryModes.length === 0) {
        throw new Error("请至少勾选一种契约造数模式");
      }
      const chosenName =
        saveMode === "create"
          ? saveDatasetName.trim() || previewDraft?.name || ""
          : saveDatasetName.trim();
      return {
        projectId,
        source: "endpoint",
        endpointId: factoryEndpointId,
        modes: factoryModes,
        ...(chosenName ? { datasetName: chosenName } : {}),
        saveMode,
        ...(saveMode === "append" ? { targetDatasetId: appendTargetDatasetId || activeDataset?.id } : {}),
      };
    }

    const effectiveName =
      (saveMode === "create" && saveDatasetNameTouched ? saveDatasetName.trim() : "") ||
      rulesDatasetName.trim() ||
      previewDraft?.name ||
      "自定义规则测试数据集";
    if (fieldRules.length === 0) {
      throw new Error("请至少添加 1 条字段生成规则");
    }
    const rulesPayload = buildFieldRulesPayload(fieldRules);
    return {
      projectId,
      source: "rules",
      datasetName: effectiveName,
      module: rulesModule.trim() || "default",
      ...(rulesDescription.trim() ? { description: rulesDescription.trim() } : {}),
      count: Math.min(50, Math.max(1, Math.round(rulesCount || 1))),
      rules: rulesPayload,
      saveMode,
      ...(saveMode === "append" ? { targetDatasetId: appendTargetDatasetId || activeDataset?.id } : {}),
    };
  }

  async function handleFactoryPreview() {
    setFactoryError("");
    setPreviewing(true);
    try {
      const body = buildFactoryRequestBody("preview");
      const res = await apiV2Fetch<{ draft: GeneratedDatasetDraft }>(
        "/api/api-v2/datasets/generate-from-schema",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      setPreviewDraft(res.draft);
      if (!saveDatasetNameTouched) {
        setSaveDatasetName(res.draft.name);
      }
      message.success(`已生成预览：共 ${res.draft.rows.length} 行测试数据`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "生成数据预览失败";
      setFactoryError(msg);
    } finally {
      setPreviewing(false);
    }
  }

  async function handleFactoryCommit() {
    setFactoryError("");
    if (saveAction === "append") {
      const targetId = appendTargetDatasetId || activeDataset?.id;
      if (!targetId) {
        setFactoryError("当前没有可追加的目标数据集，请先选择「新建数据集」");
        return;
      }
    } else {
      const finalName = saveDatasetName.trim() || previewDraft?.name || rulesDatasetName.trim();
      if (!finalName) {
        setFactoryError("请输入新数据集名称");
        return;
      }
    }
    setCommittingFactory(true);
    try {
      const body = buildFactoryRequestBody(saveAction);
      const res = await apiV2Fetch<{ draft: GeneratedDatasetDraft; dataset?: ApiV2DatasetRecord }>(
        "/api/api-v2/datasets/generate-from-schema",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (res.dataset?.id) {
        setSelectedId(res.dataset.id);
      }
      message.success(
        saveAction === "append"
          ? `已向目标数据集追加 ${res.draft.rows.length} 行测试数据`
          : `已写入新数据集「${res.dataset?.name ?? res.draft.name}」（${res.draft.rows.length} 行）`,
      );
      setFactoryOpen(false);
      await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "写入测试数据失败";
      setFactoryError(msg);
    } finally {
      setCommittingFactory(false);
    }
  }

  function openAiGenerateDrawer() {
    const firstSuite = approvedV2Suites[0];
    setAiGenSuiteId(firstSuite?.id ?? "");
    if (firstSuite) {
      const apiCases = firstSuite.cases.filter((c) => !c.isAiCase);
      setAiGenSelectedTcIds((apiCases.length > 0 ? apiCases : firstSuite.cases).map((c) => c.id));
    } else {
      setAiGenSelectedTcIds([]);
    }
    setAiGenCaseSearch("");
    setAiGenModule("");
    setAiGenHint("");
    setAiGenOpen(true);
  }

  async function handleStartAiGenerateDatasets() {
    if (!activeAiSuite) {
      message.warning("请先选择已冻结的 Test Design V2 用例集");
      return;
    }
    setAiGenerating(true);
    try {
      const res = await apiV2Fetch<{ job: ApiV2JobRecord }>("/api/api-v2/jobs/generate-datasets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          approvedSuiteId: activeAiSuite.id,
          ...(aiGenSelectedTcIds.length > 0 ? { testCaseIds: aiGenSelectedTcIds } : {}),
          ...(aiGenModule.trim() ? { module: aiGenModule.trim() } : {}),
          ...(aiGenHint.trim() ? { userHint: aiGenHint.trim() } : {}),
        }),
      });
      message.info("AI 智能造数后台任务已启动，可在顶部任务条查看实时进度");
      onJobStarted(res.job);
      setAiGenOpen(false);
    } catch (err) {
      message.error(err instanceof Error ? err.message : "启动 AI 智能造数失败");
    } finally {
      setAiGenerating(false);
    }
  }

  return (
    <div className="api-v2-tab-root">
      <div className="api-v2-split">
        <div className="geist-list-frame api-v2-sidebar">
          <div className="api-v2-sidebar-controls">
            <Button
              type="primary"
              size="small"
              icon={<PlusOutlined />}
              block
              onClick={() => setCreateOpen(true)}
            >
              新建数据集
            </Button>
            <Flex gap={6}>
              <Button
                size="small"
                icon={<ExperimentOutlined />}
                style={{ flex: 1 }}
                onClick={openDataFactoryModal}
              >
                规则 / 契约造数
              </Button>
              <Button
                size="small"
                icon={<RobotOutlined />}
                style={{ flex: 1 }}
                onClick={openAiGenerateDrawer}
              >
                AI 智能造数
              </Button>
            </Flex>
          </div>
          <div className="api-v2-list-scroll">
            {datasets.length === 0 ? (
              <div className="api-v2-empty-pad">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无共享测试数据集" />
              </div>
            ) : (
              datasets.map((ds) => (
                <button
                  key={ds.id}
                  type="button"
                  className={`api-v2-list-item${activeDataset?.id === ds.id ? " is-active" : ""}`}
                  onClick={() => setSelectedId(ds.id)}
                >
                  <Flex align="center" justify="space-between" gap={6}>
                    <span className="api-v2-list-title" title={ds.name}>{ds.name}</span>
                    <span className="asset-id-chip tabular-nums">引用 {ds.referencingScenarioCount}</span>
                  </Flex>
                  <Flex align="center" justify="space-between" gap={6}>
                    <Tag style={{ margin: 0, fontSize: 11 }}>{ds.module || "default"}</Tag>
                    <Text type="secondary" style={{ fontSize: 12 }} className="tabular-nums">
                      {ds.rows.length} 行
                    </Text>
                  </Flex>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="api-v2-detail-pane">
          {activeDataset ? (
            <DatasetDetailPane
              key={`${activeDataset.id}-${activeDataset.updatedAt}`}
              projectId={projectId}
              dataset={activeDataset}
              endpoints={endpoints}
              environments={environments}
              defaultEnvironmentId={defaultEnvironmentId}
              onRefresh={onRefresh}
              onDeleted={() => setSelectedId("")}
              onOpenScenario={onOpenScenario}
            />
          ) : (
            <div className="geist-list-frame api-v2-empty-pad">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="创建或选择左侧共享测试数据集，供多个 TestCase 复用参数化数据" />
            </div>
          )}
        </div>
      </div>

      {/* Create Dataset Modal */}
      <Modal
        title="新建共享测试数据集"
        open={createOpen}
        confirmLoading={creating}
        okText="创建"
        cancelText="取消"
        onOk={() => void handleCreate()}
        onCancel={() => {
          if (!creating) setCreateOpen(false);
        }}
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>数据集名称</Text>
            <Input
              placeholder="例如：订单金额边界数据集"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>所属模块</Text>
            <Input
              placeholder="orders"
              value={newModule}
              onChange={(e) => setNewModule(e.target.value)}
            />
          </div>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>说明（选填）</Text>
            <Input
              placeholder="订单金额等价类与边界值"
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
            />
          </div>
        </Space>
      </Modal>

      {/* Rule / Schema Data Factory Modal (Zero LLM Cost) */}
      <Modal
        title={
          <Flex align="center" gap={8}>
            <span>规则 / 契约造数（零 LLM 成本 · 即时预览）</span>
          </Flex>
        }
        width="min(860px, 96vw)"
        open={factoryOpen}
        onCancel={() => {
          if (!committingFactory && !previewing) setFactoryOpen(false);
        }}
        footer={
          <Flex justify="space-between" align="center" gap={8} wrap>
            <Button
              icon={<ThunderboltOutlined />}
              loading={previewing}
              disabled={committingFactory}
              onClick={() => void handleFactoryPreview()}
            >
              生成预览
            </Button>
            <Space size={8}>
              <Button
                disabled={committingFactory || previewing}
                onClick={() => setFactoryOpen(false)}
              >
                取消
              </Button>
              <Button
                type="primary"
                icon={<SaveOutlined />}
                loading={committingFactory}
                disabled={previewing}
                onClick={() => void handleFactoryCommit()}
              >
                写入测试数据
              </Button>
            </Space>
          </Flex>
        }
      >
        <Space direction="vertical" size={14} style={{ width: "100%" }}>
          <Segmented<"endpoint" | "rules">
            block
            value={factorySource}
            onChange={(val) => {
              setFactorySource(val);
              setPreviewDraft(null);
              setSaveDatasetName("");
              setSaveDatasetNameTouched(false);
              setFactoryError("");
            }}
            options={[
              { value: "endpoint", label: "从 API 契约造数" },
              { value: "rules", label: "自定义规则批量造数" },
            ]}
          />

          {factoryError && (
            <Alert
              type="error"
              showIcon
              closable
              onClose={() => setFactoryError("")}
              message={factoryError}
            />
          )}

          {factorySource === "endpoint" ? (
            <Space direction="vertical" size={12} style={{ width: "100%" }}>
              <div>
                <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>
                  选择 API 库接口（解析 OpenAPI Request Schema / 参数定义）
                </Text>
                <Select
                  showSearch
                  style={{ width: "100%" }}
                  placeholder="搜索并选择带请求体的接口（METHOD /path）"
                  optionFilterProp="label"
                  value={factoryEndpointId || undefined}
                  onChange={(val) => {
                    setFactoryEndpointId(val);
                    setPreviewDraft(null);
                    setSaveDatasetName("");
                    setSaveDatasetNameTouched(false);
                    setFactoryError("");
                  }}
                  options={factoryEndpointOptions.options}
                />
                {!factoryEndpointOptions.hasAnyGeneratable && (
                  <Alert
                    type="info"
                    showIcon
                    style={{ marginTop: 8 }}
                    message="当前 API 库暂无包含非敏感请求体字段的接口，可切换到「自定义规则批量造数」或「AI 智能造数」。"
                  />
                )}
              </div>
              <div>
                <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 6 }}>
                  造数覆盖维度（可多选）
                </Text>
                <Checkbox.Group
                  value={factoryModes}
                  onChange={(vals) => setFactoryModes(vals as SchemaDataGenerationMode[])}
                >
                  <Flex gap={12} wrap>
                    {SCHEMA_GENERATION_MODES.map((m) => (
                      <Checkbox key={m.value} value={m.value}>
                        {m.label}
                      </Checkbox>
                    ))}
                  </Flex>
                </Checkbox.Group>
              </div>
            </Space>
          ) : (
            <Space direction="vertical" size={12} style={{ width: "100%" }}>
              <div className="api-v2-three-col">
                <div>
                  <Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>数据集名称</Text>
                  <Input
                    size="small"
                    value={rulesDatasetName}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setRulesDatasetName(nextVal);
                      if (!saveDatasetNameTouched) {
                        setSaveDatasetName(nextVal);
                      }
                    }}
                    placeholder="例如：批量订单规则数据集"
                  />
                </div>
                <div>
                  <Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>所属模块</Text>
                  <Input
                    size="small"
                    value={rulesModule}
                    onChange={(e) => setRulesModule(e.target.value)}
                    placeholder="default"
                  />
                </div>
                <div>
                  <Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>生成行数 (1..50)</Text>
                  <InputNumber
                    size="small"
                    min={1}
                    max={50}
                    style={{ width: "100%" }}
                    value={rulesCount}
                    onChange={(val) => setRulesCount(val ?? 10)}
                  />
                </div>
              </div>
              <div>
                <Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>说明（选填）</Text>
                <Input
                  size="small"
                  value={rulesDescription}
                  onChange={(e) => setRulesDescription(e.target.value)}
                  placeholder="描述该批量规则生成的测试场景"
                />
              </div>

              <div className="api-v2-step-card">
                <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
                  <Text strong style={{ fontSize: 12.5 }}>字段生成规则（{fieldRules.length} 个字段）</Text>
                  <Button size="small" icon={<PlusOutlined />} onClick={addFieldRule}>
                    添加字段规则
                  </Button>
                </Flex>
                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                  {fieldRules.map((rule) => (
                    <Flex key={rule.id} gap={6} wrap align="center">
                      <Input
                        size="small"
                        className="mono-text"
                        style={{ width: 140 }}
                        placeholder="字段名"
                        value={rule.name}
                        onChange={(e) => updateFieldRule(rule.id, { name: e.target.value })}
                      />
                      <Select
                        size="small"
                        style={{ width: 120 }}
                        value={rule.kind}
                        options={FIELD_RULE_KIND_OPTIONS}
                        onChange={(kind) => updateFieldRule(rule.id, { kind })}
                      />

                      {rule.kind === "fixed" && (
                        <Input
                          size="small"
                          className="mono-text"
                          style={{ flex: 1, minWidth: 160 }}
                          placeholder="固定值（数字/布尔/字符串/JSON）"
                          value={rule.fixedValueText}
                          onChange={(e) => updateFieldRule(rule.id, { fixedValueText: e.target.value })}
                        />
                      )}

                      {rule.kind === "int_range" && (
                        <Space size={6}>
                          <InputNumber
                            size="small"
                            addonBefore="最小"
                            style={{ width: 120 }}
                            value={rule.min}
                            onChange={(val) => updateFieldRule(rule.id, { min: val ?? 0 })}
                          />
                          <InputNumber
                            size="small"
                            addonBefore="最大"
                            style={{ width: 120 }}
                            value={rule.max}
                            onChange={(val) => updateFieldRule(rule.id, { max: val ?? 100 })}
                          />
                        </Space>
                      )}

                      {rule.kind === "float_range" && (
                        <Space size={6} wrap>
                          <InputNumber
                            size="small"
                            addonBefore="最小"
                            style={{ width: 112 }}
                            value={rule.min}
                            onChange={(val) => updateFieldRule(rule.id, { min: val ?? 0 })}
                          />
                          <InputNumber
                            size="small"
                            addonBefore="最大"
                            style={{ width: 112 }}
                            value={rule.max}
                            onChange={(val) => updateFieldRule(rule.id, { max: val ?? 100 })}
                          />
                          <InputNumber
                            size="small"
                            min={0}
                            max={6}
                            addonBefore="小数位"
                            style={{ width: 116 }}
                            value={rule.decimals}
                            onChange={(val) => updateFieldRule(rule.id, { decimals: val ?? 2 })}
                          />
                        </Space>
                      )}

                      {rule.kind === "enum" && (
                        <Input
                          size="small"
                          className="mono-text"
                          style={{ flex: 1, minWidth: 180 }}
                          placeholder="枚举值（逗号分隔，如 CREATED, PAID, CANCELLED）"
                          value={rule.valuesText}
                          onChange={(e) => updateFieldRule(rule.id, { valuesText: e.target.value })}
                        />
                      )}

                      {rule.kind === "order_id" && (
                        <Input
                          size="small"
                          className="mono-text"
                          addonBefore="前缀"
                          style={{ width: 180 }}
                          placeholder="ORD"
                          value={rule.prefix}
                          onChange={(e) => updateFieldRule(rule.id, { prefix: e.target.value })}
                        />
                      )}

                      {rule.kind === "sequence" && (
                        <Space size={6}>
                          <Input
                            size="small"
                            className="mono-text"
                            addonBefore="前缀"
                            style={{ width: 140 }}
                            placeholder="可选前缀"
                            value={rule.prefix}
                            onChange={(e) => updateFieldRule(rule.id, { prefix: e.target.value })}
                          />
                          <InputNumber
                            size="small"
                            addonBefore="起始"
                            style={{ width: 120 }}
                            value={rule.min}
                            onChange={(val) => updateFieldRule(rule.id, { min: val ?? 1 })}
                          />
                        </Space>
                      )}

                      {rule.kind === "string_length" && (
                        <Space size={6}>
                          <InputNumber
                            size="small"
                            min={1}
                            max={256}
                            addonBefore="长度"
                            style={{ width: 120 }}
                            value={rule.length}
                            onChange={(val) => updateFieldRule(rule.id, { length: val ?? 12 })}
                          />
                          <Input
                            size="small"
                            className="mono-text"
                            addonBefore="前缀"
                            style={{ width: 140 }}
                            placeholder="可选前缀"
                            value={rule.prefix}
                            onChange={(e) => updateFieldRule(rule.id, { prefix: e.target.value })}
                          />
                        </Space>
                      )}

                      {(rule.kind === "uuid" || rule.kind === "timestamp" || rule.kind === "now_iso") && (
                        <Text type="secondary" style={{ flex: 1, fontSize: 12 }}>
                          自动生成，无需额外参数
                        </Text>
                      )}

                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        disabled={fieldRules.length <= 1}
                        onClick={() => removeFieldRule(rule.id)}
                      />
                    </Flex>
                  ))}
                </Space>
              </div>
            </Space>
          )}

          {/* Save Destination */}
          <div className="api-v2-step-card">
            <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 10 }}>
              <Text strong style={{ fontSize: 12.5 }}>写入方式</Text>
              <Segmented<"create" | "append">
                size="small"
                value={saveAction}
                onChange={(val) => setSaveAction(val)}
                options={[
                  { value: "create", label: "新建数据集" },
                  {
                    value: "append",
                    label: "追加到当前选中数据集",
                    disabled: datasets.length === 0,
                  },
                ]}
              />
            </Flex>
            {saveAction === "create" ? (
              <Input
                size="small"
                addonBefore="新数据集名称"
                placeholder="留空则使用默认生成名称"
                value={saveDatasetName}
                onChange={(e) => {
                  setSaveDatasetName(e.target.value);
                  setSaveDatasetNameTouched(true);
                }}
              />
            ) : (
              <Select
                size="small"
                style={{ width: "100%" }}
                placeholder="选择要追加的目标数据集"
                value={appendTargetDatasetId || activeDataset?.id || undefined}
                onChange={setAppendTargetDatasetId}
                options={datasets.map((ds) => ({
                  value: ds.id,
                  label: `${ds.name}（当前 ${ds.rows.length} 行 · ${ds.module}）${activeDataset?.id === ds.id ? " [当前选中]" : ""}`,
                }))}
              />
            )}
          </div>

          {/* Generated Preview Table */}
          {previewDraft && (
            <div className="geist-list-frame api-v2-panel">
              <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 8 }}>
                <Text strong style={{ fontSize: 12.5 }}>
                  生成预览：{previewDraft.name}
                </Text>
                <span className="asset-id-chip tabular-nums">
                  {previewDraft.rows.length} 行 · {previewDraft.columns.length} 列
                </span>
              </Flex>
              <Table<ApiDatasetRowV2>
                size="small"
                rowKey="id"
                pagination={false}
                scroll={{ y: 240 }}
                dataSource={previewDraft.rows}
                columns={[
                  { title: "行名称", dataIndex: "name", width: 170 },
                  {
                    title: "标签",
                    dataIndex: "tags",
                    width: 140,
                    render: (tags: string[]) => (
                      <Flex gap={4} wrap>
                        {(tags ?? []).map((t) => (
                          <Tag key={t} style={{ margin: 0, fontSize: 11 }}>{t}</Tag>
                        ))}
                      </Flex>
                    ),
                  },
                  {
                    title: "变量 Variables",
                    dataIndex: "variables",
                    render: (vars: Record<string, unknown>) => (
                      <span className="mono-text" style={{ fontSize: 12 }}>{JSON.stringify(vars)}</span>
                    ),
                  },
                ]}
              />
            </div>
          )}
        </Space>
      </Modal>

      {/* AI Smart Data Generation Drawer */}
      <Drawer
        title="AI 智能造数（基于冻结用例集与 API 契约）"
        width="min(680px, 100vw)"
        open={aiGenOpen}
        onClose={() => {
          if (!aiGenerating) setAiGenOpen(false);
        }}
        footer={
          <Flex justify="space-between" align="center" gap={8} wrap>
            <Text type="secondary" style={{ fontSize: 12 }}>
              已选 {aiGenSelectedTcIds.length} 条用例（留空则由 AI 基于整份用例集生成）
            </Text>
            <Space size={8}>
              <Button disabled={aiGenerating} onClick={() => setAiGenOpen(false)}>
                取消
              </Button>
              <Button
                type="primary"
                icon={<RobotOutlined />}
                loading={aiGenerating}
                disabled={!activeAiSuite}
                onClick={() => void handleStartAiGenerateDatasets()}
              >
                启动 AI 造数
              </Button>
            </Space>
          </Flex>
        }
      >
        {approvedV2Suites.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="当前项目尚无已批准冻结的 Test Design V2 用例集，请先在「测试设计」冻结测试用例集。"
          />
        ) : (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <div>
              <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>
                选择已冻结的 Test Design V2 用例集
              </Text>
              <Select
                style={{ width: "100%" }}
                value={activeAiSuite?.id}
                onChange={(id) => {
                  setAiGenSuiteId(id);
                  const nextSuite = approvedV2Suites.find((s) => s.id === id);
                  if (nextSuite) {
                    const apiCases = nextSuite.cases.filter((c) => !c.isAiCase);
                    setAiGenSelectedTcIds((apiCases.length > 0 ? apiCases : nextSuite.cases).map((c) => c.id));
                  } else {
                    setAiGenSelectedTcIds([]);
                  }
                }}
                options={approvedV2Suites.map((s) => ({
                  value: s.id,
                  label: `${s.planTitle || "测试设计"} · v${s.version}（${s.caseCount} 条用例）`,
                }))}
              />
            </div>

            <div className="api-v2-two-col">
              <div>
                <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>
                  目标模块（选填）
                </Text>
                <Input
                  size="small"
                  placeholder="留空则按用例模块自动归类"
                  value={aiGenModule}
                  onChange={(e) => setAiGenModule(e.target.value)}
                />
              </div>
              <div>
                <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>
                  过滤 TC-* 用例
                </Text>
                <Input
                  allowClear
                  size="small"
                  prefix={<SearchOutlined />}
                  placeholder="按编号、标题或模块筛选..."
                  value={aiGenCaseSearch}
                  onChange={(e) => setAiGenCaseSearch(e.target.value)}
                />
              </div>
            </div>

            <div>
              <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>
                造数指引 userHint（选填）
              </Text>
              <TextArea
                rows={3}
                value={aiGenHint}
                onChange={(e) => setAiGenHint(e.target.value)}
                placeholder="例如：优先覆盖星辰优选沙盒订单 ORD-V5-NORMAL / ORD-V5-OVER500 / ORD-CROSS-BORDER"
              />
            </div>

            <Flex justify="space-between" align="center" gap={8} wrap>
              <Text strong style={{ fontSize: 12.5 }}>
                指定参考用例（可选）
              </Text>
              <Space size={6} wrap>
                <Button
                  size="small"
                  onClick={() =>
                    setAiGenSelectedTcIds(filteredAiCases.filter((c) => !c.isAiCase).map((c) => c.id))
                  }
                >
                  仅勾选接口业务用例 ({filteredAiCases.filter((c) => !c.isAiCase).length})
                </Button>
                <Button
                  size="small"
                  onClick={() => setAiGenSelectedTcIds(filteredAiCases.map((c) => c.id))}
                >
                  全选当前筛选 ({filteredAiCases.length})
                </Button>
                <Button size="small" onClick={() => setAiGenSelectedTcIds([])}>
                  清空选择
                </Button>
              </Space>
            </Flex>

            <div className="geist-list-frame api-v2-drawer-case-list">
              {filteredAiCases.map((tc) => {
                const checked = aiGenSelectedTcIds.includes(tc.id);
                return (
                  <label key={tc.id} className="api-v2-case-check-row">
                    <Checkbox
                      checked={checked}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setAiGenSelectedTcIds((prev) => [...prev, tc.id]);
                        } else {
                          setAiGenSelectedTcIds((prev) => prev.filter((id) => id !== tc.id));
                        }
                      }}
                    />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Flex align="center" gap={6} wrap>
                        <span className="asset-id-chip">{tc.id}</span>
                        <Tag color={tc.isAiCase ? "purple" : "cyan"} style={{ margin: 0, fontSize: 11 }}>
                          {tc.isAiCase ? "AI 行为" : "接口业务"}
                        </Tag>
                        <Tag style={{ margin: 0, fontSize: 11 }}>{tc.priority}</Tag>
                        <Tag style={{ margin: 0, fontSize: 11 }}>{tc.module}</Tag>
                        <Text strong style={{ fontSize: 13 }}>{tc.title}</Text>
                      </Flex>
                    </div>
                  </label>
                );
              })}
            </div>
          </Space>
        )}
      </Drawer>
    </div>
  );
}
