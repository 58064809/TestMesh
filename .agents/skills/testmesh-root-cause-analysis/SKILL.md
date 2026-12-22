---
name: testmesh-root-cause-analysis
description: Trace a TestMesh defect to its first incorrect state using saved candidates, Phoenix, checkpoints, database records, and actual code paths.
---

# TestMesh 根因分析

复用 Superpowers 的 systematic-debugging。先读对应阶段文档和 [失败模式表](../../../docs/CODEX_WORKFLOW.md)，用文件哈希或运行 ID 对齐材料、产物、运行版本。区分 runId、taskId、analysisId 与 traceId。

需求分析从 `RequirementAnalysisService.start` 追到来源登记、结构化提取、Finding 反证、质量核验、持久化与报告投影。先逐段对照 checkpoint、原始模型响应和报告，不用最终门禁值倒推最早错误。字段未经模型生成、已生成后丢失、真实存在但证据不足是不同路径。

留下最早出错的函数、输入与输出、最小复现和排除的假设。用未经修改的冻结产物复放可观察到故障时，优先走离线路径。
