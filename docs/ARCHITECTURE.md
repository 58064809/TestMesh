# TestMesh 架构

## 当前质量管理架构（2026-10-16，优先于下方历史描述）

```text
Project + Release
  └─ Quality Plan（版本化、批准后冻结）
       ├─ Requirement Baseline
       ├─ Approved TestCase
       │    ├─ 业务行为测试
       │    └─ Testing for AI（oracle / evaluator / threshold）
       ├─ API/UI TestRun
       ├─ Phoenix AI Quality Profile / Dataset / Experiment / Trace / Eval
       ├─ Layered Quality Metrics
       └─ OPA/Rego Release Gate
             ├─ allow
             ├─ review → 有审计记录的风险接受
             └─ deny → 修复并重新评估
                    ↓
             Improvement Action → 验证证据 → 下一轮计划
```

TestMesh 负责质量计划、业务 ID、关系、人工决策与证据索引；Docling、Deep Agents、Cucumber、Schemathesis、Hurl、Playwright、Phoenix 和 OPA 继续各自承担成熟能力。统一质量资产模型是关系层，不复制 Phoenix Trace/Eval、Runner 结果或外部测试管理模型。

项目知识检索复用 Qdrant 1.20 的成熟检索能力：Docling 或结构化文本分块后写入 Dense 向量和原始 `text` payload，Qdrant 使用 multilingual BM25 全文索引与 Dense 查询原生 RRF 融合。PostgreSQL 保存原文件、状态和项目绑定，查询必须按项目绑定的 `document_id` 过滤；TestMesh 不实现 BM25、分词、融合或独立 RAG Pipeline。

当前唯一 Agent Harness 是 Deep Agents `createDeepAgent`，人工中断/恢复复用 LangGraph Functional API 和 PostgresSaver；下方早期 `createAgent`、Stage Profile 和自研 Completion Gate 描述仅作历史，不得恢复为运行路径。

语义生成统一通过 Prompt Package 装配：`stage + versioned prompt + output schema + applicable Agent Skills + always-on Rules + content hashes`。Skills 遵循 Agent Skills 开放规范并由 Deep Agents 渐进加载；Rules 只保存证据、阶段边界、项目隔离、最小权限等平台不变量；业务规则仍来自 Approved Baseline/项目知识，硬门禁仍由确定性校验器执行。审批、Dataset 导出、Runner 执行和 OPA 门禁不加载 Prompt。每次 Package 的版本、Skill/Rule 列表和 SHA-256 进入 Phoenix Trace metadata，并以业务资产 ID 关联保存到 PostgreSQL 不可变快照表。

## 架构原则

TestMesh 采用“统一工作台 + 薄领域层 + 成熟 Harness/Agent/测试引擎适配”的演进方式。2026-09-17 起先建设 H00 Harness Foundation，再迁移需求分析、测试设计和 API/UI 自动化。历史 P01–P06 保留为实现与验收记录，不再决定新主线顺序。

## Harness-first 目标结构

```text
TestMesh UI / API
  └─ Task Manifest
       └─ LangGraph Workflow Runtime
            ├─ Requirement Analysis Stage Profile
            ├─ Test Design Stage Profile
            ├─ API Automation Stage Profile
            ├─ UI Automation Stage Profile
            └─ Failure Triage Stage Profile（调研后）

每个 Stage Profile
  ├─ Context
  ├─ Knowledge
  ├─ Skills
  ├─ Tools
  ├─ Policy
  └─ Schema
       ↓
Deep Agents / LangChain Agent
       ↓
候选 Artifact
       ↓
确定性 Completion Gate
       ↓
已完成 Artifact / 等待人工输入 / 显式失败
```

LangGraph 负责图执行、Checkpoint、Interrupt、并行和恢复。LangChain `createAgent` 提供 Agent Loop，Deep Agents 中间件提供渐进式 Skill 加载和受限只读能力。TestMesh 不复制这些基础能力，只提供领域配置和校验。

业务数据与运行状态分开：业务数据库保存 Source、Analysis、Decision、Baseline、TestCase、AutomationArtifact 和 TestRun；LangGraph Checkpoint 保存运行位置和这些对象的 ID。本机 PostgreSQL `testmesh` 数据库使用 `harness_checkpoint` 保存 Checkpoint、`harness_runtime` 保存运行摘要、`testmesh_business` 保存需求分析业务事实。RA01 已一次性迁移有效需求分析数据并删除 SQLite 需求分析路径，不保留双读写。

## RA01 运行结构

```text
浏览器
  → Requirement Analysis Task
  → Requirement Analysis Stage Profile
  → LangGraph Workflow
       ├─ Source Reader / Locator
       ├─ LangChain Agent + Deep Agents Skill Middleware
       ├─ 固定 RequirementAnalysis Structured Output
       ├─ Deterministic Completion Gate
       └─ Human Review Interrupt / Baseline Resume
  → PostgreSQL 业务事实与 Checkpoint
```

OpenAI 文件与视觉输入由 LangChain 的 OpenAI 适配器送入单一模型；TestMesh 负责来源编号、阶段装配、领域 Schema、证据校验和完成判定，不再维护一条直接调用 Responses API 的需求分析路径。

## RA01 数据流

1. 用户上传 PRD、图片或支持的文档。
2. 服务端校验数量、大小和格式，生成稳定来源 ID。
3. 用户发送分析请求。
4. Harness 按 Stage Profile 装配来源、只读工具、Skills、Policy 和固定输出 Schema。
5. LangChain Agent 把文件与图片交给单一多模态模型，返回候选 RequirementAnalysis。
6. Completion Gate 验证结构、来源 ID、定位、冲突证据和来源优先级依据；失败时停在真实失败点。
7. 通过的分析写入 PostgreSQL，工作流暂停等待人工评审；冻结 Baseline 后从 Checkpoint 恢复并完成。

## 安全与成本边界

- API Key 仅从服务端环境变量读取，绝不进入前端构建产物。
- 上传设置明确的格式、数量和大小上限。
- 单次请求限制输出 token；不自动重试或切换模型。
- 上传文件和分析结果不提交到 Git。

## P02 运行结构

```text
OpenAPI JSON/YAML
  └─ operation → TestCase 定义
       ├─ Requirement / Evidence 追溯关系
       └─ uvx Schemathesis 4.24.3
             └─ JUnit → TestRun / 失败复现信息

SQLite（better-sqlite3 12.10.0）
  └─ Requirement / Risk / Evidence / TestCase / TestRun
```

- Header/Auth 仅进入本次 Runner 进程，不持久化。
- generated examples 只归属于 TestRun，不展开成 TestCase。
- JUnit 缺失时 TestRun 标记为 error 并停止，不解析其他报告格式。

## 后续演进边界

- H00 先删除会形成第二条路径的旧 P05/OpenHands 入口，再交付统一 Harness 基础，不调用真实业务模型。
- RA01 把需求分析、人工评审和基线建成第一个正式 Stage Profile，并原位替换旧调用，不保留版本化兼容入口。
- TD01 使用 Requirement Baseline 和人工决策重新建设测试设计，不沿用旧 P05 Agent Loop。
- AT01、AT02 分别完成 API 和 UI 自动化；代码生成是否继续使用 OpenHands，需要在 AT01 前进行单一路径评估。
- FT01 是 API/UI 执行失败后的下游诊断节点，不是独立缺陷录入产品。它先自动继承 Approved TestCase、断言、请求响应、Runner/Trace，再按需查询企业内日志、数据库/中间件、接口 Trace 和对应版本源码，形成可回链的辅助定位结果。
- APP、性能和安全测试暂不继续开发，历史能力不删除。

任何提前接入均视为路线变更，必须先获用户批准。
