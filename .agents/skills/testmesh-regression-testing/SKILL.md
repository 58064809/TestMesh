---
name: testmesh-regression-testing
description: Reproduce TestMesh regressions at the correct layer and verify frozen input, evidence, schema, PostgreSQL recovery, and downstream behavior.
---

# TestMesh 回归验证

复用 Superpowers 的 test-driven-development。按 [失败模式表](../../../docs/CODEX_WORKFLOW.md) 选择现有入口。输入来自同一运行的原始文件、模型响应和检查点。先在可复现旧版本运行同一断言，再在新版本运行。

引用和 Schema 在本地校验，核验语义用实际历史响应回放，数据库恢复使用隔离 PostgreSQL。恢复场景故障注入后验证前置调用未重复、输入变化拒绝恢复、候选幂等。按受影响模块跑完整回归。记录命令、退出码、失败断言和跳过项。
