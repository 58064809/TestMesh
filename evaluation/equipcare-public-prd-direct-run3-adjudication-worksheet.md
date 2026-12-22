# 需求审查人工裁决工作表

- 来源报告：`evaluation/equipcare-public-prd-holdout-comparison-v1.json`
- 运行：directRuns / run 3
- Benchmark：EquipCare 公开 PRD 跨业务留出审查集 · 1.0.0-candidate-frozen-2026-11-23 · pending-human-approval
- 注意：自动建议只用于定位，不代表正确性。所有候选必须核对原文后人工裁决。

## 1. F-001

- 分类：`explicit_open_issue` / `missing` / `explicit`
- 置信度：0.99
- 来源：无（直喂基线）
- 候选描述：文档状态为“待评审”，且明确说明 C–L 内容位于其他文档，但当前原文未包含这些文档。触发场景：验收需要依据状态机、数据库、接口规划、开发计划和风险标准进行接口及流程测试。未定义或未提供行为：工单完整状态转移、字段约束、接口请求响应、错误码、验收标准和交付边界无法从本文件确认。可能影响：无法形成完整测试基线，尤其无法验证“禁止直接 set status”、幂等、事务边界及接口契约。需确认是否将引用文档作为同一版本的强制需求输入，并明确冲突时的优先级。
- 自动定位建议：`EC-STATE-OVERDUE-EXIT`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 2. F-002

- 分类：`review_question` / `conflict` / `inferred`
- 置信度：0.97
- 来源：无（直喂基线）
- 候选描述：FR-01规定设备状态仅允许IN_USE与IDLE互转，进入REPAIRING由工单流转触发、报废仅ADMIN操作；但权限矩阵仍向EQUIP_ADMIN授予asset:equipment:status，且FR-01角色说明允许EQUIP_ADMIN增删改。触发场景：EQUIP_ADMIN调用设备状态变更接口。未定义或矛盾行为：该接口是否仅允许IN_USE/IDLE互转，还是应禁止EQUIP_ADMIN对状态执行任何手工变更。可能影响：越权改变REPAIRING、SCRAPPED状态，破坏设备与工单状态一致性。需确认状态权限的细分动作及后端校验规则。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-PERMISSION-EQUIP-ADMIN-SCOPE`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 3. F-003

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.95
- 来源：无（直喂基线）
- 候选描述：FR-06规定工单创建成功后设备置为REPAIRING，工单COMPLETED后置回IN_USE，CANCELLED后恢复prev_equipment_status；但同一设备允许存在多个不同来源异常合并到已有未完结工单，且手工报修在已有未完结工单时仅提示可追加。触发场景：同一设备存在多个工单、工单被取消或完成的并发操作。未定义行为：设备状态恢复是否需要检查该设备是否仍有其他未完结工单，prev_equipment_status由哪次工单保存及如何处理嵌套/并发工单。可能影响：工单仍在维修时设备被错误恢复为IN_USE或覆盖原状态。需确认设备状态联动应按设备维度还是单工单维度计算。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=3，自动命中）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=3，自动命中）；`EC-RULE-MERGE-TARGET`（score=3，自动命中）；`EC-STATE-CANCEL-SOURCES`（score=3，自动命中）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 4. F-004

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.94
- 来源：无（直喂基线）
- 候选描述：FR-06的累计升级规则规定同一设备同一巡检项24小时内异常次数≥2时，本次异常自动提升为HIGH并转单，但未定义次数统计范围和并发判定方式。触发场景：同一任务重复提交、多个任务同时提交、异常已合并到已有工单或前一次异常已关闭。未定义行为：是否按提交成功的异常记录计数、是否排除已撤销/重复异常、24小时按自然日还是滚动24小时，以及并发下如何保证只触发一次升级。可能影响：误升级、漏升级或重复建单。需确认统计口径、去重键、时间基准和并发锁定策略。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=3，自动命中）；`EC-CONFLICT-NUMBER-RANGE`（score=2）；`EC-RULE-MERGE-TARGET`（score=2）；`EC-DATA-REJECT-COUNT`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 5. F-005

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.92
- 来源：无（直喂基线）
- 候选描述：FR-06规定相同fault_type的未完结工单可合并异常，但fault_type来源于字典且异常记录本身未明确是否必填、如何映射巡检项异常、是否区分设备和工单等级。触发场景：巡检异常自动转单或人工追加到已有工单。未定义行为：故障类型为空、字典停用、同义故障类型、不同优先级异常合并时工单level/P1-P4是否升级。可能影响：合并条件不一致、SLA政策错误、工单优先级无法反映新增的高等级故障。需确认fault_type必填性、标准化规则及合并后的等级和SLA处理。
- 自动定位建议：`EC-RULE-MERGE-TARGET`（score=3，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-DATA-REJECT-COUNT`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 6. F-006

- 分类：`review_question` / `conflict` / `inferred`
- 置信度：0.93
- 来源：无（直喂基线）
- 候选描述：FR-03要求发布模板后禁止编辑并通过新建版本修改，旧版本自动DISABLED；FR-04又规定已启用计划可通过“重新展开”刷新设备清单，但未定义模板新版本是否自动替换计划引用。触发场景：计划引用旧模板时发布新版本，或计划重新展开作用域。未定义或可能矛盾行为：计划继续使用旧版本、自动切换新版本，或重新展开同时改变模板版本；已生成和未生成任务各自引用哪个版本也未说明。可能影响：历史可解释性、后续任务内容和验收结果不一致。需确认模板版本与计划、任务之间的绑定和升级规则。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=2）；`EC-DATA-REJECT-COUNT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 7. F-007

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.95
- 来源：无（直喂基线）
- 候选描述：FR-04定义DAILY、WEEKLY、MONTHLY周期及提前生成任务，但未明确计划时区、计划生效日、月末不存在日期的处理、夏令时以及生成窗口跨日时plan_date如何确定。触发场景：设置每月31日、每日23:30、跨时区部署或定时任务重启补偿。未定义行为：任务是否跳过、顺延、生成到下月，及next_generate_time如何计算。可能影响：任务漏生成、重复生成和逾期统计错误。需确认周期配置JSON的完整schema、时区和边界算法。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-NOTIFICATION-RECOVERY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 8. F-008

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.96
- 来源：无（直喂基线）
- 候选描述：FR-05允许任务从PENDING/IN_PROGRESS进入OVERDUE且仍可继续执行，但状态机同时列出SUBMITTED和COMPLETED，未定义OVERDUE状态下允许的完整转移及系统置位时机。触发场景：任务已OVERDUE后继续填写、提交，或提交后定时扫描再次运行。未定义行为：OVERDUE→SUBMITTED→COMPLETED是否有效、OVERDUE任务能否取消、逾期标志是否可逆以及提交后是否仍会被置为OVERDUE。可能影响：状态机非法转移、重复统计和任务无法闭环。需确认OVERDUE是独立状态还是标志位，以及所有转移和统计口径。
- 自动定位建议：`EC-STATE-OVERDUE-EXIT`（score=5，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 9. F-009

- 分类：`review_question` / `conflict` / `inferred`
- 置信度：0.95
- 来源：无（直喂基线）
- 候选描述：FR-09规定提交验收前已申请备件必须处于ISSUED或REJECTED且无APPLIED悬挂；FR-12又规定出库失败后允许修改数量重新申请，但未说明原申请如何从APPLIED转为REJECTED或取消。触发场景：维修人申请备件后库存不足、部分出库或修改数量。未定义或矛盾行为：申请状态流转、部分出库、剩余数量处理及再次申请是否造成重复领用。可能影响：无法提交验收、库存流水与工单备件明细不一致、库存重复扣减。需确认备件申请状态机、部分出库和申请取消规则。
- 自动定位建议：`EC-FP-INFLIGHT-SLA-POLICY`（score=2）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-STATE-CANCEL-SOURCES`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-SELF-VERIFY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 10. F-010

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.93
- 来源：无（直喂基线）
- 候选描述：FR-10规定验收驳回时未实际使用的备件可退料，退料后才可再次提交验收，但未定义“实际使用”的判定、退料范围及退料与维修记录之间的关联。触发场景：部分备件使用、已出库但未标记APPLIED、多个申请批次或退料操作并发。未定义行为：是否允许部分退料、谁确认使用量、退料库存回增时间，以及退料后工单备件状态如何变更。可能影响：库存账实不符、验收前置条件绕过或工单成本错误。需确认备件使用确认和退料状态机。
- 自动定位建议：`EC-CONFLICT-NUMBER-RANGE`（score=2）；`EC-FP-STOCK-NEGATIVE`（score=2）；`EC-DATA-REJECT-COUNT`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-HEALTH-WINDOW-SCOPE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 11. F-011

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.97
- 来源：无（直喂基线）
- 候选描述：FR-13定义SLA预警为剩余时间≤warn_percent（默认80%），但未明确warn_percent是总时限的百分比、剩余比例还是已消耗比例；同时响应超时与修复超时分别统计，但未说明响应计时起止点和接单拒接/转派后的重新计算规则。触发场景：工单创建后接近响应截止、拒接转派、维修挂起或转派。未定义行为：预警触发时间、响应超时是否只看首次接单、转派是否继承原截止时间。可能影响：不同实现产生不同预警和SLA达成率。需确认计算公式、时间锚点、转派继承规则及重复通知抑制。
- 自动定位建议：`EC-SLA-WARN-PERCENT`（score=4，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-DATA-REJECT-COUNT`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 12. F-012

- 分类：`review_question` / `ambiguity` / `inferred`
- 置信度：0.96
- 来源：无（直喂基线）
- 候选描述：FR-14健康评分使用“工单权重、超时工单数、巡检异常数、逾期巡检任务数、正常任务数”，但未定义统计哪些状态和时间点的数据。触发场景：工单取消、合并异常、重复异常、巡检任务OVERDUE后完成、设备报废或被删除。未定义行为：取消工单是否计入故障/超时，合并异常按异常数还是工单数，完成的逾期任务是否同时计入正常和逾期，以及90天窗口按事件时间还是完结时间。可能影响：健康分不可复现、增量重算与每日全量结果不一致。需确认各指标的状态过滤、去重和时间字段。
- 自动定位建议：`EC-HEALTH-WINDOW-SCOPE`（score=5，自动命中）；`EC-STATE-CANCEL-SOURCES`（score=3，自动命中）；`EC-STATE-OVERDUE-EXIT`（score=3，自动命中）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-PERMISSION-EQUIP-ADMIN-SCOPE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 13. F-013

- 分类：`review_question` / `conflict` / `inferred`
- 置信度：0.98
- 来源：无（直喂基线）
- 候选描述：FR-16规定一个用户可拥有多角色且权限取并集；但角色矩阵和数据范围对同一用户的“仅本人/仅待验收/全量只读”等范围未定义合并规则。触发场景：用户同时拥有INSPECTOR、REPAIRMAN、VERIFIER或MANAGER与其他角色。未定义行为：数据范围取并集、交集还是按资源分别计算；MANAGER的全量只读是否会与其他角色的写权限合并，及自验收约束以哪一角色身份判断。可能影响：越权查看或操作、数据泄露和角色互斥校验失效。需确认多角色权限与数据范围的统一计算模型。
- 自动定位建议：`EC-PERMISSION-EQUIP-ADMIN-SCOPE`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-SELF-VERIFY`（score=1）；`EC-RULE-CANCEL-EQUIPMENT-STATE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 14. F-014

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.91
- 来源：无（直喂基线）
- 候选描述：FR-16要求禁用用户即时失效，并通过Redis会话黑名单和每次请求校验实现，但未定义JWT有效期、黑名单TTL、Redis不可用时的处理及已有请求并发执行的边界。触发场景：用户被禁用、Redis故障、多个请求同时到达或令牌已过期。未定义行为：禁用后正在执行的写请求是否允许完成，Redis不可用时是拒绝全部请求还是降级放行。可能影响：账号禁用不生效、系统整体不可用或形成安全绕过。需确认会话失效时延目标、故障降级策略和一致性要求。
- 自动定位建议：`EC-RULE-MERGE-TARGET`（score=2）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-STOCK-NEGATIVE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 15. F-015

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.9
- 来源：无（直喂基线）
- 候选描述：FR-17规定审计日志异步写入，队列满时降级同步，保留180天后归档删除，但未定义应用崩溃、数据库写入失败、队列消息丢失和归档失败时的补偿与告警。触发场景：关键状态变更成功后审计写入失败或进程重启。未定义行为：业务事务是否因审计失败回滚、如何保证关键操作审计完整性、重复写入如何去重。可能影响：无法满足可追溯目标，且测试无法判定审计一致性。需确认审计可靠性等级、失败重试、幂等键和监控指标。
- 自动定位建议：`EC-FP-NOTIFICATION-RECOVERY`（score=3，自动命中）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-RULE-MERGE-TARGET`（score=1）；`EC-STATE-CANCEL-SOURCES`（score=1）；`EC-STATE-OVERDUE-EXIT`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

## 16. F-016

- 分类：`review_question` / `missing` / `inferred`
- 置信度：0.97
- 来源：无（直喂基线）
- 候选描述：非功能要求给出P95≤500ms、50并发、10万工单量级和2C4G部署，但未定义测试环境、数据分布、接口范围、缓存命中率、测量方法、持续时间和通过阈值的统计口径。触发场景：进行性能、并发和单机资源验收。未定义行为：哪些列表接口纳入P95，错误请求是否计入，50并发是在线连接数还是同时请求数，定时任务运行时是否纳入。可能影响：不同测试方案得出不可比较的结论，无法客观验收。需确认性能基线、负载模型、资源上限和验收报告格式。
- 自动定位建议：`EC-NFR-MEASUREMENT`（score=5，自动命中）；`EC-HEALTH-WINDOW-SCOPE`（score=2）；`EC-CONFLICT-NUMBER-RANGE`（score=1）；`EC-FP-INFLIGHT-SLA-POLICY`（score=1）；`EC-FP-STOCK-NEGATIVE`（score=1）

人工裁决：
- verdict：
- goldId：
- classificationCorrect：
- evidenceValid：
- notes：

