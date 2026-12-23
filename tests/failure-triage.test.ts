import { describe, expect, it } from "vitest";
import type { DomainStore } from "../server/store.js";
import {
  buildApiV2ContractFailureEvidence,
  buildApiV2ScenarioFailureEvidence,
  buildApiYamlFailureEvidence,
  buildFailureEvidence,
  listFailureRuns,
  resolveFailureContext,
} from "../server/failure-triage/evidence.js";
import {
  FailureDiagnosisRequestSchema,
  FailureRunKindSchema,
  FailureTriageSchema,
  type FailureDiagnosisContext,
  type FailureEvidence,
} from "../server/failure-triage/schema.js";
import { FailureTriageService } from "../server/failure-triage/service.js";
import { validateFailureTriage } from "../server/failure-triage/validation.js";

const context: FailureDiagnosisContext = {
  projectId: "project-1", environmentId: "env-1", runKind: "api_schema", runId: "run-1",
  approvedVersionId: "v1", approvedTestCaseIds: ["TC-001"],
};

const store = {
  listTestRuns: () => [{
    id: "run-1", specId: "spec-1", targetBaseUrl: "http://example.test", status: "failed",
    startedAt: "2026-10-14T00:00:00.000Z", finishedAt: "2026-10-14T00:00:01.000Z",
    generatedExamples: 1, passed: 0, failed: 1, exitCode: 1, runnerOutput: "1 failed",
    items: [{ id: "item-1", testCaseId: "case-1", operation: "POST /after-sales", status: "failed",
      durationMs: 10, failureType: "server_error", checks: ["status < 500"], request: "POST /after-sales",
      response: "HTTP/1.1 500", reproduction: "curl example", detail: "server error" }],
  }],
  getOpenApiSpec: () => ({ id: "spec-1", projectId: "project-1", environmentId: "env-1", approvedVersionId: "v1", name: "售后 API", version: "1", filename: "openapi.yaml", testCases: [{ id: "case-1", operationId: "create", method: "POST", path: "/after-sales", summary: "创建售后单", approvedTestCaseIds: ["TC-001"] }] }),
  getTestRun: () => (store.listTestRuns()[0]),
  listApiScenarioRuns: () => [],
  listUiTestRuns: () => [],
} as unknown as DomainStore;

function result() {
  return FailureTriageSchema.parse({
    status: "suspected", failure_layer: "backend", summary: "请求稳定返回 500，但缺少服务端遥测。",
    suspected_components: ["售后服务"],
    facts: [{ statement: "创建接口返回 HTTP 500", evidence_refs: ["EVD-HTTP-1"] }],
    hypotheses: [{ cause: "服务端处理异常", confidence: "medium", supporting_evidence_refs: ["EVD-HTTP-1"], contradicting_evidence_refs: [] }],
    source_locations: [], database_findings: [], missing_evidence: ["服务端 Trace 与异常日志"],
    next_checks: ["按请求时间查询 POST /after-sales 的错误 Trace 和关联日志"],
    submission_draft: { title: "创建售后单返回 500", severity: "major", steps: ["提交 Approved TestCase 中的合法售后申请"], expected: "创建成功",
      actual: "返回 HTTP 500", technical_analysis: "接口返回 500，尚未确认根因。", attachment_evidence_refs: ["EVD-HTTP-1"] },
  });
}

describe("FT01 failure evidence and completion gate", () => {
  it("lists only failed runs and binds them to project and environment", () => {
    expect(listFailureRuns(store)).toEqual([expect.objectContaining({ id: "run-1", projectId: "project-1", environmentId: "env-1" })]);
    expect(resolveFailureContext(store, { runKind: "api_schema", runId: "run-1" })).toEqual(context);
    expect(buildFailureEvidence(store, context).map((item) => item.id)).toEqual([
      "EVD-RUN-SUMMARY", "EVD-HTTP-1", "EVD-RUNNER",
    ]);
  });

  it("accepts an evidence-backed suspected result", () => {
    const evidence = buildFailureEvidence(store, context);
    expect(() => validateFailureTriage(result(), evidence)).not.toThrow();
  });

  it("rejects invented evidence references", () => {
    const candidate = result();
    candidate.facts[0].evidence_refs = ["EVD-INVENTED"];
    expect(() => validateFailureTriage(candidate, buildFailureEvidence(store, context))).toThrow("不存在的证据");
  });

  it("rejects source locations without source-code evidence", () => {
    const candidate = result();
    candidate.source_locations = [{ repository: "repo", commit: "abc", file: "src/service.ts", line: 42, evidence_refs: ["EVD-HTTP-1"] }];
    expect(() => validateFailureTriage(candidate, buildFailureEvidence(store, context))).toThrow("没有真实源码证据");
  });

  it("requires direct or independently corroborated evidence before located", () => {
    const candidate = result();
    candidate.status = "located";
    const evidence: FailureEvidence[] = [{ id: "EVD-HTTP-1", category: "http", title: "响应", content: "500", locator: "run", direct: false }];
    expect(() => validateFailureTriage(candidate, evidence)).toThrow("失败断言不能确认根因");
  });

  it("accepts located only when diagnostic evidence identifies the failure", () => {
    const candidate = result();
    candidate.status = "located";
    candidate.facts.push({ statement: "错误 Span 指向售后服务异常", evidence_refs: ["EVD-TRACE-1"] });
    const evidence = [...buildFailureEvidence(store, context), {
      id: "EVD-TRACE-1", category: "telemetry" as const, title: "错误 Trace", content: "after-sales-service error span", locator: "trace:1", direct: true,
    }];
    expect(() => validateFailureTriage(candidate, evidence)).not.toThrow();
  });

  it("turns FastAPI YAML failed assertions and data rows into direct evidence", () => {
    const evidence = buildApiYamlFailureEvidence({
      id: "yaml-run-1", scenarioId: "scenario-1", scenarioName: "订单数据驱动", projectId: "project-1",
      environmentId: "env-1", approvedVersionId: "v1", approvedTestCaseIds: ["TC-001"],
      status: "failed", passed: 1, failed: 1, variables: {},
      dataCases: [{ id: "case-1", status: "failed" }],
      items: [{ name: "查询订单", status: "failed", assertions: [{ expected: 200, actual: 500, passed: false }] }],
      startedAt: "2026-10-29T00:00:00.000Z", finishedAt: "2026-10-29T00:00:01.000Z",
    });
    expect(evidence.map((item) => item.id)).toEqual(["EVD-RUN-SUMMARY", "EVD-FASTAPI-YAML-1"]);
    expect(evidence[1]).toMatchObject({ category: "assertion", direct: true });
  });

  it("accepts api_v2_scenario and api_v2_contract kinds, lists failed V2 runs, and redacts sensitive headers in evidence", async () => {
    expect(FailureRunKindSchema.safeParse("api_v2_scenario").success).toBe(true);
    expect(FailureRunKindSchema.safeParse("api_v2_contract").success).toBe(true);
    expect(FailureDiagnosisRequestSchema.safeParse({ runKind: "api_v2_scenario", runId: "v2-run-1" }).success).toBe(true);
    expect(FailureDiagnosisRequestSchema.safeParse({ runKind: "api_v2_contract", runId: "v2-contract-1" }).success).toBe(true);

    const v2Run = {
      id: "v2-run-1",
      projectId: "project-1",
      scenarioId: "scn-1",
      lineageId: "lin-1",
      scenarioVersion: 2,
      scenarioName: "创建退款单流程",
      suiteRunId: null,
      environmentId: "env-1",
      approvedSuiteId: "v2-suite-1",
      runMode: "regression" as const,
      targetBaseUrl: "http://127.0.0.1:4000",
      status: "failed" as const,
      passedCases: 0,
      failedCases: 1,
      passedSteps: 1,
      failedSteps: 1,
      totalHttpRequests: 2,
      durationMs: 320,
      items: [
        {
          stepName: "登录获取会话",
          kind: "request" as const,
          method: "POST",
          resolvedUrl: "http://127.0.0.1:4000/auth/login",
          requestHeaders: { Authorization: "Bearer super-secret-jwt-123" },
          statusCode: 200,
          durationMs: 100,
          status: "passed" as const,
          captures: {},
          assertions: [{ type: "status", expected: 200, actual: 200, passed: true }],
        },
        {
          stepName: "提交退款申请",
          kind: "request" as const,
          dataCaseName: "超额退款",
          method: "POST",
          resolvedUrl: "http://127.0.0.1:4000/refunds",
          requestHeaders: {
            Authorization: "Bearer super-secret-jwt-123",
            "X-Api-Key": "raw-api-key-xyz",
            Cookie: "session=secret-cookie-999",
            "Content-Type": "application/json",
          },
          requestBody: { orderId: "ORD-1", apiKey: "nested-secret-key" },
          statusCode: 500,
          responseHeaders: { "Set-Cookie": "sid=leak-cookie", "content-type": "application/json" },
          responseBodyPreview: "{\"error\":\"internal server error\"}",
          durationMs: 220,
          status: "failed" as const,
          error: "期望状态码 200，实际 500",
          captures: {},
          assertions: [{ type: "status", expected: 200, actual: 500, passed: false, message: "状态码不匹配" }],
        },
      ],
      dataCases: [{ name: "超额退款", status: "failed" as const, durationMs: 320, passedSteps: 1, failedSteps: 1, variablesSnapshot: { token: "var-secret-token" } }],
      finalVariables: {},
      error: "",
      triggeredBy: "tester",
      startedAt: "2026-12-18T03:00:00.000Z",
      finishedAt: "2026-12-18T03:00:01.000Z",
      createdAt: "2026-12-18T03:00:01.000Z",
    };

    const v2ContractRun = {
      id: "v2-contract-1",
      projectId: "project-1",
      specId: "spec-1",
      specName: "退款 OpenAPI",
      specRevision: 1,
      approvedSuiteId: "v2-suite-1",
      environmentId: "env-1",
      runMode: "regression" as const,
      targetBaseUrl: "http://127.0.0.1:4000",
      status: "failed" as const,
      passedChecks: 3,
      failedChecks: 1,
      durationMs: 410,
      items: [
        {
          testCaseId: "TC-002",
          operation: "POST /refunds",
          method: "POST",
          path: "/refunds",
          status: "failed" as const,
          durationMs: 120,
          failureType: "server_error",
          checks: ["not_a_server_error"],
          request: "POST /refunds\nAuthorization: Bearer contract-secret-456\nX-Api-Key: contract-key-789",
          response: "HTTP/1.1 500 Internal Server Error",
          reproduction: "curl -X POST -H 'Authorization: Bearer contract-secret-456' http://127.0.0.1:4000/refunds",
          detail: "500 Internal Server Error",
        },
      ],
      summary: { runnerOutput: "FAILED POST /refunds Authorization: Bearer contract-secret-456" },
      error: "",
      triggeredBy: "tester",
      startedAt: "2026-12-18T03:05:00.000Z",
      finishedAt: "2026-12-18T03:05:01.000Z",
      createdAt: "2026-12-18T03:05:01.000Z",
    };

    const scenarioEvidence = buildApiV2ScenarioFailureEvidence(v2Run);
    expect(scenarioEvidence.map((item) => item.id)).toEqual([
      "EVD-RUN-SUMMARY",
      "EVD-API-V2-CTX-STEP-1",
      "EVD-API-V2-STEP-1",
    ]);
    const scenarioJoined = scenarioEvidence.map((item) => item.content).join("\n");
    expect(scenarioJoined).toContain("***REDACTED***");
    expect(scenarioJoined).toContain("curl");
    expect(scenarioJoined).not.toContain("super-secret-jwt-123");
    expect(scenarioJoined).not.toContain("raw-api-key-xyz");
    expect(scenarioJoined).not.toContain("secret-cookie-999");
    expect(scenarioJoined).not.toContain("nested-secret-key");
    expect(scenarioJoined).not.toContain("leak-cookie");
    expect(scenarioJoined).not.toContain("var-secret-token");

    const contractEvidence = buildApiV2ContractFailureEvidence(v2ContractRun);
    expect(contractEvidence.map((item) => item.id)).toEqual([
      "EVD-RUN-SUMMARY",
      "EVD-API-V2-CONTRACT-1",
      "EVD-RUNNER",
    ]);
    const contractJoined = contractEvidence.map((item) => item.content).join("\n");
    expect(contractJoined).toContain("***REDACTED***");
    expect(contractJoined).not.toContain("contract-secret-456");
    expect(contractJoined).not.toContain("contract-key-789");

    const listRunsCalls: unknown[][] = [];
    const listContractRunsCalls: unknown[][] = [];
    const service = new FailureTriageService(
      { listTestRuns: () => [], listApiScenarioRuns: () => [], listUiTestRuns: () => [] } as unknown as DomainStore,
      { listApiYamlFailureRuns: async () => [] } as never,
      {} as never,
      {} as never,
      {
        listRuns: async (...args: unknown[]) => {
          listRunsCalls.push(args);
          return [v2Run, { ...v2Run, id: "v2-run-passed", status: "passed" as const, failedCases: 0, failedSteps: 0 }];
        },
        listContractRuns: async (...args: unknown[]) => {
          listContractRunsCalls.push(args);
          return [v2ContractRun];
        },
      } as never,
    );

    const options = await service.listFailureRuns();
    expect(listRunsCalls).toEqual([[undefined, { statuses: ["failed", "error"], limit: 100 }]]);
    expect(listContractRunsCalls).toEqual([[undefined, { statuses: ["failed", "error"], limit: 100 }]]);
    expect(options.map((item) => ({ kind: item.kind, id: item.id }))).toEqual([
      { kind: "api_v2_contract", id: "v2-contract-1" },
      { kind: "api_v2_scenario", id: "v2-run-1" },
    ]);

    // Defense-in-depth redaction: --header, --auth/-u/--user, arbitrary sensitive headers, and sensitive URL query params
    const extendedV2Run = {
      ...v2Run,
      items: [
        {
          ...v2Run.items[1],
          resolvedUrl: "http://127.0.0.1:4000/refunds?api_key=secret-123&orderId=ORD-1&access_token=tok-999",
          error: "curl --header 'X-Custom-Token: secret-hdr-val' --auth user:pass -u alice:pw2 http://127.0.0.1:4000/refunds?api_key=secret-123",
        },
      ],
    };
    const extendedScenarioEvidence = buildApiV2ScenarioFailureEvidence(extendedV2Run);
    const extendedScenarioJoined = extendedScenarioEvidence.map((item) => item.content).join("\n");
    expect(extendedScenarioJoined).toContain("***REDACTED***");
    expect(extendedScenarioJoined).toContain("orderId=ORD-1");
    expect(extendedScenarioJoined).not.toContain("secret-123");
    expect(extendedScenarioJoined).not.toContain("tok-999");
    expect(extendedScenarioJoined).not.toContain("secret-hdr-val");
    expect(extendedScenarioJoined).not.toContain("user:pass");
    expect(extendedScenarioJoined).not.toContain("alice:pw2");

    const extendedContractRun = {
      ...v2ContractRun,
      items: [
        {
          ...v2ContractRun.items[0],
          request: "POST /refunds?api_key=secret-123 HTTP/1.1\nX-Custom-Token: secret-hdr-val\nContent-Type: application/json",
          reproduction: "curl -X POST --header 'X-Custom-Token: secret-hdr-val' --auth user:pass 'http://127.0.0.1:4000/refunds?api_key=secret-123'",
        },
      ],
      summary: { runnerOutput: "schemathesis run --header 'X-Custom-Token: secret-hdr-val' --auth user:pass http://127.0.0.1:4000/refunds?api_key=secret-123" },
    };
    const extendedContractJoined = buildApiV2ContractFailureEvidence(extendedContractRun).map((item) => item.content).join("\n");
    expect(extendedContractJoined).toContain("***REDACTED***");
    expect(extendedContractJoined).toContain("Content-Type: application/json");
    expect(extendedContractJoined).not.toContain("secret-hdr-val");
    expect(extendedContractJoined).not.toContain("user:pass");
    expect(extendedContractJoined).not.toContain("secret-123");

    // Context step scoping (__before_all__ included, post-failure passed steps & passing-case steps excluded)
    // and JSON/form/assertion secret redaction
    const multiCaseRun = {
      ...v2Run,
      items: [
        {
          ...v2Run.items[0],
          stepName: "套件初始化登录",
          dataCaseName: "__before_all__",
          status: "passed" as const,
          responseBodyPreview: JSON.stringify({ access_token: "before-all-secret-tok", ok: true }),
        },
        {
          ...v2Run.items[0],
          stepName: "正常用例通过步骤",
          dataCaseName: "case-passed-only",
          status: "passed" as const,
        },
        {
          ...v2Run.items[0],
          stepName: "失败用例前置查单",
          dataCaseName: "case-failing",
          status: "passed" as const,
        },
        {
          ...v2Run.items[1],
          stepName: "失败用例核心断言",
          dataCaseName: "case-failing",
          status: "failed" as const,
          requestBody: "client_id=demo&client_secret=form-secret-888",
          responseBodyPreview: JSON.stringify({ refresh_token: "json-secret-999", status: "ERR" }),
          assertions: [
            {
              type: "jsonpath" as const,
              expression: "$.refresh_token",
              operator: "not_exists" as const,
              passed: false,
              actual: "json-secret-999",
              message: 'JSONPath "$.refresh_token" 预期不存在，实际值为 "json-secret-999"',
            },
          ],
        },
        {
          ...v2Run.items[0],
          stepName: "失败后的清理通过步骤",
          dataCaseName: "case-failing",
          status: "passed" as const,
        },
      ],
    };
    const multiCaseEvidence = buildApiV2ScenarioFailureEvidence(multiCaseRun);
    const ctxEvidences = multiCaseEvidence.filter((e) => e.id.startsWith("EVD-API-V2-CTX-STEP-"));
    expect(ctxEvidences.map((e) => e.title)).toEqual([
      "套件初始化登录 前置通过上下文",
      "失败用例前置查单 前置通过上下文",
    ]);
    const multiJoined = multiCaseEvidence.map((e) => e.content).join("\n");
    expect(multiJoined).not.toContain("before-all-secret-tok");
    expect(multiJoined).not.toContain("form-secret-888");
    expect(multiJoined).not.toContain("json-secret-999");
  });
});
