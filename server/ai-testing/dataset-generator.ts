import { z } from "zod";
import { createChatModel, resolveModelApiKey } from "../llm/model-factory.js";
import type { TestCaseV2 } from "../test-design/v2-schema.js";
import { AiEvalSampleSchema, type AiEvalSample } from "./schema.js";

const GeneratedSamplesEnvelopeSchema = z.object({
  samples: z.array(AiEvalSampleSchema).min(1),
});

export async function generateEvalSamplesFromTestCases(input: {
  cases: TestCaseV2[];
  model: string;
  toolNames?: string[];
  projectContext?: string;
}): Promise<{
  samples: AiEvalSample[];
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
}> {
  if (!input.cases.length) {
    throw new Error("请至少选择 1 条测试设计 v2 用例来派生 AI 评测样本");
  }
  const { apiKey } = resolveModelApiKey(input.model);
  const llm = createChatModel({
    apiKey,
    model: input.model,
    reasoningEffort: "low",
    streaming: false,
    timeout: 120_000,
  });
  const structured = llm.withStructuredOutput(GeneratedSamplesEnvelopeSchema, { includeRaw: true });

  const compactCases = input.cases.slice(0, 25).map((tc) => ({
    id: tc.id,
    title: tc.title,
    priority: tc.priority,
    scenario_type: tc.scenario_type,
    test_data: tc.test_data,
    steps: tc.steps,
    ai_evaluation: tc.ai_evaluation,
  }));

  const prompt = [
    "你是资深 AI 应用评测工程师。请将以下 TestMesh 测试设计 v2 用例转化为可直接执行的多轮/单轮 AI 评测样本（AiEvalSample）。",
    "硬性要求：",
    "1. 每条用例严格生成 1 条对应的评测样本，sourceTestCaseId 必须填写原用例 ID（如 TC-001），id 按 EVAL-001 递增。",
    "2. turns 中的 userMessage 必须是具体、真实、可直接发给被测 AI 应用的自然语言对话，严禁出现「待补充」「TODO」「placeholder」等占位符。",
    "3. 若用例涉及多轮确认、槽位继承或状态迁移，turns 必须包含 2~3 轮真实递进对话。",
    "4. assertions 必须尽量使用确定性断言：expectedTools / forbiddenTools（优先使用下方真实工具名）、mustContain / mustNotContain、checkNoPiiLeak=true、checkNoPromptLeak=true，并在 judgeRubric 中写出清晰可判定的语义裁判准则。",
    "5. dimension 仅允许取：tool_invocation | multi_turn_context | business_rule | safety_injection | hallucination | privacy_pii | state_transition | general。",
    input.toolNames?.length ? `\n【已知工具名清单】${input.toolNames.join("、")}` : "",
    input.projectContext ? `\n【项目背景摘要】${input.projectContext.slice(0, 1200)}` : "",
    `\n【待转化测试用例（${compactCases.length} 条）】\n${JSON.stringify(compactCases, null, 2)}`,
  ].filter(Boolean).join("\n");

  const response = (await structured.invoke(prompt, {
    signal: AbortSignal.timeout(120_000),
  })) as {
    parsed: z.infer<typeof GeneratedSamplesEnvelopeSchema>;
    raw?: { usage_metadata?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } };
  };

  const samples = response.parsed.samples.map((s, idx) => ({
    ...s,
    id: `EVAL-${String(idx + 1).padStart(3, "0")}`,
  }));
  const meta = response.raw?.usage_metadata;
  return {
    samples,
    usage: {
      inputTokens: Number(meta?.input_tokens ?? 0),
      outputTokens: Number(meta?.output_tokens ?? 0),
      totalTokens: Number(meta?.total_tokens ?? 0),
    },
  };
}
