# 需求审查人工裁决工作表

- 来源报告：`evaluation/equipcare-public-prd-holdout-comparison-v1.json`
- 运行：testmeshRuns / run 3
- Benchmark：EquipCare 公开 PRD 跨业务留出审查集 · 1.0.0-candidate-frozen-2026-11-23 · pending-human-approval
- 注意：自动建议只用于定位，不代表正确性。所有候选必须核对原文后人工裁决。

## 1. F-001

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.97
- 来源：`SRC-027`、`SRC-029`、`SRC-039`、`SRC-041`、`SRC-043`、`SRC-045`
- 候选描述：触发：录入巡检NUMBER、备件数量、评分、文本长度或时间配置边界值；未定义/歧义：除NUMBER的闭区间和TEXT≤500外，数量是否允许0、小数及最大精度，评分是否仅允许整数，长度如何计数，周期日期无效值及时区如何处理；影响：同一输入可能被不同实现接受或拒绝；需确认：各字段的精度、舍入、空白计数、有效范围及日期边界。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 2. F-002

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.95
- 来源：`SRC-035`、`SRC-037`、`SRC-039`、`SRC-041`、`SRC-060`
- 候选描述：触发：提交故障描述、取消/拒接/挂起/驳回原因或维修摘要；未定义/歧义：≥10字的计数方式、纯空白和HTML过滤后的计数、repair_summary是否有长度下限均未说明；影响：必填校验和验收结果不可稳定复现；需确认：字符计数、空白规则、过滤顺序及字段长度限制。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-DATA-REJECT-COUNT`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 3. F-003

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.94
- 来源：`SRC-033`、`SRC-051`、`SRC-057`、`SRC-060`
- 候选描述：触发：健康分增量重算、消息补偿或异步审计处理失败、延迟或队列持续堆积；未定义/歧义：没有规定重试次数、最大完成时限、最终失败状态及告警/人工处置；影响：页面健康分、通知和审计可能长期滞后而无法判定系统是否完成；需确认：每类异步任务的时限、重试边界、失败可见性和最终一致性验收口径。
- 自动定位建议：`EC-FP-NOTIFICATION-RECOVERY`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 4. F-004

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.98
- 来源：`SRC-031`、`SRC-069`
- 候选描述：触发：巡检任务在PENDING或IN_PROGRESS期间被取消、逾期后继续提交，或提交请求迟到到达；未定义/歧义：OVERDUE是独立状态还是overdue_flag，取消与已提交请求的先后裁决、草稿清理和提交后的完成事件未规定；影响：可能出现已取消任务被完成、重复落库或逾期统计不一致；需确认：状态版本、取消生效点、迟到请求处理及草稿保留规则。
- 自动定位建议：`EC-STATE-CANCEL-SOURCES`（score=3，自动命中）；`EC-STATE-OVERDUE-EXIT`（score=3，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 5. F-005

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.9
- 来源：`SRC-033`、`SRC-041`、`SRC-051`
- 候选描述：触发：工单完成或驳回后异步更新设备健康分、设备状态或通知迟到返回；未定义/歧义：没有规定旧任务结果能否覆盖新一次状态、重算按事件时点还是当前数据，以及页面如何识别过期结果；影响：设备状态、健康分和页面展示可能回退或短暂互相矛盾；需确认：事件版本/时间顺序、过期结果丢弃规则和刷新可见时限。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 6. F-006

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.95
- 来源：`SRC-033`、`SRC-035`、`SRC-053`
- 候选描述：触发：提交包含多个异常项，或异常命中转单后被已有同故障工单合并；未定义/歧义：原始异常为空、部分转单、全部转单但全部合并时的返回结果、工单ID、异常状态和提示没有分别定义；影响：前端无法区分“无异常”“异常已登记未转单”“已新建工单”和“已合并工单”；需确认：各结果分区、异常与工单关联返回结构及关闭后的状态。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-RULE-MERGE-TARGET`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-RULE-MEDIUM-ANOMALY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 7. F-007

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.93
- 来源：`SRC-025`、`SRC-053`、`SRC-060`
- 候选描述：触发：列表、最近工单、统计图表或分页接口返回数据；未定义/歧义：total与数组长度、单页limit、排序稳定性、重复ID、缺失字段和分页期间数据变化时没有统一不变量及失败处理；影响：会出现重复/漏展示、统计数量与明细不一致或权限边界展示异常；需确认：分页契约、默认排序、重复数据处理和响应不变量失败时的策略。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=3，自动命中）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 8. F-008

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.96
- 来源：`SRC-025`、`SRC-053`、`SRC-060`
- 候选描述：触发：用户查看最近3条工单、Top10或继续加载列表；未定义/歧义：没有游标或offset契约、后续请求排除已展示实体的范围、排序并列时的稳定键及无更多数据分类；影响：继续获取可能重复或遗漏记录，空结果与无更多数据无法区分；需确认：继续请求语义、去重范围、排序和终止响应。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 9. F-009

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.92
- 来源：`SRC-033`、`SRC-035`、`SRC-041`、`SRC-045`、`SRC-065`、`SRC-067`、`SRC-069`
- 候选描述：触发：异常池关闭、追加异常到已有工单、驳回后退料或库存代理操作；未定义/歧义：相关动作的具体角色、是否允许原上报人或维修人代发起、数据范围和审计责任人在权限矩阵与功能条款间未完整对应；影响：可能越权修改异常、工单或库存，且无法确定合法操作者；需确认：每个动作的唯一主体、授权条件、对象范围和代操作记录。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=2）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-SELF-VERIFY`（score=1）；`EC-FP-STOCK-NEGATIVE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 10. F-010

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.96
- 来源：`SRC-031`、`SRC-033`、`SRC-039`、`SRC-051`、`SRC-057`
- 候选描述：触发：Redis草稿过期、文件上传失败、通知或消息补偿最终失败、健康分异步任务失败；未定义/歧义：失败后哪些业务已提交、哪些可重试、用户如何恢复及最终业务状态未分别定义；影响：用户可能重复提交、丢失草稿/附件或误以为通知已送达；需确认：各依赖失败点的事务边界、可重试条件、补偿终态和用户提示。
- 自动定位建议：`EC-FP-NOTIFICATION-RECOVERY`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 11. F-011

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.97
- 来源：`SRC-033`、`SRC-035`、`SRC-037`、`SRC-041`、`SRC-045`、`SRC-057`
- 候选描述：触发：客户端重试、双击或网络超时后重放手工报修、派单/转派、出库、退料、验收和通知补偿请求；未定义/歧义：除异常工单使用anomaly_id唯一索引外，其他操作没有幂等键、重复请求结果复用或重复副作用规则；影响：可能产生重复工单、重复流水、重复通知或重复状态日志；需确认：各写操作的幂等键、有效期、并发裁决及重复请求响应。
- 自动定位建议：`EC-FP-NOTIFICATION-RECOVERY`（score=2）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-STOCK-NEGATIVE`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 12. F-012

- 分类：`explicit_open_issue` / `missing` / `explicit`
- 置信度：0.99
- 来源：`SRC-031`、`SRC-069`
- 候选描述：触发：巡检任务进入SUBMITTED或OVERDUE；未定义/歧义：SUBMITTED由谁、何时转为COMPLETED，OVERDUE是状态还是标志、是否可从SUBMITTED进入及其出口均未确定；影响：任务可能永久停留、完成率和逾期统计无法统一；需确认：每个状态的进入事件、完成者、出口、终态及重复提交处理。
- 自动定位建议：`EC-STATE-OVERDUE-EXIT`（score=3，自动命中）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 13. F-013

- 分类：`review_question` / `conflict` / `inferred`
- 置信度：0.94
- 来源：`SRC-013`、`SRC-035`、`SRC-039`、`SRC-041`、`SRC-069`
- 候选描述：触发：维修工单生命周期执行状态迁移；未定义/歧义/冲突：FR-07仅说明进入派单池且要求固定8态，FR-09/FR-10分别使用SUSPENDED、PENDING_VERIFY，但状态操作矩阵未给出PENDING_VERIFY的进入动作以及维修提交验收后的明确状态日志规则；影响：无法完整验收状态机，可能出现未授权或无出口状态；需确认：完整状态枚举、每个进入/退出事件及提交验收的目标状态。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-RULE-MERGE-TARGET`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 14. F-014

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.95
- 来源：`SRC-023`、`SRC-043`、`SRC-045`、`SRC-047`、`SRC-055`、`SRC-057`
- 候选描述：触发：修改权限、调整库存、变更SLA、报废设备、取消工单或强制转派；未定义/歧义：审计仅规定请求参数、结果和错误信息，没有明确资源对象、前后值、关联单据、代理操作者和状态变更前后快照；影响：敏感配置和库存/状态变更无法可靠追溯；需确认：各敏感动作的对象标识、前后值、授权链及审计失败处理。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=2）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-FP-STOCK-NEGATIVE`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 15. F-015

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.91
- 来源：`SRC-037`、`SRC-041`、`SRC-045`、`SRC-051`、`SRC-057`
- 候选描述：触发：库存不足、技能不匹配、健康分异步刷新或审计/消息队列异常；未定义/歧义：“友好提示”“仅作提示”“页面刷新可见”等没有消息内容、展示时限、刷新条件或可观测判定；影响：验收无法判断提示是否出现、何时消失及是否代表业务已成功；需确认：每类提示的触发条件、固定结果码/文案、可见时限和成功失败含义。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-STOCK-NEGATIVE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 16. F-016

- 分类：`explicit_open_issue` / `conflict` / `explicit`
- 置信度：0.99
- 来源：`SRC-031`、`SRC-069`
- 候选描述：触发：巡检任务提交后推进任务状态；未定义/歧义/冲突：FR-05明确列出PENDING→IN_PROGRESS→SUBMITTED→COMPLETED，但状态操作权限矩阵只规定工单状态动作，没有任何角色或系统事件可执行SUBMITTED→COMPLETED；影响：核心巡检闭环和完成率缺少可执行授权，原文规则无法同时满足；需确认：由系统自动完成、管理员审核还是提交即完成，并补充对应权限及状态日志。
- 自动定位建议：`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

