---
name: evaluator-design
description: 为 AI/Agent TestCase 选择代码判定、字段匹配、人工标注或经校准 LLM Judge，并定义样本、阈值、切片、解释和版本证据。批准基线涉及 AI 行为时使用。
metadata:
  version: "1.0.0"
  author: TestMesh
  source: "Phoenix official evaluator and annotation guidance"
---

# Evaluator 设计

## 选择顺序

1. 能用 Schema、exact、normalized、range、set、regex、状态或工具参数确定判断时，使用代码 Evaluator。
2. 需要领域专家判断时，使用人工 Annotation，并形成可复用标签集。
3. 只有语义正确性、Groundedness、相关性、风格等无法稳定硬编码时，才使用 LLM Judge。
4. LLM Judge 上线前必须和人工标签校准，记录模型、Prompt、参数、标签定义、混淆情况和关键切片表现。

## 每个 Evaluator 必须声明

- 评测对象和证据层；
- 输入字段、参考答案或上下文；
- 输出标签/分数及清晰含义；
- 通过阈值和 review 区间；
- 适用与不适用范围；
- 失败解释和样本级证据；
- Dataset、Evaluator Prompt/代码和模型版本。

## 防止指标误用

- 不用平均分掩盖 P0/P1 切片失败。
- 不把设计覆盖率当成执行通过率。
- 不用同一批样本同时调参和做最终验收；需要保留验证集。
- Evaluator 版本变化后重新校准门槛，旧分数不能直接与新版本等价。
- 无人工真值时明确标记未知，不生成看似精确的综合分。

