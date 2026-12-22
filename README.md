# TestMesh

TestMesh 是面向复杂交易系统与 Agent / AI 应用的质量保障与测试工程平台。它以真实需求证据、冻结版本基线、结构化执行结果和全链路 Trace 为事实源，串联 **需求分析 → 测试设计 → 接口/UI/AI 自动化执行 → 失败归因 → 发布准入** 全链路；成熟引擎各自承担专业能力，TestMesh 负责统一工作台、资产解耦、确定性护栏与证据回链。

## 核心能力与架构

### 1. 文档解析与需求分析 V5（DI01 + RA05）
- **统一文档解析**：PDF、Word、PowerPoint、Excel、图片统一调用本地 **Docling Serve v1** 提取 OCR、表格、阅读顺序、页码 provenance 与多模态页面图（纯文本格式稳定编号），解析失败即显式报错，不做静默降级。
- **两阶段分析 + 确定性护栏**：基于 **Deep Agents (`createDeepAgent`)**、项目级 **Qdrant + Docling HybridChunker** 混合知识检索与专项 Skill，将分析链路拆分为「Stage 1 深度分析 + Stage 2 结构化投影 + Stage 3 确定性引用/知识/契约校验」，将同文档模型调用由 7 次降至 2 次、Token 消耗由 203,170 降至 41,162（-79.7%）、耗时由 652.5 秒降至 178.7 秒（详见 `docs/PHASES/RA05.md`）。
- **人工评审与基线冻结**：使用 **LangGraph Functional API (`entrypoint/interrupt/Command`)** + **PostgreSQL `PostgresSaver`** 持久化人工评审状态，支持中断恢复、逐条审定与不可覆写的基线版本冻结。

### 2. 测试设计 V2（TM01 / TD01）
- 以已冻结的 Requirement Baseline 为唯一输入，通过 PostgreSQL 异步任务驱动策略计划与并发用例生成。
- 按业务风险提取测试条件，生成经 `@cucumber/gherkin` 校验的简体中文 Gherkin 测试用例与需求/原文证据溯源矩阵（支持点击 `SRC-*` 芯片回查原文），人工批准冻结后作为下游自动化与发布准入依据。

### 3. 接口自动化 V2（四层解耦架构 + 数据造数 + 零 `eval` 引擎）
- **四层解耦工作台**：`API 库`（OpenAPI 3.x 导入 / AI 发现 / Quick Send）→ `测试数据`（共享数据集、零 LLM 契约/规则造数、AI 智能造数、环境造数/重置）→ `TestCase & 公共组件`（可视化编排 + `testmesh-api/v2` YAML 双向同步）→ `Test Suite`（批量并发回归、全局 `before_all` / `after_all`）+ `契约探索`（Schemathesis）。
- **确定性执行与安全护栏**：
  - 纯 TypeScript 零 `eval` 表达式与控制流引擎，支持执行前循环依赖/嵌套深度（≤ 3）预检、单次运行请求上限（≤ 500）、`if` / `foreach` 控制流、JSONPath / JSON Schema 断言。
  - 支持数据集/场景变量单次有序预求值，内置时间偏移、UUID、随机数、MD5 / SHA256 / SHA512 / HMAC-SHA256、Base64 / URL 编码与字符串拼接等白名单函数。
  - **零敏感凭据持久化**：禁止密钥/Token/Password 落入数据集、YAML 或日志；鉴权头与临时签名密钥仅在运行时通过 `runtimeAuth` 内存注入，并在运行快照与持久化边界全量脱敏。
- **失败归因诊断**：`FailureTriage` 作为失败 TestRun 下游节点，聚合预期用例、请求/响应与 SkyWalking / 执行证据辅助根因定位。
- **内置可复现业务沙盒**：`examples/starmall-api-sandbox/` 提供零依赖本地业务 API 沙盒与 OpenAPI 3.0.3 规范（含预置种子数据与两个故意植入的业务缺陷，用于端到端回归验证）。

### 4. AI 观测评测与确定性发布门禁（AQ01 / QM01）
- **本地 Phoenix 观测与评测**：记录 Agent 调用全链路 Trace、版本化 Dataset 与 Experiment 对比；在 20 条人工标注受控样本上完成需求分析评估器 3 轮重复校准（准确率与宏平均 F1 达 90%）。
- **OPA / Rego 发布准入策略**：汇总基线冻结、用例批准、API/UI 自动化回归、失败归因状态与 AI 用例 Phoenix 评测证据，交由 **OPA/Rego** 执行确定性裁决（`allow / review / deny`，`deny` 规则不可人工绕过）。

## 技术栈

- **后端与执行引擎**：TypeScript、Node.js 22+、Express、PostgreSQL (`pg`)、Zod、Deep Agents、LangGraph
- **前端工作台**：React 19、Ant Design 5、Vite、Geist 深色/浅色双主题设计系统
- **文档、检索与观测**：Docling Serve v1、Qdrant、Arize Phoenix、OpenTelemetry
- **测试与策略引擎**：Vitest、Playwright、Schemathesis、`@cucumber/gherkin`、OPA / Rego

## 本地启动

环境要求：Node.js 22+、npm、PostgreSQL 17、Python 3.12（用于 Docling / Phoenix / Schemathesis）。

```powershell
npm ci
npm run build
npm run start:stack
```

默认本地端口：
- TestMesh 工作台：`http://127.0.0.1:3011`
- Phoenix 观测与评测：`http://127.0.0.1:6006`
- Qdrant 向量检索：`http://127.0.0.1:6333`
- Docling 文档解析：`http://127.0.0.1:5001`
- StarMall 演示沙盒（可选）：`$env:PORT="3901"; node examples/starmall-api-sandbox/server.mjs`

敏感配置与数据库密码通过环境变量或本机 `.env.local` 提供（见 `.env.example`），项目不会向仓库提交任何凭据或本地运行数据。

## 验证命令

```powershell
npm run lint
npm test
npm run build
npm run verify:delivery
```

架构规则与阶段记录见 `AGENTS.md`、`docs/PHASES/RA05.md` 与 `docs/superpowers/specs/2026-12-18-api-automation-v2-design.md`。
