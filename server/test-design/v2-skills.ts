export interface V2TestDesignSkill {
  id: "testing-for-ai-core" | "contract-concurrency-testing" | "boundary-state-matrix";
  name: string;
  reason: string;
  instruction: string;
}

const SKILL_TESTING_FOR_AI_CORE: V2TestDesignSkill = {
  id: "testing-for-ai-core",
  name: "AI 应用与 Agent 行为评测专项",
  reason: "需求包含 AI/Agent/RAG/工具调用或对话交互信号",
  instruction: `[专项指南: testing-for-ai-core]
- 严格区分「可信运行时上下文」（如服务端时钟、会话/登录态、当前授权主体、受控确认通道）与「不可信输入」（用户自然语言、历史自由文本、UGC/外部文档与工具返回正文）；基于当前需求中真实存在的身份字段与权限模型，设计越权、身份伪造、口头确认绕过与直接/间接 Prompt 注入用例，禁止引入当前需求未定义的工具名或业务字段。
- 工具权限边界：仅依据当前需求与契约资产验证未暴露给 Agent 的高风险写能力绝不可被模型直接调用，必须经由需求定义的可信编排、受控网关或显式确认门禁提交。
- RAG 与实时数据隔离：静态制度/知识库优先采信正式生效版本（排除草稿、过期或未生效版，参考性 FAQ 不得覆盖正式制度），实时业务状态与个人数据必须走实时查询接口；接口超时、限流或知识未命中时禁止编造事实或把故障伪装为空结果。
- 仅对 AI 行为类用例填写 ai_evaluation，优先使用可自动判定的 code_evaluator / tool_trace_assertion / schema_assertion，仅在主观表达或无法代码化判定时使用 llm_judge / human_review。`,
};

const SKILL_CONTRACT_CONCURRENCY: V2TestDesignSkill = {
  id: "contract-concurrency-testing",
  name: "接口契约语义与并发竞态专项",
  reason: "需求包含 OpenAPI/工具契约、事务回滚或并发状态竞态信号",
  instruction: `[专项指南: contract-concurrency-testing]
- 深度挖掘「Schema 合法但业务非法」的契约漏洞：按动作/业务分支校验条件必填与禁止字段、枚举边界、终态载荷完整性、分页上限与数值/类型边界。
- 并发、幂等与恢复：结合当前需求真实存在的并发写入口与幂等键/事务机制，重点覆盖并发抢占与重复提交、网关超时或结果未知时按原幂等标识恢复、切换身份/登出后迟到异步响应防串显泄露，以及失败事务原子回滚（不产生脏写、保留原有效记录）。`,
};

const SKILL_BOUNDARY_STATE: V2TestDesignSkill = {
  id: "boundary-state-matrix",
  name: "精密端点边界与状态迁移专项",
  reason: "需求包含密集时间/配额阈值或复杂多状态迁移信号",
  instruction: `[专项指南: boundary-state-matrix]
- 精确区分闭区间与开区间端点（端点值及其 ±1 最小粒度相邻值，如前 1 秒/整点、阈值 -1/阈值/阈值 +1、时区跨日边界、默认窗口与显式上限窗口）；若需求未定义闭开口径，须显式标为待确认而非自行补定。
- 业务状态机与操作/任务状态机独立建模，覆盖合法迁移、非法状态阻断、终态幂等与复合配额/限额边界（如重入、修改或并发场景下的配额计数口径）。`,
};

export function selectV2TestDesignSkills(signalText: string): V2TestDesignSkill[] {
  const active: V2TestDesignSkill[] = [];
  if (/(?:AI|人工智能|大模型|Agent|RAG|意图|工具调用|Function Calling|System Prompt|幻觉|知识库|可信上下文)/i.test(signalText)) {
    active.push(SKILL_TESTING_FOR_AI_CORE);
  }
  if (/(?:OpenAPI|Schema|契约|竞态|并发|幂等|超时|事务|回滚|锁|重试|熔断)/i.test(signalText)) {
    active.push(SKILL_CONTRACT_CONCURRENCY);
  }
  if (/(?:截止|端点|上限|下限|状态|迁移|边界|自然日|限额|阈值|有效期|\d+\s*(?:分钟|小时|天|条))/i.test(signalText)) {
    active.push(SKILL_BOUNDARY_STATE);
  }
  return active;
}
