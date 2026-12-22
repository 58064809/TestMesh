import { ReloadOutlined } from "@ant-design/icons";
import { Alert, Button, Card, Col, Empty, Flex, Row, Select, Space, Statistic, Table, Tag, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";

const { Text, Title } = Typography;

type ExecutionKind =
  | "api_schema"
  | "api_scenario"
  | "api_v2_scenario"
  | "api_v2_suite"
  | "api_v2_contract"
  | "web"
  | "mobile"
  | "performance"
  | "security";
type ExecutionStatus = "running" | "passed" | "failed" | "error" | "completed";
type ExecutionRecord = {
  id: string; kind: ExecutionKind; label: string; engine: string; projectId: string; environmentId: string;
  scope: "project" | "legacy_unscoped"; status: ExecutionStatus; startedAt: string; finishedAt: string | null;
  durationMs: number | null; passed: number; failed: number; skipped: number; summary: string;
  module: "api" | "ui" | "app" | "performance" | "security";
};

const kindLabels: Record<ExecutionKind, string> = {
  api_schema: "API 契约",
  api_scenario: "API 场景",
  api_v2_scenario: "API V2 用例",
  api_v2_suite: "API V2 套件",
  api_v2_contract: "API V2 契约",
  web: "Web",
  mobile: "移动端",
  performance: "性能",
  security: "安全",
};
const statusMeta: Record<ExecutionStatus, { label: string; color: string }> = {
  running: { label: "运行中", color: "processing" }, passed: { label: "通过", color: "success" },
  completed: { label: "已完成", color: "blue" }, failed: { label: "失败", color: "error" }, error: { label: "异常", color: "error" },
};

function formatDuration(value: number | null): string {
  if (value === null) return "—";
  if (value < 1000) return `${value} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  return `${(value / 60_000).toFixed(1)} min`;
}

export default function ExecutionCenter() {
  const [records, setRecords] = useState<ExecutionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [kind, setKind] = useState<ExecutionKind | "">("");
  const [status, setStatus] = useState<ExecutionStatus | "">("");
  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const response = await fetch("/api/executions", { cache: "no-store" });
      const body = await response.json() as ExecutionRecord[] | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error || "执行记录加载失败" : "执行记录加载失败");
      setRecords(body as ExecutionRecord[]);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "执行记录加载失败"); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => {
    let active = true;
    void fetch("/api/executions", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json() as ExecutionRecord[] | { error?: string };
        if (!response.ok) throw new Error("error" in body ? body.error || "执行记录加载失败" : "执行记录加载失败");
        return body as ExecutionRecord[];
      })
      .then((items) => { if (active) { setRecords(items); setError(""); } })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : "执行记录加载失败"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  const visible = useMemo(() => records.filter((item) => (!kind || item.kind === kind) && (!status || item.status === status)), [kind, records, status]);
  const running = records.filter((item) => item.status === "running").length;
  const successful = records.filter((item) => item.status === "passed" || item.status === "completed").length;
  const unsuccessful = records.filter((item) => item.status === "failed" || item.status === "error").length;
  const unscoped = records.filter((item) => item.scope === "legacy_unscoped").length;

  return <div className="execution-center-page">
    <Flex justify="space-between" align="flex-start" gap={16} wrap>
      <div><Title level={3}>执行中心</Title><Text type="secondary">统一查看各测试引擎产生的真实 TestRun；运行仍从对应测试模块发起。</Text></div>
      <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>刷新</Button>
    </Flex>
    {error && <Alert type="error" showIcon message="执行记录加载失败" description={error} />}
    {unscoped > 0 && <Alert type="warning" showIcon message={`${unscoped} 条历史运行没有项目归属`} description="这些是旧版移动端、性能或安全运行，仍可查看，但不会伪装成当前项目证据。后续新执行需要补齐统一项目契约。" />}
    <Row gutter={[12, 12]}>
      <Col xs={12} lg={6}><Card size="small"><Statistic title="全部运行" value={records.length} /></Card></Col>
      <Col xs={12} lg={6}><Card size="small"><Statistic title="运行中" value={running} valueStyle={{ color: "#1677c8" }} /></Card></Col>
      <Col xs={12} lg={6}><Card size="small"><Statistic title="通过 / 完成" value={successful} valueStyle={{ color: "#087f6b" }} /></Card></Col>
      <Col xs={12} lg={6}><Card size="small"><Statistic title="失败 / 异常" value={unsuccessful} valueStyle={{ color: unsuccessful ? "#cf1322" : undefined }} /></Card></Col>
    </Row>
    <Card className="execution-list-card" title="TestRun" extra={<Space wrap>
      <Select allowClear placeholder="全部测试类型" value={kind || undefined} onChange={(value) => setKind(value ?? "")} style={{ width: 150 }} options={Object.entries(kindLabels).map(([value, label]) => ({ value, label }))} />
      <Select allowClear placeholder="全部状态" value={status || undefined} onChange={(value) => setStatus(value ?? "")} style={{ width: 130 }} options={Object.entries(statusMeta).map(([value, item]) => ({ value, label: item.label }))} />
    </Space>}>
      <Table<ExecutionRecord>
        rowKey={(item) => `${item.kind}-${item.id}`}
        loading={loading}
        dataSource={visible}
        pagination={{ pageSize: 12, showSizeChanger: false, showTotal: (total) => `共 ${total} 条` }}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无符合条件的 TestRun" /> }}
        columns={[
          { title: "状态", dataIndex: "status", width: 92, render: (value: ExecutionStatus) => <Tag color={statusMeta[value].color}>{statusMeta[value].label}</Tag> },
          { title: "测试", key: "test", render: (_, item) => <Space direction="vertical" size={1}><Text strong>{item.label}</Text><Space size={5}><Tag>{kindLabels[item.kind]}</Tag><Text type="secondary">{item.engine}</Text>{item.scope === "legacy_unscoped" && <Tag color="orange">未归属项目</Tag>}</Space></Space> },
          { title: "结果", key: "result", width: 180, render: (_, item) => <Space direction="vertical" size={1}><Text>{item.summary}</Text>{(item.passed + item.failed + item.skipped) > 0 && <Text type="secondary">通过 {item.passed} · 失败 {item.failed} · 跳过 {item.skipped}</Text>}</Space> },
          { title: "开始时间", dataIndex: "startedAt", width: 180, render: (value: string) => new Date(value).toLocaleString("zh-CN") },
          { title: "耗时", dataIndex: "durationMs", width: 100, render: formatDuration },
          { title: "操作", key: "action", width: 100, render: (_, item) => <Button type="link" onClick={() => window.dispatchEvent(new CustomEvent("testmesh:navigate", { detail: item.module }))}>打开模块</Button> },
        ]}
      />
    </Card>
  </div>;
}
