---
name: testmesh-delivery-gate
description: Verify TestMesh implementation before handoff using the enforced local CI command, scoped integration tests, and evidence from an independent review.
---

# TestMesh 交付门禁

复用 Superpowers 的 verification-before-completion。执行 `npm run verify:delivery`。需求分析的数据库、检查点、发布或冻结改动执行 `npm run verify:delivery -- --requirement-postgres`，使用真实隔离 PostgreSQL。按 [开发与交付](../../../docs/CODEX_WORKFLOW.md) 完成受影响的后端或业务验证。

审阅源码差异、失败与修复后断言及独立审查意见。分别报告命令结果、跳过项、运行证据、业务语义状态和剩余风险。缺运行环境或独立裁决时保留待验收状态。
