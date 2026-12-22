# TestMesh Roadmap

## 2026-12-06 RA04 需求分析质量基准

本轮冻结了可复核的对照版本，按顺序验收运行恢复、原子提取、需求模型、Finding 审查、人工评审与基线、跨领域对照与消融。12 月 5 日已有的恢复能力作为恢复验收输入。当前执行最新版本的同材料验证，正向参考与负样本待独立人工复核，各项实施与验收状态见阶段记录。[RA04 阶段记录](PHASES/RA04.md)

## 2026-11-23 RA03 功能清单与冻结问题清单

用户批准继续优化需求分析，并明确增加从原文提取的功能清单，以及在审核完成、建立需求基线后输出问题清单汇总。`RequirementAnalysis` 升级为 v3 契约，新增可追溯 `features[]`、独立 Feature Inventory Skill、功能边界 Rule 和确定性引用/重复校验；基线快照新增完整 `problemList`，页面支持查看和导出。当前代码与自动检查正在收口，尚未执行新的真实模型请求，不能宣称功能召回质量已经验收。详见 `docs/PHASES/RA03.md`。

## 2026-11-21 RA02 需求事实后的独立审查对照实验

用户要求以实际结果证明 TestMesh 需求分析不低于直接原文分析。已核实生产报告没有独立交叉审查节点，且固定“问题数不超过 3 个”的 Evaluator 仅属于离线实验、不是本次漏检的直接原因。RA02 已建立 A（直接原文）/B（既有报告）/C（事实加独立审查）隔离比较与候选金标，但三次真实 A/C 运行均在 A 首个模型请求被外层网关超时，C 未执行；生产路径未切换，阶段状态为阻塞。详见 `docs/PHASES/RA02.md`。

## 2026-11-17 QF01 八部分质量能力收口

用户批准继续此前未完成任务，并将质量目标、被测系统、TestMesh、RAG、Prompt、Evaluator、接口发现、数据工厂、证据质量和 CI/CD 门禁按依赖统一排期。QF01 以生成可靠性与证据门禁为第一波次，随后建设接口发现 Registry 和数据工厂，再完成全量 AI Experiment、RAG 标注评测、三层质量准入及缺陷回流。当前 82 条 AI TestCase 已有冻结样本，但只有一条三轮受控 YAML 实际执行，必须保持 `deny`，不得以 Dataset 结构覆盖冒充执行覆盖。详见 `docs/PHASES/QF01.md`。

## 2026-11-17 PE01 Prompt、Skills 与 Rules 工程化

需求分析、测试模型、测试条件、测试用例和失败诊断统一装配版本化 Prompt Package，包含 Prompt、输出 Schema、适用 Skills、平台 Rules 及各自 SHA-256，并写入 Phoenix Trace metadata 和 PostgreSQL 不可变资产快照。采用 Agent Skills 开放规范和现有 Deep Agents 渐进加载，不动态安装未经审核的市场 Skill；新增 RAG 测试、Evaluator 设计、Agent 安全和证据化失败诊断 Skills。审批、Dataset 导出、Runner 执行与 OPA 门禁明确不加载 Prompt。12 条 Skill 路由正反样本已同步 Phoenix，下一步运行 baseline/candidate Outcome Experiment。详见 `docs/PHASES/PE01.md`。

## 2026-11-17 KR02 项目知识混合检索

用户批准继续复用成熟框架补齐 TestMesh RAG。现有 Docling、PostgreSQL、OpenAI Embedding、Qdrant、Deep Agents 和 Phoenix 架构保持不变；Qdrant 升级到 1.20.1，并以 multilingual BM25 + Dense + 原生 RRF 作为唯一检索路径。模型生成只检索当前项目显式绑定的已索引文档。LlamaIndex/Haystack/Ragas 因会形成平行工作流或评测面而不引入。真实本机升级、索引与混合查询已通过；下一步先建立检索标注 Dataset，再以 Recall@K/MRR/nDCG 决定是否需要重排。详见 `docs/PHASES/KR02.md`。

## 2026-11-12 AI 应用测试 Dataset 设计

AIAT07 将 AI 应用测试页面按 Dataset 设计与样本、Evaluator 校准、Experiment 分步展示。Dataset Specification 从 Approved AI TestCase 和 TestCondition 派生，真实样本经人工审核后冻结并同步 Phoenix。详见 `docs/PHASES/AIAT07.md`。

## 2026-11-12 测试建模前置门禁

测试主线升级为 `Quality Plan → Requirement Baseline → Approved Test Model → Approved TestCondition → Approved TestCase → TestRun/Evaluation → Triage/Report/Gate`。Test Model 与 TestCondition 均为独立质量资产，支持人工修正、确定性校验、批准与不可覆盖版本；TestCase Agent 只读取已批准模型和条件，任一前置资产缺失时页面、API和 OPA 发布准入均阻断。智能导购模拟项目另提供显式、版本化的参考资产入口，但不会作为模型调用失败后的静默兜底；基线缺少 V1.0 规则或仍声明规则未定义时直接阻断。实现与边界见 `docs/PHASES/TM01.md` 与 `docs/PHASES/AIAT07.md`。

## 2026-10-16 项目质量管理与 Testing for AI

用户批准将“项目配置”升级为“项目质量管理”。新增 QM01：以版本化质量计划为核心，统一质量资产关系、分层指标、OPA 正式发布准入与持续改进闭环。智能测试设计同步扩展 Testing for AI，用例显式覆盖意图识别、多轮上下文、约束保持、回复准确性、Groundedness/幻觉、安全拒答、工具使用和鲁棒性，并映射 Phoenix Dataset/Experiment/Evaluator 证据。

该阶段不覆盖既有 Approved TestCase v1，也不伪造 AI 评测结果；同一需求基线再次生成时创建新的测试设计候选版本，Approved v1 保持不可变。2026-10-18 已完成 v2 评审：68 条接受、4 条驳回，冻结的 Approved v2 包含 49 条 AI 用例并覆盖 9 个维度。质量计划 v1 已由路昭凡批准并冻结。OPA `qm01-v2` 同时要求 AI 设计维度覆盖与当前 Approved TestCase 版本对应的 Phoenix Dataset/Experiment/Evaluator 通过证据；最新结果因缺少 49 条 AI 用例的真实实验结果而 `deny`。参数提取（Slot Filling）作为目标 AI 的条件化测试能力接入现有 TestDesign/Phoenix/OPA 单一路径，不新增 Harness、Runner、结果库或独立评测平台；既有 Approved v1/v2 均不回写。当前状态与验收边界见 `docs/PHASES/QM01.md`。

## 2026-10-08 产品方向纠偏

用户明确：推荐表只是调研候选，不是逐项建设清单；TestMesh 的终极目标是 **Agent / AI 应用质量保障体系**。需求分析只能有一个入口，目的是发现缺失、歧义和冲突并回链原文。

独立 FR01 形式化验证和 BR01 业务规则路径已撤回，产品页面、API、存储、运行时和测试全部删除；调研文档只作历史证据。后续任何成熟能力必须先对应具体 Agent 质量问题和真实验收样本，再决定是否接入，不能按推荐表直接开发。产品边界见 `docs/PRODUCT_DIRECTION.md`。

当前主线回到：稳定唯一 AI 需求分析 → Agent / AI 应用评估资产与执行闭环 → Trace/Eval → 回归比较与准入。TD01 已于 2026-10-12 将 72 条人工全量通过的 TestCase 冻结为 Approved v1。AT01 的 Schemathesis/Hurl 平台受控闭环已通过，真实业务 API 验收等待公司契约与环境。用户于 2026-10-13 明确批准继续 AT02；当前复用 Playwright 1.64.0、官方 Test Agents、JSON Reporter 和 Trace，受控仓库已用官方命令初始化 planner/generator/healer 并跑通 seed，项目配置集中维护 API/UI 默认环境与 Playwright 仓库，受控 UI 运行已 2/2 通过并验证失败 Trace，真实业务 UI 验收等待仓库、URL 与账号，详见 `docs/PHASES/AT02.md`。2026-10-14 补齐 AI 质量证据画像及 20 条 Phoenix 受控基准：受控缺陷检出 19/20（95%），但运行成功 19/20，12/20 触发过度报告复核，candidate-v2 准入保持 `review`；评估方法见 `docs/AI_QUALITY_EVALUATION.md`。

---

## 2026-10-07 业务规则执行更新（历史，后续已撤回）

该探索曾采用 Apache KIE DMN 10.2.0，后因偏离 Agent / AI 应用质量保障主线而于 2026-10-08 撤回。详见 `docs/PHASES/BR01.md`。

---

## 2026-10-07 当前执行更新

用户批准在 DI01 后按成熟能力清单继续执行 **RQ01 — 需求语言质量**。调研后选择 QVscribe WebAPI 为唯一候选路径；IBM RQA 因仅支持英文/ASCII且已进入 Sustained Support 不采用，LanguageTool 因不具备完整需求工程质量语义不采用。

RQ01 当前阻塞在 QVscribe 商业 API 准入：公开资料没有端点契约、认证、测试租户或中文支持声明。取得厂商 API 文档/租户并完成中文样本验证前，不写适配器、不做 mock、不用自研规则或通用模型评分替代。详见 `docs/PHASES/RQ01.md`。

---

## 2026-10-06 当前执行更新

用户批准按“成熟能力积木化集成”清单逐项推进，并要求不限于原表候选、先调研再选型。插入 **DI01 — 文档解析、OCR、表格与版面**，现已完成；下一阶段为 TD01。

DI01 调研 Docling、PaddleOCR、MinerU、Unstructured 和 Apache Tika 后，选择 Docling Serve v1 作为唯一复杂文档解析入口。TestMesh 只保留上传、文件哈希、来源 ID、原文引用与结果展示；不自研 OCR、表格、阅读顺序或版面算法，不保留备用解析器。详见 `docs/PHASES/DI01.md`。

---

## 2026-10-05 当前执行更新

用户要求删除自研 Harness，迁移到成熟框架。插入 **HM01 — Deep Agents 官方 Harness 迁移**（现已完成），下一阶段为 TD01；不恢复下方历史 Stage Profile/自研 Gate/运行记录方案。

唯一入口改为 Deep Agents `createDeepAgent`；能力限制使用官方 Harness Profile，需求校验使用领域中间件，评审恢复使用 LangGraph Functional API + PostgresSaver。删除旧 `server/harness`、通用协议/装配/完成引擎、自研 Trace/RunStore 和旧评审状态图。

实施、选型依据和验收范围见 `docs/PHASES/HM01.md`。RA01 业务报告、原文件、评审历史和基线保留；HM01 完成后下一阶段仍为 TD01。

---


## 状态定义

- `进行中`：唯一允许实施代码的阶段。
- `已规划`：只维护文档，不得提前实现。
- `已完成`：全部验收标准已验证并记录。
- `阻塞`：既定路径失败，等待用户决策；不得自行降级。
- `暂停`：用户明确要求先处理另一项已批准工作，原阶段不实施也不自动重试。

## 阶段总览

### 2026-09-17 起的新主线

| 阶段 | 目标 | 状态 | 下一阶段入口 |
| --- | --- | --- | --- |
| H00 | Harness Foundation：运行时、装配协议、Checkpoint、完成判定 | 已完成 | 已进入 RA01 |
| RA01 | 基于 Harness 的多模态需求分析、人工评审和需求基线 | 已完成 | 已具备进入 TD01 的条件 |
| DI01 | Docling 文档解析、OCR、表格与版面统一入口 | 已完成（真实中文图片/PDF、DOCX、PPTX、XLSX 验收） | 已具备进入 TD01 的条件 |
| RQ01 | QVscribe 需求语言质量分析结果接入与人工处置 | 阻塞（等待 API 租户、接口文档和中文支持验证） | 准入条件满足后实施；不得降级为自研规则 |
| FR01 | TLA+ / TLC 形式化需求验证探索 | 已撤回 | 仅保留调研记录，不是产品路径 |
| BR01 | Apache KIE DMN 业务规则探索 | 已撤回 | 仅保留调研记录，不是产品路径 |
| AQ01 | 以当前需求分析 Agent 验证 Dataset、Trace、Eval、Experiment 与版本比较闭环 | 技术尖峰及评测治理入口已通过（候选 rubric 待人工批准） | 完成剩余问题评审并批准 candidate-v1，再扩充数据集和定义正式准入阈值 |
| TD01 | 基于 Baseline 的测试设计、风险、测试点和 TestCase | 已完成（72 条人工全量通过，Approved TestCase v1 已冻结） | 已进入 AT01 |
| KR01 | 通用企业知识检索：Docling 分块、Qdrant 检索与证据回链 | 已完成（中文真实入库/检索/删除验收；77 项测试、lint、build 通过） | 作为 TD01 的知识补充层，不形成平行业务入口 |
| AT01 | Approved TestCase 到 API 自动化与真实 Runner 证据 | 进行中（Schemathesis 保留；传统 YAML 执行器正迁移为 FastAPI/httpx，动态 foreach 核心已通过隔离测试，页面、持久化与质量证据尚待迁移） | FastAPI API 自动化闭环及真实业务验收后完成 |
| AT02 | Approved TestCase 到 UI 自动化与 Playwright 证据 | 进行中（官方 Playwright 平台闭环已通过；等待真实前端资产） | 真实业务验收通过后进入 FT01 |
| FT01 | API/UI 失败执行后的智能诊断与辅助缺陷定位 | 进行中（已撤回独立缺陷入口并内嵌执行结果；FT01-B 等待重启） | 重启后启动 Docker Desktop，继续 SkyWalking 受控全链路验收 |
| HR01 | AI 候选稿人工修正、校验、Diff 与冻结 | 进行中（需求分析与 TestCase 已接入；API/UI 脚本待生成阶段复用） | 完成 API/UI 脚本生成后做真实修订验收 |
| QM01 | 质量计划、统一质量资产、分层指标、OPA 发布准入与持续改进；纳入 Testing for AI | 进行中（计划 v1 已批准；Approved v2 已关联；AI 设计覆盖 9/9；OPA 因缺少 Phoenix 实验通过证据而 deny） | 获得真实目标 Agent 后执行 Phoenix Dataset/Experiment/Eval，再复验准入 |

详细任务和依赖见 `docs/DEVELOPMENT_TASKS.md`。APP、性能和安全测试暂不进入新主线；既有实现作为历史能力保留。

### 历史阶段记录

| 阶段 | 目标 | 状态 | 下一阶段入口 |
| --- | --- | --- | --- |
| P01 | 统一工作台中的 PRD 多模态需求分析闭环 | 人工评审与基线补充进行中（真实分析、主要页面入口已验证；用户评审、导出及基线待实操） | 新版验收后由用户决定何时重调 P05 |
| P02 | 领域模型与 OpenAPI API 测试闭环 | 已完成 | 获得用户明确授权后进入 P03 |
| P03 | 接入 OpenHands 与工程上下文 | 已完成 | 获得用户明确授权后进入 P04 |
| P04 | 扩展 UI、APP、性能与安全测试 | 阻塞（P04-D 安装安全拦截） | 满足已批准的安全复核恢复条件后继续 P04-D；P04 全部验收通过并获授权后进入 P05 |
| P05 | 测试设计与用例生成 | 暂停（用户要求先做好需求分析，后续重调） | 用例生成与首条自动化落地闭环通过并获授权后进入 P06 |
| P06 | 检索、失败归因、质量门禁、完整回归与 CI | 已规划 | 路线完成，后续规划须重新批准 |

## P01 — 统一工作台与 PRD 多模态分析

- **目标**：让用户在统一中文工作台上传 PRD/截图并获得有证据的结构化需求分析。
- **范围**：Refine + Ant Design Shell、固定任务的需求分析页、文本/图片/文件上传、最小 Project Knowledge、固定十字段 RequirementAnalysis、原文引用、页面报告与 Markdown 导出；不增加自由文本对话或意图分类。
- **验收标准**：进入工作台 → 打开 AI 需求分析 → 上传包含文本或图片的 PRD → 点击“开始分析” → 服务端按固定任务生成通过 Schema 与来源校验的结果 → 查看原文引用并导出同源报告；定位不可靠时显式说明。
- **明确不做**：UI/API 自动化、知识库增强、长流程编排、后续引擎、模型 fallback。
- **依赖**：Node.js、Refine、Ant Design、OpenAI SDK、有效 `OPENAI_API_KEY` 与可用的单一模型。
- **下一阶段入口**：全部自动检查和一次真实多模态闭环通过，P01 标记已完成，用户批准继续。
- **状态**：旧版已于 2026-09-01 完成真实验收（15 条需求、10 条风险、10 个待确认问题、20 条证据；51,582 tokens）。新版协议修订进行中，旧分析已按用户要求删除；真实多模态请求的结构化结果被本地 PDF 图片定位判断拒绝，判断已修正但尚未获准重试，因此新版验收未完成。

## P02 — 领域模型与 API 测试闭环

- **目标**：建立 Requirement/Risk/Evidence/TestCase 数据模型并完成 OpenAPI 到 TestRun 的单一路径。
- **范围**：领域模型、OpenAPI 导入、Schemathesis 执行、结果与证据回写。
- **验收标准**：从 OpenAPI 生成并运行 Schemathesis 测试，TestRun 可追溯到 Requirement/TestCase/Evidence。
- **明确不做**：UI、APP、性能、安全测试；OpenHands 工程 Agent；复杂工作流运行时。
- **依赖**：P01 已完成；Schemathesis 可用；P02 数据模型 ADR 获批准。
- **下一阶段入口**：API 闭环验收通过并获得继续授权后进入 P03。
- **状态**：已完成。2026-09-01 使用有效 OpenAPI 和本地真实 HTTP 服务完成闭环验收；TestRun 保存 Schemathesis 失败的 operation、checks、request、response 与 reproduction。完整记录见 `docs/PHASES/P02.md`。

## P03 — OpenHands 与工程上下文

- **目标**：复用 OpenHands，把 Repo/Code/Log/Terminal/Docker 上下文接入 TestMesh。
- **范围**：OpenHands 集成、工程上下文选择与查看、分析任务的上下文关联。
- **验收标准**：用户可选择仓库并让 OpenHands 基于代码、日志、终端和 Docker 上下文完成批准的工程任务，结果可追溯。
- **明确不做**：自研 Agent Loop/Harness/Checkpoint；P04 测试引擎；P05 测试设计与用例生成；P06 质量门禁。
- **依赖**：P02 已完成；OpenHands 的部署与授权方案获批准。
- **下一阶段入口**：工程上下文闭环通过并获得继续授权后进入 P04。
- **状态**：已完成。2026-09-02 使用 OpenHands Agent Server 1.44.0 与 TypeScript Client 1.39.0 完成真实工程任务验收；Agent 在只挂载所选仓库的一次性 Docker 容器中执行 `pwd && git status --short --branch`，返回 `/workspace`、`## main` 和退出码 0。共保存 17 条真实 Agent Event、终端证据、最终结论、Token/Cost 与 Git Diff；未暴露 API Key，仓库无改动，容器已清理。详见 `docs/PHASES/P03.md`。

## P04 — 多类型测试引擎

- **目标**：扩展 UI、APP、性能和安全测试，并复用各自成熟引擎。
- **范围**：Playwright、Appium、k6、ZAP 的单一适配路径及统一 TestRun/Evidence 展示。
- **验收标准**：四类测试各有一条可运行、可追溯、失败透明的端到端路径。
- **明确不做**：重写引擎能力；并行引擎或备用 Runner；P05 测试设计与用例生成；P06 检索与 Quality Gate。
- **依赖**：P03 已完成；各引擎版本和部署方式逐项批准。
- **下一阶段入口**：四类路径全部验收并获得继续授权后进入 P05。
- **状态**：阻塞。P04-A Playwright、P04-B Android Emulator + Appium 和 P04-C k6 已完成真实闭环验收。P04-D 已获授权并完成最小代码与页面实现，但 ZAP 2.17.0 官方 Crossplatform ZIP 在 SHA-256 校验时被 Windows Defender 以 `Program:Java/Multiverze!rfn`（Threat ID `453479`，高危）拦截。文件未解压、ZAP 未运行；未经用户明确批准不得绕过防护、换包、改用 Docker/Installer 或进入 P05。详见 `docs/PHASES/P04.md`。

## P05 — 测试设计与用例生成

- **目标**：补齐 Requirement/Risk/Evidence → TestCase → 自动化代码 → TestRun 的可追溯闭环。
- **范围**：选择既有 Requirement、Risk 与 Evidence；复用 OpenAI Agents SDK 管理覆盖规划、分批生成和缺口复核，底层使用单一 Responses API 模型生成通用 TestCase；人工评审与明确批准；SQLite 持久化；统一既有 P02 API TestCase 的领域语义；复用 OpenHands 将批准用例落地为 Playwright 测试代码；复用 P04-A 固定 Docker Runner 执行；保存 TestCase、代码文件和 TestRun 的追溯关系。
- **第一版单一路径**：重新上传原始 PRD + 选择已保存的真实分析结果 → OpenAI Agents SDK 结合 PRD 多模态内容与 Requirement/Risk/Evidence 规划覆盖、分批提交用例并用确定性工具复核缺口 → 用户评审批准 → 用户授权 OpenHands 写入所选仓库 → 用户授权 Playwright Docker 执行 → 结果回链 TestCase 与原始证据。
- **TestCase 最小字段**：标题、测试类型、测试目标、前置条件、步骤、预期结果、优先级、Requirement/Risk/Evidence 关联、`draft/approved` 评审状态、自动化代码文件关联和 TestRun 关联。
- **验收标准**：使用真实 PRD 生成可追溯的结构化测试用例；未经批准的草稿不能进入代码生成；OpenHands 只根据批准用例生成一条 Playwright 测试；现有 P04-A Runner 成功执行；工作台可从 TestRun 反查 TestCase、Requirement、Risk 与 Evidence；失败时停在真实失败点且无 fallback。
- **明确不做**：自研 Agent Loop、自动批准、未经授权写代码或运行测试、自动 commit/push、多模型或多生成器、备用 Runner、API/APP/性能/安全测试代码生成、P06 检索/归因/门禁/CI。
- **依赖**：新版 P01 需求分析真实验收与后续 P05 测试设计协议调整；用户重新上传对应原始 PRD。用户已明确批准在 P04-D 下载与安全复核等待期间先执行 P05，但当前要求暂停 P05，先完成需求分析。该例外不允许绕过 P04-D 安全边界，也不允许提前进入 P06。
- **下一阶段入口**：P05 全部验收通过、记录完成且用户明确批准后进入 P06。
- **状态**：暂停。旧 13 条低覆盖草稿及其后的 15 条诊断草稿均已删除，生成型 TestCase 为 0 条。渐进式并行路径此前的首次真实请求停在来源规划把 R13、R14 同时放入生成分区与不适用项，没有自动重试。用户现在要求不保留旧分析并先完成新版 P01 需求分析；旧分析已删除，当前有 1 份新版分析，但 P05 尚未适配。P05 来源规划修正、测试风险识别及独立 TestCase Schema 重调均待用户后续决定。P04-D 继续保持阻塞状态。

## P06 — 质量治理与持续回归

- **目标**：把历史知识、失败归因和质量决策接入完整回归与 CI。
- **范围**：知识库、历史缺陷与用例检索、Failure Triage、Quality Gate、完整回归、CI。
- **验收标准**：一次 CI 回归可使用历史证据辅助归因，并输出可解释、可追溯的 Quality Gate 结果。
- **明确不做**：未批准的新测试类别、自研通用 RAG/Trace/Eval/Workflow 基础设施、平行实现。
- **依赖**：P05 已完成；检索和 CI 方案获批准。
- **下一阶段入口**：路线完成；任何新增阶段必须先更新 Roadmap 并获得用户批准。
- **状态**：已规划。

## 2026-09-07 路线修订记录

- 用户批准新增 P05“测试设计与用例生成”，原 P05“质量治理与持续回归”顺延为 P06。
- 修订原因：产品愿景包含“生成或关联 TestCase”，但原 P02 只把 OpenAPI operation 持久化为 API Test Intent，原 P04 只执行用户仓库中已有的测试代码，Requirement/Risk/Evidence 到通用 TestCase 之间没有阶段负责。
- 修订结果：P05 负责生成、人工批准、Playwright 首条自动化代码落地与追溯；P06 负责知识检索、Failure Triage、Quality Gate、完整回归与 CI。
- 用户随后于 2026-09-07 明确批准在 P04-D 官方文件下载与安全复核等待期间先实施 P05，形成一次阶段顺序例外。P04-D 仍为 `阻塞/等待`，既定安全恢复条件不变；该例外不得扩展到 P06。
- P05 生成质量要求同步修正：唯一输入必须同时包含用户重新上传的原始 PRD 多模态内容与已保存的真实分析结果，不得仅根据 Requirement/Risk/Evidence 摘要改写测试用例。

## 2026-09-15 P01 需求分析协议修订例外

- 用户要求当前先稳定需求分析协议，并确认 `risks` 属于独立测试设计阶段，不放入固定 RequirementAnalysis Schema。P05 来源规划失败仍保持原阻塞点，未据此修复或重跑。
- 新分析以十字段结构化 JSON 为唯一真源；来源引用、页面报告和 Markdown 导出由它派生。旧分析不迁移缺失的 `origin/confidence`，现有追溯表只作为查询索引。
- 当前 P05 必须读取旧 Risk，暂不能用新协议分析运行；页面与服务端在模型请求前说明并停止。后续在 P05 内设计独立测试风险和 TestCase Schema，再适配新协议分析，禁止把空 Risk 当作完成风险分析。
- 本次 P01 协议修订的自动检查通过；真实多模态 OpenAI 和浏览器体验验收仍待执行，不把旧 P01 验收自动视为新协议验收。
- 2026-09-15 已沿正式代理路径做一次原始 16 页 PDF 请求，返回 HTTP 502，未保存新分析；诊断客户端未保留 502 响应正文，底层原因尚未确认。未自动重试。新协议自动检查与真实多模态/页面验收分开记录。
- 用户随后明确要求删除旧分析并暂缓 P05。当前两份旧分析已精确删除，分析数为 0；P02 演示 API 用例保留，但其 2 个旧来源追溯链接随分析删除。重新提交原始 PRD 后模型已返回结构化结果，却因本地 PDF 嵌入图片定位规则过严被拒绝保存。该本地判断已修正并通过 36 项测试、lint、build，未自动再发模型请求。P05 来源规划 R13/R14 修复和用例生成均继续暂停。
- 用户批准一次重新分析后，正式路径已保存新版需求分析 `7f8d148a-d38e-4620-8f62-016df329bfd1`，来源 26 条（图片 8 条），当前数据库不再是 0 份分析。已保存报告可通过列表和原文接口读取；页面入口已实现，自动检查通过。内置浏览器显示空白，页面体验尚未验收；`OQ-001` 歧义被标成冲突待人工评审。当前优先处理 P01 页面展示与报告评审，P05 仍暂停，P04-D 阻塞条件不变。
- 用户 Chrome 刷新后发现白屏，已由控制台确定是 P01 页面误删的上传辅助函数造成。恢复函数后，Chrome 实测工作台、报告、原文引用和滚动；首屏回归测试及客户端类型检查已加入本次验证，现有 37 项测试、lint、build 均通过。Markdown 导出与用户报告评审仍待完成；P05 不因白屏修复而恢复。
- 用户批准先完成 P01 人工评审与数据留存，并确认飞书无权限、暂不接入。现有 SQLite 增加原文件、按条目追加的人工评审历史、获批 PRD 与不可覆盖基线；待评审和已接受报告由固定 JSON 加评审记录导出。分析、评审和基线各自保留，发生需求变更时新上传/新分析/新评审，关联前一基线，不覆盖旧版。原先无来源优先级；多文件默认平等，明确“PRD 优先”等规则只有原文支持才成为业务规则，冲突需双方引用并待人工决策。当前仅有原分析、没有人工评审和基线，用户实操验收仍待完成；Word 内嵌图审阅未验收，P05 继续暂停。
- 图片与流程图参与 P01 分析的单一路径已核对：独立图片走 OpenAI 视觉输入，PDF 由官方文件输入同时提供文本和页面图像；非 PDF Office 只提取文本，内嵌图需转成 PDF 或独立上传，飞书因权限搁置。现有真实 PDF 报告有 8 条图片定位引用；补充多文件视觉来源标记和中文文件名回归测试后，42 项测试、lint、build 通过。本次未发新的模型请求，独立图片与 Word 混合的真实验收及人工 Review/基线仍待进行，P05 继续暂停。
- 2026-09-16 人工评审已增加原文件内嵌图片/PDF 图片页预览和引用范围翻页，浏览器核对已保存 PDF 的第 1-3 页证据并修复切页显示旧页；补录文件一致性限制在评审卡片显式展示。45 项测试、lint、build 通过，未写入评审决定或重新请求模型。独立图片和窄屏体验尚待真实 UI 核对，用户人工评审、导出及基线仍未完成；P05、飞书、P04-D 保持原状态。
- 2026-09-16 修正 RequirementAnalysis 的概念混用：公共 `origin` 收敛为 `explicit/inferred`，待确认问题新增 `issue_type=missing/ambiguity/conflict`；模型结构、提示、服务端引用校验、页面和导出沿同一协议更新。现有唯一真实报告保留旧 JSON，不自动推断迁移；本地接口实测返回 HTTP 409 和重新分析提示。46 项测试、lint、build 通过，未经用户批准不重新发模型请求。P05 保持暂停。
- 2026-09-16 用户已生成当前协议报告 `717ee21b-4428-4da1-b5ae-455a6dfd1569`。已保存报告列表现在区分当前/旧协议；选择旧协议项时清空上一份报告并就近提示协议不兼容，不再表现为“没有切换”或页面底部的新分析失败。人工评审保留接受、驳回、合并、待澄清四种结果；评审人与理由或补充说明改为选填，删除来源核对勾选及其基线拦截，来源证据仍在弹窗展示。用户真实评审、导出和基线尚未执行；P05、飞书、P04-D 状态不变。
- 2026-09-16 当前分析已登记 57 条评审结果：55 条接受、`REQ-5 → REQ-9` 合并、`REQ-6` 驳回。冻结失败由 10 条已接受的待确认问题缺少正式决策、决策人或 PRD 版本造成，与有效合并关系无关。页面已增加全部未回写问题汇总和直接处理入口，未就绪时禁用基线入口；服务端一次列出全部问题编号。用户已有评审数据未修改，需求基线仍未建立；P05、飞书、P04-D 状态不变。
- 2026-09-16 人工评审和建立基线弹窗已用红色 `*` 区分既有必填项，选填字段保持明确标识；仅调整视觉提示，不增加校验规则、不修改评审数据。47 项测试、lint、build 通过，服务继续运行；P05、飞书、P04-D 状态不变。
- 2026-09-16 当前评审状态更新为 51 条接受、3 条合并、3 条驳回；实际待确认问题合并为 `OQ-4 → OQ-10`、`OQ-5 → OQ-9`。页面已明确合并目标是继续处理的保留项，待处理入口显示已合并来源，全部记录展示具体目标；未修改现有评审数据。47 项测试、lint、build 通过；需求基线尚未建立，P05、飞书、P04-D 状态不变。
- 2026-09-17 修复人工评审状态切换后的隐藏字段残留：离开“接受”时页面清空决策、决策人和 PRD 版本，服务端按最终结果再次归一化，保存错误在弹窗内可见。47 项测试、lint、build 通过；真实评审数据和阶段状态未改变。

## 2026-09-17 Harness-first 路线重排

- 用户确认 Harness 相当于企业运行与治理框架，Agent 相当于按任务获得有限上下文和能力的员工；任务是否完成由 Harness 根据证据和完成条件判断，不采信 Agent 自报完成。
- 新主线先执行 H00 Harness Foundation，再依次执行 RA01、TD01、AT01、AT02 和 FT01。
- LangGraph 作为唯一 Workflow/Harness Runtime；Deep Agents / LangChain Agent 作为同体系内的 Agent Harness。新路径不再叠加 OpenAI Agents SDK。
- 原 P01–P06 文档只保留必要的历史决策证据，不作为可执行版本。旧 P05 Agent 生成和旧 OpenHands 工程入口直接删除；RA01 原位替换需求分析，不创建并行版本。
- APP、性能和安全测试暂不进入新开发；辅助缺陷定位先调研真实可用的日志、数据库、接口 Trace、代码与测试证据，再决定最小实现。

## 路线变更规则

阶段顺序和单一路径允许显式调整，但必须先报告变更原因、影响、选项和推荐方案，等待用户批准后再更新本文档。禁止擅自改序或插入平行路线。
