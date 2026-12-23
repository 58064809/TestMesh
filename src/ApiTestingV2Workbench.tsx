import { ReloadOutlined } from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Empty,
  Flex,
  Progress,
  Space,
  Spin,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectEnvironmentRecord, ProjectRecord } from "./types";
import ApiLibraryTab from "./api-testing-v2/ApiLibraryTab";
import ContractExploreTab from "./api-testing-v2/ContractExploreTab";
import DatasetsTab from "./api-testing-v2/DatasetsTab";
import TestCaseTab from "./api-testing-v2/TestCaseTab";
import TestSuiteTab from "./api-testing-v2/TestSuiteTab";
import {
  JOB_KIND_LABELS,
  apiV2Fetch,
  type ApiV2ContractRunRecord,
  type ApiV2DatasetRecord,
  type ApiV2EndpointRecord,
  type ApiV2JobRecord,
  type ApiV2ScenarioRecord,
  type ApiV2SpecRecord,
  type ApiV2SuiteRecord,
  type ApiV2SuiteRunRecord,
  type ApprovedV2SuiteOption,
} from "./api-testing-v2/types";

const { Text } = Typography;

type ApiV2TabKey = "library" | "datasets" | "testcases" | "suites" | "contract";

interface ApiTestingV2WorkbenchProps {
  projectId: string;
  projectName?: string;
  effectiveModelLabel?: string;
}

interface WorkbenchSnapshot {
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  specs: ApiV2SpecRecord[];
  endpoints: ApiV2EndpointRecord[];
  datasets: ApiV2DatasetRecord[];
  scenarios: ApiV2ScenarioRecord[];
  suites: ApiV2SuiteRecord[];
  suiteRuns: ApiV2SuiteRunRecord[];
  contractRuns: ApiV2ContractRunRecord[];
  approvedV2Suites: ApprovedV2SuiteOption[];
  jobs: ApiV2JobRecord[];
}

async function fetchWorkbenchSnapshot(projectId: string): Promise<WorkbenchSnapshot> {
  const encoded = encodeURIComponent(projectId);
  const [
    projectsRes,
    specsRes,
    endpointsRes,
    datasetsRes,
    scenariosRes,
    suitesRes,
    suiteRunsRes,
    contractRunsRes,
    approvedRes,
    jobsRes,
  ] = await Promise.all([
    apiV2Fetch<ProjectRecord[]>("/api/projects"),
    apiV2Fetch<{ specs: ApiV2SpecRecord[] }>(`/api/api-v2/specs?projectId=${encoded}`),
    apiV2Fetch<{ endpoints: ApiV2EndpointRecord[] }>(`/api/api-v2/endpoints?projectId=${encoded}`),
    apiV2Fetch<{ datasets: ApiV2DatasetRecord[] }>(`/api/api-v2/datasets?projectId=${encoded}`),
    apiV2Fetch<{ scenarios: ApiV2ScenarioRecord[] }>(`/api/api-v2/scenarios?projectId=${encoded}`),
    apiV2Fetch<{ suites: ApiV2SuiteRecord[] }>(`/api/api-v2/suites?projectId=${encoded}`),
    apiV2Fetch<{ suiteRuns: ApiV2SuiteRunRecord[] }>(`/api/api-v2/suite-runs?projectId=${encoded}&limit=30`),
    apiV2Fetch<{ contractRuns: ApiV2ContractRunRecord[] }>(`/api/api-v2/contract-runs?projectId=${encoded}&limit=30`),
    apiV2Fetch<{ suites: ApprovedV2SuiteOption[] }>(`/api/api-v2/approved-v2-suites?projectId=${encoded}`),
    apiV2Fetch<{ jobs: ApiV2JobRecord[] }>(`/api/api-v2/jobs?projectId=${encoded}&limit=15`),
  ]);

  const currentProject = projectsRes.find((p) => p.id === projectId);
  return {
    environments: currentProject?.environments ?? [],
    defaultEnvironmentId:
      currentProject?.defaultApiEnvironmentId || currentProject?.environments?.[0]?.id || "",
    specs: specsRes.specs,
    endpoints: endpointsRes.endpoints,
    datasets: datasetsRes.datasets,
    scenarios: scenariosRes.scenarios,
    suites: suitesRes.suites,
    suiteRuns: suiteRunsRes.suiteRuns,
    contractRuns: contractRunsRes.contractRuns,
    approvedV2Suites: approvedRes.suites,
    jobs: jobsRes.jobs,
  };
}

const FAILED_JOB_BANNER_TTL_MS = 30 * 60 * 1000;
const DISMISSED_JOBS_STORAGE_PREFIX = "testmesh:api-v2:dismissed-jobs:";

function readDismissedJobIds(projectId: string): Record<string, boolean> {
  if (!projectId || typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(`${DISMISSED_JOBS_STORAGE_PREFIX}${projectId}`);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const next: Record<string, boolean> = {};
    for (const item of parsed) {
      if (typeof item === "string" && item) next[item] = true;
    }
    return next;
  } catch {
    return {};
  }
}

function writeDismissedJobIds(projectId: string, map: Record<string, boolean>): void {
  if (!projectId || typeof window === "undefined") return;
  try {
    const ids = Object.keys(map).filter((k) => map[k]).slice(-50);
    window.localStorage.setItem(`${DISMISSED_JOBS_STORAGE_PREFIX}${projectId}`, JSON.stringify(ids));
  } catch {
    // ignore storage errors
  }
}

export default function ApiTestingV2Workbench({
  projectId,
  projectName,
  effectiveModelLabel,
}: ApiTestingV2WorkbenchProps) {
  const { message } = AntdApp.useApp();

  const [activeTab, setActiveTab] = useState<ApiV2TabKey>("library");
  const [visitedTabs, setVisitedTabs] = useState<Record<ApiV2TabKey, boolean>>({
    library: true,
    datasets: false,
    testcases: false,
    suites: false,
    contract: false,
  });
  const [selectedScenarioId, setSelectedScenarioId] = useState<string>("");

  const selectTab = useCallback((tab: ApiV2TabKey) => {
    setActiveTab(tab);
    setVisitedTabs((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
  }, []);

  const [loading, setLoading] = useState(Boolean(projectId));
  const [loadedProjectId, setLoadedProjectId] = useState<string>("");
  const [loadError, setLoadError] = useState("");

  const [environments, setEnvironments] = useState<ProjectEnvironmentRecord[]>([]);
  const [defaultEnvironmentId, setDefaultEnvironmentId] = useState<string>("");
  const [specs, setSpecs] = useState<ApiV2SpecRecord[]>([]);
  const [endpoints, setEndpoints] = useState<ApiV2EndpointRecord[]>([]);
  const [datasets, setDatasets] = useState<ApiV2DatasetRecord[]>([]);
  const [scenarios, setScenarios] = useState<ApiV2ScenarioRecord[]>([]);
  const [suites, setSuites] = useState<ApiV2SuiteRecord[]>([]);
  const [suiteRuns, setSuiteRuns] = useState<ApiV2SuiteRunRecord[]>([]);
  const [contractRuns, setContractRuns] = useState<ApiV2ContractRunRecord[]>([]);
  const [approvedV2Suites, setApprovedV2Suites] = useState<ApprovedV2SuiteOption[]>([]);
  const [jobs, setJobs] = useState<ApiV2JobRecord[]>([]);
  const [jobsReferenceTimeMs, setJobsReferenceTimeMs] = useState<number>(0);
  const [dismissedJobIds, setDismissedJobIds] = useState<Record<string, boolean>>(() =>
    readDismissedJobIds(projectId),
  );

  // Track active job IDs and mounted project inside effects/callbacks only (never during render)
  const activeJobIdsRef = useRef<Set<string>>(new Set());
  const mountedProjectRef = useRef<string>("");

  useEffect(() => {
    mountedProjectRef.current = projectId;
    return () => {
      mountedProjectRef.current = "";
    };
  }, [projectId]);

  const applySnapshot = useCallback((snapshot: WorkbenchSnapshot) => {
    setEnvironments(snapshot.environments);
    setDefaultEnvironmentId(snapshot.defaultEnvironmentId);
    setSpecs(snapshot.specs);
    setEndpoints(snapshot.endpoints);
    setDatasets(snapshot.datasets);
    setScenarios(snapshot.scenarios);
    setSuites(snapshot.suites);
    setSuiteRuns(snapshot.suiteRuns);
    setContractRuns(snapshot.contractRuns);
    setApprovedV2Suites(snapshot.approvedV2Suites);
    setJobs(snapshot.jobs);
    setJobsReferenceTimeMs(Date.now());

    for (const j of snapshot.jobs) {
      if (j.status === "pending" || j.status === "running") {
        activeJobIdsRef.current.add(j.id);
      }
    }
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    void fetchWorkbenchSnapshot(projectId)
      .then((snapshot) => {
        if (!active) return;
        applySnapshot(snapshot);
        setLoadError("");
      })
      .catch((err) => {
        if (active) setLoadError(err instanceof Error ? err.message : "加载 API 测试工作台失败");
      })
      .finally(() => {
        if (active) {
          setLoadedProjectId(projectId);
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [applySnapshot, projectId]);

  const hasActiveJobs = useMemo(
    () => jobs.some((j) => j.status === "pending" || j.status === "running"),
    [jobs],
  );

  useEffect(() => {
    if (!projectId || !hasActiveJobs) return;
    let pollingInFlight = false;
    const encoded = encodeURIComponent(projectId);

    const timer = window.setInterval(() => {
      if (pollingInFlight) return;
      pollingInFlight = true;
      void (async () => {
        try {
          const res = await apiV2Fetch<{ jobs: ApiV2JobRecord[] }>(
            `/api/api-v2/jobs?projectId=${encoded}&limit=15`,
          );
          if (mountedProjectRef.current !== projectId) return;

          let shouldRefresh = false;
          for (const job of res.jobs) {
            if (job.status === "pending" || job.status === "running") {
              activeJobIdsRef.current.add(job.id);
            } else if (activeJobIdsRef.current.has(job.id)) {
              activeJobIdsRef.current.delete(job.id);
              shouldRefresh = true;
              const label = JOB_KIND_LABELS[job.kind] ?? job.kind;
              if (job.status === "completed") {
                message.success(`${label}已完成：${job.stageDetail || "数据已自动刷新"}`);
              } else if (job.status === "failed") {
                message.error(`${label}失败：${job.error || "请查看任务详情"}`);
              }
            }
          }

          if (shouldRefresh) {
            // Await full snapshot BEFORE committing state so flipping hasActiveJobs true -> false
            // does not cancel or drop the auto-refresh of tabs.
            try {
              const snapshot = await fetchWorkbenchSnapshot(projectId);
              if (mountedProjectRef.current === projectId) {
                applySnapshot(snapshot);
              }
            } catch {
              if (mountedProjectRef.current === projectId) {
                setJobs(res.jobs);
              }
            }
          } else if (mountedProjectRef.current === projectId) {
            setJobs(res.jobs);
          }
        } catch {
          // Ignore transient poll errors; next tick retries
        } finally {
          pollingInFlight = false;
        }
      })();
    }, 2500);

    return () => {
      window.clearInterval(timer);
    };
  }, [applySnapshot, hasActiveJobs, message, projectId]);

  const handleJobStarted = useCallback((job: ApiV2JobRecord) => {
    activeJobIdsRef.current.add(job.id);
    setJobsReferenceTimeMs(Date.now());
    setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
  }, []);

  const handleDismissJob = useCallback(
    (jobId: string) => {
      setDismissedJobIds((prev) => {
        const next = { ...prev, [jobId]: true };
        writeDismissedJobIds(projectId, next);
        return next;
      });
    },
    [projectId],
  );

  const handleRefresh = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    try {
      const snapshot = await fetchWorkbenchSnapshot(projectId);
      applySnapshot(snapshot);
      setLoadError("");
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "刷新失败");
    } finally {
      setLoading(false);
    }
  }, [applySnapshot, projectId]);

  const handleOpenScenario = useCallback(
    (scenarioId: string) => {
      setSelectedScenarioId(scenarioId);
      selectTab("testcases");
    },
    [selectTab],
  );

  const visibleJobs = useMemo(() => {
    const newestByKind = new Map<string, number>();
    for (const j of jobs) {
      const ts = Date.parse(j.createdAt || j.updatedAt || "");
      if (Number.isFinite(ts)) {
        const prev = newestByKind.get(j.kind) ?? 0;
        if (ts > prev) newestByKind.set(j.kind, ts);
      }
    }

    return jobs
      .filter((j) => {
        if (dismissedJobIds[j.id]) return false;
        if (j.status === "pending" || j.status === "running") return true;
        if (j.status !== "failed") return false;
        // Hide stale failed banners once a newer job of the same kind exists
        const createdTs = Date.parse(j.createdAt || j.updatedAt || "");
        const newestForKind = newestByKind.get(j.kind) ?? 0;
        if (Number.isFinite(createdTs) && newestForKind > createdTs) return false;
        // Hide historical failures older than 30 minutes from the live banner
        const finishedTs = Date.parse(j.finishedAt || j.updatedAt || j.createdAt || "");
        if (
          jobsReferenceTimeMs > 0 &&
          Number.isFinite(finishedTs) &&
          jobsReferenceTimeMs - finishedTs > FAILED_JOB_BANNER_TTL_MS
        ) {
          return false;
        }
        return true;
      })
      .slice(0, 3);
  }, [dismissedJobIds, jobs, jobsReferenceTimeMs]);

  const tabs: Array<{ key: ApiV2TabKey; label: string; count?: number }> = [
    { key: "library", label: "API 库", count: endpoints.length },
    { key: "datasets", label: "测试数据", count: datasets.length },
    { key: "testcases", label: "TestCase", count: scenarios.length },
    { key: "suites", label: "Test Suite", count: suites.length },
    { key: "contract", label: "契约探索", count: contractRuns.length > 0 ? contractRuns.length : undefined },
  ];

  if (!projectId) {
    return (
      <div className="vercel-page">
        <div className="vercel-hero-band">
          <div className="vercel-container">
            <h1 className="vercel-page-title">API 测试 V2</h1>
            <Text type="secondary" className="vercel-page-subtitle">
              接口契约库 · 共享测试数据 · 可视化/YAML 双视图编排 · 测试套件回归 · Schemathesis 契约探索
            </Text>
          </div>
        </div>
        <div className="vercel-container vercel-main-stack">
          <div className="geist-list-frame api-v2-empty-pad">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="请先在顶部导航栏选择一个项目，再管理该项目的 API 自动化资产"
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="vercel-page">
      {/* Geist Hero Band */}
      <div className="vercel-hero-band">
        <div className="vercel-container">
          <Flex justify="space-between" align="center" gap={16} wrap>
            <div>
              <h1 className="vercel-page-title">API 测试 V2</h1>
              <Text type="secondary" className="vercel-page-subtitle">
                {projectName ? `${projectName} · ` : ""}
                OpenAPI 契约资产库与可追溯自动化回归工作台
                {effectiveModelLabel ? ` · ${effectiveModelLabel}` : ""}
              </Text>
            </div>
            <Space size={8} wrap>
              <span className="asset-id-chip tabular-nums">
                环境 {environments.length}
              </span>
              <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void handleRefresh()}>
                刷新
              </Button>
            </Space>
          </Flex>

          {/* 5-Tab Pill Bar */}
          <div className="api-v2-tab-pills" role="tablist" aria-label="API 测试工作台标签页">
            {tabs.map((tab) => {
              const isActive = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`api-v2-tab-pill${isActive ? " is-active" : ""}`}
                  onClick={() => selectTab(tab.key)}
                >
                  <span>{tab.label}</span>
                  {tab.count !== undefined && (
                    <span className="api-v2-tab-count tabular-nums">{tab.count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Main Content Container */}
      <div className="vercel-container vercel-main-stack">
        {/* Persistent Async Job Polling Banner */}
        {visibleJobs.map((job) => {
          const isRunning = job.status === "pending" || job.status === "running";
          const kindLabel = JOB_KIND_LABELS[job.kind] ?? job.kind;
          return (
            <Alert
              key={job.id}
              type={isRunning ? "info" : "error"}
              showIcon
              closable={!isRunning}
              onClose={() => handleDismissJob(job.id)}
              message={
                <Flex justify="space-between" align="center" gap={10} wrap>
                  <Space size={8} wrap>
                    {isRunning && <Spin size="small" />}
                    <Text strong>
                      {isRunning ? `后台任务运行中 · ${kindLabel}` : `后台任务失败 · ${kindLabel}`}
                    </Text>
                    <Tag style={{ margin: 0 }}>{job.stage || job.status}</Tag>
                  </Space>
                  {isRunning && (
                    <span className="asset-id-chip tabular-nums">{Math.min(100, Math.max(0, job.progress))}%</span>
                  )}
                </Flex>
              }
              description={
                isRunning ? (
                  <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 4 }}>
                    <Text type="secondary" style={{ fontSize: 12.5 }}>
                      {job.stageDetail || "正在执行后台任务，可安全切换标签页，完成后自动刷新。"}
                    </Text>
                    <Progress
                      percent={Math.min(100, Math.max(0, job.progress))}
                      size="small"
                      showInfo={false}
                      status="active"
                    />
                  </Space>
                ) : (
                  job.error || job.stageDetail || "后台任务执行失败"
                )
              }
            />
          );
        })}

        {loadError && (
          <Alert
            type="error"
            showIcon
            closable
            message="数据加载失败"
            description={loadError}
            onClose={() => setLoadError("")}
          />
        )}

        {loading && loadedProjectId !== projectId ? (
          <Flex justify="center" style={{ padding: 64 }}>
            <Spin size="large" />
          </Flex>
        ) : (
          <div key={projectId}>
            {visitedTabs.library && (
              <div style={{ display: activeTab === "library" ? undefined : "none" }}>
                <ApiLibraryTab
                  projectId={projectId}
                  specs={specs}
                  endpoints={endpoints}
                  environments={environments}
                  defaultEnvironmentId={defaultEnvironmentId}
                  onRefresh={handleRefresh}
                  onJobStarted={handleJobStarted}
                  onOpenScenario={handleOpenScenario}
                />
              </div>
            )}
            {visitedTabs.datasets && (
              <div style={{ display: activeTab === "datasets" ? undefined : "none" }}>
                <DatasetsTab
                  projectId={projectId}
                  datasets={datasets}
                  endpoints={endpoints}
                  environments={environments}
                  defaultEnvironmentId={defaultEnvironmentId}
                  approvedV2Suites={approvedV2Suites}
                  onRefresh={handleRefresh}
                  onJobStarted={handleJobStarted}
                  onOpenScenario={handleOpenScenario}
                />
              </div>
            )}
            {visitedTabs.testcases && (
              <div style={{ display: activeTab === "testcases" ? undefined : "none" }}>
                <TestCaseTab
                  projectId={projectId}
                  scenarios={scenarios}
                  endpoints={endpoints}
                  datasets={datasets}
                  environments={environments}
                  defaultEnvironmentId={defaultEnvironmentId}
                  approvedV2Suites={approvedV2Suites}
                  selectedScenarioId={selectedScenarioId}
                  onSelectScenarioId={setSelectedScenarioId}
                  onRefresh={handleRefresh}
                  onJobStarted={handleJobStarted}
                />
              </div>
            )}
            {visitedTabs.suites && (
              <div style={{ display: activeTab === "suites" ? undefined : "none" }}>
                <TestSuiteTab
                  projectId={projectId}
                  suites={suites}
                  suiteRuns={suiteRuns}
                  scenarios={scenarios}
                  environments={environments}
                  defaultEnvironmentId={defaultEnvironmentId}
                  approvedV2Suites={approvedV2Suites}
                  onRefresh={handleRefresh}
                  onJobStarted={handleJobStarted}
                />
              </div>
            )}
            {visitedTabs.contract && (
              <div style={{ display: activeTab === "contract" ? undefined : "none" }}>
                <ContractExploreTab
                  projectId={projectId}
                  specs={specs}
                  endpoints={endpoints}
                  contractRuns={contractRuns}
                  environments={environments}
                  defaultEnvironmentId={defaultEnvironmentId}
                  approvedV2Suites={approvedV2Suites}
                  onJobStarted={handleJobStarted}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
