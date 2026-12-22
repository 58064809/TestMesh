import { CheckCircleOutlined, SaveOutlined } from "@ant-design/icons";
import { Alert, Button, Card, Checkbox, Empty, Input, Select, Space, Table, Tag, Typography } from "antd";
import { useEffect, useMemo, useState } from "react";
import { useSessionUser } from "./auth-context";

const { Text } = Typography;

type Verdict = "confirmed_match" | "novel_valid" | "invalid" | "duplicate" | "known_false_positive";
type Row = {
  candidateId: string; goldId: string | null; verdict: Verdict | null;
  classificationCorrect: boolean | null; evidenceValid: boolean | null; notes: string;
};
type Gold = { id: string; classification: "explicit_open_issue" | "review_question" | "conditional_risk" | "false_positive"; summary: string };
type Candidate = { id: string; classification: string; issue_type: string; description: string; source_refs: string[]; confidence: number };
type Evaluation = {
  id: string; name: string; model: string; variant: "direct" | "testmesh"; contentSha256: string;
  revision: number; status: "candidate" | "approved"; rows: Row[];
  benchmark: { name: string; version: string; limitations: string[]; findings: Gold[] };
  output: { findings: Candidate[] };
  metrics: null | { recall: number; precision: number; classificationAccuracy: number; evidenceValidity: number; duplicateRate: number; formallyDecidable: boolean };
  createdBy: string; lastEditedBy: string; approvedBy: string | null; updatedAt: string;
  benchmarkApprovedBy: string | null; benchmarkApprovedAt: string | null;
};

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json() as T | { error?: string };
  if (!response.ok) throw new Error((body as { error?: string }).error || `请求失败（HTTP ${response.status}）`);
  return body as T;
}

const verdictOptions = [
  { value: "confirmed_match", label: "命中已知问题" },
  { value: "novel_valid", label: "新增有效问题" },
  { value: "invalid", label: "无效/误报" },
  { value: "duplicate", label: "重复问题" },
  { value: "known_false_positive", label: "命中已知反例" },
];

export default function RequirementReviewAdjudicationPanel() {
  const user = useSessionUser();
  const [items, setItems] = useState<Evaluation[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<{ id: string; revision: number; rows: Row[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/requirement-review-evaluations", { cache: "no-store", signal: controller.signal })
      .then((response) => readJson<Evaluation[]>(response))
      .then((result) => {
        if (controller.signal.aborted) return;
        setItems(result);
        setSelectedId((current) => result.some((item) => item.id === current) ? current : result[0]?.id ?? "");
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "无法读取裁决任务");
      });
    return () => controller.abort();
  }, []);

  const selected = useMemo(() => items.find((item) => item.id === selectedId), [items, selectedId]);
  const rows = draft && draft.id === selected?.id && draft.revision === selected.revision
    ? draft.rows : selected?.rows ?? [];
  const candidates = useMemo(() => new Map(selected?.output.findings.map((item) => [item.id, item]) ?? []), [selected]);
  const canApprove = user?.role === "admin" || user?.role === "approver";

  const changeRow = (candidateId: string, update: Partial<Row>) => {
    if (!selected) return;
    setDraft((current) => ({
      id: selected.id,
      revision: selected.revision,
      rows: (current?.id === selected.id && current.revision === selected.revision ? current.rows : selected.rows).map((row) => {
        if (row.candidateId !== candidateId) return row;
        const next = { ...row, ...update };
        if (update.verdict && update.verdict !== "confirmed_match" && update.verdict !== "known_false_positive") next.goldId = null;
        return next;
      }),
    }));
  };

  const save = async () => {
    if (!selected) return;
    setBusy(true); setError(undefined);
    try {
      const updated = await readJson<Evaluation>(await fetch(`/api/requirement-review-evaluations/${encodeURIComponent(selected.id)}/adjudication`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: selected.revision, expectedContentSha256: selected.contentSha256, rows }),
      }));
      setItems((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "保存失败"); }
    finally { setBusy(false); }
  };

  const approve = async () => {
    if (!selected) return;
    setBusy(true); setError(undefined);
    try {
      const updated = await readJson<Evaluation>(await fetch(`/api/requirement-review-evaluations/${encodeURIComponent(selected.id)}/approve`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: selected.revision, expectedContentSha256: selected.contentSha256 }),
      }));
      setItems((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "批准失败"); }
    finally { setBusy(false); }
  };

  const approveBenchmark = async () => {
    if (!selected) return;
    setBusy(true); setError(undefined);
    try {
      const updated = await readJson<Evaluation>(await fetch(`/api/requirement-review-evaluations/${encodeURIComponent(selected.id)}/approve-benchmark`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: selected.revision, expectedContentSha256: selected.contentSha256 }),
      }));
      setItems((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Benchmark 批准失败"); }
    finally { setBusy(false); }
  };

  return (
    <Card
      title="需求审查 Evaluator 人工校准"
      extra={selected && <Space><Tag>修订 {selected.revision}</Tag><Tag color={selected.status === "approved" ? "green" : "gold"}>{selected.status === "approved" ? "已批准" : "候选裁决"}</Tag></Space>}
    >
      <Space direction="vertical" size={12} style={{ width: "100%" }}>
        <Alert type="info" showIcon message="正式指标只能来自完整且已批准的人工裁决" description="自动匹配只提供定位建议；账号、候选内容哈希和修订号由服务端校验。其他人更新后，旧页面无法批准新版本。" />
        {error && <Alert type="error" showIcon message={error} />}
        {items.length === 0 ? <Empty description="尚无待校准评估；运行对照实验后会在这里形成裁决任务" /> : <>
          <Select
            style={{ width: "100%" }} value={selectedId} onChange={(id) => { setDraft(undefined); setSelectedId(id); }}
            options={items.map((item) => ({ value: item.id, label: `${item.name} · ${item.variant === "direct" ? "原文直喂" : "TestMesh"} · ${item.model} · r${item.revision}` }))}
          />
          {selected && <Space wrap>
            <Text>Benchmark：{selected.benchmark.name}@{selected.benchmark.version}</Text>
            <Tag color={selected.benchmarkApprovedBy ? "green" : "orange"}>{selected.benchmarkApprovedBy ? `金标已批准 · ${selected.benchmarkApprovedBy}` : "金标待批准"}</Tag>
            <Text type="secondary">最后编辑：{selected.lastEditedBy} · {new Date(selected.updatedAt).toLocaleString("zh-CN")}</Text>
            <Text code copyable={{ text: selected.contentSha256 }}>{selected.contentSha256.slice(0, 12)}…</Text>
          </Space>}
          <Table<Row>
            rowKey="candidateId" pagination={false} size="small" dataSource={rows} scroll={{ x: 1280 }}
            columns={[
              { title: "候选问题", width: 330, render: (_, row) => { const item = candidates.get(row.candidateId); return <Space direction="vertical" size={2}><Space><Tag>{row.candidateId}</Tag><Tag>{item?.issue_type}</Tag><Tag>{item?.classification}</Tag></Space><Text>{item?.description}</Text><Text type="secondary">证据：{item?.source_refs.join("、") || "无"}</Text></Space>; } },
              { title: "人工结论", width: 170, render: (_, row) => <Select disabled={selected?.status === "approved"} style={{ width: "100%" }} value={row.verdict} allowClear options={verdictOptions} onChange={(verdict: Verdict | null) => changeRow(row.candidateId, { verdict, goldId: null })} /> },
              { title: "对应 Gold/反例", width: 220, render: (_, row) => <Select disabled={selected?.status === "approved" || (row.verdict !== "confirmed_match" && row.verdict !== "known_false_positive")} style={{ width: "100%" }} value={row.goldId} allowClear options={(selected?.benchmark.findings ?? []).filter((gold) => row.verdict === "known_false_positive" ? gold.classification === "false_positive" : gold.classification !== "false_positive").map((gold) => ({ value: gold.id, label: `${gold.id} · ${gold.summary}` }))} onChange={(goldId) => changeRow(row.candidateId, { goldId })} /> },
              { title: "分类正确", width: 100, align: "center", render: (_, row) => <Checkbox disabled={selected?.status === "approved"} indeterminate={row.classificationCorrect === null} checked={row.classificationCorrect === true} onChange={(event) => changeRow(row.candidateId, { classificationCorrect: event.target.checked })} /> },
              { title: "证据有效", width: 100, align: "center", render: (_, row) => <Checkbox disabled={selected?.status === "approved"} indeterminate={row.evidenceValid === null} checked={row.evidenceValid === true} onChange={(event) => changeRow(row.candidateId, { evidenceValid: event.target.checked })} /> },
              { title: "裁决说明", width: 280, render: (_, row) => <Input.TextArea disabled={selected?.status === "approved"} autoSize={{ minRows: 2, maxRows: 5 }} value={row.notes} onChange={(event) => changeRow(row.candidateId, { notes: event.target.value })} /> },
            ]}
          />
          {selected?.status === "approved" && selected.metrics ? <Alert type="success" showIcon message={`正式指标：Recall ${(selected.metrics.recall * 100).toFixed(1)}% · Precision ${(selected.metrics.precision * 100).toFixed(1)}% · 证据有效率 ${(selected.metrics.evidenceValidity * 100).toFixed(1)}%`} description={`批准人：${selected.approvedBy}。该指标来自 human-approved 裁决，已冻结不可修改。`} /> : <Space>
            {!selected?.benchmarkApprovedBy && <Button disabled={!canApprove} loading={busy} onClick={() => void approveBenchmark()}>先批准 Benchmark 金标</Button>}
            <Button icon={<SaveOutlined />} loading={busy} onClick={() => void save()}>保存裁决</Button>
            <Button type="primary" icon={<CheckCircleOutlined />} disabled={!canApprove || !selected?.benchmarkApprovedBy} loading={busy} onClick={() => void approve()}>批准并生成正式指标</Button>
            {!canApprove && <Text type="secondary">仅管理员或审批人可批准</Text>}
          </Space>}
        </>}
      </Space>
    </Card>
  );
}
