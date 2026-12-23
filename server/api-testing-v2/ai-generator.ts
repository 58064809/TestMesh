import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { traceAgent } from "@arizeai/phoenix-otel";
import { z } from "zod";
import { createChatModel, resolveModelApiKey } from "../llm/model-factory.js";
import {
  currentPhoenixTraceReference,
  type PhoenixTraceReference,
} from "../observability/phoenix.js";
import type { EffectiveModelSettings } from "../system-settings/store.js";
import type { TestCaseV2 } from "../test-design/v2-schema.js";
import { matchEndpointPathTemplate } from "./openapi-parser.js";
import {
  API_V2_YAML_FORMAT,
  ApiDatasetInputSchema,
  ApiEndpointInputSchema,
  ApiScenarioDocumentV2Schema,
  REDACTED_PLACEHOLDER,
  assertNoSensitiveKeys,
  assertScenarioNoPersistedSecrets,
  computeContentSha256,
  extractScenarioReferences,
  isSensitiveKey,
  redactHeaders,
  redactSensitiveText,
  redactSensitiveTextOrJson,
  serializeScenarioYamlV2,
  type ApiDatasetInput,
  type ApiEndpointInput,
  type ApiScenarioDocumentV2,
  type ApiStepV2,
} from "./schema.js";

const MAX_VALIDATION_RETRIES = 2;
const MAX_SCENARIO_BATCH_SIZE = 6;
const MAX_SCENARIO_BATCH_CONCURRENCY = 4;
const LLM_INVOKE_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_PREVIEW_IN_PROMPT = 4_000;

export const API_V2_PROMPT_VERSIONS = {
  discoverEndpoints: "api-v2-discover-endpoints/v1",
  generateScenarios: "api-v2-generate-scenarios/v5",
  generateDatasets: "api-v2-generate-datasets/v2",
  repairScenario: "api-v2-repair-scenario/v3",
} as const;

export type ApiV2PromptKind = keyof typeof API_V2_PROMPT_VERSIONS;

const SCENARIO_V2_SCHEMA_SPEC = `=== testmesh-api/v2 文档精确 Schema（必须逐字段严格遵守）===
顶层 document 字段：
- format: 固定 "testmesh-api/v2"
- name: string（非空）
- description?: string（可选；不使用时省略，不要填 ""）
- asset_kind?: "testcase" | "component"（默认 "testcase"）
- dataset_ref?: string（可选，引用已有或 suggested_datasets 中的数据集名称；不使用时**必须省略**，严禁传 "" 或 null）
- dataset_id?: string（可选，不使用时省略）
- dataset_row_tags?: string[]（可选，按标签精准筛选绑定数据集中的特定行，如 ["TC-014"] 或 ["over500"]；不使用时省略）
- dataset_row_names?: string[]（可选，按行名称精准选中绑定数据集中的特定行；不使用时省略）
- setup_refs?: string[]（可选，公共前置组件名称/lineageId）
- teardown_refs?: string[]（可选，公共后置清理组件）
- variables?: Record<string, unknown>（可选，键名匹配 ^[A-Za-z_][A-Za-z0-9_]*$）
- data_driven?: { cases: Array<{ name: string, enabled?: boolean, tags?: string[], variables: Record<string, unknown> }>, continue_on_failure?: boolean }
- steps: ApiStepV2[]（非空数组；嵌套控制流最多 3 层）

steps 元素类型（以 kind 区分）：
1. kind: "request"
   - name: string（非空）
   - endpoint_ref?: "METHOD /path"（优先填写 API 接口库中的 "METHOD /path"）
   - endpoint_id?: string（可选）
   - request?: {
       method?: "GET"|"POST"|"PUT"|"PATCH"|"DELETE"|"HEAD"|"OPTIONS",
       path?: "/relative/path"（必须单个 / 开头，禁止 http://、https://、//）,
       headers?: Record<string, string>（值为字符串，禁止写凭据）,
       query?: Record<string, string | number | boolean>,
       json?: object | array | primitive（**JSON 请求体必须写在 request.json，严禁把对象写进 request.body！**）,
       body?: string（仅用于纯文本请求体，必须为 string）,
       timeout_ms?: number（1..120000）
     }
   - expected_status?: number | number[]（如 200 或 [200, 201]）
   - captures?: Array<{
       name: string（匹配 ^[A-Za-z_][A-Za-z0-9_]*$）,
       type: "jsonpath" | "regex" | "header" | "body" | "status"（仅允许这 5 个枚举值）,
       expression?: string（jsonpath 如 "$.data.id"）,
       default_value?: unknown
     }>
   - assertions?: Array<{
       type: "status" | "jsonpath" | "regex" | "header" | "body" | "duration" | "json_schema"（**仅允许这 7 个精确枚举值！严禁自造 json_path/equals/status_code/response_body 等**）,
       expression?: string（jsonpath 填 "$.error_code"，header 填 Header 名，regex 填正则表达式）,
       operator?: "==" | "!=" | ">" | ">=" | "<" | "<=" | "contains" | "not_contains" | "matches" | "exists" | "not_exists" | "in" | "not_in"（仅允许这 13 个运算符）,
       expected?: unknown（期望值，如 "ERR_AMOUNT_EXCEEDED"、500、["A","B"]）,
       schema?: object（仅 json_schema 自定义时可选）,
       message?: string
     }>
   - retries?: number (0..5), delay_ms?: number (0..30000), continue_on_failure?: boolean
2. kind: "include" — { kind: "include", name, component_ref, component_lineage_id?, inputs?: Record<string, unknown> }
   （**严禁凭空捏造不存在的 component_ref！** 仅当输入中的「可复用业务组件」列表非空且精确列出该组件时，才允许使用 kind: "include"、setup_refs 或 teardown_refs；当「可复用业务组件」为空时，禁止生成任何 include/setup_refs/teardown_refs，必须全部写成可真实执行的 kind: "request" 步骤！）
3. kind: "if" — { kind: "if", name, condition: "status == 200 and amount > 0"（纯变量名，不加 {{}}）, then: ApiStepV2[], else?: ApiStepV2[] }
4. kind: "foreach" — { kind: "foreach", name, items: "items" | unknown[], item_var, index_var?, steps: ApiStepV2[] }

单条合法示例：
{
  "format": "testmesh-api/v2",
  "name": "V5 极速退款超 500 元被硬拦截",
  "asset_kind": "testcase",
  "dataset_ref": "退款业务测试数据集",
  "dataset_row_tags": ["TC-014", "over500"],
  "steps": [
    {
      "kind": "request",
      "name": "发起超额极速退款请求",
      "endpoint_ref": "POST /v1/refunds/instant",
      "request": {
        "json": {
          "order_id": "\${order_id}",
          "refund_amount": "\${refund_amount}",
          "refund_type": "RETURN_AND_REFUND",
          "idempotency_key": "\${uuid()}",
          "user_confirmed": true
        }
      },
      "expected_status": 400,
      "captures": [
        { "name": "err_code", "type": "jsonpath", "expression": "$.error_code" }
      ],
      "assertions": [
        { "type": "jsonpath", "expression": "$.error_code", "operator": "==", "expected": "ERR_AMOUNT_EXCEEDED" },
        { "type": "json_schema" },
        { "type": "duration", "operator": "<=", "expected": 3000 }
      ]
    }
  ]
}`;

const SYSTEM_PROMPTS: Record<ApiV2PromptKind, string> = {
  discoverEndpoints: `你是资深 API 架构师与接口自动化测试专家。你的任务是从需求基线摘要与 Markdown 接口契约片段中提取结构化的 HTTP REST 接口定义。

严格输出规范：
1. 必须仅输出合法的严格 JSON 对象（不要输出额外解释文字），顶层结构固定为：
   { "endpoints": [ ... ] }
2. 每个 endpoint 对象字段：
   - name: string（简明中文接口名称）
   - module?: string（业务模块名称，如 orders / cart / auth）
   - method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
   - path: string（必须是以单个 / 开头的相对路径，如 /api/v1/orders/{orderId}；严禁包含 http://、https://、// 前缀或反斜杠）
   - summary?: string
   - operationId?: string
   - parameters?: Array<{ name, in: "path" | "query" | "header" | "cookie", required: boolean, description?, schema?, example? }>
   - requestSchema?: object | null（JSON Schema）
   - responseSchemas?: Record<string, object>（键为状态码字符串，如 "200"、"201"、"400"）
   - defaultHeaders?: Record<string, string>
   - defaultQuery?: Record<string, string>
   - defaultBody?: unknown
   - deprecated?: boolean
3. 零敏感凭据持久化红线：严禁在 defaultHeaders、defaultQuery 或 defaultBody 中写入任何 Authorization、Cookie、Token、Password、Secret、API-Key 等敏感字段或凭据值。
4. 跳过已存在于 existingEndpoints 列表中的 (method, path) 接口，且不要在输出中重复相同 (method, path)。`,

  generateScenarios: `你是资深接口自动化测试架构师。你的任务是将已批准的功能测试用例（TestCaseV2）精准转换为可执行的 TestMesh API v2 自动化场景（format: "testmesh-api/v2"）。

严格输出规范：
1. 必须仅输出合法的严格 JSON 对象（不要输出额外解释文字），顶层结构固定为：
   {
     "scenarios": [
       {
         "testCaseId": "TC-XXX",
         "module": "orders",
         "document": { ...见下方精确 Schema... }
       }
     ],
     "suggested_datasets": [
       {
         "name": "数据集名称",
         "module": "refunds",
         "description": "可选说明",
         "columns": [{ "name": "order_id", "description": "订单号" }],
         "rows": [{ "id": "row-1", "name": "样例1", "enabled": true, "tags": ["boundary"], "variables": { "order_id": "ORD-1" } }]
       }
     ]
   }
   （如无需新增共享数据集，suggested_datasets 传 []）
2. 1-to-1 覆盖红线：必须为本批输入的每一条 testCaseId 生成对应的场景，禁止遗漏、合并或跳过任何一条 testCaseId。
3. 测试数据解耦红线（Dataset-First & 真实环境优先）：
   - 数据优先级严格为：已有共享测试数据集 / 用户提示 (userHint) 中的真实环境数据 > API 库真实 OpenAPI 契约（requestSchema / defaultBody）> 功能测试用例文本中的占位编号（如 O_014）。
   - 凡是步骤中不需要从前置接口响应动态提取的静态测试数据（如订单号 order_id、金额 refund_amount、用户 user_id、商户类型、优惠券档位、摘要文本等），**必须优先绑定已有「测试数据」集（dataset_ref + 可选 dataset_row_tags / dataset_row_names 精准选中对应数据行）**，并在 request.json 中使用 \${order_id} 等模板变量引用，避免把环境相关的静态订单号/业务参数硬编码进步骤；
   - 若现有「测试数据」集中缺少某批用例所需的静态测试数据，请在 suggested_datasets 中产出结构化共享数据集（包含清晰中文 name、module、columns 和带 tags 的 rows），并在对应场景中通过 dataset_ref（及可选 dataset_row_tags）引用该新建数据集！
   - 优先复用已有数据集或 userHint 里的真实测试环境数据值（如 ORD-V5-NORMAL、ORD-V5-OVER500、ORD-CROSS-BORDER 等），严禁忽略已有数据集或 userHint 去硬编虚构 ID（如 O_014）！
4. 路径、契约对齐与接口库绑定：
   - 优先使用 endpoint_ref（格式 "METHOD /path"，例如 "POST /v1/refunds/instant"）或 endpoint_id 绑定到已提供的 API 接口库条目。
   - request.json 必须严格对齐目标接口的 OpenAPI requestSchema（特别是 additionalProperties: false 时，严禁把 expected_* 或契约未定义的字段塞入请求体）。
   - 如需内联 request.path 或覆盖路径，必须是单个 / 开头的相对路径（严禁 http://、https:// 或 // 前缀）。
   - 动态唯一值使用 \${uuid()}、\${timestamp()}、\${now_iso()}、\${random_int(1,100)}；前后步骤传递使用 captures + \${var_name}。
5. 断言与可执行性红线：
   - 每一个 kind === "request" 的步骤都必须提供 expected_status 或非空 assertions 数组，禁止出现无断言请求步骤。
   - 严禁通过捏造不存在的 kind === "include" 公共组件来逃避编写真实 HTTP 请求（例如禁止自造 refunds.tc016.verify_xxx、pending_handoff_xxx 等假组件名）！多步幂等/频次/边界场景必须拆写成多条真实的 kind === "request" 步骤（调用 API 库中的真实接口，如 POST /v1/refunds/instant、POST /v1/orders/query、POST /v1/escalations 等），或配合 data_driven / foreach 完成！
6. 零敏感凭据持久化红线：严禁在 variables、data_driven、request.headers、request.query、request.json、include.inputs 或 suggested_datasets 中硬编码任何 Authorization、Cookie、Token、Secret、Password、API-Key 等凭据；鉴权统一由运行时 runtimeAuth 注入或通过捕获变量 \${...} 传递。
7. 控制流嵌套（if / foreach）最多 3 层，所有变量名必须匹配 ^[A-Za-z_][A-Za-z0-9_]*$。

${SCENARIO_V2_SCHEMA_SPEC}`,

  generateDatasets: `你是资深测试数据架构师与接口自动化造数专家。你的任务是根据已批准的功能测试用例（TestCaseV2）、API 接口库（含 OpenAPI requestSchema / defaultBody）以及用户造数指引（userHint），设计并生成**可直接驱动真实 HTTP 接口执行**的共享测试数据集，供后续 API 自动化场景通过 dataset_ref + dataset_row_tags / dataset_row_names 绑定引用。

严格输出规范：
1. 必须仅输出合法的严格 JSON 对象（不要输出额外解释文字），顶层结构固定为：
   {
     "datasets": [
       {
         "name": "简洁清晰的简体中文数据集名称（按模块/业务主题命名）",
         "module": "refunds",
         "description": "简洁中文说明：该数据集对应的接口、覆盖场景与数据用途",
         "columns": [
           { "name": "order_id", "description": "订单号（对齐接口 requestSchema 字段）" },
           { "name": "refund_amount", "description": "退款金额" }
         ],
         "rows": [
           {
             "id": "row-1",
             "name": "V5超额退款边界",
             "enabled": true,
             "tags": ["TC-014", "over500", "boundary"],
             "variables": {
               "order_id": "ORD-V5-OVER500",
               "refund_amount": 500.01,
               "refund_type": "RETURN_AND_REFUND",
               "user_confirmed": true,
               "expected_status": 400,
               "expected_error_code": "ERR_AMOUNT_EXCEEDED"
             }
           }
         ]
       }
     ]
   }
2. 真实测试环境与 userHint 最高优先级红线：
   - 数据来源优先级严格为：**用户造数指引 (userHint) > API 接口库真实 OpenAPI 契约（requestSchema / defaultBody / 合法 enum）> 功能测试用例文本中的示例占位编号**。
   - 功能测试用例（TestCaseV2）是环境落地前编写的抽象规格，其中出现的订单号、用户号、会话号（如 O_014、O_015、O20261118022、O063）均为抽象占位符。只要 userHint（或接口 defaultBody）提供了目标测试环境/沙盒真实存在的预置种子数据（例如 ORD-V5-NORMAL、ORD-V5-OVER500、ORD-CROSS-BORDER、ORD-POP-MERCHANT、ORD-PACKED、ORD-UNPAID 等），**必须按业务语义映射替换为真实环境 ID**！
   - **严禁**以“沿用批准用例编号”“不以沙盒预置订单替换”“须先装载隔离夹具”等理由忽略或反驳 userHint！
3. HTTP 直接可执行性与契约精简红线：
   - 每一条数据行都必须**直接可喂给 API 接口库中的真实 HTTP 接口执行**。**严禁**产出不可发送 HTTP 请求的纸面空壳行（禁止使用 local_only、fixture_only、probe_only、workflow_only、validator_only 标签，也禁止在说明中声明“不得作为 HTTP 请求执行 / 仅本地校验”）。
   - columns[].name 与 rows[].variables 的所有键名必须严格匹配标识符正则 ^[A-Za-z_][A-Za-z0-9_]*$，请求参数字段名与枚举值必须严格对齐目标接口的 OpenAPI requestSchema（严禁发明接口契约中不存在的请求字段或非法枚举值，如 tool_queue_group 等）。
   - 除目标接口真实请求字段外，仅允许附带少量可直接用于 HTTP 响应断言的期望字段（如 expected_status、expected_error_code、expected_merchant_type 等），**严禁**堆砌 HTTP 接口既不接收也不返回的内部探针/审计字段（如 opening_refundable_amount、expected_payment_instruction_count、business_time、promised_at、waiting_count、estimated_wait_seconds 等——除非该字段确实定义在目标接口的 requestSchema 或 responseSchemas 中）。
   - 必须给出**可直接发送的具体参数值**（例如测试 500 字符或 501 字符摘要边界时，直接提供完整达到 500 或 501 字符的 summary 字符串值，严禁只给 summary_base + summary_length 而不给实际可发送的 summary 字段）。
   - 每个数据集必须包含至少 1 条数据行（rows 非空），每行必须提供唯一非空 id、简洁简体中文 name、enabled（默认 true）、有业务检索价值的 tags（例如关联用例 ID "TC-014" 与场景标签 "over500" / "boundary" / "normal" / "invalid"），以及非空 variables 对象。
4. 模块化复用要求：
   - 尽量按业务模块与接口主题合并为结构清晰的共享数据集，不要为每条用例生成零碎的 1 行数据集；同一模块下多条用例通过不同 row 的 tags 精准区分。
   - 参考已有数据集列表（existingDatasets），避免无意义重复命名；如需向已有数据集补充新行，可沿用同名数据集并产出新数据行。
5. 零敏感凭据持久化红线：
   - 严禁在 columns 或 rows[].variables 中出现任何包含 Authorization、Cookie、Token、Secret、Password、Passwd、API-Key、Access-Key、Private-Key、Credential、Bearer 等敏感语义的字段名或凭据值！`,

  repairScenario: `你是资深接口自动化测试诊断与修复专家。你的任务是根据失败运行证据、最新接口库定义、数据集结构与可选的用户提示，定位根因并输出修复后的 TestMesh API v2 场景文档。

严格输出规范：
1. 必须仅输出合法的严格 JSON 对象（不要输出额外解释文字），顶层结构固定为：
   {
     "document": { ...见下方精确 Schema... },
     "changeSummary": "简明中文变更说明，概括根因与具体修改点"
   }
2. 禁止通过删除必要业务断言来伪造通过，应依据最新契约与真实响应结构修复请求载荷、变量提取或断言表达式。
3. 零敏感凭据持久化红线：严禁在修复后的场景中硬编码任何 Authorization、Cookie、Token、Password、Secret、API-Key 等凭据。

${SCENARIO_V2_SCHEMA_SPEC}`,
};

export function computeApiV2PromptSha256(kind: ApiV2PromptKind): string {
  return computeContentSha256({
    version: API_V2_PROMPT_VERSIONS[kind],
    systemPrompt: SYSTEM_PROMPTS[kind],
    maxValidationRetries: MAX_VALIDATION_RETRIES,
    ...(kind === "generateScenarios"
      ? {
          batchSize: MAX_SCENARIO_BATCH_SIZE,
          concurrency: MAX_SCENARIO_BATCH_CONCURRENCY,
        }
      : {}),
  });
}

export interface AiUsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
}

export interface DiscoverApiEndpointsInput {
  projectId: string;
  modelSettings: EffectiveModelSettings;
  baselineSummary?: string;
  contractSnippets: Array<{ title: string; content: string }>;
  existingEndpoints: Array<{ method: string; path: string; name: string }>;
  modelFactory?: typeof createChatModel;
}

export interface DiscoverApiEndpointsResult {
  endpoints: ApiEndpointInput[];
  usage: AiUsageSummary;
  observability: PhoenixTraceReference | null;
  promptVersion: string;
  promptSha256: string;
}

export interface ApiV2PromptEndpointSummary {
  id: string;
  method: string;
  path: string;
  name: string;
  module?: string;
  summary?: string;
  requestSchema?: Record<string, unknown> | null;
  responseSchemas?: Record<string, Record<string, unknown>>;
  defaultBody?: unknown;
}

export interface GenerateApiScenariosFromSuiteInput {
  projectId: string;
  approvedSuiteId: string;
  testCases: TestCaseV2[];
  endpoints: Array<{
    id: string;
    method: string;
    path: string;
    name: string;
    module: string;
    summary?: string;
    requestSchema?: Record<string, unknown> | null;
    responseSchemas?: Record<string, Record<string, unknown>>;
    defaultBody?: unknown;
  }>;
  datasets: Array<{
    id: string;
    name: string;
    module: string;
    columns: Array<{ name: string; description?: string }>;
    sampleRow?: Record<string, unknown>;
    rows?: Array<{
      name: string;
      tags: string[];
      variables: Record<string, unknown>;
    }>;
  }>;
  components?: Array<{
    lineageId: string;
    name: string;
    description: string;
  }>;
  modelSettings: EffectiveModelSettings;
  onProgress?: (p: {
    completed: number;
    total: number;
    message: string;
  }) => void | Promise<void>;
  modelFactory?: typeof createChatModel;
}

export interface GeneratedApiScenarioItem {
  testCaseId: string;
  module: string;
  document: ApiScenarioDocumentV2;
  yamlContent: string;
  unanchoredPaths: string[];
  referencedEndpointIds: string[];
  referencedDatasetIds: string[];
}

export interface GenerateApiScenariosFromSuiteResult {
  generated: GeneratedApiScenarioItem[];
  suggestedDatasets: ApiDatasetInput[];
  usage: AiUsageSummary;
  observability: PhoenixTraceReference | null;
  promptVersion: string;
  promptSha256: string;
}

export interface GenerateDatasetsWithAiInput {
  projectId: string;
  approvedSuiteId: string;
  testCases: TestCaseV2[];
  endpoints: ApiV2PromptEndpointSummary[];
  existingDatasets: Array<{
    name: string;
    module: string;
    columns: Array<{ name: string; description?: string }>;
  }>;
  userHint?: string;
  modelSettings: EffectiveModelSettings;
  modelFactory?: typeof createChatModel;
}

export interface GenerateDatasetsWithAiResult {
  datasets: ApiDatasetInput[];
  usage: AiUsageSummary;
  observability: PhoenixTraceReference | null;
  promptVersion: string;
  promptSha256: string;
}

export interface RepairApiScenarioInput {
  projectId: string;
  scenario: {
    id: string;
    name: string;
    module: string;
    document: ApiScenarioDocumentV2;
    yamlContent: string;
  };
  failedRun: {
    status: string;
    targetBaseUrl: string;
    error?: string | null;
    items: unknown[];
  };
  endpoints: Array<{
    id: string;
    method: string;
    path: string;
    name: string;
    requestSchema?: Record<string, unknown> | null;
    responseSchemas?: Record<string, Record<string, unknown>>;
    defaultBody?: unknown;
  }>;
  datasets: Array<{
    id: string;
    name: string;
    columns: Array<{ name: string; description?: string }>;
  }>;
  userHint?: string;
  modelSettings: EffectiveModelSettings;
  modelFactory?: typeof createChatModel;
}

export interface RepairApiScenarioResult {
  document: ApiScenarioDocumentV2;
  yamlContent: string;
  changeSummary: string;
  unanchoredPaths: string[];
  usage: AiUsageSummary;
  observability: PhoenixTraceReference | null;
  promptVersion: string;
  promptSha256: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const ASSERTION_TYPE_ALIASES: Record<string, string> = {
  status: "status",
  status_code: "status",
  statuscode: "status",
  http_status: "status",
  httpstatus: "status",
  jsonpath: "jsonpath",
  json_path: "jsonpath",
  json: "jsonpath",
  json_field: "jsonpath",
  regex: "regex",
  regexp: "regex",
  header: "header",
  headers: "header",
  response_header: "header",
  body: "body",
  response_body: "body",
  text: "body",
  duration: "duration",
  response_time: "duration",
  responsetime: "duration",
  latency: "duration",
  latency_ms: "duration",
  elapsed: "duration",
  json_schema: "json_schema",
  jsonschema: "json_schema",
  schema: "json_schema",
  openapi_schema: "json_schema",
};

const CAPTURE_TYPE_ALIASES: Record<string, string> = {
  jsonpath: "jsonpath",
  json_path: "jsonpath",
  json: "jsonpath",
  regex: "regex",
  regexp: "regex",
  header: "header",
  headers: "header",
  body: "body",
  response_body: "body",
  status: "status",
  status_code: "status",
  statuscode: "status",
};

const ASSERTION_OPERATOR_ALIASES: Record<string, string> = {
  "==": "==",
  "=": "==",
  eq: "==",
  equal: "==",
  equals: "==",
  "!=": "!=",
  ne: "!=",
  neq: "!=",
  not_equal: "!=",
  not_equals: "!=",
  ">": ">",
  gt: ">",
  ">=": ">=",
  gte: ">=",
  "<": "<",
  lt: "<",
  "<=": "<=",
  lte: "<=",
  contains: "contains",
  include: "contains",
  includes: "contains",
  not_contains: "not_contains",
  notcontains: "not_contains",
  matches: "matches",
  match: "matches",
  regex: "matches",
  exists: "exists",
  exist: "exists",
  not_exists: "not_exists",
  notexists: "not_exists",
  in: "in",
  not_in: "not_in",
  notin: "not_in",
};

function omitEmptyOptionalStrings(
  obj: Record<string, unknown>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    const val = obj[key];
    if (val === null || (typeof val === "string" && val.trim() === "")) {
      delete obj[key];
    }
  }
}

function normalizeLlmAssertionShape(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const copy: Record<string, unknown> = { ...raw };
  omitEmptyOptionalStrings(copy, ["expression", "path", "field", "message"]);
  if (typeof copy.type === "string") {
    const mapped = ASSERTION_TYPE_ALIASES[copy.type.trim().toLowerCase()];
    if (mapped) copy.type = mapped;
  }
  if (copy.expression === undefined) {
    if (typeof copy.path === "string" && copy.path.trim()) {
      copy.expression = copy.path.trim();
      delete copy.path;
    } else if (typeof copy.field === "string" && copy.field.trim()) {
      copy.expression = copy.field.trim();
      delete copy.field;
    }
  }
  if (typeof copy.operator === "string") {
    const mappedOp = ASSERTION_OPERATOR_ALIASES[copy.operator.trim().toLowerCase()];
    if (mappedOp) copy.operator = mappedOp;
  }
  if (copy.expected === undefined && copy.value !== undefined) {
    copy.expected = copy.value;
    delete copy.value;
  }
  return copy;
}

function normalizeLlmCaptureShape(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const copy: Record<string, unknown> = { ...raw };
  omitEmptyOptionalStrings(copy, ["expression", "path"]);
  if (typeof copy.type === "string") {
    const mapped = CAPTURE_TYPE_ALIASES[copy.type.trim().toLowerCase()];
    if (mapped) copy.type = mapped;
  }
  if (copy.expression === undefined && typeof copy.path === "string" && copy.path.trim()) {
    copy.expression = copy.path.trim();
    delete copy.path;
  }
  return copy;
}

function normalizeLlmRequestConfigShape(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const copy: Record<string, unknown> = { ...raw };
  omitEmptyOptionalStrings(copy, ["path"]);
  if (typeof copy.method === "string") {
    copy.method = copy.method.trim().toUpperCase();
  }
  if (copy.body !== undefined && copy.body !== null && typeof copy.body !== "string") {
    if (copy.json === undefined) {
      copy.json = copy.body;
    }
    delete copy.body;
  }
  if (copy.body === null) {
    delete copy.body;
  }
  if (isPlainRecord(copy.headers)) {
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(copy.headers)) {
      if (v === null || v === undefined) continue;
      normalizedHeaders[k] = typeof v === "string" ? v : String(v);
    }
    copy.headers = normalizedHeaders;
  }
  return copy;
}

function normalizeLlmStepShape(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const copy: Record<string, unknown> = { ...raw };
  omitEmptyOptionalStrings(copy, [
    "id",
    "endpoint_ref",
    "endpoint_id",
    "component_lineage_id",
    "index_var",
  ]);
  if (
    copy.kind === undefined &&
    (copy.endpoint_ref !== undefined ||
      copy.endpoint_id !== undefined ||
      copy.request !== undefined)
  ) {
    copy.kind = "request";
  }
  if (copy.kind === "request") {
    if (copy.request !== undefined) {
      copy.request = normalizeLlmRequestConfigShape(copy.request);
    }
    if (Array.isArray(copy.assertions)) {
      copy.assertions = copy.assertions.map(normalizeLlmAssertionShape);
    }
    if (Array.isArray(copy.captures)) {
      copy.captures = copy.captures.map(normalizeLlmCaptureShape);
    }
  } else if (copy.kind === "if") {
    if (Array.isArray(copy.then)) {
      copy.then = copy.then.map(normalizeLlmStepShape);
    }
    if (Array.isArray(copy.else)) {
      copy.else = copy.else.map(normalizeLlmStepShape);
    }
  } else if (copy.kind === "foreach") {
    if (Array.isArray(copy.steps)) {
      copy.steps = copy.steps.map(normalizeLlmStepShape);
    }
  }
  return copy;
}

function normalizeLlmScenarioDocumentShape(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const copy: Record<string, unknown> = { ...raw };
  omitEmptyOptionalStrings(copy, ["description", "dataset_ref", "dataset_id"]);
  for (const listKey of ["dataset_row_tags", "dataset_row_names"] as const) {
    const val = copy[listKey];
    if (val === null) {
      delete copy[listKey];
    } else if (Array.isArray(val)) {
      const cleaned = val
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
      if (cleaned.length > 0) {
        copy[listKey] = cleaned;
      } else {
        delete copy[listKey];
      }
    }
  }
  if (copy.format === undefined) {
    copy.format = API_V2_YAML_FORMAT;
  }
  if (Array.isArray(copy.steps)) {
    copy.steps = copy.steps.map(normalizeLlmStepShape);
  }
  if (isPlainRecord(copy.data_driven) && Array.isArray(copy.data_driven.cases)) {
    const cases = copy.data_driven.cases.map((c) => {
      if (!isPlainRecord(c)) return c;
      const caseCopy = { ...c };
      omitEmptyOptionalStrings(caseCopy, ["id"]);
      return caseCopy;
    });
    copy.data_driven = { ...copy.data_driven, cases };
  }
  return copy;
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const loc = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${loc}${issue.message}`;
    })
    .join("; ");
}

function createApiV2Model(
  modelSettings: EffectiveModelSettings,
  effort: EffectiveModelSettings["stage1ReasoningEffort"],
  maxTokens: number,
  modelFactory?: typeof createChatModel,
): BaseChatModel {
  let apiKey: string;
  if (modelFactory) {
    try {
      apiKey = resolveModelApiKey(modelSettings.model).apiKey;
    } catch {
      apiKey = "injected-model-factory";
    }
  } else {
    apiKey = resolveModelApiKey(modelSettings.model).apiKey;
  }

  const factory = modelFactory ?? createChatModel;
  return factory({
    apiKey,
    model: modelSettings.model,
    reasoningEffort: effort,
    maxTokens,
    timeout: LLM_INVOKE_TIMEOUT_MS,
    streaming: false,
    maxRetries: 1,
  });
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (isPlainRecord(part) && "text" in part) {
          return String(part.text ?? "");
        }
        return "";
      })
      .join("");
  }
  return String(content ?? "");
}

function addUsageFromResponse(acc: AiUsageSummary, response: unknown): void {
  acc.calls += 1;
  if (!isPlainRecord(response)) return;

  const usageMeta = isPlainRecord(response.usage_metadata)
    ? response.usage_metadata
    : null;
  if (usageMeta) {
    const inputTokens = Number(usageMeta.input_tokens ?? 0) || 0;
    const outputTokens = Number(usageMeta.output_tokens ?? 0) || 0;
    const totalTokens =
      Number(usageMeta.total_tokens ?? inputTokens + outputTokens) || 0;
    acc.inputTokens += inputTokens;
    acc.outputTokens += outputTokens;
    acc.totalTokens += totalTokens;
    return;
  }

  const responseMeta = isPlainRecord(response.response_metadata)
    ? response.response_metadata
    : null;
  const tokenUsage = responseMeta && isPlainRecord(responseMeta.tokenUsage)
    ? responseMeta.tokenUsage
    : responseMeta && isPlainRecord(responseMeta.usage)
      ? responseMeta.usage
      : null;
  if (tokenUsage) {
    const inputTokens =
      Number(tokenUsage.promptTokens ?? tokenUsage.input_tokens ?? tokenUsage.prompt_tokens ?? 0) ||
      0;
    const outputTokens =
      Number(
        tokenUsage.completionTokens ??
          tokenUsage.output_tokens ??
          tokenUsage.completion_tokens ??
          0,
      ) || 0;
    const totalTokens =
      Number(tokenUsage.totalTokens ?? tokenUsage.total_tokens ?? inputTokens + outputTokens) ||
      0;
    acc.inputTokens += inputTokens;
    acc.outputTokens += outputTokens;
    acc.totalTokens += totalTokens;
  }
}

function findBalancedJsonSlice(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function extractJsonFromLlmText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("LLM 返回空内容，无法解析 JSON");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Try fenced code blocks next.
  }

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null = fenceRegex.exec(trimmed);
  while (match !== null) {
    const candidate = match[1]?.trim();
    if (candidate) {
      try {
        return JSON.parse(candidate);
      } catch {
        // Continue checking other fenced blocks.
      }
    }
    match = fenceRegex.exec(trimmed);
  }

  const sliced = findBalancedJsonSlice(trimmed);
  if (sliced) {
    try {
      return JSON.parse(sliced);
    } catch {
      // Fall through to explicit error.
    }
  }

  const preview = trimmed.length > 200 ? `${trimmed.slice(0, 200)}...` : trimmed;
  throw new Error(`LLM 输出不是合法 JSON，无法提取结构化结果：${preview}`);
}

function normalizePathKey(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length > 1) {
    return trimmed.replace(/\/+$/, "");
  }
  return trimmed;
}

function makeEndpointDedupeKey(method: string, path: string): string {
  return `${method.trim().toUpperCase()} ${normalizePathKey(path)}`;
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  let failed = false;

  async function next(): Promise<void> {
    while (!failed && cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  const workerCount = Math.min(concurrency, Math.max(1, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => next()));
  return results;
}

function validateRequestStepsHaveAssertions(
  steps: readonly ApiStepV2[],
  contextLabel: string,
): void {
  for (const step of steps) {
    if (step.kind === "request") {
      const hasStatus = step.expected_status !== undefined;
      const hasAssertions = Array.isArray(step.assertions) && step.assertions.length > 0;
      if (!hasStatus && !hasAssertions) {
        throw new Error(
          `${contextLabel} 的请求步骤 "${step.name}" 缺少断言：必须提供 expected_status 或非空 assertions`,
        );
      }
    } else if (step.kind === "if") {
      validateRequestStepsHaveAssertions(step.then, contextLabel);
      if (step.else) {
        validateRequestStepsHaveAssertions(step.else, contextLabel);
      }
    } else if (step.kind === "foreach") {
      validateRequestStepsHaveAssertions(step.steps, contextLabel);
    }
  }
}

function countRequestSteps(steps: readonly ApiStepV2[]): number {
  let count = 0;
  for (const step of steps) {
    if (step.kind === "request") {
      count += 1;
    } else if (step.kind === "if") {
      count += countRequestSteps(step.then);
      if (step.else) count += countRequestSteps(step.else);
    } else if (step.kind === "foreach") {
      count += countRequestSteps(step.steps);
    }
  }
  return count;
}

function validateComponentReferencesExist(
  doc: ApiScenarioDocumentV2,
  components: ReadonlyArray<{ lineageId: string; name: string }> | undefined,
  contextLabel: string,
): void {
  const allowed = components ?? [];
  const allowedNames = new Set(allowed.map((c) => c.name.trim()));
  const allowedLineageIds = new Set(allowed.map((c) => c.lineageId.trim()));
  const allowedListHint =
    allowed.length > 0
      ? allowed.map((c) => c.name).join("、")
      : "无（当前项目没有任何已创建的公共组件，严禁使用 kind: include / setup_refs / teardown_refs，请全部改用 kind: request 调用 API 库真实接口！）";

  const checkRef = (ref: string, lineageId: string | undefined, where: string) => {
    const refTrim = ref.trim();
    const linTrim = lineageId?.trim() ?? "";
    const matched =
      (linTrim && allowedLineageIds.has(linTrim)) ||
      (refTrim && (allowedNames.has(refTrim) || allowedLineageIds.has(refTrim)));
    if (!matched) {
      throw new Error(
        `${contextLabel} 的 ${where} 引用了不存在的公共组件 "${refTrim || linTrim}"。可用组件：${allowedListHint}`,
      );
    }
  };

  for (const ref of doc.setup_refs ?? []) {
    checkRef(ref, undefined, "setup_refs");
  }
  for (const ref of doc.teardown_refs ?? []) {
    checkRef(ref, undefined, "teardown_refs");
  }

  const walk = (steps: readonly ApiStepV2[]) => {
    for (const step of steps) {
      if (step.kind === "include") {
        checkRef(step.component_ref, step.component_lineage_id, `步骤 "${step.name}" (kind: include)`);
      } else if (step.kind === "if") {
        walk(step.then);
        if (step.else) walk(step.else);
      } else if (step.kind === "foreach") {
        walk(step.steps);
      }
    }
  };
  walk(doc.steps);

  if (allowed.length === 0 && countRequestSteps(doc.steps) === 0) {
    throw new Error(
      `${contextLabel} 未包含任何可执行 HTTP 请求步骤（kind: "request"），请直接绑定 API 库接口编写具体 HTTP 请求与断言。`,
    );
  }
}

function validateScenarioNoPersistedSecrets(
  doc: ApiScenarioDocumentV2,
  contextLabel: string,
): void {
  assertScenarioNoPersistedSecrets(doc, contextLabel);
}

function resolveDocumentEndpointAndDatasetRefs(
  doc: ApiScenarioDocumentV2,
  endpoints: readonly ApiV2PromptEndpointSummary[],
  datasets: ReadonlyArray<{ id: string; name: string }>,
): {
  referencedEndpointIds: string[];
  referencedDatasetIds: string[];
  unanchoredPaths: string[];
} {
  const endpointById = new Map(endpoints.map((ep) => [ep.id, ep]));
  const referencedEndpointIds = new Set<string>();
  const unanchoredPaths = new Set<string>();

  const matchByMethodAndPath = (
    method: string,
    reqPath: string,
  ): ApiV2PromptEndpointSummary | undefined => {
    const normalizedMethod = method.trim().toUpperCase();
    const trimmedPath = reqPath.trim();
    const normalizedPath = normalizePathKey(trimmedPath);

    const exact = endpoints.find(
      (ep) =>
        ep.method.toUpperCase() === normalizedMethod &&
        normalizePathKey(ep.path) === normalizedPath,
    );
    if (exact) return exact;

    return endpoints.find(
      (ep) =>
        ep.method.toUpperCase() === normalizedMethod &&
        matchEndpointPathTemplate(ep.path, trimmedPath),
    );
  };

  const resolveEndpointRef = (ref: string): ApiV2PromptEndpointSummary | undefined => {
    const trimmed = ref.trim();
    const byId = endpointById.get(trimmed);
    if (byId) return byId;

    const methodPathMatch = /^([A-Za-z]+)\s+(\/.*)$/.exec(trimmed);
    if (methodPathMatch) {
      return matchByMethodAndPath(methodPathMatch[1], methodPathMatch[2]);
    }

    return endpoints.find((ep) => ep.name === trimmed);
  };

  const visitSteps = (steps: readonly ApiStepV2[]): void => {
    for (const step of steps) {
      if (step.kind === "request") {
        let matched: ApiV2PromptEndpointSummary | undefined;

        if (step.endpoint_id?.trim()) {
          matched = endpointById.get(step.endpoint_id.trim());
        }
        if (!matched && step.endpoint_ref?.trim()) {
          matched = resolveEndpointRef(step.endpoint_ref);
        }
        if (!matched && step.request?.method && step.request?.path) {
          matched = matchByMethodAndPath(step.request.method, step.request.path);
        }

        if (matched) {
          referencedEndpointIds.add(matched.id);
          if (step.request?.path?.trim() || step.request?.method) {
            const overrideMethod = (step.request.method ?? matched.method).toUpperCase();
            const overridePath = step.request.path?.trim() || matched.path;
            const matchesMatched =
              overrideMethod === matched.method.toUpperCase() &&
              (normalizePathKey(matched.path) === normalizePathKey(overridePath) ||
                matchEndpointPathTemplate(matched.path, overridePath));
            if (!matchesMatched) {
              const other = matchByMethodAndPath(overrideMethod, overridePath);
              if (other) {
                referencedEndpointIds.add(other.id);
              } else {
                unanchoredPaths.add(`${overrideMethod} ${overridePath}`);
              }
            }
          }
        } else {
          if (step.request?.method && step.request?.path) {
            unanchoredPaths.add(
              `${step.request.method.toUpperCase()} ${step.request.path.trim()}`,
            );
          } else if (step.endpoint_ref?.trim()) {
            unanchoredPaths.add(step.endpoint_ref.trim());
          } else if (step.endpoint_id?.trim()) {
            unanchoredPaths.add(step.endpoint_id.trim());
          }
        }
      } else if (step.kind === "if") {
        visitSteps(step.then);
        if (step.else) visitSteps(step.else);
      } else if (step.kind === "foreach") {
        visitSteps(step.steps);
      }
    }
  };

  visitSteps(doc.steps);

  const extracted = extractScenarioReferences(doc);
  const datasetById = new Map(datasets.map((ds) => [ds.id, ds]));
  const datasetByName = new Map(datasets.map((ds) => [ds.name, ds]));
  const referencedDatasetIds = new Set<string>();

  for (const id of extracted.datasetIds) {
    const ds = datasetById.get(id);
    if (ds) referencedDatasetIds.add(ds.id);
  }
  for (const ref of extracted.datasetRefs) {
    const ds = datasetById.get(ref) ?? datasetByName.get(ref);
    if (ds) referencedDatasetIds.add(ds.id);
  }

  return {
    referencedEndpointIds: Array.from(referencedEndpointIds).sort(),
    referencedDatasetIds: Array.from(referencedDatasetIds).sort(),
    unanchoredPaths: Array.from(unanchoredPaths).sort(),
  };
}

function stripSensitiveKeysDeep(value: unknown, seen = new Set<object>()): unknown {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveKeysDeep(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) continue;
    out[key] = stripSensitiveKeysDeep(child, seen);
  }
  return out;
}

function sanitizeAndValidateSuggestedDatasets(
  rawDatasets: unknown,
  existingDatasetNames: ReadonlySet<string>,
): ApiDatasetInput[] {
  if (rawDatasets === undefined || rawDatasets === null) return [];
  if (!Array.isArray(rawDatasets)) {
    throw new Error("suggested_datasets 必须是数组");
  }

  const result: ApiDatasetInput[] = [];
  for (let i = 0; i < rawDatasets.length; i += 1) {
    const rawItem = rawDatasets[i];
    if (!isPlainRecord(rawItem)) {
      throw new Error(`suggested_datasets[${i}] 必须是对象`);
    }

    const rawColumns = Array.isArray(rawItem.columns)
      ? rawItem.columns.filter(
          (col) =>
            isPlainRecord(col) &&
            typeof col.name === "string" &&
            !isSensitiveKey(col.name),
        )
      : undefined;

    const rawRows = Array.isArray(rawItem.rows) ? rawItem.rows : [];
    const cleanedRows = rawRows
      .map((row) => {
        if (!isPlainRecord(row)) return row;
        const origVars = isPlainRecord(row.variables) ? row.variables : {};
        const hadVars = Object.keys(origVars).length > 0;
        const strippedVars = stripSensitiveKeysDeep(origVars) as Record<string, unknown>;
        if (hadVars && Object.keys(strippedVars).length === 0) {
          return null;
        }
        return {
          ...row,
          variables: strippedVars,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);

    if (cleanedRows.length === 0 && rawRows.length > 0) {
      // Every row contained only sensitive keys; drop the suggested dataset safely.
      continue;
    }

    const parsed = ApiDatasetInputSchema.safeParse({
      ...rawItem,
      ...(rawColumns !== undefined ? { columns: rawColumns } : {}),
      rows: cleanedRows,
    });
    if (!parsed.success) {
      throw new Error(
        `suggested_datasets[${i}] 校验失败：${formatZodIssues(parsed.error)}`,
      );
    }

    for (const row of parsed.data.rows) {
      assertNoSensitiveKeys(
        row.variables,
        `建议数据集 "${parsed.data.name}" 行 "${row.name}"`,
      );
    }

    if (existingDatasetNames.has(parsed.data.name)) {
      continue;
    }
    result.push(parsed.data);
  }

  return result;
}

function sanitizeFailedRunForPrompt(
  failedRun: RepairApiScenarioInput["failedRun"],
): Record<string, unknown> {
  const sanitizeValue = (value: unknown, keyHint: string, depth: number): unknown => {
    if (keyHint && isSensitiveKey(keyHint) && value !== null && value !== undefined) {
      return REDACTED_PLACEHOLDER;
    }
    if (value === null || value === undefined) return value;
    if (depth > 8) return "[TRUNCATED]";

    if (typeof value === "string") {
      const safeText =
        keyHint === "responseBodyPreview" || keyHint === "requestBody"
          ? redactSensitiveTextOrJson(value)
          : redactSensitiveText(value);
      if (
        keyHint === "responseBodyPreview" &&
        safeText.length > MAX_RESPONSE_PREVIEW_IN_PROMPT
      ) {
        return `${safeText.slice(0, MAX_RESPONSE_PREVIEW_IN_PROMPT)}...(truncated)`;
      }
      return safeText;
    }

    if (typeof value !== "object") {
      return value;
    }

    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, "", depth + 1));
    }

    const record = value as Record<string, unknown>;
    if (
      keyHint === "requestHeaders" ||
      keyHint === "responseHeaders" ||
      keyHint === "headers"
    ) {
      const stringHeaders: Record<string, string> = {};
      for (const [hKey, hVal] of Object.entries(record)) {
        stringHeaders[hKey] = typeof hVal === "string" ? hVal : String(hVal ?? "");
      }
      return redactHeaders(stringHeaders);
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = sanitizeValue(v, k, depth + 1);
    }
    return out;
  };

  return {
    status: failedRun.status,
    targetBaseUrl: redactSensitiveText(failedRun.targetBaseUrl),
    ...(failedRun.error ? { error: redactSensitiveText(failedRun.error) } : {}),
    items: sanitizeValue(failedRun.items, "items", 0),
  };
}

// ============================================================================
// 1. discoverApiEndpointsWithAi
// ============================================================================

const DiscoverEndpointsEnvelopeSchema = z.object({
  endpoints: z.array(z.unknown()),
});

async function discoverApiEndpointsWithAiImpl(
  input: DiscoverApiEndpointsInput,
): Promise<DiscoverApiEndpointsResult> {
  if (!input.baselineSummary?.trim() && input.contractSnippets.length === 0) {
    throw new Error("缺少需求基线摘要或契约文档片段，无法执行 AI 接口发现");
  }

  const observability = currentPhoenixTraceReference() ?? null;
  const promptVersion = API_V2_PROMPT_VERSIONS.discoverEndpoints;
  const promptSha256 = computeApiV2PromptSha256("discoverEndpoints");
  const usage: AiUsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  };

  const model = createApiV2Model(
    input.modelSettings,
    input.modelSettings.stage1ReasoningEffort,
    16_000,
    input.modelFactory,
  );

  const existingKeys = new Set(
    input.existingEndpoints.map((ep) => makeEndpointDedupeKey(ep.method, ep.path)),
  );

  const baseUserPrompt = [
    `项目 ID：${input.projectId}`,
    input.baselineSummary?.trim()
      ? `\n=== 需求基线摘要 ===\n${input.baselineSummary.trim()}`
      : "",
    `\n=== 已存在的接口列表（请跳过以下 method + path）===\n${JSON.stringify(input.existingEndpoints, null, 2)}`,
    `\n=== 接口契约与文档片段（共 ${input.contractSnippets.length} 份）===\n${input.contractSnippets
      .map((snippet, index) => `--- 片段 ${index + 1}: ${snippet.title} ---\n${snippet.content}`)
      .join("\n\n")}`,
    `\n请提取尚未收录的新接口，并严格以 JSON 格式输出 { "endpoints": [...] }。`,
  ]
    .filter(Boolean)
    .join("\n");

  const maxAttempts = MAX_VALIDATION_RETRIES + 1;
  let correction = "";
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await model.invoke(
      [
        new SystemMessage(SYSTEM_PROMPTS.discoverEndpoints),
        new HumanMessage(`${baseUserPrompt}${correction}`),
      ],
      { signal: AbortSignal.timeout(LLM_INVOKE_TIMEOUT_MS) },
    );
    addUsageFromResponse(usage, response);

    try {
      const rawText = extractMessageText(response.content);
      const parsedJson = extractJsonFromLlmText(rawText);
      const envelope = DiscoverEndpointsEnvelopeSchema.safeParse(parsedJson);
      if (!envelope.success) {
        throw new Error(
          `顶层 JSON 结构必须为 { "endpoints": [...] }：${formatZodIssues(envelope.error)}`,
        );
      }

      const validatedEndpoints: ApiEndpointInput[] = [];
      const seenKeys = new Set<string>();

      for (let idx = 0; idx < envelope.data.endpoints.length; idx += 1) {
        const rawEp = envelope.data.endpoints[idx];
        if (!isPlainRecord(rawEp)) {
          throw new Error(`endpoints[${idx}] 必须是对象`);
        }

        const normalizedCandidate: Record<string, unknown> = {
          ...rawEp,
          ...(typeof rawEp.method === "string"
            ? { method: rawEp.method.trim().toUpperCase() }
            : {}),
          ...(typeof rawEp.path === "string" ? { path: rawEp.path.trim() } : {}),
          sourceKind: "ai_discovered",
          anchored: false,
        };

        const parsedEp = ApiEndpointInputSchema.safeParse(normalizedCandidate);
        if (!parsedEp.success) {
          throw new Error(
            `endpoints[${idx}] 校验失败：${formatZodIssues(parsedEp.error)}`,
          );
        }

        const ep = parsedEp.data;
        if (ep.defaultHeaders && Object.keys(ep.defaultHeaders).length > 0) {
          assertNoSensitiveKeys(ep.defaultHeaders, `发现接口 "${ep.name}" 默认请求头`);
        }
        if (ep.defaultQuery && Object.keys(ep.defaultQuery).length > 0) {
          assertNoSensitiveKeys(ep.defaultQuery, `发现接口 "${ep.name}" 默认查询参数`);
        }
        if (ep.defaultBody !== null && typeof ep.defaultBody === "object") {
          const bodyContainer = Array.isArray(ep.defaultBody)
            ? { body: ep.defaultBody }
            : (ep.defaultBody as Record<string, unknown>);
          if (Object.keys(bodyContainer).length > 0) {
            assertNoSensitiveKeys(bodyContainer, `发现接口 "${ep.name}" 默认请求体`);
          }
        }

        const dedupeKey = makeEndpointDedupeKey(ep.method, ep.path);
        if (existingKeys.has(dedupeKey) || seenKeys.has(dedupeKey)) {
          continue;
        }
        seenKeys.add(dedupeKey);
        validatedEndpoints.push(ep);
      }

      return {
        endpoints: validatedEndpoints,
        usage,
        observability,
        promptVersion,
        promptSha256,
      };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        const detail = error instanceof Error ? error.message : String(error);
        correction = `\n\n=== 上次输出校验失败（第 ${attempt} 次）===\n错误：${detail}\n请修复上述问题并仅输出合法的严格 JSON 对象 { "endpoints": [...] }，严禁包含敏感凭据或非法路径。`;
      }
    }
  }

  const finalDetail =
    lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `AI 接口发现重试 ${MAX_VALIDATION_RETRIES} 次后仍校验失败：${finalDetail}`,
    { cause: lastError },
  );
}

export const discoverApiEndpointsWithAi = traceAgent(
  discoverApiEndpointsWithAiImpl,
  {
    name: "testmesh.api_testing_v2.discover_endpoints",
    processInput: (input: DiscoverApiEndpointsInput) => ({
      "testmesh.stage": "api-v2-discover-endpoints",
      "testmesh.project.id": input.projectId,
      "testmesh.model": input.modelSettings.model,
      "testmesh.prompt.version": API_V2_PROMPT_VERSIONS.discoverEndpoints,
      "testmesh.contract_snippet.count": input.contractSnippets.length,
    }),
    processOutput: (output: DiscoverApiEndpointsResult) => ({
      "testmesh.endpoint.discovered_count": output.endpoints.length,
      "testmesh.prompt.version": output.promptVersion,
      "testmesh.prompt.package_sha256": output.promptSha256,
      "llm.token_count.total": output.usage.totalTokens,
    }),
  },
);

// ============================================================================
// 2. generateApiScenariosFromSuiteV2
// ============================================================================

const GenerateScenariosEnvelopeSchema = z.object({
  scenarios: z.array(z.unknown()),
  suggested_datasets: z.unknown().optional(),
  suggestedDatasets: z.unknown().optional(),
});

function extractScenarioCandidateEntry(
  rawEntry: unknown,
  index: number,
): { testCaseId: string; module?: string; rawDocument: unknown } {
  if (!isPlainRecord(rawEntry)) {
    throw new Error(`scenarios[${index}] 必须是对象`);
  }

  const rawTestCaseId =
    typeof rawEntry.testCaseId === "string"
      ? rawEntry.testCaseId.trim()
      : typeof rawEntry.test_case_id === "string"
        ? rawEntry.test_case_id.trim()
        : "";
  if (!rawTestCaseId) {
    throw new Error(`scenarios[${index}] 缺少有效的 testCaseId`);
  }

  const moduleName =
    typeof rawEntry.module === "string" && rawEntry.module.trim()
      ? rawEntry.module.trim()
      : undefined;

  if (rawEntry.document !== undefined) {
    return {
      testCaseId: rawTestCaseId,
      module: moduleName,
      rawDocument: rawEntry.document,
    };
  }

  // Also accept flat envelope where scenario document fields sit alongside testCaseId/module.
  const rest: Record<string, unknown> = { ...rawEntry };
  delete rest.testCaseId;
  delete rest.test_case_id;
  delete rest.module;
  return {
    testCaseId: rawTestCaseId,
    module: moduleName,
    rawDocument: rest,
  };
}

async function generateApiScenariosFromSuiteV2Impl(
  input: GenerateApiScenariosFromSuiteInput,
): Promise<GenerateApiScenariosFromSuiteResult> {
  if (input.testCases.length === 0) {
    throw new Error("至少需要选择 1 条已批准测试用例才能生成 API 自动化场景");
  }

  const observability = currentPhoenixTraceReference() ?? null;
  const promptVersion = API_V2_PROMPT_VERSIONS.generateScenarios;
  const promptSha256 = computeApiV2PromptSha256("generateScenarios");
  const usage: AiUsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  };

  const batches: Array<{ batchIndex: number; testCases: TestCaseV2[] }> = [];
  for (let i = 0; i < input.testCases.length; i += MAX_SCENARIO_BATCH_SIZE) {
    batches.push({
      batchIndex: batches.length + 1,
      testCases: input.testCases.slice(i, i + MAX_SCENARIO_BATCH_SIZE),
    });
  }

  const existingDatasetNames = new Set(input.datasets.map((ds) => ds.name));
  const totalCases = input.testCases.length;
  let completedCases = 0;

  await input.onProgress?.({
    completed: 0,
    total: totalCases,
    message: `正在并行生成 ${batches.length} 批 API 场景（共 ${totalCases} 条测试用例）...`,
  });

  const compactEndpoints = input.endpoints.map((ep) => ({
    id: ep.id,
    ref: `${ep.method.toUpperCase()} ${ep.path}`,
    method: ep.method.toUpperCase(),
    path: ep.path,
    name: ep.name,
    module: ep.module,
    ...(ep.summary ? { summary: ep.summary } : {}),
    ...(ep.requestSchema !== undefined ? { requestSchema: ep.requestSchema } : {}),
    ...(ep.responseSchemas && Object.keys(ep.responseSchemas).length > 0
      ? { responseSchemas: ep.responseSchemas }
      : {}),
    ...(ep.defaultBody !== undefined && ep.defaultBody !== null
      ? { defaultBody: ep.defaultBody }
      : {}),
  }));

  const compactDatasets = input.datasets.map((ds) => ({
    id: ds.id,
    name: ds.name,
    module: ds.module,
    columns: ds.columns,
    ...(ds.rows && ds.rows.length > 0
      ? {
          rows: ds.rows.slice(0, 30).map((r) => ({
            name: r.name,
            tags: r.tags,
            variables: r.variables,
          })),
        }
      : {}),
    ...(ds.sampleRow ? { sampleRow: ds.sampleRow } : {}),
  }));

  const compactComponents = (input.components ?? []).map((comp) => ({
    lineageId: comp.lineageId,
    name: comp.name,
    description: comp.description,
  }));

  const batchResults = await runWithConcurrency(
    batches,
    MAX_SCENARIO_BATCH_CONCURRENCY,
    async (batch) => {
      const model = createApiV2Model(
        input.modelSettings,
        input.modelSettings.stage2ReasoningEffort,
        28_000,
        input.modelFactory,
      );

      const expectedIds = batch.testCases.map((tc) => tc.id);
      const baseUserPrompt = [
        `项目 ID：${input.projectId}`,
        `已批准用例集 ID：${input.approvedSuiteId}`,
        `本批编号：第 ${batch.batchIndex} / ${batches.length} 批（共 ${batch.testCases.length} 条用例，必须 1-to-1 全部覆盖：${expectedIds.join("、")}）`,
        `\n=== 可用 API 接口库（共 ${compactEndpoints.length} 个接口）===\n${JSON.stringify(compactEndpoints, null, 2)}`,
        `\n=== 可用数据集（共 ${compactDatasets.length} 个）===\n${JSON.stringify(compactDatasets, null, 2)}`,
        compactComponents.length > 0
          ? `\n=== 可复用业务组件（共 ${compactComponents.length} 个）===\n${JSON.stringify(compactComponents, null, 2)}`
          : "",
        `\n=== 本批待转换测试用例（TestCaseV2）===\n${JSON.stringify(batch.testCases, null, 2)}`,
        `\n请严格输出 JSON 对象 { "scenarios": [...], "suggested_datasets": [...] }，确保每一条 testCaseId 均生成合法的 ${API_V2_YAML_FORMAT} 场景。`,
      ]
        .filter(Boolean)
        .join("\n");

      const maxAttempts = MAX_VALIDATION_RETRIES + 1;
      let correction = "";
      let lastError: unknown;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const response = await model.invoke(
          [
            new SystemMessage(SYSTEM_PROMPTS.generateScenarios),
            new HumanMessage(`${baseUserPrompt}${correction}`),
          ],
          { signal: AbortSignal.timeout(LLM_INVOKE_TIMEOUT_MS) },
        );
        addUsageFromResponse(usage, response);

        try {
          const rawText = extractMessageText(response.content);
          const parsedJson = extractJsonFromLlmText(rawText);
          const envelope = GenerateScenariosEnvelopeSchema.safeParse(parsedJson);
          if (!envelope.success) {
            throw new Error(
              `批次 ${batch.batchIndex} 顶层 JSON 结构必须为 { "scenarios": [...] }：${formatZodIssues(envelope.error)}`,
            );
          }

          const byTestCaseId = new Map<
            string,
            { module?: string; rawDocument: unknown }
          >();
          for (let idx = 0; idx < envelope.data.scenarios.length; idx += 1) {
            const entry = extractScenarioCandidateEntry(
              envelope.data.scenarios[idx],
              idx,
            );
            if (!byTestCaseId.has(entry.testCaseId)) {
              byTestCaseId.set(entry.testCaseId, {
                module: entry.module,
                rawDocument: entry.rawDocument,
              });
            }
          }

          const missingIds = expectedIds.filter((id) => !byTestCaseId.has(id));
          if (missingIds.length > 0) {
            throw new Error(
              `批次 ${batch.batchIndex} 遗漏了 ${missingIds.length} 条请求的测试用例：${missingIds.join("、")}（禁止静默丢弃）`,
            );
          }

          const generatedBatch: GeneratedApiScenarioItem[] = [];
          for (const testCase of batch.testCases) {
            const candidate = byTestCaseId.get(testCase.id)!;
            const normalizedCandidate = normalizeLlmScenarioDocumentShape(
              candidate.rawDocument,
            );
            const parsedDoc = ApiScenarioDocumentV2Schema.safeParse(
              normalizedCandidate,
            );
            if (!parsedDoc.success) {
              throw new Error(
                `测试用例 ${testCase.id} 生成的场景文档校验失败：${formatZodIssues(parsedDoc.error)}`,
              );
            }

            const doc = parsedDoc.data;
            validateComponentReferencesExist(
              doc,
              input.components,
              `测试用例 ${testCase.id}`,
            );
            validateRequestStepsHaveAssertions(doc.steps, `测试用例 ${testCase.id}`);
            validateScenarioNoPersistedSecrets(doc, `测试用例 ${testCase.id}`);

            const refs = resolveDocumentEndpointAndDatasetRefs(
              doc,
              input.endpoints,
              input.datasets,
            );
            const yamlContent = serializeScenarioYamlV2(doc);

            generatedBatch.push({
              testCaseId: testCase.id,
              module: candidate.module || testCase.module || "default",
              document: doc,
              yamlContent,
              unanchoredPaths: refs.unanchoredPaths,
              referencedEndpointIds: refs.referencedEndpointIds,
              referencedDatasetIds: refs.referencedDatasetIds,
            });
          }

          const rawSuggested =
            envelope.data.suggested_datasets ?? envelope.data.suggestedDatasets;
          const suggestedBatch = sanitizeAndValidateSuggestedDatasets(
            rawSuggested,
            existingDatasetNames,
          );

          completedCases += batch.testCases.length;
          await input.onProgress?.({
            completed: completedCases,
            total: totalCases,
            message: `已完成 ${completedCases} / ${totalCases} 条测试用例的 API 场景生成与校验...`,
          });

          return {
            generated: generatedBatch,
            suggestedDatasets: suggestedBatch,
          };
        } catch (error) {
          lastError = error;
          if (attempt < maxAttempts) {
            const detail = error instanceof Error ? error.message : String(error);
            correction = `\n\n=== 上次输出未通过确定性门禁（第 ${attempt} 次）===\n错误：${detail}\n修复提醒：1) 严禁捏造不存在的 kind: "include" / component_ref，若无可用公共组件请全部写为真实 kind: "request" 步骤调用 API 库接口；2) 不使用数据集时请省略 dataset_ref（不要传 ""）；3) JSON 请求体必须放 request.json（不要把对象放 request.body）；4) assertions[].type 只能是 "status"|"jsonpath"|"regex"|"header"|"body"|"duration"|"json_schema"。\n请修复上述错误，确保覆盖本批全部测试用例（${expectedIds.join("、")}）、严格满足 ${API_V2_YAML_FORMAT} Schema、所有路径为相对路径、所有请求步骤含断言且不含硬编码敏感凭据，重新输出完整 JSON。`;
          }
        }
      }

      const finalDetail =
        lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(
        `批次 ${batch.batchIndex}（用例 ${expectedIds.join("、")}）重试 ${MAX_VALIDATION_RETRIES} 次后仍生成失败：${finalDetail}`,
        { cause: lastError },
      );
    },
  );

  const generated = batchResults.flatMap((batch) => batch.generated);
  const seenSuggestedNames = new Set<string>(existingDatasetNames);
  const suggestedDatasets: ApiDatasetInput[] = [];
  for (const batch of batchResults) {
    for (const ds of batch.suggestedDatasets) {
      if (seenSuggestedNames.has(ds.name)) continue;
      seenSuggestedNames.add(ds.name);
      suggestedDatasets.push(ds);
    }
  }

  return {
    generated,
    suggestedDatasets,
    usage,
    observability,
    promptVersion,
    promptSha256,
  };
}

export const generateApiScenariosFromSuiteV2 = traceAgent(
  generateApiScenariosFromSuiteV2Impl,
  {
    name: "testmesh.api_testing_v2.generate_scenarios",
    processInput: (input: GenerateApiScenariosFromSuiteInput) => ({
      "testmesh.stage": "api-v2-generate-scenarios",
      "testmesh.project.id": input.projectId,
      "testmesh.approved_suite.id": input.approvedSuiteId,
      "testmesh.model": input.modelSettings.model,
      "testmesh.test_case.count": input.testCases.length,
      "testmesh.prompt.version": API_V2_PROMPT_VERSIONS.generateScenarios,
    }),
    processOutput: (output: GenerateApiScenariosFromSuiteResult) => ({
      "testmesh.scenario.generated_count": output.generated.length,
      "testmesh.dataset.suggested_count": output.suggestedDatasets.length,
      "testmesh.prompt.version": output.promptVersion,
      "testmesh.prompt.package_sha256": output.promptSha256,
      "llm.token_count.total": output.usage.totalTokens,
    }),
  },
);

// ============================================================================
// 3. repairApiScenarioWithAi
// ============================================================================

const RepairScenarioEnvelopeSchema = z.object({
  document: z.unknown(),
  changeSummary: z.string().trim().min(1).optional(),
  change_summary: z.string().trim().min(1).optional(),
});

async function repairApiScenarioWithAiImpl(
  input: RepairApiScenarioInput,
): Promise<RepairApiScenarioResult> {
  const observability = currentPhoenixTraceReference() ?? null;
  const promptVersion = API_V2_PROMPT_VERSIONS.repairScenario;
  const promptSha256 = computeApiV2PromptSha256("repairScenario");
  const usage: AiUsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  };

  const model = createApiV2Model(
    input.modelSettings,
    input.modelSettings.stage1ReasoningEffort,
    16_000,
    input.modelFactory,
  );

  const sanitizedFailedRun = sanitizeFailedRunForPrompt(input.failedRun);

  const baseUserPrompt = [
    `项目 ID：${input.projectId}`,
    `场景 ID：${input.scenario.id}（名称：${input.scenario.name}，模块：${input.scenario.module}）`,
    input.userHint?.trim() ? `\n=== 用户修复提示 ===\n${input.userHint.trim()}` : "",
    `\n=== 当前场景 YAML ===\n${input.scenario.yamlContent}`,
    `\n=== 失败运行证据（敏感请求头已脱敏）===\n${JSON.stringify(sanitizedFailedRun, null, 2)}`,
    `\n=== 最新 API 接口库定义（共 ${input.endpoints.length} 个接口）===\n${JSON.stringify(input.endpoints, null, 2)}`,
    input.datasets.length > 0
      ? `\n=== 可用数据集结构 ===\n${JSON.stringify(input.datasets, null, 2)}`
      : "",
    `\n请分析失败原因并严格输出 JSON 对象 { "document": {...}, "changeSummary": "..." }。`,
  ]
    .filter(Boolean)
    .join("\n");

  const maxAttempts = MAX_VALIDATION_RETRIES + 1;
  let correction = "";
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await model.invoke(
      [
        new SystemMessage(SYSTEM_PROMPTS.repairScenario),
        new HumanMessage(`${baseUserPrompt}${correction}`),
      ],
      { signal: AbortSignal.timeout(LLM_INVOKE_TIMEOUT_MS) },
    );
    addUsageFromResponse(usage, response);

    try {
      const rawText = extractMessageText(response.content);
      const parsedJson = extractJsonFromLlmText(rawText);
      const envelope = RepairScenarioEnvelopeSchema.safeParse(parsedJson);
      if (!envelope.success) {
        throw new Error(
          `修复结果顶层 JSON 结构非法：${formatZodIssues(envelope.error)}`,
        );
      }

      const changeSummary = (
        envelope.data.changeSummary ??
        envelope.data.change_summary ??
        ""
      ).trim();
      if (!changeSummary) {
        throw new Error("修复结果缺少非空 changeSummary 说明");
      }

      const parsedDoc = ApiScenarioDocumentV2Schema.safeParse(
        normalizeLlmScenarioDocumentShape(envelope.data.document),
      );
      if (!parsedDoc.success) {
        throw new Error(
          `修复后的场景文档校验失败：${formatZodIssues(parsedDoc.error)}`,
        );
      }

      const document = parsedDoc.data;
      validateRequestStepsHaveAssertions(
        document.steps,
        `修复场景 "${input.scenario.name}"`,
      );
      validateScenarioNoPersistedSecrets(
        document,
        `修复场景 "${input.scenario.name}"`,
      );

      const refs = resolveDocumentEndpointAndDatasetRefs(
        document,
        input.endpoints,
        input.datasets,
      );
      const yamlContent = serializeScenarioYamlV2(document);

      return {
        document,
        yamlContent,
        changeSummary,
        unanchoredPaths: refs.unanchoredPaths,
        usage,
        observability,
        promptVersion,
        promptSha256,
      };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        const detail = error instanceof Error ? error.message : String(error);
        correction = `\n\n=== 上次修复输出未通过校验（第 ${attempt} 次）===\n错误：${detail}\n请修复上述问题并仅输出合法 JSON 对象 { "document": {...}, "changeSummary": "..." }，确保严格符合 ${API_V2_YAML_FORMAT} Schema 且不含硬编码敏感凭据。`;
      }
    }
  }

  const finalDetail =
    lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `AI 场景修复（${input.scenario.id}）重试 ${MAX_VALIDATION_RETRIES} 次后仍校验失败：${finalDetail}`,
    { cause: lastError },
  );
}

export const repairApiScenarioWithAi = traceAgent(repairApiScenarioWithAiImpl, {
  name: "testmesh.api_testing_v2.repair_scenario",
  processInput: (input: RepairApiScenarioInput) => ({
    "testmesh.stage": "api-v2-repair-scenario",
    "testmesh.project.id": input.projectId,
    "testmesh.scenario.id": input.scenario.id,
    "testmesh.model": input.modelSettings.model,
    "testmesh.prompt.version": API_V2_PROMPT_VERSIONS.repairScenario,
  }),
  processOutput: (output: RepairApiScenarioResult) => ({
    "testmesh.scenario.unanchored_count": output.unanchoredPaths.length,
    "testmesh.prompt.version": output.promptVersion,
    "testmesh.prompt.package_sha256": output.promptSha256,
    "llm.token_count.total": output.usage.totalTokens,
  }),
});

// ============================================================================
// 4. generateDatasetsWithAi
// ============================================================================

const NON_EXECUTABLE_DATASET_TAGS = new Set([
  "local_only",
  "fixture_only",
  "probe_only",
  "workflow_only",
  "validator_only",
]);

const USER_HINT_REFUSAL_RE = /不以(?:沙盒)?预置(?:订单|数据)替(?:换|代)|拒绝替换.*预置|不得作为独立\s*HTTP/i;

const GenerateDatasetsEnvelopeSchema = z.object({
  datasets: z.array(z.unknown()).min(1, "datasets 至少需要包含 1 个共享测试数据集"),
});

async function generateDatasetsWithAiImpl(
  input: GenerateDatasetsWithAiInput,
): Promise<GenerateDatasetsWithAiResult> {
  if (input.testCases.length === 0) {
    throw new Error("至少需要提供 1 条已批准测试用例才能执行 AI 智能造数");
  }

  const observability = currentPhoenixTraceReference() ?? null;
  const promptVersion = API_V2_PROMPT_VERSIONS.generateDatasets;
  const promptSha256 = computeApiV2PromptSha256("generateDatasets");
  const usage: AiUsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  };

  const model = createApiV2Model(
    input.modelSettings,
    input.modelSettings.stage1ReasoningEffort,
    16_000,
    input.modelFactory,
  );

  const compactEndpoints = input.endpoints.map((ep) => ({
    id: ep.id,
    ref: `${ep.method.toUpperCase()} ${ep.path}`,
    method: ep.method.toUpperCase(),
    path: ep.path,
    name: ep.name,
    ...(ep.module ? { module: ep.module } : {}),
    ...(ep.summary ? { summary: ep.summary } : {}),
    ...(ep.requestSchema !== undefined ? { requestSchema: ep.requestSchema } : {}),
    ...(ep.defaultBody !== undefined && ep.defaultBody !== null
      ? { defaultBody: ep.defaultBody }
      : {}),
  }));

  const baseUserPrompt = [
    `项目 ID：${input.projectId}`,
    `已批准用例集 ID：${input.approvedSuiteId}`,
    input.userHint?.trim()
      ? `\n=== 用户造数指引（最高优先级，必须严格采用其中的真实环境数据替换用例占位编号） ===\n${input.userHint.trim()}`
      : "",
    `\n=== 可用 API 接口库（共 ${compactEndpoints.length} 个接口）===\n${JSON.stringify(compactEndpoints, null, 2)}`,
    `\n=== 已有数据集列表（共 ${input.existingDatasets.length} 个）===\n${JSON.stringify(input.existingDatasets, null, 2)}`,
    `\n=== 待造数测试用例（TestCaseV2，共 ${input.testCases.length} 条）===\n${JSON.stringify(input.testCases, null, 2)}`,
    `\n请按模块设计可直接驱动上述 HTTP 接口执行的共享测试数据集，严格输出 JSON 对象 { "datasets": [...] }。`,
  ]
    .filter(Boolean)
    .join("\n");

  const maxAttempts = MAX_VALIDATION_RETRIES + 1;
  let correction = "";
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await model.invoke(
      [
        new SystemMessage(SYSTEM_PROMPTS.generateDatasets),
        new HumanMessage(`${baseUserPrompt}${correction}`),
      ],
      { signal: AbortSignal.timeout(LLM_INVOKE_TIMEOUT_MS) },
    );
    addUsageFromResponse(usage, response);

    try {
      const rawText = extractMessageText(response.content);
      const parsedJson = extractJsonFromLlmText(rawText);
      const envelope = GenerateDatasetsEnvelopeSchema.safeParse(parsedJson);
      if (!envelope.success) {
        throw new Error(
          `顶层 JSON 结构必须为 { "datasets": [...] } 且非空：${formatZodIssues(envelope.error)}`,
        );
      }

      const validatedDatasets: ApiDatasetInput[] = [];
      const seenNames = new Set<string>();

      for (let i = 0; i < envelope.data.datasets.length; i += 1) {
        const rawDs = envelope.data.datasets[i];
        if (!isPlainRecord(rawDs)) {
          throw new Error(`datasets[${i}] 必须是对象`);
        }

        const candidate: Record<string, unknown> = { ...rawDs };
        omitEmptyOptionalStrings(candidate, ["module", "description"]);

        const parsed = ApiDatasetInputSchema.safeParse(candidate);
        if (!parsed.success) {
          throw new Error(`datasets[${i}] 校验失败：${formatZodIssues(parsed.error)}`);
        }

        const ds = parsed.data;
        if (ds.rows.length === 0) {
          throw new Error(`datasets[${i}]（"${ds.name}"）的 rows 不能为空，至少包含 1 条数据行`);
        }

        if (ds.columns) {
          for (const col of ds.columns) {
            if (isSensitiveKey(col.name)) {
              throw new Error(
                `数据集 "${ds.name}" 的列 "${col.name}" 包含敏感凭据关键字，禁止持久化`,
              );
            }
          }
        }

        if (input.userHint?.trim() && ds.description && USER_HINT_REFUSAL_RE.test(ds.description)) {
          throw new Error(
            `数据集 "${ds.name}" 的说明拒绝遵循用户造数指引（userHint），请使用 userHint 提供的真实环境预置数据映射替换用例占位编号`,
          );
        }

        const seenRowIds = new Set<string>();
        for (const row of ds.rows) {
          if (seenRowIds.has(row.id)) {
            throw new Error(`数据集 "${ds.name}" 中存在重复的行 ID "${row.id}"，请保证每行 id 唯一`);
          }
          seenRowIds.add(row.id);
          if (Object.keys(row.variables).length === 0) {
            throw new Error(`数据集 "${ds.name}" 行 "${row.name}" 的 variables 不能为空对象`);
          }
          assertNoSensitiveKeys(
            row.variables,
            `数据集 "${ds.name}" 行 "${row.name}"`,
          );
          const forbiddenTag = (row.tags ?? []).find((t) =>
            NON_EXECUTABLE_DATASET_TAGS.has(t.trim().toLowerCase().replace(/-/g, "_")),
          );
          if (forbiddenTag) {
            throw new Error(
              `数据集 "${ds.name}" 行 "${row.name}" 包含不可执行的纸面标签 "${forbiddenTag}"；每条数据行必须直接可驱动 API 库中的真实 HTTP 接口请求`,
            );
          }
        }

        if (seenNames.has(ds.name)) {
          throw new Error(`返回结果中存在重复的数据集名称 "${ds.name}"，请合并为同一数据集`);
        }
        seenNames.add(ds.name);
        validatedDatasets.push(ds);
      }

      return {
        datasets: validatedDatasets,
        usage,
        observability,
        promptVersion,
        promptSha256,
      };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        const detail = error instanceof Error ? error.message : String(error);
        correction = `\n\n=== 上次造数输出未通过校验（第 ${attempt} 次）===\n错误：${detail}\n请修复上述问题并仅输出合法的严格 JSON 对象 { "datasets": [...] }，确保所有列与变量名匹配 ^[A-Za-z_][A-Za-z0-9_]*$、每个数据集至少含 1 条有效行，且绝不包含任何敏感凭据字段（Authorization/Cookie/Token/Secret/Password/API-Key 等）。`;
      }
    }
  }

  const finalDetail =
    lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `AI 测试数据生成重试 ${MAX_VALIDATION_RETRIES} 次后仍校验失败：${finalDetail}`,
    { cause: lastError },
  );
}

export const generateDatasetsWithAi = traceAgent(generateDatasetsWithAiImpl, {
  name: "testmesh.api_testing_v2.generate_datasets",
  processInput: (input: GenerateDatasetsWithAiInput) => ({
    "testmesh.stage": "api-v2-generate-datasets",
    "testmesh.project.id": input.projectId,
    "testmesh.approved_suite.id": input.approvedSuiteId,
    "testmesh.model": input.modelSettings.model,
    "testmesh.test_case.count": input.testCases.length,
    "testmesh.prompt.version": API_V2_PROMPT_VERSIONS.generateDatasets,
  }),
  processOutput: (output: GenerateDatasetsWithAiResult) => ({
    "testmesh.dataset.generated_count": output.datasets.length,
    "testmesh.prompt.version": output.promptVersion,
    "testmesh.prompt.package_sha256": output.promptSha256,
    "llm.token_count.total": output.usage.totalTokens,
  }),
});
