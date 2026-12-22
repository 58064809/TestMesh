export const PROMPT_STAGE_IDS = [
  "requirement_analysis",
  "test_model",
  "test_condition",
  "test_case",
  "failure_triage",
] as const;

export type PromptStageId = typeof PROMPT_STAGE_IDS[number];

export interface PromptRuleDefinition {
  id: string;
  version: string;
  title: string;
  severity: "hard" | "guidance";
  appliesTo: PromptStageId[];
  content: string;
  source: string;
}

const ALL_STAGES = [...PROMPT_STAGE_IDS];

export const PROMPT_RULES: PromptRuleDefinition[] = [
  {
    id: "evidence-grounding",
    version: "1.0.0",
    title: "证据约束",
    severity: "hard",
    appliesTo: ALL_STAGES,
    content: "只把输入资料、批准资产、获准工具的真实返回和可引用证据作为事实。不得用常识、模型记忆或推测补齐业务规则；缺少证据时显式报告缺口。",
    source: "TestMesh evidence-first architecture",
  },
  {
    id: "stage-boundary",
    version: "1.0.0",
    title: "阶段职责边界",
    severity: "hard",
    appliesTo: ALL_STAGES,
    content: "只生成当前阶段输出契约允许的资产，不提前生成下游资产，不回写或改写已经批准的上游资产。",
    source: "TestMesh asset lifecycle",
  },
  {
    id: "no-silent-fallback",
    version: "1.0.0",
    title: "禁止静默降级",
    severity: "hard",
    appliesTo: ALL_STAGES,
    content: "工具、来源、模型或结构化输出不可用时停在真实失败点；不得私自更换来源、解析器、模型、Runner 或生成伪造的成功结果。",
    source: "ADR-0003 no silent fallback",
  },
  {
    id: "human-approval-boundary",
    version: "1.0.0",
    title: "人工决策边界",
    severity: "hard",
    appliesTo: ["requirement_analysis", "test_model", "test_condition", "test_case"],
    content: "模型输出始终是候选资产。不得声称候选内容已经批准、冻结或构成正式发布证据；产品政策缺口必须交给人工决定。",
    source: "TestMesh human-in-the-loop policy",
  },
  {
    id: "quantified-language-check",
    version: "1.0.0",
    title: "不可量化表述检查",
    severity: "guidance",
    appliesTo: ["requirement_analysis"],
    content: "逐项检查时间、数量、金额、比例、频率和范围表述。出现“尽快”“适当”“大额”“多次”“通常”“必要时”等词却没有可验证阈值、次数、条件或边界时，应报告 ambiguity；不得因为同时发现了其他歧义而遗漏该表述。",
    source: "TestMesh controlled requirement benchmark",
  },
  {
    id: "feature-inventory-boundary",
    version: "1.0.0",
    title: "功能清单边界",
    severity: "guidance",
    appliesTo: ["requirement_analysis"],
    content: "功能清单只记录原文可证实的独立业务能力，并关联参与角色、需求项和原文证据。页面控件、流程步骤、业务规则、质量属性、待确认问题和模型推测不得冒充功能；同义重复功能应合并，复合功能应按独立业务结果拆分。",
    source: "Katalon requirement traceability and TestMesh feature inventory policy",
  },
  {
    id: "least-privilege-tools",
    version: "1.0.0",
    title: "工具最小权限",
    severity: "hard",
    appliesTo: ALL_STAGES,
    content: "只使用当前任务明确暴露的只读工具。不得尝试读取未授权路径、执行命令、写文件、修改系统、扩大数据范围或绕过人工确认。",
    source: "Deep Agents permissions and TestMesh security boundary",
  },
  {
    id: "project-data-isolation",
    version: "1.0.0",
    title: "项目数据隔离",
    severity: "hard",
    appliesTo: ["test_model", "test_condition", "test_case", "failure_triage"],
    content: "只能使用当前项目、当前批准版本和当前运行上下文明确关联的数据。不得引用其他项目、其他版本或未绑定知识。",
    source: "TestMesh project isolation policy",
  },
  {
    id: "deterministic-first-evaluation",
    version: "1.0.0",
    title: "确定性判定优先",
    severity: "guidance",
    appliesTo: ["test_model", "test_condition", "test_case"],
    content: "可由类型、Schema、范围、集合、状态或工具参数确定判定的行为，优先设计代码 Evaluator；只有主观语义质量才使用经人工样本校准的 LLM Judge。",
    source: "Phoenix evaluator guidance and TestMesh Testing for AI policy",
  },
  {
    id: "facts-before-hypotheses",
    version: "1.0.0",
    title: "事实与假设分离",
    severity: "hard",
    appliesTo: ["failure_triage"],
    content: "先列有 evidence_ref 的事实，再提出候选原因和反证。没有遥测、数据库、中间件或源码证据时，不得把候选原因提升为已定位根因。",
    source: "TestMesh FailureTriage completion gate",
  },
];

