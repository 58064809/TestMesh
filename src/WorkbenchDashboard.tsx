import {
  ArrowRightOutlined,
  AuditOutlined,
  FileSearchOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { Button, Empty, Flex, Input, Select, Spin, Typography } from "antd";
import { useEffect, useMemo, useState } from "react";
import type { QualityPlanRecord, QualitySnapshot, RequirementBaselineRecord } from "./types";

const { Text } = Typography;

export type DashboardAnalysisItem = {
  id: string;
  summary: string;
  model: string;
  createdAt: string;
  protocol: "current" | "incompatible";
  status: "candidate" | "reviewing" | "baselined";
  traceProvider: string;
  traceProjectName: string;
  traceId: string;
  traceUrl: string;
  projectId: string;
  reviewSummary: {
    total: number;
    pending: number;
    accepted: number;
    rejected: number;
    merged: number;
  };
};

type ExecutionRow = {
  id: string;
  kind: string;
  label: string;
  engine: string;
  projectId: string;
  status: "running" | "passed" | "failed" | "error" | "completed";
  startedAt: string;
  durationMs: number | null;
  passed: number;
  failed: number;
  skipped: number;
  summary: string;
};

type DependencyService = {
  id: string;
  label?: string;
  name?: string;
  status: string;
};

const analysisStatusText: Record<DashboardAnalysisItem["status"], { label: string; tone: "ok" | "warn" | "info" }> = {
  baselined: { label: "已基线", tone: "ok" },
  reviewing: { label: "澄清中", tone: "info" },
  candidate: { label: "AI 分析完成", tone: "warn" },
};

const execStatusText: Record<ExecutionRow["status"], { label: string; tone: "ok" | "danger" | "info" | "warn" }> = {
  passed: { label: "Passed", tone: "ok" },
  completed: { label: "Completed", tone: "ok" },
  running: { label: "Running", tone: "info" },
  failed: { label: "Failed", tone: "danger" },
  error: { label: "Error", tone: "danger" },
};

function formatDuration(ms: number | null): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`;
}

export default function WorkbenchDashboard({
  projectId,
  projectName,
  onNavigate,
  onOpenAnalysis,
  onStartNewAnalysis,
}: {
  projectId: string;
  projectName?: string;
  onNavigate: (page: "chat" | "test-design-v2" | "project-config" | "acceptance" | "executions" | "overview") => void;
  onOpenAnalysis: (item: DashboardAnalysisItem) => void;
  onStartNewAnalysis: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);
  const [analyses, setAnalyses] = useState<DashboardAnalysisItem[]>([]);
  const [analysesTotal, setAnalysesTotal] = useState(0);
  const [baselines, setBaselines] = useState<RequirementBaselineRecord[]>([]);
  const [executions, setExecutions] = useState<ExecutionRow[]>([]);
  const [services, setServices] = useState<DependencyService[]>([]);
  const [gateSnapshot, setGateSnapshot] = useState<QualitySnapshot>();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("");

  useEffect(() => {
    let active = true;
    const analysesQuery = new URLSearchParams({ page: "1", pageSize: "12" });
    if (projectId) analysesQuery.set("projectId", projectId);

    void Promise.all([
      fetch(`/api/analyses?${analysesQuery.toString()}`, { cache: "no-store" }),
      fetch("/api/requirement-baselines", { cache: "no-store" }),
      fetch("/api/executions", { cache: "no-store" }),
      fetch("/api/health/dependencies", { cache: "no-store" }),
      projectId
        ? fetch(`/api/quality-management/plans?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" })
        : Promise.resolve(null),
    ])
      .then(async ([analysesRes, baselinesRes, execRes, depsRes, plansRes]) => {
        if (!active) return;
        if (analysesRes.ok) {
          const body = (await analysesRes.json()) as { items?: DashboardAnalysisItem[]; total?: number };
          if (active) {
            setAnalyses(body.items ?? []);
            setAnalysesTotal(body.total ?? body.items?.length ?? 0);
          }
        }
        if (baselinesRes.ok) {
          const rows = (await baselinesRes.json()) as RequirementBaselineRecord[];
          if (active) setBaselines(rows);
        }
        if (execRes.ok) {
          const rows = (await execRes.json()) as ExecutionRow[];
          if (active) setExecutions(rows);
        }
        if (depsRes.ok) {
          const body = (await depsRes.json()) as { services?: DependencyService[] };
          if (active) setServices(body.services ?? []);
        }
        if (plansRes && plansRes.ok) {
          const plans = (await plansRes.json()) as QualityPlanRecord[];
          const latestPlan = plans[0];
          if (latestPlan) {
            const snapRes = await fetch(`/api/quality-management/plans/${encodeURIComponent(latestPlan.id)}/snapshot`, { cache: "no-store" });
            if (active) {
              setGateSnapshot(snapRes.ok ? (await snapRes.json()) as QualitySnapshot : undefined);
            }
          } else if (active) {
            setGateSnapshot(undefined);
          }
        } else if (active) {
          setGateSnapshot(undefined);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [projectId, refreshTick]);

  const filteredAnalyses = useMemo(() => {
    const q = search.trim().toLowerCase();
    return analyses.filter((item) => {
      if (statusFilter && item.status !== statusFilter) return false;
      if (q && !(item.summary || "").toLowerCase().includes(q) && !item.id.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [analyses, search, statusFilter]);

  const projectExecutions = useMemo(() => {
    if (!projectId) return executions;
    const scoped = executions.filter((item) => item.projectId === projectId);
    return scoped.length > 0 ? scoped : executions;
  }, [executions, projectId]);

  const pendingReviewsTotal = useMemo(
    () => analyses.reduce((sum, item) => sum + (item.reviewSummary?.pending ?? 0), 0),
    [analyses],
  );
  const passedRuns = projectExecutions.filter((item) => item.status === "passed" || item.status === "completed").length;
  const failedRuns = projectExecutions.filter((item) => item.status === "failed" || item.status === "error").length;

  const readyServices = services.filter((s) => s.status === "ready").length;
  const gateStatus = gateSnapshot?.latestGate?.status;

  return (
    <div className="vercel-page">
      {/* Subtle Vercel-style Infrastructure Status Ribbon */}
      {services.length > 0 && (
        <div className="vercel-status-ribbon">
          <div className="vercel-container vercel-status-ribbon-inner">
            <span className="vercel-ribbon-label">运行时依赖栈</span>
            <div className="vercel-ribbon-items">
              {services.map((service) => (
                <span key={service.id} className="vercel-ribbon-chip">
                  <span className={`geist-dot geist-dot--${service.status === "ready" ? "ok" : "warn"}`} />
                  <span>{service.label || service.name || service.id}</span>
                </span>
              ))}
            </div>
            <span className="vercel-ribbon-summary tabular-nums">{readyServices}/{services.length} 就绪</span>
          </div>
        </div>
      )}

      {/* Bold Vercel Page Hero */}
      <div className="vercel-hero-band">
        <div className="vercel-container">
          <Flex justify="space-between" align="center" gap={16} wrap>
            <div>
              <h1 className="vercel-page-title">工作台</h1>
              <Text type="secondary" className="vercel-page-subtitle">
                {projectName ? `当前聚焦项目：${projectName} · 需求基线、测试执行与 OPA 准入实时态势` : "全局 AI 质量工程资产、需求分析与自动化执行态势"}
              </Text>
            </div>
            <Flex gap={10} wrap>
              <Button icon={<ReloadOutlined />} onClick={() => { setLoading(true); setRefreshTick((n) => n + 1); }} loading={loading}>
                刷新数据
              </Button>
              <Button onClick={() => onNavigate("project-config")}>
                质量计划
              </Button>
              <Button type="primary" icon={<PlusOutlined />} onClick={onStartNewAnalysis}>
                新建需求分析
              </Button>
            </Flex>
          </Flex>
        </div>
      </div>

      {/* Main Content Container */}
      <div className="vercel-container vercel-main-stack">
        {/* 4-Column Geist KPI Grid */}
        <div className="geist-kpi-grid">
          <button type="button" className="geist-kpi-cell" onClick={() => onNavigate("chat")}>
            <span className="geist-kpi-label">需求分析资产</span>
            <span className="geist-kpi-value tabular-nums">{analysesTotal}</span>
            <span className="geist-kpi-meta">
              <span className={`geist-dot geist-dot--${pendingReviewsTotal > 0 ? "warn" : "ok"}`} />
              {pendingReviewsTotal > 0 ? `近 ${analyses.length} 份共 ${pendingReviewsTotal} 项待澄清` : "无待澄清项"}
            </span>
          </button>

          <button type="button" className="geist-kpi-cell" onClick={() => onNavigate("chat")}>
            <span className="geist-kpi-label">已冻结需求基线</span>
            <span className="geist-kpi-value tabular-nums">{baselines.length}</span>
            <span className="geist-kpi-meta">
              <span className="geist-dot geist-dot--ok" />
              不可覆盖版本快照
            </span>
          </button>

          <button type="button" className="geist-kpi-cell" onClick={() => onNavigate("executions")}>
            <span className="geist-kpi-label">测试执行 TestRun</span>
            <span className="geist-kpi-value tabular-nums">{projectExecutions.length}</span>
            <span className="geist-kpi-meta">
              <span className={`geist-dot geist-dot--${failedRuns > 0 ? "danger" : "ok"}`} />
              {passedRuns} 通过 · {failedRuns} 失败
            </span>
          </button>

          <button type="button" className="geist-kpi-cell" onClick={() => onNavigate("overview")}>
            <span className="geist-kpi-label">发布准入 (OPA)</span>
            <span className="geist-kpi-value mono-text">
              {gateStatus ? gateStatus.toUpperCase() : "待评估"}
            </span>
            <span className="geist-kpi-meta">
              <span className={`geist-dot geist-dot--${gateStatus === "allow" ? "ok" : gateStatus === "deny" ? "danger" : "warn"}`} />
              {gateSnapshot ? `${gateSnapshot.plan.name} · v${gateSnapshot.plan.version}` : "尚未关联评估计划"}
            </span>
          </button>
        </div>

        {/* Section 1: Recent Requirement Analyses (Vercel Deployments Row List!) */}
        <section className="geist-section">
          <Flex justify="space-between" align="center" gap={12} wrap className="geist-section-toolbar">
            <Flex align="center" gap={10} wrap style={{ flex: "1 1 360px" }}>
              <Input
                allowClear
                prefix={<SearchOutlined />}
                placeholder="筛选需求分析摘要或编号..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ maxWidth: 320 }}
              />
              <Select
                allowClear
                placeholder="全部状态"
                value={statusFilter || undefined}
                onChange={(v) => setStatusFilter(v ?? "")}
                style={{ width: 150 }}
                options={[
                  { value: "candidate", label: "AI 分析完成" },
                  { value: "reviewing", label: "澄清中" },
                  { value: "baselined", label: "已基线" },
                ]}
              />
            </Flex>
            <Button type="text" className="geist-link-btn" onClick={() => onNavigate("chat")}>
              进入需求工作台 <ArrowRightOutlined />
            </Button>
          </Flex>

          <div className="geist-list-frame">
            <div className="geist-list-header">
              <span>最近需求分析</span>
              <span className="tabular-nums">{filteredAnalyses.length} / {analysesTotal}</span>
            </div>
            {loading && analyses.length === 0 ? (
              <div className="geist-list-empty"><Spin /></div>
            ) : filteredAnalyses.length === 0 ? (
              <div className="geist-list-empty">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无符合条件的需求分析记录" />
              </div>
            ) : (
              filteredAnalyses.slice(0, 8).map((item) => {
                const status = analysisStatusText[item.status] ?? { label: item.status, tone: "warn" as const };
                return (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    className="geist-deployment-row"
                    onClick={() => onOpenAnalysis(item)}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpenAnalysis(item); } }}
                  >
                    <div className="geist-row-primary">
                      <div className="geist-row-title">{item.summary || "需求分析报告"}</div>
                      <div className="geist-row-sub mono-text">#{item.id.slice(0, 8)} · {item.protocol === "current" ? "v5 协议" : "历史协议"}</div>
                    </div>
                    <div className="geist-row-status">
                      <span className="geist-status-line">
                        <span className={`geist-dot geist-dot--${status.tone}`} />
                        <span>{status.label}</span>
                      </span>
                      <span className="geist-row-sub tabular-nums">
                        {item.reviewSummary.pending > 0 ? `待澄清 ${item.reviewSummary.pending}` : `已确认 ${item.reviewSummary.accepted}`}
                      </span>
                    </div>
                    <div className="geist-row-meta mono-text">
                      <div>{item.model}</div>
                      <div className="geist-row-sub">问题 {item.reviewSummary.total} 项</div>
                    </div>
                    <div className="geist-row-time tabular-nums">
                      <span>{formatShortTime(item.createdAt)}</span>
                      <ArrowRightOutlined className="geist-row-arrow" />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Section 2: Recent TestRuns (Exact Vercel Deployments style!) */}
        <section className="geist-section">
          <div className="geist-list-frame">
            <div className="geist-list-header">
              <span>最近测试执行 (TestRun)</span>
              <Button type="text" size="small" className="geist-link-btn" onClick={() => onNavigate("executions")}>
                全部执行 <ArrowRightOutlined />
              </Button>
            </div>
            {projectExecutions.length === 0 ? (
              <div className="geist-list-empty">
                <Text type="secondary">当前暂无 TestRun 执行记录；可在 API / Web / AI 应用测试中触发真实执行。</Text>
              </div>
            ) : (
              projectExecutions.slice(0, 5).map((run) => {
                const st = execStatusText[run.status] ?? { label: run.status, tone: "info" as const };
                return (
                  <div
                    key={run.id}
                    role="button"
                    tabIndex={0}
                    className="geist-deployment-row"
                    onClick={() => onNavigate("executions")}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onNavigate("executions"); } }}
                  >
                    <div className="geist-row-primary">
                      <div className="geist-row-title">{run.label || run.summary || run.id}</div>
                      <div className="geist-row-sub mono-text">{run.engine} · {run.kind}</div>
                    </div>
                    <div className="geist-row-status">
                      <span className="geist-status-line">
                        <span className={`geist-dot geist-dot--${st.tone}`} />
                        <span>{st.label}</span>
                      </span>
                      <span className="geist-row-sub tabular-nums">{formatDuration(run.durationMs)}</span>
                    </div>
                    <div className="geist-row-meta tabular-nums">
                      <div>{run.passed} 通过 / {run.failed} 失败</div>
                      <div className="geist-row-sub">{run.skipped > 0 ? `跳过 ${run.skipped}` : "零跳过"}</div>
                    </div>
                    <div className="geist-row-time tabular-nums">
                      <span>{formatShortTime(run.startedAt)}</span>
                      <ArrowRightOutlined className="geist-row-arrow" />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Quick Launch Strip */}
        <div className="geist-quick-grid">
          <button type="button" className="geist-quick-tile" onClick={onStartNewAnalysis}>
            <FileSearchOutlined className="geist-quick-icon" />
            <div>
              <div className="geist-quick-title">发起需求分析</div>
              <div className="geist-quick-desc">上传 PRD、原型图与接口契约，3 次调用产出可追溯报告</div>
            </div>
          </button>
          <button type="button" className="geist-quick-tile" onClick={() => onNavigate("project-config")}>
            <SafetyCertificateOutlined className="geist-quick-icon" />
            <div>
              <div className="geist-quick-title">质量计划与 OPA 准入</div>
              <div className="geist-quick-desc">管理项目知识库、质量目标、策略引擎与发布门禁</div>
            </div>
          </button>
          <button type="button" className="geist-quick-tile" onClick={() => onNavigate("test-design-v2")}>
            <AuditOutlined className="geist-quick-icon" />
            <div>
              <div className="geist-quick-title">测试设计与用例生成</div>
              <div className="geist-quick-desc">基于需求报告或冻结基线，两段式规划策略并 6 路并发生成可执行用例</div>
            </div>
          </button>
          <button type="button" className="geist-quick-tile" onClick={() => onNavigate("executions")}>
            <ThunderboltOutlined className="geist-quick-icon" />
            <div>
              <div className="geist-quick-title">统一执行中心</div>
              <div className="geist-quick-desc">集中查看 API 自动化 v2、Schemathesis 契约与 Playwright 证据</div>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
}
