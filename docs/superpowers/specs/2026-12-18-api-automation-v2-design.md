# TestMesh 接口自动化 V2 重构设计文档（四层解耦架构）

> 日期：2026-12-18  
> 状态：已确认批准（进入实施计划与开发）  
> 关联上游：需求分析 V5（已验收）、测试设计 V2（已验收，星辰优选 81 条冻结用例）

---

## 1. 背景与目标（Intent & Why）

当前 TestMesh 的接口自动化分散在割裂的历史实现中：
1. **独立 Python FastAPI（`backend/`，端口 `8000`）+ `ApiScenarioTesting.tsx`**：绕过主服务登录鉴权与全局项目切换；数据库对 V1 `approved_test_case_versions` 建了强外键约束，无法关联测试设计 V2 冻结用例集；全靠手写原始 YAML，草稿态不允许试跑调试；与独立的「AI 应用测试 V2」职责重叠。
2. **旧 SQLite（`server/store.ts`）+ Schemathesis + `ApiTesting.tsx`**：缺少页内 OpenAPI 上传入口且自动发现未落地；同步阻塞执行，未纳入 PostgreSQL 与异步任务治理。
3. **单文件强耦合痛点**：若把接口路径/Schema、测试数据、多步编排和回归集合全硬编码在一条 YAML 里，一旦某个接口路径改名、字段增删或测试账号/阈值调整，就要批量修改几十条用例，维护成本失控。

**重构核心目标**：在主 Node/TS 服务（`3011`）+ PostgreSQL `testmesh_business` 上，打造 **「API 库 → 测试数据 → TestCase → Test Suite（+ 契约探索）」四层解耦的接口自动化 V2**。上游接口契约或数据变化时只需改 1 处并自动标出影响面；AI 基于冻结的 Test Design V2 用例 + API 库 + 测试数据异步编排可执行场景；人工可在可视化+YAML 双视图调整、带临时鉴权一键试跑、AI 一键修复报错，调通后批准冻结并组合成 Test Suite 批量回归，证据回流执行中心、失败诊断与 OPA 发布门禁。

### 目标（Goals）
- **G1 单一后端与统一存储**：全部收口至主 Node/TS 服务（`3011`）+ PostgreSQL `testmesh_business`，彻底退役独立 FastAPI `8000` 端口与 SQLite API 表。
- **G2 四层资产解耦与变更影响追踪**：
  - **API 库**：统一托管 OpenAPI 3.x 导入/知识库自动同步、AI 从基线契约发现、手工维护的原子接口定义（支持单接口速调）；
  - **测试数据**：可复用命名数据集（表格/JSON 行），供多条 TestCase 引用；
  - **TestCase**：通过 `endpoint_id` 引用 API 库、通过 `dataset_id` 引用测试数据，只写步骤编排、参数覆写、变量提取与断言；上游接口或数据更新时自动检测受影响 TestCase 并提示一键复核/AI 修复；
  - **Test Suite**：将多条 TestCase 自由编排为冒烟/回归套件，一键并发执行并产出套件级汇总报告。
- **G3 冻结用例驱动的 AI 编排与一键修复**：勾选 Test Design V2 已冻结用例集后，AI 异步复用「API 库」与「测试数据」生成多步 TestCase（无 OpenAPI 时允许自动发现基线接口入 API 库并标黄待核对）；调试失败时支持 AI 定向修复。
- **G4 可视化 + YAML 双视图与调试/冻结分离**：草稿态允许无限次带临时鉴权一键试跑（`debug`，不进 OPA 门禁），调通后批准冻结（线性版本谱系 `lineage_id` + `superseded`）用于正式回归（`regression`）。
- **G5 Schemathesis 契约模糊探索融合**：迁出旧 SQLite，直接消费「API 库」里的 OpenAPI 3.x 契约，走异步任务与 PostgreSQL 存储。
- **G6 下游闭环与星辰优选靶场验收**：接入 `QualityManagementService`、`ExecutionCenter`、`FailureTriage`；在 `examples/starmall-api-sandbox/` 配套星辰优选售后示例 API + 标准 `openapi.yaml` 跑通真实验收。

### 非目标（Non-Goals）
- 不在接口自动化中承载 AI 应用评测（`ai_application` 归属独立的「AI 应用测试 V2」）。
- 首期不做被测业务数据库直连（PG/MySQL/Redis 查库）与 SkyWalking 链路证据节点。
- 不支持 Swagger 2.0 双语法自动转换（沿用 `server/openapi.ts` 仅接受 OpenAPI 3.x，上传 2.0 给出明确报错提示）。
- 不允许任意 JS/Python 脚本执行（零 `eval` / `new Function`）。

### 反目标（Anti-Goals）
- 上游 API/数据修改后导致已批准 TestCase 静默漂移、历史运行记录无法还原当时实际发送的请求与响应。
- 解耦后导致阅读用例时满屏无意义 UUID（必须内联展示解析后的 `METHOD /path` 与数据预览）。
- `debug` 试跑或未绑用例集的探索性 Schemathesis 误触发 OPA `deny`。
- 敏感鉴权凭据（Token / Cookie / Password / API Key）落盘到数据库或日志。

---

## 2. 已锁定架构决策（D1–D7）

| 编号 | 决策 | 核心依据 |
| :--- | :--- | :--- |
| **D1** | 收口主 Node/TS（`3011`）+ PostgreSQL，退役 FastAPI `8000` 与旧 SQLite | 消除双后端端口和 V1 外键锁，复用鉴权/RBAC/LLM/Phoenix/异步任务 |
| **D2** | OpenAPI 3.x（知识库自动发现 + 上传/URL 导入）为主；无 OpenAPI 时允许 AI 从冻结基线契约发现接口入 API 库并标黄待核对 | 既严谨锚定标准 OpenAPI 3.x，也不阻塞星辰优选这类 Markdown 契约项目 |
| **D3** | 可视化步骤编辑器 + YAML 源码双视图同步；草稿无限 `debug` 调试 + AI 修复；调通后批准冻结 | 彻底解决“没调通就被迫先批准”的反人类流程 |
| **D4** | 保留 Schemathesis 作为「契约模糊探索」Tab，迁出 SQLite 复用 PG 契约库与异步任务 | 黑盒 Schema Fuzzing 与业务场景编排互补 |
| **D5** | 纯粹高可靠 HTTP 执行器（多步、内置生成器 `${uuid()}`/`${timestamp()}`、提取、JSONPath/OpenAPI Schema 断言、数据驱动、零 `eval` 条件/循环） | 剥离与 AI 测试重叠的 `ai_application` 及未接通的查库节点 |
| **D6** | `examples/starmall-api-sandbox/` 配套星辰优选示例 API（6 个接口 + 2 个故意埋入缺陷）+ `openapi.yaml` | 拿刚冻结的星辰优选 81 条 V2 用例跑真实端到端验收 |
| **D7** | **四层资产解耦 + 公共前置/后置组件（API 库 / 测试数据 / TestCase(含公共组件) / Test Suite + 契约探索）** + 变更影响检测 + 运行快照固化 | 兼具 MeterSphere/Apifox 的 6 层逻辑解耦（含公共登录/造数/清理复用与套件 `before_all`/`after_all`），界面克制在 5 个 Tab |

---

## 3. 安全、版本治理与 OPA 门禁口径（Constraints）

1. **凭据零持久化**：项目环境禁止保存敏感 Header/变量；临时 Auth（Bearer / Basic / 自定义敏感 Header）仅驻留内存注入出站请求，入库 `items_json` 一律脱敏为 `***REDACTED***`。
2. **Base URL 与 SSRF 边界**：接口路径只存以 `/` 开头的相对路径；`baseUrl` 仅来自 `project_environments`（经 `validateTargetBaseUrl` 校验）；URL 导入 OpenAPI 限制 `http:`/`https:`、禁内嵌账密、响应 ≤ 2 MB、超时 10s。
3. **零任意代码执行与资源护栏**：条件/模板引擎为纯 TS 白名单递归下降解析器；单 YAML ≤ 512 KB、单次运行 HTTP 请求 ≤ 500 次、`foreach` ≤ 100 项、嵌套 ≤ 3 层。
4. **TestCase 线性版本谱系（`lineage_id` + `superseded`）**：
   - 每个 TestCase 归属唯一 `lineage_id`（`v1` 时 `lineage_id = id`），同谱系严格线性 `UNIQUE (lineage_id, version)`，同时最多 1 个 `draft`。
   - 编辑已批准 `v1` 自动派生 `v2` 草稿；批准 `v2` 时事务内自动将旧 `v1` 置为 `superseded`（只读归档，不重复进入套件回归与 OPA）。
   - 对同一 `(project_id, approved_suite_id, test_case_id)` 重复触发 AI 生成时，复用原谱系更新/派生草稿。
5. **解耦防漂移机制（针对 D7 专门防护）**：
   - TestCase 批准冻结时记录其引用全部 `endpoint_id` 与 `dataset_id` 当时的 `content_sha256` 快照指纹（`bound_refs_sha_json`）；
   - 当 API 库中某接口或测试数据集中某数据集后续被修改时，系统实时比对指纹，在受影响 TestCase 上自动显示 **`上游 API/数据已变更 · 建议重跑复核`** 徽标（不静默篡改历史）；
   - 每次运行（`api_v2_runs`）均把实际解析后的请求 URL、Header（脱敏）、Body、数据集行快照落盘，保证历史运行 100% 可回溯。
6. **OPA 发布门禁聚合口径**：
   - `api_v2_runs` 与 `api_v2_contract_runs` 均区分 `run_mode: 'debug' | 'regression'`；
   - OPA 仅认绑定到当前 `QualityPlan.approvedTestCaseVersionId`（即 `approved_suite_id` 一致）且 `run_mode = 'regression'` 的运行；未绑用例集的探索性 Schemathesis 强制 `debug`，不误触 OPA `deny`；
   - 聚合仅取**每个活跃 `approved` TestCase 谱系最新一次 `regression` 运行**（按数据驱动行或单场景=1 计数，不按内部步骤数虚增），以及每个契约最新一次正式 `regression` 探索运行。

---

## 4. 数据模型设计（PostgreSQL `testmesh_business`）

新建 `server/api-testing-v2/store.ts`（`ApiAutomationV2PostgresStore`），启动 `setup()` 幂等建表并自动恢复重启中断的 `running` 任务。

### 4.1 API 库：`api_v2_specs` & `api_v2_endpoints`
- **`api_v2_specs`**（原始 OpenAPI 3.x 文档档案）：
  - `id`, `project_id`, `source_kind` (`'knowledge_binding' | 'upload' | 'url'`), `knowledge_document_id`, `source_url`, `name`, `spec_version`, `revision`, `filename`, `content`, `content_sha256`, `operation_count`, `created_by`, `created_at`。
- **`api_v2_endpoints`**（一等公民可复用原子接口资产）：
  - `id` (`TEXT PK`), `project_id`, `spec_id`（可空，指向来源 OpenAPI）, `source_kind` (`'openapi' | 'ai_discovered' | 'manual'`), `anchored` (`BOOLEAN`, `openapi` 为 `true`，`ai_discovered` 初始 `false` 标黄待核对，人工确认或绑定 OpenAPI 后置 `true`), `module`, `name`, `operation_id`, `method` (`GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS`), `path`（相对路径如 `/v1/refunds/instant`）, `summary`, `parameters_json`（path/query/header 参数定义）, `request_schema_json`, `response_schemas_json`（按状态码映射）, `default_headers_json`, `default_query_json`, `default_body_json`, `content_sha256`, `deprecated` (`BOOLEAN`), `created_by`, `created_at`, `updated_at`。
  - 唯一业务键约束建议：`UNIQUE (project_id, method, path)`（重新导入新版 OpenAPI 时按 `(project_id, method, path)` 做 **upsert 更新**，保持 `endpoint.id` 稳定不变，从而让所有引用该 `endpoint_id` 的 TestCase 自动同步最新路径/Schema 并触发指纹变更提示！）。

### 4.2 测试数据：`api_v2_datasets`
- **`api_v2_datasets`**（可复用命名测试数据集）：
  - `id` (`TEXT PK`), `project_id`, `name`, `module`, `description`, `columns_json`（字段名与说明数组）, `rows_json`（`Array<{ id, name, enabled, tags, variables }>`，受敏感词校验禁止保存凭据）, `content_sha256`, `created_by`, `created_at`, `updated_at`。
  - 约束：`UNIQUE (project_id, name)`。

### 4.3 TestCase：`api_v2_scenarios`
- **`api_v2_scenarios`**（接口测试用例与可复用公共组件）：
  - `id`, `lineage_id`, `version`, `parent_scenario_id`, `project_id`, `status` (`'draft' | 'approved' | 'superseded'`),
  - `asset_kind` (`'testcase' | 'component'`, 默认 `'testcase'`；`'component'` 为可复用公共组件，可被其他 TestCase 的 `setup`/`teardown`/`include` 步骤或 Test Suite 的 `before_all`/`after_all` 引用，且禁止循环引用，嵌套 ≤ 3 层),
  - `approved_suite_id`（关联 Test Design V2 已冻结用例集）, `approved_test_case_ids` (`JSONB`),
  - `module`, `name`, `description`, `origin` (`'ai_generated' | 'manual'`),
  - `document_json`（规范化 `ApiScenarioDocumentV2`，步骤支持 `endpoint_ref`、`dataset_ref`、`setup_refs`、`teardown_refs` 与 `kind: "include"` 引用公共组件）,
  - `yaml_content`（双向同步的 `testmesh-api/v2` YAML）, `content_sha256`,
  - `referenced_endpoint_ids` (`JSONB`), `referenced_dataset_ids` (`JSONB`), `referenced_component_lineage_ids` (`JSONB`, 便于反查“修改公共组件影响哪些 TestCase/Suite”),
  - `bound_refs_sha_json` (`JSONB`, 批准时冻结的上游接口/数据集/公共组件哈希映射，用于检测上游变更漂移),
  - `unanchored_paths_json` (`JSONB`),
  - `trace_provider / trace_project_name / trace_id / prompt_version / prompt_sha256`,
  - `created_by / approved_by / approved_at / created_at / updated_at`。

### 4.4 Test Suite：`api_v2_suites` & `api_v2_suite_runs`
- **`api_v2_suites`**（可执行测试套件，按业务目标编排多条 TestCase）：
  - `id`, `project_id`, `name`, `description`, `approved_suite_id`（可选关联 V2 用例集，用于 OPA 归口）, `before_all_component_lineage_ids` (`JSONB`, 套件级前置组件，如全局登录拿 Token，产出的变量自动注入套件下全部 TestCase), `after_all_component_lineage_ids` (`JSONB`, 套件级后置清理组件，即使中途失败也执行), `scenario_lineage_ids` (`JSONB`, 有序 TestCase `lineage_id` 数组), `default_environment_id`, `concurrency` (`1..6`, 默认 `3`), `stop_on_failure` (`BOOLEAN`, 默认 `false`), `created_by`, `created_at`, `updated_at`。
- **`api_v2_suite_runs`**（套件级回归运行汇总）：
  - `id`, `suite_id`, `suite_name`, `project_id`, `environment_id`, `run_mode` (`'debug' | 'regression'`), `approved_suite_id`, `status` (`'running' | 'passed' | 'failed' | 'error'`), `total_scenarios`, `passed_scenarios`, `failed_scenarios`, `passed_cases`, `failed_cases`, `duration_ms`, `triggered_by`, `started_at`, `finished_at`。

### 4.5 单条运行、契约探索与异步任务
- **`api_v2_runs`**：单条 TestCase 的调试或回归记录（可选外键 `suite_run_id` 归属某次套件运行），保存 `run_mode`, `scenario_id`, `lineage_id`, `scenario_version`, `target_base_url`, `status`, `passed_cases`, `failed_cases`, `passed_steps`, `failed_steps`, `duration_ms`, `items_json`（含脱敏请求/响应/提取变量/断言明细）, `data_cases_json`, `started_at`, `finished_at`。
- **`api_v2_contract_runs`**：Schemathesis 契约探索记录（`run_mode`, `spec_id`, `environment_id`, `approved_suite_id`, `operation_links_json`, `status`, `generated_examples`, `passed`, `failed`, `items_json`, `runner_output`）。
- **`api_v2_jobs`**：持久化异步任务表（`kind: 'generate_scenarios' | 'discover_endpoints' | 'ai_fix' | 'suite_run' | 'schemathesis'`，含进度与重启孤儿恢复）。

---

## 5. 解耦协议（`testmesh-api/v2`）与确定性执行器

### 5.1 引用式 YAML/JSON 协议（易读且解耦）
```yaml
format: testmesh-api/v2
name: V5 极速退款超过 500 元被服务硬拦截
dataset_ref: 星辰优选-极速退款边界数据      # 引用「测试数据」集（运行时自动按 id/name 解析）
variables:
  user_id: U_014
steps:
  - kind: request
    name: 校验服务层硬上限拒绝
    endpoint_ref: "POST /v1/refunds/instant"  # 引用「API 库」原子接口，自动继承最新 path/method/Response Schema
    request:
      headers: { X-Test-Case: TC-014 }
      json:                                   # 仅覆写本步差异字段，与接口 default_body 合并或覆盖
        order_id: "${order_id}"
        refund_amount: "${refund_amount}"
        refund_type: RETURN_AND_REFUND
        idempotency_key: "${uuid()}"
        user_confirmed: true
    expected_status: 400
    captures:
      - { name: err_code, type: jsonpath, expression: "$.error_code" }
    assertions:
      - { type: jsonpath, expression: "$.error_code", operator: "==", expected: "${expected_error}" }
      - { type: json_schema }                 # 自动校验响应是否符合该 endpoint 在 OpenAPI 中的 400 Response Schema
      - { type: duration, operator: "<=", expected: 3000 }
```

- **解析规则**：
  - 步骤声明 `endpoint_ref` 时，执行器按 `endpoint_id`（优先）或 `"METHOD /path"` 从 `api_v2_endpoints` 加载最新 `method`/`path`/`default_headers`/`response_schemas`，再叠加步骤内的 `request` 覆写；仍兼容无 `endpoint_ref` 的直写 `request.method + request.path`（但自动标黄提示未锚定 API 库）。
  - 场景声明 `dataset_ref` 时，执行器加载该 `api_v2_datasets` 中 `enabled = true` 的全部数据行循环执行；也可在场景内直接编写 `data_driven.cases` 内联数据行。
  - **内置生成器**：`${uuid()}`、`${timestamp()}`、`${timestamp_ms()}`、`${now_iso()}`、`${random_int(min,max)}`。
  - **断言与控制流**：`status`、`jsonpath`、`regex`、`header`、`body`、`duration`、`json_schema`（`ajv`）；安全 `condition`（`if`/`then`/`else`）与 `foreach`（≤100 项，≤3 层嵌套，零 `eval`）。

---

## 6. AI 编排与修复流水线（`server/api-testing-v2/ai-generator.ts`）

1. **AI 接口发现（当项目暂无 OpenAPI 3.x 时）**：
   - 从冻结需求基线的 `contracts`、项目知识库接口文档中提取候选原子接口，一键写入 **API 库**（`source_kind = 'ai_discovered'`, `anchored = false` 标黄待核对），测试人员可在 API 库里批量补全/修正路径和字段。
2. **AI 场景与测试数据协同编排（`POST /api/api-v2/jobs/generate-scenarios`）**：
   - 输入：已冻结的 Test Design V2 用例集 + 勾选的用例列表 + 当前项目「API 库」接口清单 + 已有「测试数据」清单（可选让 AI 为多组边界值自动抽取/补充共享数据集）。
   - 分批并行生成（每批 ≤6 条用例，4 路并发），严格校验 `endpoint_ref` 命中 API 库、YAML/JSON 合法、断言非空，失败自动纠错重试（最多 2 次），全程 Phoenix `traceAgent` 追踪；
   - 生成的 TestCase 全部以 `draft` 入库，绑定 `approved_suite_id`、`approved_test_case_ids`、`referenced_endpoint_ids`、`referenced_dataset_ids`。
3. **AI 一键报错修复（`POST /api/api-v2/scenarios/:id/ai-fix`）**：
   - 基于最近一次失败 `debug` 运行的脱敏请求/响应/失败断言 + 最新 `api_v2_endpoints` 定义，生成修复后的草稿补丁与变更说明（仅作用于 `draft`，不改写 `approved`）。

---

## 7. 前端工作台信息架构（`src/ApiTestingV2Workbench.tsx`，Geist 暗/浅双主题）

跟随顶栏全局 `projectId`，页面顶部提供 **5 个清晰解耦的工作台 Tab**：

1. **Tab 1：`API 库`**
   - 顶栏操作：`从知识库同步 OpenAPI`、`上传 OpenAPI 3.x`、`从 URL 导入`、`AI 从基线发现接口`、`+ 新建接口`。
   - 左侧按模块/来源（`OpenAPI` / `AI发现` / `手工`）筛选接口列表；右侧展示接口契约详情（Method/Path、参数表、Request/Response Schema、**影响面面板：“被 N 条 TestCase 引用”**）以及内置 **「单接口快速试跑（Quick Send）」** 面板（选环境 + 临时 Auth 一键发请求看响应）。
2. **Tab 2：`测试数据`**
   - 左侧命名数据集列表（展示被哪些 TestCase 引用）；右侧为可编辑数据表格（新增/删改/启停数据行、标签、变量 JSON 编辑）与一键复制/导出，改一处自动通知关联 TestCase。
3. **Tab 3：`TestCase`（场景编排与调试）**
   - 左侧场景目录（按模块/状态/上游变更提醒筛选）+ **`从冻结用例 AI 生成`** 抽屉 + `+ 新建场景`；
   - 右侧顶部：版本号/谱系切换器、关联 V2 用例徽标、上游 API/数据变更提醒条、环境与临时 Auth 选择栏、**`一键调试`**、**`AI 报错修复`**、**`批准并冻结`**（已冻结时变为 `派生新草稿`）；
   - 右侧主体：**`可视化步骤编排` | `YAML 源码`** 双视图同步（每个步骤选择 API 库下拉并内联回显 `METHOD /path`，选择测试数据集并可一键展开数据行预览），下方为 **单步请求/响应/变量/断言实时回放面板**（失败可一键拉起 `ExecutionDiagnosis`）。
4. **Tab 4：`Test Suite`（回归套件）**
   - 创建/管理测试套件（勾选多条 TestCase、配置默认环境/并发度/遇错即停、可选绑定 V2 冻结用例集用于 OPA 门禁）；
   - **`一键执行回归套件`**（异步任务 + 实时进度），展示套件通过率、逐条 TestCase 明细及历史回归趋势。
5. **Tab 5：`契约探索`（Schemathesis）**
   - 选择「API 库」中已导入的 OpenAPI 3.x 契约 + 环境 + 临时 Auth + 勾选 operations（可选绑定 V2 用例集决定是否计入 OPA `regression`，默认探索模式 `debug`），异步触发 Schemathesis 并展示失败样例与最小 `curl` 复现命令。

---

## 8. 下游收敛、旧资产退役与星辰优选靶场验收

- **下游收敛**：
  - `QualityManagementService`：接入 `api_v2_runs` + `api_v2_contract_runs`（按第 3.6 节口径：仅 `approved_suite_id` 匹配且 `run_mode='regression'` 的最新运行）。
  - `ExecutionCenter`（`GET /api/executions`）：合并展示 `api_v2_suite_runs`、`api_v2_runs` 与 `api_v2_contract_runs`。
  - `FailureTriage`：扩展支持 `api_v2_scenario` 与 `api_v2_contract`。
  - `system-admin`：移除已退役的 `FastAPI Runner (8000)` 健康探测。
- **旧资产清理**：删除 `backend/`、`requirements-fastapi.txt`、`scripts/*fastapi*`、`src/ApiScenarioTesting.tsx`、`src/ApiTesting.tsx`，清理 `package.json`、`scripts/start-stack.ps1` 与 `server/routes/execution-automation.ts` 中旧 SQLite API 路由（不动 `server/ai-quality/` 内部旧文件以控制范围）。
- **星辰优选端到端验收靶场（`examples/starmall-api-sandbox/`）**：
  - 轻量零依赖 Node HTTP 服务（端口 `3901`）+ 标准 OpenAPI 3.0.3 `openapi.yaml`，实现星辰优选 6 个核心接口 + **2 个故意埋入的真实边界缺陷**（`CROSS_BORDER` 退款未拒绝对应 `TC-022`、`summary > 500` 未拦截对应 `TC-063` & Schemathesis）。
  - 验收完整走通：导入 `openapi.yaml` 至 API 库 → 建共享测试数据集 → 从星辰优选已冻结 81 条 V2 用例选 6–8 条由 AI 异步编排生成 TestCase → 一键调试发现 `TC-022`/`TC-063` 真实缺陷 → 验证改一次 API 库/数据集即实时反映并标出影响面 → 批准冻结并编进 Test Suite 跑批量回归 → 跑 Schemathesis 契约探索 → 验证执行中心、失败诊断与 OPA 门禁真实回流。
