import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { parseOpenApi3Rich } from "../server/api-testing-v2/openapi-parser.js";
import type { ApiScenarioRunExecutionResult } from "../server/api-testing-v2/runner.js";
import type { ApiScenarioDocumentV2 } from "../server/api-testing-v2/schema.js";
import { ApiAutomationV2PostgresStore } from "../server/api-testing-v2/store.js";

function loadEnvLocalIfPresent(): void {
  const envLocalPath = path.resolve(process.cwd(), ".env.local");
  if (!fs.existsSync(envLocalPath)) return;
  const content = fs.readFileSync(envLocalPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvLocalIfPresent();

function createTestPool(): pg.Pool | null {
  if (process.env.DATABASE_URL?.trim()) {
    return new pg.Pool({ connectionString: process.env.DATABASE_URL.trim() });
  }
  if (!process.env.PG_LOCAL_PASSWORD) {
    return null;
  }
  return new pg.Pool({
    host: process.env.PGHOST?.trim() || "127.0.0.1",
    port: Number(process.env.PGPORT || "5432"),
    user: process.env.PGUSER?.trim() || "postgres",
    password: process.env.PG_LOCAL_PASSWORD,
    database: process.env.PGDATABASE?.trim() || "testmesh",
  });
}

async function withIsolatedStore(
  fn: (ctx: {
    store: ApiAutomationV2PostgresStore;
    pool: pg.Pool;
    schema: string;
  }) => Promise<void>,
): Promise<void> {
  const pool = createTestPool();
  if (!pool) {
    throw new Error("缺少 PG_LOCAL_PASSWORD 或 DATABASE_URL，无法运行 PostgreSQL 集成测试");
  }
  const schema = `td_api_v2_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  try {
    const store = new ApiAutomationV2PostgresStore(pool, schema);
    await store.setup();
    await fn({ store, pool, schema });
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await pool.end();
  }
}

const OPENAPI_V1 = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Orders API", version: "1.0.0" },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        summary: "创建订单",
        tags: ["orders"],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  sku: { type: "string", example: "SKU-001" },
                  qty: { type: "integer", example: 1 },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "created",
            content: {
              "application/json": {
                schema: { type: "object", properties: { id: { type: "string" } } },
              },
            },
          },
        },
      },
    },
    "/orders/{id}": {
      get: {
        operationId: "getOrder",
        summary: "查询订单",
        tags: ["orders"],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: { "200": { description: "ok" } },
      },
    },
  },
});

const OPENAPI_V2 = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Orders API", version: "2.0.0" },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        summary: "创建订单 v2",
        tags: ["orders"],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  sku: { type: "string", example: "SKU-999" },
                  qty: { type: "integer", example: 2 },
                  couponCode: { type: "string", example: "SAVE10" },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "created",
            content: {
              "application/json": {
                schema: { type: "object", properties: { id: { type: "string" } } },
              },
            },
          },
        },
      },
    },
    "/orders/{id}": {
      get: {
        operationId: "getOrder",
        summary: "查询订单",
        tags: ["orders"],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: { "200": { description: "ok" } },
      },
      delete: {
        operationId: "cancelOrder",
        summary: "取消订单",
        tags: ["orders"],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: { "204": { description: "deleted" } },
      },
    },
  },
});

function makeExecutionResult(
  status: "passed" | "failed" | "error",
  detail = "",
): ApiScenarioRunExecutionResult {
  return {
    status,
    passedCases: status === "passed" ? 1 : 0,
    failedCases: status === "passed" ? 0 : 1,
    passedSteps: status === "passed" ? 1 : 0,
    failedSteps: status === "passed" ? 0 : 1,
    totalHttpRequests: 1,
    durationMs: 42,
    items: [
      {
        stepName: "创建订单",
        kind: "request",
        method: "POST",
        resolvedUrl: "http://127.0.0.1:4000/orders",
        statusCode: status === "passed" ? 201 : 500,
        durationMs: 42,
        status,
        ...(detail ? { error: detail } : {}),
        captures: status === "passed" ? { orderId: "ord-1" } : {},
        assertions: [
          {
            type: "status",
            operator: "==",
            expected: 201,
            actual: status === "passed" ? 201 : 500,
            passed: status === "passed",
          },
        ],
      },
    ],
    dataCases: [
      {
        name: "默认用例",
        status,
        durationMs: 42,
        passedSteps: status === "passed" ? 1 : 0,
        failedSteps: status === "passed" ? 0 : 1,
        variablesSnapshot: { sku: "SKU-001" },
        ...(detail ? { error: detail } : {}),
      },
    ],
    finalVariables: { orderId: "ord-1" },
    ...(detail ? { error: detail } : {}),
  };
}

describe("ApiAutomationV2PostgresStore live PostgreSQL integration", () => {
  it("validates schema identifier to prevent SQL injection", () => {
    const dummyPool = {} as pg.Pool;
    expect(() => new ApiAutomationV2PostgresStore(dummyPool, "valid_schema_1")).not.toThrow();
    expect(() => new ApiAutomationV2PostgresStore(dummyPool, "bad; DROP TABLE x")).toThrow();
    expect(() => new ApiAutomationV2PostgresStore(dummyPool, "123invalid")).toThrow();
    expect(() => new ApiAutomationV2PostgresStore(dummyPool, "")).toThrow();
  });

  it("imports OpenAPI specs with sequential revisions and preserves endpoint IDs across v1 -> v2 re-import", async () => {
    await withIsolatedStore(async ({ store }) => {
      const projectId = "proj-spec-1";
      const parsedV1 = parseOpenApi3Rich(OPENAPI_V1);
      const import1 = await store.importOpenApiSpec({
        projectId,
        sourceKind: "upload",
        filename: "orders-v1.json",
        content: OPENAPI_V1,
        parsed: parsedV1,
        createdBy: "tester",
      });

      expect(import1.spec.revision).toBe(1);
      expect(import1.spec.name).toBe("Orders API");
      expect(import1.spec.operationCount).toBe(2);
      expect(import1.createdCount).toBe(2);
      expect(import1.updatedCount).toBe(0);
      expect(import1.endpoints).toHaveLength(2);

      const postOrdersV1 = import1.endpoints.find(
        (ep) => ep.method === "POST" && ep.path === "/orders",
      );
      const getOrderV1 = import1.endpoints.find(
        (ep) => ep.method === "GET" && ep.path === "/orders/{id}",
      );
      expect(postOrdersV1).toBeDefined();
      expect(getOrderV1).toBeDefined();
      expect(postOrdersV1!.anchored).toBe(true);
      expect(postOrdersV1!.sourceKind).toBe("openapi");
      expect(postOrdersV1!.specId).toBe(import1.spec.id);

      const parsedV2 = parseOpenApi3Rich(OPENAPI_V2);
      const import2 = await store.importOpenApiSpec({
        projectId,
        sourceKind: "upload",
        filename: "orders-v2.json",
        content: OPENAPI_V2,
        parsed: parsedV2,
        createdBy: "tester",
      });

      expect(import2.spec.revision).toBe(2);
      expect(import2.createdCount).toBe(1);
      expect(import2.updatedCount).toBe(2);
      expect(import2.endpoints).toHaveLength(3);

      const postOrdersV2 = import2.endpoints.find(
        (ep) => ep.method === "POST" && ep.path === "/orders",
      )!;
      const getOrderV2 = import2.endpoints.find(
        (ep) => ep.method === "GET" && ep.path === "/orders/{id}",
      )!;

      // Endpoint IDs remain STABLE across re-import!
      expect(postOrdersV2.id).toBe(postOrdersV1!.id);
      expect(getOrderV2.id).toBe(getOrderV1!.id);
      // Changed endpoint gets new contentSha256, unchanged endpoint keeps same contentSha256
      expect(postOrdersV2.contentSha256).not.toBe(postOrdersV1!.contentSha256);
      expect(getOrderV2.contentSha256).toBe(getOrderV1!.contentSha256);
      expect(postOrdersV2.specId).toBe(import2.spec.id);

      const specs = await store.listSpecs(projectId);
      expect(specs).toHaveLength(2);
      expect(specs[0].revision).toBe(2);
      expect((await store.getSpec(projectId, import1.spec.id))?.revision).toBe(1);

      const manualEp = await store.upsertEndpoint({
        projectId,
        sourceKind: "manual",
        module: "health",
        name: "健康检查",
        method: "GET",
        path: "/health",
        createdBy: "tester",
      });
      expect(manualEp.anchored).toBe(false);

      const filtered = await store.listEndpoints(projectId, {
        module: "orders",
        sourceKind: "openapi",
        search: "取消",
      });
      expect(filtered).toHaveLength(1);
      expect(filtered[0].method).toBe("DELETE");

      expect(await store.deleteEndpoint(projectId, manualEp.id)).toBe(true);
      expect(await store.getEndpoint(projectId, manualEp.id)).toBeNull();
    });
  }, 20_000);

  it("enforces dataset CRUD, rejects sensitive variables, and tracks referencing scenarios", async () => {
    await withIsolatedStore(async ({ store }) => {
      const projectId = "proj-ds-1";

      await expect(
        store.createDataset({
          projectId,
          name: "非法凭据数据集",
          rows: [
            {
              id: "r1",
              name: "带密码行",
              enabled: true,
              tags: [],
              variables: { username: "alice", password: "secret" },
            },
          ],
          createdBy: "tester",
        }),
      ).rejects.toThrow("禁止持久化敏感凭据字段");

      const ds = await store.createDataset({
        projectId,
        name: "下单数据",
        module: "orders",
        description: "正常与边界下单数据",
        columns: [{ name: "sku" }, { name: "qty" }],
        rows: [
          {
            id: "r1",
            name: "标准单",
            enabled: true,
            tags: ["smoke"],
            variables: { sku: "SKU-001", qty: 1 },
          },
        ],
        createdBy: "tester",
      });

      await expect(
        store.updateDataset(projectId, ds.id, {
          rows: [
            {
              id: "r1",
              name: "注入 token",
              enabled: true,
              tags: [],
              variables: { api_token: "tok-123" },
            },
          ],
        }),
      ).rejects.toThrow("禁止持久化敏感凭据字段");

      const scenarioDoc: ApiScenarioDocumentV2 = {
        format: "testmesh-api/v2",
        name: "数据驱动下单",
        asset_kind: "testcase",
        dataset_ref: "下单数据",
        steps: [
          {
            kind: "request",
            name: "下单",
            request: { method: "POST", path: "/orders", json: { sku: "{{sku}}" } },
            expected_status: 201,
          },
        ],
      };
      const draft = await store.createScenarioDraft({
        projectId,
        name: "数据驱动下单",
        origin: "manual",
        document: scenarioDoc,
        createdBy: "tester",
      });
      expect(draft.referencedDatasetIds).toEqual([ds.id]);

      const refs = await store.findReferencingScenariosForDataset(projectId, ds.id);
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({
        id: draft.id,
        lineageId: draft.lineageId,
        version: 1,
        name: "数据驱动下单",
        status: "draft",
        assetKind: "testcase",
      });

      const listedDatasets = await store.listDatasets(projectId);
      expect(listedDatasets).toHaveLength(1);
      expect(listedDatasets[0].referencingScenarioCount).toBe(1);

      const updatedDs = await store.updateDataset(projectId, ds.id, {
        description: "更新后的描述",
        rows: [
          {
            id: "r1",
            name: "标准单",
            enabled: true,
            tags: ["smoke"],
            variables: { sku: "SKU-001", qty: 2 },
          },
        ],
      });
      expect(updatedDs.contentSha256).not.toBe(ds.contentSha256);

      expect(await store.deleteDataset(projectId, ds.id)).toBe(true);
      expect(await store.getDataset(projectId, ds.id)).toBeNull();
    });
  }, 20_000);

  it("Review Focus #3: detects upstream endpoint, dataset, and component drift while keeping historical runs immutable", async () => {
    await withIsolatedStore(async ({ store }) => {
      const projectId = "proj-drift-1";

      const imported = await store.importOpenApiSpec({
        projectId,
        sourceKind: "upload",
        filename: "orders-v1.json",
        content: OPENAPI_V1,
        parsed: parseOpenApi3Rich(OPENAPI_V1),
        createdBy: "tester",
      });
      const createOrderEp = imported.endpoints.find(
        (ep) => ep.method === "POST" && ep.path === "/orders",
      )!;

      const ds = await store.createDataset({
        projectId,
        name: "订单用例集",
        rows: [
          {
            id: "row-1",
            name: "正常下单",
            enabled: true,
            tags: [],
            variables: { sku: "SKU-001", qty: 1 },
          },
        ],
        createdBy: "tester",
      });

      // Create & approve reusable setup component
      const compDocV1: ApiScenarioDocumentV2 = {
        format: "testmesh-api/v2",
        name: "初始化测试夹具",
        asset_kind: "component",
        steps: [
          {
            kind: "request",
            name: "查询夹具",
            request: { method: "GET", path: "/fixture" },
            expected_status: 200,
          },
        ],
      };
      const compDraftV1 = await store.createScenarioDraft({
        projectId,
        assetKind: "component",
        name: "初始化测试夹具",
        origin: "manual",
        document: compDocV1,
        createdBy: "tester",
      });
      const compApprovedV1 = await store.approveScenario(projectId, compDraftV1.id, "reviewer");

      // Create & approve testcase referencing endpoint, dataset, and component
      const tcDoc: ApiScenarioDocumentV2 = {
        format: "testmesh-api/v2",
        name: "创建订单端到端",
        asset_kind: "testcase",
        dataset_id: ds.id,
        setup_refs: ["初始化测试夹具"],
        steps: [
          {
            kind: "request",
            name: "创建订单",
            endpoint_id: createOrderEp.id,
            expected_status: 201,
          },
        ],
      };
      const tcDraft = await store.createScenarioDraft({
        projectId,
        name: "创建订单端到端",
        origin: "manual",
        document: tcDoc,
        createdBy: "tester",
      });
      expect(tcDraft.referencedEndpointIds).toEqual([createOrderEp.id]);
      expect(tcDraft.referencedDatasetIds).toEqual([ds.id]);
      expect(tcDraft.referencedComponentLineageIds).toEqual([compApprovedV1.lineageId]);

      const tcApproved = await store.approveScenario(projectId, tcDraft.id, "reviewer");
      expect(tcApproved.status).toBe("approved");
      expect(tcApproved.upstreamChanged).toBe(false);
      expect(tcApproved.changedRefs).toEqual([]);
      expect(tcApproved.boundRefsSha[`endpoint:${createOrderEp.id}`]).toBe(
        createOrderEp.contentSha256,
      );
      expect(tcApproved.boundRefsSha[`dataset:${ds.id}`]).toBe(ds.contentSha256);
      expect(tcApproved.boundRefsSha[`component:${compApprovedV1.lineageId}`]).toBe(
        compApprovedV1.contentSha256,
      );

      // Verify endpoint referencing scenarios & count
      const epRefs = await store.findReferencingScenariosForEndpoint(projectId, createOrderEp.id);
      expect(epRefs).toHaveLength(1);
      expect(epRefs[0].id).toBe(tcApproved.id);
      const epListed = await store.listEndpoints(projectId);
      const listedCreateOrder = epListed.find((e) => e.id === createOrderEp.id)!;
      expect(listedCreateOrder.referencingScenarioCount).toBe(1);

      // Save historical run snapshot
      const startedAt = new Date("2026-12-18T01:00:00.000Z");
      const finishedAt = new Date("2026-12-18T01:00:01.000Z");
      const savedRun = await store.saveRun({
        projectId,
        scenarioId: tcApproved.id,
        lineageId: tcApproved.lineageId,
        scenarioVersion: tcApproved.version,
        scenarioName: tcApproved.name,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        triggeredBy: "tester",
        result: makeExecutionResult("passed"),
        startedAt,
        finishedAt,
      });

      // Mutate upstream endpoint, dataset, and component (derive v2 -> edit -> approve v2)
      await store.updateEndpoint(projectId, createOrderEp.id, {
        defaultBody: { sku: "SKU-NEW", qty: 9 },
      });
      await store.updateDataset(projectId, ds.id, {
        rows: [
          {
            id: "row-1",
            name: "正常下单",
            enabled: true,
            tags: [],
            variables: { sku: "SKU-CHANGED", qty: 3 },
          },
        ],
      });
      const compDraftV2 = await store.deriveDraftFromApproved(
        projectId,
        compApprovedV1.id,
        "tester",
      );
      await store.updateScenarioDraft(projectId, compDraftV2.id, {
        document: {
          ...compDocV1,
          steps: [
            {
              kind: "request",
              name: "查询夹具 v2",
              request: { method: "GET", path: "/fixture-v2" },
              expected_status: 200,
            },
          ],
        },
      });
      await store.approveScenario(projectId, compDraftV2.id, "reviewer");

      // Live drift detection on getScenario & listScenarios
      const fetched = await store.getScenario(projectId, tcApproved.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.upstreamChanged).toBe(true);
      expect(fetched!.changedRefs).toHaveLength(3);
      expect(fetched!.changedRefs).toEqual(
        expect.arrayContaining([
          { kind: "endpoint", id: createOrderEp.id, name: createOrderEp.name, reason: "modified" },
          { kind: "dataset", id: ds.id, name: ds.name, reason: "modified" },
          {
            kind: "component",
            id: compApprovedV1.lineageId,
            name: "初始化测试夹具",
            reason: "superseded",
          },
        ]),
      );

      const listed = await store.listScenarios(projectId, { assetKind: "testcase" });
      expect(listed).toHaveLength(1);
      expect(listed[0].upstreamChanged).toBe(true);
      expect(listed[0].changedRefs).toHaveLength(3);

      // Deleting endpoint flips its drift reason to "deleted"
      await store.deleteEndpoint(projectId, createOrderEp.id);
      const afterDelete = await store.getScenario(projectId, tcApproved.id);
      expect(afterDelete!.changedRefs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "endpoint",
            id: createOrderEp.id,
            reason: "deleted",
          }),
        ]),
      );

      // Historical run snapshot MUST remain completely untouched
      const reloadedRun = await store.getRunById(savedRun.id);
      expect(reloadedRun).toEqual(savedRun);
      expect(reloadedRun!.status).toBe("passed");
      expect(reloadedRun!.items[0].statusCode).toBe(201);
    });
  }, 20_000);

  it("Review Focus #4: prevents duplicate/concurrent drafts on the same lineage and atomically supersedes prior approved version", async () => {
    await withIsolatedStore(async ({ store }) => {
      const projectId = "proj-lineage-1";
      const docV1: ApiScenarioDocumentV2 = {
        format: "testmesh-api/v2",
        name: "支付扣款",
        asset_kind: "testcase",
        steps: [
          {
            kind: "request",
            name: "发起扣款",
            request: { method: "POST", path: "/pay" },
            expected_status: 200,
          },
        ],
      };

      const v1Draft = await store.createScenarioDraft({
        projectId,
        approvedSuiteId: "suite-a",
        approvedTestCaseIds: ["TC-001"],
        name: "支付扣款",
        origin: "ai_generated",
        document: docV1,
        createdBy: "ai",
      });
      const v1Approved = await store.approveScenario(projectId, v1Draft.id, "reviewer");
      expect(v1Approved.status).toBe("approved");
      expect(v1Approved.version).toBe(1);

      // Approved version cannot be modified or deleted
      await expect(
        store.updateScenarioDraft(projectId, v1Approved.id, { name: "非法修改" }),
      ).rejects.toThrow();
      await expect(store.deleteDraftScenario(projectId, v1Approved.id)).rejects.toThrow();

      // Concurrent derive calls on the same lineage: exactly one succeeds, one fails with conflict
      const [attempt1, attempt2] = await Promise.allSettled([
        store.deriveDraftFromApproved(projectId, v1Approved.id, "user-a"),
        store.deriveDraftFromApproved(projectId, v1Approved.id, "user-b"),
      ]);
      const fulfilled = [attempt1, attempt2].filter((r) => r.status === "fulfilled");
      const rejected = [attempt1, attempt2].filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason.message).toContain("已存在草稿");

      const v2Draft = (fulfilled[0] as PromiseFulfilledResult<typeof v1Draft>).value;
      expect(v2Draft.lineageId).toBe(v1Approved.lineageId);
      expect(v2Draft.version).toBe(2);
      expect(v2Draft.status).toBe("draft");

      // Sequential duplicate derive also throws conflict
      await expect(
        store.deriveDraftFromApproved(projectId, v1Approved.id, "user-c"),
      ).rejects.toThrow("已存在草稿");

      // Edit v2 draft and approve -> v1 becomes superseded atomically, v2 becomes approved
      const v2Edited = await store.updateScenarioDraft(projectId, v2Draft.id, {
        name: "支付扣款 v2",
        document: {
          ...docV1,
          name: "支付扣款 v2",
          steps: [
            {
              kind: "request",
              name: "发起扣款 v2",
              request: { method: "POST", path: "/pay/v2" },
              expected_status: 200,
            },
          ],
        },
      });
      expect(v2Edited.name).toBe("支付扣款 v2");

      const [approveAttempt1, approveAttempt2] = await Promise.allSettled([
        store.approveScenario(projectId, v2Draft.id, "reviewer-2"),
        store.approveScenario(projectId, v2Draft.id, "reviewer-3"),
      ]);
      const approvedFulfilled = [approveAttempt1, approveAttempt2].filter(
        (r) => r.status === "fulfilled",
      );
      const approvedRejected = [approveAttempt1, approveAttempt2].filter(
        (r) => r.status === "rejected",
      );
      expect(approvedFulfilled).toHaveLength(1);
      expect(approvedRejected).toHaveLength(1);

      const v2Approved = (approvedFulfilled[0] as PromiseFulfilledResult<typeof v1Approved>).value;
      expect(v2Approved.status).toBe("approved");
      expect(v2Approved.version).toBe(2);

      const v1Reloaded = await store.getScenario(projectId, v1Approved.id);
      expect(v1Reloaded!.status).toBe("superseded");
      await expect(
        store.updateScenarioDraft(projectId, v1Approved.id, { name: "修改旧版" }),
      ).rejects.toThrow();

      const active = await store.getActiveApprovedByLineage(projectId, v1Approved.lineageId);
      expect(active?.id).toBe(v2Approved.id);

      const versions = await store.listScenarioLineageVersions(projectId, v1Approved.lineageId);
      expect(versions.map((v) => ({ version: v.version, status: v.status }))).toEqual([
        { version: 2, status: "approved" },
        { version: 1, status: "superseded" },
      ]);

      // Default listScenarios hides superseded; includeSuperseded shows both
      expect(await store.listScenarios(projectId)).toHaveLength(1);
      expect(await store.listScenarios(projectId, { includeSuperseded: true })).toHaveLength(2);

      // upsertAiScenarioDraft reuses existing lineage for same (projectId, approvedSuiteId, primaryTestCaseId)
      const aiV1 = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId: "suite-ai",
        approvedTestCaseIds: ["TC-AI-1"],
        primaryTestCaseId: "TC-AI-1",
        name: "AI 场景 v1",
        origin: "ai_generated",
        document: docV1,
        createdBy: "ai",
      });
      const aiV1Updated = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId: "suite-ai",
        approvedTestCaseIds: ["TC-AI-1"],
        primaryTestCaseId: "TC-AI-1",
        name: "AI 场景 v1 重生成",
        origin: "ai_generated",
        document: { ...docV1, name: "AI 场景 v1 重生成" },
        createdBy: "ai",
      });
      expect(aiV1Updated.id).toBe(aiV1.id);
      expect(aiV1Updated.version).toBe(1);

      await store.approveScenario(projectId, aiV1Updated.id, "reviewer");
      const aiV2 = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId: "suite-ai",
        approvedTestCaseIds: ["TC-AI-1"],
        primaryTestCaseId: "TC-AI-1",
        name: "AI 场景 v2",
        origin: "ai_generated",
        document: { ...docV1, name: "AI 场景 v2" },
        createdBy: "ai",
      });
      expect(aiV2.lineageId).toBe(aiV1.lineageId);
      expect(aiV2.version).toBe(2);
      expect(aiV2.status).toBe("draft");
      expect(await store.deleteDraftScenario(projectId, aiV2.id)).toBe(true);
      expect(await store.getScenario(projectId, aiV2.id)).toBeNull();
    });
  }, 20_000);

  it("OPA Gate Queries return only the latest regression run per active approved lineage and per spec", async () => {
    await withIsolatedStore(async ({ store }) => {
      const projectId = "proj-opa-1";
      const suiteId = "approved-suite-001";
      const baseDoc: ApiScenarioDocumentV2 = {
        format: "testmesh-api/v2",
        name: "回归场景",
        asset_kind: "testcase",
        steps: [
          {
            kind: "request",
            name: "ping",
            request: { method: "GET", path: "/ping" },
            expected_status: 200,
          },
        ],
      };

      // Lineage A: v1 approved -> failed regression -> later passed regression -> even later failed debug
      const aV1 = await store.approveScenario(
        projectId,
        (
          await store.createScenarioDraft({
            projectId,
            approvedSuiteId: suiteId,
            name: "场景 A",
            origin: "manual",
            document: baseDoc,
            createdBy: "tester",
          })
        ).id,
        "reviewer",
      );

      const aOldFailed = await store.saveRun({
        projectId,
        scenarioId: aV1.id,
        lineageId: aV1.lineageId,
        scenarioVersion: 1,
        scenarioName: aV1.name,
        approvedSuiteId: suiteId,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        triggeredBy: "ci",
        result: makeExecutionResult("failed", "timeout"),
        startedAt: "2026-12-18T01:00:00.000Z",
        finishedAt: "2026-12-18T01:00:10.000Z",
      });

      const aLatestPassed = await store.saveRun({
        projectId,
        scenarioId: aV1.id,
        lineageId: aV1.lineageId,
        scenarioVersion: 1,
        scenarioName: aV1.name,
        approvedSuiteId: suiteId,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        triggeredBy: "ci",
        result: makeExecutionResult("passed"),
        startedAt: "2026-12-18T02:00:00.000Z",
        finishedAt: "2026-12-18T02:00:10.000Z",
      });

      // Newer debug failure MUST be ignored by OPA query
      await store.saveRun({
        projectId,
        scenarioId: aV1.id,
        lineageId: aV1.lineageId,
        scenarioVersion: 1,
        scenarioName: aV1.name,
        approvedSuiteId: suiteId,
        runMode: "debug",
        targetBaseUrl: "http://127.0.0.1:4000",
        triggeredBy: "dev",
        result: makeExecutionResult("failed", "debug experiment"),
        startedAt: "2026-12-18T03:00:00.000Z",
        finishedAt: "2026-12-18T03:00:10.000Z",
      });

      // Lineage B: v1 approved + regression run -> superseded by v2 (no regression run yet on v2)
      const bV1 = await store.approveScenario(
        projectId,
        (
          await store.createScenarioDraft({
            projectId,
            approvedSuiteId: suiteId,
            name: "场景 B",
            origin: "manual",
            document: baseDoc,
            createdBy: "tester",
          })
        ).id,
        "reviewer",
      );
      await store.saveRun({
        projectId,
        scenarioId: bV1.id,
        lineageId: bV1.lineageId,
        scenarioVersion: 1,
        scenarioName: bV1.name,
        approvedSuiteId: suiteId,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        triggeredBy: "ci",
        result: makeExecutionResult("failed", "old v1 bug"),
        startedAt: "2026-12-18T01:30:00.000Z",
        finishedAt: "2026-12-18T01:30:10.000Z",
      });
      const bV2Draft = await store.deriveDraftFromApproved(projectId, bV1.id, "tester");
      await store.approveScenario(projectId, bV2Draft.id, "reviewer");

      // Draft-only scenario C with regression run MUST be ignored
      const cDraft = await store.createScenarioDraft({
        projectId,
        approvedSuiteId: suiteId,
        name: "草稿场景 C",
        origin: "manual",
        document: baseDoc,
        createdBy: "tester",
      });
      await store.saveRun({
        projectId,
        scenarioId: cDraft.id,
        lineageId: cDraft.lineageId,
        scenarioVersion: 1,
        scenarioName: cDraft.name,
        approvedSuiteId: suiteId,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        triggeredBy: "dev",
        result: makeExecutionResult("failed", "draft run"),
        startedAt: "2026-12-18T04:00:00.000Z",
        finishedAt: "2026-12-18T04:00:10.000Z",
      });

      const opaRuns = await store.listLatestRegressionRunsForSuite(projectId, suiteId);
      expect(opaRuns).toHaveLength(1);
      expect(opaRuns[0].id).toBe(aLatestPassed.id);
      expect(opaRuns[0].id).not.toBe(aOldFailed.id);
      expect(opaRuns[0].status).toBe("passed");

      // Contract runs OPA query
      const specId = "spec-001";
      await store.saveContractRun({
        projectId,
        specId,
        specName: "Orders API",
        specRevision: 1,
        approvedSuiteId: suiteId,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        status: "failed",
        passedChecks: 3,
        failedChecks: 1,
        durationMs: 1200,
        items: [],
        triggeredBy: "ci",
        startedAt: "2026-12-18T01:00:00.000Z",
        finishedAt: "2026-12-18T01:01:00.000Z",
      });
      const latestContractPass = await store.saveContractRun({
        projectId,
        specId,
        specName: "Orders API",
        specRevision: 1,
        approvedSuiteId: suiteId,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        status: "passed",
        passedChecks: 4,
        failedChecks: 0,
        durationMs: 900,
        items: [],
        triggeredBy: "ci",
        startedAt: "2026-12-18T02:00:00.000Z",
        finishedAt: "2026-12-18T02:01:00.000Z",
      });
      // Newer debug contract run MUST be ignored
      await store.saveContractRun({
        projectId,
        specId,
        specName: "Orders API",
        specRevision: 1,
        approvedSuiteId: suiteId,
        runMode: "debug",
        targetBaseUrl: "http://127.0.0.1:4000",
        status: "failed",
        passedChecks: 0,
        failedChecks: 4,
        durationMs: 500,
        items: [],
        triggeredBy: "dev",
        startedAt: "2026-12-18T03:00:00.000Z",
        finishedAt: "2026-12-18T03:01:00.000Z",
      });

      const opaContractRuns = await store.listLatestRegressionContractRunsForSuite(
        projectId,
        suiteId,
      );
      expect(opaContractRuns).toHaveLength(1);
      expect(opaContractRuns[0].id).toBe(latestContractPass.id);
      expect(opaContractRuns[0].status).toBe("passed");
      expect((await store.getContractRunById(latestContractPass.id))?.id).toBe(
        latestContractPass.id,
      );

      // Suites & Suite Runs basic roundtrip
      const suite = await store.createSuite({
        projectId,
        name: "订单回归套件",
        approvedSuiteId: suiteId,
        scenarioLineageIds: [aV1.lineageId],
        createdBy: "tester",
      });
      const suiteRun = await store.createSuiteRun({
        projectId,
        suiteId: suite.id,
        suiteName: suite.name,
        approvedSuiteId: suiteId,
        runMode: "regression",
        targetBaseUrl: "http://127.0.0.1:4000",
        totalScenarios: 1,
        triggeredBy: "ci",
      });
      const finishedSuiteRun = await store.finishSuiteRun(projectId, suiteRun.id, {
        status: "passed",
        passedScenarios: 1,
        failedScenarios: 0,
        errorScenarios: 0,
        durationMs: 100,
      });
      expect(finishedSuiteRun?.status).toBe("passed");
      expect(finishedSuiteRun?.finishedAt).not.toBeNull();
      expect((await store.getSuiteRun(projectId, suiteRun.id))?.id).toBe(suiteRun.id);
      expect(await store.listSuiteRuns(projectId, { suiteId: suite.id })).toHaveLength(1);

      const updatedSuite = await store.updateSuite(projectId, suite.id, {
        name: "订单回归套件（更新）",
        stopOnFailure: true,
      });
      expect(updatedSuite.stopOnFailure).toBe(true);
      expect(await store.listSuites(projectId)).toHaveLength(1);
      expect((await store.getSuite(projectId, suite.id))?.name).toBe("订单回归套件（更新）");
      expect(await store.deleteSuite(projectId, suite.id)).toBe(true);

      expect(await store.listRuns(projectId, { lineageId: aV1.lineageId })).toHaveLength(3);
      expect((await store.getRun(projectId, aLatestPassed.id))?.id).toBe(aLatestPassed.id);
      expect(await store.listContractRuns(projectId, { specId })).toHaveLength(3);
      expect((await store.getContractRun(projectId, latestContractPass.id))?.id).toBe(
        latestContractPass.id,
      );
    });
  }, 20_000);

  it("manages background jobs and recovers stale running/pending jobs on setup()", async () => {
    await withIsolatedStore(async ({ store }) => {
      const projectId = "proj-jobs-1";

      const doneJob = await store.createJob({
        projectId,
        kind: "generate_scenarios",
        status: "running",
        stage: "init",
        stageDetail: "开始生成",
        createdBy: "tester",
      });
      await store.updateJobProgress(projectId, doneJob.id, {
        stage: "generating",
        stageDetail: "生成中",
        progress: 60,
      });
      const completed = await store.completeJob(
        projectId,
        doneJob.id,
        { scenarioCount: 3 },
        "完成",
      );
      expect(completed?.status).toBe("completed");
      expect(completed?.progress).toBe(100);
      expect(completed?.result).toEqual({ scenarioCount: 3 });

      const runningOrphan = await store.createJob({
        projectId,
        kind: "run_suite",
        status: "running",
        stage: "executing",
        createdBy: "tester",
      });
      const pendingOrphan = await store.createJob({
        projectId,
        kind: "run_contract",
        status: "pending",
        stage: "queued",
        createdBy: "tester",
      });

      // Re-running setup() simulates server restart orphan recovery
      await store.setup();

      const recoveredRunning = await store.getJob(projectId, runningOrphan.id);
      const recoveredPending = await store.getJob(projectId, pendingOrphan.id);
      const stillCompleted = await store.getJob(projectId, doneJob.id);

      expect(recoveredRunning?.status).toBe("failed");
      expect(recoveredRunning?.error).toBe("服务重启导致后台任务中断，请重新发起");
      expect(recoveredRunning?.finishedAt).not.toBeNull();

      expect(recoveredPending?.status).toBe("failed");
      expect(recoveredPending?.error).toBe("服务重启导致后台任务中断，请重新发起");
      expect(recoveredPending?.finishedAt).not.toBeNull();

      expect(stillCompleted?.status).toBe("completed");

      const manualFailJob = await store.createJob({
        projectId,
        kind: "run_contract",
        status: "running",
        createdBy: "tester",
      });
      const failedJob = await store.failJob(projectId, manualFailJob.id, "连接目标超时", "执行失败");
      expect(failedJob?.status).toBe("failed");
      expect(failedJob?.error).toBe("连接目标超时");

      // Terminal completed/failed jobs ignore stale updateJobProgress calls
      expect(
        await store.updateJobProgress(projectId, doneJob.id, {
          status: "running",
          progress: 20,
        }),
      ).toBeNull();
      expect((await store.getJob(projectId, doneJob.id))?.status).toBe("completed");
      expect(
        await store.updateJobProgress(projectId, manualFailJob.id, {
          status: "running",
          progress: 50,
        }),
      ).toBeNull();
      expect((await store.getJob(projectId, manualFailJob.id))?.status).toBe("failed");

      expect(await store.listJobs(projectId)).toHaveLength(4);
    });
  }, 20_000);

  it("keeps primaryTestCaseId synchronized on draft rebinding and prioritizes exact primaryTestCaseId + assetKind in upsertAiScenarioDraft", async () => {
    await withIsolatedStore(async ({ store }) => {
      const projectId = "proj-lineage-routing-1";
      const approvedSuiteId = "suite-routing-1";
      const makeDoc = (name: string, assetKind: "testcase" | "component" = "testcase"): ApiScenarioDocumentV2 => ({
        format: "testmesh-api/v2",
        name,
        asset_kind: assetKind,
        steps: [
          {
            kind: "request",
            name: "step-1",
            request: { method: "GET", path: "/health" },
            expected_status: 200,
          },
        ],
      });

      // Case 1: Rebinding a draft from ["TC-001"] to ["TC-002"] updates primaryTestCaseId to "TC-002",
      // and subsequent upsertAiScenarioDraft({ primaryTestCaseId: "TC-001" }) creates a fresh lineage.
      const draft1 = await store.createScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-001"],
        name: "初始 TC-001",
        origin: "ai_generated",
        document: makeDoc("初始 TC-001"),
        createdBy: "ai",
      });
      expect(draft1.primaryTestCaseId).toBe("TC-001");

      const rebound = await store.updateScenarioDraft(projectId, draft1.id, {
        approvedTestCaseIds: ["TC-002"],
        name: "改绑 TC-002",
      });
      expect(rebound.approvedTestCaseIds).toEqual(["TC-002"]);
      expect(rebound.primaryTestCaseId).toBe("TC-002");

      // Keeping existing primaryTestCaseId when still included in updated list
      const expanded = await store.updateScenarioDraft(projectId, draft1.id, {
        approvedTestCaseIds: ["TC-003", "TC-002"],
      });
      expect(expanded.primaryTestCaseId).toBe("TC-002");

      // Clearing approvedTestCaseIds sets primaryTestCaseId to null
      const cleared = await store.updateScenarioDraft(projectId, draft1.id, {
        approvedTestCaseIds: [],
      });
      expect(cleared.approvedTestCaseIds).toEqual([]);
      expect(cleared.primaryTestCaseId).toBeNull();

      // Re-bind back to TC-002 before creating fresh TC-001 lineage
      await store.updateScenarioDraft(projectId, draft1.id, {
        approvedTestCaseIds: ["TC-002"],
      });

      const freshTc001 = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-001"],
        primaryTestCaseId: "TC-001",
        name: "新建 TC-001",
        origin: "ai_generated",
        document: makeDoc("新建 TC-001"),
        createdBy: "ai",
      });
      expect(freshTc001.lineageId).not.toBe(draft1.lineageId);
      expect(freshTc001.id).not.toBe(draft1.id);
      expect(freshTc001.primaryTestCaseId).toBe("TC-001");
      expect((await store.getScenario(projectId, draft1.id))?.name).toBe("改绑 TC-002");

      // Case 2: Lineage A has primaryTestCaseId = "TC-010" (v1),
      // Lineage B has primaryTestCaseId = "TC-020", approvedTestCaseIds = ["TC-020", "TC-010"] (v2).
      // upsertAiScenarioDraft({ primaryTestCaseId: "TC-010" }) MUST match Lineage A, not Lineage B!
      const lineageA = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-010"],
        primaryTestCaseId: "TC-010",
        name: "谱系 A v1",
        origin: "ai_generated",
        document: makeDoc("谱系 A v1"),
        createdBy: "ai",
      });

      const lineageBv1 = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-020", "TC-010"],
        primaryTestCaseId: "TC-020",
        name: "谱系 B v1",
        origin: "ai_generated",
        document: makeDoc("谱系 B v1"),
        createdBy: "ai",
      });
      await store.approveScenario(projectId, lineageBv1.id, "reviewer");
      const lineageBv2 = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-020", "TC-010"],
        primaryTestCaseId: "TC-020",
        name: "谱系 B v2",
        origin: "ai_generated",
        document: makeDoc("谱系 B v2"),
        createdBy: "ai",
      });
      expect(lineageBv2.version).toBe(2);

      // Component asset with same primaryTestCaseId MUST NOT collide with testcase lineage
      const compLineage = await store.upsertAiScenarioDraft({
        projectId,
        assetKind: "component",
        approvedSuiteId,
        approvedTestCaseIds: ["TC-010"],
        primaryTestCaseId: "TC-010",
        name: "公共组件 TC-010",
        origin: "ai_generated",
        document: makeDoc("公共组件 TC-010", "component"),
        createdBy: "ai",
      });
      expect(compLineage.lineageId).not.toBe(lineageA.lineageId);
      expect(compLineage.assetKind).toBe("component");

      const updatedA = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-010"],
        primaryTestCaseId: "TC-010",
        name: "谱系 A 重生成",
        origin: "ai_generated",
        document: makeDoc("谱系 A 重生成"),
        createdBy: "ai",
      });
      expect(updatedA.lineageId).toBe(lineageA.lineageId);
      expect(updatedA.id).toBe(lineageA.id);
      expect(updatedA.name).toBe("谱系 A 重生成");
      expect((await store.getScenario(projectId, lineageBv2.id))?.name).toBe("谱系 B v2");

      // Case 3: Superseded v1 (TC-030) rebound to TC-040 in approved v2 MUST NOT hijack fresh TC-030 upsert
      const lineageCv1 = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-030"],
        primaryTestCaseId: "TC-030",
        name: "谱系 C v1",
        origin: "ai_generated",
        document: makeDoc("谱系 C v1"),
        createdBy: "ai",
      });
      const lineageCv1Approved = await store.approveScenario(projectId, lineageCv1.id, "reviewer");
      const lineageCv2Draft = await store.deriveDraftFromApproved(
        projectId,
        lineageCv1Approved.id,
        "tester",
      );
      await store.updateScenarioDraft(projectId, lineageCv2Draft.id, {
        approvedTestCaseIds: ["TC-040"],
        name: "谱系 C v2 改绑 TC-040",
      });
      await store.approveScenario(projectId, lineageCv2Draft.id, "reviewer");

      const freshTc030 = await store.upsertAiScenarioDraft({
        projectId,
        approvedSuiteId,
        approvedTestCaseIds: ["TC-030"],
        primaryTestCaseId: "TC-030",
        name: "全新 TC-030",
        origin: "ai_generated",
        document: makeDoc("全新 TC-030"),
        createdBy: "ai",
      });
      expect(freshTc030.lineageId).not.toBe(lineageCv1.lineageId);
      expect(freshTc030.version).toBe(1);
    });
  }, 20_000);
});
