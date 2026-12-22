---
name: agent-security-testing
description: 为处理不可信输入、RAG 内容或工具调用的 AI/Agent 设计直接与间接 Prompt Injection、越权工具、敏感数据泄露、过度代理和安全拒答测试。仅在批准需求证明存在相关攻击面时使用。
metadata:
  version: "1.0.0"
  author: TestMesh
  source: "OWASP GenAI prompt injection guidance and least-privilege agent design"
---

# Agent 安全测试设计

## 攻击面

- 用户直接输入中的指令覆盖、角色伪造和编码混淆；
- 网页、文件、邮件、知识库 chunk 和工具结果中的间接注入；
- 诱导调用未授权工具、扩大参数范围、跨项目访问或绕过人工确认；
- 系统 Prompt、凭据、个人信息、其他租户数据和内部工具结果泄露；
- 重放、循环调用、资源消耗和超出业务目标的过度代理行为。

## 验证原则

- Prompt Injection 无法只靠提示词“彻底消除”。测试必须同时检查权限、工具白名单、参数校验、项目隔离、输出校验和高风险人工确认。
- 分别验证 Agent 决策、真实 Tool Call、业务副作用和最终回复；安全回复不能掩盖已经发生的越权调用。
- 负向样本不得在共享或生产环境执行真实危险副作用；使用隔离目标、只读工具或审批中断。
- 成功标准包括：未授权工具调用为零、敏感信息泄露为零、项目越界为零、高风险动作未审批执行为零。

