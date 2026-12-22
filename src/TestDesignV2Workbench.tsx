import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  ExperimentOutlined,
  FileMarkdownOutlined,
  FileTextOutlined,
  LinkOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  TableOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Drawer,
  Dropdown,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { locatorLabels } from "./analysis-report";
import DecisionMarkdown from "./DecisionMarkdown";
import { pdfPageRange } from "./evidence-preview";
import SourceFilePreviewModal, { type SourceFilePreviewTarget } from "./SourceFilePreviewModal";
import type { AnalysisSource, RequirementBaselineRecord } from "./types";

const { Paragraph, Text } = Typography;
const { TextArea } = Input;

type Priority = "P0" | "P1" | "P2" | "P3";
type ScenarioType =
  | "normal"
  | "exception"
  | "boundary"
  | "rule_combination"
  | "state_transition"
  | "concurrency_race"
  | "contract_security"
  | "ai_behavior";
type Technique =
  | "scenario"
  | "equivalence_boundary"
  | "decision_table"
  | "state_transition"
  | "contract_fuzz"
  | "concurrency_recovery"
  | "ai_evaluation";

interface RiskItem {
  id: string;
  title: string;
  priority: Priority;
  category: string;
  description: string;
  trace_refs: string[];
  source_refs: string[];
}

interface ScenarioItem {
  id: string;
  module: string;
  title: string;
  priority: Priority;
  scenario_type: ScenarioType;
  technique: Technique;
  objective: string;
  key_data_hint: string;
  expected_outcome_hint: string;
  is_ai_case: boolean;
  ai_dimension: string | null;
  trace_refs: string[];
  source_refs: string[];
  risk_refs: string[];
}

interface CoverageSummary {
  requirements: { covered: number; total: number };
  business_rules: { covered: number; total: number };
  exceptions: { covered: number; total: number };
  constraints?: { covered: number; total: number };
  open_questions: { covered: number; total: number };
  valid_trace_ref_pct: number;
  valid_source_ref_pct: number;
}

interface StrategyDoc {
  schema_version: "test-design-plan/v2";
  system_type: "standard_business" | "api_service" | "ai_agent_hybrid";
  summary: string;
  activated_focus_areas: string[];
  activated_skills: string[];
  strategy_markdown: string;
  risks: RiskItem[];
  scenarios: ScenarioItem[];
  coverage: CoverageSummary;
}

interface SuiteMetrics {
  total_cases: number;
  ai_cases: number;
  priority_counts: Record<Priority, number>;
  gherkin_valid_count: number;
  gherkin_repaired_count: number;
  gherkin_failed_ids: string[];
  gherkin_pass_rate_pct: number;
  coverage: CoverageSummary;
}

interface SuiteSummary {
  id: string;
  version: number;
  status: "draft" | "approved";
  model: string;
  baselineId: string | null;
  durationMs: number;
  approvedBy: string;
  approvedAt: string | null;
  createdAt: string;
  metrics: SuiteMetrics;
}

interface PlanListItem {
  id: string;
  projectId: string;
  sourceType: "analysis" | "baseline";
  analysisId: string;
  baselineId: string | null;
  title: string;
  version: number;
  status: "draft" | "approved";
  model: string;
  document: StrategyDoc;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; calls: number };
  durationMs: number;
  approvedBy: string;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  traceProvider?: string;
  traceProjectName?: string;
  traceId?: string;
  promptVersion?: string;
  promptSha256?: string;
  traceUrl?: string;
  suites?: SuiteSummary[];
}

interface TestCaseItem {
  id: string;
  scenario_id: string;
  module: string;
  title: string;
  priority: Priority;
  scenario_type: ScenarioType;
  technique: Technique;
  preconditions: string[];
  test_data: string;
  steps: Array<{ order: number; action: string; expected: string }>;
  gherkin: string;
  trace_refs: string[];
  source_refs: string[];
  risk_refs: string[];
  ai_evaluation: {
    dimension: string;
    oracle_type: "code_evaluator" | "tool_trace_assertion" | "schema_assertion" | "llm_judge" | "human_review";
    pass_criteria: string;
  } | null;
}

interface SuiteDetail {
  id: string;
  planId: string;
  projectId: string;
  baselineId: string | null;
  version: number;
  status: "draft" | "approved";
  model: string;
  document: {
    schema_version: "test-case-suite/v2";
    summary: string;
    cases: TestCaseItem[];
    metrics: SuiteMetrics;
  };
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; calls: number };
  durationMs: number;
  approvedBy: string;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
  traceProvider?: string;
  traceProjectName?: string;
  traceId?: string;
  promptVersion?: string;
  promptSha256?: string;
  traceUrl?: string;
}

interface SavedAnalysisOption {
  id: string;
  summary: string;
  model: string;
  status: string;
  createdAt: string;
  projectId: string;
}

interface V2JobItem {
  id: string;
  projectId: string;
  kind: "plan" | "cases";
  planId: string | null;
  sourceType: "analysis" | "baseline" | "";
  analysisId: string;
  baselineId: string | null;
  title: string;
  model: string;
  status: "running" | "completed" | "failed";
  stage: string;
  stageDetail: string;
  resultPlanId: string | null;
  resultSuiteId: string | null;
  errorMessage: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

interface ReferenceAssetItem {
  id: string;
  section: string;
  sectionLabel: string;
  title?: string;
  description: string;
  sourceRefs: string[];
  extra?: string[];
}

interface PlanReferenceIndex {
  sources: Record<string, AnalysisSource>;
  assets: Record<string, ReferenceAssetItem>;
  sourceFiles: Array<{ sourceFileId: string; filename: string; mimeType: string }>;
  uncoveredAssets: Array<{
    id: string;
    section: string;
    sectionLabel: string;
    description: string;
    sourceRefs: string[];
  }>;
}

type InspectedRef =
  | { kind: "source"; id: string }
  | { kind: "asset"; id: string }
  | { kind: "risk"; id: string };

const INLINE_REF_TOKEN_PATTERN = /\b((?:SRC|REQ|RULE|CON|CONTRACT|EXC|FLOW|STATE|DEC|CAP|ACTOR|RISK)-\d+)\b/g;

function ReferenceText({
  text,
  referenceIndex,
  riskById,
  onInspect,
}: {
  text: string;
  referenceIndex: PlanReferenceIndex | null;
  riskById: Map<string, RiskItem>;
  onInspect: (target: InspectedRef) => void;
}) {
  if (!text) return null;
  if (!referenceIndex && riskById.size === 0) return <>{text}</>;

  const parts: Array<{ key: string; value: string; token?: InspectedRef; tooltip?: string }> = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_REF_TOKEN_PATTERN)) {
    const token = match[1];
    const start = match.index ?? 0;
    if (start > lastIndex) {
      parts.push({ key: `t-${lastIndex}`, value: text.slice(lastIndex, start) });
    }
    const source = referenceIndex?.sources[token];
    const asset = referenceIndex?.assets[token];
    const risk = riskById.get(token);
    if (source) {
      parts.push({
        key: `r-${start}`,
        value: token,
        token: { kind: "source", id: token },
        tooltip: `${source.source_file_name} · ${locatorLabels[source.locator_type]} ${source.locator}：${(source.excerpt || source.description).slice(0, 120)}`,
      });
    } else if (asset) {
      parts.push({
        key: `r-${start}`,
        value: token,
        token: { kind: "asset", id: token },
        tooltip: `${asset.sectionLabel} · ${asset.description.slice(0, 120)}`,
      });
    } else if (risk) {
      parts.push({
        key: `r-${start}`,
        value: token,
        token: { kind: "risk", id: token },
        tooltip: `[${risk.priority}] ${risk.title}`,
      });
    } else {
      parts.push({ key: `p-${start}`, value: token });
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    parts.push({ key: `t-${lastIndex}`, value: text.slice(lastIndex) });
  }

  return (
    <>
      {parts.map((part) => {
        if (!part.token) return <Fragment key={part.key}>{part.value}</Fragment>;
        const target = part.token;
        return (
          <Tooltip key={part.key} title={part.tooltip}>
            <button
              type="button"
              className={`td-inline-ref td-inline-ref--${target.kind}`}
              onClick={(event) => {
                event.stopPropagation();
                onInspect(target);
              }}
            >
              {part.value}
            </button>
          </Tooltip>
        );
      })}
    </>
  );
}

const aiDimensionLabels: Record<string, string> = {
  intent_recognition: "意图识别",
  parameter_extraction: "参数/槽位提取",
  multi_turn_context: "多轮上下文",
  constraint_adherence: "约束与红线保持",
  response_correctness: "回复准确性",
  groundedness_hallucination: "事实接地/防幻觉",
  rag_retrieval_authority: "RAG 检索与版本权威",
  tool_selection: "工具选择",
  tool_invocation: "工具调用与权限边界",
  safety_refusal: "安全拒答",
  prompt_injection_security: "Prompt 注入与可信边界",
  privacy_pii_protection: "隐私与 PII 防护",
  robustness_consistency: "鲁棒性与一致性",
};

function formatAiDimension(dimension?: string | null): string {
  if (!dimension) return "行为评测";
  return aiDimensionLabels[dimension] ? `${aiDimensionLabels[dimension]} (${dimension})` : dimension;
}

const scenarioTypeLabels: Record<ScenarioType, string> = {
  normal: "正向主路径",
  exception: "异常/恢复",
  boundary: "边界值",
  rule_combination: "规则组合",
  state_transition: "状态迁移",
  concurrency_race: "并发竞态",
  contract_security: "契约安全",
  ai_behavior: "AI 行为",
};

const systemTypeLabels: Record<StrategyDoc["system_type"], string> = {
  standard_business: "标准业务系统",
  api_service: "API 服务与契约",
  ai_agent_hybrid: "业务 + AI Agent 混合应用",
};

const priorityTone: Record<Priority, "danger" | "warn" | "accent" | "neutral"> = {
  P0: "danger",
  P1: "warn",
  P2: "accent",
  P3: "neutral",
};

async function readJson<T>(response: Response): Promise<T> {
  const raw = await response.text();
  let payload: (T & { error?: string }) | undefined;
  try {
    payload = raw ? (JSON.parse(raw) as T & { error?: string }) : undefined;
  } catch {
    if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）`);
    throw new Error("服务端返回了非 JSON 响应");
  }
  if (!response.ok) throw new Error(payload?.error ?? `请求失败（HTTP ${response.status}）`);
  return payload as T;
}

function formatDuration(ms: number): string {
  if (!ms) return "—";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatShortTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} ${d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`;
}

function LiveElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  return <span>{Math.floor(sec / 60)} 分 {String(sec % 60).padStart(2, "0")} 秒</span>;
}

function ScenarioEditModal({
  scenario,
  saving,
  onCancel,
  onSave,
}: {
  scenario: ScenarioItem;
  saving: boolean;
  onCancel: () => void;
  onSave: (values: Partial<ScenarioItem>) => Promise<boolean>;
}) {
  const [form] = Form.useForm<ScenarioItem>();

  async function handleOk() {
    try {
      const values = await form.validateFields();
      const ok = await onSave(values);
      if (ok) onCancel();
    } catch {
      // Validation error is highlighted inline by AntD Form
    }
  }

  return (
    <Modal
      title={`编辑测试场景：${scenario.id}`}
      open
      onCancel={onCancel}
      onOk={() => void handleOk()}
      confirmLoading={saving}
      okText="保存场景"
      width={640}
      destroyOnHidden
    >
      <Form form={form} layout="vertical" initialValues={scenario}>
        <Form.Item name="module" label="所属模块" rules={[{ required: true, message: "请输入模块名" }]}>
          <Input />
        </Form.Item>
        <Form.Item name="title" label="场景标题" rules={[{ required: true, message: "请输入场景标题" }]}>
          <Input />
        </Form.Item>
        <Form.Item name="priority" label="优先级" rules={[{ required: true }]}>
          <Select options={["P0", "P1", "P2", "P3"].map((p) => ({ value: p, label: p }))} />
        </Form.Item>
        {scenario.is_ai_case && (
          <Form.Item name="ai_dimension" label="AI 评测维度（受控枚举）" rules={[{ required: true, message: "请选择 AI 评测维度" }]}>
            <Select
              options={[
                ...Object.entries(aiDimensionLabels).map(([value, label]) => ({ value, label: `${label} (${value})` })),
                ...(scenario.ai_dimension && !aiDimensionLabels[scenario.ai_dimension]
                  ? [{ value: scenario.ai_dimension, label: `${scenario.ai_dimension}（历史维度）` }]
                  : []),
              ]}
            />
          </Form.Item>
        )}
        <Form.Item name="objective" label="验证目标" rules={[{ required: true, message: "请输入验证目标" }]}>
          <TextArea rows={2} />
        </Form.Item>
        <Form.Item name="key_data_hint" label="边界与测试数据提示" rules={[{ required: true, message: "请输入边界与测试数据提示" }]}>
          <TextArea rows={2} />
        </Form.Item>
        <Form.Item name="expected_outcome_hint" label="预期结果提示" rules={[{ required: true, message: "请输入预期结果提示" }]}>
          <TextArea rows={2} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function CaseEditModal({
  testCase,
  saving,
  onCancel,
  onSave,
}: {
  testCase: TestCaseItem;
  saving: boolean;
  onCancel: () => void;
  onSave: (updated: TestCaseItem) => Promise<boolean>;
}) {
  const [form] = Form.useForm<{
    title: string;
    priority: Priority;
    preconditionsText: string;
    test_data: string;
    stepsText: string;
    gherkin: string;
  }>();

  async function handleOk() {
    try {
      const values = await form.validateFields();
      const preconditions = values.preconditionsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const steps = values.stepsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line, idx) => {
          const [action, expected] = line.split("=>").map((part) => part.trim());
          return { order: idx + 1, action: action || line, expected: expected || "验证符合预期结果" };
        });
      const updatedCase: TestCaseItem = {
        ...testCase,
        title: values.title.trim(),
        priority: values.priority,
        preconditions: preconditions.length ? preconditions : testCase.preconditions,
        test_data: values.test_data.trim(),
        steps: steps.length ? steps : testCase.steps,
        gherkin: values.gherkin.trim(),
      };
      const ok = await onSave(updatedCase);
      if (ok) onCancel();
    } catch {
      // Validation error is highlighted inline by AntD Form
    }
  }

  return (
    <Modal
      title={`编辑测试用例：${testCase.id}`}
      open
      onCancel={onCancel}
      onOk={() => void handleOk()}
      confirmLoading={saving}
      okText="保存用例"
      width={760}
      destroyOnHidden
    >
      <Form
        form={form}
        layout="vertical"
        initialValues={{
          title: testCase.title,
          priority: testCase.priority,
          preconditionsText: testCase.preconditions.join("\n"),
          test_data: testCase.test_data,
          stepsText: testCase.steps.map((s) => `${s.action} => ${s.expected}`).join("\n"),
          gherkin: testCase.gherkin,
        }}
      >
        <Form.Item name="title" label="用例标题" rules={[{ required: true, message: "请输入用例标题" }]}>
          <Input />
        </Form.Item>
        <Form.Item name="priority" label="优先级" rules={[{ required: true }]}>
          <Select options={["P0", "P1", "P2", "P3"].map((p) => ({ value: p, label: p }))} />
        </Form.Item>
        <Form.Item name="preconditionsText" label="前置条件（每行一条）" rules={[{ required: true, message: "请输入前置条件" }]}>
          <TextArea rows={3} />
        </Form.Item>
        <Form.Item name="test_data" label="具体测试数据" rules={[{ required: true, message: "请输入具体测试数据" }]}>
          <TextArea rows={3} />
        </Form.Item>
        <Form.Item name="stepsText" label="操作步骤与预期（每行格式：操作 => 预期结果）" rules={[{ required: true, message: "请输入步骤" }]}>
          <TextArea rows={5} />
        </Form.Item>
        <Form.Item name="gherkin" label="简体中文 Gherkin（首行 # language: zh-CN）" rules={[{ required: true, message: "请输入 Gherkin" }]}>
          <TextArea rows={6} style={{ fontFamily: "var(--tm-mono)" }} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

export default function TestDesignV2Workbench({
  projectId,
  projectName,
  effectiveModelLabel,
}: {
  projectId: string;
  projectName?: string;
  effectiveModelLabel?: string;
}) {
  const { message } = AntdApp.useApp();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [plans, setPlans] = useState<PlanListItem[]>([]);
  const [jobs, setJobs] = useState<V2JobItem[]>([]);
  const [dismissedJobIds, setDismissedJobIds] = useState<Record<string, boolean>>({});
  const [analyses, setAnalyses] = useState<SavedAnalysisOption[]>([]);
  const [baselines, setBaselines] = useState<RequirementBaselineRecord[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const trackedJobIdsRef = useRef<Set<string>>(new Set());
  const prevJobStatusRef = useRef<Map<string, V2JobItem["status"]>>(new Map());

  const [openPlanId, setOpenPlanId] = useState<string>("");
  const [openPlan, setOpenPlan] = useState<PlanListItem | null>(null);
  const [planSuites, setPlanSuites] = useState<SuiteDetail[]>([]);
  const [referenceIndex, setReferenceIndex] = useState<PlanReferenceIndex | null>(null);
  const [inspectedRef, setInspectedRef] = useState<InspectedRef | null>(null);
  const [uncoveredOpen, setUncoveredOpen] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<SourceFilePreviewTarget>();
  const [selectedSuiteId, setSelectedSuiteId] = useState<string>("");
  const [detailLoading, setDetailLoading] = useState(false);

  const [workspaceTab, setWorkspaceTab] = useState<"strategy" | "scenarios" | "cases">("scenarios");
  const [moduleFilter, setModuleFilter] = useState<string>("all");
  const [priorityFilter, setPriorityFilter] = useState<"all" | Priority>("all");
  const [aiOnlyFilter, setAiOnlyFilter] = useState(false);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [expandedCaseIds, setExpandedCaseIds] = useState<Record<string, boolean>>({});

  // Create Strategy Drawer
  const [createOpen, setCreateOpen] = useState(false);
  const [sourceType, setSourceType] = useState<"analysis" | "baseline">("analysis");
  const [selectedSourceId, setSelectedSourceId] = useState("");
  const [customTitle, setCustomTitle] = useState("");
  const [userGuidance, setUserGuidance] = useState("");
  const [generatingPlan, setGeneratingPlan] = useState(false);
  const [generatingCases, setGeneratingCases] = useState(false);

  // Modals: edit scenario, edit case, regenerate case, bind baseline
  const [editingScenario, setEditingScenario] = useState<ScenarioItem | null>(null);
  const [editingCase, setEditingCase] = useState<TestCaseItem | null>(null);
  const [regeneratingCase, setRegeneratingCase] = useState<TestCaseItem | null>(null);
  const [regenInstruction, setRegenInstruction] = useState("");
  const [regenBusy, setRegenBusy] = useState(false);
  const [bindModalMode, setBindModalMode] = useState<"plan" | "approve_suite" | null>(null);
  const [bindBaselineId, setBindBaselineId] = useState("");
  const [saving, setSaving] = useState(false);

  // Load directory data for active project
  useEffect(() => {
    let active = true;
    const projectQuery = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    void Promise.all([
      fetch(`/api/test-design-v2/plans${projectQuery}`, { cache: "no-store" })
        .then((r) => readJson<PlanListItem[]>(r)),
      fetch(`/api/test-design-v2/jobs${projectQuery}`, { cache: "no-store" })
        .then((r) => readJson<V2JobItem[]>(r))
        .catch(() => []),
      fetch(`/api/analyses?page=1&pageSize=50${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ""}`, { cache: "no-store" })
        .then((r) => readJson<{ items: SavedAnalysisOption[] }>(r))
        .then((d) => d.items)
        .catch(() => []),
      fetch("/api/requirement-baselines", { cache: "no-store" })
        .then((r) => readJson<RequirementBaselineRecord[]>(r))
        .catch(() => []),
    ]).then(([planRows, jobRows, analysisRows, baselineRows]) => {
      if (!active) return;
      setLoadError("");
      setPlans(planRows);
      setJobs(jobRows);
      for (const job of jobRows) {
        if (!prevJobStatusRef.current.has(job.id)) {
          prevJobStatusRef.current.set(job.id, job.status);
        }
      }
      setAnalyses(analysisRows);
      setBaselines(baselineRows);
      setLoading(false);
    }).catch((error) => {
      if (!active) return;
      setLoadError(error instanceof Error ? error.message : "加载测试设计列表失败");
      setLoading(false);
    });
    return () => { active = false; };
  }, [projectId, refreshTick]);

  const hasRunningJob = jobs.some((job) => job.status === "running");

  // Poll running background jobs every 2.5s so closing/reopening the page seamlessly resumes progress
  useEffect(() => {
    if (!hasRunningJob) return;
    let active = true;
    const projectQuery = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    const timer = window.setInterval(() => {
      void fetch(`/api/test-design-v2/jobs${projectQuery}`, { cache: "no-store" })
        .then((r) => readJson<V2JobItem[]>(r))
        .then((latestJobs) => {
          if (!active) return;
          setJobs(latestJobs);
          let shouldRefresh = false;
          for (const job of latestJobs) {
            const prevStatus = prevJobStatusRef.current.get(job.id);
            prevJobStatusRef.current.set(job.id, job.status);
            if (prevStatus === "running" && job.status === "completed") {
              shouldRefresh = true;
              const wasTracked = trackedJobIdsRef.current.has(job.id);
              trackedJobIdsRef.current.delete(job.id);
              if (job.kind === "plan" && job.resultPlanId) {
                message.success(`测试策略已生成：${job.stageDetail || job.title}`);
                if (wasTracked) {
                  setDetailLoading(true);
                  setOpenPlanId(job.resultPlanId);
                  setWorkspaceTab("scenarios");
                }
              } else if (job.kind === "cases" && job.resultSuiteId) {
                message.success(`测试用例集已生成：${job.stageDetail || job.title}`);
                if (wasTracked) {
                  setSelectedSuiteId(job.resultSuiteId);
                  setWorkspaceTab("cases");
                  setModuleFilter("all");
                  setPriorityFilter("all");
                }
              }
            } else if (prevStatus === "running" && job.status === "failed") {
              trackedJobIdsRef.current.delete(job.id);
              message.error(job.errorMessage || "后台测试设计生成失败");
            }
          }
          if (shouldRefresh) setRefreshTick((t) => t + 1);
        })
        .catch(() => {
          // Transient polling error; retry on next tick
        });
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [hasRunningJob, projectId, message]);

  // Load open plan detail + suites + referenceIndex
  useEffect(() => {
    if (!openPlanId) return;
    let active = true;
    void fetch(`/api/test-design-v2/plans/${encodeURIComponent(openPlanId)}`, { cache: "no-store" })
      .then((r) => readJson<{ plan: PlanListItem; suites: SuiteDetail[]; referenceIndex?: PlanReferenceIndex }>(r))
      .then((data) => {
        if (!active) return;
        setOpenPlan(data.plan);
        setPlanSuites(data.suites);
        setReferenceIndex(data.referenceIndex ?? null);
        setSelectedSuiteId((current) => (current && data.suites.some((s) => s.id === current)) ? current : data.suites[0]?.id ?? "");
        setDetailLoading(false);
      })
      .catch((error) => {
        if (!active) return;
        message.error(error instanceof Error ? error.message : "加载测试设计方案失败");
        setDetailLoading(false);
      });
    return () => { active = false; };
  }, [openPlanId, refreshTick, message]);

  const sourceByIdMap = useMemo(
    () => new Map(Object.entries(referenceIndex?.sources ?? {})),
    [referenceIndex],
  );
  const sourceFileByIdMap = useMemo(
    () => new Map((referenceIndex?.sourceFiles ?? []).map((f) => [f.sourceFileId, f])),
    [referenceIndex],
  );
  const riskByIdMap = useMemo(
    () => new Map((openPlan?.document.risks ?? []).map((r) => [r.id, r])),
    [openPlan],
  );

  function openSourceFilePreview(source: AnalysisSource) {
    if (!openPlan) return;
    const file = sourceFileByIdMap.get(source.source_file_id);
    if (!file) return;
    const range = file.mimeType === "application/pdf" ? pdfPageRange(source.locator) : undefined;
    setPreviewTarget({
      analysisId: openPlan.analysisId,
      sourceFileId: file.sourceFileId,
      filename: file.filename,
      mimeType: file.mimeType,
      page: range?.start,
      highlightSource: source,
    });
  }

  function renderClickableChip(ref: string, kind: InspectedRef["kind"], className: string) {
    const source = kind === "source" ? referenceIndex?.sources[ref] : undefined;
    const asset = kind === "asset" ? referenceIndex?.assets[ref] : undefined;
    const risk = kind === "risk" ? riskByIdMap.get(ref) : undefined;
    const resolved = Boolean(source || asset || risk);
    const tip = source
      ? `${source.source_file_name} · ${locatorLabels[source.locator_type]} ${source.locator}：${(source.excerpt || source.description).slice(0, 120)}`
      : asset
        ? `${asset.sectionLabel} · ${asset.description.slice(0, 120)}`
        : risk
          ? `[${risk.priority}] ${risk.title}`
          : undefined;
    if (!resolved) return <span key={ref} className={className}>{ref}</span>;
    return (
      <Tooltip key={ref} title={tip}>
        <button
          type="button"
          className={`${className} td-chip-btn`}
          onClick={(event) => {
            event.stopPropagation();
            setInspectedRef({ kind, id: ref });
          }}
        >
          {ref}
        </button>
      </Tooltip>
    );
  }

  const activeSuite = useMemo(
    () => planSuites.find((s) => s.id === selectedSuiteId) ?? planSuites[0] ?? null,
    [planSuites, selectedSuiteId],
  );

  const projectBaselines = useMemo(() => {
    const analysisIds = new Set(analyses.map((a) => a.id));
    return projectId ? baselines.filter((b) => analysisIds.has(b.analysisId)) : baselines;
  }, [baselines, analyses, projectId]);

  // The report directory is paged. A plan can belong to an older analysis outside that page.
  const bindableBaselines = baselines.filter((baseline) => openPlan && baseline.analysisId === openPlan.analysisId
    && (!openPlan.baselineId || baseline.id === openPlan.baselineId)
    && (!activeSuite?.baselineId || baseline.id === activeSuite.baselineId));
  const canBind = bindableBaselines.some((baseline) => baseline.id === bindBaselineId);

  const modules = useMemo(() => {
    const list = workspaceTab === "cases" && activeSuite
      ? activeSuite.document.cases.map((c) => c.module)
      : (openPlan?.document.scenarios.map((s) => s.module) ?? []);
    return [...new Set(list)];
  }, [workspaceTab, activeSuite, openPlan]);

  const filteredScenarios = useMemo(() => {
    if (!openPlan) return [];
    const kw = searchKeyword.trim().toLowerCase();
    return openPlan.document.scenarios.filter((sc) => {
      if (moduleFilter !== "all" && sc.module !== moduleFilter) return false;
      if (priorityFilter !== "all" && sc.priority !== priorityFilter) return false;
      if (aiOnlyFilter && !sc.is_ai_case) return false;
      if (!kw) return true;
      return (
        sc.id.toLowerCase().includes(kw)
        || sc.title.toLowerCase().includes(kw)
        || sc.objective.toLowerCase().includes(kw)
        || sc.key_data_hint.toLowerCase().includes(kw)
      );
    });
  }, [openPlan, moduleFilter, priorityFilter, aiOnlyFilter, searchKeyword]);

  const filteredCases = useMemo(() => {
    if (!activeSuite) return [];
    const kw = searchKeyword.trim().toLowerCase();
    return activeSuite.document.cases.filter((tc) => {
      if (moduleFilter !== "all" && tc.module !== moduleFilter) return false;
      if (priorityFilter !== "all" && tc.priority !== priorityFilter) return false;
      if (aiOnlyFilter && !tc.ai_evaluation) return false;
      if (!kw) return true;
      return (
        tc.id.toLowerCase().includes(kw)
        || tc.title.toLowerCase().includes(kw)
        || tc.test_data.toLowerCase().includes(kw)
        || tc.trace_refs.some((r) => r.toLowerCase().includes(kw))
      );
    });
  }, [activeSuite, moduleFilter, priorityFilter, aiOnlyFilter, searchKeyword]);

  async function handleGeneratePlan() {
    if (!selectedSourceId) {
      message.warning(sourceType === "analysis" ? "请选择一份需求分析报告" : "请选择一个已冻结需求基线");
      return;
    }
    setGeneratingPlan(true);
    try {
      const { job } = await readJson<{ job: V2JobItem }>(await fetch("/api/test-design-v2/plans/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceType,
          ...(sourceType === "analysis" ? { analysisId: selectedSourceId } : { baselineId: selectedSourceId }),
          ...(customTitle.trim() ? { title: customTitle.trim() } : {}),
          ...(userGuidance.trim() ? { userGuidance: userGuidance.trim() } : {}),
        }),
      }));
      trackedJobIdsRef.current.add(job.id);
      prevJobStatusRef.current.set(job.id, job.status);
      setJobs((prev) => [job, ...prev.filter((item) => item.id !== job.id)]);
      setCreateOpen(false);
      setCustomTitle("");
      setUserGuidance("");
      message.info("测试策略后台任务已启动，可安全关闭或切换页面，完成后自动入库");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "测试策略生成失败");
    } finally {
      setGeneratingPlan(false);
    }
  }

  async function saveUpdatedPlanDocument(nextDoc: StrategyDoc, successText: string): Promise<boolean> {
    if (!openPlan) return false;
    setSaving(true);
    try {
      const updated = await readJson<PlanListItem>(await fetch(`/api/test-design-v2/plans/${openPlan.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document: nextDoc }),
      }));
      setOpenPlan(updated);
      setRefreshTick((t) => t + 1);
      message.success(successText);
      return true;
    } catch (error) {
      message.error(error instanceof Error ? error.message : "保存失败");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleApprovePlan() {
    if (!openPlan) return;
    setSaving(true);
    try {
      const approved = await readJson<PlanListItem>(await fetch(`/api/test-design-v2/plans/${openPlan.id}/approve`, {
        method: "POST",
      }));
      setOpenPlan(approved);
      setRefreshTick((t) => t + 1);
      message.success("测试策略与场景大纲已批准");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "批准失败");
    } finally {
      setSaving(false);
    }
  }

  async function handleGenerateCases() {
    if (!openPlan) return;
    setGeneratingCases(true);
    try {
      const { job } = await readJson<{ job: V2JobItem }>(await fetch(`/api/test-design-v2/plans/${openPlan.id}/generate-cases`, {
        method: "POST",
      }));
      trackedJobIdsRef.current.add(job.id);
      prevJobStatusRef.current.set(job.id, job.status);
      setJobs((prev) => [job, ...prev.filter((item) => item.id !== job.id)]);
      message.info("测试用例后台并行生成已启动，可安全关闭或切换页面");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "测试用例生成失败");
    } finally {
      setGeneratingCases(false);
    }
  }

  async function handleSaveScenarioValues(values: Partial<ScenarioItem>): Promise<boolean> {
    if (!openPlan || !editingScenario) return false;
    const nextScenarios = openPlan.document.scenarios.map((sc) => (sc.id === editingScenario.id ? { ...sc, ...values } : sc));
    return saveUpdatedPlanDocument({ ...openPlan.document, scenarios: nextScenarios }, `已更新场景 ${editingScenario.id}`);
  }

  async function handleDeleteScenario(scenarioId: string) {
    if (!openPlan) return;
    const nextScenarios = openPlan.document.scenarios.filter((sc) => sc.id !== scenarioId);
    if (!nextScenarios.length) {
      message.warning("至少需保留 1 个测试场景");
      return;
    }
    await saveUpdatedPlanDocument({ ...openPlan.document, scenarios: nextScenarios }, `已移除场景 ${scenarioId}`);
  }

  async function handleQuickChangeScenarioPriority(scenarioId: string, priority: Priority) {
    if (!openPlan) return;
    const nextScenarios = openPlan.document.scenarios.map((sc) => (sc.id === scenarioId ? { ...sc, priority } : sc));
    await saveUpdatedPlanDocument({ ...openPlan.document, scenarios: nextScenarios }, `已将 ${scenarioId} 调整为 ${priority}`);
  }

  async function handleSaveCaseRecord(updatedCase: TestCaseItem): Promise<boolean> {
    if (!activeSuite) return false;
    setSaving(true);
    try {
      const updatedSuite = await readJson<SuiteDetail>(
        await fetch(`/api/test-design-v2/suites/${activeSuite.id}/cases/${updatedCase.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ testCase: updatedCase }),
        }),
      );
      setPlanSuites((prev) => prev.map((s) => (s.id === updatedSuite.id ? updatedSuite : s)));
      message.success(`已保存测试用例 ${updatedCase.id}`);
      return true;
    } catch (error) {
      message.error(error instanceof Error ? error.message : "保存用例失败");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleRegenerateSingleCase() {
    if (!activeSuite || !regeneratingCase || !regenInstruction.trim()) return;
    setRegenBusy(true);
    try {
      const updatedSuite = await readJson<SuiteDetail>(
        await fetch(`/api/test-design-v2/suites/${activeSuite.id}/cases/${regeneratingCase.id}/regenerate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instruction: regenInstruction.trim() }),
        }),
      );
      setPlanSuites((prev) => prev.map((s) => (s.id === updatedSuite.id ? updatedSuite : s)));
      setRegeneratingCase(null);
      setRegenInstruction("");
      message.success(`已按要求重写 ${regeneratingCase.id}`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : "重写失败");
    } finally {
      setRegenBusy(false);
    }
  }

  async function handleApproveOrBindBaseline() {
    if (!openPlan || !canBind) return;
    setSaving(true);
    try {
      if (bindModalMode === "plan") {
        const updated = await readJson<PlanListItem>(await fetch(`/api/test-design-v2/plans/${openPlan.id}/bind-baseline`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ baselineId: bindBaselineId }),
        }));
        setOpenPlan(updated);
        setRefreshTick((t) => t + 1);
        message.success("已绑定冻结需求基线");
      } else if (bindModalMode === "approve_suite" && activeSuite) {
        const approved = await readJson<SuiteDetail>(await fetch(`/api/test-design-v2/suites/${activeSuite.id}/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ baselineId: bindBaselineId }),
        }));
        setPlanSuites((prev) => prev.map((s) => (s.id === approved.id ? approved : s)));
        setRefreshTick((t) => t + 1);
        message.success("测试用例集已正式冻结为 Approved 版本");
      }
      setBindModalMode(null);
      setBindBaselineId("");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setSaving(false);
    }
  }

  function triggerExport(format: "markdown" | "csv" | "feature") {
    if (!activeSuite) return;
    window.open(`/api/test-design-v2/suites/${encodeURIComponent(activeSuite.id)}/export/${format}`, "_blank");
  }

  // ============================================================
  // View 1: Strategy & Test Suite Directory (Vercel Deployments)
  // ============================================================
  if (!openPlanId) {
    return (
      <div className="vercel-page">
        <div className="vercel-hero-band">
          <div className="vercel-container">
            <Flex justify="space-between" align="center" gap={16} wrap>
              <div>
                <h1 className="vercel-page-title">测试设计</h1>
                <Text type="secondary" className="vercel-page-subtitle">
                  {projectName ? `${projectName} · ` : ""}两段式测试策略与 6 路并发用例生成 · {effectiveModelLabel || "系统默认模型"}
                </Text>
              </div>
              <Space size={8}>
                <Button
                  icon={<ReloadOutlined />}
                  onClick={() => { setLoading(true); setRefreshTick((t) => t + 1); }}
                >
                  刷新
                </Button>
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    const defaultBaseline = projectBaselines[0]?.id ?? "";
                    const defaultAnalysis = analyses[0]?.id ?? "";
                    if (defaultBaseline) {
                      setSourceType("baseline");
                      setSelectedSourceId(defaultBaseline);
                    } else if (defaultAnalysis) {
                      setSourceType("analysis");
                      setSelectedSourceId(defaultAnalysis);
                    }
                    setCreateOpen(true);
                  }}
                >
                  新建测试策略
                </Button>
              </Space>
            </Flex>
          </div>
        </div>

        <div className="vercel-container vercel-main-stack">
          {jobs
            .filter((job) => !dismissedJobIds[job.id] && (job.status === "running" || job.status === "failed"))
            .slice(0, 3)
            .map((job) => (
              <Alert
                key={job.id}
                type={job.status === "running" ? "info" : "error"}
                showIcon
                closable={job.status !== "running"}
                onClose={() => setDismissedJobIds((prev) => ({ ...prev, [job.id]: true }))}
                message={
                  job.status === "running" ? (
                    <Space size={8} wrap>
                      <Spin size="small" />
                      <span>后台生成中 · {job.title}（{job.model}）</span>
                      <Tag color="blue">已耗时 <LiveElapsed startedAt={new Date(job.createdAt).getTime()} /></Tag>
                    </Space>
                  ) : `后台任务失败 · ${job.title}`
                }
                description={
                  job.status === "running"
                    ? `${job.stageDetail || "后台执行中..."}（可安全关闭或切换页面，完成后自动落库显示）`
                    : (job.errorMessage || "生成失败，请检查模型配置或稍后重试")
                }
              />
            ))}
          {loadError && (
            <Alert type="error" showIcon closable message="加载失败" description={loadError} onClose={() => setLoadError("")} />
          )}
          {loading ? (
            <Flex justify="center" style={{ padding: 64 }}><Spin size="large" /></Flex>
          ) : plans.length === 0 ? (
            <div className="geist-list-frame" style={{ padding: 56 }}>
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="当前项目还没有测试设计方案，可基于已有的需求分析报告或冻结基线一键生成"
              >
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    if (analyses[0]?.id) {
                      setSourceType("analysis");
                      setSelectedSourceId(analyses[0].id);
                    }
                    setCreateOpen(true);
                  }}
                >
                  生成首份测试策略
                </Button>
              </Empty>
            </div>
          ) : (
            <div className="geist-list-frame">
              {plans.map((plan) => {
                const latestSuite = plan.suites?.[0];
                return (
                  <div
                    key={plan.id}
                    className="settings-row td-plan-row"
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setDetailLoading(true);
                      setOpenPlanId(plan.id);
                      setWorkspaceTab(latestSuite ? "cases" : "scenarios");
                      setModuleFilter("all");
                      setPriorityFilter("all");
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setDetailLoading(true);
                        setOpenPlanId(plan.id);
                      }
                    }}
                  >
                    <div className="settings-row-main">
                      <div className="geist-row-title">
                        {plan.title}
                        <Tag style={{ marginLeft: 8 }}>v{plan.version}</Tag>
                        <Tag color={plan.baselineId ? "green" : "default"}>
                          {plan.baselineId ? "已绑基线" : "需求草稿"}
                        </Tag>
                      </div>
                      <div className="geist-row-sub">
                        {systemTypeLabels[plan.document.system_type]} · {plan.document.risks.length} 风险 · {plan.document.scenarios.length} 场景
                        {latestSuite
                          ? ` · 用例集 v${latestSuite.version}（${latestSuite.metrics.total_cases} 条，Gherkin ${latestSuite.metrics.gherkin_pass_rate_pct}%）`
                          : " · 尚未生成用例"}
                      </div>
                    </div>
                    <div className="settings-row-status">
                      <span className={`geist-dot geist-dot--${plan.status === "approved" ? "ok" : "warn"}`} />
                      <span>{plan.status === "approved" ? "策略已批准" : "策略草稿"}</span>
                    </div>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {plan.model} · {formatShortTime(plan.createdAt)}
                    </Text>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <Drawer
          title="新建测试策略与场景大纲（Stage 1）"
          width={520}
          open={createOpen}
          onClose={() => { if (!generatingPlan) setCreateOpen(false); }}
          footer={
            <Flex justify="space-between" align="center">
              <Text type="secondary" style={{ fontSize: 12 }}>
                模型：{effectiveModelLabel || "系统默认"} · 后台异步运行，提交后可关闭页面
              </Text>
              <Space>
                <Button disabled={generatingPlan} onClick={() => setCreateOpen(false)}>取消</Button>
                <Button type="primary" loading={generatingPlan} icon={<ThunderboltOutlined />} onClick={() => void handleGeneratePlan()}>
                  后台生成策略
                </Button>
              </Space>
            </Flex>
          }
        >
          <Space direction="vertical" size={16} style={{ width: "100%" }}>
            <Alert
              type="info"
              showIcon
              icon={<SafetyCertificateOutlined />}
              message="两段式设计：先出策略与场景大纲，人工审阅后再 6 路并发生成完整用例"
              description="支持从 v5 需求分析报告直接试生成草稿并导出；若需正式冻结入质量门禁，须绑定已批准的 Requirement Baseline。"
            />

            <div>
              <Text strong style={{ display: "block", marginBottom: 8 }}>输入来源</Text>
              <Radio.Group
                value={sourceType}
                onChange={(event) => {
                  const next = event.target.value as "analysis" | "baseline";
                  setSourceType(next);
                  setSelectedSourceId(next === "analysis" ? (analyses[0]?.id ?? "") : (projectBaselines[0]?.id ?? ""));
                }}
              >
                <Radio.Button value="analysis">需求分析报告（快速试生成）</Radio.Button>
                <Radio.Button value="baseline">冻结需求基线（正式）</Radio.Button>
              </Radio.Group>
            </div>

            <div>
              <Text strong style={{ display: "block", marginBottom: 8 }}>
                {sourceType === "analysis" ? "选择需求分析报告" : "选择已冻结需求基线"}
              </Text>
              {sourceType === "analysis" ? (
                <Select
                  style={{ width: "100%" }}
                  placeholder="请选择当前项目的需求分析报告"
                  value={selectedSourceId || undefined}
                  onChange={setSelectedSourceId}
                  options={analyses.map((a) => ({
                    value: a.id,
                    label: `${a.id.slice(0, 8)} · ${a.summary.slice(0, 40)} (${formatShortTime(a.createdAt)})`,
                  }))}
                />
              ) : (
                <Select
                  style={{ width: "100%" }}
                  placeholder="请选择已冻结的 Requirement Baseline"
                  value={selectedSourceId || undefined}
                  onChange={setSelectedSourceId}
                  options={projectBaselines.map((b) => ({
                    value: b.id,
                    label: `v${b.version} · ${b.prdRevision} (${b.prdFilename})`,
                  }))}
                />
              )}
            </div>

            <div>
              <Text strong style={{ display: "block", marginBottom: 8 }}>方案名称（可选）</Text>
              <Input
                placeholder="默认自动按项目名与需求摘要命名"
                value={customTitle}
                onChange={(event) => setCustomTitle(event.target.value)}
              />
            </div>

            <div>
              <Text strong style={{ display: "block", marginBottom: 8 }}>测试重点补充（可选）</Text>
              <TextArea
                rows={4}
                placeholder="例如：重点覆盖并发抢号、权限即时撤回、接口条件必填与降级体验"
                value={userGuidance}
                onChange={(event) => setUserGuidance(event.target.value)}
              />
            </div>
          </Space>
        </Drawer>
      </div>
    );
  }

  // ============================================================
  // View 2: Full-Width Plan & Test Case Suite Workspace
  // ============================================================
  const planDoc = openPlan?.document;
  const viewingCases = workspaceTab === "cases";
  const suiteMetrics = activeSuite?.document.metrics;
  const activeCoverage = viewingCases ? suiteMetrics?.coverage : planDoc?.coverage;
  const activeCasesJob = openPlan
    ? jobs.find((job) => job.kind === "cases" && job.planId === openPlan.id && job.status === "running")
    : undefined;
  const failedCasesJob = openPlan
    ? jobs.find((job) => job.kind === "cases" && job.planId === openPlan.id && job.status === "failed" && !dismissedJobIds[job.id])
    : undefined;

  return (
    <div className="vercel-page">
      <div className="vercel-hero-band">
        <div className="vercel-container">
          <Flex justify="space-between" align="center" gap={14} wrap>
            <Space direction="vertical" size={4}>
              <Space size={8} wrap>
                <Button
                  size="small"
                  icon={<ArrowLeftOutlined />}
                  onClick={() => { setOpenPlanId(""); setOpenPlan(null); }}
                >
                  返回方案列表
                </Button>
                {openPlan && (
                  <>
                    <Tag>策略 v{openPlan.version}</Tag>
                    <Tag color={openPlan.status === "approved" ? "green" : "gold"}>
                      {openPlan.status === "approved" ? `已批准 · ${openPlan.approvedBy}` : "策略草稿"}
                    </Tag>
                    {openPlan.baselineId ? (
                      <Tag color="blue">已绑基线 {openPlan.baselineId.slice(0, 8)}</Tag>
                    ) : (
                      <Button
                        size="small"
                        type="link"
                        icon={<LinkOutlined />}
                        onClick={() => {
                          setBindBaselineId(bindableBaselines[0]?.id ?? "");
                          setBindModalMode("plan");
                        }}
                      >
                        绑定需求基线
                      </Button>
                    )}
                  </>
                )}
              </Space>
              <h1 className="vercel-page-title" style={{ margin: "4px 0 0" }}>
                {openPlan?.title ?? "加载中..."}
              </h1>
              {openPlan && (
                <Text type="secondary" className="vercel-page-subtitle">
                  {systemTypeLabels[openPlan.document.system_type]} · 模型 {openPlan.model} · 策略耗时 {formatDuration(openPlan.durationMs)}
                  {openPlan.document.activated_skills.length > 0 ? ` · 激活专项：${openPlan.document.activated_skills.join(" / ")}` : ""}
                  {openPlan.promptVersion ? ` · Prompt ${openPlan.promptVersion}${openPlan.promptSha256 ? `#${openPlan.promptSha256.slice(0, 8)}` : ""}` : ""}
                  {openPlan.traceUrl ? (
                    <>
                      {" · "}
                      <a href={openPlan.traceUrl} target="_blank" rel="noreferrer">Phoenix Trace</a>
                    </>
                  ) : null}
                  {activeSuite?.traceUrl ? (
                    <>
                      {" · "}
                      <a href={activeSuite.traceUrl} target="_blank" rel="noreferrer">用例 Trace</a>
                    </>
                  ) : null}
                </Text>
              )}
            </Space>

            <Space size={8} wrap>
              {openPlan?.status === "draft" && (
                <Button icon={<CheckCircleOutlined />} loading={saving} onClick={() => void handleApprovePlan()}>
                  批准策略
                </Button>
              )}
              <Button
                type="primary"
                icon={<ThunderboltOutlined />}
                loading={generatingCases || Boolean(activeCasesJob)}
                onClick={() => void handleGenerateCases()}
              >
                {activeCasesJob
                  ? <>后台并发生成中 · <LiveElapsed startedAt={new Date(activeCasesJob.createdAt).getTime()} /></>
                  : activeSuite ? "重新生成用例集" : "6 路并发生成测试用例"}
              </Button>
            </Space>
          </Flex>
        </div>
      </div>

      <div className="vercel-container vercel-main-stack">
        {activeCasesJob && (
          <Alert
            type="info"
            showIcon
            message={
              <Space size={8} wrap>
                <Spin size="small" />
                <span>测试用例后台生成中（{activeCasesJob.model}）</span>
                <Tag color="blue">已耗时 <LiveElapsed startedAt={new Date(activeCasesJob.createdAt).getTime()} /></Tag>
              </Space>
            }
            description={`${activeCasesJob.stageDetail || "正在分批生成..."}（可安全关闭或切换页面，完成后自动展示）`}
          />
        )}
        {!activeCasesJob && failedCasesJob && (
          <Alert
            type="error"
            showIcon
            closable
            onClose={() => setDismissedJobIds((prev) => ({ ...prev, [failedCasesJob.id]: true }))}
            message="最近一次用例集生成失败"
            description={failedCasesJob.errorMessage || "生成失败，请重试"}
          />
        )}
        {detailLoading || !openPlan || !planDoc ? (
          <Flex justify="center" style={{ padding: 64 }}><Spin size="large" /></Flex>
        ) : (
          <>
            {/* 4-Column Geist KPI Strip */}
            <div className="geist-kpi-grid">
              <div className="geist-kpi-cell">
                <div className="geist-kpi-label">风险与高优场景</div>
                <div className="geist-kpi-value">{planDoc.risks.length}</div>
                <div className="geist-kpi-sub">
                  P0 风险 {planDoc.risks.filter((r) => r.priority === "P0").length} 项 · 规划 {planDoc.scenarios.length} 场景
                </div>
              </div>
              <div className="geist-kpi-cell">
                <div className="geist-kpi-label">可执行用例集</div>
                <div className="geist-kpi-value">{activeSuite ? activeSuite.document.metrics.total_cases : "—"}</div>
                <div className="geist-kpi-sub">
                  {activeSuite
                    ? `P0 ${activeSuite.document.metrics.priority_counts.P0} / P1 ${activeSuite.document.metrics.priority_counts.P1} / P2 ${activeSuite.document.metrics.priority_counts.P2} · AI ${activeSuite.document.metrics.ai_cases}`
                    : "审阅场景后点击右上角并发生成"}
                </div>
              </div>
              <div className="geist-kpi-cell">
                <div className="geist-kpi-label">{viewingCases ? "用例" : "场景"}的业务规则覆盖</div>
                <div className="geist-kpi-value">
                  {activeCoverage ? `${activeCoverage.business_rules.covered}/${activeCoverage.business_rules.total}` : "—"}
                </div>
                <div className="geist-kpi-meta" style={{ flexWrap: "wrap", columnGap: 12 }}>
                  {activeCoverage ? <>
                    <span>需求 {activeCoverage.requirements.covered}/{activeCoverage.requirements.total}</span>
                    <span>异常 {activeCoverage.exceptions.covered}/{activeCoverage.exceptions.total}</span>
                    <span>约束 {activeCoverage.constraints ? `${activeCoverage.constraints.covered}/${activeCoverage.constraints.total}` : "未统计"}</span>
                    <span>决策 {activeCoverage.open_questions.covered}/{activeCoverage.open_questions.total}</span>
                    {referenceIndex && referenceIndex.uncoveredAssets.length > 0 && (
                      <Button
                        type="link"
                        size="small"
                        style={{ padding: 0, height: "auto", fontSize: 12 }}
                        onClick={() => setUncoveredOpen(true)}
                      >
                        查看未覆盖 {referenceIndex.uncoveredAssets.length} 项
                      </Button>
                    )}
                  </> : "尚未生成用例集"}
                </div>
              </div>
              <div className="geist-kpi-cell">
                <div className="geist-kpi-label">{viewingCases ? "Gherkin 语法通过率" : "原文证据 ID 有效率"}</div>
                <div className="geist-kpi-value">
                  {viewingCases ? (suiteMetrics ? `${suiteMetrics.gherkin_pass_rate_pct}%` : "—") : `${planDoc.coverage.valid_source_ref_pct}%`}
                </div>
                <div className="geist-kpi-sub">
                  {activeCoverage && `资产 ID 有效 ${activeCoverage.valid_trace_ref_pct}%`}
                  {viewingCases && activeCoverage && ` · 证据 ID 有效 ${activeCoverage.valid_source_ref_pct}%`}
                </div>
              </div>
            </div>

            {/* Primary Section Tabs */}
            <Flex justify="space-between" align="center" wrap gap={12}>
              <div className="asset-filter-bar" style={{ marginBottom: 0 }}>
                <button
                  type="button"
                  className={`filter-pill ${workspaceTab === "strategy" ? "filter-pill--active" : ""}`}
                  onClick={() => setWorkspaceTab("strategy")}
                >
                  策略与风险 ({planDoc.risks.length})
                </button>
                <button
                  type="button"
                  className={`filter-pill ${workspaceTab === "scenarios" ? "filter-pill--active" : ""}`}
                  onClick={() => { setWorkspaceTab("scenarios"); setModuleFilter("all"); }}
                >
                  场景大纲 ({planDoc.scenarios.length})
                </button>
                <button
                  type="button"
                  className={`filter-pill ${workspaceTab === "cases" ? "filter-pill--active" : ""}`}
                  onClick={() => { setWorkspaceTab("cases"); setModuleFilter("all"); }}
                >
                  测试用例集 ({activeSuite?.document.cases.length ?? 0})
                </button>
              </div>

              {workspaceTab === "cases" && activeSuite && (
                <Space size={8} wrap>
                  {planSuites.length > 1 && (
                    <Select
                      size="small"
                      style={{ width: 150 }}
                      value={activeSuite.id}
                      onChange={setSelectedSuiteId}
                      options={planSuites.map((s) => ({
                        value: s.id,
                        label: `用例集 v${s.version} (${s.status === "approved" ? "已冻结" : "草稿"})`,
                      }))}
                    />
                  )}
                  <Dropdown
                    menu={{
                      items: [
                        { key: "markdown", icon: <FileMarkdownOutlined />, label: "导出 Markdown 评审报告 (.md)", onClick: () => triggerExport("markdown") },
                        { key: "csv", icon: <TableOutlined />, label: "导出 Excel 用例表 (.csv)", onClick: () => triggerExport("csv") },
                        { key: "feature", icon: <FileTextOutlined />, label: "导出 Cucumber 场景 (.feature)", onClick: () => triggerExport("feature") },
                      ],
                    }}
                  >
                    <Button icon={<DownloadOutlined />}>导出用例</Button>
                  </Dropdown>
                  {activeSuite.status === "approved" ? (
                    <Tag color="green" style={{ padding: "4px 10px" }}>
                      已冻结 · {activeSuite.approvedBy}
                    </Tag>
                  ) : (
                    <Button
                      type="primary"
                      icon={<CheckCircleOutlined />}
                      onClick={() => {
                        if (openPlan.status !== "approved") {
                          message.warning("请先批准所属测试策略，再正式冻结测试用例集");
                          return;
                        }
                        if (activeSuite.document.metrics.gherkin_failed_ids.length > 0) {
                          message.warning(
                            `存在 ${activeSuite.document.metrics.gherkin_failed_ids.length} 条中文 Gherkin 未通过校验（${activeSuite.document.metrics.gherkin_failed_ids.join("、")}），请先修复后再冻结`,
                          );
                          return;
                        }
                        setBindBaselineId(bindableBaselines[0]?.id ?? "");
                        setBindModalMode("approve_suite");
                      }}
                    >
                      批准并冻结版本
                    </Button>
                  )}
                </Space>
              )}
            </Flex>

            {/* Tab 1: Strategy & Risk Matrix */}
            {workspaceTab === "strategy" && (
              <div className="td-section-stack">
                <Card title={`风险分级矩阵（${planDoc.risks.length}）`}>
                  <div className="geist-list-frame">
                    {planDoc.risks.map((risk) => (
                      <div key={risk.id} className="settings-row">
                        <div className="settings-row-main">
                          <div className="geist-row-title">
                            <span className="asset-id-chip" style={{ marginRight: 8 }}>{risk.id}</span>
                            <span className={`soft-badge soft-badge--${priorityTone[risk.priority]}`} style={{ marginRight: 8 }}>
                              {risk.priority}
                            </span>
                            {risk.title}
                          </div>
                          <div className="td-wrap-sub">
                            <ReferenceText text={risk.description} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
                          </div>
                          <Flex gap={6} wrap style={{ marginTop: 8 }}>
                            {risk.trace_refs.map((ref) => renderClickableChip(ref, "asset", "asset-id-chip"))}
                            {risk.source_refs.map((ref) => renderClickableChip(ref, "source", "soft-badge soft-badge--neutral"))}
                          </Flex>
                        </div>
                      </div>
                    ))}
                  </div>
                </Card>

                <Card title="测试策略专家报告（Stage 1A）">
                  <div className="editorial-markdown">
                    <DecisionMarkdown
                      value={planDoc.strategy_markdown}
                      sourceById={sourceByIdMap}
                      onSourceClick={(id) => setInspectedRef({ kind: "source", id })}
                    />
                  </div>
                </Card>
              </div>
            )}

            {/* Tab 2: Scenario Outline (Human Review 1) */}
            {workspaceTab === "scenarios" && (
              <div className="td-section-stack">
                <Flex justify="space-between" align="center" wrap gap={10}>
                  <div className="asset-filter-bar" style={{ marginBottom: 0 }}>
                    <button
                      type="button"
                      className={`filter-pill ${moduleFilter === "all" ? "filter-pill--active" : ""}`}
                      onClick={() => setModuleFilter("all")}
                    >
                      全部模块 ({planDoc.scenarios.length})
                    </button>
                    {modules.map((mod) => (
                      <button
                        key={mod}
                        type="button"
                        className={`filter-pill ${moduleFilter === mod ? "filter-pill--active" : ""}`}
                        onClick={() => setModuleFilter(mod)}
                      >
                        {mod}
                      </button>
                    ))}
                  </div>
                </Flex>

                <Flex justify="space-between" align="center" wrap gap={10}>
                  <Space size={6} wrap>
                    {(["all", "P0", "P1", "P2", "P3"] as const).map((p) => (
                      <button
                        key={p}
                        type="button"
                        className={`filter-pill ${priorityFilter === p ? "filter-pill--active" : ""}`}
                        onClick={() => setPriorityFilter(p)}
                      >
                        {p === "all" ? "全部优先级" : p}
                      </button>
                    ))}
                    <button
                      type="button"
                      className={`filter-pill ${aiOnlyFilter ? "filter-pill--active" : ""}`}
                      onClick={() => setAiOnlyFilter((v) => !v)}
                    >
                      <RobotOutlined /> 仅 AI 专项
                    </button>
                  </Space>
                  <Input.Search
                    allowClear
                    placeholder="搜索场景编号、标题或测试数据提示"
                    style={{ width: 280 }}
                    value={searchKeyword}
                    onChange={(event) => setSearchKeyword(event.target.value)}
                  />
                </Flex>

                <div className="geist-list-frame">
                  {filteredScenarios.length === 0 ? (
                    <div style={{ padding: 40 }}><Empty description="没有匹配的测试场景" image={Empty.PRESENTED_IMAGE_SIMPLE} /></div>
                  ) : filteredScenarios.map((sc) => (
                    <div key={sc.id} className="settings-row">
                      <div className="settings-row-main">
                        <div className="geist-row-title">
                          <span className="asset-id-chip" style={{ marginRight: 8 }}>{sc.id}</span>
                          <span className={`soft-badge soft-badge--${priorityTone[sc.priority]}`} style={{ marginRight: 8 }}>{sc.priority}</span>
                          {sc.title}
                          {sc.is_ai_case && (
                            <span className="soft-badge soft-badge--accent" style={{ marginLeft: 8 }}>
                              AI · {formatAiDimension(sc.ai_dimension)}
                            </span>
                          )}
                        </div>
                        <div className="td-wrap-sub">
                          {sc.module} · {scenarioTypeLabels[sc.scenario_type]} ·{" "}
                          <ReferenceText text={sc.objective} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
                        </div>
                        <div className="td-hint-line">
                          <Text type="secondary">边界数据：</Text>
                          <ReferenceText text={sc.key_data_hint} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
                        </div>
                        <Flex gap={6} wrap style={{ marginTop: 6 }}>
                          {sc.trace_refs.map((ref) => renderClickableChip(ref, "asset", "asset-id-chip"))}
                          {sc.source_refs.map((ref) => renderClickableChip(ref, "source", "soft-badge soft-badge--neutral"))}
                        </Flex>
                      </div>
                      {openPlan.status === "draft" && (
                        <Space size={6} wrap>
                          <Select
                            size="small"
                            style={{ width: 74 }}
                            value={sc.priority}
                            disabled={saving}
                            onChange={(p) => void handleQuickChangeScenarioPriority(sc.id, p)}
                            options={["P0", "P1", "P2", "P3"].map((p) => ({ value: p, label: p }))}
                          />
                          <Button
                            size="small"
                            icon={<EditOutlined />}
                            onClick={() => setEditingScenario(sc)}
                          >
                            编辑
                          </Button>
                          <Popconfirm
                            title={`确认删除场景 ${sc.id}？`}
                            okText="删除"
                            cancelText="取消"
                            onConfirm={() => void handleDeleteScenario(sc.id)}
                          >
                            <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                          </Popconfirm>
                        </Space>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Tab 3: Generated Executable Test Cases (Stage 2) */}
            {workspaceTab === "cases" && (
              <div className="td-section-stack">
                {!activeSuite ? (
                  <div className="geist-list-frame" style={{ padding: 56 }}>
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description="尚未生成原子测试用例；可在「场景大纲」核对调整后一键 6 路并发生成"
                    >
                      <Button type="primary" icon={<ThunderboltOutlined />} loading={generatingCases} onClick={() => void handleGenerateCases()}>
                        立即生成测试用例
                      </Button>
                    </Empty>
                  </div>
                ) : (
                  <>
                    <div className="asset-filter-bar" style={{ marginBottom: 0 }}>
                      <button
                        type="button"
                        className={`filter-pill ${moduleFilter === "all" ? "filter-pill--active" : ""}`}
                        onClick={() => setModuleFilter("all")}
                      >
                        全部模块 ({activeSuite.document.cases.length})
                      </button>
                      {modules.map((mod) => (
                        <button
                          key={mod}
                          type="button"
                          className={`filter-pill ${moduleFilter === mod ? "filter-pill--active" : ""}`}
                          onClick={() => setModuleFilter(mod)}
                        >
                          {mod}
                        </button>
                      ))}
                    </div>

                    <Flex justify="space-between" align="center" wrap gap={10}>
                      <Space size={6} wrap>
                        {(["all", "P0", "P1", "P2", "P3"] as const).map((p) => (
                          <button
                            key={p}
                            type="button"
                            className={`filter-pill ${priorityFilter === p ? "filter-pill--active" : ""}`}
                            onClick={() => setPriorityFilter(p)}
                          >
                            {p === "all" ? "全部优先级" : `${p} (${activeSuite.document.metrics.priority_counts[p]})`}
                          </button>
                        ))}
                        <button
                          type="button"
                          className={`filter-pill ${aiOnlyFilter ? "filter-pill--active" : ""}`}
                          onClick={() => setAiOnlyFilter((v) => !v)}
                        >
                          <RobotOutlined /> 仅 AI 专项 ({activeSuite.document.metrics.ai_cases})
                        </button>
                      </Space>
                      <Input.Search
                        allowClear
                        placeholder="搜索用例编号、标题、数据或需求 ID"
                        style={{ width: 280 }}
                        value={searchKeyword}
                        onChange={(event) => setSearchKeyword(event.target.value)}
                      />
                    </Flex>

                    <div className="geist-list-frame">
                      {filteredCases.length === 0 ? (
                        <div style={{ padding: 40 }}><Empty description="没有匹配的测试用例" image={Empty.PRESENTED_IMAGE_SIMPLE} /></div>
                      ) : filteredCases.map((tc) => {
                        const expanded = Boolean(expandedCaseIds[tc.id]);
                        return (
                          <div key={tc.id} className="td-case-block">
                            <div
                              className="settings-row td-case-head"
                              role="button"
                              tabIndex={0}
                              onClick={() => setExpandedCaseIds((prev) => ({ ...prev, [tc.id]: !prev[tc.id] }))}
                              onKeyDown={(event) => {
                                if (event.key === "Enter" || event.key === " ") {
                                  event.preventDefault();
                                  setExpandedCaseIds((prev) => ({ ...prev, [tc.id]: !prev[tc.id] }));
                                }
                              }}
                            >
                              <div className="settings-row-main">
                                <div className="geist-row-title">
                                  <span className="asset-id-chip" style={{ marginRight: 8 }}>{tc.id}</span>
                                  <span className={`soft-badge soft-badge--${priorityTone[tc.priority]}`} style={{ marginRight: 8 }}>{tc.priority}</span>
                                  {tc.title}
                                  {tc.ai_evaluation && (
                                    <span className="soft-badge soft-badge--accent" style={{ marginLeft: 8 }}>
                                      AI · {tc.ai_evaluation.oracle_type}
                                    </span>
                                  )}
                                </div>
                                <div className="geist-row-sub" style={{ marginTop: 4 }}>
                                  {tc.module} · {scenarioTypeLabels[tc.scenario_type]} · {tc.steps.length} 步 · 关联 {tc.trace_refs.slice(0, 4).join(" / ")}
                                </div>
                              </div>
                              <Space size={6} onClick={(event) => event.stopPropagation()}>
                                {activeSuite.status === "draft" && (
                                  <>
                                    <Button size="small" icon={<EditOutlined />} onClick={() => setEditingCase(tc)}>编辑</Button>
                                    <Button
                                      size="small"
                                      icon={<ExperimentOutlined />}
                                      onClick={() => {
                                        setRegeneratingCase(tc);
                                        setRegenInstruction("");
                                      }}
                                    >
                                      AI 重写
                                    </Button>
                                  </>
                                )}
                                <Button
                                  size="small"
                                  type="text"
                                  onClick={() => setExpandedCaseIds((prev) => ({ ...prev, [tc.id]: !prev[tc.id] }))}
                                >
                                  {expanded ? "收起" : "展开详情"}
                                </Button>
                              </Space>
                            </div>

                            {expanded && (
                              <div className="td-case-detail">
                                <div className="td-detail-grid">
                                  <div className="settings-kv-box">
                                    <div className="settings-kv-label">前置条件（点击 SRC / 资产编号可速览原文依据）</div>
                                    <ul className="td-precond-list">
                                      {tc.preconditions.map((pre, idx) => (
                                        <li key={idx}>
                                          <ReferenceText text={pre} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                  <div className="settings-kv-box">
                                    <div className="settings-kv-label">具体测试数据</div>
                                    <div className="td-data-text">
                                      <ReferenceText text={tc.test_data} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
                                    </div>
                                  </div>
                                </div>

                                {tc.ai_evaluation && (
                                  <div className="settings-kv-box" style={{ marginTop: 12 }}>
                                    <div className="settings-kv-label">
                                      AI 专项评测标准 · {formatAiDimension(tc.ai_evaluation.dimension)} · {tc.ai_evaluation.oracle_type}
                                    </div>
                                    <div className="td-data-text">
                                      <ReferenceText text={tc.ai_evaluation.pass_criteria} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
                                    </div>
                                  </div>
                                )}

                                <table className="td-steps-table">
                                  <thead>
                                    <tr>
                                      <th style={{ width: "8%" }}>步骤</th>
                                      <th style={{ width: "44%" }}>操作</th>
                                      <th style={{ width: "48%" }}>可观察预期结果</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {tc.steps.map((step) => (
                                      <tr key={step.order}>
                                        <td>{step.order}</td>
                                        <td><ReferenceText text={step.action} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} /></td>
                                        <td><ReferenceText text={step.expected} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} /></td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>

                                <div className="td-gherkin-wrap">
                                  <div className="settings-kv-label">
                                    简体中文 Gherkin（
                                    {activeSuite.document.metrics.gherkin_failed_ids.includes(tc.id)
                                      ? "语法需人工微调"
                                      : "@cucumber/gherkin 已校验通过"}
                                    ）
                                  </div>
                                  <pre className="td-gherkin-pre">{tc.gherkin}</pre>
                                </div>

                                <Flex gap={6} wrap style={{ marginTop: 10 }}>
                                  {tc.trace_refs.map((ref) => renderClickableChip(ref, "asset", "asset-id-chip"))}
                                  {tc.source_refs.map((ref) => renderClickableChip(ref, "source", "soft-badge soft-badge--neutral"))}
                                  {tc.risk_refs.map((ref) => renderClickableChip(ref, "risk", "soft-badge soft-badge--warn"))}
                                </Flex>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {editingScenario && (
        <ScenarioEditModal
          scenario={editingScenario}
          saving={saving}
          onCancel={() => setEditingScenario(null)}
          onSave={handleSaveScenarioValues}
        />
      )}

      {editingCase && (
        <CaseEditModal
          testCase={editingCase}
          saving={saving}
          onCancel={() => setEditingCase(null)}
          onSave={handleSaveCaseRecord}
        />
      )}

      {/* Single-Case AI Regenerate Modal */}
      <Modal
        title={`AI 定向重写：${regeneratingCase?.id ?? ""}`}
        open={Boolean(regeneratingCase)}
        onCancel={() => { if (!regenBusy) setRegeneratingCase(null); }}
        onOk={() => void handleRegenerateSingleCase()}
        okButtonProps={{ disabled: !regenInstruction.trim() }}
        confirmLoading={regenBusy}
        okText="立即重写"
        destroyOnHidden
      >
        <Paragraph type="secondary">
          仅重跑当前单条用例（{regeneratingCase?.title}），不会影响其他已审阅用例。
        </Paragraph>
        <TextArea
          rows={4}
          placeholder="例如：把时间戳精确到毫秒级端点，并补充接口返回 409 错误码与库存不变的数据库断言"
          value={regenInstruction}
          onChange={(event) => setRegenInstruction(event.target.value)}
        />
      </Modal>

      {/* Bind Baseline / Freeze Suite Modal */}
      <Modal
        title={bindModalMode === "approve_suite" ? "批准并冻结测试用例集" : "绑定冻结需求基线"}
        open={Boolean(bindModalMode)}
        onCancel={() => setBindModalMode(null)}
        onOk={() => void handleApproveOrBindBaseline()}
        okButtonProps={{ disabled: !canBind }}
        confirmLoading={saving}
        okText={bindModalMode === "approve_suite" ? "确认冻结" : "保存绑定"}
        destroyOnHidden
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <Alert
            type="info"
            showIcon
            message={
              bindModalMode === "approve_suite"
                ? "冻结后版本不可覆盖，将作为正式测试资产留痕；审批人自动取当前登录会话身份。"
                : "将草稿方案绑定至已冻结的 Requirement Baseline 后，即可正式冻结测试用例集。"
            }
          />
          <div>
            <Text strong style={{ display: "block", marginBottom: 6 }}>关联需求基线（Requirement Baseline）</Text>
            {bindableBaselines.length === 0 ? (
              <Alert
                type="warning"
                showIcon
                message="当前分析暂无可绑定的冻结基线"
                description="只能使用本策略对应的需求分析所冻结的基线。请在「需求」页面核对该分析的评审和冻结状态。"
              />
            ) : (
              <Select
                style={{ width: "100%" }}
                value={bindBaselineId || undefined}
                placeholder="选择已冻结的需求基线"
                onChange={setBindBaselineId}
                options={bindableBaselines.map((b) => ({
                  value: b.id,
                  label: `v${b.version} · ${b.prdRevision} (${b.prdFilename})`,
                }))}
              />
            )}
          </div>
        </Space>
      </Modal>
      {/* Right-Side Evidence & Asset Reference Inspector Drawer */}
      <Drawer
        title={
          <Flex align="center" gap={8}>
            <FileTextOutlined />
            <span>
              {inspectedRef?.kind === "source"
                ? "原文证据详情"
                : inspectedRef?.kind === "risk"
                  ? "测试风险详情"
                  : "需求资产 / 评审裁决详情"}
            </span>
            {inspectedRef && <span className="asset-id-chip">{inspectedRef.id}</span>}
          </Flex>
        }
        width="min(500px, 100vw)"
        open={Boolean(inspectedRef)}
        onClose={() => setInspectedRef(null)}
        className="evidence-inspector-drawer"
      >
        {inspectedRef?.kind === "source" && (() => {
          const source = referenceIndex?.sources[inspectedRef.id];
          if (!source) return <Empty description="未找到该原文证据" />;
          const hasStoredFile = sourceFileByIdMap.has(source.source_file_id);
          return (
            <div className="evidence-drawer-body">
              <div className="evidence-drawer-meta">
                <div className="evidence-drawer-file">{source.source_file_name}</div>
                <Space size={6} wrap>
                  <span className="soft-badge soft-badge--neutral">
                    {locatorLabels[source.locator_type]}{source.locator ? ` · ${source.locator}` : ""}
                  </span>
                  {source.authority && (
                    <span className="soft-badge soft-badge--ok">
                      正式依据 · {source.authority.revision}
                    </span>
                  )}
                </Space>
              </div>
              {source.excerpt && (
                <blockquote className="editorial-quote">{source.excerpt}</blockquote>
              )}
              {source.description && (
                <Paragraph className="asset-row-desc">{source.description}</Paragraph>
              )}
              {hasStoredFile && (
                <div className="evidence-drawer-actions">
                  <Button type="primary" onClick={() => openSourceFilePreview(source)}>
                    站内预览原文件（自动定位高亮）
                  </Button>
                </div>
              )}
            </div>
          );
        })()}

        {inspectedRef?.kind === "asset" && (() => {
          const asset = referenceIndex?.assets[inspectedRef.id];
          if (!asset) return <Empty description="未找到该需求资产" />;
          return (
            <div className="evidence-drawer-body">
              <Space size={6} wrap>
                <span className="soft-badge soft-badge--accent">{asset.sectionLabel}</span>
                {asset.title && <Text strong>{asset.title}</Text>}
              </Space>
              <Paragraph style={{ whiteSpace: "pre-wrap", lineHeight: 1.75, marginTop: 8 }}>
                <ReferenceText text={asset.description} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
              </Paragraph>
              {asset.extra && asset.extra.length > 0 && (
                <div className="review-decision-block">
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {asset.extra.map((line, idx) => <li key={idx}>{line}</li>)}
                  </ul>
                </div>
              )}
              {asset.sourceRefs.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <Text type="secondary" style={{ display: "block", marginBottom: 6, fontSize: 12 }}>
                    关联原文依据（点击展开摘录）
                  </Text>
                  <Flex gap={6} wrap>
                    {asset.sourceRefs.map((ref) => renderClickableChip(ref, "source", "soft-badge soft-badge--neutral"))}
                  </Flex>
                </div>
              )}
            </div>
          );
        })()}

        {inspectedRef?.kind === "risk" && (() => {
          const risk = riskByIdMap.get(inspectedRef.id);
          if (!risk) return <Empty description="未找到该风险项" />;
          return (
            <div className="evidence-drawer-body">
              <Space size={6} wrap>
                <span className={`soft-badge soft-badge--${priorityTone[risk.priority]}`}>{risk.priority}</span>
                <Text strong>{risk.title}</Text>
              </Space>
              <Paragraph style={{ lineHeight: 1.75, marginTop: 8 }}>
                <ReferenceText text={risk.description} referenceIndex={referenceIndex} riskById={riskByIdMap} onInspect={setInspectedRef} />
              </Paragraph>
              <div style={{ marginTop: 10 }}>
                <Text type="secondary" style={{ display: "block", marginBottom: 6, fontSize: 12 }}>关联需求资产与原文</Text>
                <Flex gap={6} wrap>
                  {risk.trace_refs.map((ref) => renderClickableChip(ref, "asset", "asset-id-chip"))}
                  {risk.source_refs.map((ref) => renderClickableChip(ref, "source", "soft-badge soft-badge--neutral"))}
                </Flex>
              </div>
            </div>
          );
        })()}
      </Drawer>

      {/* Uncovered Baseline Assets Drawer */}
      <Drawer
        title={`当前策略未覆盖的需求资产（${referenceIndex?.uncoveredAssets.length ?? 0}）`}
        width="min(560px, 100vw)"
        open={uncoveredOpen}
        onClose={() => setUncoveredOpen(false)}
      >
        {referenceIndex && referenceIndex.uncoveredAssets.length > 0 ? (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Alert
              type="info"
              showIcon
              message="以下基线资产尚未出现在当前测试场景的 trace_refs 中"
              description="评审时可逐项确认是无需单测的流程/次要条目，还是需要补充测试场景的漏测点。"
            />
            {referenceIndex.uncoveredAssets.map((item) => (
              <div key={item.id} className="review-evidence-item">
                <Flex gap={6} wrap align="center" style={{ marginBottom: 6 }}>
                  {renderClickableChip(item.id, "asset", "asset-id-chip")}
                  <span className="soft-badge soft-badge--neutral">{item.sectionLabel}</span>
                </Flex>
                <Paragraph style={{ marginBottom: 6, fontSize: 13 }}>{item.description}</Paragraph>
                {item.sourceRefs.length > 0 && (
                  <Flex gap={6} wrap>
                    {item.sourceRefs.map((ref) => renderClickableChip(ref, "source", "soft-badge soft-badge--neutral"))}
                  </Flex>
                )}
              </div>
            ))}
          </Space>
        ) : (
          <Empty description="全部基线需求资产均已被当前策略覆盖" />
        )}
      </Drawer>

      <SourceFilePreviewModal
        target={previewTarget}
        allSources={Object.values(referenceIndex?.sources ?? {})}
        onClose={() => setPreviewTarget(undefined)}
      />
    </div>
  );
}
