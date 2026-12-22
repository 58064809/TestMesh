import { describe, expect, it } from "vitest";
import { listUnifiedExecutions, listUnifiedExecutionsAsync } from "../server/executions.js";
import { DomainStore } from "../server/store.js";

describe("unified execution center", () => {
  it("normalizes existing engine runs without copying TestRun data", () => {
    const store = new DomainStore(":memory:");
    try {
      const performance = store.createPerformanceTestRun({
        repoPath: "F:\\TestMesh",
        scriptFile: "examples/performance/smoke.js",
        k6Version: "2.2.0",
      });
      const security = store.createSecurityTestRun("http://127.0.0.1:3000", "2.17.0");
      const records = listUnifiedExecutions(store);
      expect(records).toHaveLength(2);
      expect(records.find((item) => item.id === performance.id)).toMatchObject({
        kind: "performance", engine: "k6 2.2.0", status: "running", scope: "legacy_unscoped", module: "performance",
      });
      expect(records.find((item) => item.id === security.id)).toMatchObject({
        kind: "security", engine: "ZAP 2.17.0", status: "running", scope: "legacy_unscoped", module: "security",
      });
    } finally {
      store.close();
    }
  });

  it("merges api_v2_suite_runs, api_v2_runs, and api_v2_contract_runs sorted by startedAt DESC", async () => {
    const store = new DomainStore(":memory:");
    try {
      const apiV2StoreMock = {
        listSuiteRuns: async () => [
          {
            id: "suite-run-1",
            projectId: "proj-1",
            suiteId: "suite-1",
            suiteName: "核心回归套件",
            approvedSuiteId: "approved-suite-1",
            environmentId: "env-1",
            runMode: "regression" as const,
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "passed" as const,
            totalScenarios: 2,
            passedScenarios: 2,
            failedScenarios: 0,
            errorScenarios: 0,
            durationMs: 1200,
            beforeAllItems: [],
            afterAllItems: [],
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T04:00:00.000Z",
            finishedAt: "2026-12-18T04:00:01.200Z",
          },
        ],
        listRuns: async () => [
          {
            id: "scenario-run-1",
            projectId: "proj-1",
            scenarioId: "scn-1",
            lineageId: "lin-1",
            scenarioVersion: 3,
            scenarioName: "创建订单场景",
            suiteRunId: "suite-run-1",
            environmentId: "env-1",
            approvedSuiteId: "approved-suite-1",
            runMode: "regression" as const,
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "failed" as const,
            passedCases: 1,
            failedCases: 1,
            passedSteps: 3,
            failedSteps: 1,
            totalHttpRequests: 4,
            durationMs: 450,
            items: [],
            dataCases: [],
            finalVariables: {},
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T05:00:00.000Z",
            finishedAt: "2026-12-18T05:00:00.450Z",
            createdAt: "2026-12-18T05:00:00.450Z",
          },
        ],
        listContractRuns: async () => [
          {
            id: "contract-run-1",
            projectId: "proj-1",
            specId: "spec-1",
            specName: "订单 OpenAPI",
            specRevision: 2,
            approvedSuiteId: "approved-suite-1",
            environmentId: "env-1",
            runMode: "regression" as const,
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "passed" as const,
            passedChecks: 8,
            failedChecks: 0,
            durationMs: 900,
            items: [],
            summary: {},
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T04:30:00.000Z",
            finishedAt: "2026-12-18T04:30:00.900Z",
            createdAt: "2026-12-18T04:30:00.900Z",
          },
        ],
      };

      const records = await listUnifiedExecutionsAsync(store, apiV2StoreMock as never);
      expect(records.map((item) => ({ kind: item.kind, id: item.id }))).toEqual([
        { kind: "api_v2_scenario", id: "scenario-run-1" },
        { kind: "api_v2_contract", id: "contract-run-1" },
        { kind: "api_v2_suite", id: "suite-run-1" },
      ]);
      expect(records[0]).toMatchObject({
        kind: "api_v2_scenario",
        projectId: "proj-1",
        environmentId: "env-1",
        scope: "project",
        status: "failed",
        passed: 1,
        failed: 1,
        module: "api",
      });
      expect(records[1]).toMatchObject({
        kind: "api_v2_contract",
        passed: 8,
        failed: 0,
        module: "api",
      });
      expect(records[2]).toMatchObject({
        kind: "api_v2_suite",
        passed: 2,
        failed: 0,
        module: "api",
      });
    } finally {
      store.close();
    }
  });
});
