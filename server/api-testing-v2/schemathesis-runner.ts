import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { validateTargetBaseUrl } from "../openapi.js";
import { SCHEMATHESIS_VERSION } from "../schemathesis.js";
import {
  REDACTED_PLACEHOLDER,
  RuntimeAuthInputSchema,
  isSensitiveKey,
  type RuntimeAuthInput,
} from "./schema.js";
import type {
  ApiAutomationV2PostgresStore,
  ApiV2ContractRunRecord,
} from "./store.js";

const MAX_RUNNER_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_EXAMPLES = 20;
const MIN_MAX_EXAMPLES = 1;
const MAX_MAX_EXAMPLES = 100;

type XmlNode = Record<string, unknown>;

export interface ApiV2ContractRunItem {
  testCaseId: string | null;
  operation: string;
  status: "passed" | "failed" | "error";
  durationMs: number;
  failureType: string;
  checks: string[];
  request: string;
  response: string;
  reproduction: string;
  detail: string;
}

export interface RunSchemathesisV2Input {
  projectId: string;
  specId: string;
  environmentId?: string | null;
  targetBaseUrl: string;
  approvedSuiteId?: string | null;
  runMode?: "debug" | "regression";
  includeOperationIds?: string[];
  includePathRegex?: string;
  operationLinks?: Record<string, string>;
  maxExamples?: number;
  headers?: Array<{ name: string; value: string }>;
  runtimeAuth?: RuntimeAuthInput;
  triggeredBy: string;
  executeImpl?: (
    command: string,
    args: string[],
    cwd: string,
  ) => Promise<{ exitCode: number; output: string }>;
}

/**
 * Unlinked contract runs must always execute as exploratory "debug" runs so
 * OPA release gates cannot mistake unlinked runs for approved regression proof.
 */
export function resolveContractRunModeV2(
  approvedSuiteId?: string | null,
  requestedMode?: "debug" | "regression",
): "debug" | "regression" {
  if (!approvedSuiteId || !approvedSuiteId.trim()) {
    return "debug";
  }
  return requestedMode === "debug" ? "debug" : "regression";
}

function assertValidHeaderEntry(name: string, value: string): { name: string; value: string } {
  const trimmedName = name.trim();
  if (!trimmedName || /[\r\n:]/.test(trimmedName) || /[\r\n]/.test(value)) {
    throw new Error(`Header 名称或值包含非法字符：${name}`);
  }
  return { name: trimmedName, value };
}

function clampMaxExamples(maxExamples?: number): number {
  if (maxExamples === undefined || !Number.isFinite(maxExamples)) {
    return DEFAULT_MAX_EXAMPLES;
  }
  return Math.min(Math.max(MIN_MAX_EXAMPLES, Math.round(maxExamples)), MAX_MAX_EXAMPLES);
}

function buildRuntimeAuthArgsV2(runtimeAuth?: RuntimeAuthInput): string[] {
  if (!runtimeAuth || runtimeAuth.type === "none") {
    return [];
  }
  const parsed = RuntimeAuthInputSchema.parse(runtimeAuth);
  switch (parsed.type) {
    case "none":
      return [];
    case "bearer": {
      const token = parsed.token!.trim();
      if (/[\r\n]/.test(token)) {
        throw new Error("Bearer Token 不能包含换行符");
      }
      return ["--header", `Authorization: Bearer ${token}`];
    }
    case "basic": {
      const username = parsed.username!.trim();
      const password = parsed.password ?? "";
      if (/[\r\n]/.test(username) || /[\r\n]/.test(password)) {
        throw new Error("Basic Auth 凭据不能包含换行符");
      }
      return ["--auth", `${username}:${password}`];
    }
    case "api_key": {
      const valid = assertValidHeaderEntry(parsed.headerName!, parsed.headerValue!.trim());
      return ["--header", `${valid.name}: ${valid.value}`];
    }
    case "custom_headers": {
      const args: string[] = [];
      for (const [key, value] of Object.entries(parsed.headers ?? {})) {
        const valid = assertValidHeaderEntry(key, value);
        args.push("--header", `${valid.name}: ${valid.value}`);
      }
      return args;
    }
  }
}

/**
 * Builds deterministic CLI arguments for `uvx schemathesis@<version> run`.
 */
export function buildSchemathesisArgsV2(params: {
  schemaPath: string;
  junitPath: string;
  targetBaseUrl: string;
  maxExamples: number;
  includeOperationIds?: string[];
  includePathRegex?: string;
  headers?: Array<{ name: string; value: string }>;
  runtimeAuth?: RuntimeAuthInput;
}): string[] {
  const boundedExamples = clampMaxExamples(params.maxExamples);
  const args: string[] = [
    `schemathesis@${SCHEMATHESIS_VERSION}`,
    "run",
    params.schemaPath,
    "--url",
    params.targetBaseUrl,
    "--workers",
    "1",
    "--generation-deterministic",
    "--request-retries",
    "0",
    "--max-examples",
    String(boundedExamples),
    "--report",
    "junit",
    "--report-junit-path",
    params.junitPath,
    "--output-sanitize",
    "true",
    "--no-color",
  ];

  for (const opId of params.includeOperationIds ?? []) {
    const trimmed = opId.trim();
    if (trimmed) {
      args.push("--include-operation-id", trimmed);
    }
  }

  if (params.includePathRegex?.trim()) {
    const regex = params.includePathRegex.trim();
    if (/[\r\n]/.test(regex)) {
      throw new Error("includePathRegex 不能包含换行符");
    }
    args.push("--include-path-regex", regex);
  }

  for (const header of params.headers ?? []) {
    const valid = assertValidHeaderEntry(header.name, header.value);
    args.push("--header", `${valid.name}: ${valid.value}`);
  }

  args.push(...buildRuntimeAuthArgsV2(params.runtimeAuth));
  return args;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectSecretValuesAndHeaderNames(
  runtimeAuth?: RuntimeAuthInput,
  headers?: Array<{ name: string; value: string }>,
): { secretLiterals: string[]; extraSensitiveHeaderNames: Set<string> } {
  const literalSet = new Set<string>();
  const extraSensitiveHeaderNames = new Set<string>();

  const addLiteral = (raw?: string) => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length < 4 || trimmed === REDACTED_PLACEHOLDER) {
      return;
    }
    literalSet.add(trimmed);
  };

  if (runtimeAuth && runtimeAuth.type !== "none") {
    switch (runtimeAuth.type) {
      case "bearer": {
        addLiteral(runtimeAuth.token);
        break;
      }
      case "basic": {
        const username = runtimeAuth.username?.trim() ?? "";
        const password = runtimeAuth.password ?? "";
        if (password) {
          addLiteral(password);
        }
        if (username) {
          if (password) {
            addLiteral(`${username}:${password}`);
            if (runtimeAuth.username && runtimeAuth.username !== username) {
              addLiteral(`${runtimeAuth.username}:${password}`);
            }
          }
          addLiteral(Buffer.from(`${username}:${password}`, "utf8").toString("base64"));
        }
        break;
      }
      case "api_key": {
        if (runtimeAuth.headerName?.trim()) {
          extraSensitiveHeaderNames.add(runtimeAuth.headerName.trim().toLowerCase());
        }
        addLiteral(runtimeAuth.headerValue);
        break;
      }
      case "custom_headers": {
        for (const [key, value] of Object.entries(runtimeAuth.headers ?? {})) {
          const trimmedKey = key.trim();
          const trimmedValue = value.trim();
          if (!trimmedKey) continue;
          extraSensitiveHeaderNames.add(trimmedKey.toLowerCase());
          if (trimmedValue) {
            addLiteral(trimmedValue);
          }
        }
        break;
      }
    }
  }

  for (const header of headers ?? []) {
    const trimmedKey = header.name.trim();
    if (!trimmedKey) continue;
    if (isSensitiveKey(trimmedKey)) {
      extraSensitiveHeaderNames.add(trimmedKey.toLowerCase());
      addLiteral(header.value);
    }
  }

  const secretLiterals = Array.from(literalSet).sort((a, b) => b.length - a.length);
  return { secretLiterals, extraSensitiveHeaderNames };
}

/**
 * Redacts all runtime auth secrets and sensitive header values (including curl
 * `-H` / `--header` / `-u` / `--auth` flags and HTTP header lines) before persistence.
 */
export function redactSchemathesisText(
  text: string,
  runtimeAuth?: RuntimeAuthInput,
  headers?: Array<{ name: string; value: string }>,
): string {
  if (!text) return "";

  const { secretLiterals, extraSensitiveHeaderNames } = collectSecretValuesAndHeaderNames(
    runtimeAuth,
    headers,
  );
  const isSensitiveHeader = (name: string): boolean =>
    isSensitiveKey(name) || extraSensitiveHeaderNames.has(name.trim().toLowerCase());

  let output = text;

  // 1. Redact single-quoted and double-quoted curl -H / --header flags
  output = output.replace(
    /((?:-H|--header)\s+')([^':\r\n]+?)\s*:\s*([^'\r\n]*)'/g,
    (full, prefix: string, headerName: string) =>
      isSensitiveHeader(headerName)
        ? `${prefix}${headerName}: ${REDACTED_PLACEHOLDER}'`
        : full,
  );
  output = output.replace(
    /((?:-H|--header)\s+")([^":\r\n]+?)\s*:\s*([^"\r\n]*)"/g,
    (full, prefix: string, headerName: string) =>
      isSensitiveHeader(headerName)
        ? `${prefix}${headerName}: ${REDACTED_PLACEHOLDER}"`
        : full,
  );

  // 2. Redact curl/CLI --auth, --user, -u credentials
  output = output.replace(/((?:--auth|--user|-u)\s+)'[^'\r\n]*'/g, `$1'${REDACTED_PLACEHOLDER}'`);
  output = output.replace(/((?:--auth|--user|-u)\s+)"[^"\r\n]*"/g, `$1"${REDACTED_PLACEHOLDER}"`);
  output = output.replace(
    /((?:--auth|--user|-u)\s+)([^\s'"\r\n]+)/g,
    `$1${REDACTED_PLACEHOLDER}`,
  );

  // 3. Redact standalone HTTP header lines (Authorization, Cookie, X-Api-Key, custom auth headers)
  output = output.replace(
    /(^|[\r\n])([ \t]*)([A-Za-z0-9-]+)\s*:\s*([^\r\n]+)/g,
    (full, lead: string, indent: string, headerName: string) =>
      isSensitiveHeader(headerName)
        ? `${lead}${indent}${headerName}: ${REDACTED_PLACEHOLDER}`
        : full,
  );

  // 4. Redact inline sensitive header tokens (e.g. "Using header Authorization: Bearer xyz")
  //    without consuming quotes or already-redacted placeholders.
  output = output.replace(
    /\b([A-Za-z0-9-]+)\s*:\s*(?!\*\*\*REDACTED\*\*\*)(?:Bearer\s+[^\s'"]+|Basic\s+[^\s'"]+|[^\s'"]+)/gi,
    (full, headerName: string) =>
      isSensitiveHeader(headerName) ? `${headerName}: ${REDACTED_PLACEHOLDER}` : full,
  );

  // 5. Redact any remaining raw secret values verbatim (longest first)
  for (const secret of secretLiterals) {
    output = output.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED_PLACEHOLDER);
  }

  return output;
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function asString(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function nodeText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const record = value as XmlNode;
    return asString(record["#text"]) || asString(record.message);
  }
  return "";
}

function resolveOperationTestCaseId(
  operation: string,
  classname: string,
  operationIdAttr: string,
  operationLinks?: Record<string, string>,
): string | null {
  if (!operationLinks) return null;
  const candidates = [
    operation,
    operation.trim(),
    operationIdAttr,
    operationIdAttr.trim(),
    classname,
    classname.trim(),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(operationLinks, candidate)) {
      const linked = operationLinks[candidate];
      return linked ? linked : null;
    }
  }
  return null;
}

function extractFailureParts(detail: string): {
  checks: string[];
  request: string;
  response: string;
  reproduction: string;
} {
  const checks = [...detail.matchAll(/^[ \t]*-[ \t]+([^\r\n]+)$/gm)].map((match) =>
    match[1].trim(),
  );
  const responseMatch = detail.match(
    /\[(\d{3})\][ \t]+([^\r\n:]+):?[ \t]*\r?\n(?:[ \t]*\r?\n)?([\s\S]*?)(?=\r?\nReproduce with:|$)/,
  );
  const response = responseMatch
    ? `[${responseMatch[1]}] ${responseMatch[2].trim()}\n${responseMatch[3].trim()}`
    : "";
  const reproduceMatch = detail.match(/Reproduce with:[ \t]*\r?\n(?:[ \t]*\r?\n)?([\s\S]+)$/);
  const reproduction = reproduceMatch?.[1].trim() ?? "";
  const request =
    reproduction
      .split(/\r?\n[ \t]*\r?\n/)
      .find((block) => block.trimStart().startsWith("curl "))
      ?.trim() ?? "";
  return { checks, request, response, reproduction };
}

/**
 * Parses Schemathesis JUnit XML output into ApiV2ContractRunItem records with
 * operation->testCaseId mapping and full credential redaction.
 */
export function parseSchemathesisJUnitV2(
  xml: string,
  operationLinks?: Record<string, string>,
  runtimeAuth?: RuntimeAuthInput,
  headers?: Array<{ name: string; value: string }>,
): { passed: number; failed: number; items: ApiV2ContractRunItem[] } {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseAttributeValue: false,
    trimValues: false,
  });
  const parsed = parser.parse(xml) as XmlNode;
  const suitesRoot = parsed.testsuites as XmlNode | undefined;
  const suites = suitesRoot
    ? asArray(suitesRoot.testsuite as XmlNode | XmlNode[] | undefined)
    : parsed.testsuite
      ? asArray(parsed.testsuite as XmlNode | XmlNode[] | undefined)
      : null;

  if (!suites) {
    throw new Error("Schemathesis JUnit 缺少 testsuites 根节点");
  }

  const items: ApiV2ContractRunItem[] = [];
  const redact = (text: string) => redactSchemathesisText(text, runtimeAuth, headers);

  for (const suite of suites) {
    for (const testCase of asArray(suite.testcase as XmlNode | XmlNode[] | undefined)) {
      const operation = asString(testCase.name);
      const testCaseId = resolveOperationTestCaseId(
        operation,
        asString(testCase.classname),
        asString(testCase.operation_id),
        operationLinks,
      );
      const rawSeconds = Number(asString(testCase.time) || 0);
      const durationMs = Number.isFinite(rawSeconds)
        ? Math.max(0, Math.round(rawSeconds * 1000))
        : 0;

      const failures = asArray(testCase.failure as unknown | unknown[] | undefined);
      const errors = asArray(testCase.error as unknown | unknown[] | undefined);
      const problems = [...failures, ...errors];

      if (problems.length === 0) {
        items.push({
          testCaseId,
          operation,
          status: "passed",
          durationMs,
          failureType: "",
          checks: [],
          request: "",
          response: "",
          reproduction: "",
          detail: "",
        });
        continue;
      }

      for (const problem of problems) {
        const detail = redact(nodeText(problem).trim());
        const parts = extractFailureParts(detail);
        const failureType =
          problem && typeof problem === "object" ? asString((problem as XmlNode).type) : "failure";
        items.push({
          testCaseId,
          operation,
          status: errors.includes(problem) ? "error" : "failed",
          durationMs,
          failureType,
          checks: parts.checks.map(redact),
          request: redact(parts.request),
          response: redact(parts.response),
          reproduction: redact(parts.reproduction),
          detail,
        });
      }
    }
  }

  return {
    passed: items.filter((item) => item.status === "passed").length,
    failed: items.filter((item) => item.status !== "passed").length,
    items,
  };
}

async function executeUvx(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; output: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        NO_PROXY: "127.0.0.1,localhost",
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
      },
    });
    let output = "";
    let outputBytes = 0;
    const collect = (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_RUNNER_OUTPUT_BYTES) {
        child.kill();
        reject(new Error("Schemathesis 输出超过 2 MB，运行已停止"));
        return;
      }
      output += chunk.toString("utf8");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", reject);
    child.on("close", (code) => resolve({ exitCode: code ?? 2, output }));
  });
}

function buildMissingReportErrorRunItem(detail: string): ApiV2ContractRunItem {
  return {
    testCaseId: null,
    operation: "Schemathesis Runner",
    status: "error",
    durationMs: 0,
    failureType: "runner_error",
    checks: [],
    request: "",
    response: "",
    reproduction: "",
    detail,
  };
}

/**
 * Executes Schemathesis against a persisted V2 OpenAPI spec in an isolated
 * temp directory and persists a redacted ApiV2ContractRunRecord to PostgreSQL.
 */
export async function runSchemathesisV2(
  input: RunSchemathesisV2Input,
  store: Pick<ApiAutomationV2PostgresStore, "getSpec" | "saveContractRun">,
): Promise<ApiV2ContractRunRecord> {
  const targetBaseUrl = validateTargetBaseUrl(input.targetBaseUrl);
  const effectiveRunMode = resolveContractRunModeV2(input.approvedSuiteId, input.runMode);
  const normalizedSuiteId = input.approvedSuiteId?.trim() ? input.approvedSuiteId.trim() : null;
  const maxExamples = clampMaxExamples(input.maxExamples);

  if (input.runtimeAuth && input.runtimeAuth.type !== "none") {
    RuntimeAuthInputSchema.parse(input.runtimeAuth);
  }

  const spec = await store.getSpec(input.projectId, input.specId);
  if (!spec) {
    throw new Error(`OpenAPI Spec 不存在：${input.specId}`);
  }
  if (!spec.content.trim()) {
    throw new Error(`OpenAPI Spec 内容为空：${input.specId}`);
  }

  const startedAt = new Date();
  const runDir = path.join(os.tmpdir(), `testmesh-schemathesis-v2-${randomUUID()}`);

  try {
    fs.mkdirSync(runDir, { recursive: true });
    const schemaPath = path.join(runDir, "openapi.yaml");
    const junitPath = path.join(runDir, "junit.xml");
    fs.writeFileSync(schemaPath, spec.content, "utf8");

    const args = buildSchemathesisArgsV2({
      schemaPath,
      junitPath,
      targetBaseUrl,
      maxExamples,
      includeOperationIds: input.includeOperationIds,
      includePathRegex: input.includePathRegex,
      headers: input.headers,
      runtimeAuth: input.runtimeAuth,
    });

    const executor = input.executeImpl ?? executeUvx;
    let execution: { exitCode: number; output: string };
    let executionError = "";

    try {
      execution = await executor("uvx", args, runDir);
    } catch (error) {
      executionError = error instanceof Error ? error.message : String(error);
      execution = { exitCode: 2, output: executionError };
    }

    const redactedOutput = redactSchemathesisText(
      execution.output,
      input.runtimeAuth,
      input.headers,
    );

    if (!fs.existsSync(junitPath)) {
      const finishedAt = new Date();
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
      const missingDetail = executionError
        ? redactSchemathesisText(executionError, input.runtimeAuth, input.headers)
        : "Schemathesis 未生成 JUnit 报告，未启用其他报告格式或 fallback。";

      return await store.saveContractRun({
        projectId: input.projectId,
        specId: spec.id,
        specName: spec.name,
        specRevision: spec.revision,
        approvedSuiteId: normalizedSuiteId,
        environmentId: input.environmentId ?? null,
        runMode: effectiveRunMode,
        targetBaseUrl,
        status: "error",
        passedChecks: 0,
        failedChecks: 1,
        durationMs,
        items: [buildMissingReportErrorRunItem(missingDetail)],
        summary: {
          schemathesisVersion: SCHEMATHESIS_VERSION,
          exitCode: execution.exitCode,
          generatedExamples: 0,
          runnerOutput: redactedOutput,
        },
        error: missingDetail,
        triggeredBy: input.triggeredBy,
        startedAt,
        finishedAt,
      });
    }

    let report: { passed: number; failed: number; items: ApiV2ContractRunItem[] };
    try {
      const xml = fs.readFileSync(junitPath, "utf8");
      report = parseSchemathesisJUnitV2(
        xml,
        input.operationLinks,
        input.runtimeAuth,
        input.headers,
      );
    } catch (error) {
      const finishedAt = new Date();
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
      const parseDetail = redactSchemathesisText(
        error instanceof Error ? error.message : String(error),
        input.runtimeAuth,
        input.headers,
      );
      return await store.saveContractRun({
        projectId: input.projectId,
        specId: spec.id,
        specName: spec.name,
        specRevision: spec.revision,
        approvedSuiteId: normalizedSuiteId,
        environmentId: input.environmentId ?? null,
        runMode: effectiveRunMode,
        targetBaseUrl,
        status: "error",
        passedChecks: 0,
        failedChecks: 1,
        durationMs,
        items: [buildMissingReportErrorRunItem(parseDetail)],
        summary: {
          schemathesisVersion: SCHEMATHESIS_VERSION,
          exitCode: execution.exitCode,
          generatedExamples: 0,
          runnerOutput: redactedOutput,
        },
        error: parseDetail,
        triggeredBy: input.triggeredBy,
        startedAt,
        finishedAt,
      });
    }

    const generatedMatch = execution.output.match(/Test cases:\s*\r?\n\s*(\d+) generated/);
    const generatedExamples = generatedMatch ? Number(generatedMatch[1]) : 0;

    let status: "passed" | "failed" | "error";
    if (execution.exitCode === 0 && report.failed === 0) {
      status = "passed";
    } else if (execution.exitCode === 1 || (execution.exitCode === 0 && report.failed > 0)) {
      status =
        report.items.some((item) => item.status === "error") &&
        report.items.every((item) => item.status !== "failed")
          ? "error"
          : "failed";
    } else {
      status = "error";
    }

    const finishedAt = new Date();
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

    return await store.saveContractRun({
      projectId: input.projectId,
      specId: spec.id,
      specName: spec.name,
      specRevision: spec.revision,
      approvedSuiteId: normalizedSuiteId,
      environmentId: input.environmentId ?? null,
      runMode: effectiveRunMode,
      targetBaseUrl,
      status,
      passedChecks: report.passed,
      failedChecks: report.failed,
      durationMs,
      items: report.items,
      summary: {
        schemathesisVersion: SCHEMATHESIS_VERSION,
        exitCode: execution.exitCode,
        generatedExamples,
        runnerOutput: redactedOutput,
      },
      error: status === "error" ? redactedOutput || "Schemathesis 执行异常" : "",
      triggeredBy: input.triggeredBy,
      startedAt,
      finishedAt,
    });
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}
