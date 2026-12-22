import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import express from "express";
import multer from "multer";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccessControlPostgresStore, ProjectMemberRole, UserRole } from "../server/access-control/store.js";
import { ApiAutomationV2PostgresStore } from "../server/api-testing-v2/store.js";
import { MAX_OPENAPI_BYTES } from "../server/openapi.js";
import { registerApiAutomationV2Routes, type ApiAutomationV2RouteDeps } from "../server/routes/api-automation-v2.js";
import type { ServerRouteContext } from "../server/routes/context.js";
import { DEFAULT_SYSTEM_SETTINGS } from "../server/system-settings/store.js";
import type { TestDesignSuiteRecord } from "../server/test-design/v2-schema.js";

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

function createTestPool(): pg.Pool {
  if (process.env.DATABASE_URL?.trim()) {
    return new pg.Pool({ connectionString: process.env.DATABASE_URL.trim() });
  }
  if (!process.env.PG_LOCAL_PASSWORD) {
    throw new Error("缺少 PG_LOCAL_PASSWORD 或 DATABASE_URL，无法运行路由集成测试");
  }
  return new pg.Pool({
    host: process.env.PGHOST?.trim() || "127.0.0.1",
    port: Number(process.env.PGPORT || "5432"),
    user: process.env.PGUSER?.trim() || "postgres",
    password: process.env.PG_LOCAL_PASSWORD,
    database: process.env.PGDATABASE?.trim() || "testmesh",
  });
}

const SAMPLE_OPENAPI_YAML = `openapi: 3.0.3
info:
  title: Orders V2 API
  version: 1.0.0
paths:
  /orders:
    post:
      operationId: createOrder
      tags: [orders]
      summary: 创建订单
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                sku:
                  type: string
                  example: SKU-001
                qty:
                  type: integer
                  example: 1
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema:
                type: object
                required: [id, sku]
                properties:
                  id:
                    type: string
                  sku:
                    type: string
  /orders/{orderId}:
    get:
      operationId: getOrder
      tags: [orders]
      summary: 查询订单
      parameters:
        - name: orderId
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: OK
`;

const SAMPLE_JUNIT_XML = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="schemathesis" tests="1" failures="0" errors="0">
    <testcase name="POST /orders" classname="orders" time="0.120"/>
  </testsuite>
</testsuites>
`;

interface TestUserProfile {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  projectRoles: Record<string, ProjectMemberRole>;
}

const TEST_USERS: Record<string, TestUserProfile> = {
  outsider: {
    id: "u-outsider",
    username: "outsider",
    displayName: "外人",
    role: "viewer",
    projectRoles: {},
  },
  viewer: {
    id: "u-viewer",
    username: "viewer",
    displayName: "只读成员",
    role: "viewer",
    projectRoles: { "proj-1": "viewer" },
  },
  tester: {
    id: "u-tester",
    username: "tester",
    displayName: "测试工程师小王",
    role: "tester",
    projectRoles: { "proj-1": "tester" },
  },
  approver: {
    id: "u-approver",
    username: "approver",
    displayName: "质量审批人老张",
    role: "approver",
    projectRoles: { "proj-1": "approver" },
  },
  admin: {
    id: "u-admin",
    username: "admin",
    displayName: "系统管理员",
    role: "admin",
    projectRoles: {},
  },
};

async function pollJobUntilDone(
  baseUrl: string,
  projectId: string,
  jobId: string,
  userKey = "tester",
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(
      `${baseUrl}/api/api-v2/jobs/${encodeURIComponent(jobId)}?projectId=${encodeURIComponent(projectId)}`,
      { headers: { "x-test-user": userKey } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { job: Record<string, unknown> };
    if (body.job.status === "completed" || body.job.status === "failed") {
      return body.job;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("API Automation V2 Express Routes", () => {
  let pool: pg.Pool;
  let schema: string;
  let apiStore: ApiAutomationV2PostgresStore;

  let appServer: http.Server;
  let appBaseUrl: string;

  let targetServer: http.Server;
  let targetBaseUrl: string;
  const targetHits: Array<{ method: string; url: string; auth?: string; customHeader?: string }> = [];
  const capturedLlmPrompts: string[] = [];
  let generateDatasetsInvocationCount = 0;

  const knowledgeBindings: Array<{
    id: string;
    projectId: string;
    documentId: string;
    role: string;
    filename: string;
    mimeType: string;
    sha256: string;
    documentStatus: string;
    chunkCount: number;
    boundBy: string;
    alwaysIncludeFullText: boolean;
    createdAt: string;
    authority: null;
    authorityStatus: "reference";
  }> = [];
  const knowledgeFiles = new Map<string, { filename: string; bytes: Buffer }>();

  const approvedSuiteRecord: TestDesignSuiteRecord = {
    id: "suite-approved-1",
    planId: "plan-1",
    projectId: "proj-1",
    baselineId: "baseline-1",
    version: 1,
    status: "approved",
    model: "gpt-4.1",
    document: {
      schema_version: "test-case-suite/v2",
      cases: [
        {
          id: "TC-001",
          scenario_id: "SCN-001",
          module: "orders",
          title: "正常创建订单",
          priority: "P0",
          scenario_type: "happy_path",
          technique: "equivalence_partitioning",
          preconditions: ["用户已登录"],
          test_data: "sku=SKU-001, qty=2",
          steps: [{ order: 1, action: "提交订单", expected: "返回 201 及订单 ID" }],
          gherkin: "功能: 订单\n  场景: 创建订单\n    假如 已登录\n    当 提交订单\n    那么 返回 201",
          trace_refs: ["REQ-001"],
          source_refs: ["SRC-001"],
          risk_refs: ["RISK-001"],
          ai_evaluation: null,
        },
        {
          id: "TC-002",
          scenario_id: "SCN-002",
          module: "ai_chat",
          title: "AI 导购意图识别",
          priority: "P1",
          scenario_type: "ai_quality",
          technique: "ai_eval_rubric",
          preconditions: ["导购服务正常"],
          test_data: "query=推荐手机",
          steps: [{ order: 1, action: "询问商品", expected: "返回推荐列表" }],
          gherkin: "功能: 导购\n  场景: 推荐\n    假如 服务正常\n    当 询问\n    那么 返回推荐",
          trace_refs: ["REQ-002"],
          source_refs: ["SRC-001"],
          risk_refs: ["RISK-002"],
          ai_evaluation: {
            dimension: "faithfulness",
            oracle_type: "llm_judge",
            pass_criteria: "不编造价格",
          },
        },
      ],
      metrics: {
        total_cases: 2,
        ai_cases: 1,
        by_priority: { P0: 1, P1: 1, P2: 0 },
        by_type: { happy_path: 1, ai_quality: 1 },
        gherkin_valid_count: 2,
        gherkin_repaired_count: 0,
        gherkin_failed_ids: [],
        gherkin_pass_rate_pct: 100,
        coverage: {
          requirements: { covered: 2, total: 2 },
          business_rules: { covered: 0, total: 0 },
          exceptions: { covered: 0, total: 0 },
          open_questions: { covered: 0, total: 0 },
          valid_trace_ref_pct: 100,
          valid_source_ref_pct: 100,
        },
      },
    },
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 },
    durationMs: 100,
    approvedBy: "approver",
    approvedAt: new Date().toISOString(),
    createdBy: "tester",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    traceProvider: "",
    traceProjectName: "",
    traceId: "",
    promptVersion: "",
    promptSha256: "",
  };

  const draftSuiteRecord: TestDesignSuiteRecord = {
    ...approvedSuiteRecord,
    id: "suite-draft-1",
    version: 2,
    status: "draft",
    approvedBy: "",
    approvedAt: null,
  };

  beforeAll(async () => {
    pool = createTestPool();
    schema = `td_api_v2_routes_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    apiStore = new ApiAutomationV2PostgresStore(pool, schema);
    await apiStore.setup();

    // 1. Start local mock target server (handles API calls, OpenAPI URL imports, redirects, >2MB payload)
    targetServer = http.createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      targetHits.push({
        method: req.method ?? "GET",
        url: reqUrl,
        auth: req.headers.authorization,
        customHeader: typeof req.headers["x-env-tag"] === "string" ? req.headers["x-env-tag"] : undefined,
      });

      if (reqUrl === "/openapi.yaml") {
        res.writeHead(200, { "Content-Type": "application/yaml" });
        res.end(SAMPLE_OPENAPI_YAML);
        return;
      }
      if (reqUrl === "/openapi-oversize.yaml") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("a".repeat(MAX_OPENAPI_BYTES + 1024));
        return;
      }
      if (reqUrl === "/redirect-to-cred") {
        res.writeHead(302, { Location: `http://admin:secret@127.0.0.1:${(targetServer.address() as AddressInfo).port}/openapi.yaml` });
        res.end();
        return;
      }
      if (reqUrl === "/redirect-to-file") {
        res.writeHead(302, { Location: "file:///etc/passwd" });
        res.end();
        return;
      }
      if (reqUrl === "/setup-session" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sessionKey: "sess-xyz-999" }));
        return;
      }
      if (reqUrl === "/teardown-session" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cleaned: true }));
        return;
      }
      if (reqUrl.startsWith("/orders") && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          res.writeHead(201, { "Content-Type": "application/json", "Set-Cookie": "sid=secret-cookie-val" });
          res.end(JSON.stringify({ id: "ORD-1001", sku: parsed.sku ?? "SKU-001", session: parsed.session ?? null }));
        });
        return;
      }
      if (reqUrl === "/echo-headers" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            envTag: req.headers["x-env-tag"] ?? null,
            stepTag: req.headers["x-step-tag"] ?? null,
          }),
        );
        return;
      }
      if (reqUrl === "/fail-endpoint" && req.method === "GET") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
        return;
      }
      if (reqUrl === "/auth/token" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "live-bearer-tok-999",
              token_type: "Bearer",
              expires_in: 3600,
              sessions: [{ access_token: "nested-arr-tok-777", label: "primary" }],
            }),
          );
        });
        return;
      }
      if (reqUrl === "/auth/text" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("Authorization: Bearer plain-text-secret-888\nstatus=ok");
        return;
      }
      if (reqUrl === "/protected-echo" && req.method === "GET") {
        const auth = req.headers.authorization ?? "";
        if (auth !== "Bearer live-bearer-tok-999") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user: "verified" }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", () => resolve()));
    targetBaseUrl = `http://127.0.0.1:${(targetServer.address() as AddressInfo).port}`;

    // 2. Build Express app with test auth middleware + registerApiAutomationV2Routes
    const app = express();
    app.use(express.json({ limit: "768kb" }));
    app.use((req, _res, next) => {
      const userKey = req.headers["x-test-user"];
      if (typeof userKey === "string" && TEST_USERS[userKey]) {
        const profile = TEST_USERS[userKey];
        req.user = {
          id: profile.id,
          username: profile.username,
          displayName: profile.displayName,
          email: `${profile.username}@example.com`,
          role: profile.role,
          status: "active",
          active: true,
        };
      }
      next();
    });

    const fakeAccessControlStore = {
      async getProjectMemberRole(projectId: string, userId: string) {
        const profile = Object.values(TEST_USERS).find((u) => u.id === userId);
        return profile?.projectRoles[projectId] ?? null;
      },
      async audit() {
        return;
      },
    } as unknown as AccessControlPostgresStore;

    const fakeProjectConfigStore = {
      async getProject(projectId: string) {
        if (projectId !== "proj-1") throw new Error(`项目 ${projectId} 不存在`);
        return {
          id: "proj-1",
          name: "测试项目",
          code: "proj-1",
          description: "",
          modelOverride: null,
          environments: [],
        };
      },
      async getEnvironment(projectId: string, envId: string) {
        if (projectId === "proj-1" && envId === "env-local") {
          return {
            id: "env-local",
            projectId: "proj-1",
            name: "Local Target",
            baseUrl: targetBaseUrl,
            headers: [{ name: "X-Env-Tag", value: "from-env" }],
            variables: [{ name: "default_sku", value: "SKU-ENV" }],
            configProvider: "testmesh_non_secret" as const,
            infisicalEnvironmentSlug: "",
            infisicalSecretPath: "/",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        }
        throw new Error(`环境 ${envId} 不存在或不属于所选项目`);
      },
      async listKnowledgeBindings(projectId: string) {
        return knowledgeBindings.filter((b) => b.projectId === projectId);
      },
    };

    const fakeKnowledgeStore = {
      async getFile(docId: string) {
        const item = knowledgeFiles.get(docId);
        if (!item) throw new Error("知识文档不存在");
        return {
          record: { id: docId, filename: item.filename, status: "indexed" },
          bytes: item.bytes,
        };
      },
    };

    const fakeTestDesignV2Store = {
      async listPlans({ projectId }: { projectId?: string }) {
        if (projectId && projectId !== "proj-1") return [];
        return [{ id: "plan-1", projectId: "proj-1", title: "订单核心测试策略" }];
      },
      async listSuites({ projectId }: { projectId?: string }) {
        if (projectId && projectId !== "proj-1") return [];
        return [approvedSuiteRecord, draftSuiteRecord];
      },
      async getApprovedSuite(id: string) {
        return id === approvedSuiteRecord.id ? approvedSuiteRecord : null;
      },
    };

    const fakeRequirementAnalysisStore = {
      async listBaselines() {
        return [];
      },
      async getBaseline(id: string) {
        if (id !== "baseline-1") throw new Error("基线不存在");
        return {
          record: {
            id: "baseline-1",
            analysisId: "analysis-1",
            version: 1,
            prdRevision: "v1.0",
            prdFilename: "orders.md",
            prdSha256: "abc",
            approvedBy: "approver",
            approvedAt: new Date().toISOString(),
            previousBaselineId: null,
          },
          snapshot: {
            reportMarkdown: "# 订单接口\nPOST /orders/batch 创建批量订单",
          },
          file: Buffer.from("prd"),
        };
      },
      async getAnalysis(id: string) {
        if (id !== "analysis-1") throw new Error("分析不存在");
        return {
          record: { id: "analysis-1", projectId: "proj-1", summary: "订单需求" },
          document: {},
        };
      },
    };

    const fakeSystemSettingsStore = {
      async getSettings() {
        return DEFAULT_SYSTEM_SETTINGS;
      },
    };

    const openApiUpload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: MAX_OPENAPI_BYTES, files: 1 },
      fileFilter: (_request, file, callback) => {
        if (!/\.(json|ya?ml)$/i.test(file.originalname)) {
          callback(new Error(`OpenAPI 只支持 JSON/YAML：${file.originalname}`));
          return;
        }
        callback(null, true);
      },
    });

    const routeDeps: ApiAutomationV2RouteDeps = {
      schemathesisExecuteImpl: async (_cmd, args) => {
        const junitIdx = args.indexOf("--report-junit-path");
        const junitPath = junitIdx >= 0 ? args[junitIdx + 1] : "";
        if (junitPath) {
          fs.writeFileSync(junitPath, SAMPLE_JUNIT_XML, "utf8");
        }
        return { exitCode: 0, output: "Test cases:\n  5 generated" };
      },
      modelFactory: (() => ({
        invoke: async (messages: Array<{ content: unknown }>) => {
          const text = messages.map((m) => String(m.content ?? "")).join("\n");
          capturedLlmPrompts.push(text);
          if (text.includes("提取结构化的 HTTP REST 接口定义")) {
            return {
              content: JSON.stringify({
                endpoints: [
                  {
                    name: "批量创建订单",
                    module: "orders",
                    method: "POST",
                    path: "/orders/batch",
                    summary: "AI 发现的批量下单接口",
                  },
                ],
              }),
              usage_metadata: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
            };
          }
          if (text.includes("待造数测试用例")) {
            generateDatasetsInvocationCount += 1;
            const rows =
              generateDatasetsInvocationCount === 1
                ? [
                    {
                      id: "row-1",
                      name: "正常下单数据",
                      enabled: true,
                      tags: ["TC-001", "normal"],
                      variables: { sku: "SKU-001", qty: 2 },
                    },
                  ]
                : [
                    {
                      id: "row-1",
                      name: "正常下单数据",
                      enabled: true,
                      tags: ["TC-001", "normal"],
                      variables: { sku: "SKU-001", qty: 2 },
                    },
                    {
                      id: "row-2",
                      name: "大额数量边界",
                      enabled: true,
                      tags: ["TC-001", "boundary"],
                      variables: { sku: "SKU-999", qty: 50 },
                    },
                  ];
            return {
              content: JSON.stringify({
                datasets: [
                  {
                    name: "orders_ai_shared_ds",
                    module: "orders",
                    description: "AI 生成的订单共享测试数据集",
                    columns: [
                      { name: "sku", description: "商品 SKU" },
                      { name: "qty", description: "购买数量" },
                    ],
                    rows,
                  },
                ],
              }),
              usage_metadata: { input_tokens: 110, output_tokens: 90, total_tokens: 200 },
            };
          }
          if (text.includes("失败运行证据")) {
            return {
              content: JSON.stringify({
                document: {
                  format: "testmesh-api/v2",
                  name: "已修复的订单场景",
                  asset_kind: "testcase",
                  steps: [
                    {
                      kind: "request",
                      name: "创建订单",
                      request: { method: "POST", path: "/orders", json: { sku: "SKU-FIXED" } },
                      expected_status: 201,
                    },
                  ],
                },
                changeSummary: "将失效路径 /fail-endpoint 修复为 POST /orders",
              }),
              usage_metadata: { input_tokens: 80, output_tokens: 40, total_tokens: 120 },
            };
          }
          return {
            content: JSON.stringify({
              scenarios: [
                {
                  testCaseId: "TC-001",
                  module: "orders",
                  document: {
                    format: "testmesh-api/v2",
                    name: "TC-001 创建订单自动化",
                    asset_kind: "testcase",
                    steps: [
                      {
                        kind: "request",
                        name: "创建订单",
                        endpoint_ref: "POST /orders",
                        request: { json: { sku: "SKU-001", qty: 2 } },
                        expected_status: 201,
                      },
                    ],
                  },
                },
              ],
              suggested_datasets: [
                {
                  name: "orders_generated_ds",
                  module: "orders",
                  columns: [{ name: "sku" }],
                  rows: [{ id: "r1", name: "row-1", enabled: true, tags: [], variables: { sku: "SKU-001" } }],
                },
              ],
            }),
            usage_metadata: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
          };
        },
      })) as unknown as ApiAutomationV2RouteDeps["modelFactory"],
    };

    const routeContext = {
      app,
      apiAutomationV2Store: apiStore,
      accessControlStore: fakeAccessControlStore,
      projectConfigStore: fakeProjectConfigStore,
      knowledgeStore: fakeKnowledgeStore,
      testDesignV2Store: fakeTestDesignV2Store,
      requirementAnalysisStore: fakeRequirementAnalysisStore,
      systemSettingsStore: fakeSystemSettingsStore,
      openApiUpload,
    } as unknown as ServerRouteContext;

    registerApiAutomationV2Routes(routeContext, routeDeps);

    appServer = http.createServer(app);
    await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", () => resolve()));
    appBaseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await pool.end();
  });

  it("enforces project RBAC for unauthenticated, non-member, viewer, tester, and approver roles", async () => {
    // Unauthenticated -> 401
    const unauth = await fetch(`${appBaseUrl}/api/api-v2/endpoints?projectId=proj-1`);
    expect(unauth.status).toBe(401);

    // Non-member -> 403
    const outsider = await fetch(`${appBaseUrl}/api/api-v2/endpoints?projectId=proj-1`, {
      headers: { "x-test-user": "outsider" },
    });
    expect(outsider.status).toBe(403);

    // Viewer can GET, cannot POST
    const viewerGet = await fetch(`${appBaseUrl}/api/api-v2/endpoints?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(viewerGet.status).toBe(200);

    const viewerPost = await fetch(`${appBaseUrl}/api/api-v2/endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "viewer" },
      body: JSON.stringify({
        projectId: "proj-1",
        sourceKind: "manual",
        name: "Viewer Endpoint",
        method: "GET",
        path: "/viewer-denied",
      }),
    });
    expect(viewerPost.status).toBe(403);
  });

  it("rejects SSRF, credentialed URLs, unsafe redirects, and >2MB responses on specs/import-url, and succeeds on safe HTTP URL", async () => {
    const postImport = (url: string) =>
      fetch(`${appBaseUrl}/api/api-v2/specs/import-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user": "tester" },
        body: JSON.stringify({ projectId: "proj-1", url }),
      });

    // Non-http(s) protocol
    const fileRes = await postImport("file:///etc/passwd");
    expect(fileRes.status).toBe(400);

    const ftpRes = await postImport("ftp://example.com/openapi.yaml");
    expect(ftpRes.status).toBe(400);

    // Embedded credentials
    const credRes = await postImport(`http://user:pass@127.0.0.1:${(targetServer.address() as AddressInfo).port}/openapi.yaml`);
    expect(credRes.status).toBe(400);

    // Redirect to credentialed URL
    const redirCredRes = await postImport(`${targetBaseUrl}/redirect-to-cred`);
    expect(redirCredRes.status).toBe(400);

    // Redirect to file://
    const redirFileRes = await postImport(`${targetBaseUrl}/redirect-to-file`);
    expect(redirFileRes.status).toBe(400);

    // Oversize > 2MB
    const oversizeRes = await postImport(`${targetBaseUrl}/openapi-oversize.yaml`);
    expect(oversizeRes.status).toBe(400);

    // Valid safe URL -> 201
    const okRes = await postImport(`${targetBaseUrl}/openapi.yaml`);
    expect(okRes.status).toBe(201);
    const body = (await okRes.json()) as {
      spec: { id: string; name: string; sourceKind: string };
      endpoints: Array<{ id: string; method: string; path: string }>;
      createdCount: number;
    };
    expect(body.spec.name).toBe("Orders V2 API");
    expect(body.spec.sourceKind).toBe("url");
    expect(body.endpoints.length).toBe(2);
    expect(body.createdCount).toBe(2);
  });

  it("supports JSON and multipart spec upload, plus sync-knowledge explicit error & import", async () => {
    // 0 OpenAPI docs in knowledge -> explicit error (never fakes success)
    const emptySync = await fetch(`${appBaseUrl}/api/api-v2/specs/sync-knowledge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });
    expect(emptySync.status).toBe(400);
    const emptySyncBody = (await emptySync.json()) as { error: string; syncedCount: number };
    expect(emptySyncBody.error).toBeTruthy();
    expect(emptySyncBody.syncedCount).toBe(0);

    // Add a role=openapi knowledge binding and sync
    knowledgeFiles.set("kdoc-1", {
      filename: "orders-kb.yaml",
      bytes: Buffer.from(SAMPLE_OPENAPI_YAML, "utf8"),
    });
    knowledgeBindings.push({
      id: "kb-bind-1",
      projectId: "proj-1",
      documentId: "kdoc-1",
      role: "openapi",
      filename: "orders-kb.yaml",
      mimeType: "application/yaml",
      sha256: "sha-kdoc-1",
      documentStatus: "indexed",
      chunkCount: 2,
      boundBy: "tester",
      alwaysIncludeFullText: false,
      createdAt: new Date().toISOString(),
      authority: null,
      authorityStatus: "reference",
    });

    const okSync = await fetch(`${appBaseUrl}/api/api-v2/specs/sync-knowledge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });
    expect(okSync.status).toBe(200);
    const okSyncBody = (await okSync.json()) as { syncedCount: number; specs: unknown[]; errors: unknown[] };
    expect(okSyncBody.syncedCount).toBe(1);
    expect(okSyncBody.specs.length).toBe(1);
    expect(okSyncBody.errors.length).toBe(0);

    // Multipart upload
    const form = new FormData();
    form.append("projectId", "proj-1");
    form.append("file", new Blob([SAMPLE_OPENAPI_YAML], { type: "application/yaml" }), "uploaded.yaml");
    const uploadRes = await fetch(`${appBaseUrl}/api/api-v2/specs/upload`, {
      method: "POST",
      headers: { "x-test-user": "tester" },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const specsRes = await fetch(`${appBaseUrl}/api/api-v2/specs?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(specsRes.status).toBe(200);
    const specsBody = (await specsRes.json()) as { specs: unknown[] };
    expect(specsBody.specs.length).toBeGreaterThanOrEqual(3);
  });

  it("handles endpoint CRUD, quick-send redaction without persistence, and dataset CRUD", async () => {
    const createEp = await fetch(`${appBaseUrl}/api/api-v2/endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        sourceKind: "manual",
        module: "orders",
        name: "手工创建订单",
        method: "POST",
        path: "/orders",
      }),
    });
    expect(createEp.status).toBe(201);
    const { endpoint } = (await createEp.json()) as { endpoint: { id: string; name: string } };

    // quick-send rejects missing/unknown environmentId
    const badEnv = await fetch(`${appBaseUrl}/api/api-v2/endpoints/${endpoint.id}/quick-send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", environmentId: "non-existent" }),
    });
    expect(badEnv.status).toBe(400);

    // quick-send executes against env.baseUrl, redacts runtimeAuth, never saves to api_v2_runs
    const runsBefore = await apiStore.listRuns("proj-1");
    const quickRes = await fetch(`${appBaseUrl}/api/api-v2/endpoints/${endpoint.id}/quick-send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runtimeAuth: { type: "bearer", token: "super-secret-quick-token" },
        request: { json: { sku: "SKU-QUICK" } },
      }),
    });
    expect(quickRes.status).toBe(200);
    const quickBody = (await quickRes.json()) as {
      result: { status: string; items: Array<{ statusCode: number; requestHeaders: Record<string, string>; responseHeaders: Record<string, string> }> };
    };
    expect(quickBody.result.status).toBe("passed");
    expect(quickBody.result.items[0].statusCode).toBe(201);
    expect(quickBody.result.items[0].requestHeaders.Authorization).toBe("***REDACTED***");
    expect(JSON.stringify(quickBody)).not.toContain("super-secret-quick-token");
    const runsAfter = await apiStore.listRuns("proj-1");
    expect(runsAfter.length).toBe(runsBefore.length);

    // Dataset CRUD + impact
    const createDs = await fetch(`${appBaseUrl}/api/api-v2/datasets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        name: "sku_dataset",
        module: "orders",
        columns: [{ name: "sku" }],
        rows: [{ id: "r1", name: "正常SKU", enabled: true, tags: ["smoke"], variables: { sku: "SKU-DS-1" } }],
      }),
    });
    expect(createDs.status).toBe(201);
    const { dataset } = (await createDs.json()) as { dataset: { id: string } };

    const impactDs = await fetch(`${appBaseUrl}/api/api-v2/datasets/${dataset.id}/impact?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(impactDs.status).toBe(200);

    const updateDs = await fetch(`${appBaseUrl}/api/api-v2/datasets/${dataset.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", description: "updated" }),
    });
    expect(updateDs.status).toBe(200);
  });

  it("enforces draft-only-debug / approved-only-regression guard, approver RBAC, derive conflict, and delete guard", async () => {
    const yamlContent = `format: testmesh-api/v2
name: 订单创建场景
asset_kind: testcase
dataset_ref: sku_dataset
steps:
  - kind: request
    name: 创建订单
    endpoint_ref: POST /orders
    request:
      json:
        sku: "\${sku}"
    expected_status: 201
`;

    // Create draft via YAML
    const createRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        module: "orders",
        approvedSuiteId: "suite-approved-1",
        approvedTestCaseIds: ["TC-001"],
        yamlContent,
      }),
    });
    expect(createRes.status).toBe(201);
    const { scenario: draft } = (await createRes.json()) as {
      scenario: { id: string; lineageId: string; status: string; createdBy: string };
    };
    expect(draft.status).toBe("draft");
    expect(draft.createdBy).toBe("测试工程师小王");

    // Draft CANNOT run regression -> 400
    const draftRegRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${draft.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runMode: "regression",
      }),
    });
    expect(draftRegRes.status).toBe(400);

    // Draft CAN run debug; runtimeAuth is redacted and never persisted
    const draftDebugRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${draft.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runMode: "debug",
        runtimeAuth: { type: "bearer", token: "secret-run-token-xyz" },
      }),
    });
    expect(draftDebugRes.status).toBe(200);
    const { run: debugRun } = (await draftDebugRes.json()) as {
      run: { id: string; status: string; runMode: string };
    };
    expect(debugRun.status).toBe("passed");
    expect(debugRun.runMode).toBe("debug");
    expect(JSON.stringify(debugRun)).not.toContain("secret-run-token-xyz");

    // Tester CANNOT approve -> 403
    const testerApprove = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${draft.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", approvedBy: "spoofed-actor" }),
    });
    expect(testerApprove.status).toBe(403);

    // Approver CAN approve, and approvedBy is derived from request.user (never spoofed)
    const approverApprove = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${draft.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "approver" },
      body: JSON.stringify({ projectId: "proj-1", approvedBy: "spoofed-actor" }),
    });
    expect(approverApprove.status).toBe(200);
    const { scenario: approved } = (await approverApprove.json()) as {
      scenario: { id: string; status: string; approvedBy: string };
    };
    expect(approved.status).toBe("approved");
    expect(approved.approvedBy).toBe("质量审批人老张");

    // Approved CANNOT be edited (409) or deleted (400)
    const editApproved = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${approved.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", description: "try mutate" }),
    });
    expect(editApproved.status).toBe(409);

    const deleteApproved = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${approved.id}?projectId=proj-1`, {
      method: "DELETE",
      headers: { "x-test-user": "tester" },
    });
    expect(deleteApproved.status).toBe(400);

    // Approved CAN run regression
    const approvedRegRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${approved.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runMode: "regression",
      }),
    });
    expect(approvedRegRes.status).toBe(200);
    const { run: regRun } = (await approvedRegRes.json()) as { run: { id: string; status: string; runMode: string } };
    expect(regRun.status).toBe("passed");
    expect(regRun.runMode).toBe("regression");

    // Derive draft v2 -> 201, second derive -> 409
    const derive1 = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${approved.id}/derive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });
    expect(derive1.status).toBe(201);
    const { scenario: derivedDraft } = (await derive1.json()) as { scenario: { id: string; version: number } };
    expect(derivedDraft.version).toBe(2);

    const derive2 = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${approved.id}/derive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });
    expect(derive2.status).toBe(409);

    // GET scenario detail includes versions & recentRuns
    const detailRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${approved.id}?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      scenario: { id: string };
      versions: unknown[];
      recentRuns: unknown[];
    };
    expect(detailBody.versions.length).toBe(2);
    expect(detailBody.recentRuns.length).toBeGreaterThanOrEqual(2);

    // GET /api/api-v2/runs/:id without projectId still enforces project RBAC
    const outsiderRun = await fetch(`${appBaseUrl}/api/api-v2/runs/${regRun.id}`, {
      headers: { "x-test-user": "outsider" },
    });
    expect(outsiderRun.status).toBe(403);

    const viewerRun = await fetch(`${appBaseUrl}/api/api-v2/runs/${regRun.id}`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(viewerRun.status).toBe(200);

    // ai-fix MUST reject approved scenarios with 409
    const fixApproved = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${approved.id}/ai-fix`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });
    expect(fixApproved.status).toBe(409);

    // Delete v2 draft succeeds
    const delDraft = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${derivedDraft.id}?projectId=proj-1`, {
      method: "DELETE",
      headers: { "x-test-user": "tester" },
    });
    expect(delDraft.status).toBe(200);
  });

  it("executes suites asynchronously with before_all variable sharing, after_all in finally, and regression approval guard", async () => {
    // Create before_all & after_all approved components
    const beforeCompRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        assetKind: "component",
        document: {
          format: "testmesh-api/v2",
          name: "setup_session_comp",
          asset_kind: "component",
          steps: [
            {
              kind: "request",
              name: "建立会话",
              request: { method: "POST", path: "/setup-session" },
              expected_status: 200,
              captures: [{ name: "shared_session", type: "jsonpath", expression: "$.sessionKey" }],
            },
          ],
        },
      }),
    });
    const { scenario: beforeCompDraft } = (await beforeCompRes.json()) as { scenario: { id: string; lineageId: string } };
    await fetch(`${appBaseUrl}/api/api-v2/scenarios/${beforeCompDraft.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "approver" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });

    const afterCompRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        assetKind: "component",
        document: {
          format: "testmesh-api/v2",
          name: "teardown_session_comp",
          asset_kind: "component",
          steps: [
            {
              kind: "request",
              name: "销毁会话",
              request: { method: "POST", path: "/teardown-session" },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    const { scenario: afterCompDraft } = (await afterCompRes.json()) as { scenario: { id: string; lineageId: string } };
    await fetch(`${appBaseUrl}/api/api-v2/scenarios/${afterCompDraft.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "approver" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });

    // Create 1 approved scenario that consumes ${shared_session} and 1 unapproved draft scenario
    const okScenRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "使用共享会话下单",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "下单验证会话",
              request: { method: "POST", path: "/orders", json: { sku: "SKU-SUITE", session: "${shared_session}" } },
              expected_status: 201,
              assertions: [{ type: "jsonpath", expression: "$.session", operator: "==", expected: "sess-xyz-999" }],
            },
          ],
        },
      }),
    });
    const { scenario: okScenDraft } = (await okScenRes.json()) as { scenario: { id: string; lineageId: string } };
    await fetch(`${appBaseUrl}/api/api-v2/scenarios/${okScenDraft.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "approver" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });

    const draftOnlyRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "未审批失败场景",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "故意失败请求",
              request: { method: "GET", path: "/fail-endpoint" },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    const { scenario: draftOnly } = (await draftOnlyRes.json()) as { scenario: { id: string; lineageId: string } };

    // Create suite with both lineages
    const suiteRes = await fetch(`${appBaseUrl}/api/api-v2/suites`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        name: "回归套件",
        scenarioLineageIds: [okScenDraft.lineageId, draftOnly.lineageId],
        beforeAllComponentRefs: [beforeCompDraft.lineageId],
        afterAllComponentRefs: [afterCompDraft.lineageId],
        environmentId: "env-local",
      }),
    });
    expect(suiteRes.status).toBe(201);
    const { suite } = (await suiteRes.json()) as { suite: { id: string } };

    // Regression mode MUST reject because draftOnly lineage has no approved version
    const regFail = await fetch(`${appBaseUrl}/api/api-v2/suites/${suite.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", environmentId: "env-local", runMode: "regression" }),
    });
    expect(regFail.status).toBe(400);

    // Debug mode returns 202 { job, suiteRun }, executes before_all -> scenarios -> after_all in finally
    const runStart = await fetch(`${appBaseUrl}/api/api-v2/suites/${suite.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runMode: "debug",
        runtimeAuth: { type: "bearer", token: "suite-secret-token" },
      }),
    });
    expect(runStart.status).toBe(202);
    const { job, suiteRun } = (await runStart.json()) as {
      job: { id: string };
      suiteRun: { id: string };
    };

    const doneJob = await pollJobUntilDone(appBaseUrl, "proj-1", job.id);
    expect(doneJob.status).toBe("completed");
    expect(JSON.stringify(doneJob)).not.toContain("suite-secret-token");

    const srDetail = await fetch(`${appBaseUrl}/api/api-v2/suite-runs/${suiteRun.id}?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(srDetail.status).toBe(200);
    const srBody = (await srDetail.json()) as {
      suiteRun: {
        status: string;
        passedScenarios: number;
        failedScenarios: number;
        beforeAllItems: unknown[];
        afterAllItems: unknown[];
      };
      runs: Array<{ status: string }>;
    };
    expect(srBody.suiteRun.status).toBe("failed");
    expect(srBody.suiteRun.passedScenarios).toBe(1);
    expect(srBody.suiteRun.failedScenarios).toBe(1);
    expect(srBody.suiteRun.beforeAllItems.length).toBeGreaterThan(0);
    expect(srBody.suiteRun.afterAllItems.length).toBeGreaterThan(0);
    expect(srBody.runs.length).toBe(2);
    expect(JSON.stringify(srBody)).not.toContain("suite-secret-token");
  });

  it("exposes approved-v2-suites helper and handles async schemathesis, discover-endpoints, generate-scenarios, and ai-fix", async () => {
    // 1. approved-v2-suites returns only approved suites for proj-1 with case summaries
    const suitesRes = await fetch(`${appBaseUrl}/api/api-v2/approved-v2-suites?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(suitesRes.status).toBe(200);
    const suitesBody = (await suitesRes.json()) as {
      suites: Array<{
        id: string;
        cases: Array<{ id: string; isAiCase: boolean; scenario_type: string }>;
      }>;
    };
    expect(suitesBody.suites.length).toBe(1);
    expect(suitesBody.suites[0].id).toBe("suite-approved-1");
    expect(suitesBody.suites[0].cases).toEqual([
      expect.objectContaining({ id: "TC-001", isAiCase: false, scenario_type: "happy_path" }),
      expect.objectContaining({ id: "TC-002", isAiCase: true, scenario_type: "ai_quality" }),
    ]);

    // 2. Async schemathesis forces runMode=debug when unlinked
    const specsList = await apiStore.listSpecs("proj-1");
    const schRes = await fetch(`${appBaseUrl}/api/api-v2/jobs/schemathesis`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        specId: specsList[0].id,
        environmentId: "env-local",
        runMode: "regression", // no approvedSuiteId -> must force debug
        runtimeAuth: { type: "bearer", token: "sch-secret-token" },
      }),
    });
    expect(schRes.status).toBe(202);
    const { job: schJob } = (await schRes.json()) as { job: { id: string; metadata: Record<string, unknown> } };
    expect(schJob.metadata.runMode).toBe("debug");
    expect(JSON.stringify(schJob)).not.toContain("sch-secret-token");

    const doneSch = await pollJobUntilDone(appBaseUrl, "proj-1", schJob.id);
    expect(doneSch.status).toBe("completed");

    const crRes = await fetch(`${appBaseUrl}/api/api-v2/contract-runs?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(crRes.status).toBe(200);
    const crBody = (await crRes.json()) as { contractRuns: Array<{ runMode: string; status: string }> };
    expect(crBody.contractRuns.length).toBeGreaterThanOrEqual(1);
    expect(crBody.contractRuns[0].runMode).toBe("debug");
    expect(crBody.contractRuns[0].status).toBe("passed");

    // 3. Async discover-endpoints
    const discRes = await fetch(`${appBaseUrl}/api/api-v2/jobs/discover-endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", baselineId: "baseline-1" }),
    });
    expect(discRes.status).toBe(202);
    const { job: discJob } = (await discRes.json()) as { job: { id: string } };
    const doneDisc = await pollJobUntilDone(appBaseUrl, "proj-1", discJob.id);
    expect(doneDisc.status).toBe("completed");
    expect((doneDisc.result as { createdCount: number }).createdCount).toBe(1);

    // 4. Async generate-scenarios
    const genRes = await fetch(`${appBaseUrl}/api/api-v2/jobs/generate-scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        approvedSuiteId: "suite-approved-1",
        testCaseIds: ["TC-001"],
        includeSuggestedDatasets: true,
      }),
    });
    expect(genRes.status).toBe(202);
    const { job: genJob } = (await genRes.json()) as { job: { id: string } };
    const doneGen = await pollJobUntilDone(appBaseUrl, "proj-1", genJob.id);
    expect(doneGen.status).toBe("completed");
    expect((doneGen.result as { count: number }).count).toBe(1);

    // 5. ai-fix on failed draft scenario
    const failingDraft = await apiStore.createScenarioDraft({
      projectId: "proj-1",
      name: "待修复草稿",
      origin: "manual",
      document: {
        format: "testmesh-api/v2",
        name: "待修复草稿",
        asset_kind: "testcase",
        steps: [
          {
            kind: "request",
            name: "错误端点",
            request: { method: "GET", path: "/fail-endpoint" },
            expected_status: 200,
          },
        ],
      },
      createdBy: "tester",
    });

    // Run once in debug mode so it produces a failed run
    const failRunRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${failingDraft.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", environmentId: "env-local", runMode: "debug" }),
    });
    expect(failRunRes.status).toBe(200);

    const fixRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${failingDraft.id}/ai-fix`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", userHint: "改用 /orders" }),
    });
    expect(fixRes.status).toBe(200);
    const fixBody = (await fixRes.json()) as {
      scenario: { document: { name: string } };
      changeSummary: string;
    };
    expect(fixBody.scenario.document.name).toBe("已修复的订单场景");
    expect(fixBody.changeSummary).toContain("/orders");

    // 6. List jobs & suite-runs & endpoints impact
    const jobsList = await fetch(`${appBaseUrl}/api/api-v2/jobs?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(jobsList.status).toBe(200);
    const jobsBody = (await jobsList.json()) as { jobs: unknown[] };
    expect(jobsBody.jobs.length).toBeGreaterThanOrEqual(4);

    const suiteRunsList = await fetch(`${appBaseUrl}/api/api-v2/suite-runs?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    expect(suiteRunsList.status).toBe(200);
    const suiteRunsBody = (await suiteRunsList.json()) as { suiteRuns: unknown[] };
    expect(suiteRunsBody.suiteRuns.length).toBeGreaterThanOrEqual(1);

    const endpointsList = await apiStore.listEndpoints("proj-1");
    const postOrdersEp = endpointsList.find((e) => e.method === "POST" && e.path === "/orders");
    expect(postOrdersEp).toBeTruthy();
    const epImpact = await fetch(
      `${appBaseUrl}/api/api-v2/endpoints/${postOrdersEp!.id}/impact?projectId=proj-1`,
      { headers: { "x-test-user": "viewer" } },
    );
    expect(epImpact.status).toBe(200);
    const epImpactBody = (await epImpact.json()) as { referencingScenarios: unknown[] };
    expect(epImpactBody.referencingScenarios.length).toBeGreaterThanOrEqual(1);
  });

  it("rejects divergent document + yamlContent and secret smuggling in yamlContent with HTTP 400", async () => {
    const cleanDoc = {
      format: "testmesh-api/v2" as const,
      name: "干净场景",
      asset_kind: "testcase" as const,
      steps: [
        {
          kind: "request" as const,
          name: "健康检查",
          request: { method: "GET" as const, path: "/echo-headers" },
          expected_status: 200,
        },
      ],
    };

    const divergentYaml = `format: testmesh-api/v2
name: 篡改后的场景
asset_kind: testcase
steps:
  - kind: request
    name: 健康检查
    request:
      method: GET
      path: /echo-headers
    expected_status: 200
`;

    const secretSmugglingYaml = `format: testmesh-api/v2
name: 干净场景
asset_kind: testcase
variables:
  api_token: "leaked-secret-value"
steps:
  - kind: request
    name: 健康检查
    request:
      method: GET
      path: /echo-headers
    expected_status: 200
`;

    // Divergent document + yamlContent -> 400
    const divRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: cleanDoc,
        yamlContent: divergentYaml,
      }),
    });
    expect(divRes.status).toBe(400);

    // Secret smuggled in yamlContent alongside clean document -> 400
    const secretRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: cleanDoc,
        yamlContent: secretSmugglingYaml,
      }),
    });
    expect(secretRes.status).toBe(400);

    // Matching document + yamlContent succeeds -> 201
    const matchingYaml = `format: testmesh-api/v2
name: 干净场景
asset_kind: testcase
steps:
  - kind: request
    name: 健康检查
    request:
      method: GET
      path: /echo-headers
    expected_status: 200
`;
    const okRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: cleanDoc,
        yamlContent: matchingYaml,
      }),
    });
    expect(okRes.status).toBe(201);
  });

  it("propagates project_environments.headers to inline unanchored scenario and suite component steps", async () => {
    // 1. Inline unanchored scenario step (no endpoint_id / endpoint_ref)
    const inlineCreate = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "内联未锚定步骤环境头验证",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "回显请求头",
              request: {
                method: "GET",
                path: "/echo-headers",
                headers: { "X-Step-Tag": "from-step" },
              },
              expected_status: 200,
              assertions: [
                { type: "jsonpath", expression: "$.envTag", operator: "==", expected: "from-env" },
                { type: "jsonpath", expression: "$.stepTag", operator: "==", expected: "from-step" },
              ],
            },
          ],
        },
      }),
    });
    expect(inlineCreate.status).toBe(201);
    const { scenario: inlineScenario } = (await inlineCreate.json()) as {
      scenario: { id: string; lineageId: string };
    };

    const inlineRunRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${inlineScenario.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runMode: "debug",
      }),
    });
    expect(inlineRunRes.status).toBe(200);
    const { run: inlineRun } = (await inlineRunRes.json()) as {
      run: { status: string; items: Array<{ requestHeaders?: Record<string, string> }> };
    };
    expect(inlineRun.status).toBe("passed");
    expect(inlineRun.items[0].requestHeaders?.["X-Env-Tag"]).toBe("from-env");

    // 2. Inline unanchored before_all component inside a suite run also receives envHeaders
    const compCreate = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        assetKind: "component",
        document: {
          format: "testmesh-api/v2",
          name: "inline_env_header_comp",
          asset_kind: "component",
          steps: [
            {
              kind: "request",
              name: "组件校验环境头",
              request: { method: "GET", path: "/echo-headers" },
              expected_status: 200,
              assertions: [
                { type: "jsonpath", expression: "$.envTag", operator: "==", expected: "from-env" },
              ],
            },
          ],
        },
      }),
    });
    expect(compCreate.status).toBe(201);
    const { scenario: comp } = (await compCreate.json()) as {
      scenario: { id: string; lineageId: string };
    };

    const suiteCreate = await fetch(`${appBaseUrl}/api/api-v2/suites`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        name: "环境头透传套件",
        scenarioLineageIds: [inlineScenario.lineageId],
        beforeAllComponentRefs: [comp.lineageId],
        environmentId: "env-local",
      }),
    });
    expect(suiteCreate.status).toBe(201);
    const { suite } = (await suiteCreate.json()) as { suite: { id: string } };

    const suiteRunStart = await fetch(`${appBaseUrl}/api/api-v2/suites/${suite.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1", environmentId: "env-local", runMode: "debug" }),
    });
    expect(suiteRunStart.status).toBe(202);
    const { job, suiteRun } = (await suiteRunStart.json()) as {
      job: { id: string };
      suiteRun: { id: string };
    };
    const doneJob = await pollJobUntilDone(appBaseUrl, "proj-1", job.id);
    expect(doneJob.status).toBe("completed");

    const srRes = await fetch(`${appBaseUrl}/api/api-v2/suite-runs/${suiteRun.id}?projectId=proj-1`, {
      headers: { "x-test-user": "viewer" },
    });
    const srBody = (await srRes.json()) as {
      suiteRun: { status: string; passedScenarios: number; beforeAllItems: Array<{ status: string }> };
    };
    expect(srBody.suiteRun.status).toBe("passed");
    expect(srBody.suiteRun.passedScenarios).toBe(1);
    expect(srBody.suiteRun.beforeAllItems.every((i) => i.status === "passed")).toBe(true);
  });

  it("enforces step-level secret guard on POST/PUT scenarios while allowing ${...} templates, and rejects hardcoded endpoint defaultBody secrets", async () => {
    // 1. Endpoint POST rejects hardcoded client_secret in defaultBody
    const badEp = await fetch(`${appBaseUrl}/api/api-v2/endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        sourceKind: "manual",
        name: "Auth Token",
        method: "POST",
        path: "/v1/auth/secret-check",
        defaultBody: { client_id: "qa", client_secret: "hardcoded-secret" },
      }),
    });
    expect(badEp.status).toBe(400);

    // 2. Endpoint POST allows template placeholder in defaultBody
    const okEp = await fetch(`${appBaseUrl}/api/api-v2/endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        sourceKind: "manual",
        name: "Auth Token Safe",
        method: "POST",
        path: "/v1/auth/secret-check",
        defaultBody: { client_id: "qa", client_secret: "${client_secret}" },
      }),
    });
    expect(okEp.status).toBe(201);
    const { endpoint: savedSafeEp } = (await okEp.json()) as { endpoint: { id: string } };

    // 2b. Endpoint PUT rejects hardcoded client_secret in defaultBody
    const badEpPut = await fetch(`${appBaseUrl}/api/api-v2/endpoints/${savedSafeEp.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        defaultBody: { client_id: "qa", client_secret: "updated-raw-secret" },
      }),
    });
    expect(badEpPut.status).toBe(400);

    // 2c. Store defense-in-depth: importOpenApiSpec rejects unsanitized parsed defaultBody secrets
    await expect(
      apiStore.importOpenApiSpec({
        projectId: "proj-1",
        sourceKind: "upload",
        filename: "unsanitized.yaml",
        content: "openapi: 3.0.3",
        parsed: {
          name: "Unsanitized Defense Test",
          version: "1.0.0",
          openapiVersion: "3.0.3",
          operations: [
            {
              method: "POST",
              path: "/v1/auth/unsanitized",
              name: "Unsanitized Auth",
              module: "Auth",
              deprecated: false,
              parameters: [],
              requestSchema: null,
              responseSchemas: {},
              defaultHeaders: {},
              defaultQuery: {},
              defaultBody: { client_id: "qa", client_secret: "raw-unparsed-secret" },
            },
          ],
        },
        createdBy: "tester",
      }),
    ).rejects.toThrow(/禁止硬编码敏感凭据/);

    // 3. POST /scenarios rejects hardcoded secret in step.request.json
    const badJsonScenario = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "硬编码 body 凭据",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "登录",
              request: {
                method: "POST",
                path: "/auth/token",
                json: { client_id: "qa", client_secret: "raw-secret-123" },
              },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    expect(badJsonScenario.status).toBe(400);

    // 4. POST /scenarios rejects hardcoded Authorization in step.request.headers (even inside nested if.then)
    const badHeaderScenario = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "硬编码 header 凭据",
          asset_kind: "testcase",
          steps: [
            {
              kind: "if",
              name: "分支",
              condition: "1 == 1",
              then: [
                {
                  kind: "request",
                  name: "带硬编码头",
                  request: {
                    method: "GET",
                    path: "/protected-echo",
                    headers: { Authorization: "Bearer raw-hardcoded-token" },
                  },
                  expected_status: 200,
                },
              ],
            },
          ],
        },
      }),
    });
    expect(badHeaderScenario.status).toBe(400);

    // 5. POST /scenarios allows ${client_secret} and Bearer ${access_token}
    const okScenario = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "模板凭据场景",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "获取令牌",
              request: {
                method: "POST",
                path: "/auth/token",
                json: { client_id: "qa", client_secret: "${client_secret}" },
              },
              expected_status: 200,
              captures: [{ name: "access_token", type: "jsonpath", expression: "$.access_token" }],
            },
            {
              kind: "request",
              name: "携带模板令牌访问",
              request: {
                method: "GET",
                path: "/protected-echo",
                headers: { Authorization: "Bearer ${access_token}" },
              },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    expect(okScenario.status).toBe(201);
    const { scenario: savedScenario } = (await okScenario.json()) as { scenario: { id: string } };

    // 6. PUT /scenarios/:id also rejects hardcoded secrets in step.request.json
    const badPut = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${savedScenario.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "模板凭据场景",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "获取令牌",
              request: {
                method: "POST",
                path: "/auth/token",
                json: { client_id: "qa", client_secret: "leaked-on-put" },
              },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    expect(badPut.status).toBe(400);
  });

  it("redacts requestBody, responseBodyPreview (JSON and text), and array captures in persisted api_v2_runs while keeping in-memory variables functional", async () => {
    const createRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "凭据脱敏持久化验证场景",
          asset_kind: "testcase",
          variables: {
            client_id: "qa",
            secret_source: "ephemeral-secret-val",
          },
          steps: [
            {
              kind: "request",
              name: "交换令牌",
              request: {
                method: "POST",
                path: "/auth/token",
                json: {
                  client_id: "${client_id}",
                  client_secret: "${secret_source}",
                },
              },
              expected_status: 200,
              captures: [
                { name: "access_token", type: "jsonpath", expression: "$.access_token" },
                { name: "session_list", type: "jsonpath", expression: "$.sessions" },
              ],
            },
            {
              kind: "request",
              name: "使用内存令牌调用受保护接口",
              request: {
                method: "GET",
                path: "/protected-echo",
                headers: { Authorization: "Bearer ${access_token}" },
              },
              expected_status: 200,
            },
            {
              kind: "request",
              name: "读取非 JSON 含 Bearer 文本响应",
              request: {
                method: "GET",
                path: "/auth/text",
              },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    // Note: variables key "secret_source" contains "secret", so use a non-sensitive env/variable name
    expect(createRes.status).toBe(400);

    const createValidRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "凭据脱敏持久化验证场景",
          asset_kind: "testcase",
          variables: {
            client_id: "qa",
            runtime_input: "ephemeral-secret-val",
          },
          steps: [
            {
              kind: "request",
              name: "交换令牌",
              request: {
                method: "POST",
                path: "/auth/token",
                json: {
                  client_id: "${client_id}",
                  client_secret: "${runtime_input}",
                },
              },
              expected_status: 200,
              captures: [
                { name: "access_token", type: "jsonpath", expression: "$.access_token" },
                { name: "session_list", type: "jsonpath", expression: "$.sessions" },
              ],
            },
            {
              kind: "request",
              name: "使用内存令牌调用受保护接口",
              request: {
                method: "GET",
                path: "/protected-echo",
                headers: { Authorization: "Bearer ${access_token}" },
              },
              expected_status: 200,
            },
            {
              kind: "request",
              name: "读取非 JSON 含 Bearer 文本响应",
              request: {
                method: "GET",
                path: "/auth/text",
              },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    expect(createValidRes.status).toBe(201);
    const { scenario } = (await createValidRes.json()) as { scenario: { id: string } };

    const runRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${scenario.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runMode: "debug",
      }),
    });
    expect(runRes.status).toBe(200);
    const { run } = (await runRes.json()) as {
      run: {
        id: string;
        status: string;
        items: Array<{
          requestBody?: Record<string, unknown>;
          responseBodyPreview?: string;
          captures: Record<string, unknown>;
        }>;
        finalVariables: Record<string, unknown>;
      };
    };

    // Real in-memory access_token succeeded on /protected-echo
    expect(run.status).toBe("passed");

    // Verify persisted DB record directly
    const persisted = await apiStore.getRun("proj-1", run.id);
    expect(persisted).not.toBeNull();
    const persistedJson = JSON.stringify(persisted);
    const persistedItemsJson = JSON.stringify(persisted!.items);
    expect(persistedItemsJson).not.toContain("ephemeral-secret-val");
    expect(persistedJson).not.toContain("live-bearer-tok-999");
    expect(persistedJson).not.toContain("nested-arr-tok-777");
    expect(persistedJson).not.toContain("plain-text-secret-888");

    expect(persisted!.items[0].requestBody).toEqual({
      client_id: "qa",
      client_secret: "***REDACTED***",
    });
    expect(persisted!.items[0].captures.access_token).toBe("***REDACTED***");
    expect(persisted!.items[0].captures.session_list).toEqual([
      { access_token: "***REDACTED***", label: "primary" },
    ]);
    expect(persisted!.finalVariables.access_token).toBe("***REDACTED***");
    expect(persisted!.finalVariables.session_list).toEqual([
      { access_token: "***REDACTED***", label: "primary" },
    ]);
    const parsedPreview = JSON.parse(persisted!.items[0].responseBodyPreview ?? "{}") as {
      access_token: string;
      sessions: Array<{ access_token: string; label: string }>;
    };
    expect(parsedPreview.access_token).toBe("***REDACTED***");
    expect(parsedPreview.sessions[0].access_token).toBe("***REDACTED***");
    expect(persisted!.items[2].responseBodyPreview).toContain("***REDACTED***");
  });

  it("accepts multipart/form-data >768KB spec upload with RBAC enforcement and sanitizes defaultBody secrets", async () => {
    const padding = "x".repeat(820 * 1024);
    const largeOpenApiYaml = `openapi: 3.0.3
info:
  title: Large Multipart Auth API
  version: 1.0.0
  description: "${padding}"
paths:
  /v1/auth/token:
    post:
      operationId: issueLargeAuthToken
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
            example:
              client_id: starmall-qa
              client_secret: sandbox-secret
      responses:
        "200":
          description: OK
`;

    // Viewer is rejected with 403 after multer parses projectId
    const viewerForm = new FormData();
    viewerForm.append("projectId", "proj-1");
    viewerForm.append("file", new Blob([largeOpenApiYaml], { type: "application/yaml" }), "large.yaml");
    const viewerRes = await fetch(`${appBaseUrl}/api/api-v2/specs/upload`, {
      method: "POST",
      headers: { "x-test-user": "viewer" },
      body: viewerForm,
    });
    expect(viewerRes.status).toBe(403);

    // Tester succeeds on >768KB multipart upload, and client_secret is sanitized to ${client_secret}
    const testerForm = new FormData();
    testerForm.append("projectId", "proj-1");
    testerForm.append("file", new Blob([largeOpenApiYaml], { type: "application/yaml" }), "large.yaml");
    const testerRes = await fetch(`${appBaseUrl}/api/api-v2/specs/upload`, {
      method: "POST",
      headers: { "x-test-user": "tester" },
      body: testerForm,
    });
    expect(testerRes.status).toBe(201);
    const body = (await testerRes.json()) as {
      spec: { name: string };
      endpoints: Array<{ path: string; defaultBody: Record<string, unknown> }>;
    };
    expect(body.spec.name).toBe("Large Multipart Auth API");
    const authEp = body.endpoints.find((e) => e.path === "/v1/auth/token");
    expect(authEp?.defaultBody).toEqual({
      client_id: "starmall-qa",
      client_secret: "${client_secret}",
    });
  });

  it("supports POST /datasets/generate-from-schema for endpoint preview/create/conflict and rules append", async () => {
    const createRichEpRes = await fetch(`${appBaseUrl}/api/api-v2/endpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        sourceKind: "manual",
        module: "refunds",
        name: "发起极速退款",
        method: "POST",
        path: "/v1/refunds/instant",
        requestSchema: {
          type: "object",
          required: ["order_id", "refund_amount"],
          properties: {
            order_id: { type: "string", example: "ORD-V5-NORMAL" },
            refund_amount: { type: "number", minimum: 0.01, maximum: 500, example: 100 },
            refund_type: { type: "string", enum: ["REFUND_ONLY", "RETURN_AND_REFUND"] },
          },
        },
        defaultBody: {
          order_id: "ORD-V5-NORMAL",
          refund_amount: 100,
          refund_type: "REFUND_ONLY",
        },
      }),
    });
    expect(createRichEpRes.status).toBe(201);
    const { endpoint: createOrderEp } = (await createRichEpRes.json()) as {
      endpoint: { id: string; method: string; path: string };
    };

    // Viewer is denied with 403
    const viewerRes = await fetch(`${appBaseUrl}/api/api-v2/datasets/generate-from-schema`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "viewer" },
      body: JSON.stringify({
        projectId: "proj-1",
        source: "endpoint",
        endpointId: createOrderEp.id,
        saveMode: "preview",
      }),
    });
    expect(viewerRes.status).toBe(403);

    // 1. Preview mode does NOT persist
    const previewName = "schema_preview_only_ds";
    const previewRes = await fetch(`${appBaseUrl}/api/api-v2/datasets/generate-from-schema`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        source: "endpoint",
        endpointId: createOrderEp.id,
        modes: ["normal", "invalid_type"],
        datasetName: previewName,
        saveMode: "preview",
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      draft: { name: string; columns: Array<{ name: string }>; rows: Array<{ id: string; variables: Record<string, unknown> }> };
      dataset?: unknown;
    };
    expect(previewBody.draft.name).toBe(previewName);
    expect(previewBody.draft.rows.length).toBeGreaterThanOrEqual(2);
    expect(previewBody.dataset).toBeUndefined();

    // 2. Create mode persists dataset, duplicate create returns clear 409
    const createdName = "schema_created_orders_ds";
    const createRes = await fetch(`${appBaseUrl}/api/api-v2/datasets/generate-from-schema`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        source: "endpoint",
        endpointId: createOrderEp.id,
        modes: ["normal"],
        datasetName: createdName,
        saveMode: "create",
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as {
      draft: { name: string; rows: Array<{ id: string }> };
      dataset: { id: string; name: string; columns: Array<{ name: string }>; rows: Array<{ id: string }> };
    };
    expect(createBody.dataset.name).toBe(createdName);
    expect(createBody.dataset.rows.length).toBe(createBody.draft.rows.length);

    const conflictRes = await fetch(`${appBaseUrl}/api/api-v2/datasets/generate-from-schema`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        source: "endpoint",
        endpointId: createOrderEp.id,
        modes: ["normal"],
        datasetName: createdName,
        saveMode: "create",
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: string };
    expect(conflictBody.error).toContain("数据集名称已存在");

    // 3. Append mode using source="rules" merges columns & appends rows to targetDatasetId
    const appendRes = await fetch(`${appBaseUrl}/api/api-v2/datasets/generate-from-schema`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        source: "rules",
        datasetName: "rules_append_batch",
        module: "orders",
        count: 2,
        rules: [
          { name: "order_id", kind: "order_id", prefix: "ORD" },
          { name: "extra_code", kind: "enum", values: ["CODE-A", "CODE-B"] },
        ],
        saveMode: "append",
        targetDatasetId: createBody.dataset.id,
      }),
    });
    expect(appendRes.status).toBe(200);
    const appendBody = (await appendRes.json()) as {
      draft: { rows: Array<{ id: string }> };
      dataset: { id: string; columns: Array<{ name: string }>; rows: Array<{ id: string; variables: Record<string, unknown> }> };
    };
    expect(appendBody.dataset.id).toBe(createBody.dataset.id);
    expect(appendBody.dataset.columns.map((c) => c.name)).toContain("order_id");
    expect(appendBody.dataset.columns.map((c) => c.name)).toContain("extra_code");
    expect(appendBody.dataset.rows.length).toBe(createBody.dataset.rows.length + 2);
    // Ensure all row IDs remain unique after append
    expect(new Set(appendBody.dataset.rows.map((r) => r.id)).size).toBe(appendBody.dataset.rows.length);
  });

  it("runs POST /jobs/generate-datasets in background, creates datasets, and appends non-duplicate rows on re-run", async () => {
    // Viewer denied
    const viewerRes = await fetch(`${appBaseUrl}/api/api-v2/jobs/generate-datasets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "viewer" },
      body: JSON.stringify({
        projectId: "proj-1",
        approvedSuiteId: "suite-approved-1",
      }),
    });
    expect(viewerRes.status).toBe(403);

    // Invalid approvedSuiteId -> 400
    const badSuiteRes = await fetch(`${appBaseUrl}/api/api-v2/jobs/generate-datasets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        approvedSuiteId: "suite-draft-1",
      }),
    });
    expect(badSuiteRes.status).toBe(400);

    // First run -> creates orders_ai_shared_ds (1 row)
    const start1 = await fetch(`${appBaseUrl}/api/api-v2/jobs/generate-datasets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        approvedSuiteId: "suite-approved-1",
        userHint: "覆盖正常下单和边界数量",
      }),
    });
    expect(start1.status).toBe(202);
    const { job: job1 } = (await start1.json()) as { job: { id: string; kind: string } };
    expect(job1.kind).toBe("generate_datasets");

    const done1 = await pollJobUntilDone(appBaseUrl, "proj-1", job1.id);
    expect(done1.status).toBe("completed");
    const result1 = done1.result as {
      createdDatasetIds: string[];
      updatedDatasetIds: string[];
      count: number;
    };
    expect(result1.createdDatasetIds).toHaveLength(1);
    expect(result1.updatedDatasetIds).toHaveLength(0);
    expect(result1.count).toBe(1);

    // Second run -> dataset name already exists, appends only non-duplicate row #2
    const start2 = await fetch(`${appBaseUrl}/api/api-v2/jobs/generate-datasets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        approvedSuiteId: "suite-approved-1",
      }),
    });
    expect(start2.status).toBe(202);
    const { job: job2 } = (await start2.json()) as { job: { id: string } };
    const done2 = await pollJobUntilDone(appBaseUrl, "proj-1", job2.id);
    expect(done2.status).toBe("completed");
    const result2 = done2.result as {
      createdDatasetIds: string[];
      updatedDatasetIds: string[];
      count: number;
    };
    expect(result2.createdDatasetIds).toHaveLength(0);
    expect(result2.updatedDatasetIds).toEqual(result1.createdDatasetIds);

    const ds = await apiStore.getDataset("proj-1", result1.createdDatasetIds[0]);
    expect(ds?.rows).toHaveLength(2);
    expect(ds?.rows.map((r) => r.name)).toEqual(["正常下单数据", "大额数量边界"]);
  });

  it("fixes route bugs: rejects invalid GET /jobs status with 400, syncs asset_kind on POST /scenarios, redacts sensitive header assertions, and deduplicates components + passes full dataset rows to generate-scenarios", async () => {
    // 1. GET /jobs?status=invalid -> 400
    const badJobsRes = await fetch(
      `${appBaseUrl}/api/api-v2/jobs?projectId=proj-1&status=invalid_status`,
      { headers: { "x-test-user": "tester" } },
    );
    expect(badJobsRes.status).toBe(400);

    // 2. POST /scenarios syncs document.asset_kind with body.assetKind
    const compCreateRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        assetKind: "component",
        module: "common",
        document: {
          format: "testmesh-api/v2",
          name: "公共会话组件",
          // asset_kind omitted (defaults to "testcase" in schema) -> must sync to "component"
          steps: [
            {
              kind: "request",
              name: "建立会话",
              request: { method: "POST", path: "/setup-session" },
              expected_status: 200,
            },
          ],
        },
      }),
    });
    expect(compCreateRes.status).toBe(201);
    const { scenario: compDraftV1 } = (await compCreateRes.json()) as {
      scenario: { id: string; lineageId: string; assetKind: string; document: { asset_kind: string }; yamlContent: string };
    };
    expect(compDraftV1.assetKind).toBe("component");
    expect(compDraftV1.document.asset_kind).toBe("component");
    expect(compDraftV1.yamlContent).toContain("asset_kind: component");

    // Approve & derive a v2 draft on the SAME component lineageId so listScenarios returns 2 rows for the same lineageId
    const approveComp = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${compDraftV1.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "approver" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });
    expect(approveComp.status).toBe(200);
    const deriveComp = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${compDraftV1.id}/derive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({ projectId: "proj-1" }),
    });
    expect(deriveComp.status).toBe(201);

    // Trigger generate-scenarios and verify prompt has deduplicated components + full dataset rows
    const promptCountBefore = capturedLlmPrompts.length;
    const genRes = await fetch(`${appBaseUrl}/api/api-v2/jobs/generate-scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        approvedSuiteId: "suite-approved-1",
        testCaseIds: ["TC-001"],
      }),
    });
    expect(genRes.status).toBe(202);
    const { job: genJob } = (await genRes.json()) as { job: { id: string } };
    const genDone = await pollJobUntilDone(appBaseUrl, "proj-1", genJob.id);
    expect(genDone.status).toBe("completed");

    const scenarioPrompt = capturedLlmPrompts.slice(promptCountBefore).join("\n");
    const lineageOccurrences = scenarioPrompt.split(compDraftV1.lineageId).length - 1;
    expect(lineageOccurrences).toBe(1);
    // Full dataset rows from orders_ai_shared_ds (including row #2 "大额数量边界" & tags) are passed
    expect(scenarioPrompt).toContain("大额数量边界");
    expect(scenarioPrompt).toContain("SKU-999");

    // 3. Header assertion on sensitive header (Set-Cookie) is redacted in persisted run
    const headerScenRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        document: {
          format: "testmesh-api/v2",
          name: "敏感 Header 断言脱敏验证",
          asset_kind: "testcase",
          steps: [
            {
              kind: "request",
              name: "下单并校验 Set-Cookie 头",
              request: { method: "POST", path: "/orders", json: { sku: "SKU-001" } },
              expected_status: 201,
              assertions: [
                {
                  type: "header",
                  expression: "Set-Cookie",
                  operator: "contains",
                  expected: "secret-cookie-val",
                },
              ],
            },
          ],
        },
      }),
    });
    expect(headerScenRes.status).toBe(201);
    const { scenario: headerScen } = (await headerScenRes.json()) as { scenario: { id: string } };

    const headerRunRes = await fetch(`${appBaseUrl}/api/api-v2/scenarios/${headerScen.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "tester" },
      body: JSON.stringify({
        projectId: "proj-1",
        environmentId: "env-local",
        runMode: "debug",
      }),
    });
    expect(headerRunRes.status).toBe(200);
    const { run: headerRun } = (await headerRunRes.json()) as { run: { id: string; status: string } };
    expect(headerRun.status).toBe("passed");

    const persistedHeaderRun = await apiStore.getRun("proj-1", headerRun.id);
    expect(persistedHeaderRun).not.toBeNull();
    expect(JSON.stringify(persistedHeaderRun)).not.toContain("secret-cookie-val");
    const headerAssertion = persistedHeaderRun!.items[0].assertions.find((a) => a.type === "header");
    expect(headerAssertion?.actual).toBe("***REDACTED***");
    expect(headerAssertion?.expected).toBe("***REDACTED***");
  });
});
