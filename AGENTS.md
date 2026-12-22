# TestMesh 工程规则

本文件适用于整个仓库（历史阶段流水账已完整归档至 `docs/ARCHIVE_AGENTS_HISTORY.md`）。

## 核心工程原则

1. **质量与效果优先（优先复用成熟组件，存在短板时允许定制增强）**：默认优先集成成熟开源能力（Deep Agents、LangGraph、Docling、Qdrant、Phoenix、Ant Design、Playwright、Schemathesis、OPA 等），不无故重复造轮子；但当默认组件或封装在效果、精度或产品体验上存在明确短板时，不拿复用当借口迁就，应以实测数据为依据直接定制增强。
2. **领域最佳实践优先（无僵化对标束缚）**：按具体任务主动参考当下该领域的一线产品与开源方案（例如 UI 审美参考 Linear / Vercel / LangSmith 等现代工程工作台，AI 评测参考 Phoenix / LangSmith），不强制绑定特定传统 QA 工具或要求形式化对标文档阻塞落地。
3. **Single-path MVP & No silent fallback（单一路径、禁止静默降级）**：每项核心能力只维护一条主路径，不并存主/备/兼容双轨；既定组件或上游失败时立即暴露真实、可行动的错误，不得静默降级、吞异常或用假数据冒充成功。
4. **真实验证与不作弊底线**：
   - 缺陷修复先定位根因并补齐回归测试；禁止删除失败测试、放宽正确断言或跳过检查凑绿灯。
   - 代码变更须通过仓库既有 `lint`、测试与 `build` 验证（详见 `docs/CODEX_WORKFLOW.md`），前端改动须在真实浏览器验收交互、布局与零控制台报错。
   - 不提交密钥、上传文件、构建产物或本地环境文件；敏感凭据不得持久化写入业务库。
5. **费用授权与人工决策边界**：
   - 真实付费 LLM 批量实验或重跑前须获用户明确授权；离线单测、受控替身与真实运行结果分开记账。
   - 严禁代用户伪造人工评审决定或自动冻结正式基线；已冻结的 Requirement Baseline、Approved Test Model、Approved TestCase、Approved Quality Plan 均不可覆盖，变更必须形成新版本并保留修改留痕。

## 当前生效架构事实源

- **Agent Harness 与人工评审**：唯一 Harness 为 Deep Agents `createDeepAgent`（配合 `registerHarnessProfile` 与渐进式 Skill 加载）；人工评审与恢复使用 LangGraph Functional API（`entrypoint/interrupt/Command`）+ `PostgresSaver`（默认 schema `deepagents_checkpoint`），业务数据落 PostgreSQL `testmesh_business`。
- **文档解析与多模态（DI01 + RA05）**：Docling Serve v1 是唯一复杂文档解析、表格抽取与页码 provenance 底座；需求分析 Stage 0 启用高细节多模态页面图/独立截图直传主模型（上限 16 张，超限显式报错），默认 `parse()` 仍保持纯文本不污染下游。
- **需求分析 v5 单路径（RA05，详见 `docs/PHASES/RA05.md`）**：唯一主线为 Stage 1 自由深度分析（专家中文 Markdown + 高信号专项 Skill + 单轮批量精准 RAG）→ Stage 2 结构化投影与轻量原文反证（视觉证据受保护）→ Stage 3 确定性引用/知识/契约校验（无重型 LLM 质量审计阻断）。区分需求阶段的条件性风险预警（`conditional_risk` / `technical_design`）与测试设计阶段风险（`RISK-*`）。
- **知识检索（KR01）**：唯一路径为 Docling HybridChunker + OpenAI `text-embedding-3-small` + 本机 Qdrant；无语料时不挂载检索工具、不伪造命中，使用过的知识须冻结快照。
- **Agent 质量与观测（AQ01）**：本机 Phoenix 为唯一 Dataset / Experiment / Trace / Evaluator 平台（禁止上传企业数据至云端）；不自建第二套 Trace/Eval 表或调度器。
- **测试设计与质量准入（TM01 / TD01 / QM01）**：唯一主线为 `Requirement Baseline → Approved Test Model → Approved TestCase`（简体中文 Gherkin + `@cucumber/gherkin` 校验）；发布准入唯一策略引擎为 OPA/Rego（`deny` 不可人工覆盖）；AI 应用测试默认调试契约为 `examples/ai-application/smart-shopping-contract.md`（结果标记 `simulated`）。
- **自动化与失败诊断（AT01 / AT02 / FT01）**：API 契约测试复用 Schemathesis，业务场景使用 FastAPI `testmesh-api/v1` YAML；UI 自动化复用 `@playwright/test`（`skipped/fixme` 视为未通过）；FailureTriage 为失败 TestRun 下游节点，业务系统观测走 SkyWalking。
- **前端与视觉体验**：基于现有 `React 19 + Ant Design 5 + @refinedev/core`，通过统一 Design Tokens（`ConfigProvider`）与精简样式体系建设现代、克制、高信噪比的工程工作台体验，不受早期 AntD Pro / 传统测试后台样式限制。
