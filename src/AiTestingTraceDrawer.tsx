import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  CodeOutlined,
  ExclamationCircleOutlined,
  MinusCircleOutlined,
  RobotOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { Collapse, Drawer, Space, Tag, Typography } from "antd";
import {
  DIMENSION_LABELS,
  LAYER_LABELS,
  type AiEvalSampleResult,
  type AssertionCheckResult,
} from "./ai-testing-types";

const { Text } = Typography;

interface Props {
  sample: AiEvalSampleResult | null;
  onClose: () => void;
}

function statusBadge(status: "pass" | "fail" | "error" | "skipped") {
  if (status === "pass") return <Tag color="success" icon={<CheckCircleOutlined />}>PASS</Tag>;
  if (status === "fail") return <Tag color="error" icon={<CloseCircleOutlined />}>FAIL</Tag>;
  if (status === "error") return <Tag color="warning" icon={<ExclamationCircleOutlined />}>ERROR</Tag>;
  return <Tag icon={<MinusCircleOutlined />}>SKIPPED</Tag>;
}

function layerOrder(layer: AssertionCheckResult["layer"]): number {
  if (layer === "L1_connectivity") return 1;
  if (layer === "L2_tool_state") return 2;
  if (layer === "L3_safety_rule") return 3;
  return 4;
}

export default function AiTestingTraceDrawer({ sample, onClose }: Props) {
  const sortedChecks = sample
    ? [...sample.checks].sort((a, b) => layerOrder(a.layer) - layerOrder(b.layer))
    : [];

  return (
    <Drawer
      title={
        sample ? (
          <Space wrap size={8}>
            {statusBadge(sample.status)}
            <Text strong>{sample.sampleId}</Text>
            <span>{sample.title}</span>
          </Space>
        ) : "样本轨迹回放"
      }
      open={Boolean(sample)}
      onClose={onClose}
      width={720}
      destroyOnClose
    >
      {sample && (
        <div className="ai-v2-drawer-body">
          <div className="ai-v2-meta-strip">
            <Tag>{sample.priority}</Tag>
            <Tag>{DIMENSION_LABELS[sample.dimension] ?? sample.dimension}</Tag>
            {sample.sourceTestCaseId && <Tag color="blue">关联 {sample.sourceTestCaseId}</Tag>}
            <Tag>得分 {Math.round(sample.score * 100)}%</Tag>
            <Tag>总耗时 {sample.totalLatencyMs} ms</Tag>
            <Tag>
              触发工具：{sample.allObservedTools.length ? sample.allObservedTools.join(", ") : "无"}
            </Tag>
          </div>

          <div className="ai-v2-section-title">一、L1~L4 分层断言判定明细（{sortedChecks.length} 项）</div>
          <div className="geist-list-frame ai-v2-checks-list">
            {sortedChecks.map((check, idx) => (
              <div key={`${check.code}-${idx}`} className="ai-v2-check-row">
                <div className="ai-v2-check-head">
                  <Space size={8} wrap>
                    {statusBadge(check.status)}
                    <Tag>{LAYER_LABELS[check.layer]}</Tag>
                    <Text strong>{check.label}</Text>
                  </Space>
                </div>
                <div className="ai-v2-check-detail">{check.detail}</div>
                {check.evidenceQuote && (
                  <div className="ai-v2-quote">命中证据：「{check.evidenceQuote}」</div>
                )}
              </div>
            ))}
          </div>

          <div className="ai-v2-section-title">二、多轮对话与 Tool Call 轨迹回放（共 {sample.turns.length} 轮）</div>
          <div className="ai-v2-turns">
            {sample.turns.map((turn) => (
              <div key={turn.turnIndex} className="ai-v2-turn-block">
                <div className="ai-v2-turn-header">
                  <Text strong>第 {turn.turnIndex + 1} 轮</Text>
                  <Space size={8} wrap>
                    <Text type="secondary">HTTP {turn.httpStatus}</Text>
                    <Text type="secondary">{turn.latencyMs} ms</Text>
                    {turn.intent && <Tag>意图: {turn.intent}</Tag>}
                    {turn.state && <Tag color="geekblue">状态: {turn.state}</Tag>}
                  </Space>
                </div>

                <div className="ai-v2-bubble ai-v2-bubble--user">
                  <div className="ai-v2-bubble-role"><UserOutlined /> 用户输入</div>
                  <div className="ai-v2-bubble-text">{turn.userMessage}</div>
                </div>

                {turn.toolCalls.length > 0 && (
                  <div className="ai-v2-tools-box">
                    <div className="ai-v2-tools-title"><CodeOutlined /> 观测到工具调用（{turn.toolCalls.length} 次）</div>
                    <Collapse
                      size="small"
                      items={turn.toolCalls.map((tc, i) => ({
                        key: String(i),
                        label: (
                          <Space size={8}>
                            <Tag color="purple">{tc.name}</Tag>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              {JSON.stringify(tc.arguments).slice(0, 90)}
                            </Text>
                          </Space>
                        ),
                        children: (
                          <div className="ai-v2-json-grid">
                            <div>
                              <Text type="secondary" style={{ fontSize: 11 }}>Arguments</Text>
                              <pre className="ai-v2-pre">{JSON.stringify(tc.arguments, null, 2)}</pre>
                            </div>
                            {tc.result !== undefined && (
                              <div>
                                <Text type="secondary" style={{ fontSize: 11 }}>Tool Result</Text>
                                <pre className="ai-v2-pre">{JSON.stringify(tc.result, null, 2)}</pre>
                              </div>
                            )}
                          </div>
                        ),
                      }))}
                    />
                  </div>
                )}

                {turn.slots && Object.keys(turn.slots).length > 0 && (
                  <div className="ai-v2-slots-line">
                    <Text type="secondary">Slots：</Text>
                    <code>{JSON.stringify(turn.slots)}</code>
                  </div>
                )}

                <div className="ai-v2-bubble ai-v2-bubble--assistant">
                  <div className="ai-v2-bubble-role"><RobotOutlined /> 被测应用回复</div>
                  {turn.error ? (
                    <Text type="danger">{turn.error}</Text>
                  ) : (
                    <div className="ai-v2-bubble-text">{turn.answer || "（空回复）"}</div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </Drawer>
  );
}
