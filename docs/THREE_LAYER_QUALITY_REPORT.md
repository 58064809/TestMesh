# TestMesh 三层质量演示报告

生成时间：2026-11-17 20:24（Asia/Shanghai）  
证据类型：`controlled-simulation`  
总体结论：**BLOCKED，不满足真实项目或生产发布条件。**

本报告严格区分被测系统质量、TestMesh 自身质量和 Evaluator 质量。模拟批准人、模拟业务、合成 Dataset 和受控实验都不等同于真实项目签署或生产证据。

## 1. 工程资产链

| 资产 | 结果 |
|---|---:|
| 冻结需求基线 | 66 个已接受条目、35 个来源引用 |
| Test Model | M-01～M-04 共 4 个行为模型、7 个风险、60 个测试点 |
| Test Condition | 138 条，全部有来源与主要追溯对象 |
| Test Case | 138 条，一条条件对应一条独立用例 |
| AI Test Case | 82 条 |
| Dataset | 82 条已审核并冻结的受控样本，AI 用例结构覆盖 82/82 |
| Phoenix Dataset | `RGF0YXNldDo1`，版本 `RGF0YXNldFZlcnNpb246NQ==` |

Approved Test Model Version：`9d3cefc3-dffd-4a0c-ab3a-feac3c15978b`  
Approved Test Condition Version：`7da6c1b3-b4ce-46f9-bb2e-57166a581a53`  
Approved Test Case Version：`1524bd5c-f10d-44ab-9f71-dcbe825723fe`  
Frozen Sample Set：`2b0088fc-22c8-499c-95fb-503f4d4d060d`

在线模型生成连续出现三种失败：严格 Schema 边界错误、`TCND-089` 断裂引用、请求超时。因此最终用受控参考模型和确定性投影完成后续链路。该结果只证明 TestMesh 的资产流转和 Gate 能运行，**不证明在线模型生成质量通过**。

## 2. 第一层：被测模拟 AI 应用

统一 YAML 场景 `smart-shopping.testmesh.yaml` 经 TestMesh FastAPI 执行器运行：

| 结果 | 数值 |
|---|---:|
| 步骤/证据项 | 4/4 通过 |
| 失败项 | 0 |
| 结构化断言 | 14/14 通过 |
| 覆盖内容 | 意图、数量、三轮上下文、预算、重量、工具参数、商品 ID、数量不足回复、Trace ID 格式 |

第一次执行因 localhost 被系统代理接管而返回 502；修复执行器的本地直连策略后，同一 YAML 重跑通过。首次失败没有被改写为通过。

质量结论：**BLOCKED / 证据不足。** 当前只执行一个三轮主场景，尚未执行 82 条 AI 用例的全部 Dataset。模拟目标也尚未实现品牌别名、数量非法边界、价格冲突、单位换算、取消/重置、NO_RESULT、工具重试/失败等完整 V1.0 行为，不能用 4/4 场景项推导整体业务质量通过。

## 3. 第二层：TestMesh 自身

### 工程健康

| 检查 | 结果 |
|---|---:|
| ESLint | 通过，0 error / 0 warning |
| Node 测试 | 171/171 通过 |
| Python 测试 | 24/24 通过 |
| 生产构建 | 通过 |
| Prompt/Skill 路由受控集 | 12/12，Exact Match/Precision/Recall 均为 100% |
| 生产依赖审计 | 0 个已知漏洞 |

生产包仍有约 1.84 MB（gzip 546.85 KB）的单块告警，需要代码分割；完整依赖审计仍包含开发依赖风险，不能把生产审计为 0 解释为整个供应链无风险。

### TestMesh AI 质量档案

官方候选档案 `candidate-v2` 仍为 `pending`：

| 指标 | 实际 | 门槛 | 结论 |
|---|---:|---:|---|
| 受控缺陷检出率 | 95%（19/20） | ≥90% | 通过 |
| 实验运行成功率 | 95%（19/20） | 100% | 阻断 |
| 过度报告复核率 | 60%（12/20） | ≤50% | 阻断 |

本轮新增发现并修复：文本 PRD 不应强制依赖 Docling、TestModel 归一化混入 `behavior_models`、模拟参考对旧编号写死、localhost 错走系统代理、Evaluator JSONB 数组保存失败、认证上下文与 lint 问题，以及可安全升级的生产依赖漏洞。

仍未关闭：在线模型会产生断裂 TestCondition 引用且可能超时；需求基线的来源摘录没有完整保留表格中的品牌编码和单位换算细节；模拟参考仍属于受控资产而不是通用模型生成能力。

质量结论：**BLOCKED。** 工程回归健康，但 TestMesh AI 质量门禁未通过。

## 4. 第三层：Evaluator 自身

独立 Phoenix 校准实验：

- Dataset：`RGF0YXNldDo2`
- Dataset Version：`RGF0YXNldFZlcnNpb246Ng==`
- Experiment：`RXhwZXJpbWVudDoxMg==`
- Calibration Record：`110b48b4-a048-43c8-b42a-bcf4c2f07aa0`
- 样本：20 条，`pass/fail` 两类，`business-rules/tool-evidence` 两个切片
- 每条 Evaluator 重复 3 次，20% 样本双人标注

| 指标 | 实际 | 门槛 | 结论 |
|---|---:|---:|---|
| Accuracy | 90% | ≥85% | 通过 |
| Macro-F1 | 90% | ≥80% | 通过 |
| 最差类别 Recall | 90% | ≥75% | 通过 |
| 重复一致率 | 100% | ≥90% | 通过 |
| 最差切片 Accuracy | 90% | ≥70% | 通过 |
| 双人标注覆盖 | 20% | ≥20% | 通过 |

质量结论：**受控校准通过。** 该结论只适用于 `controlled_gold_label_code@1.0.0`。样本为合成数据，不能外推到其他代码 Evaluator，更不能外推到 LLM Judge；每个正式 Evaluator 版本仍需独立金标准校准。

## 5. 总门禁

| 层 | 结论 | 是否允许整体放行 |
|---|---|---|
| 被测系统 | 单场景通过，但覆盖严重不足 | 否 |
| TestMesh | 工程回归通过，AI 质量门禁阻断 | 否 |
| Evaluator | 指定代码 Evaluator 的受控校准通过 | 仅该版本可用 |

最终结论：**整体 BLOCKED。** 下一步应优先把 82 条冻结样本转成可执行输入与明确预期，扩展模拟目标或接入真实被测系统，按维度运行完整 Experiment；同时修复 TestModel/TestCondition 在线生成的断裂引用与超时策略，再在同一受控基准上回归 TestMesh 候选版本。
