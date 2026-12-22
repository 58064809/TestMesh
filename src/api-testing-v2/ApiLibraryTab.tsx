import {
  CheckCircleOutlined,
  CloudDownloadOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  RobotOutlined,
  SearchOutlined,
  SendOutlined,
  SyncOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Collapse,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
  Upload,
  type UploadFile,
} from "antd";
import { useEffect, useMemo, useState } from "react";
import type { ProjectEnvironmentRecord } from "../types";
import RuntimeAuthPanel from "./RuntimeAuthPanel";
import {
  EMPTY_RUNTIME_AUTH,
  HTTP_METHODS,
  HTTP_METHOD_CLASS,
  apiV2Fetch,
  buildRuntimeAuthPayload,
  formatDurationMs,
  formatJsonSafe,
  parseOptionalJsonObject,
  parseOptionalStringRecord,
  type ApiEndpointSourceKind,
  type ApiHttpMethod,
  type ApiScenarioRunExecutionResult,
  type ApiV2EndpointRecord,
  type ApiV2JobRecord,
  type ApiV2ReferencingScenarioSummary,
  type ApiV2SpecRecord,
  type RuntimeAuthDraft,
} from "./types";

const { Text } = Typography;
const { TextArea } = Input;

const SOURCE_LABELS: Record<ApiEndpointSourceKind, string> = {
  openapi: "OpenAPI",
  ai_discovered: "AI 发现",
  manual: "手工",
};

interface ApiLibraryTabProps {
  projectId: string;
  specs: ApiV2SpecRecord[];
  endpoints: ApiV2EndpointRecord[];
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  onRefresh: () => Promise<void>;
  onJobStarted: (job: ApiV2JobRecord) => void;
  onOpenScenario: (scenarioId: string) => void;
}

interface EndpointFormValues {
  name: string;
  method: ApiHttpMethod;
  path: string;
  module: string;
  summary?: string;
  defaultHeadersText?: string;
  defaultQueryText?: string;
  defaultBodyText?: string;
}

interface EndpointDetailPaneProps {
  projectId: string;
  endpoint: ApiV2EndpointRecord;
  environments: ProjectEnvironmentRecord[];
  defaultEnvironmentId: string;
  onRefresh: () => Promise<void>;
  onEdit: (endpoint: ApiV2EndpointRecord) => void;
  onDeleted: () => void;
  onOpenScenario: (scenarioId: string) => void;
}

function EndpointDetailPane({
  projectId,
  endpoint,
  environments,
  defaultEnvironmentId,
  onRefresh,
  onEdit,
  onDeleted,
  onOpenScenario,
}: EndpointDetailPaneProps) {
  const { message } = AntdApp.useApp();

  const [impactScenarios, setImpactScenarios] = useState<ApiV2ReferencingScenarioSummary[]>([]);
  const [impactLoading, setImpactLoading] = useState(true);
  const [impactError, setImpactError] = useState("");
  const [markingAnchored, setMarkingAnchored] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Quick Send state (initialized from endpoint via key={`${endpoint.id}-${endpoint.updatedAt}`})
  const [envId, setEnvId] = useState<string>(defaultEnvironmentId || environments[0]?.id || "");
  const [authDraft, setAuthDraft] = useState<RuntimeAuthDraft>(EMPTY_RUNTIME_AUTH);
  const [pathOverride, setPathOverride] = useState<string>(endpoint.path);
  const [headersJson, setHeadersJson] = useState<string>(
    Object.keys(endpoint.defaultHeaders ?? {}).length > 0 ? formatJsonSafe(endpoint.defaultHeaders) : "{}",
  );
  const [queryJson, setQueryJson] = useState<string>(
    Object.keys(endpoint.defaultQuery ?? {}).length > 0 ? formatJsonSafe(endpoint.defaultQuery) : "{}",
  );
  const [bodyJson, setBodyJson] = useState<string>(
    endpoint.defaultBody !== undefined && endpoint.defaultBody !== null
      ? formatJsonSafe(endpoint.defaultBody)
      : "",
  );
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [sendResult, setSendResult] = useState<ApiScenarioRunExecutionResult | null>(null);

  useEffect(() => {
    let active = true;
    void apiV2Fetch<{ endpoint: ApiV2EndpointRecord; referencingScenarios: ApiV2ReferencingScenarioSummary[] }>(
      `/api/api-v2/endpoints/${encodeURIComponent(endpoint.id)}/impact?projectId=${encodeURIComponent(projectId)}`,
    )
      .then((res) => {
        if (!active) return;
        setImpactScenarios(res.referencingScenarios);
        setImpactError("");
      })
      .catch((err) => {
        if (!active) return;
        setImpactError(err instanceof Error ? err.message : "影响面查询失败");
      })
      .finally(() => {
        if (active) setImpactLoading(false);
      });
    return () => {
      active = false;
    };
  }, [endpoint.id, projectId]);

  async function handleMarkAnchored() {
    setMarkingAnchored(true);
    try {
      await apiV2Fetch(`/api/api-v2/endpoints/${encodeURIComponent(endpoint.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, anchored: true }),
      });
      message.success("已标记该接口为已核对");
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "标记已核对失败");
    } finally {
      setMarkingAnchored(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      await apiV2Fetch(
        `/api/api-v2/endpoints/${encodeURIComponent(endpoint.id)}?projectId=${encodeURIComponent(projectId)}`,
        { method: "DELETE" },
      );
      message.success("接口已删除");
      onDeleted();
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "删除接口失败");
    } finally {
      setDeleting(false);
    }
  }

  async function handleQuickSend() {
    const targetEnvId = envId || defaultEnvironmentId || environments[0]?.id || "";
    if (!targetEnvId) {
      setSendError("请先选择或配置测试环境");
      return;
    }
    setSending(true);
    setSendError("");
    try {
      const headers = parseOptionalStringRecord(headersJson, "Headers");
      const query = parseOptionalJsonObject(queryJson, "Query");
      let jsonBody: unknown = undefined;
      if (bodyJson.trim()) {
        try {
          jsonBody = JSON.parse(bodyJson);
        } catch (err) {
          throw new Error(`Request Body 不是合法 JSON：${err instanceof Error ? err.message : "格式错误"}`, { cause: err });
        }
      }
      const reqOverride: Record<string, unknown> = {};
      if (pathOverride.trim() && pathOverride.trim() !== endpoint.path) {
        reqOverride.path = pathOverride.trim();
      }
      if (headers && Object.keys(headers).length > 0) reqOverride.headers = headers;
      if (query && Object.keys(query).length > 0) reqOverride.query = query;
      if (jsonBody !== undefined) reqOverride.json = jsonBody;

      const runtimeAuth = buildRuntimeAuthPayload(authDraft);
      const res = await apiV2Fetch<{ result: ApiScenarioRunExecutionResult }>(
        `/api/api-v2/endpoints/${encodeURIComponent(endpoint.id)}/quick-send`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            environmentId: targetEnvId,
            ...(runtimeAuth ? { runtimeAuth } : {}),
            ...(Object.keys(reqOverride).length > 0 ? { request: reqOverride } : {}),
          }),
        },
      );
      setSendResult(res.result);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Quick Send 请求失败");
    } finally {
      setSending(false);
    }
  }

  const quickStep = sendResult?.items[0];
  const responseSchemaKeys = Object.keys(endpoint.responseSchemas ?? {});

  return (
    <div className="api-v2-detail-stack">
      {/* Header */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="flex-start" gap={12} wrap>
          <div style={{ minWidth: 0, flex: "1 1 320px" }}>
            <Flex align="center" gap={8} wrap>
              <span className={`api-v2-method-badge ${HTTP_METHOD_CLASS[endpoint.method]}`}>
                {endpoint.method}
              </span>
              <span className="api-v2-path-title mono-text">{endpoint.path}</span>
              <Tag style={{ margin: 0 }}>{endpoint.module || "default"}</Tag>
              <Tag style={{ margin: 0 }}>{SOURCE_LABELS[endpoint.sourceKind]}</Tag>
              {endpoint.anchored ? (
                <Tag color="green" style={{ margin: 0 }}>已核对</Tag>
              ) : (
                <Tag color="orange" style={{ margin: 0 }}>待核对</Tag>
              )}
              {endpoint.deprecated && <Tag color="red" style={{ margin: 0 }}>已废弃</Tag>}
            </Flex>
            <div style={{ marginTop: 8 }}>
              <Text strong style={{ fontSize: 14 }}>{endpoint.name}</Text>
              {endpoint.summary && (
                <div>
                  <Text type="secondary" style={{ fontSize: 12.5 }}>{endpoint.summary}</Text>
                </div>
              )}
            </div>
          </div>
          <Space size={6} wrap>
            {!endpoint.anchored && (
              <Button
                size="small"
                icon={<CheckCircleOutlined />}
                loading={markingAnchored}
                onClick={() => void handleMarkAnchored()}
              >
                标记已核对
              </Button>
            )}
            <Button size="small" icon={<EditOutlined />} onClick={() => onEdit(endpoint)}>
              编辑
            </Button>
            <Popconfirm
              title="确定删除该接口？"
              description="若存在场景引用该接口，将导致对应场景标记为上游变更。"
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
      </div>

      {/* Impact Card */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
          <Text strong style={{ fontSize: 13 }}>影响面（引用该接口的 TestCase / 组件）</Text>
          <span className="asset-id-chip tabular-nums">引用 {impactScenarios.length}</span>
        </Flex>
        {impactLoading ? (
          <Spin size="small" />
        ) : impactError ? (
          <Alert type="warning" showIcon message={impactError} />
        ) : impactScenarios.length === 0 ? (
          <Text type="secondary" style={{ fontSize: 12.5 }}>暂无 TestCase 或公共组件引用该接口。</Text>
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
                <Tag color={sc.status === "approved" ? "green" : "default"} style={{ margin: 0, fontSize: 11 }}>
                  {sc.assetKind === "component" ? "组件" : sc.status === "approved" ? "已冻结" : "草稿"}
                </Tag>
              </button>
            ))}
          </Flex>
        )}
      </div>

      {/* Contract Details */}
      <div className="geist-list-frame api-v2-panel">
        <Text strong style={{ fontSize: 13, display: "block", marginBottom: 10 }}>契约详情</Text>
        {endpoint.parameters.length > 0 ? (
          <Table
            size="small"
            pagination={false}
            rowKey={(p) => `${p.in}-${p.name}`}
            dataSource={endpoint.parameters}
            style={{ marginBottom: 12 }}
            columns={[
              { title: "参数名", dataIndex: "name", render: (v: string) => <span className="mono-text">{v}</span> },
              { title: "位置", dataIndex: "in", width: 90, render: (v: string) => <Tag>{v}</Tag> },
              {
                title: "必填",
                dataIndex: "required",
                width: 72,
                render: (v: boolean) => (v ? <Tag color="red">必填</Tag> : <Tag>可选</Tag>),
              },
              {
                title: "类型 / 说明",
                key: "desc",
                render: (_, p) => (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {typeof p.schema?.type === "string" ? `[${p.schema.type}] ` : ""}
                    {p.description || "—"}
                  </Text>
                ),
              },
            ]}
          />
        ) : (
          <Text type="secondary" style={{ fontSize: 12.5, display: "block", marginBottom: 10 }}>
            无路径 / Query / Header 参数声明。
          </Text>
        )}
        <Collapse
          size="small"
          items={[
            {
              key: "requestSchema",
              label: `Request Schema ${endpoint.requestSchema ? "(已定义)" : "(空)"}`,
              children: endpoint.requestSchema ? (
                <pre className="api-v2-code-pre">{formatJsonSafe(endpoint.requestSchema)}</pre>
              ) : (
                <Text type="secondary">无 Request Schema</Text>
              ),
            },
            {
              key: "responseSchemas",
              label: `Response Schemas (${responseSchemaKeys.length})`,
              children: responseSchemaKeys.length > 0 ? (
                <pre className="api-v2-code-pre">{formatJsonSafe(endpoint.responseSchemas)}</pre>
              ) : (
                <Text type="secondary">无 Response Schema</Text>
              ),
            },
          ]}
        />
      </div>

      {/* Quick Send */}
      <div className="geist-list-frame api-v2-panel">
        <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 12 }}>
          <div>
            <Text strong style={{ fontSize: 13 }}>单接口快速试跑（Quick Send）</Text>
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>
                仅用于即时调试验证，不写入回归运行记录或 OPA 门禁。
              </Text>
            </div>
          </div>
          <Space size={8} wrap>
            <Select
              size="small"
              aria-label="Quick Send 测试环境"
              placeholder="选择测试环境"
              style={{ minWidth: 200 }}
              value={envId || undefined}
              onChange={setEnvId}
              options={environments.map((env) => ({
                value: env.id,
                label: `${env.name} (${env.baseUrl})`,
              }))}
            />
            <Button
              type="primary"
              size="small"
              icon={<SendOutlined />}
              loading={sending}
              disabled={environments.length === 0}
              onClick={() => void handleQuickSend()}
            >
              发送请求
            </Button>
          </Space>
        </Flex>

        {environments.length === 0 && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 10 }}
            message="当前项目尚未配置测试环境"
            description="请先在「设置 → 项目管理」中添加测试环境 Base URL 后再试跑接口。"
          />
        )}

        <Space direction="vertical" size={10} style={{ width: "100%" }}>
          <RuntimeAuthPanel value={authDraft} onChange={setAuthDraft} compact />

          <div>
            <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
              路径覆写（相对路径，例如将 /users/{"{id}"} 替换为 /users/1001）
            </Text>
            <Input
              size="small"
              className="mono-text"
              value={pathOverride}
              onChange={(e) => setPathOverride(e.target.value)}
              placeholder={endpoint.path}
            />
          </div>

          <div className="api-v2-two-col">
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                Headers (JSON)
              </Text>
              <TextArea
                rows={3}
                className="mono-text"
                value={headersJson}
                onChange={(e) => setHeadersJson(e.target.value)}
                placeholder='{"X-Trace-Id": "demo"}'
              />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                Query 参数 (JSON)
              </Text>
              <TextArea
                rows={3}
                className="mono-text"
                value={queryJson}
                onChange={(e) => setQueryJson(e.target.value)}
                placeholder='{"page": 1}'
              />
            </div>
          </div>

          <div>
            <Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
              Request Body (JSON，可选)
            </Text>
            <TextArea
              rows={4}
              className="mono-text"
              value={bodyJson}
              onChange={(e) => setBodyJson(e.target.value)}
              placeholder='{"key": "value"}'
            />
          </div>

          {sendError && <Alert type="error" showIcon message={sendError} />}

          {quickStep && (
            <div className="api-v2-quick-result">
              <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 8 }}>
                <Space size={8} wrap>
                  <Tag
                    color={
                      quickStep.statusCode && quickStep.statusCode >= 200 && quickStep.statusCode < 300
                        ? "green"
                        : quickStep.statusCode && quickStep.statusCode >= 400
                          ? "red"
                          : "orange"
                    }
                  >
                    HTTP {quickStep.statusCode ?? "ERR"}
                  </Tag>
                  <Text className="mono-text" style={{ fontSize: 12 }}>
                    {quickStep.method} {quickStep.resolvedUrl}
                  </Text>
                </Space>
                <span className="asset-id-chip tabular-nums">{formatDurationMs(quickStep.durationMs)}</span>
              </Flex>

              {quickStep.error && (
                <Alert type="error" showIcon message={quickStep.error} style={{ marginBottom: 8 }} />
              )}

              <Collapse
                size="small"
                defaultActiveKey={["resBody"]}
                items={[
                  {
                    key: "resBody",
                    label: "响应正文（已脱敏）",
                    children: (
                      <pre className="api-v2-code-pre">
                        {quickStep.responseBodyPreview ? formatJsonSafe(quickStep.responseBodyPreview) : "(空响应)"}
                      </pre>
                    ),
                  },
                  {
                    key: "reqHeaders",
                    label: `请求头（已脱敏，${Object.keys(quickStep.requestHeaders ?? {}).length}）`,
                    children: (
                      <pre className="api-v2-code-pre">
                        {formatJsonSafe(quickStep.requestHeaders ?? {})}
                      </pre>
                    ),
                  },
                  {
                    key: "resHeaders",
                    label: `响应头（已脱敏，${Object.keys(quickStep.responseHeaders ?? {}).length}）`,
                    children: (
                      <pre className="api-v2-code-pre">
                        {formatJsonSafe(quickStep.responseHeaders ?? {})}
                      </pre>
                    ),
                  },
                ]}
              />
            </div>
          )}
        </Space>
      </div>
    </div>
  );
}

export default function ApiLibraryTab({
  projectId,
  specs,
  endpoints,
  environments,
  defaultEnvironmentId,
  onRefresh,
  onJobStarted,
  onOpenScenario,
}: ApiLibraryTabProps) {
  const { message } = AntdApp.useApp();

  const [moduleFilter, setModuleFilter] = useState<string>("");
  const [sourceFilter, setSourceFilter] = useState<ApiEndpointSourceKind | "">("");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string>("");

  // Upload OpenAPI modal
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadFiles, setUploadFiles] = useState<UploadFile[]>([]);
  const [uploading, setUploading] = useState(false);

  // Import URL modal
  const [importUrlOpen, setImportUrlOpen] = useState(false);
  const [importUrlValue, setImportUrlValue] = useState("");
  const [importUrlName, setImportUrlName] = useState("");
  const [importingUrl, setImportingUrl] = useState(false);

  // Sync knowledge / AI discover loading
  const [syncingKnowledge, setSyncingKnowledge] = useState(false);
  const [discovering, setDiscovering] = useState(false);

  // Manual create / edit endpoint modal
  const [endpointModalOpen, setEndpointModalOpen] = useState(false);
  const [editingEndpoint, setEditingEndpoint] = useState<ApiV2EndpointRecord | null>(null);
  const [savingEndpoint, setSavingEndpoint] = useState(false);
  const [endpointForm] = Form.useForm<EndpointFormValues>();

  const moduleOptions = useMemo(() => {
    const set = new Set<string>();
    for (const ep of endpoints) {
      if (ep.module) set.add(ep.module);
    }
    return Array.from(set).sort().map((m) => ({ value: m, label: m }));
  }, [endpoints]);

  const filteredEndpoints = useMemo(() => {
    const q = search.trim().toLowerCase();
    return endpoints.filter((ep) => {
      if (moduleFilter && ep.module !== moduleFilter) return false;
      if (sourceFilter && ep.sourceKind !== sourceFilter) return false;
      if (q) {
        const hay = `${ep.method} ${ep.path} ${ep.name} ${ep.module} ${ep.summary}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [endpoints, moduleFilter, sourceFilter, search]);

  const activeEndpoint = useMemo(() => {
    if (selectedId) {
      const found = filteredEndpoints.find((ep) => ep.id === selectedId)
        ?? endpoints.find((ep) => ep.id === selectedId);
      if (found) return found;
    }
    return filteredEndpoints[0] ?? null;
  }, [endpoints, filteredEndpoints, selectedId]);

  async function handleUploadOpenApi() {
    const rawFile = uploadFiles[0]?.originFileObj;
    if (!rawFile) {
      message.warning("请先选择 .yaml / .yml / .json 格式的 OpenAPI 3.x 文件");
      return;
    }
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("projectId", projectId);
      formData.append("file", rawFile);
      const res = await apiV2Fetch<{
        spec: ApiV2SpecRecord;
        createdCount?: number;
        updatedCount?: number;
      }>("/api/api-v2/specs/upload", {
        method: "POST",
        body: formData,
      });
      message.success(`OpenAPI「${res.spec.name}」导入成功（共 ${res.spec.operationCount} 个接口）`);
      setUploadOpen(false);
      setUploadFiles([]);
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "上传 OpenAPI 失败");
    } finally {
      setUploading(false);
    }
  }

  async function handleImportUrl() {
    if (!importUrlValue.trim()) {
      message.warning("请输入 OpenAPI URL");
      return;
    }
    setImportingUrl(true);
    try {
      const res = await apiV2Fetch<{ spec: ApiV2SpecRecord }>("/api/api-v2/specs/import-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          url: importUrlValue.trim(),
          ...(importUrlName.trim() ? { name: importUrlName.trim() } : {}),
        }),
      });
      message.success(`已从 URL 导入「${res.spec.name}」（共 ${res.spec.operationCount} 个接口）`);
      setImportUrlOpen(false);
      setImportUrlValue("");
      setImportUrlName("");
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "从 URL 导入 OpenAPI 失败");
    } finally {
      setImportingUrl(false);
    }
  }

  async function handleSyncKnowledge() {
    setSyncingKnowledge(true);
    try {
      const res = await apiV2Fetch<{
        syncedCount: number;
        skippedCount: number;
        errors: Array<{ filename: string; error: string }>;
      }>("/api/api-v2/specs/sync-knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      if (res.errors.length > 0) {
        message.warning(
          `同步完成：新增 ${res.syncedCount} 份，跳过 ${res.skippedCount} 份，${res.errors.length} 份解析失败`,
        );
      } else {
        message.success(`同步完成：新增 ${res.syncedCount} 份 OpenAPI，跳过未变更 ${res.skippedCount} 份`);
      }
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "同步知识库 OpenAPI 失败");
    } finally {
      setSyncingKnowledge(false);
    }
  }

  async function handleDiscoverEndpoints() {
    setDiscovering(true);
    try {
      const res = await apiV2Fetch<{ job: ApiV2JobRecord }>("/api/api-v2/jobs/discover-endpoints", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      message.info("AI 发现接口后台任务已启动，可在顶部任务条查看实时进度");
      onJobStarted(res.job);
    } catch (err) {
      message.error(err instanceof Error ? err.message : "启动 AI 接口发现失败");
    } finally {
      setDiscovering(false);
    }
  }

  function openCreateEndpointModal() {
    setEditingEndpoint(null);
    endpointForm.setFieldsValue({
      name: "",
      method: "GET",
      path: "/",
      module: "default",
      summary: "",
      defaultHeadersText: "",
      defaultQueryText: "",
      defaultBodyText: "",
    });
    setEndpointModalOpen(true);
  }

  function openEditEndpointModal(ep: ApiV2EndpointRecord) {
    setEditingEndpoint(ep);
    endpointForm.setFieldsValue({
      name: ep.name,
      method: ep.method,
      path: ep.path,
      module: ep.module || "default",
      summary: ep.summary || "",
      defaultHeadersText: Object.keys(ep.defaultHeaders ?? {}).length > 0 ? formatJsonSafe(ep.defaultHeaders) : "",
      defaultQueryText: Object.keys(ep.defaultQuery ?? {}).length > 0 ? formatJsonSafe(ep.defaultQuery) : "",
      defaultBodyText: ep.defaultBody !== undefined && ep.defaultBody !== null ? formatJsonSafe(ep.defaultBody) : "",
    });
    setEndpointModalOpen(true);
  }

  async function handleSaveEndpoint() {
    let values: EndpointFormValues;
    try {
      values = await endpointForm.validateFields();
    } catch {
      return;
    }
    setSavingEndpoint(true);
    try {
      const defaultHeaders = parseOptionalStringRecord(values.defaultHeadersText ?? "", "默认 Headers");
      const defaultQuery = parseOptionalStringRecord(values.defaultQueryText ?? "", "默认 Query");
      let defaultBody: unknown = undefined;
      if (values.defaultBodyText?.trim()) {
        try {
          defaultBody = JSON.parse(values.defaultBodyText);
        } catch (err) {
          throw new Error(`默认 Body 不是合法 JSON：${err instanceof Error ? err.message : "格式错误"}`, { cause: err });
        }
      }

      if (editingEndpoint) {
        const res = await apiV2Fetch<{ endpoint: ApiV2EndpointRecord }>(
          `/api/api-v2/endpoints/${encodeURIComponent(editingEndpoint.id)}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              projectId,
              name: values.name.trim(),
              method: values.method,
              path: values.path.trim(),
              module: values.module.trim() || "default",
              summary: values.summary ?? "",
              defaultHeaders: defaultHeaders ?? {},
              defaultQuery: defaultQuery ?? {},
              defaultBody: defaultBody !== undefined ? defaultBody : null,
            }),
          },
        );
        setSelectedId(res.endpoint.id);
        message.success("接口已更新");
      } else {
        const res = await apiV2Fetch<{ endpoint: ApiV2EndpointRecord }>("/api/api-v2/endpoints", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            sourceKind: "manual",
            anchored: true,
            name: values.name.trim(),
            method: values.method,
            path: values.path.trim(),
            module: values.module.trim() || "default",
            summary: values.summary ?? "",
            ...(defaultHeaders ? { defaultHeaders } : {}),
            ...(defaultQuery ? { defaultQuery } : {}),
            ...(defaultBody !== undefined ? { defaultBody } : {}),
          }),
        });
        setSelectedId(res.endpoint.id);
        message.success("接口已创建");
      }
      setEndpointModalOpen(false);
      await onRefresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "保存接口失败");
    } finally {
      setSavingEndpoint(false);
    }
  }

  return (
    <div className="api-v2-tab-root">
      {/* Action Bar */}
      <Flex justify="space-between" align="center" gap={10} wrap>
        <Space size={8} wrap>
          <Button icon={<CloudUploadOutlined />} onClick={() => setUploadOpen(true)}>
            上传 OpenAPI 3.x
          </Button>
          <Button icon={<CloudDownloadOutlined />} onClick={() => setImportUrlOpen(true)}>
            从 URL 导入
          </Button>
          <Button
            icon={<SyncOutlined />}
            loading={syncingKnowledge}
            onClick={() => void handleSyncKnowledge()}
          >
            同步知识库 OpenAPI
          </Button>
          <Button
            icon={<RobotOutlined />}
            loading={discovering}
            onClick={() => void handleDiscoverEndpoints()}
          >
            AI 发现接口
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreateEndpointModal}>
            新建接口
          </Button>
        </Space>
        <Text type="secondary" style={{ fontSize: 12.5 }}>
          已纳管 {specs.length} 份 OpenAPI 规范 · {endpoints.length} 个接口
        </Text>
      </Flex>

      {/* Master-Detail Split */}
      <div className="api-v2-split">
        {/* Left List Pane */}
        <div className="geist-list-frame api-v2-sidebar">
          <div className="api-v2-sidebar-controls">
            <Input
              allowClear
              size="small"
              prefix={<SearchOutlined />}
              placeholder="搜索路径、名称或模块..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <Flex gap={6}>
              <Select
                size="small"
                allowClear
                placeholder="全部模块"
                style={{ flex: 1, minWidth: 0 }}
                value={moduleFilter || undefined}
                onChange={(v) => setModuleFilter(v ?? "")}
                options={moduleOptions}
              />
              <Select
                size="small"
                allowClear
                placeholder="全部来源"
                style={{ width: 108 }}
                value={sourceFilter || undefined}
                onChange={(v) => setSourceFilter((v ?? "") as ApiEndpointSourceKind | "")}
                options={[
                  { value: "openapi", label: "OpenAPI" },
                  { value: "ai_discovered", label: "AI 发现" },
                  { value: "manual", label: "手工" },
                ]}
              />
            </Flex>
          </div>

          <div className="api-v2-list-scroll">
            {filteredEndpoints.length === 0 ? (
              <div className="api-v2-empty-pad">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={endpoints.length === 0 ? "暂无接口，可上传 OpenAPI 或点击「AI 发现接口」" : "无匹配接口"}
                />
              </div>
            ) : (
              filteredEndpoints.map((ep) => {
                const isActive = activeEndpoint?.id === ep.id;
                return (
                  <button
                    key={ep.id}
                    type="button"
                    className={`api-v2-list-item${isActive ? " is-active" : ""}`}
                    onClick={() => setSelectedId(ep.id)}
                  >
                    <Flex align="center" justify="space-between" gap={6}>
                      <Flex align="center" gap={6} style={{ minWidth: 0, flex: 1 }}>
                        <span className={`api-v2-method-badge api-v2-method-badge--sm ${HTTP_METHOD_CLASS[ep.method]}`}>
                          {ep.method}
                        </span>
                        <span className="api-v2-list-path mono-text" title={ep.path}>
                          {ep.path}
                        </span>
                      </Flex>
                      <span className="asset-id-chip tabular-nums" style={{ flexShrink: 0 }}>
                        引用 {ep.referencingScenarioCount}
                      </span>
                    </Flex>
                    <Flex align="center" justify="space-between" gap={6}>
                      <span className="api-v2-list-sub" title={ep.name}>
                        {ep.name}
                      </span>
                      <Space size={4}>
                        {!ep.anchored && (
                          <Tag color="orange" style={{ margin: 0, fontSize: 11, lineHeight: "16px" }}>
                            待核对
                          </Tag>
                        )}
                      </Space>
                    </Flex>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Detail Pane */}
        <div className="api-v2-detail-pane">
          {activeEndpoint ? (
            <EndpointDetailPane
              key={`${activeEndpoint.id}-${activeEndpoint.updatedAt}`}
              projectId={projectId}
              endpoint={activeEndpoint}
              environments={environments}
              defaultEnvironmentId={defaultEnvironmentId}
              onRefresh={onRefresh}
              onEdit={openEditEndpointModal}
              onDeleted={() => setSelectedId("")}
              onOpenScenario={onOpenScenario}
            />
          ) : (
            <div className="geist-list-frame api-v2-empty-pad">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择左侧接口查看契约详情、影响面与 Quick Send 试跑" />
            </div>
          )}
        </div>
      </div>

      {/* Upload OpenAPI Modal */}
      <Modal
        title="上传 OpenAPI 3.x 规范"
        open={uploadOpen}
        confirmLoading={uploading}
        okText="上传并解析"
        cancelText="取消"
        onOk={() => void handleUploadOpenApi()}
        onCancel={() => {
          if (!uploading) {
            setUploadOpen(false);
            setUploadFiles([]);
          }
        }}
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <Text type="secondary">
            支持 OpenAPI 3.0 / 3.1 的 <Text code>.yaml</Text>、<Text code>.yml</Text> 或 <Text code>.json</Text> 文件，解析后自动同步接口至项目 API 库。
          </Text>
          <Upload.Dragger
            accept=".yaml,.yml,.json"
            maxCount={1}
            fileList={uploadFiles}
            beforeUpload={() => false}
            onChange={({ fileList }) => setUploadFiles(fileList.slice(-1))}
          >
            <p className="ant-upload-drag-icon">
              <CloudUploadOutlined />
            </p>
            <p className="ant-upload-text">点击或拖拽 OpenAPI 3.x 文件到此区域</p>
            <p className="ant-upload-hint">单文件不超过 2MB</p>
          </Upload.Dragger>
        </Space>
      </Modal>

      {/* Import from URL Modal */}
      <Modal
        title="从远程 URL 导入 OpenAPI 3.x"
        open={importUrlOpen}
        confirmLoading={importingUrl}
        okText="拉取并导入"
        cancelText="取消"
        onOk={() => void handleImportUrl()}
        onCancel={() => {
          if (!importingUrl) setImportUrlOpen(false);
        }}
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>OpenAPI URL</Text>
            <Input
              placeholder="https://api.example.com/openapi.json"
              value={importUrlValue}
              onChange={(e) => setImportUrlValue(e.target.value)}
            />
          </div>
          <div>
            <Text strong style={{ fontSize: 12.5, display: "block", marginBottom: 4 }}>规范名称（选填）</Text>
            <Input
              placeholder="留空则使用 OpenAPI info.title"
              value={importUrlName}
              onChange={(e) => setImportUrlName(e.target.value)}
            />
          </div>
        </Space>
      </Modal>

      {/* Manual Create / Edit Endpoint Modal */}
      <Modal
        title={editingEndpoint ? "编辑接口" : "新建手工接口"}
        open={endpointModalOpen}
        width={600}
        confirmLoading={savingEndpoint}
        okText="保存"
        cancelText="取消"
        onOk={() => void handleSaveEndpoint()}
        onCancel={() => {
          if (!savingEndpoint) setEndpointModalOpen(false);
        }}
      >
        <Form form={endpointForm} layout="vertical" size="small">
          <Flex gap={10}>
            <Form.Item name="method" label="Method" rules={[{ required: true }]} style={{ width: 130 }}>
              <Select options={HTTP_METHODS.map((m) => ({ value: m, label: m }))} />
            </Form.Item>
            <Form.Item
              name="path"
              label="相对路径（必须以 / 开头）"
              rules={[{ required: true, message: "请输入以 / 开头的相对路径" }]}
              style={{ flex: 1 }}
            >
              <Input className="mono-text" placeholder="/api/v1/orders/{id}" />
            </Form.Item>
          </Flex>
          <Flex gap={10}>
            <Form.Item
              name="name"
              label="接口名称"
              rules={[{ required: true, message: "请输入接口名称" }]}
              style={{ flex: 1 }}
            >
              <Input placeholder="查询订单详情" />
            </Form.Item>
            <Form.Item name="module" label="所属模块" style={{ width: 160 }}>
              <Input placeholder="orders" />
            </Form.Item>
          </Flex>
          <Form.Item name="summary" label="说明">
            <Input placeholder="接口用途与契约简述" />
          </Form.Item>
          <Flex gap={10}>
            <Form.Item name="defaultHeadersText" label="默认 Headers (JSON)" style={{ flex: 1 }}>
              <TextArea rows={2} className="mono-text" placeholder='{"Accept": "application/json"}' />
            </Form.Item>
            <Form.Item name="defaultQueryText" label="默认 Query (JSON)" style={{ flex: 1 }}>
              <TextArea rows={2} className="mono-text" placeholder='{"limit": "20"}' />
            </Form.Item>
          </Flex>
          <Form.Item name="defaultBodyText" label="默认 Body (JSON)">
            <TextArea rows={3} className="mono-text" placeholder='{"amount": 100}' />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
