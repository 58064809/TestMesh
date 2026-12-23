import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  BugOutlined,
  DeleteOutlined,
  LockOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Drawer,
  Empty,
  Flex,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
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
  EMPTY_RUNTIME_AUTH,
  apiV2Fetch,
  buildRuntimeAuthPayload,
  formatDurationMs,
  formatRuntimeAuthButtonLabel,
  formatShortTime,
  validateRuntimeAuthDraft,
  type ApiRunMode,
  type ApiV2JobRecord,
  type ApiV2RunRecord,
  type ApiV2ScenarioRecord,
  type ApiV2SuiteRecord,
  type ApiV2SuiteRunRecord,
  type ApprovedV2SuiteOption,
  type RuntimeAuthDraft,
} from "./types";

const { Text } = Typography;

interface TestSuiteTabProps {
  projectId: string;
  suites: ApiV2SuiteRecord[];
  suiteRuns: ApiV2SuiteRunRecord[];
  scenarios: ApiV2ScenarioRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  approvedV2Suites: ApprovedV2SuiteOption[];
  onRefresh: () => Promise<void>;
  onJobStarted: (job: ApiV2JobRecord) => void;
}

interface SuiteDetailPaneProps {
  projectId: string;
  suite: ApiV2SuiteRecord;
  suiteRuns: ApiV2SuiteRunRecord[];
  testCaseLineages: ApiV2ScenarioRecord[];
  componentLineages: ApiV2ScenarioRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  approvedV2Suites: ApprovedV2SuiteOption[];
  onRefresh: () => Promise<void>;
  onDeleted: () => void;
  onJobStarted: (job: ApiV2JobRecord) => void;
}

function SuiteDetailPane({
  projectId,
  suite,
  suiteRuns,
  testCaseLineages,
  componentLineages,
  environments,
  defaultEnvironmentId,
  approvedV2Suites,
  onRefresh,
  onDeleted,
  onJobStarted,
}: SuiteDetailPaneProps) {
  const { message } = AntdApp.useApp();

  const [name, setName] = useState(suite.name);
  const [description, setDescription] = useState(suite.description || "");
  const [approvedSuiteId, setApprovedSuiteId] = useState<string>(suite.approvedSuiteId ?? "");
  const [environmentId, setEnvironmentId] = useState<string>(suite.environmentId ?? defaultEnvironmentId ?? "");
  const [concurrency, setConcurrency] = useState<number>(suite.stopOnFailure ? 1 : 3);
  const [stopOnFailure, setStopOnFailure] = useState<boolean>(suite.stopOnFailure);
  const [beforeAllRefs, setBeforeAllRefs] = useState<string[]>(suite.beforeAllComponentRefs ?? []);
  const [afterAllRefs, setAfterAllRefs] = useState<string[]>(suite.afterAllComponentRefs ?? []);
  const [scenarioLineageIds, setScenarioLineageIds] = useState<string[]>(suite.scenarioLineageIds ?? []);

  const [authVisible, setAuthVisible] = useState(false);
  const [authDraft, setAuthDraft] = useState<RuntimeAuthDraft>(EMPTY_RUNTIME_AUTH);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [runningMode, setRunningMode] = useState<ApiRunMode | null>(null);

  const [selectedSuiteRunId, setSelectedSuiteRunId] = useState<string>("");
  const [suiteRunDetail, setSuiteRunDetail] = useState<{
    suiteRun: ApiV2SuiteRunRecord;
    runs: ApiV2RunRecord[];
  } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [diagnosisRunId, setDiagnosisRunId] = useState<string>("");

  const lineageMap = useMemo(
    () => new Map(testCaseLineages.map((s) => [s.lineageId, s])),
    [testCaseLineages],
  );

  const mySuiteRuns = useMemo(
    () => suiteRuns.filter((r) => r.suiteId === suite.id),
    [suite.id, suiteRuns],
  );

  const activeSuiteRun = useMemo(() => {
    if (selectedSuiteRunId) {
      const found = mySuiteRuns.find((r) => r.id === selectedSuiteRunId);
      if (found) return found;
    }
    return mySuiteRuns[0] ?? null;
  }, [mySuiteRuns, selectedSuiteRunId]);

  const activeSuiteRunId = selectedSuiteRunId || activeSuiteRun?.id || "";
  const activeSuiteRunStatus = activeSuiteRun?.status ?? "";
  const activeSuiteRunFinishedAt = activeSuiteRun?.finishedAt ?? "";

  useEffect(() => {
    if (!activeSuiteRunId) return;
    let active = true;
    void apiV2Fetch<{ suiteRun: ApiV2SuiteRunRecord; runs: ApiV2RunRecord[] }>(
      `/api/api-v2/suite-runs/${encodeURIComponent(activeSuiteRunId)}?projectId=${encodeURIComponent(projectId)}`,
    )
      .then((res) => {
        if (active) setSuiteRunDetail(res);
      })
      .catch(() => {
        if (active) setSuiteRunDetail(null);
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeSuiteRunFinishedAt, activeSuiteRunId, activeSuiteRunStatus, projectId]);

  function moveScenario(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= scenarioLineageIds.length) return;
    setScenarioLineageIds((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  }

  async function handleSave() {
    if (!name.trim()) {
      message.warning("套件名称不能为空");
      return;
    }
    setSaving(true);
    try {
      await apiV2Fetch(`/api/api-v2/suites/${encodeURIComponent(suite.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          name: name.trim(),
          description,
          approvedSuiteId: approvedSuiteId || null,
          environmentId: environmentId || null,
          stopOnFailure,
          beforeAllComponentRefs: beforeAllRefs,
          afterAllComponentRefs: afterAllRefs,
          scenarioLineageIds,
        }),
      });
      message.success("测试套件已保存");
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "保存测试套件失败");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      await apiV2Fetch(
        `/api/api-v2/suites/${encodeURIComponent(suite.id)}?projectId=${encodeURIComponent(projectId)}`,
        { method: "DELETE" },
      );
      message.success("测试套件已删除");
      onDeleted();
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "删除测试套件失败");
    } finally {
      setDeleting(false);
    }
  }

  async function handleRun(mode: ApiRunMode) {
    const targetEnvId = environmentId || defaultEnvironmentId || environments[0]?.id || "";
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
    setRunningMode(mode);
    try {
      const runtimeAuth = buildRuntimeAuthPayload(authDraft);
      const res = await apiV2Fetch<{ job: ApiV2JobRecord; suiteRun: ApiV2SuiteRunRecord }>(
        `/api/api-v2/suites/${encodeURIComponent(suite.id)}/run`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            environmentId: targetEnvId,
            runMode: mode,
            concurrency: stopOnFailure ? 1 : concurrency,
            ...(runtimeAuth ? { runtimeAuth } : {}),
          }),
        },
      );
      setSelectedSuiteRunId(res.suiteRun.id);
      message.info(`套件「${suite.name}」${mode === "regression" ? "正式回归" : "调试"}任务已启动`);
      onJobStarted(res.job);
    } catch (err) {
      message.error(err instanceof Error ? err.message : "启动套件执行失败");
    } finally {
      setRunningMode(null);
    }
  }

  const availableToAdd = testCaseLineages.filter((s) => !scenarioLineageIds.includes(s.lineageId));

  return (
    <div className="api-v2-detail-stack">
      {/* Suite Editor */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 12 }}>
          <Text strong style={{ fontSize: 14 }}>测试套件配置与执行</Text>
          <Space size={6} wrap>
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
              调试执行 (Debug)
            </Button>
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
            <Button size="small" icon={<SaveOutlined />} loading={saving} onClick={() => void handleSave()}>
              保存套件
            </Button>
            <Popconfirm
              title="确定删除该测试套件？"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => void handleDelete()}
            >
              <Button size="small" danger icon={<DeleteOutlined />} loading={deleting}>
                删除套件
              </Button>
            </Popconfirm>
          </Space>
        </Flex>

        {authVisible && (
          <div style={{ marginBottom: 12 }}>
            <RuntimeAuthPanel value={authDraft} onChange={setAuthDraft} compact />
          </div>
        )}

        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div className="api-v2-two-col">
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>套件名称</Text>
              <Input size="small" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                绑定冻结用例集（可选，进入 OPA 质量门禁）
              </Text>
              <Select
                size="small"
                allowClear
                placeholder="不绑定（仅日常回归）"
                style={{ width: "100%" }}
                value={approvedSuiteId || undefined}
                onChange={(v) => setApprovedSuiteId(v ?? "")}
                options={approvedV2Suites.map((s) => ({
                  value: s.id,
                  label: `${s.planTitle || "测试设计"} · v${s.version}（${s.caseCount} 条）`,
                }))}
              />
            </div>
          </div>

          <div className="api-v2-three-col">
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>默认测试环境</Text>
              <Select
                size="small"
                allowClear
                placeholder="选择默认环境"
                style={{ width: "100%" }}
                value={environmentId || undefined}
                onChange={(v) => setEnvironmentId(v ?? "")}
                options={environments.map((env) => ({
                  value: env.id,
                  label: `${env.name} (${env.baseUrl})`,
                }))}
              />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                并发度（1–6，遇错即停时强制为 1）
              </Text>
              <InputNumber
                size="small"
                min={1}
                max={6}
                disabled={stopOnFailure}
                style={{ width: "100%" }}
                value={stopOnFailure ? 1 : concurrency}
                onChange={(v) => setConcurrency(v ?? 3)}
              />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                失败策略（stopOnFailure）
              </Text>
              <Flex align="center" gap={8} style={{ height: 24 }}>
                <Switch size="small" checked={stopOnFailure} onChange={setStopOnFailure} />
                <Text style={{ fontSize: 12.5 }}>{stopOnFailure ? "遇错即停（串行）" : "继续执行全部场景"}</Text>
              </Flex>
            </div>
          </div>

          <div>
            <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>套件说明</Text>
            <Input
              size="small"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="描述该套件的回归范围与前置依赖"
            />
          </div>

          <div className="api-v2-two-col">
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                套件前置组件（before_all）
              </Text>
              <Select
                size="small"
                mode="multiple"
                allowClear
                placeholder="选择前置初始化组件"
                style={{ width: "100%" }}
                value={beforeAllRefs}
                onChange={setBeforeAllRefs}
                options={componentLineages.map((c) => ({
                  value: c.lineageId,
                  label: `${c.name} (v${c.version} · ${c.status === "approved" ? "已冻结" : "草稿"})`,
                }))}
              />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                套件后置清理组件（after_all）
              </Text>
              <Select
                size="small"
                mode="multiple"
                allowClear
                placeholder="选择后置清理组件"
                style={{ width: "100%" }}
                value={afterAllRefs}
                onChange={setAfterAllRefs}
                options={componentLineages.map((c) => ({
                  value: c.lineageId,
                  label: `${c.name} (v${c.version} · ${c.status === "approved" ? "已冻结" : "草稿"})`,
                }))}
              />
            </div>
          </div>

          {/* Ordered Scenario Selector */}
          <div>
            <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 6 }}>
              <Text strong style={{ fontSize: 12.5 }}>包含的 TestCase 场景（按顺序执行，共 {scenarioLineageIds.length} 条）</Text>
              <Select
                size="small"
                showSearch
                placeholder="+ 添加场景到套件..."
                style={{ minWidth: 260 }}
                optionFilterProp="label"
                value={null}
                onChange={(lineageId: string | null) => {
                  if (lineageId && !scenarioLineageIds.includes(lineageId)) {
                    setScenarioLineageIds((prev) => [...prev, lineageId]);
                  }
                }}
                options={availableToAdd.map((s) => ({
                  value: s.lineageId,
                  label: `${s.name} (v${s.version} · ${s.status === "approved" ? "已冻结" : "草稿"})`,
                }))}
              />
            </Flex>

            {scenarioLineageIds.length === 0 ? (
              <div className="api-v2-empty-inline">
                <Text type="secondary" style={{ fontSize: 12.5 }}>尚未添加 TestCase 场景，请从右上角下拉选择。</Text>
              </div>
            ) : (
              <div className="geist-list-frame">
                {scenarioLineageIds.map((lineageId, idx) => {
                  const sc = lineageMap.get(lineageId);
                  return (
                    <div key={lineageId} className="api-v2-suite-scenario-row">
                      <Flex align="center" gap={8} style={{ minWidth: 0, flex: 1 }}>
                        <span className="asset-id-chip tabular-nums">{idx + 1}</span>
                        <Text strong style={{ fontSize: 13 }} ellipsis>
                          {sc ? sc.name : `未找到场景谱系 (${lineageId.slice(0, 8)})`}
                        </Text>
                        {sc && (
                          <>
                            <Tag color={sc.status === "approved" ? "green" : "gold"} style={{ margin: 0, fontSize: 11 }}>
                              v{sc.version} · {sc.status === "approved" ? "已冻结" : "草稿"}
                            </Tag>
                            {sc.upstreamChanged && (
                              <Tag color="orange" style={{ margin: 0, fontSize: 11 }}>上游变更</Tag>
                            )}
                          </>
                        )}
                      </Flex>
                      <Space size={4}>
                        <Button
                          size="small"
                          type="text"
                          icon={<ArrowUpOutlined />}
                          disabled={idx === 0}
                          onClick={() => moveScenario(idx, -1)}
                        />
                        <Button
                          size="small"
                          type="text"
                          icon={<ArrowDownOutlined />}
                          disabled={idx === scenarioLineageIds.length - 1}
                          onClick={() => moveScenario(idx, 1)}
                        />
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          onClick={() => setScenarioLineageIds((prev) => prev.filter((id) => id !== lineageId))}
                        />
                      </Space>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Space>
      </div>

      {/* Suite Run History */}
      <div className="geist-list-frame api-v2-panel">
        <Text strong style={{ fontSize: 13, display: "block", marginBottom: 10 }}>
          套件运行历史（{mySuiteRuns.length} 次）
        </Text>
        <Table<ApiV2SuiteRunRecord>
          size="small"
          rowKey="id"
          pagination={{ pageSize: 6, showSizeChanger: false }}
          dataSource={mySuiteRuns}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该套件尚未执行" /> }}
          onRow={(record) => ({
            onClick: () => {
              if (record.id === activeSuiteRunId) return;
              setDetailLoading(true);
              setSelectedSuiteRunId(record.id);
            },
            style: {
              cursor: "pointer",
              background: activeSuiteRunId === record.id ? "var(--tm-surface-hover)" : undefined,
            },
          })}
          columns={[
            {
              title: "状态",
              dataIndex: "status",
              width: 90,
              render: (st: ApiV2SuiteRunRecord["status"]) => (
                <Tag color={st === "passed" ? "green" : st === "running" ? "processing" : "red"} style={{ margin: 0 }}>
                  {st}
                </Tag>
              ),
            },
            {
              title: "模式",
              dataIndex: "runMode",
              width: 84,
              render: (mode: ApiRunMode) => (
                <Tag color={mode === "regression" ? "blue" : "default"} style={{ margin: 0 }}>
                  {mode === "regression" ? "回归" : "调试"}
                </Tag>
              ),
            },
            {
              title: "场景通过",
              key: "scenarios",
              width: 140,
              render: (_, r) => (
                <span className="tabular-nums">
                  {r.passedScenarios} / {r.totalScenarios}
                  {r.failedScenarios > 0 ? `（失败 ${r.failedScenarios}）` : ""}
                  {r.errorScenarios > 0 ? `（异常 ${r.errorScenarios}）` : ""}
                </span>
              ),
            },
            {
              title: "目标环境",
              dataIndex: "targetBaseUrl",
              render: (url: string) => <span className="mono-text" style={{ fontSize: 12 }}>{url}</span>,
            },
            {
              title: "耗时",
              dataIndex: "durationMs",
              width: 90,
              render: (ms: number) => <span className="tabular-nums">{formatDurationMs(ms)}</span>,
            },
            {
              title: "开始时间",
              dataIndex: "startedAt",
              width: 150,
              render: (iso: string) => <span className="tabular-nums">{formatShortTime(iso)}</span>,
            },
          ]}
        />

        {/* Selected Suite Run Per-Scenario Details */}
        {activeSuiteRunId && (
          <div style={{ marginTop: 14 }}>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 8 }}>
              场景执行明细
            </Text>
            {detailLoading ? (
              <Spin size="small" />
            ) : suiteRunDetail ? (
              <Space direction="vertical" size={8} style={{ width: "100%" }}>
                {suiteRunDetail.suiteRun.error && (
                  <Alert type="error" showIcon message={suiteRunDetail.suiteRun.error} />
                )}
                <Table<ApiV2RunRecord>
                  size="small"
                  rowKey="id"
                  pagination={false}
                  dataSource={suiteRunDetail.runs}
                  locale={{ emptyText: "暂无子场景执行记录" }}
                  columns={[
                    {
                      title: "状态",
                      dataIndex: "status",
                      width: 84,
                      render: (st: ApiV2RunRecord["status"]) => (
                        <Tag color={st === "passed" ? "green" : "red"} style={{ margin: 0 }}>{st}</Tag>
                      ),
                    },
                    {
                      title: "场景",
                      key: "name",
                      render: (_, r) => (
                        <Space size={6}>
                          <Text strong style={{ fontSize: 12.5 }}>{r.scenarioName}</Text>
                          <span className="asset-id-chip">v{r.scenarioVersion}</span>
                        </Space>
                      ),
                    },
                    {
                      title: "用例 / 步骤",
                      key: "counts",
                      width: 170,
                      render: (_, r) => (
                        <span className="tabular-nums" style={{ fontSize: 12 }}>
                          用例 {r.passedCases}/{r.passedCases + r.failedCases} · 步骤 {r.passedSteps}/{r.passedSteps + r.failedSteps}
                        </span>
                      ),
                    },
                    {
                      title: "耗时",
                      dataIndex: "durationMs",
                      width: 86,
                      render: (ms: number) => <span className="tabular-nums">{formatDurationMs(ms)}</span>,
                    },
                    {
                      title: "操作",
                      key: "diag",
                      width: 96,
                      render: (_, r) =>
                        r.status !== "passed" ? (
                          <Button
                            size="small"
                            type="link"
                            danger
                            icon={<BugOutlined />}
                            onClick={() => setDiagnosisRunId(r.id)}
                          >
                            诊断
                          </Button>
                        ) : (
                          "—"
                        ),
                    },
                  ]}
                />
              </Space>
            ) : null}
          </div>
        )}
      </div>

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

export default function TestSuiteTab({
  projectId,
  suites,
  suiteRuns,
  scenarios,
  environments,
  defaultEnvironmentId,
  approvedV2Suites,
  onRefresh,
  onJobStarted,
}: TestSuiteTabProps) {
  const { message } = AntdApp.useApp();
  const [selectedId, setSelectedId] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [creating, setCreating] = useState(false);

  const envById = useMemo(() => new Map(environments.map((e) => [e.id, e])), [environments]);

  const { testCaseLineages, componentLineages } = useMemo(() => {
    const tcMap = new Map<string, ApiV2ScenarioRecord>();
    const compMap = new Map<string, ApiV2ScenarioRecord>();
    for (const s of scenarios) {
      const targetMap = s.assetKind === "component" ? compMap : tcMap;
      const existing = targetMap.get(s.lineageId);
      if (
        !existing ||
        (s.status === "approved" && existing.status !== "approved") ||
        (s.status === existing.status && s.version > existing.version)
      ) {
        targetMap.set(s.lineageId, s);
      }
    }
    return {
      testCaseLineages: Array.from(tcMap.values()),
      componentLineages: Array.from(compMap.values()),
    };
  }, [scenarios]);

  const activeSuite = useMemo(() => {
    if (selectedId) {
      const found = suites.find((s) => s.id === selectedId);
      if (found) return found;
    }
    return suites[0] ?? null;
  }, [selectedId, suites]);

  async function handleCreateSuite() {
    if (!newName.trim()) {
      message.warning("请输入套件名称");
      return;
    }
    setCreating(true);
    try {
      const res = await apiV2Fetch<{ suite: ApiV2SuiteRecord }>("/api/api-v2/suites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          name: newName.trim(),
          description: newDesc.trim(),
          environmentId: defaultEnvironmentId || environments[0]?.id || null,
          scenarioLineageIds: [],
          stopOnFailure: false,
        }),
      });
      setSelectedId(res.suite.id);
      setCreateOpen(false);
      setNewName("");
      setNewDesc("");
      message.success("测试套件已创建");
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "创建测试套件失败");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="api-v2-tab-root">
      <div className="api-v2-split">
        <div className="geist-list-frame api-v2-sidebar">
          <div className="api-v2-sidebar-controls">
            <Button type="primary" size="small" icon={<PlusOutlined />} block onClick={() => setCreateOpen(true)}>
              新建套件
            </Button>
          </div>
          <div className="api-v2-list-scroll">
            {suites.length === 0 ? (
              <div className="api-v2-empty-pad">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无测试套件" />
              </div>
            ) : (
              suites.map((suite) => {
                const env = suite.environmentId ? envById.get(suite.environmentId) : undefined;
                return (
                  <button
                    key={suite.id}
                    type="button"
                    className={`api-v2-list-item${activeSuite?.id === suite.id ? " is-active" : ""}`}
                    onClick={() => setSelectedId(suite.id)}
                  >
                    <Flex align="center" justify="space-between" gap={6}>
                      <span className="api-v2-list-title" title={suite.name}>{suite.name}</span>
                      <span className="asset-id-chip tabular-nums">{suite.scenarioLineageIds.length} 场景</span>
                    </Flex>
                    <Flex align="center" justify="space-between" gap={4} wrap>
                      <Space size={4} wrap>
                        {env && <Tag style={{ margin: 0, fontSize: 11 }}>{env.name}</Tag>}
                        {suite.approvedSuiteId && (
                          <Tag color="green" style={{ margin: 0, fontSize: 11 }}>OPA 绑定</Tag>
                        )}
                        {suite.stopOnFailure && (
                          <Tag color="orange" style={{ margin: 0, fontSize: 11 }}>遇错即停</Tag>
                        )}
                      </Space>
                    </Flex>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="api-v2-detail-pane">
          {activeSuite ? (
            <SuiteDetailPane
              key={`${activeSuite.id}-${activeSuite.updatedAt}`}
              projectId={projectId}
              suite={activeSuite}
              suiteRuns={suiteRuns}
              testCaseLineages={testCaseLineages}
              componentLineages={componentLineages}
              environments={environments}
              defaultEnvironmentId={defaultEnvironmentId}
              approvedV2Suites={approvedV2Suites}
              onRefresh={onRefresh}
              onDeleted={() => setSelectedId("")}
              onJobStarted={onJobStarted}
            />
          ) : (
            <div className="geist-list-frame api-v2-empty-pad">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="创建或选择左侧测试套件，编排多场景回归与 OPA 质量门禁绑定" />
            </div>
          )}
        </div>
      </div>

      <Modal
        title="新建测试套件"
        open={createOpen}
        confirmLoading={creating}
        okText="创建"
        cancelText="取消"
        onOk={() => void handleCreateSuite()}
        onCancel={() => {
          if (!creating) setCreateOpen(false);
        }}
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>套件名称</Text>
            <Input
              placeholder="例如：核心交易回归套件"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>说明（选填）</Text>
            <Input
              placeholder="涵盖下单、支付、取消与退款核心主干"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
            />
          </div>
        </Space>
      </Modal>
    </div>
  );
}
