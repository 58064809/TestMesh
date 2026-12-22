import { CheckCircleOutlined, ReloadOutlined, SafetyCertificateOutlined } from "@ant-design/icons";
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  Empty,
  Flex,
  List,
  Row,
  Space,
  Spin,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import RequirementReviewAdjudicationPanel from "./RequirementReviewAdjudicationPanel";

const { Paragraph, Text, Title } = Typography;

type Stage = {
  id: string;
  loadsPrompt: boolean;
  promptVersion: string;
  outputSchema: string;
  basePromptSha256: string;
  allowedSkills: string[];
  rules: Array<{ id: string; version: string; severity: "hard" | "guidance" }>;
};

type Registry = {
  standard: string;
  stages: Stage[];
  deterministicStages: Array<{ id: string; loadsPrompt: false; reason: string }>;
};

type PackageRecord = {
  id: string;
  taskId: string;
  artifactType: string;
  artifactId: string;
  stage: string;
  packageSha256: string;
  snapshot: {
    promptVersion: string;
    outputSchema: string;
    rules: Array<{ id: string; version: string; severity: string; sha256: string }>;
    skills: Array<{ id: string; version: string; reason: string; sha256: string }>;
  };
  createdAt: string;
};

type OutcomeSummary = {
  sampleCount: number;
  schemaPassRate: number;
  defectDetectionRate: number;
  evidenceLocationRate: number;
  overreportingPassRate: number;
  averageTotalTokens: number;
  averageLatencyMs: number;
};

type OutcomeReport = {
  createdAt: string;
  model: string;
  benchmark: { version: string; status: string; limitations: string[] };
  baseline: { experimentId: string; promptVersions: string[]; summary: OutcomeSummary };
  candidate: { experimentId: string; promptVersions: string[]; summary: OutcomeSummary };
  comparison: { passed: boolean; checks: Record<string, boolean>; deltas: Record<string, number> };
};

const stageLabels: Record<string, string> = {
  requirement_analysis: "需求分析",
  test_model: "测试模型",
  test_condition: "测试条件",
  test_case: "测试用例",
  failure_triage: "失败诊断",
  approval: "人工审批与冻结",
  dataset_export: "Dataset 导出",
  script_execution: "脚本执行",
  release_gate: "发布门禁",
};

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json() as T | { error?: string };
  if (!response.ok) throw new Error("error" in (body as object) && (body as { error?: string }).error
    ? (body as { error: string }).error
    : `请求失败（HTTP ${response.status}）`);
  return body as T;
}

function shortHash(value: string) {
  return `${value.slice(0, 12)}…${value.slice(-8)}`;
}

export default function PromptEngineering() {
  const [registry, setRegistry] = useState<Registry>();
  const [packages, setPackages] = useState<PackageRecord[]>([]);
  const [outcomeReport, setOutcomeReport] = useState<OutcomeReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const [registryResult, packageResult, outcomeResult] = await Promise.all([
        readJson<Registry>(await fetch("/api/prompt-engineering/registry", { cache: "no-store" })),
        readJson<PackageRecord[]>(await fetch("/api/prompt-engineering/packages?limit=100", { cache: "no-store" })),
        readJson<OutcomeReport | null>(await fetch("/api/prompt-engineering/outcome-report", { cache: "no-store" })),
      ]);
      setRegistry(registryResult);
      setPackages(packageResult);
      setOutcomeReport(outcomeResult);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法读取 Prompt 工程资产");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetch("/api/prompt-engineering/registry", { cache: "no-store" }),
      fetch("/api/prompt-engineering/packages?limit=100", { cache: "no-store" }),
      fetch("/api/prompt-engineering/outcome-report", { cache: "no-store" }),
    ]).then(async ([registryResponse, packageResponse, outcomeResponse]) => Promise.all([
      readJson<Registry>(registryResponse),
      readJson<PackageRecord[]>(packageResponse),
      readJson<OutcomeReport | null>(outcomeResponse),
    ])).then(([registryResult, packageResult, outcomeResult]) => {
      if (!active) return;
      setRegistry(registryResult);
      setPackages(packageResult);
      setOutcomeReport(outcomeResult);
    }).catch((caught: unknown) => {
      if (active) setError(caught instanceof Error ? caught.message : "无法读取 Prompt 工程资产");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  if (loading && !registry) return <Flex justify="center" style={{ padding: 72 }}><Spin size="large" /></Flex>;

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Flex justify="space-between" align="start" gap={16} wrap>
        <div>
          <Title level={3}>Prompt 工程治理</Title>
          <Paragraph type="secondary">
            查看实际运行会装配的 Prompt、Rules、Skills、输出契约和不可变 Package。修改仍通过代码评审、Dataset 与 Experiment 发布。
          </Paragraph>
        </div>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void refresh()}>刷新</Button>
      </Flex>

      {error && <Alert type="error" showIcon message="读取失败" description={error} />}
      <Alert
        type="info"
        showIcon
        icon={<SafetyCertificateOutlined />}
        message="运行时单一路径"
        description="语义生成按证据选择 Skills，并加载平台 Rules；人工审批、Dataset 导出、Runner 执行和 OPA 门禁保持确定性，不允许模型介入。市场 Skill 必须先经过许可证、权限和安全审查。"
      />

      <Card title="语义生成阶段" extra={<Tag color="blue">{registry?.standard}</Tag>}>
        <Row gutter={[16, 16]}>
          {registry?.stages.map((stage) => (
            <Col xs={24} xl={12} key={stage.id}>
              <Card size="small" title={stageLabels[stage.id] ?? stage.id} extra={<Tag color="processing">加载 Prompt</Tag>}>
                <Descriptions size="small" column={1}>
                  <Descriptions.Item label="Prompt 版本">{stage.promptVersion}</Descriptions.Item>
                  <Descriptions.Item label="输出契约">{stage.outputSchema}</Descriptions.Item>
                  <Descriptions.Item label="基础 Prompt 哈希">
                    <Text code copyable={{ text: stage.basePromptSha256 }}>{shortHash(stage.basePromptSha256)}</Text>
                  </Descriptions.Item>
                </Descriptions>
                <Text strong>Rules</Text>
                <div style={{ margin: "8px 0 12px" }}>
                  <Space size={[6, 6]} wrap>
                    {stage.rules.map((rule) => <Tag color={rule.severity === "hard" ? "red" : "gold"} key={rule.id}>{rule.id}@{rule.version}</Tag>)}
                  </Space>
                </div>
                <Text strong>允许按证据选择的 Skills</Text>
                <div style={{ marginTop: 8 }}>
                  <Space size={[6, 6]} wrap>
                    {stage.allowedSkills.map((skill) => <Tag key={skill}>{skill}</Tag>)}
                  </Space>
                </div>
              </Card>
            </Col>
          ))}
        </Row>
      </Card>

      <Card title="确定性阶段" extra={<Tag color="green">不加载 Prompt</Tag>}>
        <List
          grid={{ gutter: 12, xs: 1, md: 2, xl: 4 }}
          dataSource={registry?.deterministicStages ?? []}
          renderItem={(stage) => (
            <List.Item>
              <Card size="small">
                <Space direction="vertical" size={6}>
                  <Space><CheckCircleOutlined style={{ color: "#389e0d" }} /><Text strong>{stageLabels[stage.id] ?? stage.id}</Text></Space>
                  <Text type="secondary">{stage.reason}</Text>
                </Space>
              </Card>
            </List.Item>
          )}
        />
      </Card>

      <Card title="不可变 Prompt Package 历史" extra={<Tag>{packages.length} 条</Tag>}>
        {packages.length === 0 ? (
          <Empty description="新机制上线后尚未重新生成语义资产；不会用模拟记录填充审计历史" />
        ) : (
          <List
            dataSource={packages}
            renderItem={(item) => (
              <List.Item>
                <List.Item.Meta
                  title={<Space wrap><Text strong>{stageLabels[item.stage] ?? item.stage}</Text><Tag>{item.artifactType}</Tag><Text code>{shortHash(item.packageSha256)}</Text></Space>}
                  description={(
                    <Space direction="vertical" size={4}>
                      <Text type="secondary">资产 {item.artifactId} · {new Date(item.createdAt).toLocaleString("zh-CN")}</Text>
                      <Space size={[6, 6]} wrap>
                        {item.snapshot.skills.map((skill) => <Tag color="blue" key={skill.id}>{skill.id}@{skill.version}</Tag>)}
                        {item.snapshot.rules.map((rule) => <Tag key={rule.id}>{rule.id}@{rule.version}</Tag>)}
                      </Space>
                    </Space>
                  )}
                />
              </List.Item>
            )}
          />
        )}
      </Card>

      <Card
        title="Prompt Outcome 对照"
        extra={outcomeReport
          ? <Tag color={outcomeReport.comparison.passed ? "green" : "red"}>{outcomeReport.comparison.passed ? "门禁通过" : "门禁阻断"}</Tag>
          : <Tag>尚未执行</Tag>}
      >
        {!outcomeReport ? <Empty description="尚无完整 baseline/candidate 对照报告" /> : (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Text type="secondary">
              {outcomeReport.model} · {outcomeReport.benchmark.version} · {outcomeReport.candidate.summary.sampleCount} 条受控样本 · {new Date(outcomeReport.createdAt).toLocaleString("zh-CN")}
            </Text>
            <Row gutter={[12, 12]}>
              {[
                ["Schema", "schemaPassRate"], ["缺陷检出", "defectDetectionRate"],
                ["证据定位", "evidenceLocationRate"], ["不过度报告", "overreportingPassRate"],
              ].map(([label, field]) => {
                const baselineValue = Number(outcomeReport.baseline.summary[field as keyof OutcomeSummary]);
                const candidateValue = Number(outcomeReport.candidate.summary[field as keyof OutcomeSummary]);
                return (
                  <Col xs={24} md={12} xl={6} key={field}>
                    <Card size="small">
                      <Text type="secondary">{label}</Text>
                      <div><Text strong>{Math.round(baselineValue * 100)}%</Text> → <Text strong type={candidateValue >= baselineValue ? "success" : "danger"}>{Math.round(candidateValue * 100)}%</Text></div>
                    </Card>
                  </Col>
                );
              })}
            </Row>
            <Text>
              Prompt：{outcomeReport.baseline.promptVersions.join("、")} → {outcomeReport.candidate.promptVersions.join("、")}；平均 Token {Math.round(outcomeReport.baseline.summary.averageTotalTokens)} → {Math.round(outcomeReport.candidate.summary.averageTotalTokens)}，平均时延 {(outcomeReport.baseline.summary.averageLatencyMs / 1000).toFixed(2)}s → {(outcomeReport.candidate.summary.averageLatencyMs / 1000).toFixed(2)}s。
            </Text>
            <Alert type="warning" showIcon message="结论边界" description={outcomeReport.benchmark.limitations.join(" ")} />
          </Space>
        )}
      </Card>

      <RequirementReviewAdjudicationPanel />

      <Alert
        type="success"
        showIcon
        message="Skill 路由基准已进入 Phoenix"
        description="prompt-skill-routing/v1 共 12 条正反样本，当前 exact match、Precision 和 Recall 均为 1。该结果只证明路由选择，不代表模型生成质量已经提高。"
      />
    </Space>
  );
}

