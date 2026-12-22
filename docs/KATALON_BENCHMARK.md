# Katalon 调研与 TestMesh 改进建议

调研日期：2026-11-20。资料以 Katalon 官方文档为准。

## Katalon 当前做法

Katalon 的需求到测试流程不是让 Agent 一次性输出大量分析条目，而是围绕 Requirement Workbench 工作：

1. 从 Jira、Azure DevOps 或上传资料获得 Requirement。
2. AI 先提出澄清问题，用户补充上下文、AUT URL、测试数据和验收标准。
3. 用户明确触发 Generate Test Cases。
4. 生成结果进入 AI Drafts for Review，而不是直接成为正式测试资产。
5. 测试人员逐条查看、编辑、重新生成步骤、丢弃并说明原因。
6. 保存后的 Test Case 与 Requirement 建立链接，再进入执行和报告。

Katalon Studio 同时提供录制、Manual View、Script View、AI Agent 和 OpenAPI 生成，不强迫所有测试都走同一种生成路径。Manual View 与 Script View 同步，降低了 AI 结果无法维护的问题。

官方资料：

- https://docs.katalon.com/katalon-platform/create-tests/generate-test-cases-with-ai
- https://docs.katalon.com/katalon-platform/katalon-ai-assistant
- https://docs.katalon.com/katalon-platform/use-katalon-ai-across-the-testing-life-cycle
- https://docs.katalon.com/katalon-studio/create-test-cases/create-test-case-overview
- https://docs.katalon.com/katalon-studio/create-test-cases/generate-api-tests-with-ai-beta

## TestMesh 应借鉴的部分

### 1. 从“报告中心”改为“需求工作台”

需求原文、AI 澄清问题、人工回答、候选规则和下游测试资产应在同一个 Requirement 上持续演进。不要每次运行都生成一份相互独立的 63 项长报告。

### 2. 澄清优先，生成后置

Agent 第一阶段只输出少量高价值澄清问题，并说明影响范围和推荐选择。只有关键问题关闭后，才允许生成测试模型和测试条件。

### 3. 草稿批次，而不是逐条堆满页面

AI 结果进入 Draft Batch，支持批量接受、丢弃、重新生成和差异比较。保存后才成为正式资产。

### 4. 使用现有资产作为生成上下文

除了 PRD 和 RAG，还应检索当前项目已有 Test Case、历史执行结果、缺陷和对象库，先查重、再补缺口。

### 5. 多种创建路径并存

传统 API、UI 录制、人工 YAML、OpenAPI 生成和 AI 生成应共享统一 TestCase 契约，但不要求全部由 Agent 生成。

## TestMesh 不应照搬的部分

- TestMesh 的目标包含 AI 应用测试、Dataset、Experiment、Evaluator 和三层质量，不应退化成传统测试用例管理平台。
- 不能只展示自然语言测试步骤；必须保留结构化 Schema、工具参数、中间状态和 Evaluator 证据。
- 不能用“AI 自愈”掩盖真实缺陷；任何修复、降级或重试必须形成可审计事件。

## 对当前需求分析 Agent 的直接改造方向

1. 把 63 条候选分析改为：摘要、关键阻塞问题、非阻塞建议、已确认事实四个区块。
2. 每轮最多提出 5-10 个最高优先级问题，回答后再进入下一轮。
3. 为问题增加严重度、影响资产、推荐选项、依据、去重键和状态。
4. 支持问题回答后局部重算，不重新生成整份报告。
5. 需求清晰度达到门槛后，才开放“生成测试模型”。
6. 生成测试用例时先检索现有用例并展示新增、重复和覆盖缺口。

