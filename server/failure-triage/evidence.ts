import type { DomainStore } from "../store.js";
import type { ApiStepExecutionResultV2 } from "../api-testing-v2/runner.js";
import {
  REDACTED_PLACEHOLDER,
  isSensitiveKey,
  redactHeaders,
  redactSensitiveTextOrJson,
} from "../api-testing-v2/schema.js";
import type {
  ApiV2ContractRunRecord,
  ApiV2RunRecord,
} from "../api-testing-v2/store.js";
import type { FailureDiagnosisContext, FailureDiagnosisRequest, FailureEvidence, FailureRunOption } from "./schema.js";
import type { ApiYamlFailureRun } from "./postgres-store.js";

const MAX_EVIDENCE_CHARS = 16_000;

function bounded(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : JSON.stringify(value, null, 2);
  if (!text) return "（空）";
  return text.length <= MAX_EVIDENCE_CHARS ? text : `${text.slice(0, MAX_EVIDENCE_CHARS)}\n…内容已按证据上限截断`;
}

export function listFailureRuns(store: DomainStore): FailureRunOption[] {
  const schemaRuns = store.listTestRuns()
    .filter((run) => run.status === "failed" || run.status === "error")
    .map((run) => {
      const spec = store.getOpenApiSpec(run.specId);
      return {
        kind: "api_schema" as const,
        id: run.id,
        projectId: spec.projectId,
        environmentId: spec.environmentId,
        label: `Schemathesis · ${spec.name} · ${run.failed} 个失败`,
        status: run.status as "failed" | "error",
        startedAt: run.startedAt,
        failed: run.failed,
      };
    });
  const scenarioRuns = store.listApiScenarioRuns()
    .filter((run) => run.status === "failed" || run.status === "error")
    .map((run) => ({
      kind: "api_scenario" as const,
      id: run.id,
      projectId: run.projectId,
      environmentId: run.environmentId,
      label: `Hurl · ${run.targetBaseUrl} · ${run.failed} 个失败`,
      status: run.status as "failed" | "error",
      startedAt: run.startedAt,
      failed: run.failed,
    }));
  const uiRuns = store.listUiTestRuns()
    .filter((run) => run.status === "failed" || run.status === "error")
    .map((run) => ({
      kind: "ui" as const,
      id: run.id,
      projectId: run.projectId,
      environmentId: run.environmentId,
      label: `Playwright · ${run.testFile} · ${run.failed} 个失败`,
      status: run.status as "failed" | "error",
      startedAt: run.startedAt,
      failed: run.failed,
    }));
  return [...schemaRuns, ...scenarioRuns, ...uiRuns]
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

export function resolveFailureContext(store: DomainStore, input: FailureDiagnosisRequest): FailureDiagnosisContext {
  const selected = listFailureRuns(store).find((run) => run.kind === input.runKind && run.id === input.runId);
  if (!selected) throw new Error("所选 TestRun 不存在、尚未失败或已不在可分析范围内");
  if (input.runKind === "api_schema") {
    const run = store.getTestRun(input.runId);
    const spec = store.getOpenApiSpec(run.specId);
    const failedOperationIds = new Set(run.items.filter((item) => item.status !== "passed").map((item) => item.testCaseId).filter(Boolean));
    return {
      ...input,
      projectId: spec.projectId,
      environmentId: spec.environmentId,
      approvedVersionId: spec.approvedVersionId,
      approvedTestCaseIds: spec.testCases.filter((item) => failedOperationIds.has(item.id)).flatMap((item) => item.approvedTestCaseIds),
    };
  }
  if (input.runKind === "api_scenario") {
    const run = store.getApiScenarioRun(input.runId);
    const suite = store.getApiScenarioSuite(run.suiteId);
    return { ...input, projectId: run.projectId, environmentId: run.environmentId, approvedVersionId: suite.approvedVersionId, approvedTestCaseIds: suite.approvedTestCaseIds };
  }
  const run = store.getUiTestRun(input.runId);
  return { ...input, projectId: run.projectId, environmentId: run.environmentId, approvedVersionId: run.approvedVersionId, approvedTestCaseIds: run.approvedTestCaseIds };
}

export function buildFailureEvidence(store: DomainStore, input: FailureDiagnosisContext): FailureEvidence[] {
  const selected = listFailureRuns(store).find((run) => run.kind === input.runKind && run.id === input.runId);
  if (!selected) throw new Error("所选 TestRun 不存在、尚未失败或已不在可分析范围内");
  const evidence: FailureEvidence[] = [];

  if (input.runKind === "api_schema") appendSchemaRun(store, input.runId, evidence);
  if (input.runKind === "api_scenario") appendScenarioRun(store, input.runId, evidence);
  if (input.runKind === "ui") appendUiRun(store, input.runId, evidence);
  return evidence;
}

function redactTextSecrets(text: string): string {
  let out = redactSensitiveTextOrJson(text);
  // 1. CLI header flags: -H / --header (quoted)
  out = out.replace(
    /((?:^|\s)(?:-H|--header)(?:\s+|=))(['"])([^:'"\r\n]+)(:\s*)([^'"\r\n]*)\2/gi,
    (match, prefix: string, quote: string, headerName: string, colon: string) =>
      isSensitiveKey(headerName)
        ? `${prefix}${quote}${headerName}${colon}${REDACTED_PLACEHOLDER}${quote}`
        : match,
  );
  // 2. CLI credential flags: -u / --user / --auth (quoted & unquoted)
  out = out
    .replace(
      /((?:^|\s)(?:-u|--user|--auth)(?:\s+|=))(['"])([^'"\r\n]+)\2/gi,
      `$1$2${REDACTED_PLACEHOLDER}$2`,
    )
    .replace(
      /((?:^|\s)(?:-u|--user|--auth)(?:\s+|=))(?!['"])([^\s'"\r\n]+)/gi,
      `$1${REDACTED_PLACEHOLDER}`,
    );
  // 3. Standalone Header-Name: value lines (e.g. raw HTTP request/response)
  out = out.replace(
    /^([A-Za-z][A-Za-z0-9_-]*)(:\s*)([^\r\n]+)$/gm,
    (match, headerName: string, colon: string) =>
      isSensitiveKey(headerName) ? `${headerName}${colon}${REDACTED_PLACEHOLDER}` : match,
  );
  // 4. Inline Header-Name: value occurrences in runner logs / error text
  out = out.replace(
    /((?:^|[\r\n\s])([A-Za-z][A-Za-z0-9_-]+):\s+)(?:Bearer\s+|Basic\s+)?[^\r\n'"]+/gi,
    (match, prefix: string, headerName: string) =>
      isSensitiveKey(headerName) ? `${prefix}${REDACTED_PLACEHOLDER}` : match,
  );
  // 5. Standalone Bearer / Basic tokens
  out = out.replace(
    /\b((?:Bearer|Basic)\s+)(?!\*\*\*REDACTED\*\*\*)[^\s'"`,;]+/gi,
    `$1${REDACTED_PLACEHOLDER}`,
  );
  return out;
}

function redactUnknownDeep(value: unknown, seen = new Set<object>()): unknown {
  if (typeof value === "string") {
    return redactTextSecrets(value);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactUnknownDeep(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED_PLACEHOLDER : redactUnknownDeep(child, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function redactAssertionEntries(
  assertions: ApiStepExecutionResultV2["assertions"] | undefined,
): ApiStepExecutionResultV2["assertions"] | undefined {
  if (!assertions) return assertions;
  return assertions.map((asrt) => {
    const sensitiveExpr =
      (asrt.type === "jsonpath" || asrt.type === "header") &&
      typeof asrt.expression === "string" &&
      isSensitiveKey(asrt.expression);
    return {
      ...asrt,
      expected: sensitiveExpr && asrt.expected !== undefined
        ? REDACTED_PLACEHOLDER
        : redactUnknownDeep(asrt.expected),
      actual: sensitiveExpr && asrt.actual !== undefined
        ? REDACTED_PLACEHOLDER
        : redactUnknownDeep(asrt.actual),
      message: sensitiveExpr && asrt.message
        ? `${asrt.type} "${asrt.expression}" assertion failed (${REDACTED_PLACEHOLDER})`
        : typeof asrt.message === "string"
          ? redactTextSecrets(asrt.message)
          : asrt.message,
    };
  });
}

function buildRedactedCurl(step: ApiStepExecutionResultV2, fallbackBaseUrl: string): string {
  const method = (step.method || "GET").toUpperCase();
  const url = redactTextSecrets(step.resolvedUrl || fallbackBaseUrl);
  const parts = [`curl -X ${method}`];
  const safeHeaders = step.requestHeaders ? redactHeaders(step.requestHeaders) : {};
  for (const [key, value] of Object.entries(safeHeaders)) {
    parts.push(`-H ${JSON.stringify(`${key}: ${value}`)}`);
  }
  if (step.requestBody !== undefined && step.requestBody !== null) {
    const safeBody = redactUnknownDeep(step.requestBody);
    const serialized = typeof safeBody === "string" ? safeBody : JSON.stringify(safeBody);
    parts.push(`--data ${JSON.stringify(serialized)}`);
  }
  parts.push(JSON.stringify(url));
  return parts.join(" ");
}

export function buildApiV2ScenarioFailureEvidence(run: ApiV2RunRecord): FailureEvidence[] {
  const evidence: FailureEvidence[] = [
    {
      id: "EVD-RUN-SUMMARY",
      category: "test_run",
      title: "API v2 场景 TestRun 摘要",
      locator: `api_v2_scenario:${run.id}`,
      direct: true,
      content: bounded(
        redactUnknownDeep({
          scenarioId: run.scenarioId,
          lineageId: run.lineageId,
          scenarioVersion: run.scenarioVersion,
          scenarioName: run.scenarioName,
          runMode: run.runMode,
          targetBaseUrl: run.targetBaseUrl,
          status: run.status,
          passedCases: run.passedCases,
          failedCases: run.failedCases,
          passedSteps: run.passedSteps,
          failedSteps: run.failedSteps,
          totalHttpRequests: run.totalHttpRequests,
          durationMs: run.durationMs,
          error: run.error,
          dataCases: run.dataCases,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        }),
      ),
    },
  ];
  const failedItems: ApiStepExecutionResultV2[] = [];
  const firstFailIndexByCase = new Map<string, number>();
  let firstOverallFailIndex = Number.POSITIVE_INFINITY;
  run.items.forEach((item, idx) => {
    if (item.status === "failed" || item.status === "error") {
      failedItems.push(item);
      if (idx < firstOverallFailIndex) firstOverallFailIndex = idx;
      const caseKey = item.dataCaseName ?? "";
      if (!firstFailIndexByCase.has(caseKey)) {
        firstFailIndexByCase.set(caseKey, idx);
      }
    }
  });

  // Include shared __before_all__ setup steps and strictly preceding passed steps per failing data case (capped at 8/case & 20 total)
  const MAX_CTX_PER_CASE = 8;
  const MAX_CTX_TOTAL = 20;
  const ctxCountByCase = new Map<string, number>();
  const contextItems: ApiStepExecutionResultV2[] = [];
  for (let idx = 0; idx < run.items.length && contextItems.length < MAX_CTX_TOTAL; idx += 1) {
    const item = run.items[idx];
    if (item.status !== "passed") continue;
    const caseKey = item.dataCaseName ?? "";
    const isSharedSetup = caseKey === "__before_all__" || caseKey === "";
    if (isSharedSetup) {
      if (idx >= firstOverallFailIndex && caseKey !== "__before_all__") continue;
    } else {
      const failIdx = firstFailIndexByCase.get(caseKey);
      if (failIdx === undefined || idx >= failIdx) continue;
    }
    const used = ctxCountByCase.get(caseKey) ?? 0;
    if (used >= MAX_CTX_PER_CASE) continue;
    ctxCountByCase.set(caseKey, used + 1);
    contextItems.push(item);
  }

  contextItems.forEach((step, index) => {
    evidence.push({
      id: `EVD-API-V2-CTX-STEP-${index + 1}`,
      category: "test_run",
      title: `${step.stepName} 前置通过上下文`,
      locator: `api_v2_scenario:${run.id}:ctx_step:${index + 1}`,
      direct: true,
      content: bounded(
        redactUnknownDeep({
          stepName: step.stepName,
          kind: step.kind,
          dataCaseName: step.dataCaseName,
          method: step.method,
          resolvedUrl: step.resolvedUrl,
          requestHeaders: step.requestHeaders ? redactHeaders(step.requestHeaders) : undefined,
          requestBody: step.requestBody,
          statusCode: step.statusCode,
          responseBodyPreview: step.responseBodyPreview,
          durationMs: step.durationMs,
          status: step.status,
          assertions: redactAssertionEntries(step.assertions),
          captures: step.captures,
        }),
      ),
    });
  });

  failedItems
    .slice(0, 50)
    .forEach((step, index) => {
      evidence.push({
        id: `EVD-API-V2-STEP-${index + 1}`,
        category: "assertion",
        title: `${step.stepName} 执行失败`,
        locator: `api_v2_scenario:${run.id}:step:${index + 1}`,
        direct: true,
        content: bounded(
          redactUnknownDeep({
            stepName: step.stepName,
            kind: step.kind,
            dataCaseName: step.dataCaseName,
            method: step.method,
            resolvedUrl: step.resolvedUrl,
            requestHeaders: step.requestHeaders ? redactHeaders(step.requestHeaders) : undefined,
            requestBody: step.requestBody,
            statusCode: step.statusCode,
            responseHeaders: step.responseHeaders ? redactHeaders(step.responseHeaders) : undefined,
            responseBodyPreview: step.responseBodyPreview,
            durationMs: step.durationMs,
            status: step.status,
            error: step.error,
            assertions: redactAssertionEntries(step.assertions),
            captures: step.captures,
            curl: step.kind === "request" ? buildRedactedCurl(step, run.targetBaseUrl) : undefined,
          }),
        ),
      });
    });
  return evidence;
}

export function buildApiV2ContractFailureEvidence(run: ApiV2ContractRunRecord): FailureEvidence[] {
  const evidence: FailureEvidence[] = [
    {
      id: "EVD-RUN-SUMMARY",
      category: "test_run",
      title: "API v2 契约 TestRun 摘要",
      locator: `api_v2_contract:${run.id}`,
      direct: true,
      content: bounded(
        redactUnknownDeep({
          specId: run.specId,
          specName: run.specName,
          specRevision: run.specRevision,
          runMode: run.runMode,
          targetBaseUrl: run.targetBaseUrl,
          status: run.status,
          passedChecks: run.passedChecks,
          failedChecks: run.failedChecks,
          durationMs: run.durationMs,
          error: run.error,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        }),
      ),
    },
  ];
  run.items
    .filter((item) => item.status !== "passed")
    .slice(0, 50)
    .forEach((item, index) => {
      evidence.push({
        id: `EVD-API-V2-CONTRACT-${index + 1}`,
        category: "assertion",
        title: `${item.operation} 契约校验失败`,
        locator: `api_v2_contract:${run.id}:item:${index + 1}`,
        direct: true,
        content: bounded(
          redactUnknownDeep({
            testCaseId: item.testCaseId,
            operation: item.operation,
            method: item.method,
            path: item.path,
            status: item.status,
            durationMs: item.durationMs,
            failureType: item.failureType,
            checks: item.checks,
            request: item.request,
            response: item.response,
            reproduction: item.reproduction,
            detail: item.detail,
          }),
        ),
      });
    });
  const rawRunnerOutput =
    typeof run.summary?.runnerOutput === "string"
      ? run.summary.runnerOutput
      : typeof run.summary?.runner_output === "string"
        ? run.summary.runner_output
        : "";
  if (rawRunnerOutput.trim()) {
    evidence.push({
      id: "EVD-RUNNER",
      category: "runner",
      title: "Schemathesis (API v2) Runner 输出",
      locator: `api_v2_contract:${run.id}:runner`,
      direct: false,
      content: bounded(redactTextSecrets(rawRunnerOutput)),
    });
  }
  return evidence;
}

export function buildApiYamlFailureEvidence(run: ApiYamlFailureRun): FailureEvidence[] {
  const evidence: FailureEvidence[] = [{
    id: "EVD-RUN-SUMMARY", category: "test_run", title: "FastAPI YAML TestRun 摘要",
    locator: `fastapi_yaml:${run.id}`, direct: true,
    content: bounded({ scenarioId: run.scenarioId, scenarioName: run.scenarioName, status: run.status,
      passed: run.passed, failed: run.failed, dataCases: run.dataCases, startedAt: run.startedAt, finishedAt: run.finishedAt }),
  }];
  run.items.filter((item) => item.status !== "passed").slice(0, 50).forEach((item, index) => evidence.push({
    id: `EVD-FASTAPI-YAML-${index + 1}`, category: "assertion",
    title: `${String(item.name ?? "YAML步骤")} 执行失败`,
    locator: `fastapi_yaml:${run.id}:item:${index + 1}`, direct: true,
    content: bounded(item),
  }));
  return evidence;
}

function appendSchemaRun(store: DomainStore, runId: string, evidence: FailureEvidence[]): void {
  const run = store.getTestRun(runId);
  evidence.push({
    id: "EVD-RUN-SUMMARY", category: "test_run", title: "Schemathesis TestRun 摘要",
    locator: `api_schema:${run.id}`, direct: true,
    content: bounded({ status: run.status, targetBaseUrl: run.targetBaseUrl, passed: run.passed, failed: run.failed, exitCode: run.exitCode, startedAt: run.startedAt, finishedAt: run.finishedAt }),
  });
  run.items.filter((item) => item.status !== "passed").slice(0, 20).forEach((item, index) => {
    evidence.push({
      id: `EVD-HTTP-${index + 1}`, category: "assertion", title: `${item.operation} 失败断言、请求与响应`,
      locator: `api_schema:${run.id}:item:${item.id}`, direct: true,
      content: bounded({ failureType: item.failureType, checks: item.checks, request: item.request, response: item.response, reproduction: item.reproduction, detail: item.detail }),
    });
  });
  if (run.runnerOutput.trim()) evidence.push({
    id: "EVD-RUNNER", category: "runner", title: "Schemathesis Runner 输出",
    locator: `api_schema:${run.id}:runner`, direct: false, content: bounded(run.runnerOutput),
  });
}

function appendScenarioRun(store: DomainStore, runId: string, evidence: FailureEvidence[]): void {
  const run = store.getApiScenarioRun(runId);
  evidence.push({
    id: "EVD-RUN-SUMMARY", category: "test_run", title: "Hurl TestRun 摘要",
    locator: `api_scenario:${run.id}`, direct: true,
    content: bounded({ status: run.status, targetBaseUrl: run.targetBaseUrl, passed: run.passed, failed: run.failed, exitCode: run.exitCode, startedAt: run.startedAt, finishedAt: run.finishedAt }),
  });
  run.items.filter((item) => item.status !== "passed").slice(0, 20).forEach((item, index) => evidence.push({
    id: `EVD-SCENARIO-${index + 1}`, category: "assertion", title: `${item.name} 业务断言失败`,
    locator: `api_scenario:${run.id}:item:${item.id}`, direct: true, content: bounded(item),
  }));
  if (run.runnerOutput.trim()) evidence.push({
    id: "EVD-RUNNER", category: "runner", title: "Hurl Runner 输出",
    locator: `api_scenario:${run.id}:runner`, direct: false, content: bounded(run.runnerOutput),
  });
}

function appendUiRun(store: DomainStore, runId: string, evidence: FailureEvidence[]): void {
  const run = store.getUiTestRun(runId);
  evidence.push({
    id: "EVD-RUN-SUMMARY", category: "test_run", title: "Playwright TestRun 摘要",
    locator: `ui:${run.id}`, direct: true,
    content: bounded({ status: run.status, targetBaseUrl: run.targetBaseUrl, repoPath: run.repoPath, testFile: run.testFile, passed: run.passed, failed: run.failed, skipped: run.skipped, exitCode: run.exitCode, error: run.error, startedAt: run.startedAt, finishedAt: run.finishedAt }),
  });
  run.results.filter((item) => item.status !== "passed").slice(0, 20).forEach((item, index) => evidence.push({
    id: `EVD-UI-${index + 1}`, category: "runner", title: `${item.title} UI 执行失败`,
    locator: `ui:${run.id}:result:${item.id}`, direct: true, content: bounded(item),
  }));
  run.artifacts.forEach((item, index) => evidence.push({
    id: `EVD-ARTIFACT-${index + 1}`, category: "artifact", title: `Playwright Trace：${item.name}`,
    locator: `/api/ui-automation/runs/${run.id}/artifacts/${item.id}`, direct: false,
    content: "平台已保存 Playwright Trace ZIP；FT01-A 仅登记附件，FT01-B 将通过成熟 Trace 工具读取其中证据。",
  }));
  if (run.runnerOutput.trim()) evidence.push({
    id: "EVD-RUNNER", category: "runner", title: "Playwright Runner 输出",
    locator: `ui:${run.id}:runner`, direct: false, content: bounded(run.runnerOutput),
  });
}
