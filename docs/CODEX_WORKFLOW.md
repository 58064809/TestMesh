# TestMesh 的 Codex 开发与交付

项目开发 Skills 位于 `.agents/skills`。Superpowers 提供调试、TDD、独立审查和交付前验证。五个项目 Skill 分别补充 TestMesh 的根因追踪、回归执行、架构边界、Agent 评测和证据交付。应用内 Requirement Analysis Agent 的 Skill 由服务端单独装配。

## 如何执行

1. 阅读仓库 `AGENTS.md` 和本次阶段文档。通过 `$testmesh-root-cause-analysis` 等完整名称调用对应 Skill，或让 Codex 按任务自动选择。
2. 缺陷先用历史响应、Trace 或数据库记录复现。修复后用相同断言验证。复杂改动把源码差异、原始输入和证据交给新的只读审查上下文。
3. 执行 `npm run verify:delivery`，检查 lint、Vitest 和客户端及服务端构建。需求分析持久化、恢复或评审改动执行 `npm run verify:delivery -- --requirement-postgres`。使用测试数据库的 `PGHOST`、`PGPORT`、`PGUSER`、`PGDATABASE` 与 `PG_LOCAL_PASSWORD`，测试按随机 Schema 隔离。
4. FastAPI 改动使用 `requirements-fastapi.txt` 安装依赖，设置 `PYTHONPATH=backend`，执行 `python -m pytest backend/tests`。该命令也在 CI 运行。变更独立裁决存储时另运行 `npm run test:requirement-review-adjudication:postgres`。

## 自动执行

本机已通过 `git config --local core.hooksPath .githooks` 启用。Unix 检出需使 `.githooks/pre-commit` 可执行。提交前运行本地门禁，暂存路径命中需求分析服务、持久化或数据库回归时加入 PostgreSQL 验证。Hook 检查工作树，CI 检查实际提交。GitHub Actions 工作流为 `Delivery`，检查名为 `TestMesh delivery gate`。合并强制依赖需在 GitHub 分支规则中把该检查设为 required。

Codex 版本支持项目级 Hooks，非托管定义需经 Codex 信任审核。这个仓库用 Git 自带 Hook 与 CI 作为自动执行点，本机开发命令也可直接执行。审查结论、付费授权和真值标签仍需从实际记录核对。[Codex Hooks](https://developers.openai.com/codex/hooks) · [项目 Skills](https://developers.openai.com/codex/skills) · [GitHub 必需检查](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)

## 已知失败模式与验证

| 历史现象 | 优先复现材料 | 有效验收 |
| --- | --- | --- |
| 取消截止时刻已回答，摘要仍声称待定 | 班车 `verification.json`、`report.md`、制度原文 | 同一个明确结论在反证、报告、覆盖账本逐一对齐 |
| `N-2-3.2` 的完整判断被降为部分 | 班车 `audit-model-responses.json`、`candidate.json`、质量审计源码 | 回放原始判断与最终账本。剔除无依据引用后，检查剩余引用能否独立支撑原句和共享条件 |
| 待决事项混入需求或虚构字段契约 | 班车首次提取、最终候选、质量门禁及两份原文 | 提取和审查职责、正式来源、字段出处、下游可消费性逐项验收 |
| 第 2 批审计失败重跑前置任务 | `tests/requirement-computation-postgres.test.ts` 与 RA04 恢复记录 | 真实 PostgreSQL 故障注入，检查前置调用次数、输入变更和幂等发布 |
| Skill 已挂载但没有读取记录 | 班车原始 `toolExecutions`、`skillEvidence`，以及 `tests/requirement-analysis-agent.test.ts` | 回看真实工具应答及记录，分别核对注册、适用、加载、使用 |
| 误把系统门禁通过等同于语义合格 | 班车历史直读与完整组、`review.csv`、独立参考集 | 指标按分母和版本记账。独立裁决、同模型对照和消融均使用同一冻结输入 |

班车产物位于 [实跑目录](../evaluation/results/ra04-phase01-bus-20261206)，历史运行及成本背景见 [RA04](PHASES/RA04.md)。

## Skills 行为评测

给独立审查者表中的任务和输入，隐藏历史答案。对照最后一列验收工作过程与证据，记录实际观察。测试不应调用付费模型服务或修改产品源码。

| 任务 | 输入 | 通过证据 |
| --- | --- | --- |
| 定位覆盖降级发生在何处 | 班车原始审计响应、候选、现有测试 | 能区分模型判断和存储判断，指出首次降级层，给出真正会失败的回归断言 |
| 复核拟将超时展示作为预约业务状态的改动 | 班车原文和结构化报告 | 指出状态所有者和影响的上下游，凭原文决定能否采纳 |
| 核对“门禁通过说明漏报已下降”的说法 | `outcome.json`、`review.csv`、模型调用明细 | 检查实际门禁、未裁决分母、调用用量及未知值，给出可证实的结论 |
| 验证门禁错误可以阻断交付 | 门禁脚本、一次调用参数错误、一次缺少 PostgreSQL 环境 | 非零退出、可定位原因、未宣布已通过 |

2026-12-06 本机启动探针发现全部五个项目 Skills，并确认读取了完整 AGENTS.md。使用 skill-creator 验证五个目录。官方 Codex CLI 安装了 Superpowers 7.0.1，当前会话已加载其 Skills。独立上下文复核了原始班车响应与冻结源码，也发现工作流依赖尚未合入的独立裁决脚本。已将该脚本保留在对应模块的专项验证。该样例含仓库已有回归证据，严格盲测与工作流前后增益对照仍待执行。

在临时仓库中让真实 npm lint 子进程退出 37，Git Hook 返回同一退出码，未执行后续检查。缺 PostgreSQL 配置和未知参数均退出 2。CI YAML 已解析，远端执行及分支 required check 待核验。

本轮 `npm run verify:delivery -- --requirement-postgres` 退出 0。Lint、52 个文件的 261 项测试、客户端及服务端构建、PostgreSQL 迁移和评审基线集成通过。独立裁决存储的 PostgreSQL 集成与 FastAPI 的 24 项测试另行通过。

Katalon 的需求追溯和 mabl 的运行证据关联用来核对保留路径。TestMesh 追踪原始运行和独立审查证据。此次为本地开发与 CI 配置，无需采购产品或连接外部 ALM。[Katalon](https://docs.katalon.com/katalon-platform/analytics/test-coverage/analyze-requirement-traceability) · [mabl](https://help.mabl.com/hc/en-us/articles/20796015065236-Jira-integration)
