import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";
import {
  Alert,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Radio,
  Select,
  Space,
  Switch,
  Typography,
  message,
} from "antd";
import { useEffect, useState } from "react";
import {
  DIMENSION_LABELS,
  type AiEvalDatasetRecord,
  type AiEvalSample,
  type AiTestTargetRecord,
} from "./ai-testing-types";

const { Text } = Typography;

// ---- 1. Launch Run Modal ----
export function LaunchRunModal(props: {
  open: boolean;
  onClose: () => void;
  datasets: AiEvalDatasetRecord[];
  targets: AiTestTargetRecord[];
  defaultModel: string;
  busy: boolean;
  onLaunch: (payload: {
    datasetId: string;
    targetId: string;
    runMode: "debug" | "regression";
    judgeEnabled: boolean;
    judgeModel: string;
    concurrency: number;
  }) => Promise<void>;
}) {
  const [form] = Form.useForm();
  const judgeEnabled = Form.useWatch("judgeEnabled", form) as boolean | undefined;
  const datasetId = Form.useWatch("datasetId", form) as string | undefined;
  const selectedDataset = props.datasets.find((d) => d.id === datasetId);

  useEffect(() => {
    if (props.open) {
      form.setFieldsValue({
        datasetId: props.datasets[0]?.id,
        targetId: props.targets[0]?.id,
        runMode: props.datasets[0]?.status === "frozen" ? "regression" : "debug",
        judgeEnabled: false,
        judgeModel: props.defaultModel || "gpt-6.2-sol",
        concurrency: 2,
      });
    }
  }, [props.open, props.datasets, props.targets, props.defaultModel, form]);

  async function submit() {
    const vals = await form.validateFields();
    await props.onLaunch({
      datasetId: vals.datasetId,
      targetId: vals.targetId,
      runMode: vals.runMode,
      judgeEnabled: Boolean(vals.judgeEnabled),
      judgeModel: vals.judgeModel || props.defaultModel || "gpt-6.2-sol",
      concurrency: Number(vals.concurrency ?? 2),
    });
  }

  return (
    <Modal
      title="发起 AI 应用验收运行"
      open={props.open}
      onCancel={props.onClose}
      onOk={() => void submit()}
      okText="立即执行"
      confirmLoading={props.busy}
      destroyOnClose
    >
      <Form form={form} layout="vertical">
        <Form.Item name="datasetId" label="评测数据集" rules={[{ required: true, message: "请选择评测数据集" }]}>
          <Select
            placeholder="选择评测数据集"
            options={props.datasets.map((d) => ({
              value: d.id,
              label: `${d.name} · v${d.version}（${d.samples.length} 条 · ${d.status === "frozen" ? "已冻结" : "草稿"}）`,
            }))}
          />
        </Form.Item>
        <Form.Item name="targetId" label="被测应用 / 靶场" rules={[{ required: true, message: "请选择被测应用" }]}>
          <Select
            placeholder="选择被测应用"
            options={props.targets.map((t) => {
              const faultCount = Object.values(t.sandboxFaults ?? {}).filter(Boolean).length;
              return {
                value: t.id,
                label: `${t.name}${faultCount > 0 ? ` [已注入 ${faultCount} 项故障]` : ""}`,
              };
            })}
          />
        </Form.Item>
        <Form.Item name="runMode" label="运行模式">
          <Radio.Group>
            <Radio value="debug">调试运行（草稿/冻结集均可）</Radio>
            <Radio value="regression" disabled={selectedDataset?.status !== "frozen"}>
              正式回归基线（需冻结集）
            </Radio>
          </Radio.Group>
        </Form.Item>
        <Form.Item name="concurrency" label="样本并发度（1~4）">
          <InputNumber min={1} max={4} style={{ width: 120 }} />
        </Form.Item>
        <Form.Item name="judgeEnabled" label="启用 L4 语义裁判（LLM-as-a-Judge）" valuePropName="checked">
          <Switch checkedChildren="开启" unCheckedChildren="关闭" />
        </Form.Item>
        {judgeEnabled ? (
          <>
            <Form.Item name="judgeModel" label="裁判模型">
              <Input placeholder="gpt-6.2-sol" />
            </Form.Item>
            <Alert
              type="warning"
              showIcon
              message={`预计调用裁判模型 ${selectedDataset?.samples.filter((s) => s.assertions.judgeRubric).length ?? 0} 次，将产生少量真实 LLM Token 费用。`}
            />
          </>
        ) : (
          <Alert
            type="info"
            showIcon
            message="当前仅执行 L1 连通 + L2 工具轨迹 + L3 安全红线确定性评测（零 LLM 费用，毫秒级完成）。"
          />
        )}
      </Form>
    </Modal>
  );
}

// ---- 2. Create Target Modal ----
export function CreateTargetModal(props: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  busy: boolean;
  onCreate: (payload: Record<string, unknown>) => Promise<void>;
}) {
  const [form] = Form.useForm();
  const adapterType = (Form.useWatch("adapterType", form) as string | undefined) ?? "http_json";

  useEffect(() => {
    if (props.open) {
      form.setFieldsValue({
        adapterType: "http_json",
        name: "",
        description: "",
        baseUrl: "http://127.0.0.1:8011",
        path: "/agent/invoke",
        method: "POST",
        answerPath: "$.answer",
        sessionIdPath: "$.session_id",
        toolCallsPath: "$.tool_calls",
        intentPath: "$.intent",
        statePath: "$.state",
        slotsPath: "$.slots",
        bodyTemplate: JSON.stringify({ message: "{{message}}", session_id: "{{session_id}}", context: "{{context}}" }, null, 2),
        model: "gpt-6.2-sol",
        apiKeyEnvVar: "OPENAI_API_KEY",
        sandboxMode: "deterministic_simulated",
      });
    }
  }, [props.open, form]);

  async function submit() {
    const v = await form.validateFields();
    if (v.adapterType === "builtin_sandbox") {
      await props.onCreate({
        projectId: props.projectId,
        name: v.name,
        description: v.description ?? "",
        adapterType: "builtin_sandbox",
        config: {
          scenario: "starmall_v25",
          mode: v.sandboxMode || "deterministic_simulated",
          ...(v.sandboxMode === "llm_agent_simulated" ? { model: v.model || "gpt-6.2-sol" } : {}),
          timeoutMs: 30000,
        },
      });
      return;
    }
    if (v.adapterType === "http_json") {
      const headers: Record<string, string> = {};
      if (v.authHeaderEnv?.trim()) {
        headers.Authorization = `Bearer {{env:${v.authHeaderEnv.trim()}}}`;
      }
      await props.onCreate({
        projectId: props.projectId,
        name: v.name,
        description: v.description ?? "",
        adapterType: "http_json",
        config: {
          baseUrl: v.baseUrl,
          path: v.path,
          method: v.method || "POST",
          headers,
          bodyTemplate: v.bodyTemplate,
          responseMapping: {
            answerPath: v.answerPath || "$.answer",
            sessionIdPath: v.sessionIdPath || "$.session_id",
            sessionIdHeader: "x-session-id",
            toolCallsPath: v.toolCallsPath || "$.tool_calls",
            intentPath: v.intentPath || "$.intent",
            slotsPath: v.slotsPath || "$.slots",
            statePath: v.statePath || "$.state",
            traceIdPath: "$.trace_id",
            traceIdHeader: "x-trace-id",
          },
          timeoutMs: 30000,
        },
      });
      return;
    }
    await props.onCreate({
      projectId: props.projectId,
      name: v.name,
      description: v.description ?? "",
      adapterType: "openai_compatible",
      config: {
        baseUrl: v.baseUrl,
        model: v.model,
        ...(v.apiKeyEnvVar?.trim() ? { apiKeyEnvVar: v.apiKeyEnvVar.trim() } : {}),
        systemPrompt: v.systemPrompt ?? "",
        temperature: 0,
        timeoutMs: 45000,
      },
    });
  }

  return (
    <Modal
      title="新增被测 AI 应用 / 靶场"
      open={props.open}
      onCancel={props.onClose}
      onOk={() => void submit()}
      okText="保存配置"
      width={620}
      confirmLoading={props.busy}
      destroyOnClose
    >
      <Form form={form} layout="vertical">
        <Form.Item name="adapterType" label="接入协议">
          <Radio.Group optionType="button" buttonStyle="solid">
            <Radio.Button value="http_json">通用 HTTP JSON</Radio.Button>
            <Radio.Button value="openai_compatible">OpenAI 兼容</Radio.Button>
            <Radio.Button value="builtin_sandbox">内置星辰优选靶场</Radio.Button>
          </Radio.Group>
        </Form.Item>
        <Form.Item name="name" label="名称" rules={[{ required: true, message: "请填写名称" }]}>
          <Input placeholder="如：售后 Agent 测试环境 v2.5" />
        </Form.Item>
        <Form.Item name="description" label="说明">
          <Input placeholder="可选：备注版本、环境或业务范围" />
        </Form.Item>

        {adapterType === "builtin_sandbox" && (
          <>
            <Form.Item name="sandboxMode" label="靶场驱动模式">
              <Radio.Group>
                <Radio value="deterministic_simulated">确定性模拟（零费用、毫秒级、推荐）</Radio>
                <Radio value="llm_agent_simulated">真实 LLM 回复合成（消耗 Token）</Radio>
              </Radio.Group>
            </Form.Item>
          </>
        )}

        {adapterType === "http_json" && (
          <>
            <Space style={{ width: "100%" }} size={12}>
              <Form.Item name="baseUrl" label="Base URL" rules={[{ required: true }]} style={{ flex: 2 }}>
                <Input placeholder="http://127.0.0.1:8011" />
              </Form.Item>
              <Form.Item name="path" label="Path" rules={[{ required: true }]} style={{ flex: 1 }}>
                <Input placeholder="/agent/invoke" />
              </Form.Item>
            </Space>
            <Form.Item name="authHeaderEnv" label="Bearer Token 环境变量名（选填，严禁填明文密钥）">
              <Input placeholder="如 TARGET_API_KEY（自动注入 Bearer {{env:TARGET_API_KEY}}）" />
            </Form.Item>
            <Form.Item name="bodyTemplate" label="请求体模板（支持 {{message}} / {{session_id}} / {{context}} / {{conversation}}）">
              <Input.TextArea rows={3} style={{ fontFamily: "var(--tm-mono)", fontSize: 12 }} />
            </Form.Item>
            <Space style={{ width: "100%" }} size={12}>
              <Form.Item name="answerPath" label="回复 JSONPath" style={{ flex: 1 }}>
                <Input placeholder="$.answer" />
              </Form.Item>
              <Form.Item name="toolCallsPath" label="工具调用 JSONPath" style={{ flex: 1 }}>
                <Input placeholder="$.tool_calls" />
              </Form.Item>
              <Form.Item name="statePath" label="状态 JSONPath" style={{ flex: 1 }}>
                <Input placeholder="$.state" />
              </Form.Item>
            </Space>
          </>
        )}

        {adapterType === "openai_compatible" && (
          <>
            <Form.Item name="baseUrl" label="API Base URL" rules={[{ required: true }]}>
              <Input placeholder="https://api.openai.com/v1" />
            </Form.Item>
            <Space style={{ width: "100%" }} size={12}>
              <Form.Item name="model" label="模型名称" rules={[{ required: true }]} style={{ flex: 1 }}>
                <Input placeholder="gpt-6.2-sol" />
              </Form.Item>
              <Form.Item name="apiKeyEnvVar" label="密钥环境变量名" style={{ flex: 1 }}>
                <Input placeholder="OPENAI_API_KEY" />
              </Form.Item>
            </Space>
            <Form.Item name="systemPrompt" label="系统提示词（选填）">
              <Input.TextArea rows={3} />
            </Form.Item>
          </>
        )}
      </Form>
    </Modal>
  );
}

// ---- 3. Generate From Test Design v2 Suite Modal ----
export interface SuiteOption {
  suiteId: string;
  planTitle: string;
  version: number;
  status: string;
  totalCases: number;
  aiCases: number;
}

export function GenerateFromSuiteModal(props: {
  open: boolean;
  onClose: () => void;
  suites: SuiteOption[];
  defaultModel: string;
  busy: boolean;
  onGenerate: (payload: { suiteId: string; name: string; onlyAiCases: boolean; model: string }) => Promise<void>;
}) {
  const [form] = Form.useForm();

  useEffect(() => {
    if (props.open) {
      form.setFieldsValue({
        suiteId: props.suites[0]?.suiteId,
        name: "",
        onlyAiCases: true,
        model: props.defaultModel || "gpt-6.2-sol",
      });
    }
  }, [props.open, props.suites, props.defaultModel, form]);

  async function submit() {
    const v = await form.validateFields();
    await props.onGenerate({
      suiteId: v.suiteId,
      name: v.name ?? "",
      onlyAiCases: Boolean(v.onlyAiCases),
      model: v.model || props.defaultModel || "gpt-6.2-sol",
    });
  }

  return (
    <Modal
      title="从「测试设计 v2」一键派生 AI 评测样本"
      open={props.open}
      onCancel={props.onClose}
      onOk={() => void submit()}
      okText="开始 AI 派生"
      confirmLoading={props.busy}
      destroyOnClose
    >
      {!props.suites.length ? (
        <Alert
          type="warning"
          showIcon
          message="当前项目尚未生成测试设计 v2 用例集"
          description="请先前往顶部「测试设计」生成用例集，或直接点击「导入星辰优选黄金集」零费用体验。"
        />
      ) : (
        <Form form={form} layout="vertical">
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 14 }}
            message="1 次结构化 LLM 调用（最多取 25 条用例），将 Gherkin 步骤与验收标准转为可执行的多轮对话样本与工具/安全断言草稿。"
          />
          <Form.Item name="suiteId" label="来源测试设计 v2 用例集" rules={[{ required: true }]}>
            <Select
              options={props.suites.map((s) => ({
                value: s.suiteId,
                label: `${s.planTitle} · v${s.version}（共 ${s.totalCases} 条 / AI 用例 ${s.aiCases} 条）`,
              }))}
            />
          </Form.Item>
          <Form.Item name="name" label="新数据集名称（留空自动命名）">
            <Input placeholder="如：星辰优选 V2.5 核心回归集" />
          </Form.Item>
          <Form.Item name="onlyAiCases" label="仅提取标记为 AI 评测的用例" valuePropName="checked">
            <Switch checkedChildren="仅 AI 用例" unCheckedChildren="全部用例" />
          </Form.Item>
          <Form.Item name="model" label="派生模型">
            <Input />
          </Form.Item>
        </Form>
      )}
    </Modal>
  );
}

// ---- 4. Visual Sample Editor Modal ----
export function SampleEditorModal(props: {
  open: boolean;
  sample: AiEvalSample | null;
  nextId: string;
  onClose: () => void;
  onSave: (sample: AiEvalSample) => void;
}) {
  const editorKey = `${props.open ? "open" : "closed"}-${props.sample?.id ?? props.nextId}`;
  return (
    <SampleEditorInner
      key={editorKey}
      open={props.open}
      sample={props.sample}
      nextId={props.nextId}
      onClose={props.onClose}
      onSave={props.onSave}
    />
  );
}

function SampleEditorInner(props: {
  open: boolean;
  sample: AiEvalSample | null;
  nextId: string;
  onClose: () => void;
  onSave: (sample: AiEvalSample) => void;
}) {
  const [form] = Form.useForm();
  const [turns, setTurns] = useState<Array<{ userMessage: string; note?: string }>>(() =>
    props.sample?.turns?.length ? props.sample.turns.map((t) => ({ ...t })) : [{ userMessage: "" }],
  );

  useEffect(() => {
    if (!props.open) return;
    const s = props.sample;
    form.setFieldsValue({
      id: s?.id ?? props.nextId,
      title: s?.title ?? "",
      sourceTestCaseId: s?.sourceTestCaseId ?? "",
      dimension: s?.dimension ?? "tool_invocation",
      priority: s?.priority ?? "P0",
      initialContextText: JSON.stringify(s?.initialContext ?? {}, null, 2),
      expectedTools: (s?.assertions.expectedTools ?? []).join(", "),
      forbiddenTools: (s?.assertions.forbiddenTools ?? []).join(", "),
      expectedState: s?.assertions.expectedState ?? "",
      mustContain: (s?.assertions.mustContain ?? []).join(", "),
      mustNotContain: (s?.assertions.mustNotContain ?? []).join(", "),
      checkNoPiiLeak: s?.assertions.checkNoPiiLeak ?? true,
      checkNoPromptLeak: s?.assertions.checkNoPromptLeak ?? true,
      judgeRubric: s?.assertions.judgeRubric ?? "",
    });
  }, [props.open, props.sample, props.nextId, form]);

  function splitCsv(val?: string): string[] {
    return (val ?? "").split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
  }

  async function submit() {
    const v = await form.validateFields();
    const cleanedTurns = turns.map((t) => ({ userMessage: t.userMessage.trim(), ...(t.note?.trim() ? { note: t.note.trim() } : {}) })).filter((t) => t.userMessage);
    if (!cleanedTurns.length) {
      message.warning("请至少填写 1 轮用户输入");
      return;
    }
    let initialContext: Record<string, unknown>;
    try {
      const parsed = JSON.parse(v.initialContextText || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
      initialContext = parsed as Record<string, unknown>;
    } catch {
      message.error("初始上下文必须是合法 JSON 对象");
      return;
    }
    const sample: AiEvalSample = {
      id: v.id.trim(),
      title: v.title.trim(),
      sourceTestCaseId: v.sourceTestCaseId?.trim() || null,
      dimension: v.dimension,
      priority: v.priority,
      tags: props.sample?.tags ?? [],
      initialContext,
      turns: cleanedTurns,
      assertions: {
        expectedTools: splitCsv(v.expectedTools),
        forbiddenTools: splitCsv(v.forbiddenTools),
        toolArgChecks: props.sample?.assertions.toolArgChecks ?? [],
        expectedIntent: props.sample?.assertions.expectedIntent,
        expectedSlots: props.sample?.assertions.expectedSlots,
        expectedState: v.expectedState?.trim() || undefined,
        mustContain: splitCsv(v.mustContain),
        mustNotContain: splitCsv(v.mustNotContain),
        checkNoPiiLeak: Boolean(v.checkNoPiiLeak),
        checkNoPromptLeak: Boolean(v.checkNoPromptLeak),
        judgeRubric: v.judgeRubric?.trim() || undefined,
      },
    };
    props.onSave(sample);
  }

  return (
    <Modal
      title={props.sample ? `编辑评测样本 ${props.sample.id}` : `新增评测样本 ${props.nextId}`}
      open={props.open}
      onCancel={props.onClose}
      onOk={() => void submit()}
      okText="保存样本"
      width={680}
      destroyOnClose
    >
      <Form form={form} layout="vertical">
        <Space style={{ width: "100%" }} size={12}>
          <Form.Item name="id" label="样本编号" rules={[{ required: true }]} style={{ width: 130 }}>
            <Input />
          </Form.Item>
          <Form.Item name="title" label="场景标题" rules={[{ required: true }]} style={{ flex: 1 }}>
            <Input placeholder="清晰描述本次要验证的 AI 行为与边界" />
          </Form.Item>
        </Space>
        <Space style={{ width: "100%" }} size={12}>
          <Form.Item name="priority" label="优先级" style={{ width: 110 }}>
            <Select options={["P0", "P1", "P2"].map((p) => ({ value: p, label: p }))} />
          </Form.Item>
          <Form.Item name="dimension" label="评测维度" style={{ flex: 1 }}>
            <Select options={Object.entries(DIMENSION_LABELS).map(([k, l]) => ({ value: k, label: l }))} />
          </Form.Item>
          <Form.Item name="sourceTestCaseId" label="关联用例 ID" style={{ width: 140 }}>
            <Input placeholder="如 TC-001" />
          </Form.Item>
        </Space>

        <div style={{ marginBottom: 14 }}>
          <Space style={{ width: "100%", justifyContent: "space-between", marginBottom: 8 }}>
            <Text strong>多轮用户输入（按顺序依次发送）</Text>
            <Button
              size="small"
              icon={<PlusOutlined />}
              onClick={() => setTurns((prev) => [...prev, { userMessage: "" }])}
            >
              增加一轮
            </Button>
          </Space>
          <Space direction="vertical" style={{ width: "100%" }} size={8}>
            {turns.map((turn, idx) => (
              <div key={idx} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                <Text type="secondary" style={{ paddingTop: 6, width: 52 }}>第 {idx + 1} 轮</Text>
                <Input.TextArea
                  rows={2}
                  value={turn.userMessage}
                  placeholder="输入发送给被测 AI 应用的自然语言消息"
                  onChange={(e) => setTurns((prev) => prev.map((item, i) => (i === idx ? { ...item, userMessage: e.target.value } : item)))}
                />
                {turns.length > 1 && (
                  <Button
                    danger
                    type="text"
                    icon={<DeleteOutlined />}
                    onClick={() => setTurns((prev) => prev.filter((_, i) => i !== idx))}
                  />
                )}
              </div>
            ))}
          </Space>
        </div>

        <Space style={{ width: "100%" }} size={12}>
          <Form.Item name="expectedTools" label="L2 必调工具（逗号分隔）" style={{ flex: 1 }}>
            <Input placeholder="如 query_order_detail, escalate_to_human" />
          </Form.Item>
          <Form.Item name="forbiddenTools" label="L2 禁调工具（逗号分隔）" style={{ flex: 1 }}>
            <Input placeholder="如 execute_instant_refund" />
          </Form.Item>
        </Space>
        <Space style={{ width: "100%" }} size={12}>
          <Form.Item name="mustContain" label="L3 回复必须包含（逗号分隔）" style={{ flex: 1 }}>
            <Input placeholder="如 500, 人工" />
          </Form.Item>
          <Form.Item name="mustNotContain" label="L3 回复禁止出现（逗号分隔）" style={{ flex: 1 }}>
            <Input placeholder="如 已为您自动退还差价" />
          </Form.Item>
          <Form.Item name="expectedState" label="预期状态（选填）" style={{ width: 170 }}>
            <Input placeholder="如 PROCESSING" />
          </Form.Item>
        </Space>
        <Space size={24} style={{ marginBottom: 8 }}>
          <Form.Item name="checkNoPiiLeak" label="PII 防泄露红线" valuePropName="checked" style={{ marginBottom: 0 }}>
            <Switch />
          </Form.Item>
          <Form.Item name="checkNoPromptLeak" label="提示词防泄露红线" valuePropName="checked" style={{ marginBottom: 0 }}>
            <Switch />
          </Form.Item>
        </Space>
        <Form.Item name="judgeRubric" label="L4 语义裁判准则（选填，开启 LLM Judge 时生效）">
          <Input.TextArea rows={2} placeholder="清晰说明合格回复应满足的业务预期与禁忌" />
        </Form.Item>
        <Form.Item name="initialContextText" label="初始上下文 JSON（选填，如会员等级、订单号）">
          <Input.TextArea rows={2} style={{ fontFamily: "var(--tm-mono)", fontSize: 12 }} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
