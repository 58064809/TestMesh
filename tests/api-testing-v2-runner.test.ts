import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SCHEMATHESIS_VERSION } from "../server/schemathesis.js";
import {
  buildSchemathesisArgsV2,
  parseSchemathesisJUnitV2,
  redactSchemathesisText,
  resolveContractRunModeV2,
  runSchemathesisV2,
} from "../server/api-testing-v2/schemathesis-runner.js";
import type {
  ApiV2ContractRunRecord,
  ApiV2SpecRecord,
  SaveContractRunInput,
} from "../server/api-testing-v2/store.js";
import {
  API_V2_DEFAULT_TIMEOUT_MS,
  API_V2_MAX_FOREACH_ITEMS,
  API_V2_MAX_HTTP_REQUESTS,
  API_V2_MAX_NESTING_DEPTH,
  API_V2_MAX_YAML_BYTES,
  API_V2_YAML_FORMAT,
  REDACTED_PLACEHOLDER,
  ApiDatasetInputSchema,
  ApiEndpointInputSchema,
  ApiScenarioDocumentV2Schema,
  RuntimeAuthInputSchema,
  assertNoSensitiveKeys,
  assertScenarioNoPersistedSecrets,
  computeContentSha256,
  extractScenarioReferences,
  isSensitiveKey,
  parseScenarioYamlV2,
  redactHeaders,
  serializeScenarioYamlV2,
  validateTargetBaseUrl,
  type ApiScenarioDocumentV2,
} from "../server/api-testing-v2/schema.js";
import {
  matchEndpointPathTemplate,
  parseOpenApi3Rich,
} from "../server/api-testing-v2/openapi-parser.js";
import {
  evaluateCondition,
  evaluateJsonPath,
  interpolateValue,
  validateJsonSchemaSubset,
  type GeneratorContext,
} from "../server/api-testing-v2/expression.js";
import {
  runApiScenarioV2,
  runComponentRefsV2,
  type ResolvedComponentV2,
  type ResolvedDatasetV2,
  type ResolvedEndpointV2,
} from "../server/api-testing-v2/runner.js";
import {
  generateDatasetFromEndpointSchema,
  generateDatasetFromFieldRules,
  type DataFactoryFieldRule,
} from "../server/api-testing-v2/data-factory.js";

describe("API Testing V2 Protocol Schema & YAML Codec", () => {
  it("exports required protocol constants", () => {
    expect(API_V2_YAML_FORMAT).toBe("testmesh-api/v2");
    expect(API_V2_MAX_YAML_BYTES).toBe(512 * 1024);
    expect(API_V2_MAX_NESTING_DEPTH).toBe(3);
    expect(API_V2_MAX_HTTP_REQUESTS).toBe(500);
    expect(API_V2_MAX_FOREACH_ITEMS).toBe(100);
    expect(REDACTED_PLACEHOLDER).toBe("***REDACTED***");
  });

  it("round-trips YAML preserving endpoint_ref, dataset_ref, setup/teardown, if, foreach, include, captures, and json_schema assertions", () => {
    const sourceYaml = `
format: testmesh-api/v2
name: 售后退款主链路回归
description: 覆盖创建退款、状态校验与批量明细检查
asset_kind: testcase
dataset_ref: ds_refund_cases
dataset_id: ds-uuid-001
setup_refs:
  - comp_login_setup
teardown_refs:
  - comp_cleanup_refund
variables:
  currency: CNY
  max_retry: 2
data_driven:
  continue_on_failure: true
  cases:
    - id: case_1
      name: 正常小额退款
      enabled: true
      tags:
        - smoke
        - p0
      variables:
        order_id: O_014
        refund_amount: 88.5
steps:
  - kind: include
    id: step_inc_1
    name: 预热订单上下文
    component_ref: comp_prepare_order
    component_lineage_id: lin-order-001
    inputs:
      order_id: "{{order_id}}"
    continue_on_failure: false
  - kind: request
    id: step_req_1
    name: 发起极速退款
    endpoint_ref: POST /v1/refunds
    endpoint_id: ep-refund-create
    request:
      headers:
        X-Request-Id: req-001
      query:
        dry_run: false
      json:
        order_id: "{{order_id}}"
        amount: "{{refund_amount}}"
      timeout_ms: 8000
      follow_redirects: false
    expected_status:
      - 200
      - 201
    retries: 2
    retry_delay_ms: 300
    delay_ms: 100
    captures:
      - name: refund_id
        type: jsonpath
        expression: $.data.refund_id
        default_value: ""
      - name: trace_header
        type: header
        expression: x-trace-id
    assertions:
      - type: status
        operator: "=="
        expected: 200
      - type: json_schema
        schema:
          type: object
          required:
            - code
            - data
          properties:
            code:
              type: integer
            data:
              type: object
        message: 响应结构须符合退款契约
  - kind: if
    id: step_if_1
    name: 退款成功时检查详情与明细
    condition: "refund_id != ''"
    then:
      - kind: foreach
        id: step_loop_1
        name: 遍历校验退款子项
        items: "{{refund_items}}"
        item_var: refund_item
        index_var: item_idx
        steps:
          - kind: request
            name: 查询单个子项
            request:
              method: GET
              path: /v1/refunds/{{refund_id}}/items/{{refund_item}}
            expected_status: 200
    else:
      - kind: include
        name: 记录失败审计
        component_ref: comp_log_failure
`;

    const parsed: ApiScenarioDocumentV2 = parseScenarioYamlV2(sourceYaml);
    expect(parsed.format).toBe("testmesh-api/v2");
    expect(parsed.asset_kind).toBe("testcase");
    expect(parsed.dataset_ref).toBe("ds_refund_cases");
    expect(parsed.dataset_id).toBe("ds-uuid-001");
    expect(parsed.setup_refs).toEqual(["comp_login_setup"]);
    expect(parsed.teardown_refs).toEqual(["comp_cleanup_refund"]);
    expect(parsed.steps).toHaveLength(3);

    const serialized = serializeScenarioYamlV2(parsed);
    const reparsed = parseScenarioYamlV2(serialized);

    expect(reparsed).toEqual(parsed);
    const reqStep = reparsed.steps[1];
    expect(reqStep.kind).toBe("request");
    if (reqStep.kind === "request") {
      expect(reqStep.endpoint_ref).toBe("POST /v1/refunds");
      expect(reqStep.captures?.[0]).toEqual({
        name: "refund_id",
        type: "jsonpath",
        expression: "$.data.refund_id",
        default_value: "",
      });
      expect(reqStep.assertions?.[1]?.type).toBe("json_schema");
      expect(reqStep.assertions?.[1]?.schema).toEqual({
        type: "object",
        required: ["code", "data"],
        properties: {
          code: { type: "integer" },
          data: { type: "object" },
        },
      });
    }
  });

  it("rejects absolute URLs in request.path and ApiEndpointInputSchema.path", () => {
    const absoluteUrlYaml = `
format: testmesh-api/v2
name: 非法绝对 URL
steps:
  - kind: request
    name: SSRF 探测
    request:
      method: GET
      path: https://evil.example/v1/x
`;
    expect(() => parseScenarioYamlV2(absoluteUrlYaml)).toThrow(/相对路径|\//);

    const missingLeadingSlashYaml = `
format: testmesh-api/v2
name: 缺少前导斜杠
steps:
  - kind: request
    name: 相对路径未以斜杠开头
    request:
      method: GET
      path: v1/orders
`;
    expect(() => parseScenarioYamlV2(missingLeadingSlashYaml)).toThrow();

    expect(() =>
      ApiEndpointInputSchema.parse({
        sourceKind: "manual",
        name: "Evil Endpoint",
        method: "GET",
        path: "https://evil.example/v1/x",
      }),
    ).toThrow();

    const protocolRelativeYaml = `
format: testmesh-api/v2
name: 协议相对 URL 绕过
steps:
  - kind: request
    name: Protocol-relative SSRF
    request:
      method: GET
      path: //evil.example/v1/x
`;
    expect(() => parseScenarioYamlV2(protocolRelativeYaml)).toThrow(/相对路径|\//);

    const backslashPathYaml = `
format: testmesh-api/v2
name: 反斜杠路径绕过
steps:
  - kind: request
    name: Backslash SSRF
    request:
      method: GET
      path: "/\\\\evil.example/v1/x"
`;
    expect(() => parseScenarioYamlV2(backslashPathYaml)).toThrow(/相对路径|\//);

    expect(() =>
      ApiEndpointInputSchema.parse({
        sourceKind: "manual",
        name: "Protocol-relative Endpoint",
        method: "GET",
        path: "//evil.example/v1/x",
      }),
    ).toThrow();
    expect(() =>
      ApiEndpointInputSchema.parse({
        sourceKind: "manual",
        name: "Backslash Endpoint",
        method: "GET",
        path: "/\\evil.example/v1/x",
      }),
    ).toThrow();
  });

  it("rejects YAML larger than 512 KB", () => {
    const oversizedPayload = "a".repeat(API_V2_MAX_YAML_BYTES + 100);
    const hugeYaml = `
format: testmesh-api/v2
name: 超大场景
description: "${oversizedPayload}"
steps:
  - kind: request
    name: Ping
    request:
      method: GET
      path: /health
`;
    expect(Buffer.byteLength(hugeYaml, "utf8")).toBeGreaterThan(API_V2_MAX_YAML_BYTES);
    expect(() => parseScenarioYamlV2(hugeYaml)).toThrow(/512\s*KB|524288|体积|大小/i);
  });

  it("rejects invalid variable names in variables, captures, and foreach", () => {
    const badVarYaml = `
format: testmesh-api/v2
name: 非法变量名
variables:
  1bad: value
steps:
  - kind: request
    name: Ping
    request:
      method: GET
      path: /health
`;
    expect(() => parseScenarioYamlV2(badVarYaml)).toThrow();

    const badHyphenVarYaml = `
format: testmesh-api/v2
name: 连字符变量名
variables:
  foo-bar: value
steps:
  - kind: request
    name: Ping
    request:
      method: GET
      path: /health
`;
    expect(() => parseScenarioYamlV2(badHyphenVarYaml)).toThrow();

    const badCaptureVarYaml = `
format: testmesh-api/v2
name: 非法提取变量名
steps:
  - kind: request
    name: Ping
    request:
      method: GET
      path: /health
    captures:
      - name: foo-bar
        type: body
`;
    expect(() => parseScenarioYamlV2(badCaptureVarYaml)).toThrow();

    const badForeachVarYaml = `
format: testmesh-api/v2
name: 非法循环变量名
steps:
  - kind: foreach
    name: Loop
    items: [1, 2]
    item_var: 1bad
    steps:
      - kind: request
        name: Ping
        request:
          method: GET
          path: /health
`;
    expect(() => parseScenarioYamlV2(badForeachVarYaml)).toThrow();
  });

  it("enforces control-flow nesting depth <= 3 (3 levels pass, 4 levels fail)", () => {
    const depth3Yaml = `
format: testmesh-api/v2
name: 3层嵌套合法
steps:
  - kind: if
    name: Level 1
    condition: "a == 1"
    then:
      - kind: foreach
        name: Level 2
        items: [1, 2]
        item_var: item
        steps:
          - kind: if
            name: Level 3
            condition: "item > 0"
            then:
              - kind: request
                name: Leaf request
                request:
                  method: GET
                  path: /v1/items/{{item}}
`;
    const parsedDepth3 = parseScenarioYamlV2(depth3Yaml);
    expect(parsedDepth3.steps).toHaveLength(1);

    const depth4Yaml = `
format: testmesh-api/v2
name: 4层嵌套超限
steps:
  - kind: if
    name: Level 1
    condition: "a == 1"
    then:
      - kind: foreach
        name: Level 2
        items: [1, 2]
        item_var: item
        steps:
          - kind: if
            name: Level 3
            condition: "item > 0"
            then:
              - kind: foreach
                name: Level 4
                items: [10, 20]
                item_var: sub_item
                steps:
                  - kind: request
                    name: Too deep request
                    request:
                      method: GET
                      path: /v1/items/{{sub_item}}
`;
    expect(() => parseScenarioYamlV2(depth4Yaml)).toThrow(/嵌套|depth|3/i);
  });

  it("rejects request step missing endpoint_ref/endpoint_id and complete request.method+request.path", () => {
    const missingAllYaml = `
format: testmesh-api/v2
name: 缺少请求目标
steps:
  - kind: request
    name: 空请求步骤
`;
    expect(() => parseScenarioYamlV2(missingAllYaml)).toThrow();

    const missingPathYaml = `
format: testmesh-api/v2
name: 只有 method 缺 path
steps:
  - kind: request
    name: 缺路径
    request:
      method: POST
`;
    expect(() => parseScenarioYamlV2(missingPathYaml)).toThrow();

    const missingMethodYaml = `
format: testmesh-api/v2
name: 只有 path 缺 method
steps:
  - kind: request
    name: 缺方法
    request:
      path: /v1/orders
`;
    expect(() => parseScenarioYamlV2(missingMethodYaml)).toThrow();

    const withEndpointIdOnlyYaml = `
format: testmesh-api/v2
name: 仅提供 endpoint_id 合法
steps:
  - kind: request
    name: 绑定端点 ID
    endpoint_id: ep-123
`;
    expect(() => parseScenarioYamlV2(withEndpointIdOnlyYaml)).not.toThrow();
  });

  it("validates RuntimeAuthInputSchema, ApiDatasetInputSchema, and reuses validateTargetBaseUrl", () => {
    expect(RuntimeAuthInputSchema.parse({ type: "none" })).toEqual({ type: "none" });
    expect(
      RuntimeAuthInputSchema.parse({ type: "bearer", token: "runtime-only-token" }).type,
    ).toBe("bearer");
    expect(() => RuntimeAuthInputSchema.parse({ type: "bearer" })).toThrow();

    const ds = ApiDatasetInputSchema.parse({
      name: "Refund Dataset",
      module: "refunds",
      columns: [{ name: "order_id", description: "订单号" }],
      rows: [
        {
          id: "row-1",
          name: "正常单",
          enabled: true,
          tags: ["smoke"],
          variables: { order_id: "O_014" },
        },
      ],
    });
    expect(ds.rows).toHaveLength(1);

    expect(validateTargetBaseUrl("http://127.0.0.1:4100/")).toBe("http://127.0.0.1:4100");
    expect(() => validateTargetBaseUrl("ftp://invalid.example")).toThrow();
  });
});

describe("API Testing V2 Sensitive Redaction, References & Hashing", () => {
  it("redacts sensitive headers while preserving safe headers", () => {
    const redacted = redactHeaders({
      Authorization: "Bearer secret-jwt",
      Cookie: "sid=abc123",
      "X-API-Key": "sk-live-999",
      "Set-Cookie": "sid=xyz; HttpOnly",
      "X-Auth-Token": "tok-123",
      "Proxy-Authorization": "Basic dXNlcjpwYXNz",
      "X-Request-Id": "req-42",
      "Content-Type": "application/json",
      "X-Test-Case": "TC-001",
    });

    expect(redacted).toEqual({
      Authorization: REDACTED_PLACEHOLDER,
      Cookie: REDACTED_PLACEHOLDER,
      "X-API-Key": REDACTED_PLACEHOLDER,
      "Set-Cookie": REDACTED_PLACEHOLDER,
      "X-Auth-Token": REDACTED_PLACEHOLDER,
      "Proxy-Authorization": REDACTED_PLACEHOLDER,
      "X-Request-Id": "req-42",
      "Content-Type": "application/json",
      "X-Test-Case": "TC-001",
    });

    expect(isSensitiveKey("client_secret")).toBe(true);
    expect(isSensitiveKey("privateKey")).toBe(true);
    expect(isSensitiveKey("access_key")).toBe(true);
    expect(isSensitiveKey("user_credential")).toBe(true);
    expect(isSensitiveKey("order_id")).toBe(false);
  });

  it("assertNoSensitiveKeys rejects password and apiKey while allowing safe variables", () => {
    expect(() =>
      assertNoSensitiveKeys({ order_id: "O_014", amount: 100 }, "dataset row"),
    ).not.toThrow();

    expect(() =>
      assertNoSensitiveKeys({ username: "tester", password: "secret" }, "dataset row"),
    ).toThrow(/password/i);

    expect(() =>
      assertNoSensitiveKeys({ apiKey: "my-key" }, "environment variables"),
    ).toThrow(/apiKey/i);

    expect(() =>
      assertNoSensitiveKeys({ nested: { bearer_token: "abc" } }, "dataset row"),
    ).toThrow(/bearer_token/i);
  });

  it("extractScenarioReferences recursively collects and deduplicates sorted refs across all branches", () => {
    const doc = ApiScenarioDocumentV2Schema.parse({
      format: "testmesh-api/v2",
      name: "全量引用提取测试",
      dataset_ref: "ds_orders",
      dataset_id: "ds-id-1",
      setup_refs: ["comp_z_setup", "comp_a_setup"],
      teardown_refs: ["comp_cleanup", "comp_a_setup"],
      steps: [
        {
          kind: "request",
          name: "Top Request",
          endpoint_ref: "POST /v1/orders",
          endpoint_id: "ep-2",
        },
        {
          kind: "if",
          name: "Branch",
          condition: "ok == true",
          then: [
            {
              kind: "include",
              name: "Include in then",
              component_ref: "comp_verify",
              component_lineage_id: "lin-2",
            },
            {
              kind: "foreach",
              name: "Loop in then",
              items: [1, 2],
              item_var: "it",
              steps: [
                {
                  kind: "request",
                  name: "Loop inline req",
                  request: { method: "GET", path: "/v1/items/{{it}}" },
                },
                {
                  kind: "request",
                  name: "Loop bound req",
                  endpoint_ref: "GET /v1/orders/{order_id}",
                  endpoint_id: "ep-1",
                },
              ],
            },
          ],
          else: [
            {
              kind: "include",
              name: "Include in else",
              component_ref: "comp_fallback",
              component_lineage_id: "lin-1",
            },
            {
              kind: "request",
              name: "Else inline req",
              request: { method: "POST", path: "/v1/audit" },
            },
          ],
        },
      ],
    });

    const refs = extractScenarioReferences(doc);
    expect(refs).toEqual({
      endpointRefs: ["GET /v1/orders/{order_id}", "POST /v1/orders"],
      endpointIds: ["ep-1", "ep-2"],
      datasetRefs: ["ds_orders"],
      datasetIds: ["ds-id-1"],
      componentRefs: [
        "comp_a_setup",
        "comp_cleanup",
        "comp_fallback",
        "comp_verify",
        "comp_z_setup",
      ],
      componentLineageIds: ["lin-1", "lin-2"],
      inlinePaths: ["/v1/audit", "/v1/items/{{it}}"],
    });
  });

  it("computeContentSha256 is deterministic and key-order invariant for nested objects", () => {
    const objA = {
      b: 2,
      a: { y: [1, { d: 4, c: 3 }], x: "hello" },
      c: true,
    };
    const objB = {
      c: true,
      a: { x: "hello", y: [1, { c: 3, d: 4 }] },
      b: 2,
    };
    const objDifferent = {
      c: false,
      a: { x: "hello", y: [1, { c: 3, d: 4 }] },
      b: 2,
    };

    const hashA = computeContentSha256(objA);
    const hashB = computeContentSha256(objB);
    const hashDiff = computeContentSha256(objDifferent);

    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashDiff);
    expect(computeContentSha256("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });
});

describe("API Testing V2 OpenAPI 3.x Rich Parser & Path Matcher", () => {
  it("resolves nested and cyclic local $ref, extracts params/schemas, and synthesizes defaultBody", () => {
    const openApiYaml = `
openapi: 3.0.3
info:
  title: StarMall After-Sales API
  version: "1.2.0"
paths:
  /v1/orders/{order_id}/refund:
    parameters:
      - name: order_id
        in: path
        required: true
        description: 订单编号
        schema:
          type: string
        example: O_014
      - name: X-Tenant-Id
        in: header
        required: false
        schema:
          type: string
          default: tenant_default
    post:
      operationId: createOrderRefund
      summary: 创建订单退款
      tags:
        - refunds
      parameters:
        - name: X-Tenant-Id
          in: header
          required: true
          schema:
            type: string
            example: tenant_override
        - name: dry_run
          in: query
          required: false
          schema:
            type: boolean
            default: false
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/RefundRequest"
      responses:
        "200":
          description: 成功
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/RefundResponse"
        "400":
          description: 参数错误
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/ErrorResponse"
  /v1/categories/tree:
    get:
      operationId: getCategoryTree
      summary: 获取递归类目树
      responses:
        "200":
          description: 类目树
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/CategoryNode"
components:
  schemas:
    Money:
      type: object
      properties:
        amount:
          type: number
          example: 99.5
        currency:
          type: string
          enum:
            - CNY
            - USD
    RefundRequest:
      type: object
      required:
        - reason
        - payout
      properties:
        reason:
          type: string
          default: 尺码不合适
        urgent:
          type: boolean
        retry_count:
          type: integer
        payout:
          $ref: "#/components/schemas/Money"
        tags:
          type: array
          items:
            type: string
    RefundResponse:
      type: object
      properties:
        refund_id:
          type: string
        status:
          type: string
    ErrorResponse:
      type: object
      properties:
        code:
          type: string
        message:
          type: string
    CategoryNode:
      type: object
      properties:
        id:
          type: string
        parent:
          $ref: "#/components/schemas/CategoryNode"
        children:
          type: array
          items:
            $ref: "#/components/schemas/CategoryNode"
`;

    const parsed = parseOpenApi3Rich(openApiYaml);
    expect(parsed.name).toBe("StarMall After-Sales API");
    expect(parsed.version).toBe("1.2.0");
    expect(parsed.openapiVersion).toBe("3.0.3");
    expect(parsed.operations).toHaveLength(2);

    const refundOp = parsed.operations.find((op) => op.operationId === "createOrderRefund");
    expect(refundOp).toBeDefined();
    expect(refundOp?.method).toBe("POST");
    expect(refundOp?.path).toBe("/v1/orders/{order_id}/refund");
    expect(refundOp?.module).toBe("refunds");
    expect(refundOp?.deprecated).toBe(false);

    // Merged path-level + operation-level parameters (operation overrides X-Tenant-Id)
    expect(refundOp?.parameters).toHaveLength(3);
    const tenantParam = refundOp?.parameters.find((p) => p.name === "X-Tenant-Id");
    expect(tenantParam?.required).toBe(true);
    expect(tenantParam?.example).toBe("tenant_override");
    expect(refundOp?.defaultHeaders).toEqual({ "X-Tenant-Id": "tenant_override" });
    expect(refundOp?.defaultQuery).toEqual({ dry_run: "false" });

    // Resolved nested requestSchema & responseSchemas
    expect(refundOp?.requestSchema).toMatchObject({
      type: "object",
      properties: {
        payout: {
          type: "object",
          properties: {
            amount: { type: "number", example: 99.5 },
            currency: { type: "string", enum: ["CNY", "USD"] },
          },
        },
      },
    });
    expect(refundOp?.responseSchemas["200"]).toMatchObject({
      type: "object",
      properties: { refund_id: { type: "string" } },
    });
    expect(refundOp?.responseSchemas["400"]).toMatchObject({
      type: "object",
      properties: { code: { type: "string" } },
    });

    // Synthesized defaultBody
    expect(refundOp?.defaultBody).toEqual({
      reason: "尺码不合适",
      urgent: false,
      retry_count: 0,
      payout: {
        amount: 99.5,
        currency: "CNY",
      },
      tags: [""],
    });

    // Cyclic self-ref resolves without crashing and derives module from non-version path segment
    const treeOp = parsed.operations.find((op) => op.operationId === "getCategoryTree");
    expect(treeOp).toBeDefined();
    expect(treeOp?.module).toBe("categories");
    expect(treeOp?.responseSchemas["200"]).toBeDefined();
  });

  it("rejects Swagger 2.0 with explicit OpenAPI 3.x conversion message", () => {
    const swagger2 = `
swagger: "2.0"
info:
  title: Legacy API
  version: "1.0"
paths:
  /pets:
    get:
      responses:
        "200":
          description: ok
`;
    expect(() => parseOpenApi3Rich(swagger2)).toThrow(/Swagger 2\.0.*OpenAPI 3/i);

    const unquotedSwagger2 = `
swagger: 2.0
info:
  title: Legacy Unquoted API
  version: 1.0
paths:
  /pets:
    get:
      responses:
        "200":
          description: ok
`;
    expect(() => parseOpenApi3Rich(unquotedSwagger2)).toThrow(/Swagger 2\.0.*OpenAPI 3/i);
  });

  it("supports OpenAPI 3.1 JSON, resolves shared DAG $refs independently, skips sensitive defaultHeaders, and rejects 0-operation or absolute-path specs", () => {
    const openApi31Json = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Orders V3.1", version: "2.0.0" },
      paths: {
        "/v2/shipments": {
          post: {
            operationId: "createShipment",
            parameters: [
              {
                name: "Authorization",
                in: "header",
                schema: { type: "string", example: "Bearer leaked-secret" },
              },
              {
                name: "X-Channel",
                in: "header",
                schema: { type: "string", example: "miniapp" },
              },
              {
                name: "api_key",
                in: "query",
                schema: { type: "string", example: "sk-leaked-query-key" },
              },
              {
                name: "access_token",
                in: "query",
                schema: { type: "string", example: "tok-leaked-query" },
              },
              {
                name: "expand",
                in: "query",
                schema: { type: "string", example: "items" },
              },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      billing: { $ref: "#/components/schemas/Address" },
                      shipping: { $ref: "#/components/schemas/Address" },
                      note: { type: ["string", "null"] },
                      tree: { $ref: "#/components/schemas/TreeNode" },
                    },
                  },
                },
              },
            },
            responses: {
              "201": { description: "Created" },
            },
          },
        },
      },
      components: {
        schemas: {
          Address: {
            type: "object",
            properties: {
              city: { type: "string", example: "Shanghai" },
            },
          },
          TreeNode: {
            type: "object",
            properties: {
              label: { type: "string" },
              next: { $ref: "#/components/schemas/TreeNode" },
            },
          },
        },
      },
    });

    const parsed = parseOpenApi3Rich(openApi31Json);
    expect(parsed.openapiVersion).toBe("3.1.0");
    expect(parsed.operations).toHaveLength(1);
    const op = parsed.operations[0];
    expect(op.module).toBe("shipments");
    expect(op.defaultHeaders).toEqual({ "X-Channel": "miniapp" });
    expect(op.defaultQuery).toEqual({ expand: "items" });
    expect(op.defaultBody).toEqual({
      billing: { city: "Shanghai" },
      shipping: { city: "Shanghai" },
      note: "",
      tree: { label: "", next: null },
    });

    const emptyPathsSpec = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Empty", version: "1.0.0" },
      paths: {},
    });
    expect(() => parseOpenApi3Rich(emptyPathsSpec)).toThrow(/operation/i);

    const absolutePathSpec = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Bad Path", version: "1.0.0" },
      paths: {
        "https://evil.example/v1/x": {
          get: { responses: { "200": { description: "ok" } } },
        },
      },
    });
    expect(() => parseOpenApi3Rich(absolutePathSpec)).toThrow(/相对路径|\//);

    const protocolRelativeOpenApi = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Bad Protocol-Relative Path", version: "1.0.0" },
      paths: {
        "//evil.example/v1/x": {
          get: { responses: { "200": { description: "ok" } } },
        },
      },
    });
    expect(() => parseOpenApi3Rich(protocolRelativeOpenApi)).toThrow(/相对路径|\//);

    const backslashOpenApi = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Bad Backslash Path", version: "1.0.0" },
      paths: {
        "/\\evil.example/v1/x": {
          get: { responses: { "200": { description: "ok" } } },
        },
      },
    });
    expect(() => parseOpenApi3Rich(backslashOpenApi)).toThrow(/相对路径|\//);
  });

  it("matches OpenAPI path templates accurately including query strings and segment count mismatches", () => {
    expect(matchEndpointPathTemplate("/v1/orders/{order_id}", "/v1/orders/O_014")).toBe(true);
    expect(
      matchEndpointPathTemplate("/v1/orders/{order_id}", "/v1/orders/O_014?expand=true"),
    ).toBe(true);
    expect(
      matchEndpointPathTemplate(
        "/v1/orders/{order_id}",
        "/v1/orders/O_014?callback=https://app.example/cb",
      ),
    ).toBe(true);
    expect(matchEndpointPathTemplate("/v1/orders/{order_id}", "/v1/orders/O_014/")).toBe(true);
    expect(
      matchEndpointPathTemplate("/v1/orders/{order_id}/items/{item_id}", "/v1/orders/O_014/items/I_9"),
    ).toBe(true);
    expect(matchEndpointPathTemplate("/v1/orders/{order_id}", "/v1/orders/O_014/items")).toBe(
      false,
    );
    expect(matchEndpointPathTemplate("/v1/orders/{order_id}", "/v1/orders/")).toBe(false);
    expect(
      matchEndpointPathTemplate("/v1/orders/{order_id}", "https://evil.example/v1/orders/O_014"),
    ).toBe(false);
    expect(
      matchEndpointPathTemplate("/v1/orders/{order_id}", "//evil.example/v1/orders/O_014"),
    ).toBe(false);
    expect(
      matchEndpointPathTemplate("/v1/orders/{order_id}", "/\\evil.example/v1/orders/O_014"),
    ).toBe(false);
    expect(
      matchEndpointPathTemplate("//evil.example/{order_id}", "//evil.example/O_014"),
    ).toBe(false);
  });

  it("sanitizes literal sensitive keys in OpenAPI defaultBody into safe ${key} templates", () => {
    const authSpec = `openapi: 3.0.3
info:
  title: Auth Sandbox
  version: 1.0.0
paths:
  /v1/auth/token:
    post:
      operationId: issueAuthToken
      tags: [Auth]
      summary: Issue token
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                client_id:
                  type: string
                client_secret:
                  type: string
                existing_template_token:
                  type: string
                redacted_password:
                  type: string
                nullable_secret:
                  type: string
                  nullable: true
                nested:
                  type: object
                  properties:
                    api_key:
                      type: string
                    safe_label:
                      type: string
                items:
                  type: array
                  items:
                    type: object
                    properties:
                      access_token:
                        type: string
                      name:
                        type: string
            example:
              client_id: starmall-qa
              client_secret: sandbox-secret
              existing_template_token: "\${custom_token}"
              redacted_password: "${REDACTED_PLACEHOLDER}"
              nullable_secret: null
              nested:
                api_key: literal-api-key-999
                safe_label: keep-me
              items:
                - access_token: raw-item-token
                  name: entry-1
      responses:
        "200":
          description: OK
`;

    const parsed = parseOpenApi3Rich(authSpec);
    expect(parsed.operations).toHaveLength(1);
    expect(parsed.operations[0].defaultBody).toEqual({
      client_id: "starmall-qa",
      client_secret: "${client_secret}",
      existing_template_token: "${custom_token}",
      redacted_password: REDACTED_PLACEHOLDER,
      nullable_secret: null,
      nested: {
        api_key: "${api_key}",
        safe_label: "keep-me",
      },
      items: [
        {
          access_token: "${access_token}",
          name: "entry-1",
        },
      ],
    });
  });
});

// ============================================================================
// Task 2: Safe Expression Engine, JSONPath/JSON-Schema & Deterministic Runner
// ============================================================================

async function startTestHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      Promise.resolve(handler(req, res, bodyText)).catch((err: unknown) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("API Testing V2 Safe Expression Engine", () => {
  it("interpolates variables with type preservation, embedded strings, nested structures, and built-in generators", () => {
    const fixedDate = new Date("2026-05-01T12:30:45.678Z");
    const generatorCtx: GeneratorContext = {
      now: fixedDate,
      uuid: () => "11111111-2222-4333-8444-555555555555",
      randomInt: (min, max) => {
        expect(min).toBe(1);
        expect(max).toBe(10);
        return 7;
      },
    };

    const vars = {
      amount: 500,
      is_vip: true,
      empty_note: null,
      order: { id: "O_014", tags: ["smoke", "p0"] },
      items: [{ sku: "SKU_99" }],
      dynamic_key: "custom_field",
    };

    // Type preservation for standalone expressions
    expect(interpolateValue("${amount}", vars, generatorCtx)).toBe(500);
    expect(interpolateValue("${is_vip}", vars, generatorCtx)).toBe(true);
    expect(interpolateValue("${empty_note}", vars, generatorCtx)).toBeNull();
    expect(interpolateValue("${order.tags}", vars, generatorCtx)).toEqual(["smoke", "p0"]);

    // Embedded string interpolation
    expect(interpolateValue("/v1/orders/${order.id}/items/${items[0].sku}", vars, generatorCtx)).toBe(
      "/v1/orders/O_014/items/SKU_99",
    );

    // Built-in generators
    expect(interpolateValue("${uuid()}", vars, generatorCtx)).toBe(
      "11111111-2222-4333-8444-555555555555",
    );
    expect(interpolateValue("${timestamp()}", vars, generatorCtx)).toBe(
      Math.floor(fixedDate.getTime() / 1000),
    );
    expect(interpolateValue("${timestamp_ms()}", vars, generatorCtx)).toBe(fixedDate.getTime());
    expect(interpolateValue("${now_iso()}", vars, generatorCtx)).toBe("2026-05-01T12:30:45.678Z");
    expect(interpolateValue("${random_int(1, 10)}", vars, generatorCtx)).toBe(7);
    expect(interpolateValue("req-${uuid()}-${timestamp()}", vars, generatorCtx)).toBe(
      `req-11111111-2222-4333-8444-555555555555-${Math.floor(fixedDate.getTime() / 1000)}`,
    );

    // Recursive object/array interpolation including templated keys
    expect(
      interpolateValue(
        {
          order_id: "${order.id}",
          amount: "${amount}",
          "${dynamic_key}": ["${items[0].sku}", "${random_int(1,10)}"],
        },
        vars,
        generatorCtx,
      ),
    ).toEqual({
      order_id: "O_014",
      amount: 500,
      custom_field: ["SKU_99", 7],
    });

    // Default generatorCtx works without overrides
    const realRand = interpolateValue("${random_int(5, 8)}", {});
    expect(typeof realRand).toBe("number");
    expect(realRand as number).toBeGreaterThanOrEqual(5);
    expect(realRand as number).toBeLessThanOrEqual(8);

    // Missing variables throw explicitly
    expect(() => interpolateValue("${missing_var}", vars)).toThrow(/missing|undefined|missing_var/i);
    expect(() => interpolateValue("/v1/${order.nope}", vars)).toThrow(/missing|undefined|order\.nope/i);

    // Security: prototype access and arbitrary function calls rejected
    expect(() => interpolateValue("${__proto__}", vars)).toThrow(/forbidden|prototype|__proto__/i);
    expect(() => interpolateValue("${order.constructor}", vars)).toThrow(/forbidden|constructor/i);
    expect(() => interpolateValue("${process.exit()}", vars)).toThrow();
  });

  it("evaluates safe condition expressions and rejects function calls and prototype access", () => {
    const vars = {
      status: 200,
      amount: 150,
      tier: "gold",
      message: "refund approved successfully",
      order: { id: "O_1", items: [{ sku: "A1" }, { sku: "B2" }], note: null },
      allowed_tiers: ["gold", "platinum"],
      flag: false,
    };

    expect(evaluateCondition("status == 200", vars)).toBe(true);
    expect(evaluateCondition("status != 500", vars)).toBe(true);
    expect(evaluateCondition("amount > 100 and amount <= 150", vars)).toBe(true);
    expect(evaluateCondition("amount < 100 or tier == 'gold'", vars)).toBe(true);
    expect(evaluateCondition("amount >= 200 or (tier in allowed_tiers and not flag)", vars)).toBe(true);
    expect(evaluateCondition("'bronze' not in allowed_tiers", vars)).toBe(true);
    expect(evaluateCondition("tier in ['silver', 'gold']", vars)).toBe(true);
    expect(evaluateCondition("message contains 'approved'", vars)).toBe(true);
    expect(evaluateCondition("message not_contains 'failed'", vars)).toBe(true);
    expect(evaluateCondition("order.items[1].sku == 'B2'", vars)).toBe(true);
    expect(evaluateCondition("!flag and order.note == null", vars)).toBe(true);

    // Precedence: and binds tighter than or
    expect(evaluateCondition("true or false and false", vars)).toBe(true);
    expect(evaluateCondition("(true or false) and false", vars)).toBe(false);

    // Prefix & suffix exists
    expect(evaluateCondition("exists order.id", vars)).toBe(true);
    expect(evaluateCondition("order.id exists", vars)).toBe(true);
    expect(evaluateCondition("exists(order.id)", vars)).toBe(true);
    expect(evaluateCondition("not exists order.nonexistent", vars)).toBe(true);
    expect(evaluateCondition("order.nonexistent exists", vars)).toBe(false);

    // Reject arbitrary function calls & prototype access (even in short-circuited branches)
    expect(() => evaluateCondition("process.exit()", vars)).toThrow();
    expect(() => evaluateCondition("Math.random() > 0", vars)).toThrow();
    expect(() => evaluateCondition("false and process.exit()", vars)).toThrow();
    expect(() => evaluateCondition("order.__proto__ == null", vars)).toThrow();
    expect(() => evaluateCondition("true or order.constructor != null", vars)).toThrow();
    expect(() => evaluateCondition("exists order.prototype", vars)).toThrow();
  });
});

describe("API Testing V2 JSONPath & JSON-Schema Subset Evaluator", () => {
  it("evaluates JSONPath expressions including dot, bracket keys, array index, negative index, wildcard, and descent", () => {
    const payload = {
      data: {
        order_id: "O_014",
        "error-code": "E_LIMIT",
      },
      items: [
        { id: "i1", sku: "S1", price: 10 },
        { id: "i2", sku: "S2", price: 25 },
        { id: "i3", sku: "S3", price: 40 },
      ],
    };

    expect(evaluateJsonPath(payload, "$")).toEqual([payload]);
    expect(evaluateJsonPath(payload, "$.data.order_id")).toEqual(["O_014"]);
    expect(evaluateJsonPath(payload, "$.data['error-code']")).toEqual(["E_LIMIT"]);
    expect(evaluateJsonPath(payload, '$.data["error-code"]')).toEqual(["E_LIMIT"]);
    expect(evaluateJsonPath(payload, "$.items[0].sku")).toEqual(["S1"]);
    expect(evaluateJsonPath(payload, "$.items[-1].sku")).toEqual(["S3"]);
    expect(evaluateJsonPath(payload, "$.items[*].price")).toEqual([10, 25, 40]);
    expect(evaluateJsonPath(payload, "$..id")).toEqual(["i1", "i2", "i3"]);
    expect(evaluateJsonPath(payload, "$.nonexistent.path")).toEqual([]);

    expect(() => evaluateJsonPath(payload, "data.order_id")).toThrow(/\$/);
    expect(() => evaluateJsonPath(payload, "$.__proto__")).toThrow();
    expect(() => evaluateJsonPath(payload, "$.data['constructor']")).toThrow();
  });

  it("validates JSON Schema subset including required, type, maximum, enum, nullable, additionalProperties, and oneOf", () => {
    const schema: Record<string, unknown> = {
      type: "object",
      required: ["refund_id", "refund_amount", "status"],
      additionalProperties: false,
      properties: {
        refund_id: { type: "string", minLength: 3, pattern: "^RF_" },
        refund_amount: { type: "number", minimum: 0, maximum: 500 },
        status: { type: "string", enum: ["approved", "pending", "rejected"] },
        note: { type: "string", nullable: true },
        retry_count: { type: ["integer", "null"] },
        items: {
          type: "array",
          minItems: 1,
          items: {
            oneOf: [
              { type: "string" },
              { type: "integer", minimum: 1 },
            ],
          },
        },
      },
    };

    const ok = validateJsonSchemaSubset(
      {
        refund_id: "RF_001",
        refund_amount: 120.5,
        status: "approved",
        note: null,
        retry_count: 2,
        items: ["sku-1", 42],
      },
      schema,
    );
    expect(ok).toEqual({ valid: true, errors: [] });

    const fail = validateJsonSchemaSubset(
      {
        refund_id: "BAD",
        refund_amount: 600,
        status: "unknown",
        retry_count: 1.5,
        extra_field: true,
        items: [true],
      },
      schema,
    );
    expect(fail.valid).toBe(false);
    expect(fail.errors.some((e) => e.includes("$.refund_amount") && e.includes("500"))).toBe(true);
    expect(fail.errors.some((e) => e.includes("$.status"))).toBe(true);
    expect(fail.errors.some((e) => e.includes("$.retry_count"))).toBe(true);
    expect(fail.errors.some((e) => e.includes("$.extra_field"))).toBe(true);
    expect(fail.errors.some((e) => e.includes("$.items[0]"))).toBe(true);

    // oneOf fails when matching more than one branch
    const multiMatchOneOf = validateJsonSchemaSubset(10, {
      oneOf: [{ type: "number" }, { type: "integer" }],
    });
    expect(multiMatchOneOf.valid).toBe(false);
  });
});

describe("API Testing V2 Deterministic HTTP Runner", () => {
  it("runs multi-step scenario with endpoint_ref, defaultBody merge, capture chaining, and responseSchemas validation (pass & fail)", async () => {
    const receivedBodies: unknown[] = [];
    const server = await startTestHttpServer((req, res, bodyText) => {
      if (req.method === "POST" && req.url === "/v1/refunds/instant") {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>;
        receivedBodies.push(parsed);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("X-Trace-Id", "trace-xyz");
        res.end(
          JSON.stringify({
            refund_id: `RF_${String(parsed.order_id)}`,
            refund_amount: parsed.amount,
            currency: parsed.currency,
            status: "approved",
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/v1/refunds/RF_O_014")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            refund_id: "RF_O_014",
            refund_amount: 88,
            status: "approved",
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/v1/refunds/bad-schema") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ refund_id: "RF_BAD", refund_amount: 9999 }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      const endpointsByKey: Record<string, ResolvedEndpointV2> = {
        "POST /v1/refunds/instant": {
          id: "ep-create-refund",
          method: "POST",
          path: "/v1/refunds/instant",
          defaultHeaders: { "X-Channel": "miniapp" },
          defaultBody: { currency: "CNY", reason: "default_reason" },
          responseSchemas: {
            "200": {
              type: "object",
              required: ["refund_id", "refund_amount", "status"],
              properties: {
                refund_id: { type: "string" },
                refund_amount: { type: "number", maximum: 500 },
                status: { type: "string", enum: ["approved", "pending"] },
              },
            },
          },
        },
        "GET /v1/refunds/bad-schema": {
          id: "ep-bad-schema",
          method: "GET",
          path: "/v1/refunds/bad-schema",
          responseSchemas: {
            "200": {
              type: "object",
              required: ["refund_id", "refund_amount", "status"],
              properties: {
                refund_id: { type: "string" },
                refund_amount: { type: "number", maximum: 500 },
                status: { type: "string" },
              },
            },
          },
        },
      };

      const passingDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "极速退款主链路",
        variables: { order_id: "O_014", refund_amount: 88 },
        steps: [
          {
            kind: "request",
            name: "发起退款",
            endpoint_ref: "POST /v1/refunds/instant",
            request: {
              json: { order_id: "${order_id}", amount: "${refund_amount}" },
            },
            expected_status: 200,
            captures: [
              { name: "refund_id", type: "jsonpath", expression: "$.refund_id" },
              { name: "trace_id", type: "header", expression: "x-trace-id" },
            ],
            assertions: [
              { type: "json_schema" },
              { type: "jsonpath", expression: "$.currency", operator: "==", expected: "CNY" },
            ],
          },
          {
            kind: "request",
            name: "查询退款详情",
            request: {
              method: "GET",
              path: "/v1/refunds/${refund_id}",
            },
            expected_status: 200,
            assertions: [
              { type: "jsonpath", expression: "$.refund_id", operator: "==", expected: "${refund_id}" },
            ],
          },
        ],
      });

      const passRes = await runApiScenarioV2({
        document: passingDoc,
        baseUrl: server.baseUrl,
        endpointsByKey,
      });

      expect(passRes.status).toBe("passed");
      expect(passRes.totalHttpRequests).toBe(2);
      expect(passRes.passedCases).toBe(1);
      expect(passRes.failedCases).toBe(0);
      expect(passRes.finalVariables.refund_id).toBe("RF_O_014");
      expect(passRes.finalVariables.trace_id).toBe("trace-xyz");
      // Verify defaultBody shallow merge preserved currency & reason while applying step json overrides
      expect(receivedBodies[0]).toEqual({
        currency: "CNY",
        reason: "default_reason",
        order_id: "O_014",
        amount: 88,
      });

      // Failing json_schema assertion against endpoint.responseSchemas
      const failingSchemaDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "契约校验失败用例",
        steps: [
          {
            kind: "request",
            name: "获取超限响应",
            endpoint_ref: "GET /v1/refunds/bad-schema",
            expected_status: 200,
            assertions: [{ type: "json_schema" }],
          },
        ],
      });
      const failRes = await runApiScenarioV2({
        document: failingSchemaDoc,
        baseUrl: server.baseUrl,
        endpointsByKey,
      });
      expect(failRes.status).toBe("failed");
      expect(failRes.items[0]?.assertions.some((a) => a.type === "json_schema" && !a.passed)).toBe(
        true,
      );

      // SSRF guard after template interpolation (variable injects protocol-relative URL)
      const ssrfDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "模板注入 SSRF 防护",
        variables: { injected: "/evil.example/steal" },
        steps: [
          {
            kind: "request",
            name: "恶意路径",
            request: {
              method: "GET",
              path: "/${injected}",
            },
          },
        ],
      });
      const ssrfRes = await runApiScenarioV2({
        document: ssrfDoc,
        baseUrl: server.baseUrl,
      });
      expect(ssrfRes.status).toBe("error");
      expect(ssrfRes.totalHttpRequests).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("iterates dataset_ref rows, skips disabled rows, and respects continue_on_failure", async () => {
    const visitedIds: string[] = [];
    const server = await startTestHttpServer((req, res) => {
      const id = (req.url ?? "").replace("/v1/check/", "");
      visitedIds.push(id);
      if (id === "FAIL_ROW") {
        res.statusCode = 400;
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, id }));
    });

    try {
      const datasetsByName: Record<string, ResolvedDatasetV2> = {
        ds_refund_matrix: {
          id: "ds-1",
          name: "ds_refund_matrix",
          rows: [
            { id: "r1", name: "row-1-fail", enabled: true, tags: [], variables: { item_id: "FAIL_ROW" } },
            { id: "r2", name: "row-2-disabled", enabled: false, tags: [], variables: { item_id: "SKIPPED" } },
            { id: "r3", name: "row-3-pass", enabled: true, tags: [], variables: { item_id: "OK_ROW" } },
          ],
        },
      };

      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "数据集迭代测试",
        dataset_ref: "ds_refund_matrix",
        data_driven: { cases: [], continue_on_failure: true },
        steps: [
          {
            kind: "request",
            name: "检查订单",
            request: { method: "GET", path: "/v1/check/${item_id}" },
            expected_status: 200,
          },
        ],
      });

      const result = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
        datasetsByName,
      });

      expect(visitedIds).toEqual(["FAIL_ROW", "OK_ROW"]);
      expect(result.status).toBe("failed");
      expect(result.dataCases).toHaveLength(2);
      expect(result.passedCases).toBe(1);
      expect(result.failedCases).toBe(1);
      expect(result.dataCases[0]?.name).toBe("row-1-fail");
      expect(result.dataCases[0]?.status).toBe("failed");
      expect(result.dataCases[1]?.name).toBe("row-3-pass");
      expect(result.dataCases[1]?.status).toBe("passed");
    } finally {
      await server.close();
    }
  });

  it("executes setup_refs, include (with inputs & captured vars), and ALWAYS executes teardown_refs when a main step fails", async () => {
    const callLog: string[] = [];
    const server = await startTestHttpServer((req, res) => {
      callLog.push(`${req.method} ${req.url}`);
      if (req.url === "/v1/setup") {
        res.statusCode = 200;
        res.end(JSON.stringify({ session_id: "S_100" }));
        return;
      }
      if (req.url?.startsWith("/v1/helper/")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ prepared_token: "P_200" }));
        return;
      }
      if (req.url === "/v1/main-fail") {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "boom" }));
        return;
      }
      if (req.url?.startsWith("/v1/teardown/")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ cleaned: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const componentsByName: Record<string, ResolvedComponentV2> = {
        comp_setup: {
          lineageId: "lin-setup",
          id: "comp-setup-v1",
          name: "comp_setup",
          document: ApiScenarioDocumentV2Schema.parse({
            format: "testmesh-api/v2",
            name: "comp_setup",
            asset_kind: "component",
            steps: [
              {
                kind: "request",
                name: "创建前置会话",
                request: { method: "POST", path: "/v1/setup" },
                expected_status: 200,
                captures: [{ name: "session_id", type: "jsonpath", expression: "$.session_id" }],
              },
            ],
          }),
        },
        comp_helper: {
          lineageId: "lin-helper",
          id: "comp-helper-v1",
          name: "comp_helper",
          document: ApiScenarioDocumentV2Schema.parse({
            format: "testmesh-api/v2",
            name: "comp_helper",
            asset_kind: "component",
            steps: [
              {
                kind: "request",
                name: "准备辅助数据",
                request: { method: "GET", path: "/v1/helper/${target_session}" },
                expected_status: 200,
                captures: [{ name: "prepared_token", type: "jsonpath", expression: "$.prepared_token" }],
              },
            ],
          }),
        },
        comp_teardown: {
          lineageId: "lin-teardown",
          id: "comp-teardown-v1",
          name: "comp_teardown",
          document: ApiScenarioDocumentV2Schema.parse({
            format: "testmesh-api/v2",
            name: "comp_teardown",
            asset_kind: "component",
            steps: [
              {
                kind: "request",
                name: "清理测试会话",
                request: { method: "DELETE", path: "/v1/teardown/${session_id}" },
                expected_status: 200,
              },
            ],
          }),
        },
      };

      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "含 setup/include/teardown 故障场景",
        setup_refs: ["comp_setup"],
        teardown_refs: ["comp_teardown"],
        steps: [
          {
            kind: "include",
            name: "调用子组件",
            component_ref: "comp_helper",
            inputs: { target_session: "${session_id}" },
          },
          {
            kind: "request",
            name: "主步骤故意失败",
            request: { method: "POST", path: "/v1/main-fail" },
            expected_status: 200,
          },
          {
            kind: "request",
            name: "不应执行的后续步骤",
            request: { method: "GET", path: "/v1/should-not-run" },
            expected_status: 200,
          },
        ],
      });

      const res = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
        componentsByName,
      });

      expect(res.status).toBe("failed");
      expect(callLog).toEqual([
        "POST /v1/setup",
        "GET /v1/helper/S_100",
        "POST /v1/main-fail",
        "DELETE /v1/teardown/S_100",
      ]);
      expect(res.finalVariables.session_id).toBe("S_100");
      expect(res.finalVariables.prepared_token).toBe("P_200");

      // Also verify runComponentRefsV2 helper directly (used by Suite before_all/after_all)
      const standaloneSetup = await runComponentRefsV2({
        componentRefs: ["comp_setup"],
        phase: "setup",
        baseUrl: server.baseUrl,
        variables: {},
        componentsByName,
      });
      expect(standaloneSetup.status).toBe("passed");
      expect(standaloneSetup.variables.session_id).toBe("S_100");
    } finally {
      await server.close();
    }
  });

  it("supports if and foreach control flow and rejects foreach > 100 items deterministically", async () => {
    const visitedPaths: string[] = [];
    const server = await startTestHttpServer((req, res) => {
      visitedPaths.push(req.url ?? "");
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "控制流测试",
        variables: {
          mode: "batch",
          skus: ["A1", "B2", "C3"],
        },
        steps: [
          {
            kind: "if",
            name: "判断批量模式",
            condition: "mode == 'batch'",
            then: [
              {
                kind: "foreach",
                name: "遍历 SKU",
                items: "${skus}",
                item_var: "sku",
                index_var: "idx",
                steps: [
                  {
                    kind: "request",
                    name: "检查 SKU",
                    request: { method: "GET", path: "/v1/skus/${sku}?idx=${idx}" },
                    expected_status: 200,
                  },
                ],
              },
            ],
            else: [
              {
                kind: "request",
                name: "单笔分支",
                request: { method: "GET", path: "/v1/single" },
                expected_status: 200,
              },
            ],
          },
        ],
      });

      const res = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
      });
      expect(res.status).toBe("passed");
      expect(visitedPaths).toEqual(["/v1/skus/A1?idx=0", "/v1/skus/B2?idx=1", "/v1/skus/C3?idx=2"]);

      // foreach > 100 items rejected deterministically
      visitedPaths.length = 0;
      const oversizedDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "foreach 超限测试",
        variables: {
          huge_list: Array.from({ length: API_V2_MAX_FOREACH_ITEMS + 1 }, (_, i) => i),
        },
        steps: [
          {
            kind: "foreach",
            name: "超长循环",
            items: "huge_list",
            item_var: "n",
            steps: [
              {
                kind: "request",
                name: "不该发出",
                request: { method: "GET", path: "/v1/item/${n}" },
              },
            ],
          },
        ],
      });

      const overRes = await runApiScenarioV2({
        document: oversizedDoc,
        baseUrl: server.baseUrl,
      });
      expect(overRes.status).toBe("error");
      expect(overRes.totalHttpRequests).toBe(0);
      expect(visitedPaths).toHaveLength(0);
      expect(overRes.error ?? overRes.items.map((i) => i.error).join(" ")).toMatch(/100|foreach/i);
    } finally {
      await server.close();
    }
  });

  it("Review Focus #1: detects cyclic component includes (A -> B -> A) and nesting > 3 with ZERO HTTP requests", async () => {
    let serverHitCount = 0;
    const server = await startTestHttpServer((_req, res) => {
      serverHitCount += 1;
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const compA: ResolvedComponentV2 = {
        lineageId: "lin-a",
        id: "comp-a",
        name: "comp_a",
        document: ApiScenarioDocumentV2Schema.parse({
          format: "testmesh-api/v2",
          name: "comp_a",
          asset_kind: "component",
          steps: [
            {
              kind: "request",
              name: "A 的请求（循环时绝不该发出）",
              request: { method: "GET", path: "/v1/a" },
            },
            {
              kind: "include",
              name: "调用 B",
              component_ref: "comp_b",
            },
          ],
        }),
      };
      const compB: ResolvedComponentV2 = {
        lineageId: "lin-b",
        id: "comp-b",
        name: "comp_b",
        document: ApiScenarioDocumentV2Schema.parse({
          format: "testmesh-api/v2",
          name: "comp_b",
          asset_kind: "component",
          steps: [
            {
              kind: "include",
              name: "回环调用 A",
              component_ref: "comp_a",
            },
          ],
        }),
      };

      const cyclicDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "循环组件场景",
        steps: [
          {
            kind: "request",
            name: "前置请求也不应发出",
            request: { method: "GET", path: "/v1/before-cycle" },
          },
          {
            kind: "include",
            name: "入口调用 A",
            component_ref: "comp_a",
          },
        ],
      });

      const cycleRes = await runApiScenarioV2({
        document: cyclicDoc,
        baseUrl: server.baseUrl,
        componentsByName: { comp_a: compA, comp_b: compB },
      });

      expect(cycleRes.status).toBe("error");
      expect(cycleRes.totalHttpRequests).toBe(0);
      expect(serverHitCount).toBe(0);
      expect(cycleRes.error).toMatch(/cycle|cyclic|循环/i);

      // Combined component + control-flow nesting depth > 3 rejected before any HTTP request
      const deepComp: ResolvedComponentV2 = {
        lineageId: "lin-deep",
        id: "comp-deep",
        name: "comp_deep",
        document: ApiScenarioDocumentV2Schema.parse({
          format: "testmesh-api/v2",
          name: "comp_deep",
          asset_kind: "component",
          steps: [
            {
              kind: "if",
              name: "Depth +1 inside component",
              condition: "true",
              then: [
                {
                  kind: "request",
                  name: "Leaf",
                  request: { method: "GET", path: "/v1/leaf" },
                },
              ],
            },
          ],
        }),
      };

      const depth4ViaIncludeDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "控制流加组件超过3层",
        steps: [
          {
            kind: "if",
            name: "L1",
            condition: "true",
            then: [
              {
                kind: "if",
                name: "L2",
                condition: "true",
                then: [
                  {
                    kind: "include",
                    name: "L3 include (inner if makes L4)",
                    component_ref: "comp_deep",
                  },
                ],
              },
            ],
          },
        ],
      });

      const depthRes = await runApiScenarioV2({
        document: depth4ViaIncludeDoc,
        baseUrl: server.baseUrl,
        componentsByName: { comp_deep: deepComp },
      });
      expect(depthRes.status).toBe("error");
      expect(depthRes.totalHttpRequests).toBe(0);
      expect(serverHitCount).toBe(0);
      expect(depthRes.error).toMatch(/depth|nesting|嵌套|3/i);
    } finally {
      await server.close();
    }
  });

  it("Review Focus #2: redacts sensitive headers on 200 OK, HTTP 500 error, and request timeout", async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const server = await startTestHttpServer((req, res) => {
      if (req.url === "/v1/ok") {
        expect(req.headers.authorization).toBe("Bearer secret-123");
        expect(req.headers.cookie).toBe("sid=abc");
        expect(req.headers["x-api-key"]).toBe("k999");
        res.statusCode = 200;
        res.setHeader("Set-Cookie", "session=top-secret-cookie");
        res.setHeader("X-Safe-Header", "visible-ok");
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/v1/err500") {
        res.statusCode = 500;
        res.setHeader("Set-Cookie", "session=err500-secret");
        res.setHeader("X-Safe-Header", "visible-500");
        res.end(JSON.stringify({ error: "internal failure" }));
        return;
      }
      if (req.url === "/v1/slow") {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.statusCode = 200;
            res.end("late");
          }
        }, 2000);
        timers.push(timer);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "敏感头脱敏全分支测试",
        steps: [
          {
            kind: "request",
            name: "200 成功请求",
            request: {
              method: "GET",
              path: "/v1/ok",
              headers: {
                Cookie: "sid=abc",
                "X-Api-Key": "k999",
                "X-Trace": "trace-1",
              },
            },
            expected_status: 200,
            continue_on_failure: true,
          },
          {
            kind: "request",
            name: "500 服务端错误",
            request: {
              method: "GET",
              path: "/v1/err500",
              headers: {
                Cookie: "sid=abc",
                "X-Api-Key": "k999",
                "X-Trace": "trace-2",
              },
            },
            expected_status: 200,
            continue_on_failure: true,
          },
          {
            kind: "request",
            name: "请求超时",
            request: {
              method: "GET",
              path: "/v1/slow",
              headers: {
                Cookie: "sid=abc",
                "X-Api-Key": "k999",
                "X-Trace": "trace-3",
              },
              timeout_ms: 80,
            },
            continue_on_failure: true,
          },
        ],
      });

      const res = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
        runtimeAuth: { type: "bearer", token: "secret-123" },
      });

      expect(res.items).toHaveLength(3);
      expect(res.items[0]?.status).toBe("passed");
      expect(res.items[1]?.status).toBe("failed");
      expect(res.items[1]?.statusCode).toBe(500);
      expect(res.items[2]?.status).toBe("error");

      // Every single item must redact sensitive request & response headers while preserving safe headers
      for (const item of res.items) {
        expect(item.requestHeaders?.Authorization).toBe(REDACTED_PLACEHOLDER);
        expect(item.requestHeaders?.Cookie).toBe(REDACTED_PLACEHOLDER);
        expect(item.requestHeaders?.["X-Api-Key"]).toBe(REDACTED_PLACEHOLDER);
        expect(item.requestHeaders?.["X-Trace"]).toMatch(/^trace-/);
      }
      expect(res.items[0]?.responseHeaders?.["set-cookie"]).toBe(REDACTED_PLACEHOLDER);
      expect(res.items[0]?.responseHeaders?.["x-safe-header"]).toBe("visible-ok");
      expect(res.items[1]?.responseHeaders?.["set-cookie"]).toBe(REDACTED_PLACEHOLDER);
      expect(res.items[1]?.responseHeaders?.["x-safe-header"]).toBe("visible-500");

      // Zero raw secret leakage anywhere in serialized result
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("secret-123");
      expect(serialized).not.toContain("sid=abc");
      expect(serialized).not.toContain("k999");
      expect(serialized).not.toContain("top-secret-cookie");
      expect(serialized).not.toContain("err500-secret");
    } finally {
      for (const t of timers) clearTimeout(t);
      await server.close();
    }
  });

  it("enforces the 500 HTTP request hard cap deterministically", async () => {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ n: fetchCalls }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
      format: "testmesh-api/v2",
      name: "500 请求硬上限测试",
      variables: {
        outer: Array.from({ length: 60 }, (_, i) => i),
        inner: Array.from({ length: 10 }, (_, i) => i),
      },
      steps: [
        {
          kind: "foreach",
          name: "外层60次",
          items: "outer",
          item_var: "o",
          steps: [
            {
              kind: "foreach",
              name: "内层10次",
              items: "inner",
              item_var: "i",
              steps: [
                {
                  kind: "request",
                  name: "高频请求",
                  request: { method: "GET", path: "/v1/ping/${o}/${i}" },
                  expected_status: 200,
                },
              ],
            },
          ],
        },
      ],
    });

    expect(API_V2_DEFAULT_TIMEOUT_MS).toBe(15_000);
    const res = await runApiScenarioV2({
      document: doc,
      baseUrl: "http://127.0.0.1:49999",
      fetchImpl: mockFetch,
    });

    expect(res.status).toBe("error");
    expect(res.totalHttpRequests).toBe(API_V2_MAX_HTTP_REQUESTS);
    expect(fetchCalls).toBe(API_V2_MAX_HTTP_REQUESTS);
    expect(res.error).toMatch(/500|limit|cap|上限/i);
  });

  it("truncates responseBodyPreview to <= 32KB while evaluating assertions on full body, retries transient errors, and redacts sensitive header assertions", async () => {
    let flakyCount = 0;
    const server = await startTestHttpServer((req, res) => {
      if (req.url === "/v1/large") {
        expect(req.headers["x-seq"]).toBe("42");
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Set-Cookie", "sid=super-secret-val");
        res.end(
          JSON.stringify({
            padding: "x".repeat(40_000),
            tail_marker: "FOUND_AT_END",
          }),
        );
        return;
      }
      if (req.url === "/v1/flaky") {
        flakyCount += 1;
        res.statusCode = flakyCount === 1 ? 503 : 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ attempt: flakyCount }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "大响应预览截断与重试测试",
        variables: { seq: 42 },
        steps: [
          {
            kind: "request",
            name: "40KB 响应体全量断言与预览截断",
            request: {
              method: "GET",
              path: "/v1/large",
              headers: { "X-Seq": "${seq}" },
            },
            expected_status: 200,
            assertions: [
              { type: "jsonpath", expression: "$.tail_marker", operator: "==", expected: "FOUND_AT_END" },
              { type: "header", expression: "Set-Cookie", operator: "exists" },
            ],
          },
          {
            kind: "request",
            name: "瞬时 503 自动重试成功",
            request: { method: "GET", path: "/v1/flaky" },
            expected_status: 200,
            retries: 1,
            retry_delay_ms: 10,
            assertions: [{ type: "jsonpath", expression: "$.attempt", operator: "==", expected: 2 }],
          },
        ],
      });

      const res = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
      });

      expect(res.status).toBe("passed");
      expect(res.totalHttpRequests).toBe(3); // 1 large + 2 flaky attempts
      expect(res.items[0]?.requestHeaders?.["X-Seq"]).toBe("42");
      expect((res.items[0]?.responseBodyPreview ?? "").length).toBeLessThanOrEqual(32 * 1024);
      expect(JSON.stringify(res)).not.toContain("super-secret-val");
    } finally {
      await server.close();
    }
  });

  it("Fix Round 1 (Critical): redacts custom runtimeAuth header names (api_key X-App-Key & custom_headers X-Session-Id) on 200, 500, and network error", async () => {
    const server = await startTestHttpServer((req, res) => {
      if (req.url === "/v1/ok") {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/v1/err500") {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "fail" }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const apiKeyDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "自定义 api_key 鉴权头脱敏",
        steps: [
          {
            kind: "request",
            name: "200 OK",
            request: { method: "GET", path: "/v1/ok", headers: { "X-Safe": "keep-me" } },
            expected_status: 200,
            continue_on_failure: true,
          },
          {
            kind: "request",
            name: "500 Error",
            request: { method: "GET", path: "/v1/err500" },
            expected_status: 200,
            continue_on_failure: true,
          },
        ],
      });

      const apiKeyRes = await runApiScenarioV2({
        document: apiKeyDoc,
        baseUrl: server.baseUrl,
        runtimeAuth: { type: "api_key", headerName: "X-App-Key", headerValue: "s3cr3t-app-key" },
      });

      expect(apiKeyRes.items).toHaveLength(2);
      expect(apiKeyRes.items[0]?.requestHeaders?.["X-App-Key"]).toBe(REDACTED_PLACEHOLDER);
      expect(apiKeyRes.items[0]?.requestHeaders?.["X-Safe"]).toBe("keep-me");
      expect(apiKeyRes.items[1]?.requestHeaders?.["X-App-Key"]).toBe(REDACTED_PLACEHOLDER);
      expect(JSON.stringify(apiKeyRes)).not.toContain("s3cr3t-app-key");

      // custom_headers with non-standard names on 200, 500, and connection/network error
      let calls = 0;
      const customFetch: typeof fetch = async (input, init) => {
        calls += 1;
        if (calls === 3) {
          throw new Error("ECONNRESET simulated network failure");
        }
        return fetch(input, init);
      };

      const customDoc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "自定义 custom_headers 鉴权头脱敏",
        steps: [
          {
            kind: "request",
            name: "200 OK",
            request: { method: "GET", path: "/v1/ok" },
            expected_status: 200,
            continue_on_failure: true,
          },
          {
            kind: "request",
            name: "500 Error",
            request: { method: "GET", path: "/v1/err500" },
            expected_status: 200,
            continue_on_failure: true,
          },
          {
            kind: "request",
            name: "Network Error",
            request: { method: "GET", path: "/v1/ok" },
            continue_on_failure: true,
          },
        ],
      });

      const customRes = await runApiScenarioV2({
        document: customDoc,
        baseUrl: server.baseUrl,
        runtimeAuth: {
          type: "custom_headers",
          headers: { "X-Session-Id": "sess-999", "X-Auth": "raw-sig-777" },
        },
        fetchImpl: customFetch,
      });

      expect(customRes.items).toHaveLength(3);
      for (const item of customRes.items) {
        expect(item.requestHeaders?.["X-Session-Id"]).toBe(REDACTED_PLACEHOLDER);
        expect(item.requestHeaders?.["X-Auth"]).toBe(REDACTED_PLACEHOLDER);
      }
      expect(customRes.items[2]?.status).toBe("error");
      const serialized = JSON.stringify(customRes);
      expect(serialized).not.toContain("sess-999");
      expect(serialized).not.toContain("raw-sig-777");
    } finally {
      await server.close();
    }
  });

  it("Fix Round 1 (Important #1): treats endpoint.defaultBody === null as absent and avoids interpolating unused defaultBody for non-object request.json", async () => {
    const received: Array<{ url: string; body: string; contentType?: string }> = [];
    const server = await startTestHttpServer((req, res, bodyText) => {
      received.push({
        url: req.url ?? "",
        body: bodyText,
        contentType: req.headers["content-type"],
      });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const endpointsByKey: Record<string, ResolvedEndpointV2> = {
        "POST /v1/null-default": {
          id: "ep-null-default",
          method: "POST",
          path: "/v1/null-default",
          defaultBody: null,
        },
        "POST /v1/templated-default": {
          id: "ep-templated-default",
          method: "POST",
          path: "/v1/templated-default",
          defaultBody: { unused_field: "${missing_default_var}" },
        },
      };

      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "defaultBody null 与非对象覆盖测试",
        steps: [
          {
            kind: "request",
            name: "defaultBody 为 null 时不发送字面量 null",
            endpoint_ref: "POST /v1/null-default",
            expected_status: 200,
          },
          {
            kind: "request",
            name: "数组 request.json 不触发未使用的 defaultBody 插值",
            endpoint_ref: "POST /v1/templated-default",
            request: { json: ["a", "b"] },
            expected_status: 200,
          },
        ],
      });

      const res = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
        endpointsByKey,
      });

      expect(res.status).toBe("passed");
      expect(received).toHaveLength(2);
      expect(received[0]?.body).toBe("");
      expect(res.items[0]?.requestBody).toBeUndefined();
      expect(received[1]?.body).toBe('["a","b"]');
    } finally {
      await server.close();
    }
  });

  it("Fix Round 1 (Important #2): catches include.inputs interpolation error, records failed include item, and honors continue_on_failure", async () => {
    const visited: string[] = [];
    const server = await startTestHttpServer((req, res) => {
      visited.push(req.url ?? "");
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const componentsByName: Record<string, ResolvedComponentV2> = {
        comp_needs_input: {
          lineageId: "lin-inp",
          id: "comp-inp",
          name: "comp_needs_input",
          document: ApiScenarioDocumentV2Schema.parse({
            format: "testmesh-api/v2",
            name: "comp_needs_input",
            asset_kind: "component",
            steps: [
              {
                kind: "request",
                name: "内部步骤不应执行",
                request: { method: "GET", path: "/v1/comp/${param}" },
              },
            ],
          }),
        },
      };

      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "include.inputs 缺失变量 continue_on_failure 测试",
        steps: [
          {
            kind: "include",
            name: "缺失输入变量的组件",
            component_ref: "comp_needs_input",
            inputs: { param: "${undefined_input_var}" },
            continue_on_failure: true,
          },
          {
            kind: "request",
            name: "后续步骤应继续执行",
            request: { method: "GET", path: "/v1/after-include" },
            expected_status: 200,
          },
        ],
      });

      const res = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
        componentsByName,
      });

      expect(res.status).toBe("error");
      expect(visited).toEqual(["/v1/after-include"]);
      expect(res.items).toHaveLength(2);
      expect(res.items[0]?.kind).toBe("include");
      expect(res.items[0]?.status).toBe("error");
      expect(res.items[0]?.error).toMatch(/undefined_input_var/i);
      expect(res.items[1]?.kind).toBe("request");
      expect(res.items[1]?.status).toBe("passed");
    } finally {
      await server.close();
    }
  });

  it("Fix Round 1 (Important #3): handles invalid regex in matches assertion gracefully without discarding response or issuing unnecessary retries", async () => {
    let requestHits = 0;
    const server = await startTestHttpServer((_req, res) => {
      requestHits += 1;
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ message: "hello world" }));
    });

    try {
      const doc: ApiScenarioDocumentV2 = ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "非法正则断言容错测试",
        steps: [
          {
            kind: "request",
            name: "body matches 非法正则",
            request: { method: "GET", path: "/v1/regex-test" },
            expected_status: 200,
            retries: 2,
            retry_delay_ms: 10,
            assertions: [
              { type: "body", operator: "matches", expected: "[unclosed" },
            ],
          },
        ],
      });

      const res = await runApiScenarioV2({
        document: doc,
        baseUrl: server.baseUrl,
      });

      expect(requestHits).toBe(1);
      expect(res.totalHttpRequests).toBe(1);
      expect(res.status).toBe("failed");
      expect(res.items).toHaveLength(1);
      expect(res.items[0]?.statusCode).toBe(200);
      expect(res.items[0]?.responseBodyPreview).toContain("hello world");
      expect(res.items[0]?.assertions.some((a) => a.type === "body" && !a.passed)).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe("API Testing V2 Schemathesis Adapter & Async Runner (Task 4)", () => {
  it("resolveContractRunModeV2 forces debug when unlinked and respects regression/debug when linked", () => {
    expect(resolveContractRunModeV2(undefined, "regression")).toBe("debug");
    expect(resolveContractRunModeV2(null, "regression")).toBe("debug");
    expect(resolveContractRunModeV2("", "regression")).toBe("debug");
    expect(resolveContractRunModeV2("   ", "regression")).toBe("debug");
    expect(resolveContractRunModeV2(null, undefined)).toBe("debug");

    expect(resolveContractRunModeV2("suite-approved-1", undefined)).toBe("regression");
    expect(resolveContractRunModeV2("suite-approved-1", "regression")).toBe("regression");
    expect(resolveContractRunModeV2("suite-approved-1", "debug")).toBe("debug");
  });

  it("buildSchemathesisArgsV2 builds uvx CLI args with filters, clamped maxExamples, and all runtimeAuth modes", () => {
    const baseParams = {
      schemaPath: "/tmp/run-1/openapi.yaml",
      junitPath: "/tmp/run-1/junit.xml",
      targetBaseUrl: "http://127.0.0.1:4100",
      maxExamples: 25,
      includeOperationIds: ["createOrder", "getOrder"],
      includePathRegex: "^/v1/orders",
      headers: [{ name: "X-Tenant-Id", value: "tenant-a" }],
    };

    const bearerArgs = buildSchemathesisArgsV2({
      ...baseParams,
      runtimeAuth: { type: "bearer", token: "tok-abc-123" },
    });
    expect(bearerArgs.slice(0, 15)).toEqual([
      `schemathesis@${SCHEMATHESIS_VERSION}`,
      "run",
      "/tmp/run-1/openapi.yaml",
      "--url",
      "http://127.0.0.1:4100",
      "--workers",
      "1",
      "--generation-deterministic",
      "--request-retries",
      "0",
      "--max-examples",
      "25",
      "--report",
      "junit",
      "--report-junit-path",
    ]);
    expect(bearerArgs).toContain("/tmp/run-1/junit.xml");
    expect(bearerArgs).toContain("--output-sanitize");
    expect(bearerArgs).toContain("true");
    expect(bearerArgs).toContain("--no-color");
    expect(bearerArgs).toEqual(
      expect.arrayContaining([
        "--include-operation-id",
        "createOrder",
        "--include-operation-id",
        "getOrder",
        "--include-path-regex",
        "^/v1/orders",
        "--header",
        "X-Tenant-Id: tenant-a",
        "--header",
        "Authorization: Bearer tok-abc-123",
      ]),
    );

    const basicArgs = buildSchemathesisArgsV2({
      ...baseParams,
      maxExamples: 500,
      runtimeAuth: { type: "basic", username: "alice", password: "pw-secret" },
    });
    expect(basicArgs[basicArgs.indexOf("--max-examples") + 1]).toBe("100");
    expect(basicArgs.slice(-2)).toEqual(["--auth", "alice:pw-secret"]);

    const apiKeyArgs = buildSchemathesisArgsV2({
      ...baseParams,
      maxExamples: 0,
      runtimeAuth: { type: "api_key", headerName: "X-App-Key", headerValue: "ak-secret" },
    });
    expect(apiKeyArgs[apiKeyArgs.indexOf("--max-examples") + 1]).toBe("1");
    expect(apiKeyArgs.slice(-2)).toEqual(["--header", "X-App-Key: ak-secret"]);

    const customArgs = buildSchemathesisArgsV2({
      ...baseParams,
      runtimeAuth: {
        type: "custom_headers",
        headers: { "X-Session-Id": "sess-999", "X-Sig": "sig-777" },
      },
    });
    expect(customArgs).toEqual(
      expect.arrayContaining([
        "--header",
        "X-Session-Id: sess-999",
        "--header",
        "X-Sig: sig-777",
      ]),
    );
  });

  it("parseSchemathesisJUnitV2 and redactSchemathesisText parse items, map operationLinks, and redact all credentials", () => {
    const basicB64 = Buffer.from("alice:basic-pass-777", "utf8").toString("base64");
    const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="schemathesis" tests="3" failures="1" errors="1">
    <testcase name="GET /v1/health" classname="getHealth" time="0.045" />
    <testcase name="POST /v1/orders" classname="createOrder" time="0.210">
      <failure type="AssertionError" message="Status code mismatch">
- Response status code 500 is not in documented responses [200, 201]
- Response violates schema

[500] Internal Server Error:

{"error":"db down"}

Reproduce with:

curl -X POST -H 'Authorization: Bearer tok-secret-999' -H 'X-Api-Key: ak-secret-888' -H 'Cookie: sid=cookie-secret-111' -H 'X-Safe-Header: keep-ok' -H 'Content-Type: application/json' http://127.0.0.1:4100/v1/orders
      </failure>
    </testcase>
    <testcase name="DELETE /v1/orders/{id}" classname="deleteOrder" time="0.100">
      <error type="RuntimeError">
- Connection reset after sending Authorization: Basic ${basicB64}

Reproduce with:

curl -X DELETE -u alice:basic-pass-777 -H 'Authorization: Basic ${basicB64}' -H 'X-Custom-Auth: custom-secret-555' http://127.0.0.1:4100/v1/orders/1
      </error>
    </testcase>
  </testsuite>
</testsuites>`;

    const parsed = parseSchemathesisJUnitV2(
      sampleXml,
      {
        "GET /v1/health": "tc-health-1",
        createOrder: "tc-create-order-2",
      },
      {
        type: "custom_headers",
        headers: { "X-Custom-Auth": "custom-secret-555" },
      },
      [{ name: "X-Safe-Header", value: "keep-ok" }],
    );

    expect(parsed.passed).toBe(1);
    expect(parsed.failed).toBe(2);
    expect(parsed.items).toHaveLength(3);

    expect(parsed.items[0]).toEqual({
      testCaseId: "tc-health-1",
      operation: "GET /v1/health",
      status: "passed",
      durationMs: 45,
      failureType: "",
      checks: [],
      request: "",
      response: "",
      reproduction: "",
      detail: "",
    });

    const failItem = parsed.items[1];
    expect(failItem.testCaseId).toBe("tc-create-order-2");
    expect(failItem.status).toBe("failed");
    expect(failItem.durationMs).toBe(210);
    expect(failItem.failureType).toBe("AssertionError");
    expect(failItem.checks).toEqual([
      "Response status code 500 is not in documented responses [200, 201]",
      "Response violates schema",
    ]);
    expect(failItem.response).toContain("[500] Internal Server Error");
    expect(failItem.response).toContain('{"error":"db down"}');
    expect(failItem.request).toContain("curl -X POST");
    expect(failItem.reproduction).toContain("X-Safe-Header: keep-ok");

    const errorItem = parsed.items[2];
    expect(errorItem.testCaseId).toBeNull();
    expect(errorItem.status).toBe("error");
    expect(errorItem.failureType).toBe("RuntimeError");

    const serializedItems = JSON.stringify(parsed.items);
    expect(serializedItems).not.toContain("tok-secret-999");
    expect(serializedItems).not.toContain("ak-secret-888");
    expect(serializedItems).not.toContain("cookie-secret-111");
    expect(serializedItems).not.toContain("basic-pass-777");
    expect(serializedItems).not.toContain(basicB64);
    expect(serializedItems).not.toContain("custom-secret-555");
    expect(serializedItems).toContain(REDACTED_PLACEHOLDER);

    const redactedBearer = redactSchemathesisText(
      "Runner used Bearer raw-tok-1 and -H 'Authorization: Bearer raw-tok-1'",
      { type: "bearer", token: "raw-tok-1" },
    );
    expect(redactedBearer).not.toContain("raw-tok-1");
    expect(redactedBearer).toContain(REDACTED_PLACEHOLDER);

    const redactedBasic = redactSchemathesisText(
      `--auth alice:pw-999 -H 'Authorization: Basic ${Buffer.from("alice:pw-999", "utf8").toString("base64")}'`,
      { type: "basic", username: "alice", password: "pw-999" },
    );
    expect(redactedBasic).not.toContain("pw-999");
    expect(redactedBasic).not.toContain(Buffer.from("alice:pw-999", "utf8").toString("base64"));
    expect(redactedBasic).toContain(REDACTED_PLACEHOLDER);

    const redactedApiKey = redactSchemathesisText(
      "curl -H 'X-App-Key: secret-app-key' -H 'X-Safe: visible' http://localhost",
      { type: "api_key", headerName: "X-App-Key", headerValue: "secret-app-key" },
      [{ name: "X-Safe", value: "visible" }],
    );
    expect(redactedApiKey).not.toContain("secret-app-key");
    expect(redactedApiKey).toContain("X-Safe: visible");
    expect(redactedApiKey).toContain(REDACTED_PLACEHOLDER);
  });

  it("runSchemathesisV2 writes temp spec, cleans up temp dir in finally, enforces debug when unlinked, handles missing junit.xml, and redacts saved output", async () => {
    const specRecord: ApiV2SpecRecord = {
      id: "spec-v2-1",
      projectId: "proj-1",
      name: "Orders OpenAPI",
      version: "1.0.0",
      openapiVersion: "3.0.3",
      revision: 2,
      sourceKind: "upload",
      knowledgeDocumentId: null,
      sourceUrl: null,
      filename: "orders.yaml",
      content: "openapi: 3.0.3\ninfo:\n  title: Orders\n  version: 1.0.0\npaths: {}\n",
      contentSha256: "abc",
      operationCount: 1,
      createdBy: "tester",
      createdAt: "2026-12-18T00:00:00.000Z",
    };

    const savedInputs: SaveContractRunInput[] = [];
    const fakeStore = {
      async getSpec(projectId: string, specId: string): Promise<ApiV2SpecRecord | null> {
        if (projectId === "proj-1" && specId === "spec-v2-1") return specRecord;
        return null;
      },
      async saveContractRun(input: SaveContractRunInput): Promise<ApiV2ContractRunRecord> {
        savedInputs.push(input);
        return {
          id: `crun-${savedInputs.length}`,
          projectId: input.projectId,
          specId: input.specId,
          specName: input.specName,
          specRevision: input.specRevision,
          approvedSuiteId: input.approvedSuiteId ?? null,
          environmentId: input.environmentId ?? null,
          runMode: input.runMode,
          targetBaseUrl: input.targetBaseUrl,
          status: input.status,
          passedChecks: input.passedChecks,
          failedChecks: input.failedChecks,
          durationMs: input.durationMs,
          items: input.items,
          summary: input.summary ?? {},
          error: input.error ?? "",
          triggeredBy: input.triggeredBy,
          startedAt:
            input.startedAt instanceof Date ? input.startedAt.toISOString() : input.startedAt,
          finishedAt:
            input.finishedAt instanceof Date ? input.finishedAt.toISOString() : input.finishedAt,
          createdAt: "2026-12-18T00:00:01.000Z",
        };
      },
    };

    // 1. Unlinked run with requestedMode: "regression" MUST force runMode: "debug", and redact secret
    let capturedRunDir = "";
    const unlinkedRun = await runSchemathesisV2(
      {
        projectId: "proj-1",
        specId: "spec-v2-1",
        targetBaseUrl: "http://127.0.0.1:4100/",
        approvedSuiteId: null,
        runMode: "regression",
        operationLinks: { "POST /v1/orders": "tc-order-1" },
        runtimeAuth: { type: "bearer", token: "tok-super-secret" },
        triggeredBy: "qa-user",
        executeImpl: async (command, args, cwd) => {
          capturedRunDir = cwd;
          expect(command).toBe("uvx");
          expect(cwd.startsWith(os.tmpdir())).toBe(true);
          expect(fs.existsSync(path.join(cwd, "openapi.yaml"))).toBe(true);
          expect(fs.readFileSync(path.join(cwd, "openapi.yaml"), "utf8")).toBe(
            specRecord.content,
          );
          const junitIdx = args.indexOf("--report-junit-path");
          const junitPath = args[junitIdx + 1];
          fs.writeFileSync(
            junitPath,
            `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="schemathesis" tests="1" failures="1" errors="0">
    <testcase name="POST /v1/orders" time="0.15">
      <failure type="AssertionError">
- status_code_conformance

[500] Internal Server Error:

{"msg":"oops"}

Reproduce with:

curl -X POST -H 'Authorization: Bearer tok-super-secret' http://127.0.0.1:4100/v1/orders
      </failure>
    </testcase>
  </testsuite>
</testsuites>`,
            "utf8",
          );
          return {
            exitCode: 1,
            output:
              "Test cases:\n  12 generated\nUsing header Authorization: Bearer tok-super-secret\n",
          };
        },
      },
      fakeStore,
    );

    expect(fs.existsSync(capturedRunDir)).toBe(false);
    expect(unlinkedRun.runMode).toBe("debug");
    expect(unlinkedRun.approvedSuiteId).toBeNull();
    expect(unlinkedRun.targetBaseUrl).toBe("http://127.0.0.1:4100");
    expect(unlinkedRun.status).toBe("failed");
    expect(unlinkedRun.passedChecks).toBe(0);
    expect(unlinkedRun.failedChecks).toBe(1);
    expect(unlinkedRun.summary.generatedExamples).toBe(12);
    expect(String(unlinkedRun.summary.runnerOutput)).not.toContain("tok-super-secret");
    expect(String(unlinkedRun.summary.runnerOutput)).toContain(REDACTED_PLACEHOLDER);
    expect(JSON.stringify(unlinkedRun)).not.toContain("tok-super-secret");
    expect(unlinkedRun.items[0]?.reproduction).toContain(REDACTED_PLACEHOLDER);
    expect((unlinkedRun.items[0] as { testCaseId?: string | null })?.testCaseId).toBe(
      "tc-order-1",
    );

    // 2. Linked run preserves regression mode
    let linkedRunDir = "";
    const linkedRun = await runSchemathesisV2(
      {
        projectId: "proj-1",
        specId: "spec-v2-1",
        targetBaseUrl: "http://127.0.0.1:4100",
        approvedSuiteId: "suite-approved-1",
        runMode: "regression",
        triggeredBy: "ci",
        executeImpl: async (_cmd, args, cwd) => {
          linkedRunDir = cwd;
          const junitPath = args[args.indexOf("--report-junit-path") + 1];
          fs.writeFileSync(
            junitPath,
            `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="schemathesis" tests="1" failures="0" errors="0">
    <testcase name="GET /v1/health" time="0.02" />
  </testsuite>
</testsuites>`,
            "utf8",
          );
          return { exitCode: 0, output: "Test cases:\n  4 generated\n" };
        },
      },
      fakeStore,
    );
    expect(fs.existsSync(linkedRunDir)).toBe(false);
    expect(linkedRun.runMode).toBe("regression");
    expect(linkedRun.approvedSuiteId).toBe("suite-approved-1");
    expect(linkedRun.status).toBe("passed");
    expect(linkedRun.passedChecks).toBe(1);
    expect(linkedRun.failedChecks).toBe(0);

    // 3. Missing junit.xml saves explicit error contract run and cleans up temp dir
    let missingJunitDir = "";
    const errorRun = await runSchemathesisV2(
      {
        projectId: "proj-1",
        specId: "spec-v2-1",
        targetBaseUrl: "http://127.0.0.1:4100",
        runtimeAuth: { type: "bearer", token: "secret-fail-tok" },
        triggeredBy: "qa-user",
        executeImpl: async (_cmd, _args, cwd) => {
          missingJunitDir = cwd;
          return {
            exitCode: 2,
            output: "Schema load failed with Authorization: Bearer secret-fail-tok",
          };
        },
      },
      fakeStore,
    );
    expect(fs.existsSync(missingJunitDir)).toBe(false);
    expect(errorRun.status).toBe("error");
    expect(errorRun.runMode).toBe("debug");
    expect(errorRun.failedChecks).toBe(1);
    expect(errorRun.items).toHaveLength(1);
    expect(errorRun.items[0]?.status).toBe("error");
    expect(errorRun.error).toMatch(/JUnit|报告/i);
    expect(JSON.stringify(errorRun)).not.toContain("secret-fail-tok");
    expect(String(errorRun.summary.runnerOutput)).toContain(REDACTED_PLACEHOLDER);

    // 4. Rejects missing spec and invalid URL
    await expect(
      runSchemathesisV2(
        {
          projectId: "proj-1",
          specId: "non-existent",
          targetBaseUrl: "http://127.0.0.1:4100",
          triggeredBy: "qa-user",
        },
        fakeStore,
      ),
    ).rejects.toThrow(/不存在|Spec/i);

    await expect(
      runSchemathesisV2(
        {
          projectId: "proj-1",
          specId: "spec-v2-1",
          targetBaseUrl: "ftp://invalid.example",
          triggeredBy: "qa-user",
        },
        fakeStore,
      ),
    ).rejects.toThrow(/HTTP|HTTPS|URL/i);
  });

  it("Fix Round 1 (Important): skips short (1-3 char) and whitespace-only secrets from global literal replacement without corrupting JSON/curl text", () => {
    const shortBasicB64 = Buffer.from("a:1", "utf8").toString("base64");
    const sampleLog = [
      `Command: curl -X GET -u a:1 -H 'Authorization: Basic ${shortBasicB64}' http://127.0.0.1:4100/v1/items/1`,
      `Response: {"id":1,"status":"ok","count":1}`,
    ].join("\n");

    const redactedBasic = redactSchemathesisText(sampleLog, {
      type: "basic",
      username: "a",
      password: "1",
    });
    expect(redactedBasic).toContain("-u ***REDACTED***");
    expect(redactedBasic).toContain("-H 'Authorization: ***REDACTED***'");
    expect(redactedBasic).toContain(`Response: {"id":1,"status":"ok","count":1}`);
    expect(redactedBasic).toContain("http://127.0.0.1:4100/v1/items/1");

    const shortCustomLog = [
      "curl -X POST -H 'X-Short-Auth: ok' -H 'X-Space-Key:    ' http://127.0.0.1:4100/v1/ok",
      `{"ok":true,"message":"ok"}`,
    ].join("\n");

    const redactedCustom = redactSchemathesisText(
      shortCustomLog,
      {
        type: "custom_headers",
        headers: { "X-Short-Auth": "  ok  " },
      },
      [{ name: "X-Api-Key", value: "   " }],
    );
    expect(redactedCustom).toContain("-H 'X-Short-Auth: ***REDACTED***'");
    expect(redactedCustom).toContain("-H 'X-Space-Key:    '");
    expect(redactedCustom).toContain("http://127.0.0.1:4100/v1/ok");
    expect(redactedCustom).toContain(`{"ok":true,"message":"ok"}`);

    const whitespaceSensitiveHeader = redactSchemathesisText(
      "curl -H 'X-Api-Key:    ' http://127.0.0.1:4100/v1/items   ok",
      undefined,
      [{ name: "X-Api-Key", value: "   " }],
    );
    expect(whitespaceSensitiveHeader).toContain("-H 'X-Api-Key: ***REDACTED***'");
    expect(whitespaceSensitiveHeader).toContain("http://127.0.0.1:4100/v1/items   ok");
  });
});

describe("API Testing V2 Dataset Row Filtering, Canonical Hash & Teardown Precedence", () => {
  it("round-trips dataset_row_tags and dataset_row_names in YAML and hashes Date/toJSON objects deterministically", () => {
    const yaml = `
format: testmesh-api/v2
name: 绑定共享数据集按标签筛选
dataset_ref: 星辰优选-测试订单基线
dataset_row_tags:
  - boundary
  - smoke
dataset_row_names:
  - 正常小额订单
steps:
  - kind: request
    name: 创建工单
    request:
      method: POST
      path: /v1/tickets
`;
    const parsed = parseScenarioYamlV2(yaml);
    expect(parsed.dataset_row_tags).toEqual(["boundary", "smoke"]);
    expect(parsed.dataset_row_names).toEqual(["正常小额订单"]);

    const reparsed = parseScenarioYamlV2(serializeScenarioYamlV2(parsed));
    expect(reparsed.dataset_row_tags).toEqual(["boundary", "smoke"]);
    expect(reparsed.dataset_row_names).toEqual(["正常小额订单"]);

    // Date objects must serialize via ISO string instead of collapsing to "{}"
    const d1 = new Date("2026-01-01T00:00:00.000Z");
    const d2 = new Date("2026-12-31T23:59:59.000Z");
    expect(computeContentSha256({ createdAt: d1 })).not.toBe(
      computeContentSha256({ createdAt: d2 }),
    );
    expect(computeContentSha256({ createdAt: d1 })).toBe(
      computeContentSha256({ createdAt: "2026-01-01T00:00:00.000Z" }),
    );

    // Custom toJSON() objects must serialize via toJSON()
    const customObj = {
      secretInternal: 1,
      toJSON() {
        return { b: 2, a: 1 };
      },
    };
    expect(computeContentSha256(customObj)).toBe(computeContentSha256({ a: 1, b: 2 }));
  });

  it("filters dataset rows by dataset_row_tags, dataset_row_names, combined AND filter, and errors clearly on 0 matches", async () => {
    const sharedDataset: ResolvedDatasetV2 = {
      id: "ds-starmall-orders",
      name: "星辰优选-测试订单基线",
      rows: [
        {
          id: "r1",
          name: "正常小额订单",
          enabled: true,
          tags: ["Smoke", "P0"],
          variables: { order_id: "O_001" },
        },
        {
          id: "r2",
          name: "超长摘要异常单",
          enabled: true,
          tags: ["Boundary", "Negative"],
          variables: { order_id: "O_002" },
        },
        {
          id: "r3",
          name: "正常VIP订单",
          enabled: true,
          tags: ["smoke", "VIP"],
          variables: { order_id: "O_003" },
        },
        {
          id: "r4",
          name: "禁用边界单",
          enabled: false,
          tags: ["boundary"],
          variables: { order_id: "O_004" },
        },
      ],
    };

    const recordedOrders: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      const parsedUrl = new URL(String(url));
      const oid = parsedUrl.searchParams.get("order_id") ?? "";
      recordedOrders.push(oid);
      return new Response(JSON.stringify({ ok: true, order_id: oid }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const baseDoc = (extra: Partial<ApiScenarioDocumentV2>): ApiScenarioDocumentV2 =>
      ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "数据集行筛选测试",
        dataset_ref: "星辰优选-测试订单基线",
        steps: [
          {
            kind: "request",
            name: "查询订单",
            request: {
              method: "GET",
              path: "/v1/orders",
              query: { order_id: "${order_id}" },
            },
            expected_status: 200,
          },
        ],
        ...extra,
      });

    // 1. Tag filter (case-insensitive)
    recordedOrders.length = 0;
    const tagRes = await runApiScenarioV2({
      document: baseDoc({ dataset_row_tags: ["SMOKE"] }),
      baseUrl: "http://127.0.0.1:4100",
      datasetsByName: { [sharedDataset.name]: sharedDataset },
      fetchImpl: mockFetch,
    });
    expect(tagRes.status).toBe("passed");
    expect(tagRes.passedCases).toBe(2);
    expect(recordedOrders).toEqual(["O_001", "O_003"]);

    // 2. Name filter (case-insensitive)
    recordedOrders.length = 0;
    const nameRes = await runApiScenarioV2({
      document: baseDoc({ dataset_row_names: ["超长摘要异常单"] }),
      baseUrl: "http://127.0.0.1:4100",
      datasetsByName: { [sharedDataset.name]: sharedDataset },
      fetchImpl: mockFetch,
    });
    expect(nameRes.status).toBe("passed");
    expect(nameRes.passedCases).toBe(1);
    expect(recordedOrders).toEqual(["O_002"]);

    // 3. Combined tags AND names filter
    recordedOrders.length = 0;
    const bothRes = await runApiScenarioV2({
      document: baseDoc({
        dataset_row_tags: ["smoke"],
        dataset_row_names: ["正常VIP订单", "超长摘要异常单"],
      }),
      baseUrl: "http://127.0.0.1:4100",
      datasetsByName: { [sharedDataset.name]: sharedDataset },
      fetchImpl: mockFetch,
    });
    expect(bothRes.status).toBe("passed");
    expect(bothRes.passedCases).toBe(1);
    expect(recordedOrders).toEqual(["O_003"]);

    // 4. Zero matches fails explicitly with Chinese error listing dataset name & filter
    recordedOrders.length = 0;
    const emptyRes = await runApiScenarioV2({
      document: baseDoc({ dataset_row_tags: ["nonexistent_tag"] }),
      baseUrl: "http://127.0.0.1:4100",
      datasetsByName: { [sharedDataset.name]: sharedDataset },
      fetchImpl: mockFetch,
    });
    expect(emptyRes.status).toBe("error");
    expect(emptyRes.totalHttpRequests).toBe(0);
    expect(emptyRes.error).toContain("星辰优选-测试订单基线");
    expect(emptyRes.error).toContain("nonexistent_tag");
    expect(recordedOrders).toEqual([]);
  });

  it("runComponentRefsV2 teardown preserves error status precedence over subsequent failed component", async () => {
    const errorComp: ResolvedComponentV2 = {
      lineageId: "lin-td-err",
      id: "comp-td-err",
      name: "td_network_error",
      document: ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "td_network_error",
        asset_kind: "component",
        steps: [
          {
            kind: "request",
            name: "Trigger network error",
            request: { method: "DELETE", path: "/v1/boom" },
          },
        ],
      }),
    };
    const failedComp: ResolvedComponentV2 = {
      lineageId: "lin-td-fail",
      id: "comp-td-fail",
      name: "td_assertion_fail",
      document: ApiScenarioDocumentV2Schema.parse({
        format: "testmesh-api/v2",
        name: "td_assertion_fail",
        asset_kind: "component",
        steps: [
          {
            kind: "request",
            name: "Trigger assertion failure",
            request: { method: "DELETE", path: "/v1/cleanup" },
            expected_status: 200,
          },
        ],
      }),
    };

    const mockFetch: typeof fetch = async (url) => {
      if (String(url).includes("/v1/boom")) {
        throw new Error("Simulated socket hangup");
      }
      return new Response("not found", { status: 404 });
    };

    const res = await runComponentRefsV2({
      componentRefs: ["td_network_error", "td_assertion_fail"],
      phase: "teardown",
      baseUrl: "http://127.0.0.1:4100",
      variables: {},
      componentsByName: {
        td_network_error: errorComp,
        td_assertion_fail: failedComp,
      },
      fetchImpl: mockFetch,
    });

    expect(res.totalHttpRequests).toBe(2);
    expect(res.status).toBe("error");
    expect(res.error).toContain("Simulated socket hangup");
  });
});

describe("API Testing V2 Zero-Cost Deterministic Data Factory", () => {
  it("generateDatasetFromEndpointSchema covers all 5 modes, catches maxLength: 500 boundary, skips sensitive keys, and caps at 50 rows", () => {
    const draft = generateDatasetFromEndpointSchema({
      endpointName: "创建售后工单",
      module: "after_sales",
      method: "POST",
      path: "/v1/tickets",
      requestSchema: {
        type: "object",
        required: ["order_id", "summary", "amount", "priority", "client_secret"],
        properties: {
          order_id: { type: "string", example: "O_014", description: "订单号" },
          summary: { type: "string", minLength: 5, maxLength: 500, description: "工单摘要" },
          amount: { type: "number", minimum: 1, maximum: 1000, description: "退款金额" },
          priority: { type: "string", enum: ["low", "medium", "high"], description: "优先级" },
          client_secret: { type: "string", example: "should-be-skipped" },
          api_key: { type: "string", example: "also-skipped" },
        },
      },
      modes: ["normal", "boundary", "enum_sweep", "missing_required", "invalid_type"],
    });

    // Must conform to ApiDatasetInputSchema
    expect(() => ApiDatasetInputSchema.parse(draft)).not.toThrow();
    expect(draft.module).toBe("after_sales");
    expect(draft.rows.length).toBeGreaterThan(10);
    expect(draft.rows.length).toBeLessThanOrEqual(50);

    // Zero credential persistence: client_secret & api_key completely absent
    expect(draft.columns.map((c) => c.name)).toEqual([
      "order_id",
      "summary",
      "amount",
      "priority",
    ]);
    for (const row of draft.rows) {
      expect(row.variables).not.toHaveProperty("client_secret");
      expect(row.variables).not.toHaveProperty("api_key");
      expect(() => assertNoSensitiveKeys(row.variables, row.name)).not.toThrow();
    }

    // 1. normal mode
    const normalRows = draft.rows.filter((r) => r.tags.includes("normal"));
    expect(normalRows).toHaveLength(1);
    expect(normalRows[0].variables.order_id).toBe("O_014");
    expect(normalRows[0].variables.priority).toBe("low");

    // 2. boundary mode: summary 500 & 501 chars + numeric min/max/min-1/max+1/0/-1
    const boundaryRows = draft.rows.filter((r) => r.tags.includes("boundary"));
    const summaryLengths = boundaryRows
      .map((r) => r.variables.summary)
      .filter((v): v is string => typeof v === "string")
      .map((s) => s.length);
    expect(summaryLengths).toContain(500);
    expect(summaryLengths).toContain(501);

    const amountValues = boundaryRows.map((r) => r.variables.amount);
    expect(amountValues).toEqual(expect.arrayContaining([1, 1000, 0, 1001, -1]));

    // 3. enum_sweep mode
    const enumRows = draft.rows.filter(
      (r) => r.tags.includes("enum") && r.tags.includes("priority"),
    );
    expect(enumRows.map((r) => r.variables.priority)).toEqual(["low", "medium", "high"]);

    // 4. missing_required mode (excludes client_secret)
    const missingRows = draft.rows.filter(
      (r) => r.tags.includes("negative") && r.tags.includes("missing_required"),
    );
    expect(missingRows).toHaveLength(4);
    expect(missingRows.some((r) => !("order_id" in r.variables))).toBe(true);
    expect(missingRows.some((r) => !("summary" in r.variables))).toBe(true);
    expect(missingRows.some((r) => !("amount" in r.variables))).toBe(true);
    expect(missingRows.some((r) => !("priority" in r.variables))).toBe(true);

    // 5. invalid_type mode
    const invalidTypeRows = draft.rows.filter(
      (r) => r.tags.includes("negative") && r.tags.includes("invalid_type"),
    );
    expect(invalidTypeRows.some((r) => r.variables.amount === "invalid_number")).toBe(true);
    expect(invalidTypeRows.some((r) => r.variables.order_id === 12345)).toBe(true);

    // Fallback to defaultBody when requestSchema is absent
    const fallbackDraft = generateDatasetFromEndpointSchema({
      endpointName: "快速下单",
      method: "POST",
      path: "/v1/orders",
      requestSchema: null,
      defaultBody: { sku_code: "SKU-1", qty: 2, password: "leak" },
      modes: ["normal", "invalid_type"],
    });
    expect(fallbackDraft.columns.map((c) => c.name)).toEqual(["sku_code", "qty"]);
    expect(fallbackDraft.rows[0].variables).toEqual({ sku_code: "SKU-1", qty: 2 });

    // Row cap <= 50 even with large schema
    const manyProps: Record<string, unknown> = {};
    for (let i = 0; i < 20; i += 1) {
      manyProps[`field_${i}`] = { type: "number", minimum: 1, maximum: 10 };
    }
    const cappedDraft = generateDatasetFromEndpointSchema({
      endpointName: "超大接口",
      method: "POST",
      path: "/v1/big",
      requestSchema: { type: "object", properties: manyProps },
      modes: ["normal", "boundary", "invalid_type"],
    });
    expect(cappedDraft.rows).toHaveLength(50);

    // Chinese default naming & description even when OpenAPI summary is English
    const englishEndpointDraft = generateDatasetFromEndpointSchema({
      endpointName: "Apply for an instant refund with VIP cap and idempotency checks",
      module: "Refunds",
      method: "POST",
      path: "/v1/refunds/instant",
      requestSchema: {
        type: "object",
        required: ["order_id"],
        properties: { order_id: { type: "string", example: "ORD-V5-NORMAL" } },
      },
      modes: ["normal", "missing_required"],
    });
    expect(englishEndpointDraft.name).toBe("接口契约数据 · POST /v1/refunds/instant");
    expect(englishEndpointDraft.description).toContain("正常样例、缺失必填项");
    expect(englishEndpointDraft.description).not.toContain("Apply for an instant refund");
    expect(draft.name).toBe("创建售后工单 · 契约测试数据");
    expect(draft.description).toContain("正常样例");
  });

  it("generateDatasetFromFieldRules supports all 10 rule kinds, validates count/names, and rejects sensitive field names", () => {
    const rules: DataFactoryFieldRule[] = [
      { name: "channel", kind: "fixed", fixedValue: "starmall_app", description: "渠道" },
      { name: "trace_id", kind: "uuid" },
      { name: "qty", kind: "int_range", min: 1, max: 10 },
      { name: "price", kind: "float_range", min: 9.5, max: 99.5, decimals: 2 },
      { name: "tier", kind: "enum", values: ["silver", "gold", "platinum"] },
      { name: "order_no", kind: "order_id", prefix: "SM" },
      { name: "created_ts", kind: "timestamp" },
      { name: "created_iso", kind: "now_iso" },
      { name: "seq_no", kind: "sequence", min: 100 },
      { name: "long_note", kind: "string_length", length: 5000 },
    ];

    const draft = generateDatasetFromFieldRules({
      datasetName: "压测规则数据集",
      module: "orders",
      description: "规则生成",
      count: 4,
      rules,
    });

    expect(() => ApiDatasetInputSchema.parse(draft)).not.toThrow();
    expect(draft.name).toBe("压测规则数据集");
    expect(draft.module).toBe("orders");
    expect(draft.columns).toHaveLength(10);
    expect(draft.rows).toHaveLength(4);

    for (let i = 0; i < draft.rows.length; i += 1) {
      const v = draft.rows[i].variables;
      expect(v.channel).toBe("starmall_app");
      expect(String(v.trace_id)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(Number.isInteger(v.qty)).toBe(true);
      expect(Number(v.qty)).toBeGreaterThanOrEqual(1);
      expect(Number(v.qty)).toBeLessThanOrEqual(10);
      expect(Number(v.price)).toBeGreaterThanOrEqual(9.5);
      expect(Number(v.price)).toBeLessThanOrEqual(99.5);
      expect(v.tier).toBe(["silver", "gold", "platinum"][i % 3]);
      expect(String(v.order_no)).toMatch(
        new RegExp(`^SM-\\d{8}-${String(i + 1).padStart(4, "0")}$`),
      );
      expect(typeof v.created_ts).toBe("number");
      expect(Number.isNaN(Date.parse(String(v.created_iso)))).toBe(false);
      expect(v.seq_no).toBe(100 + i);
      expect(String(v.long_note)).toBe("a".repeat(2000));
    }

    // Reject sensitive field names
    expect(() =>
      generateDatasetFromFieldRules({
        datasetName: "非法敏感字段",
        count: 2,
        rules: [{ name: "client_secret", kind: "fixed", fixedValue: "abc" }],
      }),
    ).toThrow(/敏感|凭据|client_secret/i);

    expect(() =>
      generateDatasetFromFieldRules({
        datasetName: "非法嵌套敏感值",
        count: 1,
        rules: [{ name: "payload", kind: "fixed", fixedValue: { api_key: "sk-123" } }],
      }),
    ).toThrow(/敏感|凭据|api_key/i);

    // Reject invalid variable names & out-of-range counts
    expect(() =>
      generateDatasetFromFieldRules({
        datasetName: "非法变量名",
        count: 1,
        rules: [{ name: "bad-var", kind: "fixed", fixedValue: "x" }],
      }),
    ).toThrow(/变量名|标识符/);

    expect(() =>
      generateDatasetFromFieldRules({
        datasetName: "超限行数",
        count: 51,
        rules: [{ name: "ok_var", kind: "fixed", fixedValue: "x" }],
      }),
    ).toThrow(/1.*50|行数|count/i);

    expect(() =>
      generateDatasetFromFieldRules({
        datasetName: "零行数",
        count: 0,
        rules: [{ name: "ok_var", kind: "fixed", fixedValue: "x" }],
      }),
    ).toThrow(/1.*50|行数|count/i);
  });
});

describe("API Testing V2 Built-In Crypto/Time Functions & Ordered Variable Pre-Evaluation", () => {
  it("evaluates time offset, crypto/hash/HMAC, encoding, concat, and nested expressions deterministically without eval", () => {
    const fixedNow = new Date("2026-12-22T08:00:00.000Z");
    const baseSec = Math.floor(fixedNow.getTime() / 1000);
    const vars = {
      order_id: "ORD-V5-NORMAL",
      ts: baseSec,
      app_secret: "demo-hmac-key-2026",
      text: "Hello TestMesh!",
      query: "a=1&b=中文 空格",
    };
    const ctx = { now: fixedNow };

    // Time offsets preserve integer / ISO types
    expect(interpolateValue("${timestamp_offset(-3600)}", vars, ctx)).toBe(baseSec - 3600);
    expect(interpolateValue("${timestamp_ms_offset(5000)}", vars, ctx)).toBe(
      fixedNow.getTime() + 5000,
    );
    expect(interpolateValue("${now_iso_offset(60)}", vars, ctx)).toBe(
      "2026-12-22T08:01:00.000Z",
    );

    // String & encoding helpers
    expect(interpolateValue("${concat(order_id, ':', ts)}", vars, ctx)).toBe(
      `ORD-V5-NORMAL:${baseSec}`,
    );
    expect(interpolateValue("${lower(order_id)}", vars, ctx)).toBe("ord-v5-normal");
    expect(interpolateValue("${upper('starmall')}", vars, ctx)).toBe("STARMALL");

    const b64 = interpolateValue("${base64_encode(text)}", vars, ctx);
    expect(b64).toBe(Buffer.from("Hello TestMesh!", "utf8").toString("base64"));
    expect(interpolateValue("${base64_decode(b64)}", { b64 }, ctx)).toBe("Hello TestMesh!");

    const encoded = interpolateValue("${url_encode(query)}", vars, ctx);
    expect(encoded).toBe(encodeURIComponent("a=1&b=中文 空格"));
    expect(interpolateValue("${url_decode(encoded)}", { encoded }, ctx)).toBe("a=1&b=中文 空格");

    // Hash & HMAC helpers (including nested calls & quoted commas/parens)
    expect(interpolateValue("${md5('hello,world(1)')}", vars, ctx)).toBe(
      createHash("md5").update("hello,world(1)", "utf8").digest("hex"),
    );
    const sha = interpolateValue("${sha256(concat(order_id, ':', ts))}", vars, ctx);
    expect(sha).toBe(
      createHash("sha256").update(`ORD-V5-NORMAL:${baseSec}`, "utf8").digest("hex"),
    );

    const hmacHex = interpolateValue(
      "${hmac_sha256(concat(order_id, '|', ts), app_secret)}",
      vars,
      ctx,
    );
    expect(hmacHex).toBe(
      createHmac("sha256", "demo-hmac-key-2026")
        .update(`ORD-V5-NORMAL|${baseSec}`, "utf8")
        .digest("hex"),
    );

    const hmacB64 = interpolateValue(
      "${hmac_sha256_base64(concat(order_id, '|', ts), app_secret)}",
      vars,
      ctx,
    );
    expect(Buffer.from(String(hmacB64), "base64").toString("hex")).toBe(hmacHex);

    // Reject unknown function or excessive nesting
    expect(() => interpolateValue("${eval('1+1')}", vars, ctx)).toThrow(/Unsupported function/i);
    expect(() =>
      interpolateValue("${lower(upper(lower(upper(lower(upper(lower(order_id)))))))}", vars, ctx),
    ).toThrow(/nesting depth/i);
  });

  it("pre-evaluates dataset & scenario variables in declaration order once per case and redacts runtimeAuth.variables", async () => {
    const fixedNow = new Date("2026-12-22T08:00:00.000Z");
    const expectedTs = Math.floor(fixedNow.getTime() / 1000);
    let uuidSeq = 0;
    const seenRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> =
      [];

    const fetchImpl: typeof fetch = async (_url, init) => {
      const headersObj: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersObj[k.toLowerCase()] = String(v);
        }
      }
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      seenRequests.push({ headers: headersObj, body: parsedBody });
      return new Response(
        JSON.stringify({
          ok: true,
          echo_sign: headersObj["x-sign"],
          raw_template: "${timestamp()}",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const doc: ApiScenarioDocumentV2 = {
      format: API_V2_YAML_FORMAT,
      name: "签名与动态时间戳数据集测试",
      dataset_ref: "signed_dataset",
      steps: [
        {
          kind: "request",
          name: "发送带签名请求",
          request: {
            method: "POST",
            path: "/v1/signed",
            headers: {
              "X-Timestamp": "${ts}",
              "X-Nonce": "${nonce}",
              "X-Sign": "${sign}",
            },
            json: {
              order_id: "${order_id}",
              ts: "${ts}",
              nonce: "${nonce}",
              sign: "${sign}",
            },
          },
          expected_status: 200,
          captures: [{ name: "server_raw", type: "jsonpath", expression: "$.raw_template" }],
          assertions: [
            { type: "jsonpath", expression: "$.ok", operator: "==", expected: true },
          ],
        },
        {
          kind: "request",
          name: "二次请求确认不二次展开外部响应模板且复用同轮签名",
          request: {
            method: "POST",
            path: "/v1/verify",
            json: {
              same_ts: "${ts}",
              same_nonce: "${nonce}",
              same_sign: "${sign}",
              untouched_raw: "${server_raw}",
            },
          },
          expected_status: 200,
          assertions: [
            { type: "jsonpath", expression: "$.ok", operator: "==", expected: true },
          ],
        },
      ],
    };

    const result = await runApiScenarioV2({
      document: doc,
      baseUrl: "http://127.0.0.1:3901",
      runtimeAuth: {
        type: "none",
        variables: {
          sign_salt: "top-secret-salt-value",
        },
      },
      datasetsByName: {
        signed_dataset: {
          id: "ds-sign-1",
          name: "signed_dataset",
          rows: [
            {
              id: "row-1",
              name: "动态签名行",
              enabled: true,
              tags: ["signed"],
              variables: {
                order_id: "ORD-V5-NORMAL",
                ts: "${timestamp()}",
                nonce: "${uuid()}",
                sign: "${hmac_sha256(concat(order_id, ':', ts, ':', nonce), sign_salt)}",
              },
            },
          ],
        },
      },
      generatorCtx: {
        now: fixedNow,
        uuid: () => `uuid-fixed-${++uuidSeq}`,
      },
      fetchImpl,
    });

    expect(result.status).toBe("passed");
    expect(uuidSeq).toBe(1); // uuid() evaluated ONCE during row pre-eval, reused across both steps
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0].body.ts).toBe(expectedTs);
    expect(seenRequests[0].headers["x-timestamp"]).toBe(String(expectedTs));
    expect(seenRequests[0].body.nonce).toBe("uuid-fixed-1");
    expect(seenRequests[0].body.sign).toBe(seenRequests[1].body.same_sign);
    expect(seenRequests[0].headers["x-sign"]).toBe(seenRequests[0].body.sign);
    expect(String(seenRequests[0].body.sign)).toMatch(/^[a-f0-9]{64}$/);
    // External server response containing "${timestamp()}" must NOT be re-evaluated
    expect(seenRequests[1].body.untouched_raw).toBe("${timestamp()}");
    // runtimeAuth.variables must be unconditionally redacted in snapshots even with non-secret key name
    expect(result.finalVariables.sign_salt).toBe(REDACTED_PLACEHOLDER);
    expect(result.dataCases[0].variablesSnapshot.sign_salt).toBe(REDACTED_PLACEHOLDER);
    expect(JSON.stringify(result)).not.toContain("top-secret-salt-value");
  });

  it("reports clear case error when dataset variable expression fails and still executes teardown", async () => {
    let teardownCalled = false;
    const fetchImpl: typeof fetch = async () => {
      teardownCalled = true;
      return new Response(JSON.stringify({ reset: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const result = await runApiScenarioV2({
      document: {
        format: API_V2_YAML_FORMAT,
        name: "非法变量表达式测试",
        teardown_refs: ["cleanup_comp"],
        dataset_ref: "bad_expr_ds",
        steps: [
          {
            kind: "request",
            name: "不应执行的步骤",
            request: { method: "GET", path: "/health" },
            expected_status: 200,
          },
        ],
      },
      baseUrl: "http://127.0.0.1:3901",
      componentsByName: {
        cleanup_comp: {
          lineageId: "lin-clean",
          name: "cleanup_comp",
          document: {
            format: API_V2_YAML_FORMAT,
            name: "cleanup_comp",
            asset_kind: "component",
            steps: [
              {
                kind: "request",
                name: "清理",
                request: { method: "POST", path: "/v1/admin/reset" },
                expected_status: 200,
              },
            ],
          },
        },
      },
      datasetsByName: {
        bad_expr_ds: {
          id: "ds-bad",
          name: "bad_expr_ds",
          rows: [
            {
              id: "r1",
              name: "非法函数行",
              enabled: true,
              tags: [],
              variables: { bad_sig: "${unknown_crypto('abc')}" },
            },
          ],
        },
      },
      fetchImpl,
    });

    expect(result.status).toBe("error");
    expect(result.dataCases[0].status).toBe("error");
    expect(result.dataCases[0].error).toMatch(/Unsupported function/i);
    expect(teardownCalled).toBe(true);
  });

  it("enforces pro-review security hardening: secret redaction across outputs, strict placeholder & body checks, expression bounds, component input order, and data-factory prefix fixes", async () => {
    // 1. Schema hardening: prototype var names, empty runtimeAuth.variables, partial template bypass, raw request.body secrets
    expect(
      RuntimeAuthInputSchema.safeParse({
        type: "none",
        variables: JSON.parse('{"__proto__":"x"}') as Record<string, string>,
      }).success,
    ).toBe(false);
    expect(
      RuntimeAuthInputSchema.safeParse({
        type: "none",
        variables: { constructor: "x" },
      }).success,
    ).toBe(false);
    expect(
      RuntimeAuthInputSchema.safeParse({
        type: "none",
        variables: { app_secret: "" },
      }).success,
    ).toBe(false);

    expect(() =>
      assertScenarioNoPersistedSecrets(
        ApiScenarioDocumentV2Schema.parse({
          format: API_V2_YAML_FORMAT,
          name: "partial-secret-bypass",
          steps: [
            {
              kind: "request",
              name: "bypass",
              request: {
                method: "POST",
                path: "/v1/auth",
                headers: { Authorization: "Bearer sk-live-secret-${nonce}" },
              },
            },
          ],
        }),
      ),
    ).toThrow(/硬编码敏感凭据|占位符/);

    expect(() =>
      assertScenarioNoPersistedSecrets(
        ApiScenarioDocumentV2Schema.parse({
          format: API_V2_YAML_FORMAT,
          name: "raw-body-secret",
          steps: [
            {
              kind: "request",
              name: "raw-form",
              request: {
                method: "POST",
                path: "/v1/login",
                body: "client_id=qa&client_secret=super-raw-secret-123",
              },
            },
          ],
        }),
      ),
    ).toThrow(/硬编码敏感凭据|敏感字段/);

    // 2. Expression hardening: 6-level nesting succeeds (7 fails), safe int errors do not leak secret value, bounds checks
    expect(
      interpolateValue("${lower(upper(lower(upper(lower(upper('AbC'))))))}", {}),
    ).toBe("abc");
    expect(() =>
      interpolateValue("${lower(upper(lower(upper(lower(upper(lower('AbC')))))))}", {}),
    ).toThrow(/nesting depth/i);
    expect(() =>
      interpolateValue("${timestamp_offset(secret_key)}", { secret_key: "ultra-secret-val-999" }),
    ).toThrow(/received string/);
    try {
      interpolateValue("${timestamp_offset(secret_key)}", { secret_key: "ultra-secret-val-999" });
    } catch (err) {
      expect(err instanceof Error ? err.message : String(err)).not.toContain("ultra-secret-val-999");
    }
    expect(() => interpolateValue("${random_int(0, 9007199254740991)}", {})).toThrow(/range/i);
    expect(() => interpolateValue("${now_iso_offset(999999999999999)}", {})).toThrow(/out of valid/i);

    // 3. Runner: runtimeAuth.variables scrubbed everywhere + sensitive jsonpath assertion redacted + component inputs before variables
    const rawSecret = "mega-secret-signing-token-778899";
    const fetchImpl: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("/v1/comp-check")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ derived_ok: body.derived === "prefix:from-caller" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          echo: `received ${rawSecret}`,
          access_token: "leaked-access-token-abc",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const runRes = await runApiScenarioV2({
      document: {
        format: API_V2_YAML_FORMAT,
        name: "脱敏与组件变量顺序回归",
        steps: [
          {
            kind: "include",
            name: "调用组件验证 inputs 优先",
            component_ref: "comp_with_derived_var",
            inputs: { caller_val: "from-caller" },
          },
          {
            kind: "request",
            name: "携带临时变量并触发敏感字段断言失败",
            request: {
              method: "POST",
              path: "/v1/echo/${sign_salt}",
              json: { payload: "${sign_salt}" },
            },
            expected_status: 200,
            captures: [{ name: "echo_val", type: "jsonpath", expression: "$.echo" }],
            assertions: [
              { type: "jsonpath", expression: "$.access_token", operator: "not_exists" },
            ],
          },
        ],
      },
      baseUrl: "http://127.0.0.1:3901",
      runtimeAuth: {
        type: "none",
        variables: { sign_salt: rawSecret },
      },
      componentsByName: {
        comp_with_derived_var: {
          lineageId: "lin-derived",
          name: "comp_with_derived_var",
          document: {
            format: API_V2_YAML_FORMAT,
            name: "comp_with_derived_var",
            asset_kind: "component",
            variables: { derived: "${concat('prefix:', caller_val)}" },
            steps: [
              {
                kind: "request",
                name: "验证派生变量",
                request: { method: "POST", path: "/v1/comp-check", json: { derived: "${derived}" } },
                expected_status: 200,
                assertions: [{ type: "jsonpath", expression: "$.derived_ok", operator: "==", expected: true }],
              },
            ],
          },
        },
      },
      fetchImpl,
    });

    const derivedStep = runRes.items.find((item) => item.stepName === "验证派生变量");
    const echoStep = runRes.items.find((item) => item.stepName === "携带临时变量并触发敏感字段断言失败");
    expect(derivedStep?.status).toBe("passed");
    expect(echoStep?.status).toBe("failed");
    const serialized = JSON.stringify(runRes);
    expect(serialized).not.toContain(rawSecret);
    expect(serialized).not.toContain("leaked-access-token-abc");
    expect(echoStep?.resolvedUrl).toContain(REDACTED_PLACEHOLDER);
    const tokenAssertion = echoStep?.assertions.find((a) => a.expression === "$.access_token");
    expect(tokenAssertion?.passed).toBe(false);
    expect(tokenAssertion?.actual).toBe(REDACTED_PLACEHOLDER);

    // 4. Data factory prefix & order_id double-hyphen fix
    const factoryDraft = generateDatasetFromFieldRules({
      datasetName: "规则测试",
      count: 2,
      rules: [
        { name: "order_id", kind: "order_id", prefix: "ORD-" },
        { name: "seq_id", kind: "sequence", prefix: "SEQ-", min: 10 },
        { name: "code", kind: "string_length", prefix: "PRE_", length: 8 },
      ],
    });
    expect(String(factoryDraft.rows[0].variables.order_id)).toMatch(/^ORD-\d{8}-0001$/);
    expect(String(factoryDraft.rows[0].variables.order_id)).not.toContain("ORD--");
    expect(factoryDraft.rows[0].variables.seq_id).toBe("SEQ-10");
    expect(factoryDraft.rows[1].variables.seq_id).toBe("SEQ-11");
    expect(String(factoryDraft.rows[0].variables.code)).toMatch(/^PRE_.{4}$/);
    expect(String(factoryDraft.rows[0].variables.code)).toHaveLength(8);

    const clampedDraft = generateDatasetFromEndpointSchema({
      endpointName: "长文本接口",
      module: "test",
      method: "POST",
      path: "/v1/long",
      requestSchema: {
        type: "object",
        properties: {
          bio: { type: "string", maxLength: 5000 },
        },
      },
      modes: ["boundary"],
    });
    const maxLenRow = clampedDraft.rows.find((r) => r.name.includes("bio"));
    expect(maxLenRow?.name).toContain("2000");
    expect(String(maxLenRow?.variables.bio)).toHaveLength(2000);
  });
});
