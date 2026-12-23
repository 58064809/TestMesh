import {
  BugOutlined,
  CopyOutlined,
  ExperimentOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Collapse,
  Drawer,
  Empty,
  Flex,
  Input,
  InputNumber,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import { useMemo, useState } from "react";
import ExecutionDiagnosis from "../ExecutionDiagnosis";
import type { ProjectEnvironmentRecord } from "../types";
import RuntimeAuthPanel from "./RuntimeAuthPanel";
import {
  EMPTY_RUNTIME_AUTH,
  apiV2Fetch,
  buildRuntimeAuthPayload,
  formatDurationMs,
  formatShortTime,
  type ApiV2ContractRunItem,
  type ApiV2ContractRunRecord,
  type ApiV2EndpointRecord,
  type ApiV2JobRecord,
  type ApiV2SpecRecord,
  type ApprovedV2SuiteOption,
  type RuntimeAuthDraft,
} from "./types";

const { Text } = Typography;

const NON_BUSINESS_PATH_RE = /(?:^|\/)(?:health|healthz|ready|readyz|livez|metrics|admin|auth|login|logout|token)(?:\/|$)/i;

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathRegexFromPaths(paths: string[]): string {
  const unique = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
  if (unique.length === 0) return "";
  if (unique.length === 1) return `^${escapeRegexLiteral(unique[0])}$`;
  return `^(${unique.map(escapeRegexLiteral).join("|")})$`;
}

interface ContractExploreTabProps {
  projectId: string;
  specs: ApiV2SpecRecord[];
  endpoints: ApiV2EndpointRecord[];
  contractRuns: ApiV2ContractRunRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  approvedV2Suites: ApprovedV2SuiteOption[];
  onJobStarted: (job: ApiV2JobRecord) => void;
}

function readNumberSummary(summary: Record<string, unknown>, key: string): number {
  const val = summary?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function readStringSummary(summary: Record<string, unknown>, key: string): string {
  const val = summary?.[key];
  return typeof val === "string" ? val : "";
}

export default function ContractExploreTab({
  projectId,
  specs,
  endpoints,
  contractRuns,
  environments,
  defaultEnvironmentId,
  approvedV2Suites,
  onJobStarted,
}: ContractExploreTabProps) {
  const { message } = AntdApp.useApp();

  const [specId, setSpecId] = useState<string>("");
  const [environmentId, setEnvironmentId] = useState<string>("");
  const [maxExamples, setMaxExamples] = useState<number>(20);
  const [pathFilterMode, setPathFilterMode] = useState<"picker" | "regex">("picker");
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [includePathRegex, setIncludePathRegex] = useState<string>("");
  const [approvedSuiteId, setApprovedSuiteId] = useState<string>("");
  const [authDraft, setAuthDraft] = useState<RuntimeAuthDraft>(EMPTY_RUNTIME_AUTH);
  const [launching, setLaunching] = useState(false);

  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [diagnosisRunId, setDiagnosisRunId] = useState<string>("");

  const effectiveSpecId = specId || specs[0]?.id || "";
  const effectiveEnvId = environmentId || defaultEnvironmentId || environments[0]?.id || "";

  const specEndpoints = useMemo(() => {
    const list = effectiveSpecId
      ? endpoints.filter((ep) => ep.specId === effectiveSpecId)
      : endpoints;
    const byPath = new Map<string, ApiV2EndpointRecord[]>();
    for (const ep of list) {
      const arr = byPath.get(ep.path) ?? [];
      arr.push(ep);
      byPath.set(ep.path, arr);
    }
    return Array.from(byPath.entries()).map(([path, items]) => {
      const methods = Array.from(new Set(items.map((i) => i.method))).join("/");
      const summary = items[0]?.name || "";
      const isBusiness = !NON_BUSINESS_PATH_RE.test(path);
      return {
        path,
        isBusiness,
        label: `${methods} ${path}${summary ? ` — ${summary}` : ""}`,
      };
    });
  }, [endpoints, effectiveSpecId]);

  const effectiveIncludePathRegex = useMemo(() => {
    if (pathFilterMode === "regex") {
      return includePathRegex.trim();
    }
    if (selectedPaths.length === 0 || selectedPaths.length >= specEndpoints.length) {
      return "";
    }
    return buildPathRegexFromPaths(selectedPaths);
  }, [pathFilterMode, includePathRegex, selectedPaths, specEndpoints.length]);

  const activeRun = useMemo(() => {
    if (selectedRunId) {
      const found = contractRuns.find((r) => r.id === selectedRunId);
      if (found) return found;
    }
    return contractRuns[0] ?? null;
  }, [contractRuns, selectedRunId]);

  async function handleLaunchSchemathesis() {
    if (!effectiveSpecId) {
      message.warning("请先在「API 库」中导入 OpenAPI 3.x 规范");
      return;
    }
    if (!effectiveEnvId) {
      message.warning("请先配置并选择测试环境");
      return;
    }
    setLaunching(true);
    try {
      const runtimeAuth = buildRuntimeAuthPayload(authDraft, { ignoreVariables: true });
      const res = await apiV2Fetch<{ job: ApiV2JobRecord }>("/api/api-v2/jobs/schemathesis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          specId: effectiveSpecId,
          environmentId: effectiveEnvId,
          maxExamples,
          ...(effectiveIncludePathRegex ? { includePathRegex: effectiveIncludePathRegex } : {}),
          ...(approvedSuiteId ? { approvedSuiteId } : {}),
          ...(runtimeAuth ? { runtimeAuth } : {}),
        }),
      });
      message.info("Schemathesis 契约探索后台任务已启动，可在顶部任务条查看进度");
      onJobStarted(res.job);
    } catch (err) {
      message.error(err instanceof Error ? err.message : "启动 Schemathesis 探索失败");
    } finally {
      setLaunching(false);
    }
  }

  async function copyText(content: string) {
    try {
      await navigator.clipboard.writeText(content);
      message.success("已复制复现命令");
    } catch {
      message.warning("当前环境不支持自动剪贴板，请手动复制");
    }
  }

  return (
    <div className="api-v2-tab-root">
      {/* Top Configuration Card */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="flex-start" gap={12} wrap style={{ marginBottom: 12 }}>
          <div>
            <Space size={6}>
              <ExperimentOutlined />
              <Text strong style={{ fontSize: 14 }}>Schemathesis 自动化契约探索</Text>
            </Space>
            <div>
              <Text type="secondary" style={{ fontSize: 12.5 }}>
                基于项目 API 库中的 OpenAPI 3.x 规范自动生成边界与属性测试请求，检测 5xx、状态码违规与 Schema 漂移。
              </Text>
            </div>
          </div>
          <Button
            type="primary"
            icon={<ThunderboltOutlined />}
            loading={launching}
            disabled={!effectiveSpecId || !effectiveEnvId}
            onClick={() => void handleLaunchSchemathesis()}
          >
            启动 Schemathesis 探索
          </Button>
        </Flex>

        {specs.length === 0 && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="API 库中暂无 OpenAPI 3.x 规范"
            description="请先前往「API 库」上传、从 URL 导入或同步知识库中的 OpenAPI 3.x 文件。"
          />
        )}

        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div className="api-v2-three-col">
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>OpenAPI 3.x 规范</Text>
              <Select
                size="small"
                placeholder="选择 OpenAPI Spec"
                style={{ width: "100%" }}
                value={effectiveSpecId || undefined}
                onChange={(nextSpecId) => {
                  setSpecId(nextSpecId);
                  setSelectedPaths([]);
                  setIncludePathRegex("");
                }}
                options={specs.map((s) => ({
                  value: s.id,
                  label: `${s.name} (rev ${s.revision} · ${s.operationCount} 接口)`,
                }))}
              />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>目标测试环境</Text>
              <Select
                size="small"
                placeholder="选择测试环境"
                style={{ width: "100%" }}
                value={effectiveEnvId || undefined}
                onChange={setEnvironmentId}
                options={environments.map((env) => ({
                  value: env.id,
                  label: `${env.name} (${env.baseUrl})`,
                }))}
              />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                每接口最大生成样本数（1–100）
              </Text>
              <InputNumber
                size="small"
                min={1}
                max={100}
                style={{ width: "100%" }}
                value={maxExamples}
                onChange={(v) => setMaxExamples(v ?? 20)}
              />
            </div>
          </div>

          <div className="api-v2-two-col">
            <div>
              <Flex justify="space-between" align="center" gap={6} wrap style={{ marginBottom: 4 }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  探索接口范围（默认全部接口，可多选）
                </Text>
                <Space size={4}>
                  {pathFilterMode === "picker" && specEndpoints.length > 0 && (
                    <>
                      <Button
                        size="small"
                        type="link"
                        style={{ padding: "0 4px", height: "auto", fontSize: 11.5 }}
                        onClick={() => {
                          const businessPaths = specEndpoints
                            .filter((item) => item.isBusiness)
                            .map((item) => item.path);
                          if (businessPaths.length === 0) {
                            message.warning("当前规范未匹配到业务接口（全部为健康检查/鉴权/管理端点），请手动勾选或切到高级正则");
                            return;
                          }
                          setSelectedPaths(businessPaths);
                          setIncludePathRegex("");
                        }}
                      >
                        仅选业务接口
                      </Button>
                      {selectedPaths.length > 0 && (
                        <Button
                          size="small"
                          type="link"
                          style={{ padding: "0 4px", height: "auto", fontSize: 11.5 }}
                          onClick={() => {
                            setSelectedPaths([]);
                            setIncludePathRegex("");
                          }}
                        >
                          重置为全部
                        </Button>
                      )}
                    </>
                  )}
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: "0 4px", height: "auto", fontSize: 11.5 }}
                    onClick={() =>
                      setPathFilterMode((prev) => {
                        const next = prev === "picker" ? "regex" : "picker";
                        if (next === "regex") {
                          setIncludePathRegex(
                            selectedPaths.length > 0 && selectedPaths.length < specEndpoints.length
                              ? buildPathRegexFromPaths(selectedPaths)
                              : "",
                          );
                        }
                        return next;
                      })
                    }
                  >
                    {pathFilterMode === "picker" ? "高级：手写正则" : "切回接口勾选"}
                  </Button>
                </Space>
              </Flex>
              {pathFilterMode === "picker" ? (
                <>
                  <Select
                    mode="multiple"
                    size="small"
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    maxTagCount="responsive"
                    style={{ width: "100%" }}
                    placeholder={`留空则探索当前规范全部 ${specEndpoints.length} 个接口`}
                    value={selectedPaths}
                    onChange={(next) => {
                      setSelectedPaths(next);
                      setIncludePathRegex("");
                    }}
                    options={specEndpoints.map((item) => ({
                      value: item.path,
                      label: item.label,
                    }))}
                  />
                  <Text type="secondary" style={{ fontSize: 11.5, display: "block", marginTop: 4 }}>
                    {selectedPaths.length === 0
                      ? `当前范围：全部 ${specEndpoints.length} 个接口（点右上角「仅选业务接口」可一键排除 /health、/auth、/admin 等非业务端点）。`
                      : `已选 ${selectedPaths.length} / ${specEndpoints.length} 个接口，底层自动生成路径匹配规则，无需手写正则。`}
                  </Text>
                </>
              ) : (
                <>
                  <Input
                    size="small"
                    className="mono-text"
                    placeholder="例如：^/v1/(orders|refunds)"
                    value={includePathRegex}
                    onChange={(e) => setIncludePathRegex(e.target.value)}
                  />
                  <Text type="secondary" style={{ fontSize: 11.5, display: "block", marginTop: 4 }}>
                    高级模式：直接传递 Schemathesis <Text code>--include-path-regex</Text> 正则表达式。
                  </Text>
                </>
              )}
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                绑定冻结用例集（approvedSuiteId，选填）
              </Text>
              <Select
                size="small"
                allowClear
                placeholder="不绑定（强制 debug 探索模式）"
                style={{ width: "100%" }}
                value={approvedSuiteId || undefined}
                onChange={(v) => setApprovedSuiteId(v ?? "")}
                options={approvedV2Suites.map((s) => ({
                  value: s.id,
                  label: `${s.planTitle || "测试设计"} · v${s.version}（${s.caseCount} 条）`,
                }))}
              />
              <Text type="secondary" style={{ fontSize: 11.5, display: "block", marginTop: 4 }}>
                未绑定冻结用例集时强制为 <Text code>debug</Text> 探索模式，不进入 OPA 发布门禁。
              </Text>
            </div>
          </div>

          <RuntimeAuthPanel value={authDraft} onChange={setAuthDraft} compact hideVariables />
        </Space>
      </div>

      {/* History & Failure Inspector */}
      <div className="api-v2-split">
        <div className="geist-list-frame api-v2-sidebar">
          <div className="geist-list-header">
            <span>契约探索记录</span>
            <span className="tabular-nums">{contractRuns.length} 次</span>
          </div>
          <div className="api-v2-list-scroll">
            {contractRuns.length === 0 ? (
              <div className="api-v2-empty-pad">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无契约探索运行记录" />
              </div>
            ) : (
              contractRuns.map((run) => {
                const examples = readNumberSummary(run.summary, "generatedExamples");
                return (
                  <button
                    key={run.id}
                    type="button"
                    className={`api-v2-list-item${activeRun?.id === run.id ? " is-active" : ""}`}
                    onClick={() => setSelectedRunId(run.id)}
                  >
                    <Flex align="center" justify="space-between" gap={6}>
                      <Flex align="center" gap={6} style={{ minWidth: 0, flex: 1 }}>
                        <span className={`geist-dot geist-dot--${run.status === "passed" ? "ok" : "danger"}`} />
                        <span className="api-v2-list-title" title={run.specName}>{run.specName}</span>
                      </Flex>
                      <Tag color={run.runMode === "regression" ? "blue" : "default"} style={{ margin: 0, fontSize: 11 }}>
                        {run.runMode}
                      </Tag>
                    </Flex>
                    <Flex align="center" justify="space-between" gap={6}>
                      <Text type="secondary" style={{ fontSize: 11.5 }} className="tabular-nums">
                        样本 {examples} · 通过 {run.passedChecks} · 失败 {run.failedChecks}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 11 }} className="tabular-nums">
                        {formatShortTime(run.startedAt)}
                      </Text>
                    </Flex>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="api-v2-detail-pane">
          {activeRun ? (
            <div className="geist-list-frame api-v2-panel">
              <Flex justify="space-between" align="flex-start" gap={8} wrap style={{ marginBottom: 12 }}>
                <div>
                  <Flex align="center" gap={8} wrap>
                    <Text strong style={{ fontSize: 14 }}>{activeRun.specName} (rev {activeRun.specRevision})</Text>
                    <Tag color={activeRun.status === "passed" ? "green" : "red"} style={{ margin: 0 }}>
                      {activeRun.status.toUpperCase()}
                    </Tag>
                    <Tag color={activeRun.runMode === "regression" ? "blue" : "default"} style={{ margin: 0 }}>
                      {activeRun.runMode === "regression" ? "正式回归" : "Debug 探索"}
                    </Tag>
                  </Flex>
                  <Text type="secondary" className="mono-text" style={{ fontSize: 12 }}>
                    {activeRun.targetBaseUrl} · 样本 {readNumberSummary(activeRun.summary, "generatedExamples")} · 通过 {activeRun.passedChecks} · 失败 {activeRun.failedChecks} · {formatDurationMs(activeRun.durationMs)}
                  </Text>
                </div>
                {activeRun.status !== "passed" && (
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

              {activeRun.error && (
                <Alert type="error" showIcon message={activeRun.error} style={{ marginBottom: 12 }} />
              )}

              <Table<ApiV2ContractRunItem>
                size="small"
                rowKey={(item, idx) => `${item.operation}-${idx ?? 0}`}
                pagination={{ pageSize: 10, showSizeChanger: false }}
                dataSource={activeRun.items}
                locale={{ emptyText: "无详细检查项" }}
                expandable={{
                  expandedRowRender: (item) => (
                    <Space direction="vertical" size={8} style={{ width: "100%" }}>
                      {item.checks && item.checks.length > 0 && (
                        <Flex gap={6} wrap>
                          {item.checks.map((c, idx) => (
                            <Tag key={idx} color="red">{c}</Tag>
                          ))}
                        </Flex>
                      )}
                      {item.reproduction && (
                        <div>
                          <Flex justify="space-between" align="center" style={{ marginBottom: 4 }}>
                            <Text strong style={{ fontSize: 12 }}>已脱敏 curl 复现命令</Text>
                            <Button
                              size="small"
                              icon={<CopyOutlined />}
                              onClick={() => void copyText(item.reproduction ?? "")}
                            >
                              复制 curl
                            </Button>
                          </Flex>
                          <pre className="api-v2-code-pre">{item.reproduction}</pre>
                        </div>
                      )}
                      {(item.request || item.response) && (
                        <div className="api-v2-two-col">
                          {item.request && (
                            <div>
                              <Text type="secondary" style={{ fontSize: 11.5 }}>请求摘要</Text>
                              <pre className="api-v2-code-pre">{item.request}</pre>
                            </div>
                          )}
                          {item.response && (
                            <div>
                              <Text type="secondary" style={{ fontSize: 11.5 }}>响应摘要</Text>
                              <pre className="api-v2-code-pre">{item.response}</pre>
                            </div>
                          )}
                        </div>
                      )}
                      {item.detail && (
                        <div>
                          <Text type="secondary" style={{ fontSize: 11.5 }}>详情</Text>
                          <pre className="api-v2-code-pre">{item.detail}</pre>
                        </div>
                      )}
                    </Space>
                  ),
                }}
                columns={[
                  {
                    title: "状态",
                    dataIndex: "status",
                    width: 82,
                    render: (st: ApiV2ContractRunItem["status"]) => (
                      <Tag color={st === "passed" ? "green" : "red"} style={{ margin: 0 }}>{st}</Tag>
                    ),
                  },
                  {
                    title: "接口操作",
                    dataIndex: "operation",
                    render: (op: string) => <span className="mono-text" style={{ fontSize: 12 }}>{op}</span>,
                  },
                  {
                    title: "失败原因 / 检查项",
                    dataIndex: "failureType",
                    width: 260,
                    render: (ft: string | undefined, item: ApiV2ContractRunItem) =>
                      item.checks && item.checks.length > 0 ? (
                        <Flex gap={4} wrap>
                          {item.checks.map((c, idx) => (
                            <Tag
                              key={idx}
                              color="orange"
                              style={{ margin: 0, fontSize: 11.5, whiteSpace: "normal", wordBreak: "break-word" }}
                            >
                              {c}
                            </Tag>
                          ))}
                        </Flex>
                      ) : ft ? (
                        <Tag color="orange" style={{ margin: 0 }}>{ft}</Tag>
                      ) : (
                        <Text type="secondary">—</Text>
                      ),
                  },
                  {
                    title: "耗时",
                    dataIndex: "durationMs",
                    width: 90,
                    render: (ms: number) => <span className="tabular-nums">{formatDurationMs(ms)}</span>,
                  },
                ]}
              />

              {readStringSummary(activeRun.summary, "runnerOutput") && (
                <div style={{ marginTop: 12 }}>
                  <Collapse
                    size="small"
                    items={[
                      {
                        key: "runnerOutput",
                        label: "Schemathesis Runner 输出日志（已脱敏）",
                        children: (
                          <pre className="api-v2-code-pre">
                            {readStringSummary(activeRun.summary, "runnerOutput")}
                          </pre>
                        ),
                      },
                    ]}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="geist-list-frame api-v2-empty-pad">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="发起契约探索或选择左侧历史运行查看检查结果与复现命令" />
            </div>
          )}
        </div>
      </div>

      <Drawer
        title="API V2 契约探索失败智能诊断"
        width="min(760px, 100vw)"
        open={Boolean(diagnosisRunId)}
        onClose={() => setDiagnosisRunId("")}
        destroyOnClose
      >
        {diagnosisRunId && <ExecutionDiagnosis runKind="api_v2_contract" runId={diagnosisRunId} />}
      </Drawer>
    </div>
  );
}
