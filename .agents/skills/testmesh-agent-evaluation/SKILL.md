---
name: testmesh-agent-evaluation
description: Evaluate TestMesh Agent, prompt, skill routing, schema, retrieval, or evaluator changes against versioned evidence, independent labels, and Phoenix traces.
---

# TestMesh Agent 评测

读取对应阶段和样本 manifest。逐项记录材料哈希、模型、推理档、Prompt Package、实际 Schema、Skill 注册/适用/读取/使用证据、Trace 和结果版本。评审标签禁止进入 Agent 输入。

对照采用同模型、同输入、同设置。复用 Phoenix Dataset、Experiment 和 Evaluator，以及既有人工裁决工具。分别量化提取完整性、证据支撑、问题精确率和召回、重复、用量和失败。消融记录变更的单个变量，保留实际完整调用和失败分母。离线回放只评价可复放的边界。缺人工标签或付费实验授权时登记缺口。
