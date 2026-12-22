import type { DomainStore } from "./store.js";
import type { ApiAutomationV2PostgresStore } from "./api-testing-v2/store.js";

export type UnifiedExecutionStatus = "running" | "passed" | "failed" | "error" | "completed";

export interface UnifiedExecutionRecord {
  id: string;
  kind:
    | "api_v2_scenario"
    | "api_v2_suite"
    | "api_v2_contract"
    | "api_schema"
    | "api_scenario"
    | "web"
    | "mobile"
    | "performance"
    | "security";
  label: string;
  engine: string;
  projectId: string;
  environmentId: string;
  scope: "project" | "legacy_unscoped";
  status: UnifiedExecutionStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  passed: number;
  failed: number;
  skipped: number;
  summary: string;
  module: "api" | "ui" | "app" | "performance" | "security";
}

function duration(startedAt: string, finishedAt: string | null): number | null {
  if (!finishedAt) return null;
  const value = Date.parse(finishedAt) - Date.parse(startedAt);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function listUnifiedExecutions(store: DomainStore): UnifiedExecutionRecord[] {
  const specs = new Map(store.listOpenApiSpecs().map((item) => [item.id, item]));
  const suites = new Map(store.listApiScenarioSuites().map((item) => [item.id, item]));
  const records: UnifiedExecutionRecord[] = [];

  for (const run of store.listTestRuns()) {
    const spec = specs.get(run.specId);
    records.push({
      id: run.id, kind: "api_schema", label: spec?.name || `OpenAPI ${run.specId}`,
      engine: "Schemathesis", projectId: spec?.projectId || "", environmentId: spec?.environmentId || "",
      scope: spec?.projectId ? "project" : "legacy_unscoped", status: run.status,
      startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: duration(run.startedAt, run.finishedAt),
      passed: run.passed, failed: run.failed, skipped: 0,
      summary: `${run.generatedExamples} 个生成样例`, module: "api",
    });
  }
  for (const run of store.listApiScenarioRuns()) {
    const suite = suites.get(run.suiteId);
    records.push({
      id: run.id, kind: "api_scenario", label: suite?.filename || `API 场景 ${run.suiteId}`,
      engine: run.hurlVersion ? `Hurl ${run.hurlVersion}` : "Hurl", projectId: run.projectId, environmentId: run.environmentId,
      scope: run.projectId ? "project" : "legacy_unscoped", status: run.status,
      startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: duration(run.startedAt, run.finishedAt),
      passed: run.passed, failed: run.failed, skipped: 0,
      summary: `${run.items.length} 个请求结果`, module: "api",
    });
  }
  for (const run of store.listUiTestRuns()) {
    records.push({
      id: run.id, kind: "web", label: run.testFile || "Playwright Web 测试",
      engine: `Playwright ${run.playwrightVersion}`, projectId: run.projectId, environmentId: run.environmentId,
      scope: run.projectId ? "project" : "legacy_unscoped", status: run.status,
      startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: duration(run.startedAt, run.finishedAt),
      passed: run.passed, failed: run.failed, skipped: run.skipped,
      summary: `${run.results.length} 个测试结果 · ${run.artifacts.length} 份证据`, module: "ui",
    });
  }
  for (const run of store.listAndroidTestRuns()) {
    records.push({
      id: run.id, kind: "mobile", label: run.testFile || "Android 测试",
      engine: `Appium ${run.appiumVersion}`, projectId: "", environmentId: "", scope: "legacy_unscoped", status: run.status,
      startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: duration(run.startedAt, run.finishedAt),
      passed: run.passed, failed: run.failed, skipped: run.skipped,
      summary: `${run.deviceSerial || "未记录设备"} · ${run.results.length} 个结果`, module: "app",
    });
  }
  for (const run of store.listPerformanceTestRuns()) {
    records.push({
      id: run.id, kind: "performance", label: run.scriptFile || "k6 性能测试",
      engine: `k6 ${run.k6Version}`, projectId: "", environmentId: "", scope: "legacy_unscoped", status: run.status,
      startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: duration(run.startedAt, run.finishedAt),
      passed: run.checksPassed, failed: run.checksFailed, skipped: 0,
      summary: `${run.httpRequests} 个请求 · P95 ${run.durationP95Ms.toFixed(1)} ms`, module: "performance",
    });
  }
  for (const run of store.listSecurityTestRuns()) {
    records.push({
      id: run.id, kind: "security", label: run.targetUrl || "ZAP 安全扫描",
      engine: `ZAP ${run.zapVersion}`, projectId: "", environmentId: "", scope: "legacy_unscoped", status: run.status,
      startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: duration(run.startedAt, run.finishedAt),
      passed: 0, failed: 0, skipped: 0,
      summary: `${run.totalFindings} 个发现 · 高危 ${run.high} · 中危 ${run.medium}`, module: "security",
    });
  }
  return records.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
}

export async function listUnifiedExecutionsAsync(
  store: DomainStore,
  apiV2Store?: ApiAutomationV2PostgresStore,
): Promise<UnifiedExecutionRecord[]> {
  if (!apiV2Store) {
    return listUnifiedExecutions(store);
  }
  const baseRecords = listUnifiedExecutions(store).filter(
    (item) => item.kind !== "api_schema" && item.kind !== "api_scenario",
  );
  const [suiteRuns, scenarioRuns, contractRuns] = await Promise.all([
    apiV2Store.listSuiteRuns(undefined, { limit: 100 }),
    apiV2Store.listRuns(undefined, { limit: 100 }),
    apiV2Store.listContractRuns(undefined, { limit: 100 }),
  ]);

  const v2Records: UnifiedExecutionRecord[] = [
    ...suiteRuns.map((run): UnifiedExecutionRecord => ({
      id: run.id,
      kind: "api_v2_suite",
      label: run.suiteName || `API 套件 ${run.suiteId ?? run.id.slice(0, 8)}`,
      engine: "API v2 套件",
      projectId: run.projectId,
      environmentId: run.environmentId ?? "",
      scope: run.projectId ? "project" : "legacy_unscoped",
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs ?? duration(run.startedAt, run.finishedAt),
      passed: run.passedScenarios,
      failed: run.failedScenarios + run.errorScenarios,
      skipped: 0,
      summary: `${run.runMode === "regression" ? "回归" : "调试"} · ${run.totalScenarios} 个场景`,
      module: "api",
    })),
    ...scenarioRuns.map((run): UnifiedExecutionRecord => ({
      id: run.id,
      kind: "api_v2_scenario",
      label: run.scenarioName || `API 场景 v${run.scenarioVersion}`,
      engine: "API v2 Runner",
      projectId: run.projectId,
      environmentId: run.environmentId ?? "",
      scope: run.projectId ? "project" : "legacy_unscoped",
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs ?? duration(run.startedAt, run.finishedAt),
      passed: run.passedCases,
      failed: run.failedCases,
      skipped: 0,
      summary: `${run.runMode === "regression" ? "回归" : "调试"} · ${run.passedSteps + run.failedSteps} 步 / ${run.totalHttpRequests} 请求`,
      module: "api",
    })),
    ...contractRuns.map((run): UnifiedExecutionRecord => ({
      id: run.id,
      kind: "api_v2_contract",
      label: run.specName ? `${run.specName} (r${run.specRevision})` : `OpenAPI 契约 ${run.specId}`,
      engine: "Schemathesis (API v2)",
      projectId: run.projectId,
      environmentId: run.environmentId ?? "",
      scope: run.projectId ? "project" : "legacy_unscoped",
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs ?? duration(run.startedAt, run.finishedAt),
      passed: run.passedChecks,
      failed: run.failedChecks,
      skipped: 0,
      summary: `${run.runMode === "regression" ? "正式回归" : "探索调试"} · ${run.passedChecks + run.failedChecks} 项契约检查`,
      module: "api",
    })),
  ];

  return [...baseRecords, ...v2Records].sort(
    (left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt),
  );
}
