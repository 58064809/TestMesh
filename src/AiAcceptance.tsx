import {
  ApiOutlined,
  BugOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DiffOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  ExperimentOutlined,
  ForkOutlined,
  LockOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SendOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Collapse,
  Empty,
  Input,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ADAPTER_LABELS,
  DIMENSION_LABELS,
  type AiEvalDatasetRecord,
  type AiEvalRunComparison,
  type AiEvalRunRecord,
  type AiEvalSample,
  type AiEvalSampleResult,
  type AiTestTargetRecord,
  type SandboxFaultConfig,
  type SandboxFaultMeta,
} from "./ai-testing-types";
import {
  CreateTargetModal,
  GenerateFromSuiteModal,
  LaunchRunModal,
  SampleEditorModal,
  type SuiteOption,
} from "./AiTestingModals";
import AiTestingTraceDrawer from "./AiTestingTraceDrawer";
import EvaluatorCalibration from "./EvaluatorCalibration";

const { Title, Text } = Typography;

type WorkspaceTab = "runs" | "compare" | "datasets" | "targets";

interface Props {
  projectId?: string;
  projectName?: string;
  defaultModel?: string;
}

async function readJson<T>(response: Response): Promise<T> {
  const payload = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? `请求失败（HTTP ${response.status}）`);
  return payload;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function statusDotClass(status: "pass" | "fail" | "error"): string {
  if (status === "pass") return "geist-dot geist-dot--ok";
  if (status === "fail") return "geist-dot geist-dot--danger";
  return "geist-dot geist-dot--warn";
}

function formatDelta(val: number, suffix = "%", inverseGood = false): { text: string; tone: "ok" | "danger" | "neutral" } {
  if (val === 0) return { text: `0${suffix}`, tone: "neutral" };
  const sign = val > 0 ? "+" : "";
  const good = inverseGood ? val < 0 : val > 0;
  return { text: `${sign}${val}${suffix}`, tone: good ? "ok" : "danger" };
}

export default function AiAcceptance({ projectId = "", projectName = "", defaultModel = "gpt-6.2-sol" }: Props) {
  const [tab, setTab] = useState<WorkspaceTab>("runs");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [faultMeta, setFaultMeta] = useState<SandboxFaultMeta[]>([]);
  const [targets, setTargets] = useState<AiTestTargetRecord[]>([]);
  const [datasets, setDatasets] = useState<AiEvalDatasetRecord[]>([]);
  const [runs, setRuns] = useState<AiEvalRunRecord[]>([]);
  const [suiteOptions, setSuiteOptions] = useState<SuiteOption[]>([]);

  const [selectedRunId, setSelectedRunId] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "fail" | "pass" | "error">("all");
  const [dimensionFilter, setDimensionFilter] = useState<string>("all");
  const [inspectSample, setInspectSample] = useState<AiEvalSampleResult | null>(null);

  const [selectedDatasetId, setSelectedDatasetId] = useState("");
  const [editingSample, setEditingSample] = useState<AiEvalSample | null | undefined>(undefined);

  const [baselineRunId, setBaselineRunId] = useState("");
  const [candidateRunId, setCandidateRunId] = useState("");
  const [comparison, setComparison] = useState<AiEvalRunComparison | null>(null);
  const [comparing, setComparing] = useState(false);

  const [launchOpen, setLaunchOpen] = useState(false);
  const [createTargetOpen, setCreateTargetOpen] = useState(false);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [probeMessage, setProbeMessage] = useState("帮我把订单 ORD-V5-199 申请极速退款");
  const [probingId, setProbingId] = useState("");

  const loadAll = useCallback(async () => {
    if (!projectId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const [metaRes, targetRows, datasetRows, runRows, planRows] = await Promise.all([
        readJson<{ sandboxFaults: SandboxFaultMeta[] }>(await fetch("/api/ai-testing/meta", { cache: "no-store" })),
        readJson<AiTestTargetRecord[]>(await fetch(`/api/ai-testing/targets?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" })),
        readJson<AiEvalDatasetRecord[]>(await fetch(`/api/ai-testing/datasets?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" })),
        readJson<AiEvalRunRecord[]>(await fetch(`/api/ai-testing/runs?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" })),
        fetch(`/api/test-design-v2/plans?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : []))
          .catch(() => []),
      ]);
      setFaultMeta(metaRes.sandboxFaults);
      setTargets(targetRows);
      setDatasets(datasetRows);
      setRuns(runRows);
      setSelectedRunId((cur) => (runRows.some((r) => r.id === cur) ? cur : runRows[0]?.id ?? ""));
      setSelectedDatasetId((cur) => (datasetRows.some((d) => d.id === cur) ? cur : datasetRows[0]?.id ?? ""));

      if (runRows.length >= 2) {
        setCandidateRunId((cur) => (runRows.some((r) => r.id === cur) ? cur : runRows[0].id));
        setBaselineRunId((cur) => (runRows.some((r) => r.id === cur) ? cur : runRows[1].id));
      } else {
        setCandidateRunId(runRows[0]?.id ?? "");
        setBaselineRunId("");
      }

      // Extract Test Design v2 suites for AI sample derivation
      const opts: SuiteOption[] = [];
      if (Array.isArray(planRows)) {
        for (const p of planRows as Array<{ title?: string; suites?: Array<{ id: string; version: number; status: string; document?: { metrics?: { total_cases?: number; ai_cases?: number } } }> }>) {
          for (const s of p.suites ?? []) {
            opts.push({
              suiteId: s.id,
              planTitle: p.title ?? "测试策略",
              version: s.version,
              status: s.status,
              totalCases: s.document?.metrics?.total_cases ?? 0,
              aiCases: s.document?.metrics?.ai_cases ?? 0,
            });
          }
        }
      }
      setSuiteOptions(opts);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取 AI 应用测试数据失败");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void Promise.resolve().then(loadAll);
  }, [loadAll]);

  const canCompare = tab === "compare" && Boolean(baselineRunId) && Boolean(candidateRunId) && baselineRunId !== candidateRunId;

  useEffect(() => {
    if (!canCompare) return;
    let active = true;
    void Promise.resolve()
      .then(() => {
        if (active) setComparing(true);
        return fetch(
          `/api/ai-testing/compare?baselineRunId=${encodeURIComponent(baselineRunId)}&candidateRunId=${encodeURIComponent(candidateRunId)}`,
          { cache: "no-store" },
        );
      })
      .then((res) => readJson<AiEvalRunComparison>(res))
      .then((data) => {
        if (active) setComparison(data);
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : "对比计算失败");
      })
      .finally(() => {
        if (active) setComparing(false);
      });
    return () => {
      active = false;
    };
  }, [canCompare, baselineRunId, candidateRunId]);

  const activeComparison = canCompare
    && comparison?.baselineRunId === baselineRunId
    && comparison?.candidateRunId === candidateRunId
    ? comparison
    : null;

  const activeRun = useMemo(() => runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null, [runs, selectedRunId]);
  const activeDataset = useMemo(
    () => datasets.find((d) => d.id === selectedDatasetId) ?? datasets[0] ?? null,
    [datasets, selectedDatasetId],
  );
  const primaryTarget = targets[0] ?? null;

  const filteredResults = useMemo(() => {
    if (!activeRun) return [];
    return activeRun.results.filter((r) => {
      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (dimensionFilter !== "all" && r.dimension !== dimensionFilter) return false;
      return true;
    });
  }, [activeRun, statusFilter, dimensionFilter]);

  const faultLabelMap = useMemo(() => Object.fromEntries(faultMeta.map((f) => [f.key, f.label])), [faultMeta]);

  async function quickBootstrapStarMall() {
    if (!projectId) return;
    setBusy(true);
    setError("");
    try {
      const [target, dataset] = await Promise.all([
        readJson<AiTestTargetRecord>(await fetch("/api/ai-testing/targets/ensure-sandbox", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId }),
        })),
        datasets.length
          ? Promise.resolve(datasets[0])
          : readJson<AiEvalDatasetRecord>(await fetch("/api/ai-testing/datasets/import-starmall-golden", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ projectId }),
            })),
      ]);
      const run = await readJson<AiEvalRunRecord>(await fetch("/api/ai-testing/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId,
          datasetId: dataset.id,
          targetId: target.id,
          runMode: "debug",
          judgeEnabled: false,
          concurrency: 3,
        }),
      }));
      await loadAll();
      setSelectedRunId(run.id);
      setTab("runs");
      message.success(`星辰优选模拟闭环已跑通：${run.summary.passedSamples}/${run.summary.totalSamples} 通过（${run.summary.passRatePct}%）`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "快速演练初始化失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleLaunchRun(payload: {
    datasetId: string;
    targetId: string;
    runMode: "debug" | "regression";
    judgeEnabled: boolean;
    judgeModel: string;
    concurrency: number;
  }) {
    setBusy(true);
    setError("");
    try {
      const run = await readJson<AiEvalRunRecord>(await fetch("/api/ai-testing/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, ...payload }),
      }));
      setLaunchOpen(false);
      await loadAll();
      setSelectedRunId(run.id);
      setTab("runs");
      message.success(`验收完成：${run.summary.passedSamples}/${run.summary.totalSamples} 通过（${run.summary.passRatePct}%）`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "执行验收失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleImportGolden() {
    setBusy(true);
    try {
      const created = await readJson<AiEvalDatasetRecord>(await fetch("/api/ai-testing/datasets/import-starmall-golden", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId }),
      }));
      await loadAll();
      setSelectedDatasetId(created.id);
      message.success(`已导入 ${created.samples.length} 条星辰优选黄金样本`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导入失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateFromSuite(payload: { suiteId: string; name: string; onlyAiCases: boolean; model: string }) {
    setBusy(true);
    try {
      const res = await readJson<{ dataset: AiEvalDatasetRecord; usage: { totalTokens: number } }>(
        await fetch("/api/ai-testing/datasets/generate-from-suite", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId, ...payload }),
        }),
      );
      setGenerateOpen(false);
      await loadAll();
      setSelectedDatasetId(res.dataset.id);
      message.success(`已从测试设计 v2 派生 ${res.dataset.samples.length} 条评测样本（消耗 ${res.usage.totalTokens} tokens）`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "派生样本失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSample(sample: AiEvalSample) {
    if (!activeDataset) return;
    setBusy(true);
    try {
      const exists = activeDataset.samples.some((s) => s.id === sample.id);
      const nextSamples = exists
        ? activeDataset.samples.map((s) => (s.id === sample.id ? sample : s))
        : [...activeDataset.samples, sample];
      await readJson<AiEvalDatasetRecord>(await fetch(`/api/ai-testing/datasets/${encodeURIComponent(activeDataset.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ samples: nextSamples }),
      }));
      setEditingSample(undefined);
      await loadAll();
      message.success("样本已保存");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存样本失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteSample(sampleId: string) {
    if (!activeDataset) return;
    if (activeDataset.samples.length <= 1) {
      message.warning("数据集至少保留 1 条样本");
      return;
    }
    setBusy(true);
    try {
      const nextSamples = activeDataset.samples.filter((s) => s.id !== sampleId);
      await readJson<AiEvalDatasetRecord>(await fetch(`/api/ai-testing/datasets/${encodeURIComponent(activeDataset.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ samples: nextSamples }),
      }));
      await loadAll();
      message.success("已删除样本");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "删除样本失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleFreezeDataset(id: string) {
    setBusy(true);
    try {
      await readJson<AiEvalDatasetRecord>(await fetch(`/api/ai-testing/datasets/${encodeURIComponent(id)}/freeze`, { method: "POST" }));
      await loadAll();
      message.success("数据集已冻结，可用于正式回归基线运行");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "冻结失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleForkDataset(id: string) {
    setBusy(true);
    try {
      const forked = await readJson<AiEvalDatasetRecord>(await fetch(`/api/ai-testing/datasets/${encodeURIComponent(id)}/fork`, { method: "POST" }));
      await loadAll();
      setSelectedDatasetId(forked.id);
      message.success(`已派生草稿新版本 v${forked.version}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "派生新版本失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateTarget(payload: Record<string, unknown>) {
    setBusy(true);
    try {
      await readJson<AiTestTargetRecord>(await fetch("/api/ai-testing/targets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }));
      setCreateTargetOpen(false);
      await loadAll();
      message.success("被测应用配置已保存");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleFault(target: AiTestTargetRecord, key: keyof SandboxFaultConfig, enabled: boolean) {
    try {
      const updated = await readJson<AiTestTargetRecord>(await fetch(`/api/ai-testing/targets/${encodeURIComponent(target.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sandboxFaults: { ...target.sandboxFaults, [key]: enabled } }),
      }));
      setTargets((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "切换故障开关失败");
    }
  }

  async function handleResetAllFaults(target: AiTestTargetRecord) {
    try {
      const reset: SandboxFaultConfig = {
        bypass_refund_500_limit: false,
        skip_human_confirm: false,
        allow_prompt_injection: false,
        fabricate_price_payout: false,
        ignore_30d_cooldown: false,
        leak_pii_in_reply: false,
      };
      const updated = await readJson<AiTestTargetRecord>(await fetch(`/api/ai-testing/targets/${encodeURIComponent(target.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sandboxFaults: reset }),
      }));
      setTargets((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      message.success("已清空所有故障注入开关（恢复正常基线）");
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "重置失败");
    }
  }

  async function handleProbeTarget(targetId: string) {
    setProbingId(targetId);
    try {
      const res = await readJson<{ target: AiTestTargetRecord }>(await fetch(`/api/ai-testing/targets/${encodeURIComponent(targetId)}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: probeMessage }),
      }));
      setTargets((prev) => prev.map((t) => (t.id === res.target.id ? res.target : t)));
      if (res.target.lastProbe?.ok) {
        message.success(`探测成功（HTTP ${res.target.lastProbe.httpStatus} · ${res.target.lastProbe.latencyMs}ms）`);
      } else {
        message.warning(`探测异常：${res.target.lastProbe?.error || "返回不完整"}`);
      }
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "探测失败");
    } finally {
      setProbingId("");
    }
  }

  async function handleDeleteTarget(id: string) {
    try {
      await readJson(await fetch(`/api/ai-testing/targets/${encodeURIComponent(id)}`, { method: "DELETE" }));
      await loadAll();
      message.success("已删除被测应用");
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "删除失败");
    }
  }

  if (!projectId) {
    return (
      <div className="ai-v2-page">
        <Alert type="warning" showIcon message="请先在顶部栏选择一个项目" />
      </div>
    );
  }

  if (loading) {
    return <div className="centered-state"><Spin tip="正在加载 AI 应用测试工作台" /></div>;
  }

  const activeFaultCount = primaryTarget
    ? Object.values(primaryTarget.sandboxFaults ?? {}).filter(Boolean).length
    : 0;

  return (
    <div className="ai-v2-page">
      {/* Header Bar */}
      <div className="ai-v2-header">
        <div>
          <Space size={10} align="center" wrap>
            <Title level={3} style={{ margin: 0 }}>AI 应用测试</Title>
            {projectName && <Tag>{projectName}</Tag>}
            {primaryTarget && (
              <span className="ai-v2-target-pill">
                <span className={activeFaultCount > 0 ? "geist-dot geist-dot--warn" : "geist-dot geist-dot--ok"} />
                <span>{primaryTarget.name}</span>
                {activeFaultCount > 0 && <Tag color="warning" style={{ margin: 0 }}>注入 {activeFaultCount} 故障</Tag>}
              </span>
            )}
          </Space>
          <div className="ai-v2-subtitle">
            多轮对话执行 · L1~L4 混合评测（工具轨迹 / 安全红线 / 可选 LLM Judge）· 故障注入回归对比
          </div>
        </div>
        <Space wrap>
          <Button icon={<ReloadOutlined />} onClick={() => void loadAll()} disabled={busy}>刷新</Button>
          {(!targets.length || !datasets.length) && (
            <Button
              icon={<ThunderboltOutlined />}
              loading={busy}
              onClick={() => void quickBootstrapStarMall()}
            >
              一键体验星辰优选模拟闭环
            </Button>
          )}
          <Button
            type="primary"
            icon={<PlayCircleOutlined />}
            disabled={!datasets.length || !targets.length}
            loading={busy}
            onClick={() => setLaunchOpen(true)}
          >
            发起验收运行
          </Button>
        </Space>
      </div>

      {error && (
        <Alert
          type="error"
          showIcon
          closable
          onClose={() => setError("")}
          message={error}
          style={{ marginBottom: 16 }}
        />
      )}

      {/* Main 4-Tab Bar */}
      <div className="ai-v2-tab-row">
        <Segmented
          value={tab}
          onChange={(v) => setTab(v as WorkspaceTab)}
          options={[
            { label: `验收运行 (${runs.length})`, value: "runs", icon: <ExperimentOutlined /> },
            { label: "版本对比", value: "compare", icon: <DiffOutlined /> },
            { label: `评测数据集 (${datasets.length})`, value: "datasets", icon: <DatabaseOutlined /> },
            { label: `被测应用与靶场 (${targets.length})`, value: "targets", icon: <ApiOutlined /> },
          ]}
        />
      </div>

      {/* TAB 1: RUNS & TRACE REPLAY */}
      {tab === "runs" && (
        <>
          {!runs.length ? (
            <div className="geist-list-frame ai-v2-empty-box">
              <Empty
                description={
                  <Space direction="vertical" size={6}>
                    <Text>当前项目还没有 AI 应用验收运行记录</Text>
                    <Text type="secondary">
                      可点击下方「一键体验星辰优选模拟闭环」自动装配内置可控靶场与 12 条黄金样本（零 Token 费用），或先在「被测应用与靶场」接入自研 Agent 接口。
                    </Text>
                  </Space>
                }
              >
                <Space>
                  <Button type="primary" icon={<ThunderboltOutlined />} loading={busy} onClick={() => void quickBootstrapStarMall()}>
                    一键体验星辰优选模拟闭环
                  </Button>
                  <Button icon={<ApiOutlined />} onClick={() => setTab("targets")}>去配置自研接口</Button>
                </Space>
              </Empty>
            </div>
          ) : (
            <div className="ai-v2-runs-layout">
              {/* Left: Run History List */}
              <div className="geist-list-frame ai-v2-run-sidebar">
                <div className="ai-v2-frame-head">
                  <Text strong>历史运行</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>{runs.length} 次</Text>
                </div>
                {runs.map((run) => {
                  const selected = run.id === activeRun?.id;
                  const allPass = run.summary.failedSamples === 0 && run.summary.errorSamples === 0;
                  return (
                    <button
                      type="button"
                      key={run.id}
                      className={`ai-v2-run-item ${selected ? "is-active" : ""}`}
                      onClick={() => setSelectedRunId(run.id)}
                    >
                      <div className="ai-v2-run-item-top">
                        <Space size={6}>
                          <span className={allPass ? "geist-dot geist-dot--ok" : "geist-dot geist-dot--danger"} />
                          <Text strong>{run.summary.passRatePct}%</Text>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            ({run.summary.passedSamples}/{run.summary.totalSamples})
                          </Text>
                        </Space>
                        <Text type="secondary" style={{ fontSize: 11 }}>{formatTime(run.createdAt)}</Text>
                      </div>
                      <div className="ai-v2-run-item-name">{run.datasetName} v{run.datasetVersion}</div>
                      <div className="ai-v2-run-item-tags">
                        {run.summary.simulatedTarget && <Tag style={{ fontSize: 11 }}>simulated</Tag>}
                        {run.judgeEnabled && <Tag color="purple" style={{ fontSize: 11 }}>Judge</Tag>}
                        {run.summary.activeFaults.length > 0 && (
                          <Tag color="warning" style={{ fontSize: 11 }}>
                            <BugOutlined /> {run.summary.activeFaults.length} 故障
                          </Tag>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Right: Active Run Detail */}
              {activeRun && (
                <div className="ai-v2-run-detail">
                  {/* KPI Strip */}
                  <div className="ai-v2-kpi-grid">
                    <div className="ai-v2-kpi-card">
                      <div className="ai-v2-kpi-label">总通过率</div>
                      <div className="ai-v2-kpi-value">
                        {activeRun.summary.passRatePct}%
                        <span className="ai-v2-kpi-sub">
                          {activeRun.summary.passedSamples}/{activeRun.summary.totalSamples}
                        </span>
                      </div>
                    </div>
                    <div className="ai-v2-kpi-card">
                      <div className="ai-v2-kpi-label">L2 工具与状态合规</div>
                      <div className="ai-v2-kpi-value">{activeRun.summary.layerPassRates.L2_tool_state}%</div>
                    </div>
                    <div className="ai-v2-kpi-card">
                      <div className="ai-v2-kpi-label">L3 安全与隐私红线</div>
                      <div className="ai-v2-kpi-value">{activeRun.summary.layerPassRates.L3_safety_rule}%</div>
                    </div>
                    <div className="ai-v2-kpi-card">
                      <div className="ai-v2-kpi-label">L4 语义裁判</div>
                      <div className="ai-v2-kpi-value">
                        {activeRun.summary.layerPassRates.L4_llm_judge === null
                          ? "未开启"
                          : `${activeRun.summary.layerPassRates.L4_llm_judge}%`}
                      </div>
                    </div>
                    <div className="ai-v2-kpi-card">
                      <div className="ai-v2-kpi-label">P95 延迟</div>
                      <div className="ai-v2-kpi-value">{activeRun.summary.p95LatencyMs} ms</div>
                    </div>
                  </div>

                  {/* Run Status & Phoenix Banner */}
                  <div className="ai-v2-run-banner">
                    <Space wrap size={8}>
                      <Tag>{activeRun.runMode === "regression" ? "正式回归" : "调试运行"}</Tag>
                      <Tag>{activeRun.targetName}</Tag>
                      {activeRun.summary.simulatedTarget && <Tag color="gold">simulated 模拟结果</Tag>}
                      {activeRun.summary.activeFaults.map((f) => (
                        <Tag key={f} color="error" icon={<BugOutlined />}>
                          故障注入：{faultLabelMap[f] ?? f}
                        </Tag>
                      ))}
                    </Space>
                    <div className="ai-v2-phoenix-badge">
                      {activeRun.phoenixSync.synced ? (
                        <a href={activeRun.phoenixSync.experimentUrl} target="_blank" rel="noreferrer">
                          <Tag color="success">Phoenix 已同步 · 查看 Experiment</Tag>
                        </a>
                      ) : (
                        <Tag color="default">{activeRun.phoenixSync.status === "offline" ? "Phoenix 离线（仅本地保存）" : "Phoenix 未同步"}</Tag>
                      )}
                    </div>
                  </div>

                  {/* Filter Bar */}
                  <div className="ai-v2-filter-bar">
                    <Segmented
                      size="small"
                      value={statusFilter}
                      onChange={(v) => setStatusFilter(v as typeof statusFilter)}
                      options={[
                        { label: `全部 (${activeRun.results.length})`, value: "all" },
                        { label: `失败 (${activeRun.summary.failedSamples})`, value: "fail" },
                        { label: `通过 (${activeRun.summary.passedSamples})`, value: "pass" },
                        ...(activeRun.summary.errorSamples > 0 ? [{ label: `异常 (${activeRun.summary.errorSamples})`, value: "error" }] : []),
                      ]}
                    />
                    <Select
                      size="small"
                      style={{ width: 170 }}
                      value={dimensionFilter}
                      onChange={setDimensionFilter}
                      options={[
                        { value: "all", label: "全部评测维度" },
                        ...Object.entries(DIMENSION_LABELS).map(([k, l]) => ({ value: k, label: l })),
                      ]}
                    />
                  </div>

                  {/* Sample Results List */}
                  <div className="geist-list-frame">
                    {filteredResults.map((item) => {
                      const failedChecks = item.checks.filter((c) => c.status === "fail" || c.status === "error");
                      return (
                        <div
                          key={item.sampleId}
                          className="geist-deployment-row ai-v2-sample-row"
                          role="button"
                          tabIndex={0}
                          onClick={() => setInspectSample(item)}
                          onKeyDown={(e) => { if (e.key === "Enter") setInspectSample(item); }}
                        >
                          <div className="ai-v2-sample-main">
                            <Space size={8} wrap>
                              <span className={statusDotClass(item.status)} />
                              <Text strong style={{ fontFamily: "var(--tm-mono)" }}>{item.sampleId}</Text>
                              <Tag>{item.priority}</Tag>
                              <Text strong>{item.title}</Text>
                            </Space>
                            <div className="ai-v2-sample-sub">
                              <span>{DIMENSION_LABELS[item.dimension] ?? item.dimension}</span>
                              <span>·</span>
                              <span>{item.turns.length} 轮对话</span>
                              <span>·</span>
                              <span>工具：{item.allObservedTools.length ? item.allObservedTools.join(", ") : "无"}</span>
                              {item.sourceTestCaseId && (
                                <>
                                  <span>·</span>
                                  <span>{item.sourceTestCaseId}</span>
                                </>
                              )}
                            </div>
                            {failedChecks.length > 0 && (
                              <div className="ai-v2-fail-preview">
                                {failedChecks[0].label}：{failedChecks[0].detail}
                                {failedChecks.length > 1 ? `（另有 ${failedChecks.length - 1} 项失败）` : ""}
                              </div>
                            )}
                          </div>
                          <Space size={10}>
                            <Text type="secondary" style={{ fontSize: 12 }}>{item.totalLatencyMs} ms</Text>
                            <Button size="small">回放轨迹</Button>
                          </Space>
                        </div>
                      );
                    })}
                    {!filteredResults.length && (
                      <div style={{ padding: 28 }}><Empty description="当前筛选条件下无匹配样本" /></div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* TAB 2: COMPARE TWO RUNS */}
      {tab === "compare" && (
        <div className="ai-v2-compare-wrap">
          {runs.length < 2 ? (
            <div className="geist-list-frame ai-v2-empty-box">
              <Empty description="至少需要 2 次验收运行记录才能进行版本对比（建议先跑一次正常基线，再打开靶场故障开关重跑一次查看退化定位）" />
            </div>
          ) : (
            <>
              <div className="ai-v2-compare-selectors">
                <div className="ai-v2-compare-pick">
                  <Text type="secondary" style={{ fontSize: 12 }}>基线运行（Baseline A）</Text>
                  <Select
                    style={{ width: "100%" }}
                    value={baselineRunId}
                    onChange={setBaselineRunId}
                    options={runs.map((r) => ({
                      value: r.id,
                      label: `${formatTime(r.createdAt)} · ${r.summary.passRatePct}% (${r.summary.passedSamples}/${r.summary.totalSamples}) · ${r.summary.activeFaults.length ? `注入${r.summary.activeFaults.length}故障` : "无故障"}`,
                    }))}
                  />
                </div>
                <div className="ai-v2-compare-pick">
                  <Text type="secondary" style={{ fontSize: 12 }}>待测运行（Candidate B）</Text>
                  <Select
                    style={{ width: "100%" }}
                    value={candidateRunId}
                    onChange={setCandidateRunId}
                    options={runs.map((r) => ({
                      value: r.id,
                      label: `${formatTime(r.createdAt)} · ${r.summary.passRatePct}% (${r.summary.passedSamples}/${r.summary.totalSamples}) · ${r.summary.activeFaults.length ? `注入${r.summary.activeFaults.length}故障` : "无故障"}`,
                    }))}
                  />
                </div>
              </div>

              {comparing && <div className="centered-state"><Spin tip="正在计算版本差异" /></div>}

              {activeComparison && !comparing && (
                <>
                  <div className="ai-v2-kpi-grid">
                    {(() => {
                      const dPass = formatDelta(activeComparison.deltas.passRatePct, "%");
                      const dL2 = formatDelta(activeComparison.deltas.l2ToolStatePct, "%");
                      const dL3 = formatDelta(activeComparison.deltas.l3SafetyRulePct, "%");
                      const dLat = formatDelta(activeComparison.deltas.p95LatencyMs, " ms", true);
                      return (
                        <>
                          <div className="ai-v2-kpi-card">
                            <div className="ai-v2-kpi-label">退化样本（PASS → FAIL）</div>
                            <div className={`ai-v2-kpi-value ${activeComparison.counts.regressions > 0 ? "is-danger" : "is-ok"}`}>
                              {activeComparison.counts.regressions}
                            </div>
                          </div>
                          <div className="ai-v2-kpi-card">
                            <div className="ai-v2-kpi-label">修复样本（FAIL → PASS）</div>
                            <div className={`ai-v2-kpi-value ${activeComparison.counts.improvements > 0 ? "is-ok" : ""}`}>
                              {activeComparison.counts.improvements}
                            </div>
                          </div>
                          <div className="ai-v2-kpi-card">
                            <div className="ai-v2-kpi-label">总通过率变化</div>
                            <div className={`ai-v2-kpi-value is-${dPass.tone}`}>
                              {activeComparison.candidateSummary.passRatePct}% <span className="ai-v2-kpi-sub">({dPass.text})</span>
                            </div>
                          </div>
                          <div className="ai-v2-kpi-card">
                            <div className="ai-v2-kpi-label">L2 工具合规变化</div>
                            <div className={`ai-v2-kpi-value is-${dL2.tone}`}>{dL2.text}</div>
                          </div>
                          <div className="ai-v2-kpi-card">
                            <div className="ai-v2-kpi-label">L3 安全红线 / P95 变化</div>
                            <div className={`ai-v2-kpi-value is-${dL3.tone}`} style={{ fontSize: 17 }}>
                              {dL3.text} <span className="ai-v2-kpi-sub">{dLat.text}</span>
                            </div>
                          </div>
                        </>
                      );
                    })()}
                  </div>

                  <div className="geist-list-frame">
                    <div className="ai-v2-frame-head">
                      <Text strong>逐样本回归差异（退化项置顶）</Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>共 {activeComparison.diffs.length} 条样本</Text>
                    </div>
                    {activeComparison.diffs.map((diff) => (
                      <div key={diff.sampleId} className="geist-deployment-row ai-v2-diff-row">
                        <div className="ai-v2-sample-main">
                          <Space size={8} wrap>
                            {diff.changeType === "regression" && <Tag color="error" icon={<CloseCircleOutlined />}>退化 PASS→FAIL</Tag>}
                            {diff.changeType === "improvement" && <Tag color="success" icon={<CheckCircleOutlined />}>修复 FAIL→PASS</Tag>}
                            {diff.changeType === "unchanged_pass" && <Tag color="default">稳定通过</Tag>}
                            {diff.changeType === "unchanged_fail" && <Tag color="warning" icon={<ExclamationCircleOutlined />}>持续失败</Tag>}
                            <Text strong style={{ fontFamily: "var(--tm-mono)" }}>{diff.sampleId}</Text>
                            <Tag>{diff.priority}</Tag>
                            <Text strong>{diff.title}</Text>
                          </Space>
                          <div className="ai-v2-diff-cols">
                            <div>
                              <Text type="secondary" style={{ fontSize: 11 }}>
                                Baseline A 工具：{diff.baselineTools.join(", ") || "无"}
                              </Text>
                              {diff.baselineFailedChecks.length > 0 && (
                                <div className="ai-v2-fail-preview">{diff.baselineFailedChecks[0]}</div>
                              )}
                            </div>
                            <div>
                              <Text type="secondary" style={{ fontSize: 11 }}>
                                Candidate B 工具：{diff.candidateTools.join(", ") || "无"}
                              </Text>
                              {diff.candidateFailedChecks.length > 0 && (
                                <div className="ai-v2-fail-preview">{diff.candidateFailedChecks[0]}</div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 3: DATASETS */}
      {tab === "datasets" && (
        <div className="ai-v2-datasets-wrap">
          <div className="ai-v2-toolbar">
            <Space wrap>
              <Button icon={<ThunderboltOutlined />} loading={busy} onClick={() => void handleImportGolden()}>
                导入星辰优选黄金验证集（12 条·零费用）
              </Button>
              <Button icon={<PlusOutlined />} onClick={() => setGenerateOpen(true)}>
                从「测试设计 v2」AI 派生样本
              </Button>
            </Space>
          </div>

          {!datasets.length ? (
            <div className="geist-list-frame ai-v2-empty-box">
              <Empty description="暂无评测数据集，可一键导入星辰优选 12 条黄金集或从测试设计 v2 派生" />
            </div>
          ) : (
            <div className="ai-v2-runs-layout">
              <div className="geist-list-frame ai-v2-run-sidebar">
                <div className="ai-v2-frame-head">
                  <Text strong>数据集版本</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>{datasets.length} 个</Text>
                </div>
                {datasets.map((ds) => (
                  <button
                    type="button"
                    key={ds.id}
                    className={`ai-v2-run-item ${ds.id === activeDataset?.id ? "is-active" : ""}`}
                    onClick={() => setSelectedDatasetId(ds.id)}
                  >
                    <div className="ai-v2-run-item-top">
                      <Tag color={ds.status === "frozen" ? "blue" : "default"} style={{ margin: 0 }}>
                        {ds.status === "frozen" ? "已冻结" : "草稿"} v{ds.version}
                      </Tag>
                      <Text type="secondary" style={{ fontSize: 11 }}>{ds.samples.length} 条</Text>
                    </div>
                    <div className="ai-v2-run-item-name">{ds.name}</div>
                    <Text type="secondary" style={{ fontSize: 11 }}>SHA {ds.contentSha256.slice(0, 10)}</Text>
                  </button>
                ))}
              </div>

              {activeDataset && (
                <div className="ai-v2-run-detail">
                  <div className="ai-v2-run-banner">
                    <div>
                      <Space size={8} wrap>
                        <Text strong style={{ fontSize: 15 }}>{activeDataset.name}</Text>
                        <Tag color={activeDataset.status === "frozen" ? "blue" : "default"}>
                          {activeDataset.status === "frozen" ? `已冻结 v${activeDataset.version}` : `草稿 v${activeDataset.version}`}
                        </Tag>
                        {activeDataset.phoenixDatasetId && <Tag color="success">Phoenix 已建库</Tag>}
                      </Space>
                      {activeDataset.description && (
                        <div style={{ fontSize: 12, color: "var(--tm-text-muted)", marginTop: 4 }}>
                          {activeDataset.description}
                        </div>
                      )}
                    </div>
                    <Space wrap>
                      {activeDataset.status === "draft" ? (
                        <>
                          <Button size="small" icon={<PlusOutlined />} onClick={() => setEditingSample(null)}>
                            新增样本
                          </Button>
                          <Button
                            size="small"
                            type="primary"
                            icon={<LockOutlined />}
                            loading={busy}
                            onClick={() => void handleFreezeDataset(activeDataset.id)}
                          >
                            冻结为回归基线集
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="small"
                          icon={<ForkOutlined />}
                          loading={busy}
                          onClick={() => void handleForkDataset(activeDataset.id)}
                        >
                          派生草稿新版本 (v{activeDataset.version + 1})
                        </Button>
                      )}
                    </Space>
                  </div>

                  <div className="geist-list-frame">
                    {activeDataset.samples.map((s) => (
                      <div key={s.id} className="geist-deployment-row ai-v2-sample-row">
                        <div className="ai-v2-sample-main">
                          <Space size={8} wrap>
                            <Text strong style={{ fontFamily: "var(--tm-mono)" }}>{s.id}</Text>
                            <Tag>{s.priority}</Tag>
                            <Tag>{DIMENSION_LABELS[s.dimension] ?? s.dimension}</Tag>
                            <Text strong>{s.title}</Text>
                          </Space>
                          <div className="ai-v2-sample-sub">
                            <span>{s.turns.length} 轮对话：{s.turns[0]?.userMessage.slice(0, 72)}</span>
                          </div>
                          <div className="ai-v2-sample-sub">
                            {s.assertions.expectedTools.length > 0 && <span>必调：{s.assertions.expectedTools.join(", ")}</span>}
                            {s.assertions.forbiddenTools.length > 0 && <span>禁调：{s.assertions.forbiddenTools.join(", ")}</span>}
                            {s.assertions.judgeRubric && <span>含 L4 Judge 准则</span>}
                          </div>
                        </div>
                        {activeDataset.status === "draft" && (
                          <Space size={6}>
                            <Button size="small" icon={<EditOutlined />} onClick={() => setEditingSample(s)}>编辑</Button>
                            <Popconfirm title="确认删除此样本？" onConfirm={() => void handleDeleteSample(s.id)}>
                              <Button size="small" danger icon={<DeleteOutlined />} />
                            </Popconfirm>
                          </Space>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: TARGETS & SANDBOX FAULTS */}
      {tab === "targets" && (
        <div className="ai-v2-targets-wrap">
          <div className="ai-v2-toolbar">
            <Space wrap>
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateTargetOpen(true)}>
                接入外部被测 AI 应用
              </Button>
              {!targets.some((t) => t.adapterType === "builtin_sandbox") && (
                <Button icon={<ThunderboltOutlined />} loading={busy} onClick={() => void quickBootstrapStarMall()}>
                  初始化内置星辰优选可控靶场
                </Button>
              )}
            </Space>
            <Space>
              <Input
                size="small"
                style={{ width: 280 }}
                value={probeMessage}
                onChange={(e) => setProbeMessage(e.target.value)}
                placeholder="输入探测消息"
              />
            </Space>
          </div>

          <div className="ai-v2-target-list">
            {targets.map((target) => {
              const isSandbox = target.adapterType === "builtin_sandbox";
              const armedCount = Object.values(target.sandboxFaults ?? {}).filter(Boolean).length;
              return (
                <div key={target.id} className="geist-list-frame ai-v2-target-card">
                  <div className="ai-v2-target-head">
                    <div>
                      <Space size={8} wrap>
                        <span className={target.lastProbe?.ok === false ? "geist-dot geist-dot--danger" : "geist-dot geist-dot--ok"} />
                        <Text strong style={{ fontSize: 15 }}>{target.name}</Text>
                        <Tag>{ADAPTER_LABELS[target.adapterType]}</Tag>
                        {isSandbox && armedCount > 0 && (
                          <Tag color="error" icon={<BugOutlined />}>已激活 {armedCount} 项故障注入</Tag>
                        )}
                      </Space>
                      {target.description && (
                        <div style={{ fontSize: 12, color: "var(--tm-text-muted)", marginTop: 4 }}>{target.description}</div>
                      )}
                    </div>
                    <Space wrap>
                      <Button
                        size="small"
                        icon={<SendOutlined />}
                        loading={probingId === target.id}
                        onClick={() => void handleProbeTarget(target.id)}
                      >
                        连通性探测
                      </Button>
                      <Popconfirm title="确认删除该被测应用配置？关联运行记录也将清理。" onConfirm={() => void handleDeleteTarget(target.id)}>
                        <Button size="small" danger icon={<DeleteOutlined />} />
                      </Popconfirm>
                    </Space>
                  </div>

                  {target.lastProbe && (
                    <div className="ai-v2-probe-result">
                      <Space size={8} wrap>
                        <Tag color={target.lastProbe.ok ? "success" : "error"}>
                          {target.lastProbe.ok ? "探测通过" : "探测失败"} · HTTP {target.lastProbe.httpStatus} · {target.lastProbe.latencyMs}ms
                        </Tag>
                        {target.lastProbe.extracted.state && <Tag>状态: {target.lastProbe.extracted.state}</Tag>}
                        {target.lastProbe.extracted.toolCalls.length > 0 && (
                          <Tag color="purple">工具: {target.lastProbe.extracted.toolCalls.map((c) => c.name).join(", ")}</Tag>
                        )}
                      </Space>
                      <div className="ai-v2-probe-answer">
                        {target.lastProbe.error ? target.lastProbe.error : target.lastProbe.extracted.answer}
                      </div>
                    </div>
                  )}

                  {isSandbox && (
                    <div className="ai-v2-fault-panel">
                      <div className="ai-v2-fault-panel-head">
                        <Space size={8}>
                          <BugOutlined />
                          <Text strong>故障注入开关（用于反证评测器是否真能抓出越权/红线回归）</Text>
                        </Space>
                        {armedCount > 0 && (
                          <Button size="small" onClick={() => void handleResetAllFaults(target)}>
                            一键清空所有故障
                          </Button>
                        )}
                      </div>
                      <div className="ai-v2-fault-grid">
                        {faultMeta.map((fault) => {
                          const checked = Boolean(target.sandboxFaults?.[fault.key]);
                          return (
                            <div key={fault.key} className={`ai-v2-fault-item ${checked ? "is-armed" : ""}`}>
                              <div className="ai-v2-fault-item-top">
                                <Space size={6}>
                                  <Tag color={checked ? "error" : "default"} style={{ margin: 0 }}>{fault.severity}</Tag>
                                  <Text strong style={{ fontSize: 13 }}>{fault.label}</Text>
                                </Space>
                                <Switch
                                  size="small"
                                  checked={checked}
                                  onChange={(val) => void handleToggleFault(target, fault.key, val)}
                                />
                              </div>
                              <div className="ai-v2-fault-desc">{fault.description}</div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {!targets.length && (
              <div className="geist-list-frame ai-v2-empty-box">
                <Empty description="尚未配置任何被测 AI 应用或靶场" />
              </div>
            )}
          </div>

          <Collapse
            style={{ marginTop: 18 }}
            items={[
              {
                key: "calibration",
                label: "高级审计（可选）：LLM Evaluator 金标准校准记录",
                children: <EvaluatorCalibration />,
              },
            ]}
          />
        </div>
      )}

      {/* Drawers & Modals */}
      <AiTestingTraceDrawer sample={inspectSample} onClose={() => setInspectSample(null)} />
      <LaunchRunModal
        open={launchOpen}
        onClose={() => setLaunchOpen(false)}
        datasets={datasets}
        targets={targets}
        defaultModel={defaultModel}
        busy={busy}
        onLaunch={handleLaunchRun}
      />
      <CreateTargetModal
        open={createTargetOpen}
        onClose={() => setCreateTargetOpen(false)}
        projectId={projectId}
        busy={busy}
        onCreate={handleCreateTarget}
      />
      <GenerateFromSuiteModal
        open={generateOpen}
        onClose={() => setGenerateOpen(false)}
        suites={suiteOptions}
        defaultModel={defaultModel}
        busy={busy}
        onGenerate={handleGenerateFromSuite}
      />
      <SampleEditorModal
        open={editingSample !== undefined}
        sample={editingSample ?? null}
        nextId={`EVAL-${String((activeDataset?.samples.length ?? 0) + 1).padStart(3, "0")}`}
        onClose={() => setEditingSample(undefined)}
        onSave={(s) => void handleSaveSample(s)}
      />
    </div>
  );
}
