import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  BugOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  ForkOutlined,
  LockOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RobotOutlined,
  SaveOutlined,
  SearchOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  WarningOutlined,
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
import { useEffect, useMemo, useState } from "react";
import ExecutionDiagnosis from "../ExecutionDiagnosis";
import type { ProjectEnvironmentRecord } from "../types";
import RuntimeAuthPanel from "./RuntimeAuthPanel";
import {
  CHANGED_REF_KIND_LABELS,
  CHANGED_REF_REASON_LABELS,
  EMPTY_RUNTIME_AUTH,
  HTTP_METHOD_CLASS,
  apiV2Fetch,
  buildRuntimeAuthPayload,
  formatDurationMs,
  formatJsonSafe,
  formatRuntimeAuthButtonLabel,
  formatShortTime,
  parseScenarioYamlToDoc,
  serializeScenarioDocToYaml,
  validateRuntimeAuthDraft,
  type ApiAssertionOperator,
  type ApiAssertionType,
  type ApiAssertionV2,
  type ApiAssetKind,
  type ApiCaptureV2,
  type ApiForeachStepV2,
  type ApiIfStepV2,
  type ApiIncludeStepV2,
  type ApiRequestStepV2,
  type ApiRunMode,
  type ApiScenarioDocumentV2,
  type ApiStepV2,
  type ApiV2DatasetRecord,
  type ApiV2EndpointRecord,
  type ApiV2JobRecord,
  type ApiV2RunRecord,
  type ApiV2ScenarioRecord,
  type ApprovedV2SuiteOption,
  type RuntimeAuthDraft,
} from "./types";

const { Text } = Typography;
const { TextArea } = Input;

const ASSERTION_TYPES: Array<{ value: ApiAssertionType; label: string }> = [
  { value: "status", label: "status" },
  { value: "jsonpath", label: "jsonpath" },
  { value: "regex", label: "regex" },
  { value: "header", label: "header" },
  { value: "body", label: "body" },
  { value: "duration", label: "duration" },
  { value: "json_schema", label: "json_schema" },
];

const ASSERTION_OPERATORS: ApiAssertionOperator[] = [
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
];

const CAPTURE_TYPES: Array<{ value: ApiCaptureV2["type"]; label: string }> = [
  { value: "jsonpath", label: "jsonpath" },
  { value: "regex", label: "regex" },
  { value: "header", label: "header" },
  { value: "body", label: "body" },
  { value: "status", label: "status" },
];

interface TestCaseTabProps {
  projectId: string;
  scenarios: ApiV2ScenarioRecord[];
  endpoints: ApiV2EndpointRecord[];
  datasets: ApiV2DatasetRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  approvedV2Suites: ApprovedV2SuiteOption[];
  selectedScenarioId: string;
  onSelectScenarioId: (id: string) => void;
  onRefresh: () => Promise<void>;
  onJobStarted: (job: ApiV2JobRecord) => void;
}

interface ScenarioDetailPaneProps {
  projectId: string;
  scenario: ApiV2ScenarioRecord;
  endpoints: ApiV2EndpointRecord[];
  datasets: ApiV2DatasetRecord[];
  components: ApiV2ScenarioRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  onSelectScenarioId: (id: string) => void;
  onSelectVersion: (versionRecord: ApiV2ScenarioRecord) => void;
  onRefresh: () => Promise<void>;
}

function parseExpectedInput(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  const num = Number(trimmed);
  if (!Number.isNaN(num) && trimmed === String(num)) return num;
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function formatExpectedValue(val: unknown): string {
  if (val === undefined) return "";
  if (val === null) return "null";
  if (typeof val === "string") return val;
  return JSON.stringify(val);
}

function resolveEndpointForStep(
  step: ApiRequestStepV2,
  endpointsById: Map<string, ApiV2EndpointRecord>,
  endpointsByKey: Map<string, ApiV2EndpointRecord>,
): ApiV2EndpointRecord | undefined {
  if (step.endpoint_id) {
    const byId = endpointsById.get(step.endpoint_id);
    if (byId) return byId;
  }
  if (step.endpoint_ref) {
    const byKey = endpointsByKey.get(step.endpoint_ref);
    if (byKey) return byKey;
  }
  return undefined;
}

function ScenarioDetailPane({
  projectId,
  scenario,
  endpoints,
  datasets,
  components,
  environments,
  defaultEnvironmentId,
  onSelectScenarioId,
  onSelectVersion,
  onRefresh,
}: ScenarioDetailPaneProps) {
  const { message } = AntdApp.useApp();
  const isDraft = scenario.status === "draft";

  const [versions, setVersions] = useState<ApiV2ScenarioRecord[]>([scenario]);
  const [recentRuns, setRecentRuns] = useState<ApiV2RunRecord[]>([]);
  const [detailLoading, setDetailLoading] = useState(true);
  const [selectedRunId, setSelectedRunId] = useState<string>("");

  // Editor state (initialized from scenario via key)
  const [editorMode, setEditorMode] = useState<"visual" | "yaml">("visual");
  const [doc, setDoc] = useState<ApiScenarioDocumentV2>(() => scenario.document);
  const [savedVisualYaml, setSavedVisualYaml] = useState<string>(
    () => serializeScenarioDocToYaml(scenario.document),
  );
  const [savedRawYaml, setSavedRawYaml] = useState<string>(
    () => scenario.yamlContent || serializeScenarioDocToYaml(scenario.document),
  );
  const [yamlText, setYamlText] = useState<string>(
    () => scenario.yamlContent || serializeScenarioDocToYaml(scenario.document),
  );
  const [yamlError, setYamlError] = useState<string>("");
  const [stepBodyDrafts, setStepBodyDrafts] = useState<Record<number, string>>({});
  const [includeInputsDrafts, setIncludeInputsDrafts] = useState<Record<number, string>>({});
  const [variablesDraft, setVariablesDraft] = useState<string | null>(null);

  // Execution bar state
  const [envId, setEnvId] = useState<string>(defaultEnvironmentId || environments[0]?.id || "");
  const [authVisible, setAuthVisible] = useState(false);
  const [authDraft, setAuthDraft] = useState<RuntimeAuthDraft>(EMPTY_RUNTIME_AUTH);
  const [runningMode, setRunningMode] = useState<ApiRunMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [approving, setApproving] = useState(false);
  const [deriving, setDeriving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // AI Fix modal
  const [aiFixOpen, setAiFixOpen] = useState(false);
  const [aiFixHint, setAiFixHint] = useState("");
  const [aiFixing, setAiFixing] = useState(false);

  // Diagnosis Drawer
  const [diagnosisRunId, setDiagnosisRunId] = useState<string>("");

  useEffect(() => {
    let active = true;
    void apiV2Fetch<{
      scenario: ApiV2ScenarioRecord;
      versions: ApiV2ScenarioRecord[];
      recentRuns: ApiV2RunRecord[];
    }>(`/api/api-v2/scenarios/${encodeURIComponent(scenario.id)}?projectId=${encodeURIComponent(projectId)}`)
      .then((res) => {
        if (!active) return;
        setVersions(res.versions);
        setRecentRuns(res.recentRuns);
        if (res.recentRuns[0]?.id) {
          setSelectedRunId((prev) => prev || res.recentRuns[0].id);
        }
      })
      .catch(() => {
        // Keep initial versions list on transient fetch error
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, scenario.id, scenario.updatedAt]);

  const endpointsById = useMemo(() => new Map(endpoints.map((ep) => [ep.id, ep])), [endpoints]);
  const endpointsByKey = useMemo(() => {
    const map = new Map<string, ApiV2EndpointRecord>();
    for (const ep of endpoints) {
      map.set(`${ep.method.toUpperCase()} ${ep.path}`, ep);
      if (ep.operationId && !map.has(ep.operationId)) map.set(ep.operationId, ep);
      if (ep.name && !map.has(ep.name)) map.set(ep.name, ep);
    }
    return map;
  }, [endpoints]);

  const uniqueComponents = useMemo(() => {
    const byLineage = new Map<string, ApiV2ScenarioRecord>();
    for (const comp of components) {
      if (comp.lineageId === scenario.lineageId) continue;
      const existing = byLineage.get(comp.lineageId);
      if (!existing || (comp.status === "approved" && existing.status !== "approved") || comp.version > existing.version) {
        byLineage.set(comp.lineageId, comp);
      }
    }
    return Array.from(byLineage.values());
  }, [components, scenario.lineageId]);

  const boundDataset = useMemo(() => {
    if (doc.dataset_id) {
      const byId = datasets.find((d) => d.id === doc.dataset_id);
      if (byId) return byId;
    }
    if (doc.dataset_ref) {
      return datasets.find((d) => d.name === doc.dataset_ref || d.id === doc.dataset_ref);
    }
    return undefined;
  }, [datasets, doc.dataset_id, doc.dataset_ref]);

  const boundDatasetTagOptions = useMemo(() => {
    if (!boundDataset) return [];
    const tagSet = new Set<string>();
    for (const row of boundDataset.rows) {
      for (const tag of row.tags ?? []) {
        if (tag) tagSet.add(tag);
      }
    }
    for (const selectedTag of doc.dataset_row_tags ?? []) {
      if (selectedTag) tagSet.add(selectedTag);
    }
    return Array.from(tagSet)
      .sort((a, b) => a.localeCompare(b, "zh-CN"))
      .map((tag) => ({ value: tag, label: tag }));
  }, [boundDataset, doc.dataset_row_tags]);

  const boundDatasetRowNameOptions = useMemo(() => {
    if (!boundDataset) return [];
    const nameSet = new Set<string>();
    for (const row of boundDataset.rows) {
      if (row.name) nameSet.add(row.name);
    }
    for (const selectedName of doc.dataset_row_names ?? []) {
      if (selectedName) nameSet.add(selectedName);
    }
    return Array.from(nameSet).map((name) => ({ value: name, label: name }));
  }, [boundDataset, doc.dataset_row_names]);

  const boundDatasetVarNames = useMemo(() => {
    if (!boundDataset) return [];
    const varSet = new Set<string>();
    for (const col of boundDataset.columns ?? []) {
      if (col.name) varSet.add(col.name);
    }
    for (const row of boundDataset.rows) {
      for (const key of Object.keys(row.variables ?? {})) {
        if (key) varSet.add(key);
      }
    }
    return Array.from(varSet);
  }, [boundDataset]);

  const latestRun = recentRuns[0] ?? null;
  const latestRunFailed = Boolean(latestRun && latestRun.status !== "passed");
  const activeRun = useMemo(
    () => recentRuns.find((r) => r.id === selectedRunId) ?? recentRuns[0] ?? null,
    [recentRuns, selectedRunId],
  );

  const stepBodyErrors = useMemo(() => {
    const errors: Record<number, string> = {};
    for (const [idxStr, raw] of Object.entries(stepBodyDrafts)) {
      const idx = Number(idxStr);
      if (Number.isNaN(idx) || idx < 0 || idx >= doc.steps.length) continue;
      if (doc.steps[idx]?.kind !== "request") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        JSON.parse(trimmed);
      } catch (err) {
        errors[idx] = err instanceof Error ? err.message : "JSON 语法错误";
      }
    }
    return errors;
  }, [doc.steps, stepBodyDrafts]);

  const invalidStepBodyIndices = useMemo(
    () => Object.keys(stepBodyErrors).map(Number).sort((a, b) => a - b),
    [stepBodyErrors],
  );

  const includeInputsErrors = useMemo(() => {
    const errors: Record<number, string> = {};
    for (const [idxStr, rawText] of Object.entries(includeInputsDrafts)) {
      const idx = Number(idxStr);
      const step = doc.steps[idx];
      if (!step || step.kind !== "include") continue;
      if (!rawText.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          errors[idx] = "inputs 必须是 JSON 对象";
        }
      } catch (err) {
        errors[idx] = err instanceof Error ? err.message : "JSON 语法错误";
      }
    }
    return errors;
  }, [doc.steps, includeInputsDrafts]);

  const variablesError = useMemo(() => {
    if (variablesDraft === null || !variablesDraft.trim()) return "";
    try {
      const parsed: unknown = JSON.parse(variablesDraft);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return "variables 必须是 JSON 对象";
      }
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : "JSON 语法错误";
    }
  }, [variablesDraft]);

  const invalidIncludeInputsIndices = useMemo(
    () => Object.keys(includeInputsErrors).map(Number).sort((a, b) => a - b),
    [includeInputsErrors],
  );

  const isDirty = useMemo(() => {
    if (!isDraft) return false;
    if (editorMode === "yaml") {
      return yamlText.trim() !== savedRawYaml.trim() && yamlText.trim() !== savedVisualYaml.trim();
    }
    if (
      Object.keys(stepBodyDrafts).length > 0 ||
      Object.keys(includeInputsDrafts).length > 0 ||
      variablesDraft !== null
    ) {
      return true;
    }
    return serializeScenarioDocToYaml(doc).trim() !== savedVisualYaml.trim();
  }, [
    doc,
    editorMode,
    includeInputsDrafts,
    isDraft,
    savedRawYaml,
    savedVisualYaml,
    stepBodyDrafts,
    variablesDraft,
    yamlText,
  ]);

  function updateDoc(updater: (prev: ApiScenarioDocumentV2) => ApiScenarioDocumentV2) {
    setDoc((prev) => {
      const next = updater(prev);
      setYamlText(serializeScenarioDocToYaml(next));
      setYamlError("");
      return next;
    });
  }

  function handleSwitchMode(nextMode: "visual" | "yaml") {
    if (nextMode === editorMode) return;
    if (nextMode === "yaml") {
      if (invalidStepBodyIndices.length > 0) {
        message.error(
          `第 ${invalidStepBodyIndices.map((i) => i + 1).join("、")} 步的 JSON Body 语法有误，请修正后再切换至 YAML 视图`,
        );
        return;
      }
      if (invalidIncludeInputsIndices.length > 0) {
        message.error(
          `第 ${invalidIncludeInputsIndices.map((i) => i + 1).join("、")} 步的组件 inputs JSON 语法有误，请修正后再切换至 YAML 视图`,
        );
        return;
      }
      if (variablesError) {
        message.error(`场景变量 variables JSON 语法有误：${variablesError}`);
        return;
      }
      const currentVisualYaml = serializeScenarioDocToYaml(doc);
      const isVisualClean =
        currentVisualYaml.trim() === savedVisualYaml.trim() &&
        Object.keys(stepBodyDrafts).length === 0 &&
        Object.keys(includeInputsDrafts).length === 0 &&
        variablesDraft === null;
      setYamlText(isVisualClean ? savedRawYaml : currentVisualYaml);
      setYamlError("");
      setEditorMode("yaml");
    } else {
      const parsed = parseScenarioYamlToDoc(yamlText);
      if (parsed.error || !parsed.doc) {
        setYamlError(parsed.error ?? "YAML 解析失败");
        message.warning("YAML 存在语法或结构错误，请修正后再切换回可视化编排（编辑内容已保留）");
        return;
      }
      setDoc(parsed.doc);
      setStepBodyDrafts({});
      setIncludeInputsDrafts({});
      setVariablesDraft(null);
      setYamlError("");
      setEditorMode("visual");
    }
  }

  function handleYamlChange(nextText: string) {
    setYamlText(nextText);
    const parsed = parseScenarioYamlToDoc(nextText);
    setYamlError(parsed.error ?? "");
  }

  async function handleSaveDraft(silent = false): Promise<boolean> {
    if (!isDraft) return true;
    if (editorMode === "visual") {
      if (invalidStepBodyIndices.length > 0) {
        message.error(
          `第 ${invalidStepBodyIndices.map((i) => i + 1).join("、")} 步的 JSON Body 语法有误，请修正后再保存草稿`,
        );
        return false;
      }
      if (invalidIncludeInputsIndices.length > 0) {
        message.error(
          `第 ${invalidIncludeInputsIndices.map((i) => i + 1).join("、")} 步的组件 inputs JSON 语法有误，请修正后再保存草稿`,
        );
        return false;
      }
      if (variablesError) {
        message.error(`场景变量 variables JSON 语法有误：${variablesError}`);
        return false;
      }
    }
    setSaving(true);
    try {
      let payload: Record<string, unknown>;
      if (editorMode === "yaml") {
        const parsed = parseScenarioYamlToDoc(yamlText);
        if (parsed.error) {
          throw new Error(`YAML 校验失败：${parsed.error}`);
        }
        payload = {
          projectId,
          name: parsed.doc?.name || scenario.name,
          description: parsed.doc?.description ?? scenario.description,
          yamlContent: yamlText,
        };
      } else {
        payload = {
          projectId,
          name: doc.name,
          description: doc.description ?? "",
          document: doc,
        };
      }
      const res = await apiV2Fetch<{ scenario: ApiV2ScenarioRecord }>(
        `/api/api-v2/scenarios/${encodeURIComponent(scenario.id)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const nextVisualYaml = serializeScenarioDocToYaml(res.scenario.document);
      const nextRawYaml = res.scenario.yamlContent || nextVisualYaml;
      setDoc(res.scenario.document);
      setSavedVisualYaml(nextVisualYaml);
      setSavedRawYaml(nextRawYaml);
      setYamlText(nextRawYaml);
      setStepBodyDrafts({});
      setIncludeInputsDrafts({});
      setVariablesDraft(null);
      setYamlError("");
      if (!silent) {
        message.success("草稿已保存");
      }
      await onRefresh();
      return true;
    } catch (err) {
      message.error(err instanceof Error ? err.message : "保存草稿失败");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleRun(mode: ApiRunMode) {
    const targetEnvId = envId || defaultEnvironmentId || environments[0]?.id || "";
    if (!targetEnvId) {
      message.warning("请先选择测试环境");
      return;
    }
    const authErr = validateRuntimeAuthDraft(authDraft);
    if (authErr) {
      setAuthVisible(true);
      message.warning(authErr);
      return;
    }
    if (mode === "debug" && isDraft && isDirty) {
      const savedOk = await handleSaveDraft(true);
      if (!savedOk) return;
      message.info("已自动保存未提交的草稿改动并开始调试");
    }
    setRunningMode(mode);
    try {
      const runtimeAuth = buildRuntimeAuthPayload(authDraft);
      const res = await apiV2Fetch<{ run: ApiV2RunRecord }>(
        `/api/api-v2/scenarios/${encodeURIComponent(scenario.id)}/run`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            environmentId: targetEnvId,
            runMode: mode,
            ...(runtimeAuth ? { runtimeAuth } : {}),
          }),
        },
      );
      setRecentRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
      setSelectedRunId(res.run.id);
      if (res.run.status === "passed") {
        message.success(`${mode === "regression" ? "正式回归" : "调试运行"}通过（${res.run.passedSteps} 步）`);
      } else {
        message.warning(`${mode === "regression" ? "正式回归" : "调试运行"}未通过（状态：${res.run.status}）`);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : "场景运行失败");
    } finally {
      setRunningMode(null);
    }
  }

  async function handleApprove() {
    setApproving(true);
    try {
      const res = await apiV2Fetch<{ scenario: ApiV2ScenarioRecord }>(
        `/api/api-v2/scenarios/${encodeURIComponent(scenario.id)}/approve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId }),
        },
      );
      message.success(`已批准并冻结 v${res.scenario.version}`);
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "批准冻结失败");
    } finally {
      setApproving(false);
    }
  }

  async function handleDerive() {
    setDeriving(true);
    try {
      const res = await apiV2Fetch<{ scenario: ApiV2ScenarioRecord }>(
        `/api/api-v2/scenarios/${encodeURIComponent(scenario.id)}/derive`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId }),
        },
      );
      message.success(`已派生新草稿 v${res.scenario.version}`);
      onSelectScenarioId(res.scenario.id);
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "派生新草稿失败");
    } finally {
      setDeriving(false);
    }
  }

  async function handleDeleteDraft() {
    setDeleting(true);
    try {
      await apiV2Fetch(
        `/api/api-v2/scenarios/${encodeURIComponent(scenario.id)}?projectId=${encodeURIComponent(projectId)}`,
        { method: "DELETE" },
      );
      message.success("草稿已删除");
      onSelectScenarioId("");
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "删除草稿失败");
    } finally {
      setDeleting(false);
    }
  }

  async function handleAiFix() {
    setAiFixing(true);
    try {
      const res = await apiV2Fetch<{ scenario: ApiV2ScenarioRecord; changeSummary: string }>(
        `/api/api-v2/scenarios/${encodeURIComponent(scenario.id)}/ai-fix`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            ...(latestRun && latestRun.status !== "passed" ? { runId: latestRun.id } : {}),
            ...(aiFixHint.trim() ? { userHint: aiFixHint.trim() } : {}),
          }),
        },
      );
      const nextVisualYaml = serializeScenarioDocToYaml(res.scenario.document);
      const nextRawYaml = res.scenario.yamlContent || nextVisualYaml;
      setDoc(res.scenario.document);
      setSavedVisualYaml(nextVisualYaml);
      setSavedRawYaml(nextRawYaml);
      setYamlText(nextRawYaml);
      setStepBodyDrafts({});
      setIncludeInputsDrafts({});
      setVariablesDraft(null);
      setYamlError("");
      setAiFixOpen(false);
      setAiFixHint("");
      message.success(`AI 修复已更新草稿：${res.changeSummary || "请复核后重新调试运行"}`);
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "AI 修复失败");
    } finally {
      setAiFixing(false);
    }
  }

  function addStep(kind: ApiStepV2["kind"]) {
    const firstEp = endpoints[0];
    const firstComp = uniqueComponents[0];
    let newStep: ApiStepV2;
    if (kind === "request") {
      newStep = firstEp
        ? {
            kind: "request",
            name: firstEp.name,
            endpoint_id: firstEp.id,
            endpoint_ref: `${firstEp.method} ${firstEp.path}`,
            expected_status: 200,
          }
        : {
            kind: "request",
            name: "HTTP 请求",
            request: { method: "GET", path: "/health" },
            expected_status: 200,
          };
    } else if (kind === "include") {
      newStep = {
        kind: "include",
        name: firstComp ? `调用 ${firstComp.name}` : "调用公共组件",
        component_ref: firstComp?.name ?? "auth_setup",
        ...(firstComp ? { component_lineage_id: firstComp.lineageId } : {}),
      };
    } else if (kind === "if") {
      newStep = {
        kind: "if",
        name: "条件分支",
        condition: "status == 200",
        then: [
          firstEp
            ? { kind: "request", name: firstEp.name, endpoint_id: firstEp.id, expected_status: 200 }
            : { kind: "request", name: "分支请求", request: { method: "GET", path: "/health" }, expected_status: 200 },
        ],
      };
    } else {
      newStep = {
        kind: "foreach",
        name: "循环步骤",
        items: "items",
        item_var: "item",
        steps: [
          firstEp
            ? { kind: "request", name: firstEp.name, endpoint_id: firstEp.id, expected_status: 200 }
            : { kind: "request", name: "循环请求", request: { method: "GET", path: "/health" }, expected_status: 200 },
        ],
      };
    }
    updateDoc((prev) => ({ ...prev, steps: [...prev.steps, newStep] }));
  }

  function updateStep(index: number, nextStep: ApiStepV2) {
    updateDoc((prev) => ({
      ...prev,
      steps: prev.steps.map((s, i) => (i === index ? nextStep : s)),
    }));
  }

  function removeStep(index: number) {
    if (doc.steps.length <= 1) {
      message.warning("场景至少需要保留 1 个步骤");
      return;
    }
    updateDoc((prev) => ({
      ...prev,
      steps: prev.steps.filter((_, i) => i !== index),
    }));
    setStepBodyDrafts({});
    setIncludeInputsDrafts({});
    setVariablesDraft(null);
  }

  function moveStep(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= doc.steps.length) return;
    updateDoc((prev) => {
      const copy = [...prev.steps];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return { ...prev, steps: copy };
    });
    setStepBodyDrafts({});
    setIncludeInputsDrafts({});
    setVariablesDraft(null);
  }

  async function handleCopyVarTemplate(colName: string) {
    const tpl = `\${${colName}}`;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(tpl);
        message.success(`已复制 ${tpl}`);
      } else {
        message.warning(`浏览器未开放剪贴板权限，请手动复制：${tpl}`);
      }
    } catch {
      message.warning(`复制失败，请手动复制：${tpl}`);
    }
  }

  return (
    <div className="api-v2-detail-stack">
      {/* Header & Lifecycle Bar */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="flex-start" gap={12} wrap>
          <div style={{ minWidth: 0, flex: "1 1 320px" }}>
            <Flex align="center" gap={8} wrap>
              <Text strong style={{ fontSize: 15 }}>{scenario.name}</Text>
              <Tag color={scenario.assetKind === "component" ? "purple" : "blue"} style={{ margin: 0 }}>
                {scenario.assetKind === "component" ? "公共组件" : "TestCase"}
              </Tag>
              <Tag
                color={
                  scenario.status === "approved"
                    ? "green"
                    : scenario.status === "draft"
                      ? "gold"
                      : "default"
                }
                style={{ margin: 0 }}
              >
                {scenario.status === "approved" ? "已冻结" : scenario.status === "draft" ? "草稿" : "已替代"}
              </Tag>
              <Select
                size="small"
                aria-label="切换版本"
                style={{ width: 120 }}
                value={scenario.id}
                onChange={(id) => {
                  const chosen = versions.find((v) => v.id === id);
                  if (chosen) {
                    onSelectVersion(chosen);
                  } else {
                    onSelectScenarioId(id);
                  }
                }}
                options={versions.map((v) => ({
                  value: v.id,
                  label: `v${v.version} (${v.status === "approved" ? "已冻结" : v.status === "draft" ? "草稿" : "旧版"})`,
                }))}
              />
            </Flex>
            {scenario.approvedTestCaseIds.length > 0 && (
              <Flex gap={6} wrap style={{ marginTop: 8 }}>
                {scenario.approvedTestCaseIds.map((tcId) => (
                  <span key={tcId} className="asset-id-chip">{tcId}</span>
                ))}
              </Flex>
            )}
          </div>

          <Space size={6} wrap>
            <Select
              size="small"
              aria-label="执行测试环境"
              placeholder="选择测试环境"
              style={{ minWidth: 185 }}
              value={envId || undefined}
              onChange={setEnvId}
              options={environments.map((env) => ({
                value: env.id,
                label: env.name,
              }))}
            />
            <Button
              size="small"
              icon={<LockOutlined />}
              type={
                authDraft.type !== "none" ||
                (authDraft.variables ?? []).some((v) => v.key.trim() && v.value.length > 0)
                  ? "primary"
                  : "default"
              }
              onClick={() => setAuthVisible((v) => !v)}
            >
              {formatRuntimeAuthButtonLabel(authDraft)}
            </Button>
            <Button
              size="small"
              icon={<PlayCircleOutlined />}
              loading={runningMode === "debug"}
              disabled={runningMode !== null || environments.length === 0}
              onClick={() => void handleRun("debug")}
            >
              一键调试 (Debug)
            </Button>

            {isDraft ? (
              <>
                <Button
                  size="small"
                  type="primary"
                  icon={<SaveOutlined />}
                  loading={saving}
                  onClick={() => void handleSaveDraft()}
                >
                  {isDirty ? "保存草稿 *" : "保存草稿"}
                </Button>
                <Button
                  size="small"
                  icon={<ToolOutlined />}
                  disabled={!latestRunFailed}
                  onClick={() => setAiFixOpen(true)}
                  title={latestRunFailed ? "基于最近一次失败运行发起 AI 自动修复" : "需先有失败运行记录才可触发 AI 报错修复"}
                >
                  AI 报错修复
                </Button>
                <Popconfirm
                  title="批准并冻结当前场景？"
                  description="冻结后该版本不可直接修改，并可作为正式回归与 OPA 门禁证据。"
                  okText="批准冻结"
                  cancelText="取消"
                  onConfirm={() => void handleApprove()}
                >
                  <Button size="small" icon={<CheckCircleOutlined />} loading={approving}>
                    批准并冻结
                  </Button>
                </Popconfirm>
                <Popconfirm
                  title="删除当前草稿？"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void handleDeleteDraft()}
                >
                  <Button size="small" danger icon={<DeleteOutlined />} loading={deleting}>
                    删除草稿
                  </Button>
                </Popconfirm>
              </>
            ) : scenario.status === "approved" ? (
              <>
                <Button
                  size="small"
                  type="primary"
                  icon={<ThunderboltOutlined />}
                  loading={runningMode === "regression"}
                  disabled={runningMode !== null || environments.length === 0}
                  onClick={() => void handleRun("regression")}
                >
                  正式回归 (Regression)
                </Button>
                <Button
                  size="small"
                  icon={<ForkOutlined />}
                  loading={deriving}
                  onClick={() => void handleDerive()}
                >
                  派生新草稿
                </Button>
              </>
            ) : null}
          </Space>
        </Flex>

        {authVisible && (
          <div style={{ marginTop: 12 }}>
            <RuntimeAuthPanel value={authDraft} onChange={setAuthDraft} compact />
          </div>
        )}

        {scenario.unanchoredPaths.length > 0 && (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 12 }}
            message={`存在 ${scenario.unanchoredPaths.length} 个未锚定到 OpenAPI 契约的接口路径`}
            description={
              <Flex gap={6} wrap style={{ marginTop: 4 }}>
                {scenario.unanchoredPaths.map((p) => (
                  <span key={p} className="asset-id-chip mono-text">{p}</span>
                ))}
              </Flex>
            }
          />
        )}

        {scenario.upstreamChanged && (
          <Alert
            type="warning"
            showIcon
            icon={<WarningOutlined />}
            style={{ marginTop: 12 }}
            message="上游资产已发生变更，建议重新调试运行并复核断言"
            description={
              <Flex gap={6} wrap style={{ marginTop: 4 }}>
                {scenario.changedRefs.map((ref) => (
                  <Tag key={`${ref.kind}-${ref.id}`} color="orange" style={{ margin: 0 }}>
                    {CHANGED_REF_KIND_LABELS[ref.kind]}：{ref.name}（{CHANGED_REF_REASON_LABELS[ref.reason]}）
                  </Tag>
                ))}
              </Flex>
            }
          />
        )}
      </div>

      {/* Dual-View Editor */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 12 }}>
          <Space size={8}>
            <Segmented<"visual" | "yaml">
              size="small"
              value={editorMode}
              onChange={(val) => handleSwitchMode(val)}
              options={[
                { value: "visual", label: "可视化编排" },
                { value: "yaml", label: "YAML 源码", icon: <CodeOutlined /> },
              ]}
            />
            {scenario.status === "superseded" ? (
              <Tag style={{ margin: 0 }}>历史归档版本（已由新版本替代，仅供只读回溯）</Tag>
            ) : !isDraft ? (
              <Tag style={{ margin: 0 }}>只读（冻结版本不可直接修改，请先派生新草稿）</Tag>
            ) : null}
          </Space>
          {editorMode === "yaml" && (
            <Tag color={yamlError ? "red" : "green"} style={{ margin: 0 }}>
              {yamlError ? "YAML 语法有误" : "YAML 语法有效"}
            </Tag>
          )}
        </Flex>

        {editorMode === "visual" ? (
          <Space direction="vertical" size={14} style={{ width: "100%" }}>
            {/* Basic metadata & dataset/component bindings */}
            <div className="api-v2-two-col">
              <div>
                <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>场景名称</Text>
                <Input
                  size="small"
                  disabled={!isDraft}
                  value={doc.name}
                  onChange={(e) => updateDoc((prev) => ({ ...prev, name: e.target.value }))}
                />
              </div>
              <div>
                <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                  绑定共享测试数据集（dataset_ref）
                </Text>
                <Select
                  size="small"
                  allowClear
                  disabled={!isDraft}
                  placeholder="不绑定共享数据集（单次执行）"
                  style={{ width: "100%" }}
                  value={boundDataset?.id}
                  onChange={(datasetId) => {
                    const ds = datasets.find((d) => d.id === datasetId);
                    updateDoc((prev) => {
                      const next = { ...prev };
                      if (ds) {
                        next.dataset_id = ds.id;
                        next.dataset_ref = ds.name;
                      } else {
                        delete next.dataset_id;
                        delete next.dataset_ref;
                      }
                      delete next.dataset_row_tags;
                      delete next.dataset_row_names;
                      return next;
                    });
                  }}
                  options={datasets.map((ds) => ({
                    value: ds.id,
                    label: `${ds.name}（${ds.rows.length} 行 · ${ds.module}）`,
                  }))}
                />
              </div>
            </div>

            {boundDataset && (
              <Space direction="vertical" size={10} style={{ width: "100%" }}>
                <div className="api-v2-two-col">
                  <div>
                    <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                      按标签筛选数据行 (dataset_row_tags)
                    </Text>
                    <Select
                      size="small"
                      mode="multiple"
                      allowClear
                      disabled={!isDraft}
                      placeholder="留空则执行全部已启用数据行"
                      style={{ width: "100%" }}
                      value={doc.dataset_row_tags ?? []}
                      onChange={(vals) =>
                        updateDoc((prev) => {
                          const next = { ...prev };
                          if (vals.length > 0) {
                            next.dataset_row_tags = vals;
                          } else {
                            delete next.dataset_row_tags;
                          }
                          return next;
                        })
                      }
                      options={boundDatasetTagOptions}
                    />
                  </div>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                      按行名筛选 (dataset_row_names)
                    </Text>
                    <Select
                      size="small"
                      mode="multiple"
                      allowClear
                      disabled={!isDraft}
                      placeholder="留空则不限制行名"
                      style={{ width: "100%" }}
                      value={doc.dataset_row_names ?? []}
                      onChange={(vals) =>
                        updateDoc((prev) => {
                          const next = { ...prev };
                          if (vals.length > 0) {
                            next.dataset_row_names = vals;
                          } else {
                            delete next.dataset_row_names;
                          }
                          return next;
                        })
                      }
                      options={boundDatasetRowNameOptions}
                    />
                  </div>
                </div>

                {boundDatasetVarNames.length > 0 && (
                  <div className="api-v2-var-strip">
                    <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
                      可用数据变量（点击复制模板）
                    </Text>
                    <Flex gap={6} wrap>
                      {boundDatasetVarNames.map((colName) => (
                        <button
                          key={colName}
                          type="button"
                          className="api-v2-var-chip"
                          title={`点击复制 \${${colName}}`}
                          onClick={() => void handleCopyVarTemplate(colName)}
                        >
                          <span className="mono-text">{`\${${colName}}`}</span>
                          <CopyOutlined style={{ fontSize: 11, opacity: 0.7 }} />
                        </button>
                      ))}
                    </Flex>
                  </div>
                )}

                <Collapse
                  size="small"
                  items={[
                    {
                      key: "dataset-preview",
                      label: `内联数据行预览：${boundDataset.name}（共 ${boundDataset.rows.length} 行）`,
                      children: (
                        <Table
                          size="small"
                          pagination={false}
                          rowKey="id"
                          dataSource={boundDataset.rows}
                          columns={[
                            {
                              title: "状态",
                              dataIndex: "enabled",
                              width: 66,
                              render: (v: boolean) => <Tag color={v ? "green" : "default"}>{v ? "启用" : "禁用"}</Tag>,
                            },
                            { title: "名称", dataIndex: "name", width: 160 },
                            {
                              title: "标签",
                              dataIndex: "tags",
                              width: 140,
                              render: (tags: string[] | undefined) =>
                                tags && tags.length > 0 ? (
                                  <Flex gap={4} wrap>
                                    {tags.map((t) => (
                                      <Tag key={t} style={{ margin: 0, fontSize: 11 }}>{t}</Tag>
                                    ))}
                                  </Flex>
                                ) : (
                                  <Text type="secondary" style={{ fontSize: 12 }}>—</Text>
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
                      ),
                    },
                  ]}
                />
              </Space>
            )}

            <div className="api-v2-two-col">
              <div>
                <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                  前置公共组件（setup_refs）
                </Text>
                <Select
                  size="small"
                  mode="multiple"
                  allowClear
                  disabled={!isDraft}
                  placeholder="选择 setup 公共组件"
                  style={{ width: "100%" }}
                  value={doc.setup_refs ?? []}
                  onChange={(vals) => updateDoc((prev) => ({ ...prev, setup_refs: vals.length > 0 ? vals : undefined }))}
                  options={uniqueComponents.map((c) => ({
                    value: c.name,
                    label: `${c.name} (v${c.version})`,
                  }))}
                />
              </div>
              <div>
                <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                  后置清理组件（teardown_refs）
                </Text>
                <Select
                  size="small"
                  mode="multiple"
                  allowClear
                  disabled={!isDraft}
                  placeholder="选择 teardown 公共组件"
                  style={{ width: "100%" }}
                  value={doc.teardown_refs ?? []}
                  onChange={(vals) => updateDoc((prev) => ({ ...prev, teardown_refs: vals.length > 0 ? vals : undefined }))}
                  options={uniqueComponents.map((c) => ({
                    value: c.name,
                    label: `${c.name} (v${c.version})`,
                  }))}
                />
              </div>
            </div>

            {/* Scenario Variables (visible whenever present or editing) */}
            {(variablesDraft !== null ||
              (doc.variables && Object.keys(doc.variables).length > 0)) && (
              <div>
                <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                  场景变量 variables（JSON 对象，步骤中通过 {"${var}"} 引用）
                </Text>
                <TextArea
                  rows={3}
                  disabled={!isDraft}
                  className="mono-text"
                  status={variablesError ? "error" : undefined}
                  value={variablesDraft ?? formatJsonSafe(doc.variables ?? {})}
                  onChange={(e) => {
                    const text = e.target.value;
                    setVariablesDraft(text);
                    if (!text.trim()) {
                      updateDoc((prev) => ({ ...prev, variables: undefined }));
                      return;
                    }
                    try {
                      const parsed: unknown = JSON.parse(text);
                      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                        updateDoc((prev) => ({
                          ...prev,
                          variables: parsed as Record<string, unknown>,
                        }));
                      }
                    } catch {
                      // validation shown inline
                    }
                  }}
                />
                {variablesError && (
                  <Text type="danger" style={{ fontSize: 11.5, display: "block", marginTop: 2 }}>
                    {variablesError}
                  </Text>
                )}
              </div>
            )}

            {/* Steps List */}
            <div>
              <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 8 }}>
                <Text strong style={{ fontSize: 13 }}>编排步骤（{doc.steps.length}）</Text>
                {isDraft && (
                  <Space size={6} wrap>
                    <Button size="small" icon={<PlusOutlined />} onClick={() => addStep("request")}>
                      + HTTP 请求
                    </Button>
                    <Button size="small" icon={<PlusOutlined />} onClick={() => addStep("include")}>
                      + 组件引用
                    </Button>
                    <Button size="small" icon={<PlusOutlined />} onClick={() => addStep("if")}>
                      + 条件 (if)
                    </Button>
                    <Button size="small" icon={<PlusOutlined />} onClick={() => addStep("foreach")}>
                      + 循环 (foreach)
                    </Button>
                  </Space>
                )}
              </Flex>

              <Space direction="vertical" size={10} style={{ width: "100%" }}>
                {doc.steps.map((step, idx) => {
                  const key = `${step.kind}-${idx}-${step.id ?? ""}`;
                  const resolvedEp = step.kind === "request"
                    ? resolveEndpointForStep(step, endpointsById, endpointsByKey)
                    : undefined;
                  const bodyText = stepBodyDrafts[idx] ?? (
                    step.kind === "request" && step.request?.json !== undefined
                      ? formatJsonSafe(step.request.json)
                      : ""
                  );

                  return (
                    <div key={key} className="api-v2-step-card">
                      <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 8 }}>
                        <Flex align="center" gap={8} style={{ flex: 1, minWidth: 200 }}>
                          <span className="asset-id-chip tabular-nums">#{idx + 1}</span>
                          <Tag color={step.kind === "request" ? "blue" : step.kind === "include" ? "purple" : "cyan"} style={{ margin: 0 }}>
                            {step.kind}
                          </Tag>
                          <Input
                            size="small"
                            disabled={!isDraft}
                            value={step.name}
                            onChange={(e) => updateStep(idx, { ...step, name: e.target.value })}
                            style={{ flex: 1, minWidth: 180 }}
                          />
                        </Flex>
                        {isDraft && (
                          <Space size={4}>
                            <Button
                              size="small"
                              type="text"
                              icon={<ArrowUpOutlined />}
                              disabled={idx === 0}
                              onClick={() => moveStep(idx, -1)}
                            />
                            <Button
                              size="small"
                              type="text"
                              icon={<ArrowDownOutlined />}
                              disabled={idx === doc.steps.length - 1}
                              onClick={() => moveStep(idx, 1)}
                            />
                            <Button
                              size="small"
                              type="text"
                              danger
                              icon={<DeleteOutlined />}
                              onClick={() => removeStep(idx)}
                            />
                          </Space>
                        )}
                      </Flex>

                      {step.kind === "request" && (
                        <Space direction="vertical" size={8} style={{ width: "100%" }}>
                          <Flex gap={8} wrap align="center">
                            <Select
                              size="small"
                              showSearch
                              allowClear
                              disabled={!isDraft}
                              placeholder="从 API 库选择接口（METHOD /path）"
                              style={{ flex: "1 1 280px" }}
                              optionFilterProp="label"
                              value={resolvedEp?.id}
                              onChange={(epId) => {
                                const ep = endpointsById.get(epId);
                                const nextReqStep: ApiRequestStepV2 = {
                                  ...step,
                                  endpoint_id: ep?.id,
                                  endpoint_ref: ep ? `${ep.method} ${ep.path}` : undefined,
                                };
                                updateStep(idx, nextReqStep);
                              }}
                              options={endpoints.map((ep) => ({
                                value: ep.id,
                                label: `${ep.method} ${ep.path} — ${ep.name}`,
                              }))}
                            />
                            {resolvedEp ? (
                              <Space size={6}>
                                <span className={`api-v2-method-badge api-v2-method-badge--sm ${HTTP_METHOD_CLASS[resolvedEp.method]}`}>
                                  {resolvedEp.method}
                                </span>
                                <span className="mono-text" style={{ fontSize: 12 }}>{resolvedEp.path}</span>
                              </Space>
                            ) : step.request?.method && step.request?.path ? (
                              <Space size={6}>
                                <span className={`api-v2-method-badge api-v2-method-badge--sm ${HTTP_METHOD_CLASS[step.request.method]}`}>
                                  {step.request.method}
                                </span>
                                <span className="mono-text" style={{ fontSize: 12 }}>{step.request.path}</span>
                              </Space>
                            ) : step.endpoint_ref ? (
                              <Text type="warning" className="mono-text" style={{ fontSize: 12 }}>
                                {step.endpoint_ref}
                              </Text>
                            ) : null}
                            <Space size={4}>
                              <Text type="secondary" style={{ fontSize: 12 }}>期望状态码</Text>
                              <InputNumber
                                size="small"
                                disabled={!isDraft}
                                min={100}
                                max={599}
                                style={{ width: 80 }}
                                value={Array.isArray(step.expected_status) ? step.expected_status[0] : step.expected_status}
                                onChange={(val) => updateStep(idx, { ...step, expected_status: val ?? undefined })}
                              />
                            </Space>
                          </Flex>

                          <div>
                            <Text type="secondary" style={{ fontSize: 11.5, display: "block", marginBottom: 2 }}>
                              JSON Body 覆写（可选，支持 {"${var}"} 模板）
                            </Text>
                            <TextArea
                              rows={Math.min(12, Math.max(4, bodyText.split("\n").length))}
                              size="small"
                              disabled={!isDraft}
                              className="mono-text"
                              status={stepBodyErrors[idx] ? "error" : undefined}
                              value={bodyText}
                              placeholder='{"orderId": "${orderId}"}'
                              onChange={(e) => {
                                const raw = e.target.value;
                                setStepBodyDrafts((prev) => ({ ...prev, [idx]: raw }));
                                if (!raw.trim()) {
                                  const nextReq = { ...(step.request ?? {}) };
                                  delete nextReq.json;
                                  updateStep(idx, {
                                    ...step,
                                    request: Object.keys(nextReq).length > 0 ? nextReq : undefined,
                                  });
                                  return;
                                }
                                try {
                                  const parsedJson: unknown = JSON.parse(raw);
                                  updateStep(idx, {
                                    ...step,
                                    request: { ...(step.request ?? {}), json: parsedJson },
                                  });
                                } catch {
                                  // Tracked in stepBodyErrors; blocks Save / YAML switch until fixed
                                }
                              }}
                            />
                            {stepBodyErrors[idx] && (
                              <Text type="danger" style={{ fontSize: 11.5, display: "block", marginTop: 2 }}>
                                JSON 语法错误：{stepBodyErrors[idx]}
                              </Text>
                            )}
                          </div>

                          {/* Captures */}
                          <div className="api-v2-sub-section">
                            <Flex justify="space-between" align="center" style={{ marginBottom: 4 }}>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                变量提取 Captures ({step.captures?.length ?? 0})
                              </Text>
                              {isDraft && (
                                <Button
                                  size="small"
                                  type="link"
                                  style={{ padding: 0, height: "auto" }}
                                  onClick={() => {
                                    const nextCaptures: ApiCaptureV2[] = [
                                      ...(step.captures ?? []),
                                      { name: `var_${(step.captures?.length ?? 0) + 1}`, type: "jsonpath", expression: "$.id" },
                                    ];
                                    updateStep(idx, { ...step, captures: nextCaptures });
                                  }}
                                >
                                  + 提取变量
                                </Button>
                              )}
                            </Flex>
                            {(step.captures ?? []).map((cap, cIdx) => (
                              <Flex key={cIdx} gap={6} wrap style={{ marginBottom: 4 }} align="center">
                                <Input
                                  size="small"
                                  disabled={!isDraft}
                                  style={{ width: 130 }}
                                  placeholder="变量名"
                                  value={cap.name}
                                  onChange={(e) => {
                                    const next = (step.captures ?? []).map((c, i) =>
                                      i === cIdx ? { ...c, name: e.target.value } : c,
                                    );
                                    updateStep(idx, { ...step, captures: next });
                                  }}
                                />
                                <Select
                                  size="small"
                                  disabled={!isDraft}
                                  style={{ width: 110 }}
                                  value={cap.type}
                                  options={CAPTURE_TYPES}
                                  onChange={(type) => {
                                    const next = (step.captures ?? []).map((c, i) =>
                                      i === cIdx ? { ...c, type } : c,
                                    );
                                    updateStep(idx, { ...step, captures: next });
                                  }}
                                />
                                <Input
                                  size="small"
                                  disabled={!isDraft}
                                  className="mono-text"
                                  style={{ flex: 1, minWidth: 160 }}
                                  placeholder="表达式（如 $.data.id）"
                                  value={cap.expression ?? ""}
                                  onChange={(e) => {
                                    const next = (step.captures ?? []).map((c, i) =>
                                      i === cIdx ? { ...c, expression: e.target.value } : c,
                                    );
                                    updateStep(idx, { ...step, captures: next });
                                  }}
                                />
                                {isDraft && (
                                  <Button
                                    size="small"
                                    type="text"
                                    danger
                                    icon={<DeleteOutlined />}
                                    onClick={() => {
                                      const next = (step.captures ?? []).filter((_, i) => i !== cIdx);
                                      updateStep(idx, { ...step, captures: next.length > 0 ? next : undefined });
                                    }}
                                  />
                                )}
                              </Flex>
                            ))}
                          </div>

                          {/* Assertions */}
                          <div className="api-v2-sub-section">
                            <Flex justify="space-between" align="center" style={{ marginBottom: 4 }}>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                断言 Assertions ({step.assertions?.length ?? 0})
                              </Text>
                              {isDraft && (
                                <Button
                                  size="small"
                                  type="link"
                                  style={{ padding: 0, height: "auto" }}
                                  onClick={() => {
                                    const nextAssertions: ApiAssertionV2[] = [
                                      ...(step.assertions ?? []),
                                      { type: "jsonpath", expression: "$.code", operator: "==", expected: 0 },
                                    ];
                                    updateStep(idx, { ...step, assertions: nextAssertions });
                                  }}
                                >
                                  + 添加断言
                                </Button>
                              )}
                            </Flex>
                            {(step.assertions ?? []).map((asrt, aIdx) => (
                              <Flex key={aIdx} gap={6} wrap style={{ marginBottom: 4 }} align="center">
                                <Select
                                  size="small"
                                  disabled={!isDraft}
                                  style={{ width: 112 }}
                                  value={asrt.type}
                                  options={ASSERTION_TYPES}
                                  onChange={(type) => {
                                    const next = (step.assertions ?? []).map((a, i) => {
                                      if (i !== aIdx) return a;
                                      if (type === "json_schema") {
                                        const cleaned: ApiAssertionV2 = { type: "json_schema" };
                                        if (a.schema) cleaned.schema = a.schema;
                                        if (a.message) cleaned.message = a.message;
                                        return cleaned;
                                      }
                                      return { ...a, type, operator: a.operator ?? "==" };
                                    });
                                    updateStep(idx, { ...step, assertions: next });
                                  }}
                                />
                                {asrt.type === "json_schema" ? (
                                  <Text type="secondary" style={{ flex: 1, minWidth: 200, fontSize: 12 }}>
                                    {asrt.schema && Object.keys(asrt.schema).length > 0
                                      ? `自定义内联 JSON Schema 校验（含 ${Object.keys(asrt.schema).join(", ")}，可切「YAML 源码」查看或修改）`
                                      : "自动校验响应是否符合所选接口在 OpenAPI 中对应状态码的 Response Schema"}
                                  </Text>
                                ) : (
                                  <>
                                    <Input
                                      size="small"
                                      disabled={!isDraft}
                                      className="mono-text"
                                      style={{ flex: "1 1 140px" }}
                                      placeholder="表达式（如 $.status）"
                                      value={asrt.expression ?? ""}
                                      onChange={(e) => {
                                        const next = (step.assertions ?? []).map((a, i) =>
                                          i === aIdx ? { ...a, expression: e.target.value } : a,
                                        );
                                        updateStep(idx, { ...step, assertions: next });
                                      }}
                                    />
                                    <Select
                                      size="small"
                                      disabled={!isDraft}
                                      style={{ width: 108 }}
                                      value={asrt.operator ?? "=="}
                                      options={ASSERTION_OPERATORS.map((op) => ({ value: op, label: op }))}
                                      onChange={(operator) => {
                                        const next = (step.assertions ?? []).map((a, i) =>
                                          i === aIdx ? { ...a, operator } : a,
                                        );
                                        updateStep(idx, { ...step, assertions: next });
                                      }}
                                    />
                                    <Input
                                      size="small"
                                      disabled={!isDraft}
                                      className="mono-text"
                                      style={{ flex: "1 1 120px" }}
                                      placeholder="期望值"
                                      value={formatExpectedValue(asrt.expected)}
                                      onChange={(e) => {
                                        const next = (step.assertions ?? []).map((a, i) =>
                                          i === aIdx ? { ...a, expected: parseExpectedInput(e.target.value) } : a,
                                        );
                                        updateStep(idx, { ...step, assertions: next });
                                      }}
                                    />
                                  </>
                                )}
                                {isDraft && (
                                  <Button
                                    size="small"
                                    type="text"
                                    danger
                                    icon={<DeleteOutlined />}
                                    onClick={() => {
                                      const next = (step.assertions ?? []).filter((_, i) => i !== aIdx);
                                      updateStep(idx, { ...step, assertions: next.length > 0 ? next : undefined });
                                    }}
                                  />
                                )}
                              </Flex>
                            ))}
                          </div>
                        </Space>
                      )}

                      {step.kind === "include" && (() => {
                        const matchedComp = uniqueComponents.find(
                          (c) =>
                            c.name === step.component_ref ||
                            c.lineageId === step.component_ref ||
                            (step.component_lineage_id && c.lineageId === step.component_lineage_id),
                        );
                        const inputsText =
                          includeInputsDrafts[idx] ??
                          (step.inputs && Object.keys(step.inputs).length > 0
                            ? formatJsonSafe(step.inputs)
                            : "");
                        return (
                          <Space direction="vertical" size={8} style={{ width: "100%" }}>
                            <Flex gap={8} align="center" wrap>
                              <Select
                                size="small"
                                disabled={!isDraft}
                                placeholder="选择公共组件"
                                style={{ minWidth: 260 }}
                                value={step.component_ref}
                                onChange={(compName) => {
                                  const comp = uniqueComponents.find((c) => c.name === compName);
                                  const nextStep: ApiIncludeStepV2 = {
                                    ...step,
                                    component_ref: compName,
                                    component_lineage_id: comp?.lineageId,
                                  };
                                  updateStep(idx, nextStep);
                                }}
                                options={uniqueComponents.map((c) => ({
                                  value: c.name,
                                  label: `${c.name} (v${c.version})`,
                                }))}
                              />
                              {!matchedComp ? (
                                <Tag color="error" style={{ margin: 0 }}>
                                  组件不存在（调试会报错，请改用 HTTP 请求或先创建该公共组件）
                                </Tag>
                              ) : (
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                  已绑定公共组件并在当前变量上下文中执行
                                </Text>
                              )}
                            </Flex>
                            {(inputsText || isDraft) && (
                              <div>
                                <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                                  传入参数 inputs（JSON 对象）
                                </Text>
                                <TextArea
                                  rows={Math.min(10, Math.max(3, inputsText.split("\n").length))}
                                  disabled={!isDraft}
                                  className="mono-text"
                                  status={includeInputsErrors[idx] ? "error" : undefined}
                                  placeholder='{"order_id": "ORD-V5-NORMAL"}'
                                  value={inputsText}
                                  onChange={(e) => {
                                    const text = e.target.value;
                                    setIncludeInputsDrafts((prev) => ({ ...prev, [idx]: text }));
                                    if (!text.trim()) {
                                      const nextStep: ApiIncludeStepV2 = { ...step, inputs: undefined };
                                      updateStep(idx, nextStep);
                                      return;
                                    }
                                    try {
                                      const parsed: unknown = JSON.parse(text);
                                      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                                        const nextStep: ApiIncludeStepV2 = {
                                          ...step,
                                          inputs: parsed as Record<string, unknown>,
                                        };
                                        updateStep(idx, nextStep);
                                      }
                                    } catch {
                                      // inline error shown below
                                    }
                                  }}
                                />
                                {includeInputsErrors[idx] && (
                                  <Text type="danger" style={{ fontSize: 11.5, display: "block", marginTop: 2 }}>
                                    {includeInputsErrors[idx]}
                                  </Text>
                                )}
                              </div>
                            )}
                          </Space>
                        );
                      })()}

                      {step.kind === "if" && (
                        <Space direction="vertical" size={6} style={{ width: "100%" }}>
                          <Input
                            size="small"
                            disabled={!isDraft}
                            className="mono-text"
                            addonBefore="条件"
                            value={step.condition}
                            onChange={(e) => {
                              const nextStep: ApiIfStepV2 = { ...step, condition: e.target.value };
                              updateStep(idx, nextStep);
                            }}
                          />
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            then 子步骤：{step.then.length} 步 · else 子步骤：{step.else?.length ?? 0} 步（复杂嵌套可在「YAML 源码」视图精细编辑）
                          </Text>
                        </Space>
                      )}

                      {step.kind === "foreach" && (
                        <Space direction="vertical" size={6} style={{ width: "100%" }}>
                          <Flex gap={8} wrap>
                            <Input
                              size="small"
                              disabled={!isDraft}
                              className="mono-text"
                              addonBefore="items"
                              style={{ flex: "1 1 200px" }}
                              value={typeof step.items === "string" ? step.items : JSON.stringify(step.items)}
                              onChange={(e) => {
                                const nextStep: ApiForeachStepV2 = { ...step, items: e.target.value };
                                updateStep(idx, nextStep);
                              }}
                            />
                            <Input
                              size="small"
                              disabled={!isDraft}
                              className="mono-text"
                              addonBefore="item_var"
                              style={{ width: 180 }}
                              value={step.item_var}
                              onChange={(e) => {
                                const nextStep: ApiForeachStepV2 = { ...step, item_var: e.target.value };
                                updateStep(idx, nextStep);
                              }}
                            />
                          </Flex>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            循环体子步骤：{step.steps.length} 步（可在「YAML 源码」视图精细编辑子步骤）
                          </Text>
                        </Space>
                      )}
                    </div>
                  );
                })}
              </Space>
            </div>
          </Space>
        ) : (
          <Space direction="vertical" size={8} style={{ width: "100%" }}>
            {yamlError && <Alert type="error" showIcon message="YAML 校验错误" description={yamlError} />}
            <TextArea
              rows={18}
              readOnly={!isDraft}
              className="api-v2-yaml-editor"
              value={yamlText}
              onChange={(e) => handleYamlChange(e.target.value)}
              spellCheck={false}
            />
          </Space>
        )}
      </div>

      {/* Execution Replay Panel */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 10 }}>
          <Text strong style={{ fontSize: 13 }}>运行回放与步骤追踪（最近 {recentRuns.length} 次）</Text>
          {activeRun && activeRun.status !== "passed" && (
            <Button
              size="small"
              danger
              icon={<BugOutlined />}
              onClick={() => setDiagnosisRunId(activeRun.id)}
            >
              失败诊断
            </Button>
          )}
        </Flex>

        {detailLoading ? (
          <Spin size="small" />
        ) : recentRuns.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无运行记录，点击右上角「一键调试 (Debug)」开始验证" />
        ) : (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <div className="api-v2-run-pills">
              {recentRuns.slice(0, 10).map((run) => (
                <button
                  key={run.id}
                  type="button"
                  className={`api-v2-run-pill${activeRun?.id === run.id ? " is-active" : ""}`}
                  onClick={() => setSelectedRunId(run.id)}
                >
                  <span className={`geist-dot geist-dot--${run.status === "passed" ? "ok" : "danger"}`} />
                  <Tag color={run.runMode === "regression" ? "blue" : "default"} style={{ margin: 0, fontSize: 11 }}>
                    {run.runMode === "regression" ? "回归" : "调试"}
                  </Tag>
                  <span className="tabular-nums">
                    步骤 {run.passedSteps}/{run.passedSteps + run.failedSteps}
                  </span>
                  <span className="tabular-nums" style={{ color: "var(--tm-text-muted)" }}>
                    {formatDurationMs(run.durationMs)}
                  </span>
                  <span style={{ color: "var(--tm-text-muted)", fontSize: 11.5 }}>
                    {formatShortTime(run.startedAt)}
                  </span>
                </button>
              ))}
            </div>

            {activeRun && (
              <div className="api-v2-replay-box">
                <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 8 }}>
                  <Space size={8} wrap>
                    <Tag color={activeRun.status === "passed" ? "green" : "red"} style={{ margin: 0 }}>
                      {activeRun.status.toUpperCase()}
                    </Tag>
                    <Tag color={activeRun.runMode === "regression" ? "blue" : "default"} style={{ margin: 0 }}>
                      {activeRun.runMode === "regression" ? "正式回归" : "Debug 调试"}
                    </Tag>
                    <Text className="mono-text" style={{ fontSize: 12 }}>{activeRun.targetBaseUrl}</Text>
                  </Space>
                  <Text type="secondary" style={{ fontSize: 12 }} className="tabular-nums">
                    用例通过 {activeRun.passedCases} / 失败 {activeRun.failedCases} · HTTP {activeRun.totalHttpRequests} 次 · {formatDurationMs(activeRun.durationMs)}
                  </Text>
                </Flex>

                {activeRun.error && (
                  <Alert
                    type={activeRun.status === "failed" ? "warning" : "error"}
                    showIcon
                    style={{ marginBottom: 8 }}
                    message={
                      activeRun.status === "failed"
                        ? "业务断言未通过（用例捕获到接口实际行为与预期不符，非 TestMesh 系统异常）"
                        : "场景执行异常"
                    }
                    description={
                      <Space direction="vertical" size={2} style={{ width: "100%" }}>
                        {activeRun.error.split(/;\s+/).filter(Boolean).map((line, lineIdx) => (
                          <Text key={lineIdx} className="mono-text" style={{ fontSize: 12 }}>
                            • {line}
                          </Text>
                        ))}
                      </Space>
                    }
                  />
                )}

                <Collapse
                  size="small"
                  items={activeRun.items.map((step, sIdx) => ({
                    key: String(sIdx),
                    label: (
                      <Flex justify="space-between" align="center" gap={8} wrap>
                        <Space size={6} wrap>
                          <span className={`geist-dot geist-dot--${step.status === "passed" ? "ok" : step.status === "skipped" ? "warn" : "danger"}`} />
                          {step.dataCaseName && <Tag style={{ margin: 0, fontSize: 11 }}>{step.dataCaseName}</Tag>}
                          <Text strong style={{ fontSize: 12.5 }}>{step.stepName}</Text>
                          {step.method && step.resolvedUrl && (
                            <Text type="secondary" className="mono-text" style={{ fontSize: 11.5 }}>
                              {step.method} {step.resolvedUrl}
                            </Text>
                          )}
                        </Space>
                        <Space size={6}>
                          {step.statusCode !== undefined && (
                            <Tag color={step.statusCode >= 200 && step.statusCode < 300 ? "green" : "red"} style={{ margin: 0 }}>
                              {step.statusCode}
                            </Tag>
                          )}
                          <span className="asset-id-chip tabular-nums">{formatDurationMs(step.durationMs)}</span>
                        </Space>
                      </Flex>
                    ),
                    children: (
                      <Space direction="vertical" size={8} style={{ width: "100%" }}>
                        {step.error && <Alert type="error" showIcon message={step.error} />}

                        {step.assertions.length > 0 && (
                          <div>
                            <Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                              断言明细（{step.assertions.filter((a) => a.passed).length}/{step.assertions.length} 通过）
                            </Text>
                            {step.assertions.map((a, aIdx) => (
                              <div key={aIdx} className="api-v2-assertion-line">
                                <Tag color={a.passed ? "green" : "red"} style={{ margin: 0 }}>
                                  {a.passed ? "PASS" : "FAIL"}
                                </Tag>
                                <span className="mono-text">{a.type}</span>
                                {a.expression && <span className="mono-text">{a.expression}</span>}
                                {a.operator && <span className="mono-text">{a.operator}</span>}
                                {a.operator !== "exists" && a.operator !== "not_exists" && a.expected !== undefined && (
                                  <span className="mono-text">期望: {formatExpectedValue(a.expected)}</span>
                                )}
                                {!(a.type === "json_schema" && a.passed && a.actual === undefined) && (
                                  <span className="mono-text" style={{ color: "var(--tm-text-secondary)" }}>
                                    实际: {a.actual === undefined ? "(不存在)" : formatExpectedValue(a.actual)}
                                  </span>
                                )}
                                {a.message && <Text type="secondary">({a.message})</Text>}
                              </div>
                            ))}
                          </div>
                        )}

                        {Object.keys(step.captures ?? {}).length > 0 && (
                          <div>
                            <Text strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>提取变量</Text>
                            <pre className="api-v2-code-pre">{formatJsonSafe(step.captures)}</pre>
                          </div>
                        )}

                        <div className="api-v2-two-col">
                          <div>
                            <Text type="secondary" style={{ fontSize: 11.5 }}>请求头（已脱敏）</Text>
                            <pre className="api-v2-code-pre">{formatJsonSafe(step.requestHeaders ?? {})}</pre>
                          </div>
                          <div>
                            <Text type="secondary" style={{ fontSize: 11.5 }}>响应头（已脱敏）</Text>
                            <pre className="api-v2-code-pre">{formatJsonSafe(step.responseHeaders ?? {})}</pre>
                          </div>
                        </div>

                        {step.responseBodyPreview && (
                          <div>
                            <Text type="secondary" style={{ fontSize: 11.5 }}>响应预览</Text>
                            <pre className="api-v2-code-pre">{formatJsonSafe(step.responseBodyPreview)}</pre>
                          </div>
                        )}
                      </Space>
                    ),
                  }))}
                />
              </div>
            )}
          </Space>
        )}
      </div>

      {/* AI Fix Modal */}
      <Modal
        title="AI 报错修复（基于失败运行日志自动修正草稿）"
        open={aiFixOpen}
        confirmLoading={aiFixing}
        okText="开始 AI 修复"
        cancelText="取消"
        onOk={() => void handleAiFix()}
        onCancel={() => {
          if (!aiFixing) setAiFixOpen(false);
        }}
      >
        <Space direction="vertical" size={10} style={{ width: "100%" }}>
          <Text type="secondary">
            将结合最近一次失败运行（HTTP 响应、失败断言与 API 契约）自动修复当前草稿步骤与断言。
          </Text>
          <TextArea
            rows={3}
            placeholder="补充修复指引（选填，例如：接口字段名已变更为 order_no）"
            value={aiFixHint}
            onChange={(e) => setAiFixHint(e.target.value)}
          />
        </Space>
      </Modal>

      {/* Failure Triage Diagnosis Drawer */}
      <Drawer
        title="API V2 场景失败智能诊断"
        width="min(760px, 100vw)"
        open={Boolean(diagnosisRunId)}
        onClose={() => setDiagnosisRunId("")}
        destroyOnClose
      >
        {diagnosisRunId && <ExecutionDiagnosis runKind="api_v2_scenario" runId={diagnosisRunId} />}
      </Drawer>
    </div>
  );
}

export default function TestCaseTab({
  projectId,
  scenarios,
  endpoints,
  datasets,
  environments,
  defaultEnvironmentId,
  approvedV2Suites,
  selectedScenarioId,
  onSelectScenarioId,
  onRefresh,
  onJobStarted,
}: TestCaseTabProps) {
  const { message } = AntdApp.useApp();

  const [assetFilter, setAssetFilter] = useState<"all" | ApiAssetKind>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "draft" | "approved" | "drift">("all");
  const [sortBy, setSortBy] = useState<"tc_asc" | "updated_desc" | "status">("tc_asc");
  const [search, setSearch] = useState("");

  // AI Generate Drawer
  const [genOpen, setGenOpen] = useState(false);
  const [genSuiteId, setGenSuiteId] = useState<string>("");
  const [genCaseSearch, setGenCaseSearch] = useState("");
  const [selectedTcIds, setSelectedTcIds] = useState<string[]>([]);
  const [includeSuggestedDatasets, setIncludeSuggestedDatasets] = useState(true);
  const [generating, setGenerating] = useState(false);

  // Manual Create Scenario / Component Modal
  const [createKind, setCreateKind] = useState<ApiAssetKind | null>(null);
  const [newName, setNewName] = useState("");
  const [newModule, setNewModule] = useState("default");
  const [newDesc, setNewDesc] = useState("");
  const [creating, setCreating] = useState(false);

  const components = useMemo(
    () => scenarios.filter((s) => s.assetKind === "component"),
    [scenarios],
  );

  const filteredScenarios = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = scenarios.filter((s) => {
      if (assetFilter !== "all" && s.assetKind !== assetFilter) return false;
      if (statusFilter === "draft" && s.status !== "draft") return false;
      if (statusFilter === "approved" && s.status !== "approved") return false;
      if (statusFilter === "drift" && !s.upstreamChanged) return false;
      if (q) {
        const hay = `${s.name} ${s.module} ${s.approvedTestCaseIds.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const extractTcNumber = (sc: ApiV2ScenarioRecord): number => {
      const candidate = sc.primaryTestCaseId || sc.approvedTestCaseIds[0] || sc.name;
      const m = candidate.match(/TC-(\d+)/i);
      return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
    };

    const statusWeight = (sc: ApiV2ScenarioRecord): number => {
      if (sc.upstreamChanged) return 0;
      if (sc.status === "draft") return 1;
      if (sc.status === "approved") return 2;
      return 3;
    };

    return [...list].sort((a, b) => {
      if (sortBy === "tc_asc") {
        const numA = extractTcNumber(a);
        const numB = extractTcNumber(b);
        if (numA !== numB) return numA - numB;
        return a.name.localeCompare(b.name, "zh-CN");
      }
      if (sortBy === "status") {
        const diff = statusWeight(a) - statusWeight(b);
        if (diff !== 0) return diff;
        return extractTcNumber(a) - extractTcNumber(b);
      }
      return Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt);
    });
  }, [scenarios, assetFilter, statusFilter, search, sortBy]);

  // Historical (superseded) version record selected via version switcher
  const [historicalScenario, setHistoricalScenario] = useState<ApiV2ScenarioRecord | null>(null);

  const selectedInActiveList = useMemo(
    () => Boolean(selectedScenarioId && scenarios.some((s) => s.id === selectedScenarioId)),
    [scenarios, selectedScenarioId],
  );

  useEffect(() => {
    if (!selectedScenarioId || selectedInActiveList) return;
    if (historicalScenario?.id === selectedScenarioId) return;
    let active = true;
    void apiV2Fetch<{ scenario: ApiV2ScenarioRecord }>(
      `/api/api-v2/scenarios/${encodeURIComponent(selectedScenarioId)}?projectId=${encodeURIComponent(projectId)}`,
    )
      .then((res) => {
        if (active) setHistoricalScenario(res.scenario);
      })
      .catch(() => {
        if (active) setHistoricalScenario(null);
      });
    return () => {
      active = false;
    };
  }, [historicalScenario?.id, projectId, selectedInActiveList, selectedScenarioId]);

  const activeScenario = useMemo(() => {
    if (selectedScenarioId) {
      const found = scenarios.find((s) => s.id === selectedScenarioId);
      if (found) return found;
      if (historicalScenario?.id === selectedScenarioId) return historicalScenario;
    }
    return filteredScenarios[0] ?? null;
  }, [filteredScenarios, historicalScenario, scenarios, selectedScenarioId]);

  const activeGenSuite = useMemo(
    () => approvedV2Suites.find((s) => s.id === (genSuiteId || approvedV2Suites[0]?.id)),
    [approvedV2Suites, genSuiteId],
  );

  const filteredGenCases = useMemo(() => {
    if (!activeGenSuite) return [];
    const q = genCaseSearch.trim().toLowerCase();
    if (!q) return activeGenSuite.cases;
    return activeGenSuite.cases.filter((tc) =>
      `${tc.id} ${tc.module} ${tc.title} ${tc.priority}`.toLowerCase().includes(q),
    );
  }, [activeGenSuite, genCaseSearch]);

  function openGenerateDrawer() {
    const firstSuite = approvedV2Suites[0];
    setGenSuiteId(firstSuite?.id ?? "");
    if (firstSuite) {
      const apiCases = firstSuite.cases.filter((c) => !c.isAiCase);
      const initial = (apiCases.length > 0 ? apiCases : firstSuite.cases).slice(0, 10).map((c) => c.id);
      setSelectedTcIds(initial);
    } else {
      setSelectedTcIds([]);
    }
    setGenCaseSearch("");
    setGenOpen(true);
  }

  async function handleGenerateScenarios() {
    if (!activeGenSuite) {
      message.warning("请先选择已冻结的 Test Design V2 用例集");
      return;
    }
    if (selectedTcIds.length === 0) {
      message.warning("请至少选择 1 条冻结测试用例 (TC-*)");
      return;
    }
    setGenerating(true);
    try {
      const res = await apiV2Fetch<{ job: ApiV2JobRecord }>("/api/api-v2/jobs/generate-scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          approvedSuiteId: activeGenSuite.id,
          testCaseIds: selectedTcIds,
          includeSuggestedDatasets,
        }),
      });
      message.info(`已启动 AI 场景生成后台任务（共 ${selectedTcIds.length} 条用例）`);
      onJobStarted(res.job);
      setGenOpen(false);
    } catch (err) {
      message.error(err instanceof Error ? err.message : "启动 AI 场景生成失败");
    } finally {
      setGenerating(false);
    }
  }

  async function handleCreateManual() {
    if (!createKind || !newName.trim()) {
      message.warning("请输入名称");
      return;
    }
    setCreating(true);
    try {
      const firstEp = endpoints[0];
      const doc: ApiScenarioDocumentV2 = {
        format: "testmesh-api/v2",
        name: newName.trim(),
        description: newDesc.trim() || undefined,
        asset_kind: createKind,
        steps: [
          firstEp
            ? {
                kind: "request",
                name: firstEp.name,
                endpoint_id: firstEp.id,
                endpoint_ref: `${firstEp.method} ${firstEp.path}`,
                expected_status: 200,
              }
            : {
                kind: "request",
                name: "初始请求步骤",
                request: { method: "GET", path: "/health" },
                expected_status: 200,
              },
        ],
      };
      const res = await apiV2Fetch<{ scenario: ApiV2ScenarioRecord }>("/api/api-v2/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          assetKind: createKind,
          name: newName.trim(),
          module: newModule.trim() || "default",
          description: newDesc.trim(),
          document: doc,
        }),
      });
      message.success(createKind === "component" ? "公共组件草稿已创建" : "测试场景草稿已创建");
      onSelectScenarioId(res.scenario.id);
      setCreateKind(null);
      setNewName("");
      setNewModule("default");
      setNewDesc("");
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "创建草稿失败");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="api-v2-tab-root">
      <div className="api-v2-split">
        {/* Left List Pane */}
        <div className="geist-list-frame api-v2-sidebar">
          <div className="api-v2-sidebar-controls">
            <Button
              type="primary"
              size="small"
              icon={<RobotOutlined />}
              block
              onClick={openGenerateDrawer}
            >
              从冻结用例 AI 生成
            </Button>
            <Flex gap={6}>
              <Button size="small" icon={<PlusOutlined />} style={{ flex: 1 }} onClick={() => setCreateKind("testcase")}>
                新建场景
              </Button>
              <Button size="small" icon={<PlusOutlined />} style={{ flex: 1 }} onClick={() => setCreateKind("component")}>
                公共组件
              </Button>
            </Flex>
            <Segmented<"all" | ApiAssetKind>
              size="small"
              block
              value={assetFilter}
              onChange={(val) => setAssetFilter(val)}
              options={[
                { value: "all", label: "全部" },
                { value: "testcase", label: "TestCase" },
                { value: "component", label: "公共组件" },
              ]}
            />
            <Flex gap={6}>
              <Input
                allowClear
                size="small"
                prefix={<SearchOutlined />}
                placeholder="搜索名称 / TC-*"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ flex: 1, minWidth: 0 }}
              />
              <Select
                size="small"
                style={{ width: 98 }}
                value={statusFilter}
                onChange={setStatusFilter}
                options={[
                  { value: "all", label: "全部状态" },
                  { value: "draft", label: "草稿" },
                  { value: "approved", label: "已冻结" },
                  { value: "drift", label: "有上游变更" },
                ]}
              />
            </Flex>
            <Flex align="center" justify="space-between" gap={6}>
              <Text type="secondary" style={{ fontSize: 12 }} className="tabular-nums">
                显示 {filteredScenarios.length} / 共 {scenarios.length} 条
              </Text>
              <Select
                size="small"
                style={{ width: 124 }}
                value={sortBy}
                onChange={setSortBy}
                options={[
                  { value: "tc_asc", label: "按 TC 编号升序" },
                  { value: "updated_desc", label: "最近更新优先" },
                  { value: "status", label: "草稿 / 变更优先" },
                ]}
              />
            </Flex>
          </div>

          <div className="api-v2-list-scroll">
            {filteredScenarios.length === 0 ? (
              <div className="api-v2-empty-pad">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="暂无 API 场景，可点击上方「从冻结用例 AI 生成」或手工新建"
                />
              </div>
            ) : (
              filteredScenarios.map((sc, listIdx) => (
                <button
                  key={sc.id}
                  type="button"
                  className={`api-v2-list-item${activeScenario?.id === sc.id || (activeScenario?.status === "superseded" && activeScenario.lineageId === sc.lineageId) ? " is-active" : ""}`}
                  onClick={() => {
                    setHistoricalScenario(null);
                    onSelectScenarioId(sc.id);
                  }}
                >
                  <Flex align="center" justify="space-between" gap={6}>
                    <Flex align="center" gap={6} style={{ minWidth: 0, flex: 1 }}>
                      <span
                        className="mono-text tabular-nums"
                        style={{ fontSize: 11, color: "var(--tm-text-muted)", flexShrink: 0 }}
                      >
                        {String(listIdx + 1).padStart(2, "0")}
                      </span>
                      {sc.upstreamChanged && (
                        <span
                          className="geist-dot geist-dot--warn"
                          title="上游接口/数据集/组件已变更"
                          style={{ flexShrink: 0 }}
                        />
                      )}
                      <span className="api-v2-list-title" title={sc.name}>{sc.name}</span>
                    </Flex>
                    <span className="asset-id-chip tabular-nums">v{sc.version}</span>
                  </Flex>
                  <Flex align="center" justify="space-between" gap={4} wrap>
                    <Space size={4} wrap>
                      <Tag
                        color={sc.status === "approved" ? "green" : sc.status === "draft" ? "gold" : "default"}
                        style={{ margin: 0, fontSize: 11, lineHeight: "16px" }}
                      >
                        {sc.status === "approved" ? "已冻结" : sc.status === "draft" ? "草稿" : "已替代"}
                      </Tag>
                      {sc.assetKind === "component" && (
                        <Tag color="purple" style={{ margin: 0, fontSize: 11, lineHeight: "16px" }}>
                          公共组件
                        </Tag>
                      )}
                      {sc.upstreamChanged && (
                        <Tag color="orange" style={{ margin: 0, fontSize: 11, lineHeight: "16px" }}>
                          上游变更
                        </Tag>
                      )}
                    </Space>
                    {sc.approvedTestCaseIds.length > 0 && (
                      <span className="mono-text" style={{ fontSize: 11, color: "var(--tm-text-muted)" }}>
                        {sc.approvedTestCaseIds.slice(0, 2).join(", ")}
                        {sc.approvedTestCaseIds.length > 2 ? ` +${sc.approvedTestCaseIds.length - 2}` : ""}
                      </span>
                    )}
                  </Flex>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Right Detail Pane */}
        <div className="api-v2-detail-pane">
          {activeScenario ? (
            <ScenarioDetailPane
              key={`${activeScenario.id}-${activeScenario.updatedAt}`}
              projectId={projectId}
              scenario={activeScenario}
              endpoints={endpoints}
              datasets={datasets}
              components={components}
              environments={environments}
              defaultEnvironmentId={defaultEnvironmentId}
              onSelectScenarioId={(id) => {
                setHistoricalScenario(null);
                onSelectScenarioId(id);
              }}
              onSelectVersion={(versionRecord) => {
                setHistoricalScenario(versionRecord.status === "superseded" ? versionRecord : null);
                onSelectScenarioId(versionRecord.id);
              }}
              onRefresh={onRefresh}
            />
          ) : (
            <div className="geist-list-frame api-v2-empty-pad">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择左侧 TestCase 或公共组件查看可视化编排、YAML 源码与执行回放" />
            </div>
          )}
        </div>
      </div>

      {/* AI Generate from Approved V2 Suite Drawer */}
      <Drawer
        title="从冻结用例 AI 生成 API 自动化场景"
        width="min(680px, 100vw)"
        open={genOpen}
        onClose={() => {
          if (!generating) setGenOpen(false);
        }}
        footer={
          <Flex justify="space-between" align="center" wrap gap={8}>
            <Space size={8}>
              <Switch checked={includeSuggestedDatasets} onChange={setIncludeSuggestedDatasets} size="small" />
              <Text style={{ fontSize: 12.5 }}>同时建议共享测试数据集</Text>
            </Space>
            <Space size={8}>
              <Button disabled={generating} onClick={() => setGenOpen(false)}>取消</Button>
              <Button
                type="primary"
                icon={<RobotOutlined />}
                loading={generating}
                disabled={!activeGenSuite || selectedTcIds.length === 0}
                onClick={() => void handleGenerateScenarios()}
              >
                后台生成 ({selectedTcIds.length} 条)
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
                value={activeGenSuite?.id}
                onChange={(id) => {
                  setGenSuiteId(id);
                  const nextSuite = approvedV2Suites.find((s) => s.id === id);
                  if (nextSuite) {
                    const apiCases = nextSuite.cases.filter((c) => !c.isAiCase);
                    setSelectedTcIds((apiCases.length > 0 ? apiCases : nextSuite.cases).slice(0, 10).map((c) => c.id));
                  } else {
                    setSelectedTcIds([]);
                  }
                }}
                options={approvedV2Suites.map((s) => ({
                  value: s.id,
                  label: `${s.planTitle || "测试设计"} · v${s.version}（${s.caseCount} 条用例）`,
                }))}
              />
            </div>

            <Flex justify="space-between" align="center" gap={8} wrap>
              <Input
                allowClear
                size="small"
                prefix={<SearchOutlined />}
                placeholder="过滤 TC-* 编号或标题..."
                value={genCaseSearch}
                onChange={(e) => setGenCaseSearch(e.target.value)}
                style={{ flex: "1 1 220px" }}
              />
              <Space size={6} wrap>
                <Button
                  size="small"
                  onClick={() =>
                    setSelectedTcIds(filteredGenCases.filter((c) => !c.isAiCase).map((c) => c.id))
                  }
                >
                  仅勾选接口业务用例 ({filteredGenCases.filter((c) => !c.isAiCase).length})
                </Button>
                <Button
                  size="small"
                  onClick={() => setSelectedTcIds(filteredGenCases.map((c) => c.id))}
                >
                  全选当前筛选 ({filteredGenCases.length})
                </Button>
                <Button size="small" onClick={() => setSelectedTcIds([])}>清空选择</Button>
              </Space>
            </Flex>

            <div className="geist-list-frame api-v2-drawer-case-list">
              {filteredGenCases.map((tc) => {
                const checked = selectedTcIds.includes(tc.id);
                return (
                  <label key={tc.id} className="api-v2-case-check-row">
                    <Checkbox
                      checked={checked}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedTcIds((prev) => [...prev, tc.id]);
                        } else {
                          setSelectedTcIds((prev) => prev.filter((id) => id !== tc.id));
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

      {/* Manual Create Scenario / Component Modal */}
      <Modal
        title={createKind === "component" ? "新建公共组件草稿" : "新建测试场景草稿"}
        open={createKind !== null}
        confirmLoading={creating}
        okText="创建草稿"
        cancelText="取消"
        onOk={() => void handleCreateManual()}
        onCancel={() => {
          if (!creating) setCreateKind(null);
        }}
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>名称</Text>
            <Input
              placeholder={createKind === "component" ? "例如：admin_login_setup" : "例如：创建订单并校验状态流转"}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>所属模块</Text>
            <Input value={newModule} onChange={(e) => setNewModule(e.target.value)} />
          </div>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>说明（选填）</Text>
            <Input value={newDesc} onChange={(e) => setNewDesc(e.target.value)} />
          </div>
        </Space>
      </Modal>
    </div>
  );
}
