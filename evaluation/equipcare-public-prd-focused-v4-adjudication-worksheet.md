# 需求审查人工裁决工作表

- 来源报告：`evaluation/equipcare-public-prd-regression-v4-focused.json`
- 运行：testmeshRuns / run 1
- Benchmark：EquipCare 公开 PRD 跨业务留出审查集 · 1.0.0-candidate-frozen-2026-11-23 · pending-human-approval
- 注意：自动建议只用于定位，不代表正确性。所有候选必须核对原文后人工裁决。

## 1. BUSINESS_LOGIC-001-F-001

- 分类：`conditional_risk` / `ambiguity` / `inferred`
- 置信度：0.91
- 来源：`SRC-031`、`SRC-033`、`SRC-035`、`SRC-037`
- 候选描述：触发：巡检任务已进入 OVERDUE、工单正在异步通知重试或设备状态发生并发变化时收到提交、取消、接单等事件；未定义/歧义：未规定旧事件、迟到通知或重复请求是否可更新状态、上下文和页面，以及采用何种版本/失效判定；影响：可能出现已取消或已完成对象被迟到事件覆盖；需确认：各状态对迟到事件和重复事件的有效性及版本规则。
- 自动定位建议：`EC-STATE-CANCEL-SOURCES`（score=3，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-STATE-OVERDUE-EXIT`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 2. BUSINESS_LOGIC-002-F-002

- 分类：`conditional_risk` / `ambiguity` / `inferred`
- 置信度：0.94
- 来源：`SRC-033`、`SRC-035`
- 候选描述：触发：同一设备存在多个按不同故障类型建立的未完结工单，任一工单完成或取消；未定义/歧义：设备状态按哪个工单事件更新，以及取消时 prev_equipment_status 是否仍代表当前真实状态；影响：设备可能在仍有维修工单时被置回 IN_USE 或恢复为过时状态；需确认：多工单并存时设备状态的聚合和事件优先级。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=2）；`EC-RULE-MERGE-TARGET`（score=2）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 3. BUSINESS_LOGIC-003-F-003

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.84
- 来源：`SRC-016`、`SRC-018`、`SRC-023`、`SRC-031`、`SRC-035`、`SRC-039`
- 候选描述：触发：管理员、设备管理员、负责人或其他角色查询、导出、监督或查看关联异常/历史记录；未定义/歧义：全角色按权限查询未说明各查询对象的主体授权、部门边界、跨用户/跨租户隔离和导出范围；影响：同一数据可能对不同角色可见性不一致；需确认：每个读取、导出和监督动作的具体授权与数据范围。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-PERMISSION-EQUIP-ADMIN-SCOPE`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 4. BUSINESS_LOGIC-004-F-004

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.9
- 来源：`SRC-031`、`SRC-035`、`SRC-039`
- 候选描述：触发：巡检任务在 OVERDUE 后继续执行，或维修工单从 SUSPENDED 恢复、取消或接收迟到提交；未定义/歧义：未给出 OVERDUE 的完整出口及其与 SUBMITTED/COMPLETED/CANCELLED 的优先关系，也未明确挂起工单恢复事件和可操作状态；影响：不同实现可能允许已取消任务提交、重复完成或错误恢复；需确认：这些非终态的合法出口、禁止事件和终态恢复规则。
- 自动定位建议：`EC-STATE-CANCEL-SOURCES`（score=4，自动命中）；`EC-STATE-OVERDUE-EXIT`（score=3，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 5. BUSINESS_LOGIC-005-F-005

- 分类：`conditional_risk` / `conflict` / `inferred`
- 置信度：0.96
- 来源：`SRC-033`、`SRC-035`
- 候选描述：触发：自动转单创建工单后取消，或异常合并到已有工单后该工单取消；未定义/歧义/冲突：设备联动要求按工单完成/取消更新设备状态，工单取消又要求释放设备状态，但未说明关联异常仍存在、其他未完结工单存在时的适用优先级；影响：设备状态可能与未处理异常或其他工单不一致；需确认取消和完成事件对设备状态的统一判定。
- 自动定位建议：`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=4，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=3）；`EC-RULE-MERGE-TARGET`（score=2）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 6. BUSINESS_LOGIC-006-F-006

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.93
- 来源：`SRC-033`
- 候选描述：触发：LOW 且 auto_work_order=0 的异常进入异常池后由管理员关闭或人工转单；未定义/歧义：未规定关闭、人工转单后的异常状态、重复转单幂等性及与累计升级规则的关系；影响：同一异常可能被重复处理，且异常池无法形成可验收的终态分类；需确认：人工关闭和人工转单的状态、权限、幂等及后续升级行为。
- 自动定位建议：`EC-RULE-MEDIUM-ANOMALY`（score=3，自动命中）；`EC-DATA-REJECT-COUNT`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 7. BUSINESS_LOGIC-007-F-007

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.88
- 来源：`SRC-029`
- 候选描述：触发：巡检计划采用 WEEKLY 或 MONTHLY，cycle_config 缺少周几、日期为 0/负数/超月天数、时间或时区等值；未定义/歧义：仅规定周期配置非法时返回 400，未定义各边界组合的判定和生成时刻；影响：计划可能被错误启用、跳过周期或生成重复任务；需确认：周期配置字段的必填性、合法范围、时区和月末策略。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-STOCK-NEGATIVE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 8. BUSINESS_LOGIC-008-F-008

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.95
- 来源：`SRC-033`、`SRC-035`
- 候选描述：触发：同一设备同时存在不同 fault_type 的未完结工单，且其中一个完成或取消；未定义/歧义：合并规则只处理相同故障类型，未定义多工单的目标选择、设备状态聚合、异常关联和完成顺序；影响：设备状态、SLA 和页面聚合结果可能不一致；需确认不同故障类型工单是否允许并存及其聚合规则。
- 自动定位建议：`EC-RULE-MERGE-TARGET`（score=4，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=3，自动命中）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=2）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 9. BUSINESS_LOGIC-009-F-009

- 分类：`conditional_risk` / `ambiguity` / `inferred`
- 置信度：0.9
- 来源：`SRC-035`、`SRC-037`
- 候选描述：触发：工单被拒接后重新派单、撤回、转派或维修人被替换；未定义/歧义：reject_count 是按工单、维修人、派单轮次还是生命周期累计，转派和撤回是否改变统计；影响：达到 reject_count≥3 的升级通知和在手工单数警告可能出现不同结果；需确认各计数的归属、重置和累计边界。
- 自动定位建议：`EC-DATA-REJECT-COUNT`（score=3，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-SELF-VERIFY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 10. BUSINESS_LOGIC-010-F-010

- 分类：`conditional_risk` / `ambiguity` / `inferred`
- 置信度：0.97
- 来源：`SRC-016`、`SRC-018`、`SRC-023`、`SRC-031`、`SRC-035`、`SRC-039`
- 候选描述：触发：同一账号同时拥有 ADMIN、EQUIP_ADMIN、MANAGER 或其他角色，或设备管理员被配置为部门范围；未定义/歧义：角色功能权限与数据范围的合并方式未说明，且“全角色按权限查询”没有给出优先级；影响：同一用户对设备、工单、巡检任务和历史记录的可见数据及写权限可能因实现而异；需确认多角色取并集、交集或最高权限，以及部门范围覆盖规则。
- 自动定位建议：`EC-PERMISSION-EQUIP-ADMIN-SCOPE`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 11. CONTRACT_QUALITY-001-F-001

- 分类：`conditional_risk` / `ambiguity` / `inferred`
- 置信度：0.98
- 来源：`SRC-027`、`SRC-031`
- 候选描述：触发：NUMBER 巡检项输入达到范围边界或包含超过 3 位小数；未定义/歧义：decimal(12,3) 与 `[min_value, max_value]` 之间的舍入、截断或拒绝规则及其先后顺序未定义；影响：边界值可能因精度处理不同而被判定为正常或异常；需确认：超过 3 位小数的输入如何处理，以及精度处理是在范围校验前还是后执行。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 12. CONTRACT_QUALITY-002-F-002

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.96
- 来源：`SRC-011`、`SRC-041`
- 候选描述：触发：设备每日健康分生成及低于 60 分进入高危清单；未定义/歧义：健康分计算公式、数据缺失时的分值、生成完成时限及异步失败后的状态和重试未定义；影响：无法验收健康分数值、高危清单时效和失败后的可见结果；需确认：健康分口径、空数据语义、计算 SLA 及失败处理。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-NOTIFICATION-RECOVERY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-SLA-ZERO-DENOMINATOR`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 13. CONTRACT_QUALITY-003-F-003

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.9
- 来源：`SRC-025`、`SRC-031`、`SRC-035`
- 候选描述：触发：扫码页最近 3 条工单、任务详情最近 3 次历史值及工单详情聚合展示；未定义/歧义：总数与数组长度、唯一 ID、排序键及排序方向、必填字段缺失，以及响应不满足数量或唯一性不变量时的处理未定义；影响：分页或展示结果可能不稳定，且同一资源可能重复或被错误呈现；需确认：各响应的数量/排序/唯一性契约及异常响应处理策略。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 14. CONTRACT_QUALITY-004-F-004

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.95
- 来源：`SRC-041`、`SRC-047`
- 候选描述：触发：验收通过后异步重算设备健康分且页面刷新可见；未定义/歧义：重算完成时限、超时判定、失败重试次数、告警方式及超时后的健康分/页面状态出口未定义；影响：用户可能看到旧分数，且异步任务长期失败时无法判定业务是否完成；需确认：健康分重算的时限、失败终态和用户可见行为。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-NOTIFICATION-RECOVERY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 15. CONTRACT_QUALITY-005-F-005

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.91
- 来源：`SRC-029`、`SRC-035`、`SRC-037`、`SRC-041`
- 候选描述：触发：配置周期、填写故障类型/描述/原因或处理历史输入；未定义/歧义：cycle_config 的字段范围与时区、字典未知值、文本空白、自定义输入及历史值兼容规则未完整定义；影响：非法或历史输入的接受、拒绝及后续任务生成可能不一致；需确认：各输入字段的格式、允许值、空白/未知值处理和兼容策略。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 16. CONTRACT_QUALITY-006-F-006

- 分类：`conditional_risk` / `ambiguity` / `inferred`
- 置信度：0.97
- 来源：`SRC-047`、`SRC-011`
- 候选描述：触发：按角色、等级、月份统计 SLA 达成率，或当期没有已完结工单；未定义/歧义：角色归属口径、月份边界与时区、跨月工单归属、迟到数据处理及分母为零时的结果未定义；影响：同一批工单可能得到不同达成率，空集合时无法确定报表结果；需确认：时间和角色归属、迟到数据口径及零分母返回值。
- 自动定位建议：`EC-SLA-ZERO-DENOMINATOR`（score=4）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 17. CONTRACT_QUALITY-007-F-007

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.99
- 来源：`SRC-011`
- 候选描述：触发：每日计算设备健康分并按 60 分阈值生成高危清单；未定义/歧义：健康分的计算对象、权重、时间窗口、数据去重与状态过滤，以及无巡检数据或部分数据时的结果未定义；影响：健康分与高危清单无法独立复算和验收；需确认：健康分公式及空集合、缺失数据和迟到数据语义。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 18. RESILIENCE-001-F-001

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.94
- 来源：`SRC-033`、`SRC-053`
- 候选描述：触发：巡检任务提交、异常复核及自动转单处理后出现原始结果为空、部分候选存活或全部候选被淘汰；未定义/歧义：未分别规定上述结果的业务终态、提示、异常池处理和统计分类，也未明确技术成功与业务无结果、数据异常的边界；影响：前端提示、任务可重试性、统计口径及后续转单行为可能不一致；需确认：分别确定空结果、部分结果和全部淘汰的状态与用户呈现，并区分原始空集合和复核后空集合。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-RULE-MEDIUM-ANOMALY`（score=2）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 19. RESILIENCE-002-F-002

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.98
- 来源：`SRC-033`、`SRC-057`
- 候选描述：触发：转单成功但通知发送失败，或消息补偿任务重复失败；未定义/歧义：虽规定消息表置 FAILED 并由补偿任务重试，但未定义重试上限、最终失败状态、告警责任、恢复后的去重及用户如何获知通知未送达；影响：业务已创建而关键责任人可能长期不可见，且失败消息可能无限重试或重复通知；需确认：明确重试终态、告警与人工处置、恢复后的状态更新和通知幂等规则。
- 自动定位建议：`EC-FP-NOTIFICATION-RECOVERY`（score=3，自动命中）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-RULE-MEDIUM-ANOMALY`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 20. RESILIENCE-003-F-003

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.9
- 来源：`SRC-033`、`SRC-035`、`SRC-037`、`SRC-045`
- 候选描述：触发：同一手工报修、派单/转派/撤回或库存出入库请求因用户重复点击、超时重试、网络重放或并发提交再次到达；未定义/歧义：已有异常转单唯一索引和接单条件更新，但未规定这些操作的幂等键、重复请求的结果复用及状态日志/库存流水是否只产生一次；影响：可能产生重复工单、重复派单记录、竞争状态或重复库存副作用；需确认：逐项定义请求幂等边界、重复事件处理和可复用结果。
- 自动定位建议：`EC-FP-STOCK-NEGATIVE`（score=2）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-ACCEPT-CONCURRENCY`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 21. RESILIENCE-004-F-004

- 分类：`conditional_risk` / `missing` / `inferred`
- 置信度：0.87
- 来源：`SRC-016`、`SRC-035`、`SRC-045`、`SRC-057`
- 候选描述：触发：管理员修改权限或敏感配置、进行库存调整/冲正、取消工单，或以其他角色代客执行敏感操作；未定义/歧义：审计字段包含操作人、动作和请求参数，但未明确上述操作是否必须记录业务对象前后值、代理身份与授权依据，也未定义审计异步写入失败时主操作是否成功及补偿追溯；影响：无法可靠还原敏感数据变化和责任归属，且审计缺失可能不被发现；需确认：逐类明确审计字段、失败处置、访问权限和保留/归档后的可追溯性。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=2）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=2）；`EC-FP-NOTIFICATION-RECOVERY`（score=1）；`EC-FP-STOCK-NEGATIVE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

