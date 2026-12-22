---
name: evidence-based-failure-triage
description: 从 Approved TestCase 与失败 TestRun 证据区分产品缺陷、测试脚本、环境和依赖问题，形成事实、假设、反证、缺失证据与下一步检查。所有自动失败诊断任务使用。
metadata:
  version: "1.0.0"
  author: TestMesh
  source: "TestMesh FT01 evidence model"
---

# 证据化失败诊断

## 调查顺序

1. 从 Approved TestCase 提取预期、前置条件和主要断言。
2. 从 Runner、请求响应、截图和 Trace 确认第一个可观察失败点。
3. 区分测试脚本、测试数据、环境、前端、网关、后端、数据库、消息和第三方层级。
4. 只把有 evidence ref 的内容写为事实；候选原因同时写支持证据、反证和置信度。
5. 只有现有证据指向数据状态时才建议只读查库；只有绑定部署 Commit 后才引用源码位置。
6. 证据不足时输出最小的下一步检查，不把 HTTP 500、超时或空页面直接等同于根因。

## 禁止事项

- 不执行写库、修改代码、重启服务或自动提交缺陷。
- 不伪造 Trace、日志、SQL、服务、文件或行号。
- 不把“重试后通过”自动判定为问题已经解决。

