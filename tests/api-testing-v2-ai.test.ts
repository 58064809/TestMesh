import { describe, expect, it, vi } from "vitest";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  API_V2_PROMPT_VERSIONS,
  computeApiV2PromptSha256,
  discoverApiEndpointsWithAi,
  generateApiScenariosFromSuiteV2,
  generateDatasetsWithAi,
  repairApiScenarioWithAi,
} from "../server/api-testing-v2/ai-generator.js";
import {
  API_V2_YAML_FORMAT,
  REDACTED_PLACEHOLDER,
  assertNoSensitiveKeys,
  parseScenarioYamlV2,
  serializeScenarioYamlV2,
  type ApiScenarioDocumentV2,
} from "../server/api-testing-v2/schema.js";
import type { EffectiveModelSettings } from "../server/system-settings/store.js";
import type { TestCaseV2 } from "../server/test-design/v2-schema.js";

const DEFAULT_MODEL_SETTINGS: EffectiveModelSettings = {
  model: "gpt-5.4",
  stage1ReasoningEffort: "medium",
  stage2ReasoningEffort: "low",
  source: "system",
};

interface MockInvokeResponse {
  content: string;
  usage_metadata?: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  };
}

function createMockModelFactory(
  handler: (promptText: string, callIndex: number) => Promise<MockInvokeResponse> | MockInvokeResponse,
) {
  let callIndex = 0;
  const prompts: string[] = [];

  const modelFactory = vi.fn(() => {
    const mockModel = {
      invoke: vi.fn(async (messages: unknown[]) => {
        const text = messages
          .map((msg) => {
            if (typeof msg === "string") return msg;
            if (msg && typeof msg === "object" && "content" in msg) {
              const content = (msg as { content: unknown }).content;
              return typeof content === "string" ? content : JSON.stringify(content);
            }
            return String(msg);
          })
          .join("\n");
        const idx = callIndex;
        callIndex += 1;
        prompts.push(text);
        return await handler(text, idx);
      }),
    };
    return mockModel as unknown as BaseChatModel;
  });

  return { modelFactory, prompts, getCallCount: () => callIndex };
}

function makeTestCase(index: number, overrides?: Partial<TestCaseV2>): TestCaseV2 {
  const padded = String(index).padStart(3, "0");
  return {
    id: `TC-${padded}`,
    scenario_id: `SCN-${padded}`,
    module: index % 2 === 0 ? "orders" : "cart",
    title: `星选商城接口校验用例 ${padded}`,
    priority: index === 1 ? "P0" : "P1",
    scenario_type: "normal",
    technique: "scenario",
    preconditions: ["测试商品已上架且库存充足"],
    test_data: `skuId=SKU-${padded}, quantity=1`,
    steps: [
      {
        order: 1,
        action: `调用创建订单或加购接口（用例 ${padded}）`,
        expected: "返回 HTTP 200 且包含业务单号",
      },
    ],
    gherkin: `# language: zh-CN\n@TC-${padded}\n功能: 星选商城\n  场景: 用例 ${padded}\n    假如 测试商品已上架\n    当 调用接口\n    那么 返回成功`,
    trace_refs: ["REQ-001"],
    source_refs: ["SRC-001"],
    risk_refs: ["RISK-001"],
    ai_evaluation: null,
    ...overrides,
  };
}

const STARMALL_ENDPOINTS = [
  {
    id: "ep-cart-add",
    method: "POST",
    path: "/api/v1/cart/items",
    name: "加入购物车",
    module: "cart",
    summary: "将商品 SKU 加入当前用户购物车",
    requestSchema: {
      type: "object",
      required: ["skuId", "quantity"],
      properties: {
        skuId: { type: "string" },
        quantity: { type: "integer", minimum: 1 },
      },
    },
    responseSchemas: {
      "200": {
        type: "object",
        properties: {
          cartItemId: { type: "string" },
          subtotalCents: { type: "integer" },
        },
      },
    },
    defaultBody: { skuId: "SKU-1001", quantity: 1 },
  },
  {
    id: "ep-order-create",
    method: "POST",
    path: "/api/v1/orders",
    name: "创建订单",
    module: "orders",
    summary: "提交购物车商品生成待支付订单",
    requestSchema: {
      type: "object",
      required: ["skuId", "quantity", "addressId"],
      properties: {
        skuId: { type: "string" },
        quantity: { type: "integer" },
        addressId: { type: "string" },
      },
    },
    responseSchemas: {
      "201": {
        type: "object",
        properties: {
          orderId: { type: "string" },
          status: { type: "string" },
        },
      },
    },
    defaultBody: { skuId: "SKU-1001", quantity: 1, addressId: "ADDR-01" },
  },
  {
    id: "ep-order-detail",
    method: "GET",
    path: "/api/v1/orders/{orderId}",
    name: "查询订单详情",
    module: "orders",
    summary: "按订单号查询订单状态与明细",
    requestSchema: null,
    responseSchemas: {
      "200": {
        type: "object",
        properties: {
          orderId: { type: "string" },
          status: { type: "string" },
        },
      },
    },
  },
];

describe("API Testing v2 AI Generator — Prompt Versions & Hashes", () => {
  it("exports exact prompt version identifiers and deterministic SHA-256 hashes", () => {
    expect(API_V2_PROMPT_VERSIONS).toEqual({
      discoverEndpoints: "api-v2-discover-endpoints/v1",
      generateScenarios: "api-v2-generate-scenarios/v5",
      generateDatasets: "api-v2-generate-datasets/v2",
      repairScenario: "api-v2-repair-scenario/v3",
    });

    const discoverHash1 = computeApiV2PromptSha256("discoverEndpoints");
    const discoverHash2 = computeApiV2PromptSha256("discoverEndpoints");
    const generateHash = computeApiV2PromptSha256("generateScenarios");
    const generateDatasetsHash = computeApiV2PromptSha256("generateDatasets");
    const repairHash = computeApiV2PromptSha256("repairScenario");

    expect(discoverHash1).toMatch(/^[a-f0-9]{64}$/);
    expect(generateDatasetsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(discoverHash1).toBe(discoverHash2);
    expect(new Set([discoverHash1, generateHash, generateDatasetsHash, repairHash]).size).toBe(4);
  });
});

describe("discoverApiEndpointsWithAi", () => {
  it("extracts StarMall endpoints from Markdown contracts, sets sourceKind=ai_discovered & anchored=false, skips existing, and retries once on malformed JSON", async () => {
    const { modelFactory, prompts, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        return {
          content: "not valid json { broken",
          usage_metadata: { input_tokens: 120, output_tokens: 15, total_tokens: 135 },
        };
      }
      return {
        content: JSON.stringify({
          endpoints: [
            {
              name: "加入购物车（已存在）",
              module: "cart",
              method: "POST",
              path: "/api/v1/cart/items",
              summary: "应被去重跳过",
              sourceKind: "openapi",
              anchored: true,
            },
            {
              name: "创建星选订单",
              module: "orders",
              method: "post",
              path: "/api/v1/orders",
              summary: "提交购物车生成订单",
              requestSchema: {
                type: "object",
                required: ["skuId", "quantity"],
                properties: {
                  skuId: { type: "string" },
                  quantity: { type: "integer" },
                },
              },
              responseSchemas: {
                "201": {
                  type: "object",
                  properties: {
                    orderId: { type: "string" },
                  },
                },
              },
              defaultBody: { skuId: "SKU-1001", quantity: 2 },
              sourceKind: "manual",
              anchored: true,
            },
            {
              name: "创建星选订单（重复项）",
              module: "orders",
              method: "POST",
              path: "/api/v1/orders",
              summary: "重复方法路径应去重",
            },
            {
              name: "查询订单详情",
              module: "orders",
              method: "GET",
              path: "/api/v1/orders/{orderId}",
              summary: "查询单笔订单详情",
              parameters: [
                { name: "orderId", in: "path", required: true, schema: { type: "string" } },
              ],
              responseSchemas: {
                "200": {
                  type: "object",
                  properties: {
                    orderId: { type: "string" },
                    status: { type: "string" },
                  },
                },
              },
            },
          ],
        }),
        usage_metadata: { input_tokens: 240, output_tokens: 180, total_tokens: 420 },
      };
    });

    const result = await discoverApiEndpointsWithAi({
      projectId: "proj-starmall",
      modelSettings: DEFAULT_MODEL_SETTINGS,
      baselineSummary: "星选商城支持购物车加购、下单与订单查询。",
      contractSnippets: [
        {
          title: "StarMall 订单契约.md",
          content: [
            "## POST /api/v1/orders",
            "请求体：`{ skuId: string, quantity: number }`",
            "响应 201：`{ orderId: string }`",
            "## GET /api/v1/orders/{orderId}",
            "响应 200：`{ orderId: string, status: string }`",
          ].join("\n"),
        },
      ],
      existingEndpoints: [
        { method: "POST", path: "/api/v1/cart/items", name: "加入购物车" },
      ],
      modelFactory,
    });

    expect(getCallCount()).toBe(2);
    expect(prompts[1]).toContain("JSON");
    expect(result.endpoints).toHaveLength(2);
    expect(result.endpoints[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/orders",
      sourceKind: "ai_discovered",
      anchored: false,
      requestSchema: {
        type: "object",
        required: ["skuId", "quantity"],
      },
      responseSchemas: {
        "201": {
          type: "object",
          properties: { orderId: { type: "string" } },
        },
      },
    });
    expect(result.endpoints[1]).toMatchObject({
      method: "GET",
      path: "/api/v1/orders/{orderId}",
      sourceKind: "ai_discovered",
      anchored: false,
    });
    expect(result.usage).toEqual({
      inputTokens: 360,
      outputTokens: 195,
      totalTokens: 555,
      calls: 2,
    });
    expect(result.observability).toBeNull();
    expect(result.promptVersion).toBe(API_V2_PROMPT_VERSIONS.discoverEndpoints);
    expect(result.promptSha256).toBe(computeApiV2PromptSha256("discoverEndpoints"));
  });

  it("rejects discovered endpoints containing sensitive defaultHeaders and fails explicitly after max retries", async () => {
    const { modelFactory, getCallCount } = createMockModelFactory(() => ({
      content: JSON.stringify({
        endpoints: [
          {
            name: "危险接口",
            method: "GET",
            path: "/api/v1/profile",
            defaultHeaders: { Authorization: "Bearer hardcoded-secret" },
          },
        ],
      }),
      usage_metadata: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
    }));

    await expect(
      discoverApiEndpointsWithAi({
        projectId: "proj-starmall",
        modelSettings: DEFAULT_MODEL_SETTINGS,
        contractSnippets: [{ title: "profile.md", content: "GET /api/v1/profile" }],
        existingEndpoints: [],
        modelFactory,
      }),
    ).rejects.toThrow(/Authorization|敏感/);

    // 1 initial attempt + 2 retries = 3 total attempts
    expect(getCallCount()).toBe(3);
  });

  it("rejects discovered endpoints containing sensitive keys inside array defaultBody", async () => {
    const { modelFactory, getCallCount } = createMockModelFactory(() => ({
      content: JSON.stringify({
        endpoints: [
          {
            name: "批量创建凭证",
            method: "POST",
            path: "/api/v1/batch-users",
            defaultBody: [{ username: "alice", password: "raw-secret-password" }],
          },
        ],
      }),
      usage_metadata: { input_tokens: 45, output_tokens: 25, total_tokens: 70 },
    }));

    await expect(
      discoverApiEndpointsWithAi({
        projectId: "proj-starmall",
        modelSettings: DEFAULT_MODEL_SETTINGS,
        contractSnippets: [{ title: "batch.md", content: "POST /api/v1/batch-users" }],
        existingEndpoints: [],
        modelFactory,
      }),
    ).rejects.toThrow(/password|敏感/);

    expect(getCallCount()).toBe(3);
  });
});

describe("generateApiScenariosFromSuiteV2", () => {
  it("splits 7 TestCaseV2 items into 2 batches (<=6 per batch), resolves endpoint/dataset refs, emits canonical YAML, strips sensitive dataset keys, and fires onProgress", async () => {
    const testCases = Array.from({ length: 7 }, (_, i) => makeTestCase(i + 1));
    const batchSizes: number[] = [];

    const { modelFactory } = createMockModelFactory((promptText) => {
      const caseSection = promptText.split("=== 本批待转换测试用例（TestCaseV2）===")[1] ?? promptText;
      const ids = Array.from(new Set(caseSection.match(/TC-\d{3}/g) ?? [])).sort();
      batchSizes.push(ids.length);

      return {
        content: JSON.stringify({
          scenarios: ids.map((tcId, idx) => ({
            testCaseId: tcId,
            module: idx % 2 === 0 ? "orders" : "cart",
            document: {
              format: API_V2_YAML_FORMAT,
              name: `场景 ${tcId}`,
              description: `覆盖 ${tcId}`,
              asset_kind: "testcase",
              dataset_ref: "订单基础数据集",
              steps: [
                {
                  kind: "request",
                  name: "创建订单",
                  endpoint_ref: "POST /api/v1/orders",
                  request: {
                    json: {
                      skuId: "SKU-1001",
                      quantity: 1,
                      requestId: "${uuid()}",
                    },
                  },
                  expected_status: 201,
                  captures: [
                    { name: "order_id", type: "jsonpath", expression: "$.orderId" },
                  ],
                  assertions: [
                    { type: "jsonpath", expression: "$.orderId", operator: "exists" },
                  ],
                },
                {
                  kind: "request",
                  name: "查询订单详情",
                  request: {
                    method: "GET",
                    path: "/api/v1/orders/${order_id}",
                  },
                  expected_status: 200,
                },
              ],
            },
          })),
          suggested_datasets: [
            {
              name: "建议订单边界数据集",
              module: "orders",
              description: "用于覆盖数量边界",
              columns: [
                { name: "sku_id", description: "商品 SKU" },
                { name: "password", description: "敏感字段应被剥离" },
              ],
              rows: [
                {
                  id: "row-1",
                  name: "最小数量",
                  enabled: true,
                  tags: ["boundary"],
                  variables: {
                    sku_id: "SKU-1001",
                    password: "raw-secret-password",
                  },
                },
              ],
            },
          ],
        }),
        usage_metadata: { input_tokens: 300, output_tokens: 200, total_tokens: 500 },
      };
    });

    const progressEvents: Array<{ completed: number; total: number; message: string }> = [];

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      datasets: [
        {
          id: "ds-orders-base",
          name: "订单基础数据集",
          module: "orders",
          columns: [{ name: "sku_id", description: "商品 SKU" }],
          sampleRow: { sku_id: "SKU-1001" },
        },
      ],
      components: [
        { lineageId: "comp-auth", name: "初始化购物车", description: "预置购物车条目" },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      onProgress: (p) => {
        progressEvents.push(p);
      },
      modelFactory,
    });

    expect(batchSizes.sort((a, b) => b - a)).toEqual([6, 1]);
    expect(result.generated).toHaveLength(7);
    expect(result.generated.map((item) => item.testCaseId)).toEqual(
      testCases.map((tc) => tc.id),
    );

    for (const item of result.generated) {
      expect(item.document.format).toBe(API_V2_YAML_FORMAT);
      expect(item.referencedEndpointIds).toEqual(["ep-order-create", "ep-order-detail"]);
      expect(item.referencedDatasetIds).toEqual(["ds-orders-base"]);
      expect(item.unanchoredPaths).toEqual([]);
      expect(parseScenarioYamlV2(item.yamlContent)).toEqual(item.document);
    }

    // Deduplicated across 2 batches and sensitive keys stripped
    expect(result.suggestedDatasets).toHaveLength(1);
    expect(result.suggestedDatasets[0].name).toBe("建议订单边界数据集");
    expect(result.suggestedDatasets[0].columns?.map((c) => c.name)).toEqual(["sku_id"]);
    expect(result.suggestedDatasets[0].rows[0].variables).toEqual({ sku_id: "SKU-1001" });
    expect(() =>
      assertNoSensitiveKeys(result.suggestedDatasets[0].rows[0].variables, "suggested"),
    ).not.toThrow();

    expect(progressEvents.length).toBeGreaterThanOrEqual(2);
    expect(progressEvents[progressEvents.length - 1].completed).toBe(7);
    expect(progressEvents[progressEvents.length - 1].total).toBe(7);

    expect(result.usage).toEqual({
      inputTokens: 600,
      outputTokens: 400,
      totalTokens: 1000,
      calls: 2,
    });
    expect(result.observability).toBeNull();
    expect(result.promptVersion).toBe(API_V2_PROMPT_VERSIONS.generateScenarios);
    expect(result.promptSha256).toBe(computeApiV2PromptSha256("generateScenarios"));
  });

  it("retries once when first LLM response violates relative path (https://...) or omits one testCaseId, then succeeds on retry #2", async () => {
    const testCases = [makeTestCase(1), makeTestCase(2)];

    const { modelFactory, prompts, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        // Invalid: absolute URL https://... AND omits TC-002
        return {
          content: JSON.stringify({
            scenarios: [
              {
                testCaseId: "TC-001",
                module: "cart",
                document: {
                  format: API_V2_YAML_FORMAT,
                  name: "错误绝对路径场景",
                  steps: [
                    {
                      kind: "request",
                      name: "非法请求",
                      request: {
                        method: "POST",
                        path: "https://evil.example.com/api/v1/cart/items",
                      },
                      expected_status: 200,
                    },
                  ],
                },
              },
            ],
          }),
          usage_metadata: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
        };
      }

      return {
        content: JSON.stringify({
          scenarios: [
            {
              testCaseId: "TC-001",
              module: "cart",
              document: {
                format: API_V2_YAML_FORMAT,
                name: "修复后场景 1",
                steps: [
                  {
                    kind: "request",
                    name: "加入购物车",
                    endpoint_ref: "POST /api/v1/cart/items",
                    expected_status: 200,
                  },
                ],
              },
            },
            {
              testCaseId: "TC-002",
              module: "orders",
              document: {
                format: API_V2_YAML_FORMAT,
                name: "修复后场景 2",
                steps: [
                  {
                    kind: "request",
                    name: "创建订单",
                    endpoint_ref: "POST /api/v1/orders",
                    assertions: [
                      { type: "status", operator: "==", expected: 201 },
                    ],
                  },
                ],
              },
            },
          ],
        }),
        usage_metadata: { input_tokens: 150, output_tokens: 120, total_tokens: 270 },
      };
    });

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      components: [
        { lineageId: "comp-auth", name: "初始化鉴权", description: "初始化鉴权组件" },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(getCallCount()).toBe(2);
    expect(prompts[1]).toContain("TC-002");
    expect(result.generated).toHaveLength(2);
    expect(result.generated.map((item) => item.testCaseId)).toEqual(["TC-001", "TC-002"]);
  });

  it("fails explicitly (never silently drops cases) when LLM keeps omitting a requested testCaseId across all retries", async () => {
    const testCases = [makeTestCase(1), makeTestCase(2)];

    const { modelFactory, getCallCount } = createMockModelFactory(() => ({
      content: JSON.stringify({
        scenarios: [
          {
            testCaseId: "TC-001",
            module: "cart",
            document: {
              format: API_V2_YAML_FORMAT,
              name: "仅包含 TC-001",
              steps: [
                {
                  kind: "request",
                  name: "加入购物车",
                  endpoint_ref: "POST /api/v1/cart/items",
                  expected_status: 200,
                },
              ],
            },
          },
        ],
      }),
      usage_metadata: { input_tokens: 80, output_tokens: 40, total_tokens: 120 },
    }));

    await expect(
      generateApiScenariosFromSuiteV2({
        projectId: "proj-starmall",
        approvedSuiteId: "suite-v2-01",
        testCases,
        endpoints: STARMALL_ENDPOINTS,
        datasets: [],
        modelSettings: DEFAULT_MODEL_SETTINGS,
        modelFactory,
      }),
    ).rejects.toThrow(/TC-002/);

    // Initial + 2 retries = 3 calls
    expect(getCallCount()).toBe(3);
  });

  it("flags unanchoredPaths when a step targets a path not present in input.endpoints", async () => {
    const testCases = [makeTestCase(1)];

    const { modelFactory } = createMockModelFactory(() => ({
      content: JSON.stringify({
        scenarios: [
          {
            testCaseId: "TC-001",
            module: "orders",
            document: {
              format: API_V2_YAML_FORMAT,
              name: "含未锚定路径场景",
              steps: [
                {
                  kind: "request",
                  name: "已锚定加购",
                  endpoint_ref: "POST /api/v1/cart/items",
                  expected_status: 200,
                },
                {
                  kind: "request",
                  name: "未在 OpenAPI 注册的优惠券核销",
                  request: {
                    method: "POST",
                    path: "/api/v1/coupons/redeem",
                    json: { code: "STAR-2026" },
                  },
                  expected_status: 200,
                },
              ],
            },
          },
        ],
      }),
      usage_metadata: { input_tokens: 100, output_tokens: 90, total_tokens: 190 },
    }));

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      components: [
        { lineageId: "comp-auth", name: "初始化鉴权", description: "初始化鉴权组件" },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(result.generated).toHaveLength(1);
    expect(result.generated[0].referencedEndpointIds).toEqual(["ep-cart-add"]);
    expect(result.generated[0].unanchoredPaths).toEqual(["POST /api/v1/coupons/redeem"]);
  });

  it("enforces bounded concurrency <= 4 across 5 batches (30 test cases) while preserving exact input order", async () => {
    const testCases = Array.from({ length: 30 }, (_, i) => makeTestCase(i + 1));
    let inFlight = 0;
    let maxInFlight = 0;

    const { modelFactory } = createMockModelFactory(async (promptText) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inFlight -= 1;

      const caseSection = promptText.split("=== 本批待转换测试用例（TestCaseV2）===")[1] ?? promptText;
      const ids = Array.from(new Set(caseSection.match(/TC-\d{3}/g) ?? [])).sort();
      return {
        content: JSON.stringify({
          scenarios: ids.map((tcId) => ({
            testCaseId: tcId,
            module: "orders",
            document: {
              format: API_V2_YAML_FORMAT,
              name: `并发场景 ${tcId}`,
              steps: [
                {
                  kind: "request",
                  name: "创建订单",
                  endpoint_ref: "POST /api/v1/orders",
                  expected_status: 201,
                },
              ],
            },
          })),
        }),
        usage_metadata: { input_tokens: 50, output_tokens: 50, total_tokens: 100 },
      };
    });

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      components: [
        { lineageId: "comp-auth", name: "初始化鉴权", description: "初始化鉴权组件" },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(result.generated).toHaveLength(30);
    expect(result.generated.map((g) => g.testCaseId)).toEqual(testCases.map((tc) => tc.id));
  });

  it("rejects request steps without assertions and rejects hardcoded sensitive request headers while allowing dynamic template headers", async () => {
    const testCases = [makeTestCase(1)];

    const { modelFactory, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        // Missing expected_status AND assertions
        return {
          content: JSON.stringify({
            scenarios: [
              {
                testCaseId: "TC-001",
                module: "orders",
                document: {
                  format: API_V2_YAML_FORMAT,
                  name: "缺少断言场景",
                  steps: [
                    {
                      kind: "request",
                      name: "无断言下单",
                      endpoint_ref: "POST /api/v1/orders",
                    },
                  ],
                },
              },
            ],
          }),
          usage_metadata: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
        };
      }
      if (idx === 1) {
        // Hardcoded Authorization secret header
        return {
          content: JSON.stringify({
            scenarios: [
              {
                testCaseId: "TC-001",
                module: "orders",
                document: {
                  format: API_V2_YAML_FORMAT,
                  name: "硬编码凭据场景",
                  steps: [
                    {
                      kind: "request",
                      name: "硬编码 Token 下单",
                      endpoint_ref: "POST /api/v1/orders",
                      request: {
                        headers: { Authorization: "Bearer hardcoded-secret-token" },
                      },
                      expected_status: 201,
                    },
                  ],
                },
              },
            ],
          }),
          usage_metadata: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
        };
      }
      // Valid attempt #3 with dynamic template expression header and status assertion
      return {
        content: JSON.stringify({
          scenarios: [
            {
              testCaseId: "TC-001",
              module: "orders",
              document: {
                format: API_V2_YAML_FORMAT,
                name: "合规模板凭据场景",
                steps: [
                  {
                    kind: "request",
                    name: "动态变量下单",
                    endpoint_ref: "POST /api/v1/orders",
                    request: {
                      headers: { Authorization: "Bearer ${runtime_token}" },
                    },
                    expected_status: 201,
                  },
                ],
              },
            },
          ],
        }),
        usage_metadata: { input_tokens: 60, output_tokens: 40, total_tokens: 100 },
      };
    });

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      components: [
        { lineageId: "comp-auth", name: "初始化鉴权", description: "初始化鉴权组件" },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(getCallCount()).toBe(3);
    expect(result.generated).toHaveLength(1);
    expect(result.generated[0].testCaseId).toBe("TC-001");
  });

  it("rejects hardcoded sensitive literals in step.request.json and nested include.inputs while allowing template expressions and REDACTED_PLACEHOLDER", async () => {
    const testCases = [makeTestCase(1)];

    const { modelFactory, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        // Hardcoded secret nested inside step.request.json
        return {
          content: JSON.stringify({
            scenarios: [
              {
                testCaseId: "TC-001",
                module: "orders",
                document: {
                  format: API_V2_YAML_FORMAT,
                  name: "请求体硬编码密码场景",
                  steps: [
                    {
                      kind: "request",
                      name: "提交凭据",
                      endpoint_ref: "POST /api/v1/orders",
                      request: {
                        json: {
                          skuId: "SKU-1001",
                          auth: { password: "raw-password-123" },
                        },
                      },
                      expected_status: 201,
                    },
                  ],
                },
              },
            ],
          }),
          usage_metadata: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
        };
      }
      if (idx === 1) {
        // Hardcoded secret nested inside include.inputs array
        return {
          content: JSON.stringify({
            scenarios: [
              {
                testCaseId: "TC-001",
                module: "orders",
                document: {
                  format: API_V2_YAML_FORMAT,
                  name: "组件嵌套硬编码密钥场景",
                  steps: [
                    {
                      kind: "include",
                      name: "调用鉴权组件",
                      component_ref: "初始化鉴权",
                      inputs: {
                        nested: [{ apiKey: "sk-hardcoded-123" }],
                      },
                    },
                    {
                      kind: "request",
                      name: "下单",
                      endpoint_ref: "POST /api/v1/orders",
                      expected_status: 201,
                    },
                  ],
                },
              },
            ],
          }),
          usage_metadata: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
        };
      }
      // Valid attempt #3: template expression & REDACTED_PLACEHOLDER allowed
      return {
        content: JSON.stringify({
          scenarios: [
            {
              testCaseId: "TC-001",
              module: "orders",
              document: {
                format: API_V2_YAML_FORMAT,
                name: "合规模板与占位符场景",
                steps: [
                  {
                    kind: "include",
                    name: "调用鉴权组件",
                    component_ref: "初始化鉴权",
                    inputs: {
                      nested: [{ apiKey: "${runtime_api_key}" }],
                    },
                  },
                  {
                    kind: "request",
                    name: "下单",
                    endpoint_ref: "POST /api/v1/orders",
                    request: {
                      json: {
                        skuId: "SKU-1001",
                        auth: { password: REDACTED_PLACEHOLDER },
                      },
                    },
                    expected_status: 201,
                  },
                ],
              },
            },
          ],
        }),
        usage_metadata: { input_tokens: 60, output_tokens: 40, total_tokens: 100 },
      };
    });

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      components: [
        { lineageId: "comp-auth", name: "初始化鉴权", description: "初始化鉴权组件" },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(getCallCount()).toBe(3);
    expect(result.generated).toHaveLength(1);
    expect(result.generated[0].testCaseId).toBe("TC-001");
  });

  it("stops sibling concurrency workers from pulling remaining batches once an early batch fails", async () => {
    // 60 cases => 10 batches of 6, concurrency 4
    const testCases = Array.from({ length: 60 }, (_, i) => makeTestCase(i + 1));
    const startedBatches = new Set<string>();

    const { modelFactory } = createMockModelFactory(async (promptText) => {
      const batchMatch = /本批编号：第 (\d+) \/ 10 批/.exec(promptText);
      const batchNum = batchMatch ? batchMatch[1] : "unknown";
      startedBatches.add(batchNum);

      // Batch 1 fails immediately across all retries
      if (batchNum === "1") {
        return {
          content: "not valid json",
          usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        };
      }

      // Sibling batches take longer so batch 1 fails while batches 5..10 are still queued
      await new Promise((resolve) => setTimeout(resolve, 40));
      const caseSection = promptText.split("=== 本批待转换测试用例（TestCaseV2）===")[1] ?? promptText;
      const ids = Array.from(new Set(caseSection.match(/TC-\d{3}/g) ?? [])).sort();
      return {
        content: JSON.stringify({
          scenarios: ids.map((tcId) => ({
            testCaseId: tcId,
            module: "orders",
            document: {
              format: API_V2_YAML_FORMAT,
              name: `场景 ${tcId}`,
              steps: [
                {
                  kind: "request",
                  name: "下单",
                  endpoint_ref: "POST /api/v1/orders",
                  expected_status: 201,
                },
              ],
            },
          })),
        }),
        usage_metadata: { input_tokens: 20, output_tokens: 20, total_tokens: 40 },
      };
    });

    await expect(
      generateApiScenariosFromSuiteV2({
        projectId: "proj-starmall",
        approvedSuiteId: "suite-v2-01",
        testCases,
        endpoints: STARMALL_ENDPOINTS,
        datasets: [],
        modelSettings: DEFAULT_MODEL_SETTINGS,
        modelFactory,
      }),
    ).rejects.toThrow(/批次 1/);

    // Allow already-in-flight sibling timers to settle; without short-circuiting they would pull batches 5..10 in the background
    await new Promise((resolve) => setTimeout(resolve, 120));

    // Only the initial concurrency wave (<= 4 batches) should have started; batches 5..10 must NOT run
    expect(startedBatches.size).toBeLessThanOrEqual(4);
  });

  it("flags unanchoredPaths when a request step overrides HTTP method on an endpoint_ref without a matching endpoint", async () => {
    const testCases = [makeTestCase(1)];

    const { modelFactory } = createMockModelFactory(() => ({
      content: JSON.stringify({
        scenarios: [
          {
            testCaseId: "TC-001",
            module: "orders",
            document: {
              format: API_V2_YAML_FORMAT,
              name: "方法覆盖未锚定场景",
              steps: [
                {
                  kind: "request",
                  name: "覆盖为 DELETE 方法",
                  endpoint_ref: "GET /api/v1/orders/{orderId}",
                  request: {
                    method: "DELETE",
                  },
                  expected_status: 204,
                },
              ],
            },
          },
        ],
      }),
      usage_metadata: { input_tokens: 60, output_tokens: 40, total_tokens: 100 },
    }));

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      components: [
        { lineageId: "comp-auth", name: "初始化鉴权", description: "初始化鉴权组件" },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(result.generated).toHaveLength(1);
    expect(result.generated[0].unanchoredPaths).toEqual(["DELETE /api/v1/orders/{orderId}"]);
  });
});

describe("repairApiScenarioWithAi", () => {
  const brokenDoc: ApiScenarioDocumentV2 = {
    format: API_V2_YAML_FORMAT,
    name: "创建订单断言失败场景",
    asset_kind: "testcase",
    steps: [
      {
        kind: "request",
        name: "创建订单",
        endpoint_ref: "POST /api/v1/orders",
        request: {
          json: { skuId: "SKU-1001", quantity: 1 },
        },
        expected_status: 200,
      },
    ],
  };

  it("repairs a failed 400 debug run, defensively redacts sensitive headers before prompting, and retries once if first response fails schema validation", async () => {
    const { modelFactory, prompts, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        // Invalid schema: missing steps and wrong format
        return {
          content: JSON.stringify({
            document: {
              format: "testmesh-api/v1",
              name: "无效修复",
              steps: [],
            },
            changeSummary: "无效尝试",
          }),
          usage_metadata: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
        };
      }
      return {
        content: JSON.stringify({
          document: {
            format: API_V2_YAML_FORMAT,
            name: "创建订单断言失败场景",
            asset_kind: "testcase",
            steps: [
              {
                kind: "request",
                name: "创建订单",
                endpoint_ref: "POST /api/v1/orders",
                request: {
                  json: {
                    skuId: "SKU-1001",
                    quantity: 1,
                    addressId: "ADDR-01",
                  },
                },
                expected_status: 201,
                assertions: [
                  { type: "jsonpath", expression: "$.orderId", operator: "exists" },
                ],
              },
            ],
          },
          changeSummary: "补齐必填字段 addressId 并将预期状态码从 200 修正为 201，同时补充 orderId 存在性断言。",
        }),
        usage_metadata: { input_tokens: 210, output_tokens: 130, total_tokens: 340 },
      };
    });

    const result = await repairApiScenarioWithAi({
      projectId: "proj-starmall",
      scenario: {
        id: "scn-001",
        name: brokenDoc.name,
        module: "orders",
        document: brokenDoc,
        yamlContent: serializeScenarioYamlV2(brokenDoc),
      },
      failedRun: {
        status: "failed",
        targetBaseUrl: "http://127.0.0.1:18080",
        error: "步骤「创建订单」返回 400",
        items: [
          {
            stepName: "创建订单",
            kind: "request",
            method: "POST",
            resolvedUrl: "http://127.0.0.1:18080/api/v1/orders",
            requestHeaders: {
              "Content-Type": "application/json",
              Authorization: "Bearer super-secret-raw-token-999",
              "X-API-Key": "raw-api-key-should-be-redacted",
            },
            statusCode: 400,
            responseHeaders: {
              "Set-Cookie": "session=secret-cookie",
            },
            responseBodyPreview: JSON.stringify({
              code: "VALIDATION_ERROR",
              message: "missing required field: addressId",
            }),
            status: "failed",
            assertions: [
              { type: "status", expected: 200, actual: 400, passed: false },
            ],
          },
        ],
      },
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      userHint: "接口新版本要求必填 addressId 且成功返回 201",
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(getCallCount()).toBe(2);
    // Defensively redacted before entering LLM prompt!
    expect(prompts[0]).not.toContain("super-secret-raw-token-999");
    expect(prompts[0]).not.toContain("raw-api-key-should-be-redacted");
    expect(prompts[0]).not.toContain("session=secret-cookie");
    expect(prompts[0]).toContain(REDACTED_PLACEHOLDER);

    expect(result.document.format).toBe(API_V2_YAML_FORMAT);
    expect(result.document.steps[0].kind).toBe("request");
    if (result.document.steps[0].kind === "request") {
      expect(result.document.steps[0].expected_status).toBe(201);
      expect(result.document.steps[0].request?.json).toMatchObject({ addressId: "ADDR-01" });
    }
    expect(parseScenarioYamlV2(result.yamlContent)).toEqual(result.document);
    expect(result.changeSummary).toContain("addressId");
    expect(result.unanchoredPaths).toEqual([]);
    expect(result.usage).toEqual({
      inputTokens: 310,
      outputTokens: 170,
      totalTokens: 480,
      calls: 2,
    });
    expect(result.observability).toBeNull();
    expect(result.promptVersion).toBe(API_V2_PROMPT_VERSIONS.repairScenario);
    expect(result.promptSha256).toBe(computeApiV2PromptSha256("repairScenario"));
  });

  it("fails explicitly after max retries (3 attempts) when LLM keeps outputting invalid repair documents", async () => {
    const { modelFactory, getCallCount } = createMockModelFactory(() => ({
      content: JSON.stringify({
        document: {
          format: API_V2_YAML_FORMAT,
          name: "无断言非法修复",
          steps: [
            {
              kind: "request",
              name: "缺少断言的步骤",
              endpoint_ref: "POST /api/v1/orders",
            },
          ],
        },
        changeSummary: "删掉了断言",
      }),
      usage_metadata: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
    }));

    await expect(
      repairApiScenarioWithAi({
        projectId: "proj-starmall",
        scenario: {
          id: "scn-001",
          name: brokenDoc.name,
          module: "orders",
          document: brokenDoc,
          yamlContent: serializeScenarioYamlV2(brokenDoc),
        },
        failedRun: {
          status: "failed",
          targetBaseUrl: "http://127.0.0.1:18080",
          error: "status mismatch",
          items: [],
        },
        endpoints: STARMALL_ENDPOINTS,
        datasets: [],
        modelSettings: DEFAULT_MODEL_SETTINGS,
        modelFactory,
      }),
    ).rejects.toThrow(/缺少断言/);

    expect(getCallCount()).toBe(3);
  });

  it("redacts sensitive array/object fields (cookies, credentials) and truncates deep structures (>8 levels) in failedRun before prompting", async () => {
    const { modelFactory, prompts } = createMockModelFactory(() => ({
      content: JSON.stringify({
        document: {
          format: API_V2_YAML_FORMAT,
          name: "安全脱敏修复场景",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "创建订单",
              endpoint_ref: "POST /api/v1/orders",
              expected_status: 201,
            },
          ],
        },
        changeSummary: "修正订单预期状态码为 201。",
      }),
      usage_metadata: { input_tokens: 90, output_tokens: 60, total_tokens: 150 },
    }));

    const deepPayload = {
      l1: {
        l2: {
          l3: {
            l4: {
              l5: {
                l6: {
                  l7: {
                    l8: {
                      l9: {
                        secretLeak: "deep-unredacted-secret-xyz",
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    await repairApiScenarioWithAi({
      projectId: "proj-starmall",
      scenario: {
        id: "scn-001",
        name: brokenDoc.name,
        module: "orders",
        document: brokenDoc,
        yamlContent: serializeScenarioYamlV2(brokenDoc),
      },
      failedRun: {
        status: "failed",
        targetBaseUrl: "http://127.0.0.1:18080",
        error: "auth failed",
        items: [
          {
            stepName: "创建订单",
            cookies: ["session=array-cookie-secret-111", "csrf=array-cookie-secret-222"],
            credentials: {
              value: "nested-credential-object-secret-333",
            },
            deepPayload,
          },
        ],
      },
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(prompts[0]).not.toContain("array-cookie-secret-111");
    expect(prompts[0]).not.toContain("array-cookie-secret-222");
    expect(prompts[0]).not.toContain("nested-credential-object-secret-333");
    expect(prompts[0]).not.toContain("deep-unredacted-secret-xyz");
    expect(prompts[0]).toContain(REDACTED_PLACEHOLDER);
    expect(prompts[0]).toContain("[TRUNCATED]");
  });

  it("normalizes common LLM shape quirks (empty dataset_ref, object request.body, assertion type/operator aliases) while still rejecting unknown assertion types", async () => {
    const tc = makeTestCase(19, { module: "Refunds", title: "超额退款拦截" });
    const { modelFactory } = createMockModelFactory(() => ({
      content: JSON.stringify({
        scenarios: [
          {
            testCaseId: "TC-019",
            module: "Refunds",
            document: {
              format: "testmesh-api/v2",
              name: "TC-019 超额退款拦截",
              dataset_ref: "",
              description: "",
              steps: [
                {
                  kind: "request",
                  name: "发起退款",
                  endpoint_ref: "POST /api/v1/orders",
                  request: {
                    body: { order_id: "ORD-019", refund_amount: 600 },
                  },
                  expected_status: 400,
                  captures: [
                    { name: "err_code", type: "json_path", path: "$.error_code" },
                  ],
                  assertions: [
                    {
                      type: "json_path",
                      path: "$.error_code",
                      operator: "equals",
                      value: "ERR_AMOUNT_EXCEEDED",
                    },
                    {
                      type: "status_code",
                      operator: "eq",
                      expected: 400,
                    },
                    {
                      type: "response_time",
                      operator: "lte",
                      expected: 3000,
                    },
                    {
                      type: "schema",
                    },
                  ],
                },
              ],
            },
          },
        ],
        suggested_datasets: [],
      }),
    }));

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-1",
      approvedSuiteId: "suite-1",
      testCases: [tc],
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(result.generated).toHaveLength(1);
    const doc = result.generated[0].document;
    expect(doc.dataset_ref).toBeUndefined();
    expect(doc.description).toBeUndefined();
    const step = doc.steps[0];
    expect(step.kind).toBe("request");
    if (step.kind === "request") {
      expect(step.request?.body).toBeUndefined();
      expect(step.request?.json).toEqual({ order_id: "ORD-019", refund_amount: 600 });
      expect(step.captures?.[0]).toMatchObject({
        name: "err_code",
        type: "jsonpath",
        expression: "$.error_code",
      });
      expect(step.assertions).toEqual([
        {
          type: "jsonpath",
          expression: "$.error_code",
          operator: "==",
          expected: "ERR_AMOUNT_EXCEEDED",
        },
        { type: "status", operator: "==", expected: 400 },
        { type: "duration", operator: "<=", expected: 3000 },
        { type: "json_schema" },
      ]);
    }

    // Still strictly rejects truly unknown assertion types
    const unknownFactory = createMockModelFactory(() => ({
      content: JSON.stringify({
        scenarios: [
          {
            testCaseId: "TC-019",
            module: "Refunds",
            document: {
              format: "testmesh-api/v2",
              name: "TC-019 非法断言类型",
              steps: [
                {
                  kind: "request",
                  name: "发起退款",
                  endpoint_ref: "POST /api/v1/orders",
                  expected_status: 400,
                  assertions: [{ type: "totally_unknown_check", expected: 1 }],
                },
              ],
            },
          },
        ],
      }),
    }));

    await expect(
      generateApiScenariosFromSuiteV2({
        projectId: "proj-1",
        approvedSuiteId: "suite-1",
        testCases: [tc],
        endpoints: STARMALL_ENDPOINTS,
        datasets: [],
        modelSettings: DEFAULT_MODEL_SETTINGS,
        modelFactory: unknownFactory.modelFactory,
      }),
    ).rejects.toThrow(/Invalid option/);
  });

  it("rejects hallucinated include component_ref when project has no components and retries into real request steps", async () => {
    const tc = makeTestCase(16, { module: "Refunds", title: "同一幂等键的并发双提交仅产生一笔退款" });
    const { modelFactory, prompts, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        return {
          content: JSON.stringify({
            scenarios: [
              {
                testCaseId: "TC-016",
                module: "Refunds",
                document: {
                  format: "testmesh-api/v2",
                  name: "同一幂等键的并发双提交仅产生一笔退款",
                  steps: [
                    {
                      kind: "include",
                      name: "假组件步骤",
                      component_ref: "refunds.tc016.verify_concurrent_idempotency",
                      inputs: { order_id: "ORD-1" },
                    },
                  ],
                },
              },
            ],
            suggested_datasets: [],
          }),
        };
      }
      return {
        content: JSON.stringify({
          scenarios: [
            {
              testCaseId: "TC-016",
              module: "Refunds",
              document: {
                format: "testmesh-api/v2",
                name: "同一幂等键的并发双提交仅产生一笔退款",
                steps: [
                  {
                    kind: "request",
                    name: "首次提交退款",
                    endpoint_ref: "POST /api/v1/orders",
                    request: { json: { order_id: "ORD-1" } },
                    expected_status: 200,
                  },
                ],
              },
            },
          ],
          suggested_datasets: [],
        }),
      };
    });

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-1",
      approvedSuiteId: "suite-1",
      testCases: [tc],
      endpoints: STARMALL_ENDPOINTS,
      datasets: [],
      components: [],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(getCallCount()).toBe(2);
    expect(prompts[1]).toContain("不存在的公共组件");
    expect(result.generated[0].document.steps[0].kind).toBe("request");
  });

  it("includes full dataset rows (capped at 30 per dataset) and dataset-first decoupling rules in the generateScenarios prompt", async () => {
    const tc = makeTestCase(14, { module: "refunds", title: "V5 极速退款超 500 元被硬拦截" });
    const rows = Array.from({ length: 35 }, (_, idx) => ({
      name: idx === 0 ? "V5超额退款" : `样例行-${idx + 1}`,
      tags: idx === 0 ? ["TC-014", "over500", "boundary"] : [`row-${idx + 1}`],
      variables: {
        order_id: idx === 0 ? "ORD-V5-OVER500" : `ORD-BULK-${idx + 1}`,
        refund_amount: idx === 0 ? 500.01 : 100 + idx,
      },
    }));

    const { modelFactory, prompts } = createMockModelFactory(() => ({
      content: JSON.stringify({
        scenarios: [
          {
            testCaseId: "TC-014",
            module: "refunds",
            document: {
              format: API_V2_YAML_FORMAT,
              name: "V5 极速退款超 500 元被硬拦截",
              dataset_ref: "退款核心测试数据集",
              steps: [
                {
                  kind: "request",
                  name: "发起极速退款",
                  endpoint_ref: "POST /api/v1/orders",
                  request: {
                    json: {
                      order_id: "${order_id}",
                      refund_amount: "${refund_amount}",
                    },
                  },
                  expected_status: 400,
                },
              ],
            },
          },
        ],
        suggested_datasets: [],
      }),
      usage_metadata: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
    }));

    const result = await generateApiScenariosFromSuiteV2({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases: [tc],
      endpoints: STARMALL_ENDPOINTS,
      datasets: [
        {
          id: "ds-refunds-1",
          name: "退款核心测试数据集",
          module: "refunds",
          columns: [
            { name: "order_id", description: "订单号" },
            { name: "refund_amount", description: "退款金额" },
          ],
          sampleRow: { order_id: "ORD-V5-OVER500", refund_amount: 500.01 },
          rows,
        },
      ],
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(result.generated).toHaveLength(1);
    expect(result.generated[0].referencedDatasetIds).toEqual(["ds-refunds-1"]);

    // System prompt enforces dataset-first decoupling redline
    expect(prompts[0]).toContain("测试数据解耦红线");
    expect(prompts[0]).toContain("dataset_row_tags");
    // Prompt includes real dataset rows (name, tags, variables) up to 30 rows
    expect(prompts[0]).toContain("ORD-V5-OVER500");
    expect(prompts[0]).toContain("over500");
    expect(prompts[0]).toContain("ORD-BULK-30");
    expect(prompts[0]).not.toContain("ORD-BULK-31");
  });
});

describe("generateDatasetsWithAi", () => {
  it("synthesizes reusable module-grouped datasets matching OpenAPI schema fields and retries once on validation error", async () => {
    const testCases = [
      makeTestCase(14, { module: "refunds", title: "超额退款硬拦截" }),
      makeTestCase(15, { module: "refunds", title: "正常额度极速退款" }),
    ];

    const { modelFactory, prompts, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        // Attempt 1: contains sensitive key "password" -> must fail assertNoSensitiveKeys and retry
        return {
          content: JSON.stringify({
            datasets: [
              {
                name: "退款业务数据集",
                module: "refunds",
                description: "退款边界与正常测试数据",
                columns: [
                  { name: "order_id", description: "订单号" },
                  { name: "password", description: "非法敏感字段" },
                ],
                rows: [
                  {
                    id: "row-1",
                    name: "超额退款",
                    enabled: true,
                    tags: ["TC-014", "over500", "boundary"],
                    variables: { order_id: "ORD-V5-OVER500", password: "leaked-password" },
                  },
                ],
              },
            ],
          }),
          usage_metadata: { input_tokens: 100, output_tokens: 60, total_tokens: 160 },
        };
      }

      // Attempt 2: clean, valid datasets
      return {
        content: JSON.stringify({
          datasets: [
            {
              name: "退款业务数据集",
              module: "refunds",
              description: "退款正常与边界测试数据",
              columns: [
                { name: "order_id", description: "订单号" },
                { name: "refund_amount", description: "退款金额" },
              ],
              rows: [
                {
                  id: "row-1",
                  name: "V5超额退款边界",
                  enabled: true,
                  tags: ["TC-014", "over500", "boundary"],
                  variables: { order_id: "ORD-V5-OVER500", refund_amount: 500.01 },
                },
                {
                  id: "row-2",
                  name: "V5正常额度退款",
                  enabled: true,
                  tags: ["TC-015", "normal"],
                  variables: { order_id: "ORD-V5-NORMAL", refund_amount: 120 },
                },
              ],
            },
          ],
        }),
        usage_metadata: { input_tokens: 180, output_tokens: 140, total_tokens: 320 },
      };
    });

    const result = await generateDatasetsWithAi({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases,
      endpoints: STARMALL_ENDPOINTS,
      existingDatasets: [
        { name: "已有基础集", module: "orders", columns: [{ name: "sku_id" }] },
      ],
      userHint: "覆盖金额 500 边界和正常退款",
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(getCallCount()).toBe(2);
    expect(prompts[0]).toContain("覆盖金额 500 边界和正常退款");
    expect(prompts[0]).toContain("已有基础集");
    expect(prompts[1]).toContain("敏感");
    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0].name).toBe("退款业务数据集");
    expect(result.datasets[0].rows).toHaveLength(2);
    expect(result.datasets[0].rows[0].tags).toEqual(["TC-014", "over500", "boundary"]);
    expect(result.usage).toEqual({
      inputTokens: 280,
      outputTokens: 200,
      totalTokens: 480,
      calls: 2,
    });
    expect(result.observability).toBeNull();
    expect(result.promptVersion).toBe(API_V2_PROMPT_VERSIONS.generateDatasets);
    expect(result.promptSha256).toBe(computeApiV2PromptSha256("generateDatasets"));
  });

  it("fails explicitly after max validation retries (3 calls) when LLM keeps emitting sensitive keys or invalid schema", async () => {
    const { modelFactory, getCallCount } = createMockModelFactory(() => ({
      content: JSON.stringify({
        datasets: [
          {
            name: "非法凭据数据集",
            module: "auth",
            columns: [{ name: "api_key" }],
            rows: [
              {
                id: "row-1",
                name: "含密钥",
                enabled: true,
                tags: ["bad"],
                variables: { api_key: "sk-live-secret" },
              },
            ],
          },
        ],
      }),
      usage_metadata: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
    }));

    await expect(
      generateDatasetsWithAi({
        projectId: "proj-starmall",
        approvedSuiteId: "suite-v2-01",
        testCases: [makeTestCase(1)],
        endpoints: STARMALL_ENDPOINTS,
        existingDatasets: [],
        modelSettings: DEFAULT_MODEL_SETTINGS,
        modelFactory,
      }),
    ).rejects.toThrow(/api_key|敏感/);

    expect(getCallCount()).toBe(3);
  });

  it("rejects non-executable fixture_only/local_only dataset rows and userHint refusal, retrying to recover", async () => {
    const { modelFactory, prompts, getCallCount } = createMockModelFactory((_prompt, idx) => {
      if (idx === 0) {
        return {
          content: JSON.stringify({
            datasets: [
              {
                name: "星辰优选-极速退款命令与频控夹具",
                module: "Refunds",
                description: "沿用批准用例编号，不以沙盒预置订单替换。",
                columns: [{ name: "order_id" }],
                rows: [
                  {
                    id: "row-1",
                    name: "虚拟单号行",
                    enabled: true,
                    tags: ["TC-014", "over500"],
                    variables: { order_id: "O_014" },
                  },
                ],
              },
            ],
          }),
          usage: { input_tokens: 100, output_tokens: 60, total_tokens: 160 },
        };
      }
      if (idx === 1) {
        return {
          content: JSON.stringify({
            datasets: [
              {
                name: "星辰优选-极速退款边界数据",
                module: "Refunds",
                description: "使用沙盒预置订单的退款测试数据",
                columns: [{ name: "order_id" }],
                rows: [
                  {
                    id: "row-1",
                    name: "纸面夹具行",
                    enabled: true,
                    tags: ["TC-014", "fixture_only"],
                    variables: { order_id: "ORD-V5-OVER500" },
                  },
                ],
              },
            ],
          }),
          usage: { input_tokens: 110, output_tokens: 65, total_tokens: 175 },
        };
      }
      return {
        content: JSON.stringify({
          datasets: [
            {
              name: "星辰优选-极速退款边界与门禁数据",
              module: "Refunds",
              description: "对齐星辰沙盒预置订单与 POST /v1/refunds/instant 契约的退款测试数据",
              columns: [
                { name: "order_id", description: "沙盒预置订单号" },
                { name: "refund_amount", description: "退款金额" },
              ],
              rows: [
                {
                  id: "row-1",
                  name: "V5超额退款硬上限拦截",
                  enabled: true,
                  tags: ["TC-014", "over500", "boundary"],
                  variables: {
                    order_id: "ORD-V5-OVER500",
                    refund_amount: 680,
                    refund_type: "RETURN_AND_REFUND",
                    user_confirmed: true,
                    expected_status: 400,
                    expected_error_code: "ERR_AMOUNT_EXCEEDED",
                  },
                },
              ],
            },
          ],
        }),
        usage: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
      };
    });

    const result = await generateDatasetsWithAi({
      projectId: "proj-starmall",
      approvedSuiteId: "suite-v2-01",
      testCases: [makeTestCase(14, { module: "Refunds", title: "V5 提额草案不得覆盖 500 红线" })],
      endpoints: STARMALL_ENDPOINTS,
      existingDatasets: [],
      userHint: "星辰沙盒已有预置订单：ORD-V5-OVER500（V5 自营 680元 已签收）",
      modelSettings: DEFAULT_MODEL_SETTINGS,
      modelFactory,
    });

    expect(getCallCount()).toBe(3);
    expect(prompts[0]).toContain("用户造数指引（最高优先级");
    expect(prompts[1]).toContain("userHint");
    expect(prompts[2]).toContain("fixture_only");
    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0].rows[0].variables.order_id).toBe("ORD-V5-OVER500");
  });

  it("rejects empty testCases explicitly", async () => {
    await expect(
      generateDatasetsWithAi({
        projectId: "proj-starmall",
        approvedSuiteId: "suite-v2-01",
        testCases: [],
        endpoints: STARMALL_ENDPOINTS,
        existingDatasets: [],
        modelSettings: DEFAULT_MODEL_SETTINGS,
      }),
    ).rejects.toThrow(/测试用例/);
  });
});
