import type { BaselineSnapshot } from "./schema.js";

export interface TestDesignSkillDecision {
  skill_id: string;
  applicable: boolean;
  reason: string;
}

export function selectTestDesignSkills(baseline: BaselineSnapshot): TestDesignSkillDecision[] {
  const sections = new Set(baseline.accepted.map((item) => item.section));
  const text = baseline.accepted.map((item) => item.item.description).join("\n");
  const hasAi = /(?:AI|人工智能|大模型|模型|Agent|智能|意图|参数提取|槽位|Slot Filling|结构化输出|Function Calling|多轮|上下文|回复|回答|幻觉|知识库|工具调用)/i.test(text);
  const hasRag = /(?:RAG|检索增强|知识库|召回|引用|Groundedness|事实性|文档检索)/i.test(text);
  const hasAgentSecurity = hasAi && /(?:外部输入|用户输入|知识库|RAG|工具调用|Function Calling|敏感|权限|拒答|安全)/i.test(text);
  return [
    { skill_id: "test-analysis-planning", applicable: true, reason: "先从完整 PRD 与批准基线规划业务模型、测试条件和覆盖项" },
    { skill_id: "scenario-design", applicable: true, reason: "所有 TestCase 均使用 Cucumber/Gherkin 表达业务场景" },
    {
      skill_id: "equivalence-boundary",
      applicable: sections.has("constraints") || /(?:范围|最少|最多|超过|以内|不少于|不超过|\d+)/.test(text),
      reason: "基线包含约束、阈值或可能形成输入域的描述",
    },
    {
      skill_id: "decision-table",
      applicable: sections.has("business_rules"),
      reason: "基线包含业务规则，需要检查条件与动作组合",
    },
    {
      skill_id: "state-transition",
      applicable: sections.has("states") || sections.has("flows"),
      reason: "基线包含状态或业务流程，需要检查有效与无效迁移",
    },
    {
      skill_id: "failure-cross-system",
      applicable: sections.has("exceptions") || sections.has("flows") || sections.has("constraints"),
      reason: "基线包含异常、流程或依赖约束，需要分析失败模式、跨角色和跨系统一致性",
    },
    {
      skill_id: "testing-for-ai",
      applicable: hasAi,
      reason: "基线涉及 AI/Agent 行为，需要按证据选择意图、参数提取、多轮上下文、约束保持、正确性、幻觉、工具使用和鲁棒性",
    },
    {
      skill_id: "evaluator-design",
      applicable: hasAi,
      reason: hasAi ? "AI/Agent 用例必须明确 Oracle、Evaluator、门槛和校准证据" : "当前基线不涉及 AI/Agent 评测",
    },
    {
      skill_id: "rag-testing",
      applicable: hasRag,
      reason: hasRag ? "基线涉及知识检索、引用或 Groundedness，需要分开评测检索与生成" : "当前基线没有 RAG 或知识检索信号",
    },
    {
      skill_id: "agent-security-testing",
      applicable: hasAgentSecurity,
      reason: hasAgentSecurity ? "AI/Agent 处理不可信输入、知识或工具，需要规划注入、越权和敏感信息测试" : "当前证据不足以证明存在 Agent 安全攻击面",
    },
  ];
}
