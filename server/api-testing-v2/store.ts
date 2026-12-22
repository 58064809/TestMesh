import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  matchEndpointPathTemplate,
  type ParsedOpenApiParameterV2,
  type ParsedOpenApiSpecV2,
} from "./openapi-parser.js";
import type {
  ApiDataCaseResultV2,
  ApiScenarioRunExecutionResult,
  ApiStepExecutionResultV2,
} from "./runner.js";
import {
  ApiDatasetInputSchema,
  ApiEndpointInputSchema,
  ApiScenarioDocumentV2Schema,
  assertNoHardcodedSensitiveLiterals,
  assertNoSensitiveKeys,
  computeContentSha256,
  extractScenarioReferences,
  parseScenarioYamlV2,
  serializeScenarioYamlV2,
  type ApiAssetKind,
  type ApiDatasetInput,
  type ApiDatasetRowV2,
  type ApiEndpointInput,
  type ApiHttpMethod,
  type ApiRunMode,
  type ApiScenarioDocumentV2,
  type ApiScenarioStatus,
  type ApiStepV2,
} from "./schema.js";

const VALID_SCHEMA_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ORPHAN_JOB_RESTART_ERROR = "服务重启导致后台任务中断，请重新发起";
const DUPLICATE_DRAFT_CONFLICT_MESSAGE = "该谱系已存在草稿版本，请先编辑或删除现有草稿";

export class ApiV2StoreError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ApiV2StoreError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type ApiV2SpecSourceKind = "knowledge_binding" | "upload" | "url";
export type ApiV2ScenarioOrigin = "ai_generated" | "manual";
export type ApiV2JobStatus = "pending" | "running" | "completed" | "failed";
export type ApiV2JobKind =
  | "discover_endpoints"
  | "generate_scenarios"
  | "generate_datasets"
  | "suite_run"
  | "schemathesis";

export interface ApiV2SpecRecord {
  id: string;
  projectId: string;
  name: string;
  version: string;
  openapiVersion: string;
  revision: number;
  sourceKind: ApiV2SpecSourceKind;
  knowledgeDocumentId: string | null;
  sourceUrl: string | null;
  filename: string;
  content: string;
  contentSha256: string;
  operationCount: number;
  createdBy: string;
  createdAt: string;
}

export interface ApiV2EndpointRecord {
  id: string;
  projectId: string;
  specId: string | null;
  sourceKind: "openapi" | "ai_discovered" | "manual";
  anchored: boolean;
  module: string;
  name: string;
  operationId: string | null;
  method: ApiHttpMethod;
  path: string;
  summary: string;
  parameters: ParsedOpenApiParameterV2[];
  requestSchema: Record<string, unknown> | null;
  responseSchemas: Record<string, Record<string, unknown>>;
  defaultHeaders: Record<string, string>;
  defaultQuery: Record<string, string>;
  defaultBody: unknown;
  deprecated: boolean;
  contentSha256: string;
  referencingScenarioCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiV2DatasetColumn {
  name: string;
  description?: string;
}

export interface ApiV2DatasetRecord {
  id: string;
  projectId: string;
  name: string;
  module: string;
  description: string;
  columns: ApiV2DatasetColumn[];
  rows: ApiDatasetRowV2[];
  contentSha256: string;
  referencingScenarioCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiV2ChangedRef {
  kind: "endpoint" | "dataset" | "component";
  id: string;
  name: string;
  reason: "modified" | "deleted" | "superseded";
}

export interface ApiV2ReferencingScenarioSummary {
  id: string;
  lineageId: string;
  version: number;
  name: string;
  status: ApiScenarioStatus;
  assetKind: ApiAssetKind;
}

export interface ApiV2ScenarioRecord {
  id: string;
  projectId: string;
  lineageId: string;
  version: number;
  assetKind: ApiAssetKind;
  status: ApiScenarioStatus;
  approvedSuiteId: string | null;
  approvedTestCaseIds: string[];
  primaryTestCaseId: string | null;
  module: string;
  name: string;
  description: string;
  origin: ApiV2ScenarioOrigin;
  document: ApiScenarioDocumentV2;
  yamlContent: string;
  contentSha256: string;
  referencedEndpointIds: string[];
  referencedDatasetIds: string[];
  referencedComponentLineageIds: string[];
  unanchoredPaths: string[];
  boundRefsSha: Record<string, string>;
  upstreamChanged: boolean;
  changedRefs: ApiV2ChangedRef[];
  traceProvider: string;
  traceProjectName: string;
  traceId: string;
  promptVersion: string;
  promptSha256: string;
  approvedBy: string;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiV2SuiteRecord {
  id: string;
  projectId: string;
  name: string;
  description: string;
  approvedSuiteId: string | null;
  scenarioLineageIds: string[];
  beforeAllComponentRefs: string[];
  afterAllComponentRefs: string[];
  environmentId: string | null;
  stopOnFailure: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiV2SuiteRunRecord {
  id: string;
  projectId: string;
  suiteId: string | null;
  suiteName: string;
  approvedSuiteId: string | null;
  environmentId: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  status: "running" | "passed" | "failed" | "error";
  totalScenarios: number;
  passedScenarios: number;
  failedScenarios: number;
  errorScenarios: number;
  durationMs: number;
  beforeAllItems: ApiStepExecutionResultV2[];
  afterAllItems: ApiStepExecutionResultV2[];
  error: string;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface ApiV2RunRecord {
  id: string;
  projectId: string;
  scenarioId: string;
  lineageId: string;
  scenarioVersion: number;
  scenarioName: string;
  suiteRunId: string | null;
  environmentId: string | null;
  approvedSuiteId: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  status: "passed" | "failed" | "error";
  passedCases: number;
  failedCases: number;
  passedSteps: number;
  failedSteps: number;
  totalHttpRequests: number;
  durationMs: number;
  items: ApiStepExecutionResultV2[];
  dataCases: ApiDataCaseResultV2[];
  finalVariables: Record<string, unknown>;
  error: string;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string;
  createdAt: string;
}

export interface ApiV2ContractRunItem {
  testCaseId?: string | null;
  operation: string;
  method?: string;
  path?: string;
  status: "passed" | "failed" | "error";
  durationMs: number;
  failureType?: string;
  checks?: string[];
  request?: string;
  response?: string;
  reproduction?: string;
  detail?: string;
}

export interface ApiV2ContractRunRecord {
  id: string;
  projectId: string;
  specId: string;
  specName: string;
  specRevision: number;
  approvedSuiteId: string | null;
  environmentId: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  status: "passed" | "failed" | "error";
  passedChecks: number;
  failedChecks: number;
  durationMs: number;
  items: ApiV2ContractRunItem[];
  summary: Record<string, unknown>;
  error: string;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string;
  createdAt: string;
}

export interface ApiV2JobRecord {
  id: string;
  projectId: string;
  kind: string;
  status: ApiV2JobStatus;
  stage: string;
  stageDetail: string;
  progress: number;
  metadata: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface ImportOpenApiSpecInput {
  projectId: string;
  sourceKind: ApiV2SpecSourceKind;
  knowledgeDocumentId?: string | null;
  sourceUrl?: string | null;
  filename?: string;
  content: string;
  parsed: ParsedOpenApiSpecV2;
  createdBy: string;
}

export interface CreateScenarioDraftInput {
  projectId: string;
  assetKind?: ApiAssetKind;
  approvedSuiteId?: string | null;
  approvedTestCaseIds?: string[];
  module?: string;
  name: string;
  description?: string;
  origin: ApiV2ScenarioOrigin;
  document: ApiScenarioDocumentV2;
  yamlContent?: string;
  unanchoredPaths?: string[];
  trace?: {
    provider?: string;
    projectName?: string;
    traceId?: string;
  };
  promptVersion?: string;
  promptSha256?: string;
  createdBy: string;
}

export interface UpdateScenarioDraftPatch {
  name?: string;
  description?: string;
  module?: string;
  document?: ApiScenarioDocumentV2;
  yamlContent?: string;
  approvedSuiteId?: string | null;
  approvedTestCaseIds?: string[];
  unanchoredPaths?: string[];
}

export interface CreateSuiteInput {
  projectId: string;
  name: string;
  description?: string;
  approvedSuiteId?: string | null;
  scenarioLineageIds?: string[];
  beforeAllComponentRefs?: string[];
  afterAllComponentRefs?: string[];
  environmentId?: string | null;
  stopOnFailure?: boolean;
  createdBy: string;
}

export interface UpdateSuitePatch {
  name?: string;
  description?: string;
  approvedSuiteId?: string | null;
  scenarioLineageIds?: string[];
  beforeAllComponentRefs?: string[];
  afterAllComponentRefs?: string[];
  environmentId?: string | null;
  stopOnFailure?: boolean;
}

export interface CreateSuiteRunInput {
  projectId: string;
  suiteId?: string | null;
  suiteName: string;
  approvedSuiteId?: string | null;
  environmentId?: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  totalScenarios?: number;
  triggeredBy: string;
  startedAt?: string | Date;
}

export interface FinishSuiteRunPatch {
  status: "passed" | "failed" | "error";
  totalScenarios?: number;
  passedScenarios: number;
  failedScenarios: number;
  errorScenarios?: number;
  durationMs: number;
  beforeAllItems?: ApiStepExecutionResultV2[];
  afterAllItems?: ApiStepExecutionResultV2[];
  error?: string;
  finishedAt?: string | Date;
}

export interface SaveRunInput {
  projectId: string;
  scenarioId: string;
  lineageId: string;
  scenarioVersion: number;
  scenarioName: string;
  suiteRunId?: string | null;
  environmentId?: string | null;
  approvedSuiteId?: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  triggeredBy: string;
  result: ApiScenarioRunExecutionResult;
  startedAt: string | Date;
  finishedAt: string | Date;
}

export interface SaveContractRunInput {
  projectId: string;
  specId: string;
  specName: string;
  specRevision: number;
  approvedSuiteId?: string | null;
  environmentId?: string | null;
  runMode: ApiRunMode;
  targetBaseUrl: string;
  status: "passed" | "failed" | "error";
  passedChecks: number;
  failedChecks: number;
  durationMs: number;
  items: ApiV2ContractRunItem[];
  summary?: Record<string, unknown>;
  error?: string;
  triggeredBy: string;
  startedAt: string | Date;
  finishedAt: string | Date;
}

export interface CreateJobInput {
  projectId: string;
  kind: string;
  status?: "pending" | "running";
  stage?: string;
  stageDetail?: string;
  progress?: number;
  metadata?: Record<string, unknown>;
  createdBy: string;
}

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

interface ResolvedScenarioRefs {
  referencedEndpointIds: string[];
  referencedDatasetIds: string[];
  referencedComponentLineageIds: string[];
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function toOptionalIsoString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIsoString(value);
}

function toInputTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function asUnknownRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function isPgUniqueViolation(error: unknown, constraintName?: string): boolean {
  if (!error || typeof error !== "object") return false;
  const pgErr = error as { code?: string; constraint?: string };
  if (pgErr.code !== "23505") return false;
  if (constraintName && pgErr.constraint !== constraintName) return false;
  return true;
}

function computeEndpointSha256(fields: {
  method: ApiHttpMethod;
  path: string;
  name: string;
  module: string;
  operationId: string | null;
  summary: string;
  parameters: ParsedOpenApiParameterV2[];
  requestSchema: Record<string, unknown> | null;
  responseSchemas: Record<string, Record<string, unknown>>;
  defaultHeaders: Record<string, string>;
  defaultQuery: Record<string, string>;
  defaultBody: unknown;
  deprecated: boolean;
}): string {
  return computeContentSha256(fields);
}

function computeDatasetSha256(fields: {
  name: string;
  module: string;
  description: string;
  columns: ApiV2DatasetColumn[];
  rows: ApiDatasetRowV2[];
}): string {
  return computeContentSha256(fields);
}

function validateDatasetNoSecrets(datasetName: string, rows: ApiDatasetRowV2[]): void {
  for (const row of rows) {
    assertNoSensitiveKeys(row.variables, `数据集 "${datasetName}" 行 "${row.name}"`);
  }
}

function validateEndpointDefaultsNoSecrets(
  endpointName: string,
  defaultHeaders?: Record<string, string>,
  defaultQuery?: Record<string, string>,
  defaultBody?: unknown,
): void {
  if (defaultHeaders && Object.keys(defaultHeaders).length > 0) {
    assertNoSensitiveKeys(defaultHeaders, `接口 "${endpointName}" 默认请求头`);
  }
  if (defaultQuery && Object.keys(defaultQuery).length > 0) {
    assertNoSensitiveKeys(defaultQuery, `接口 "${endpointName}" 默认查询参数`);
  }
  if (defaultBody !== undefined && defaultBody !== null && typeof defaultBody === "object") {
    assertNoHardcodedSensitiveLiterals(defaultBody, `接口 "${endpointName}" 默认请求体`);
  }
}

function collectInlineRequestPairs(steps: readonly ApiStepV2[]): Array<{ method: string; path: string }> {
  const pairs: Array<{ method: string; path: string }> = [];
  const visit = (list: readonly ApiStepV2[]): void => {
    for (const step of list) {
      if (step.kind === "request") {
        if (!step.endpoint_id && !step.endpoint_ref && step.request?.method && step.request?.path) {
          pairs.push({
            method: step.request.method.toUpperCase(),
            path: step.request.path.trim(),
          });
        }
      } else if (step.kind === "if") {
        visit(step.then);
        if (step.else) visit(step.else);
      } else if (step.kind === "foreach") {
        visit(step.steps);
      }
    }
  };
  visit(steps);
  return pairs;
}

function normalizeScenarioDocumentAndYaml(
  document?: ApiScenarioDocumentV2,
  yamlContent?: string,
): { document: ApiScenarioDocumentV2; yamlContent: string; contentSha256: string } {
  let validatedDoc: ApiScenarioDocumentV2;
  let finalYaml: string;

  if (document) {
    validatedDoc = ApiScenarioDocumentV2Schema.parse(document);
    if (yamlContent !== undefined) {
      parseScenarioYamlV2(yamlContent);
      finalYaml = yamlContent;
    } else {
      finalYaml = serializeScenarioYamlV2(validatedDoc);
    }
  } else if (yamlContent !== undefined) {
    validatedDoc = parseScenarioYamlV2(yamlContent);
    finalYaml = yamlContent;
  } else {
    throw new ApiV2StoreError(400, "INVALID_INPUT", "必须提供场景 document 或 yamlContent");
  }

  const contentSha256 = computeContentSha256(validatedDoc);
  return { document: validatedDoc, yamlContent: finalYaml, contentSha256 };
}

export class ApiAutomationV2PostgresStore {
  private readonly pool: pg.Pool;
  private readonly schema: string;

  constructor(pool: pg.Pool, schema = "testmesh_business") {
    if (!VALID_SCHEMA_IDENTIFIER.test(schema)) {
      throw new ApiV2StoreError(
        400,
        "INVALID_SCHEMA",
        `PostgreSQL Schema 名称不合法：${schema}`,
      );
    }
    this.pool = pool;
    this.schema = schema;
  }

  private async withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async setup(): Promise<void> {
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema};`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_specs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        openapi_version TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('knowledge_binding', 'upload', 'url')),
        knowledge_document_id TEXT,
        source_url TEXT,
        filename TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        operation_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, name, revision)
      );
      CREATE INDEX IF NOT EXISTS api_v2_specs_project_idx
        ON ${this.schema}.api_v2_specs (project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_endpoints (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        spec_id TEXT REFERENCES ${this.schema}.api_v2_specs(id) ON DELETE SET NULL,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('openapi', 'ai_discovered', 'manual')),
        anchored BOOLEAN NOT NULL DEFAULT FALSE,
        module TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        operation_id TEXT,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        parameters_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        request_schema_json JSONB,
        response_schemas_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        default_headers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        default_query_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        default_body_json JSONB,
        deprecated BOOLEAN NOT NULL DEFAULT FALSE,
        content_sha256 TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, method, path)
      );
      CREATE INDEX IF NOT EXISTS api_v2_endpoints_project_idx
        ON ${this.schema}.api_v2_endpoints (project_id, module, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_datasets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        module TEXT NOT NULL DEFAULT 'default',
        description TEXT NOT NULL DEFAULT '',
        columns_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        rows_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        content_sha256 TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, name)
      );
      CREATE INDEX IF NOT EXISTS api_v2_datasets_project_idx
        ON ${this.schema}.api_v2_datasets (project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_scenarios (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        lineage_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        asset_kind TEXT NOT NULL DEFAULT 'testcase' CHECK (asset_kind IN ('testcase', 'component')),
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'superseded')),
        approved_suite_id TEXT,
        approved_test_case_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        primary_test_case_id TEXT,
        module TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL CHECK (origin IN ('ai_generated', 'manual')),
        document_json JSONB NOT NULL,
        yaml_content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        referenced_endpoint_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        referenced_dataset_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        referenced_component_lineage_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        unanchored_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        bound_refs_sha_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        trace_provider TEXT NOT NULL DEFAULT '',
        trace_project_name TEXT NOT NULL DEFAULT '',
        trace_id TEXT NOT NULL DEFAULT '',
        prompt_version TEXT NOT NULL DEFAULT '',
        prompt_sha256 TEXT NOT NULL DEFAULT '',
        approved_by TEXT NOT NULL DEFAULT '',
        approved_at TIMESTAMPTZ,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (lineage_id, version)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS api_v2_scenarios_one_draft_per_lineage_uq
        ON ${this.schema}.api_v2_scenarios (lineage_id)
        WHERE status = 'draft';
      CREATE UNIQUE INDEX IF NOT EXISTS api_v2_scenarios_one_approved_per_lineage_uq
        ON ${this.schema}.api_v2_scenarios (lineage_id)
        WHERE status = 'approved';
      CREATE INDEX IF NOT EXISTS api_v2_scenarios_project_idx
        ON ${this.schema}.api_v2_scenarios (project_id, asset_kind, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS api_v2_scenarios_suite_idx
        ON ${this.schema}.api_v2_scenarios (project_id, approved_suite_id, status);
      CREATE INDEX IF NOT EXISTS api_v2_scenarios_lineage_idx
        ON ${this.schema}.api_v2_scenarios (project_id, lineage_id, version DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_suites (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        approved_suite_id TEXT,
        scenario_lineage_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        before_all_component_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        after_all_component_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        environment_id TEXT,
        stop_on_failure BOOLEAN NOT NULL DEFAULT FALSE,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS api_v2_suites_project_idx
        ON ${this.schema}.api_v2_suites (project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_suite_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        suite_id TEXT REFERENCES ${this.schema}.api_v2_suites(id) ON DELETE SET NULL,
        suite_name TEXT NOT NULL DEFAULT '',
        approved_suite_id TEXT,
        environment_id TEXT,
        run_mode TEXT NOT NULL CHECK (run_mode IN ('debug', 'regression')),
        target_base_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed', 'error')),
        total_scenarios INTEGER NOT NULL DEFAULT 0,
        passed_scenarios INTEGER NOT NULL DEFAULT 0,
        failed_scenarios INTEGER NOT NULL DEFAULT 0,
        error_scenarios INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        before_all_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        after_all_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        error_message TEXT NOT NULL DEFAULT '',
        triggered_by TEXT NOT NULL DEFAULT '',
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS api_v2_suite_runs_project_idx
        ON ${this.schema}.api_v2_suite_runs (project_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        lineage_id TEXT NOT NULL,
        scenario_version INTEGER NOT NULL DEFAULT 1,
        scenario_name TEXT NOT NULL DEFAULT '',
        suite_run_id TEXT REFERENCES ${this.schema}.api_v2_suite_runs(id) ON DELETE SET NULL,
        environment_id TEXT,
        approved_suite_id TEXT,
        run_mode TEXT NOT NULL CHECK (run_mode IN ('debug', 'regression')),
        target_base_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'error')),
        passed_cases INTEGER NOT NULL DEFAULT 0,
        failed_cases INTEGER NOT NULL DEFAULT 0,
        passed_steps INTEGER NOT NULL DEFAULT 0,
        failed_steps INTEGER NOT NULL DEFAULT 0,
        total_http_requests INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        data_cases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        final_variables_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        error_message TEXT NOT NULL DEFAULT '',
        triggered_by TEXT NOT NULL DEFAULT '',
        started_at TIMESTAMPTZ NOT NULL,
        finished_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS api_v2_runs_project_idx
        ON ${this.schema}.api_v2_runs (project_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS api_v2_runs_opa_idx
        ON ${this.schema}.api_v2_runs (project_id, approved_suite_id, run_mode, lineage_id, finished_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_contract_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        spec_id TEXT NOT NULL,
        spec_name TEXT NOT NULL DEFAULT '',
        spec_revision INTEGER NOT NULL DEFAULT 1,
        approved_suite_id TEXT,
        environment_id TEXT,
        run_mode TEXT NOT NULL CHECK (run_mode IN ('debug', 'regression')),
        target_base_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'error')),
        passed_checks INTEGER NOT NULL DEFAULT 0,
        failed_checks INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        error_message TEXT NOT NULL DEFAULT '',
        triggered_by TEXT NOT NULL DEFAULT '',
        started_at TIMESTAMPTZ NOT NULL,
        finished_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS api_v2_contract_runs_project_idx
        ON ${this.schema}.api_v2_contract_runs (project_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS api_v2_contract_runs_opa_idx
        ON ${this.schema}.api_v2_contract_runs (project_id, approved_suite_id, run_mode, spec_id, finished_at DESC);

      CREATE TABLE IF NOT EXISTS ${this.schema}.api_v2_jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
        stage TEXT NOT NULL DEFAULT '',
        stage_detail TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        result_json JSONB,
        error TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS api_v2_jobs_project_idx
        ON ${this.schema}.api_v2_jobs (project_id, created_at DESC);

      UPDATE ${this.schema}.api_v2_jobs
      SET status = 'failed',
          error = '${ORPHAN_JOB_RESTART_ERROR}',
          updated_at = NOW(),
          finished_at = NOW()
      WHERE status IN ('running', 'pending');
    `);
  }

  // ==========================================================================
  // Row Parsers
  // ==========================================================================

  private parseSpecRow(row: Record<string, unknown>): ApiV2SpecRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      version: String(row.version ?? ""),
      openapiVersion: String(row.openapi_version ?? ""),
      revision: Number(row.revision ?? 1),
      sourceKind: row.source_kind as ApiV2SpecSourceKind,
      knowledgeDocumentId: row.knowledge_document_id ? String(row.knowledge_document_id) : null,
      sourceUrl: row.source_url ? String(row.source_url) : null,
      filename: String(row.filename ?? ""),
      content: String(row.content ?? ""),
      contentSha256: String(row.content_sha256),
      operationCount: Number(row.operation_count ?? 0),
      createdBy: String(row.created_by ?? ""),
      createdAt: toIsoString(row.created_at),
    };
  }

  private parseEndpointRow(
    row: Record<string, unknown>,
    referencingScenarioCount = 0,
  ): ApiV2EndpointRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      specId: row.spec_id ? String(row.spec_id) : null,
      sourceKind: row.source_kind as ApiV2EndpointRecord["sourceKind"],
      anchored: Boolean(row.anchored),
      module: String(row.module ?? "default"),
      name: String(row.name),
      operationId: row.operation_id ? String(row.operation_id) : null,
      method: row.method as ApiHttpMethod,
      path: String(row.path),
      summary: String(row.summary ?? ""),
      parameters: Array.isArray(row.parameters_json)
        ? (row.parameters_json as ParsedOpenApiParameterV2[])
        : [],
      requestSchema:
        row.request_schema_json && typeof row.request_schema_json === "object"
          ? (row.request_schema_json as Record<string, unknown>)
          : null,
      responseSchemas:
        row.response_schemas_json && typeof row.response_schemas_json === "object"
          ? (row.response_schemas_json as Record<string, Record<string, unknown>>)
          : {},
      defaultHeaders: asStringRecord(row.default_headers_json),
      defaultQuery: asStringRecord(row.default_query_json),
      defaultBody: row.default_body_json ?? null,
      deprecated: Boolean(row.deprecated),
      contentSha256: String(row.content_sha256),
      referencingScenarioCount,
      createdBy: String(row.created_by ?? ""),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  private parseDatasetRow(
    row: Record<string, unknown>,
    referencingScenarioCount = 0,
  ): ApiV2DatasetRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      module: String(row.module ?? "default"),
      description: String(row.description ?? ""),
      columns: Array.isArray(row.columns_json)
        ? (row.columns_json as ApiV2DatasetColumn[])
        : [],
      rows: Array.isArray(row.rows_json) ? (row.rows_json as ApiDatasetRowV2[]) : [],
      contentSha256: String(row.content_sha256),
      referencingScenarioCount,
      createdBy: String(row.created_by ?? ""),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  private parseScenarioRowBase(
    row: Record<string, unknown>,
    changedRefs: ApiV2ChangedRef[],
  ): ApiV2ScenarioRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      lineageId: String(row.lineage_id),
      version: Number(row.version ?? 1),
      assetKind: row.asset_kind as ApiAssetKind,
      status: row.status as ApiScenarioStatus,
      approvedSuiteId: row.approved_suite_id ? String(row.approved_suite_id) : null,
      approvedTestCaseIds: asStringArray(row.approved_test_case_ids_json),
      primaryTestCaseId: row.primary_test_case_id ? String(row.primary_test_case_id) : null,
      module: String(row.module ?? "default"),
      name: String(row.name),
      description: String(row.description ?? ""),
      origin: row.origin as ApiV2ScenarioOrigin,
      document: row.document_json as ApiScenarioDocumentV2,
      yamlContent: String(row.yaml_content ?? ""),
      contentSha256: String(row.content_sha256),
      referencedEndpointIds: asStringArray(row.referenced_endpoint_ids_json),
      referencedDatasetIds: asStringArray(row.referenced_dataset_ids_json),
      referencedComponentLineageIds: asStringArray(row.referenced_component_lineage_ids_json),
      unanchoredPaths: asStringArray(row.unanchored_paths_json),
      boundRefsSha: asStringRecord(row.bound_refs_sha_json),
      upstreamChanged: changedRefs.length > 0,
      changedRefs,
      traceProvider: String(row.trace_provider ?? ""),
      traceProjectName: String(row.trace_project_name ?? ""),
      traceId: String(row.trace_id ?? ""),
      promptVersion: String(row.prompt_version ?? ""),
      promptSha256: String(row.prompt_sha256 ?? ""),
      approvedBy: String(row.approved_by ?? ""),
      approvedAt: toOptionalIsoString(row.approved_at),
      createdBy: String(row.created_by ?? ""),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  private parseSuiteRow(row: Record<string, unknown>): ApiV2SuiteRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      description: String(row.description ?? ""),
      approvedSuiteId: row.approved_suite_id ? String(row.approved_suite_id) : null,
      scenarioLineageIds: asStringArray(row.scenario_lineage_ids_json),
      beforeAllComponentRefs: asStringArray(row.before_all_component_refs_json),
      afterAllComponentRefs: asStringArray(row.after_all_component_refs_json),
      environmentId: row.environment_id ? String(row.environment_id) : null,
      stopOnFailure: Boolean(row.stop_on_failure),
      createdBy: String(row.created_by ?? ""),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  private parseSuiteRunRow(row: Record<string, unknown>): ApiV2SuiteRunRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      suiteId: row.suite_id ? String(row.suite_id) : null,
      suiteName: String(row.suite_name ?? ""),
      approvedSuiteId: row.approved_suite_id ? String(row.approved_suite_id) : null,
      environmentId: row.environment_id ? String(row.environment_id) : null,
      runMode: row.run_mode as ApiRunMode,
      targetBaseUrl: String(row.target_base_url ?? ""),
      status: row.status as ApiV2SuiteRunRecord["status"],
      totalScenarios: Number(row.total_scenarios ?? 0),
      passedScenarios: Number(row.passed_scenarios ?? 0),
      failedScenarios: Number(row.failed_scenarios ?? 0),
      errorScenarios: Number(row.error_scenarios ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      beforeAllItems: Array.isArray(row.before_all_items_json)
        ? (row.before_all_items_json as ApiStepExecutionResultV2[])
        : [],
      afterAllItems: Array.isArray(row.after_all_items_json)
        ? (row.after_all_items_json as ApiStepExecutionResultV2[])
        : [],
      error: String(row.error_message ?? ""),
      triggeredBy: String(row.triggered_by ?? ""),
      startedAt: toIsoString(row.started_at),
      finishedAt: toOptionalIsoString(row.finished_at),
    };
  }

  private parseRunRow(row: Record<string, unknown>): ApiV2RunRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      scenarioId: String(row.scenario_id),
      lineageId: String(row.lineage_id),
      scenarioVersion: Number(row.scenario_version ?? 1),
      scenarioName: String(row.scenario_name ?? ""),
      suiteRunId: row.suite_run_id ? String(row.suite_run_id) : null,
      environmentId: row.environment_id ? String(row.environment_id) : null,
      approvedSuiteId: row.approved_suite_id ? String(row.approved_suite_id) : null,
      runMode: row.run_mode as ApiRunMode,
      targetBaseUrl: String(row.target_base_url ?? ""),
      status: row.status as ApiV2RunRecord["status"],
      passedCases: Number(row.passed_cases ?? 0),
      failedCases: Number(row.failed_cases ?? 0),
      passedSteps: Number(row.passed_steps ?? 0),
      failedSteps: Number(row.failed_steps ?? 0),
      totalHttpRequests: Number(row.total_http_requests ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      items: Array.isArray(row.items_json) ? (row.items_json as ApiStepExecutionResultV2[]) : [],
      dataCases: Array.isArray(row.data_cases_json)
        ? (row.data_cases_json as ApiDataCaseResultV2[])
        : [],
      finalVariables: asUnknownRecord(row.final_variables_json),
      error: String(row.error_message ?? ""),
      triggeredBy: String(row.triggered_by ?? ""),
      startedAt: toIsoString(row.started_at),
      finishedAt: toIsoString(row.finished_at),
      createdAt: toIsoString(row.created_at),
    };
  }

  private parseContractRunRow(row: Record<string, unknown>): ApiV2ContractRunRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      specId: String(row.spec_id),
      specName: String(row.spec_name ?? ""),
      specRevision: Number(row.spec_revision ?? 1),
      approvedSuiteId: row.approved_suite_id ? String(row.approved_suite_id) : null,
      environmentId: row.environment_id ? String(row.environment_id) : null,
      runMode: row.run_mode as ApiRunMode,
      targetBaseUrl: String(row.target_base_url ?? ""),
      status: row.status as ApiV2ContractRunRecord["status"],
      passedChecks: Number(row.passed_checks ?? 0),
      failedChecks: Number(row.failed_checks ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      items: Array.isArray(row.items_json) ? (row.items_json as ApiV2ContractRunItem[]) : [],
      summary: asUnknownRecord(row.summary_json),
      error: String(row.error_message ?? ""),
      triggeredBy: String(row.triggered_by ?? ""),
      startedAt: toIsoString(row.started_at),
      finishedAt: toIsoString(row.finished_at),
      createdAt: toIsoString(row.created_at),
    };
  }

  private parseJobRow(row: Record<string, unknown>): ApiV2JobRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      kind: String(row.kind),
      status: row.status as ApiV2JobStatus,
      stage: String(row.stage ?? ""),
      stageDetail: String(row.stage_detail ?? ""),
      progress: Number(row.progress ?? 0),
      metadata: asUnknownRecord(row.metadata_json),
      result:
        row.result_json && typeof row.result_json === "object"
          ? (row.result_json as Record<string, unknown>)
          : null,
      error: String(row.error ?? ""),
      createdBy: String(row.created_by ?? ""),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
      finishedAt: toOptionalIsoString(row.finished_at),
    };
  }

  // ==========================================================================
  // Internal Lineage & Drift Helpers
  // ==========================================================================

  private async resolveScenarioReferences(
    db: Queryable,
    projectId: string,
    document: ApiScenarioDocumentV2,
  ): Promise<ResolvedScenarioRefs> {
    const extracted = extractScenarioReferences(document);
    const inlinePairs = collectInlineRequestPairs(document.steps);

    const endpointIdSet = new Set<string>();
    const datasetIdSet = new Set<string>();
    const componentLineageSet = new Set<string>();

    const needsEndpoints =
      extracted.endpointIds.length > 0 ||
      extracted.endpointRefs.length > 0 ||
      inlinePairs.length > 0;
    if (needsEndpoints) {
      const epRes = await db.query(
        `SELECT id, method, path, name, operation_id
         FROM ${this.schema}.api_v2_endpoints
         WHERE project_id = $1`,
        [projectId],
      );
      const endpoints = epRes.rows.map((r) => ({
        id: String(r.id),
        method: String(r.method).toUpperCase(),
        path: String(r.path),
        name: String(r.name),
        operationId: r.operation_id ? String(r.operation_id) : null,
      }));
      const byId = new Map(endpoints.map((ep) => [ep.id, ep]));

      for (const id of extracted.endpointIds) {
        if (byId.has(id)) endpointIdSet.add(id);
      }

      for (const ref of extracted.endpointRefs) {
        const direct = byId.get(ref);
        if (direct) {
          endpointIdSet.add(direct.id);
          continue;
        }
        const methodPathMatch = /^([A-Za-z]+)\s+(\/.*)$/.exec(ref);
        if (methodPathMatch) {
          const refMethod = methodPathMatch[1].toUpperCase();
          const refPath = methodPathMatch[2].trim();
          const exact = endpoints.find(
            (ep) => ep.method === refMethod && ep.path === refPath,
          );
          if (exact) {
            endpointIdSet.add(exact.id);
            continue;
          }
          const templated = endpoints.find(
            (ep) => ep.method === refMethod && matchEndpointPathTemplate(ep.path, refPath),
          );
          if (templated) {
            endpointIdSet.add(templated.id);
            continue;
          }
        }
        const byOpOrName = endpoints.find(
          (ep) => ep.operationId === ref || ep.name === ref,
        );
        if (byOpOrName) {
          endpointIdSet.add(byOpOrName.id);
        }
      }

      for (const pair of inlinePairs) {
        const exact = endpoints.find(
          (ep) => ep.method === pair.method && ep.path === pair.path,
        );
        if (exact) {
          endpointIdSet.add(exact.id);
          continue;
        }
        const templated = endpoints.find(
          (ep) => ep.method === pair.method && matchEndpointPathTemplate(ep.path, pair.path),
        );
        if (templated) {
          endpointIdSet.add(templated.id);
        }
      }
    }

    if (extracted.datasetIds.length > 0 || extracted.datasetRefs.length > 0) {
      const dsRes = await db.query(
        `SELECT id, name
         FROM ${this.schema}.api_v2_datasets
         WHERE project_id = $1`,
        [projectId],
      );
      const datasets = dsRes.rows.map((r) => ({
        id: String(r.id),
        name: String(r.name),
      }));
      const byId = new Map(datasets.map((ds) => [ds.id, ds]));
      const byName = new Map(datasets.map((ds) => [ds.name, ds]));

      for (const id of extracted.datasetIds) {
        if (byId.has(id)) datasetIdSet.add(id);
      }
      for (const ref of extracted.datasetRefs) {
        const found = byId.get(ref) ?? byName.get(ref);
        if (found) datasetIdSet.add(found.id);
      }
    }

    if (extracted.componentLineageIds.length > 0 || extracted.componentRefs.length > 0) {
      const compRes = await db.query(
        `SELECT DISTINCT ON (lineage_id) id, lineage_id, name, status
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1
           AND asset_kind = 'component'
           AND status != 'superseded'
         ORDER BY lineage_id, CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC`,
        [projectId],
      );
      const components = compRes.rows.map((r) => ({
        id: String(r.id),
        lineageId: String(r.lineage_id),
        name: String(r.name),
        status: String(r.status),
      }));
      const byLineage = new Map(components.map((c) => [c.lineageId, c]));
      const byId = new Map(components.map((c) => [c.id, c]));
      const byName = new Map<string, (typeof components)[number]>();
      for (const comp of components) {
        const prev = byName.get(comp.name);
        if (!prev || (prev.status !== "approved" && comp.status === "approved")) {
          byName.set(comp.name, comp);
        }
      }

      for (const lineageId of extracted.componentLineageIds) {
        if (byLineage.has(lineageId)) componentLineageSet.add(lineageId);
      }
      for (const ref of extracted.componentRefs) {
        const found = byLineage.get(ref) ?? byId.get(ref) ?? byName.get(ref);
        if (found) componentLineageSet.add(found.lineageId);
      }
    }

    return {
      referencedEndpointIds: Array.from(endpointIdSet).sort(),
      referencedDatasetIds: Array.from(datasetIdSet).sort(),
      referencedComponentLineageIds: Array.from(componentLineageSet).sort(),
    };
  }

  private async snapshotBoundRefsSha(
    db: Queryable,
    projectId: string,
    refs: ResolvedScenarioRefs,
  ): Promise<Record<string, string>> {
    const bound: Record<string, string> = {};

    if (refs.referencedEndpointIds.length > 0) {
      const res = await db.query(
        `SELECT id, content_sha256
         FROM ${this.schema}.api_v2_endpoints
         WHERE project_id = $1 AND id = ANY($2::text[])`,
        [projectId, refs.referencedEndpointIds],
      );
      for (const row of res.rows) {
        bound[`endpoint:${String(row.id)}`] = String(row.content_sha256);
      }
    }

    if (refs.referencedDatasetIds.length > 0) {
      const res = await db.query(
        `SELECT id, content_sha256
         FROM ${this.schema}.api_v2_datasets
         WHERE project_id = $1 AND id = ANY($2::text[])`,
        [projectId, refs.referencedDatasetIds],
      );
      for (const row of res.rows) {
        bound[`dataset:${String(row.id)}`] = String(row.content_sha256);
      }
    }

    if (refs.referencedComponentLineageIds.length > 0) {
      const res = await db.query(
        `SELECT DISTINCT ON (lineage_id) lineage_id, content_sha256
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1
           AND asset_kind = 'component'
           AND lineage_id = ANY($2::text[])
           AND status IN ('approved', 'draft')
         ORDER BY lineage_id, CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC`,
        [projectId, refs.referencedComponentLineageIds],
      );
      for (const row of res.rows) {
        bound[`component:${String(row.lineage_id)}`] = String(row.content_sha256);
      }
    }

    return bound;
  }

  private async hydrateScenariosWithDrift(
    db: Queryable,
    projectId: string,
    rows: Record<string, unknown>[],
  ): Promise<ApiV2ScenarioRecord[]> {
    if (rows.length === 0) return [];

    const endpointIds = new Set<string>();
    const datasetIds = new Set<string>();
    const componentLineageIds = new Set<string>();

    for (const row of rows) {
      const bound = asStringRecord(row.bound_refs_sha_json);
      for (const key of Object.keys(bound)) {
        if (key.startsWith("endpoint:")) {
          endpointIds.add(key.slice("endpoint:".length));
        } else if (key.startsWith("dataset:")) {
          datasetIds.add(key.slice("dataset:".length));
        } else if (key.startsWith("component:")) {
          componentLineageIds.add(key.slice("component:".length));
        }
      }
    }

    const endpointMap = new Map<string, { name: string; contentSha256: string }>();
    if (endpointIds.size > 0) {
      const res = await db.query(
        `SELECT id, name, content_sha256
         FROM ${this.schema}.api_v2_endpoints
         WHERE project_id = $1 AND id = ANY($2::text[])`,
        [projectId, Array.from(endpointIds)],
      );
      for (const r of res.rows) {
        endpointMap.set(String(r.id), {
          name: String(r.name),
          contentSha256: String(r.content_sha256),
        });
      }
    }

    const datasetMap = new Map<string, { name: string; contentSha256: string }>();
    if (datasetIds.size > 0) {
      const res = await db.query(
        `SELECT id, name, content_sha256
         FROM ${this.schema}.api_v2_datasets
         WHERE project_id = $1 AND id = ANY($2::text[])`,
        [projectId, Array.from(datasetIds)],
      );
      for (const r of res.rows) {
        datasetMap.set(String(r.id), {
          name: String(r.name),
          contentSha256: String(r.content_sha256),
        });
      }
    }

    const componentMap = new Map<
      string,
      { name: string; status: ApiScenarioStatus; contentSha256: string }
    >();
    if (componentLineageIds.size > 0) {
      const res = await db.query(
        `SELECT DISTINCT ON (lineage_id) lineage_id, name, status, content_sha256
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1
           AND asset_kind = 'component'
           AND lineage_id = ANY($2::text[])
         ORDER BY lineage_id,
           CASE status WHEN 'approved' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END,
           version DESC`,
        [projectId, Array.from(componentLineageIds)],
      );
      for (const r of res.rows) {
        componentMap.set(String(r.lineage_id), {
          name: String(r.name),
          status: r.status as ApiScenarioStatus,
          contentSha256: String(r.content_sha256),
        });
      }
    }

    return rows.map((row) => {
      const bound = asStringRecord(row.bound_refs_sha_json);
      const changedRefs: ApiV2ChangedRef[] = [];

      for (const [key, boundSha] of Object.entries(bound)) {
        if (key.startsWith("endpoint:")) {
          const id = key.slice("endpoint:".length);
          const current = endpointMap.get(id);
          if (!current) {
            changedRefs.push({ kind: "endpoint", id, name: id, reason: "deleted" });
          } else if (current.contentSha256 !== boundSha) {
            changedRefs.push({ kind: "endpoint", id, name: current.name, reason: "modified" });
          }
        } else if (key.startsWith("dataset:")) {
          const id = key.slice("dataset:".length);
          const current = datasetMap.get(id);
          if (!current) {
            changedRefs.push({ kind: "dataset", id, name: id, reason: "deleted" });
          } else if (current.contentSha256 !== boundSha) {
            changedRefs.push({ kind: "dataset", id, name: current.name, reason: "modified" });
          }
        } else if (key.startsWith("component:")) {
          const id = key.slice("component:".length);
          const current = componentMap.get(id);
          if (!current) {
            changedRefs.push({ kind: "component", id, name: id, reason: "deleted" });
          } else if (current.status === "superseded") {
            changedRefs.push({ kind: "component", id, name: current.name, reason: "superseded" });
          } else if (current.contentSha256 !== boundSha) {
            changedRefs.push({
              kind: "component",
              id,
              name: current.name,
              reason: current.status === "approved" ? "superseded" : "modified",
            });
          }
        }
      }

      return this.parseScenarioRowBase(row, changedRefs);
    });
  }

  private async getEndpointReferenceCounts(
    db: Queryable,
    projectId: string,
  ): Promise<Map<string, number>> {
    const res = await db.query(
      `SELECT ref_id, COUNT(*)::int AS cnt
       FROM ${this.schema}.api_v2_scenarios,
            jsonb_array_elements_text(referenced_endpoint_ids_json) AS ref_id
       WHERE project_id = $1 AND status != 'superseded'
       GROUP BY ref_id`,
      [projectId],
    );
    const map = new Map<string, number>();
    for (const r of res.rows) {
      map.set(String(r.ref_id), Number(r.cnt ?? 0));
    }
    return map;
  }

  private async getDatasetReferenceCounts(
    db: Queryable,
    projectId: string,
  ): Promise<Map<string, number>> {
    const res = await db.query(
      `SELECT ref_id, COUNT(*)::int AS cnt
       FROM ${this.schema}.api_v2_scenarios,
            jsonb_array_elements_text(referenced_dataset_ids_json) AS ref_id
       WHERE project_id = $1 AND status != 'superseded'
       GROUP BY ref_id`,
      [projectId],
    );
    const map = new Map<string, number>();
    for (const r of res.rows) {
      map.set(String(r.ref_id), Number(r.cnt ?? 0));
    }
    return map;
  }

  // ==========================================================================
  // 1. Specs & Endpoints
  // ==========================================================================

  async importOpenApiSpec(input: ImportOpenApiSpecInput): Promise<{
    spec: ApiV2SpecRecord;
    endpoints: ApiV2EndpointRecord[];
    createdCount: number;
    updatedCount: number;
  }> {
    for (const op of input.parsed.operations) {
      validateEndpointDefaultsNoSecrets(
        op.name,
        op.defaultHeaders,
        op.defaultQuery,
        op.defaultBody,
      );
    }

    return this.withTransaction(async (client) => {
      const specName = input.parsed.name.trim() || "未命名 API";
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `api_v2_spec:${input.projectId}:${specName}`,
      ]);

      const revRes = await client.query(
        `SELECT COALESCE(MAX(revision), 0)::int + 1 AS next_revision
         FROM ${this.schema}.api_v2_specs
         WHERE project_id = $1 AND name = $2`,
        [input.projectId, specName],
      );
      const revision = Number(revRes.rows[0]?.next_revision ?? 1);
      const specId = randomUUID();
      const specSha256 = computeContentSha256(input.content);

      const specInsert = await client.query(
        `INSERT INTO ${this.schema}.api_v2_specs
          (id, project_id, name, version, openapi_version, revision, source_kind, knowledge_document_id, source_url, filename, content, content_sha256, operation_count, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING *`,
        [
          specId,
          input.projectId,
          specName,
          input.parsed.version ?? "",
          input.parsed.openapiVersion ?? "",
          revision,
          input.sourceKind,
          input.knowledgeDocumentId ?? null,
          input.sourceUrl ?? null,
          input.filename ?? "",
          input.content,
          specSha256,
          input.parsed.operations.length,
          input.createdBy,
        ],
      );
      const spec = this.parseSpecRow(specInsert.rows[0]);

      const existingRes = await client.query(
        `SELECT id, method, path
         FROM ${this.schema}.api_v2_endpoints
         WHERE project_id = $1`,
        [input.projectId],
      );
      const existingByMethodPath = new Set<string>(
        existingRes.rows.map((r) => `${String(r.method)} ${String(r.path)}`),
      );

      let createdCount = 0;
      let updatedCount = 0;
      const endpointRows: Record<string, unknown>[] = [];

      for (const op of input.parsed.operations) {
        const key = `${op.method} ${op.path}`;
        const existed = existingByMethodPath.has(key);
        const contentSha256 = computeEndpointSha256({
          method: op.method,
          path: op.path,
          name: op.name,
          module: op.module || "default",
          operationId: op.operationId ?? null,
          summary: op.summary ?? "",
          parameters: op.parameters ?? [],
          requestSchema: op.requestSchema ?? null,
          responseSchemas: op.responseSchemas ?? {},
          defaultHeaders: op.defaultHeaders ?? {},
          defaultQuery: op.defaultQuery ?? {},
          defaultBody: op.defaultBody ?? null,
          deprecated: Boolean(op.deprecated),
        });

        const epRes = await client.query(
          `INSERT INTO ${this.schema}.api_v2_endpoints
            (id, project_id, spec_id, source_kind, anchored, module, name, operation_id, method, path, summary, parameters_json, request_schema_json, response_schemas_json, default_headers_json, default_query_json, default_body_json, deprecated, content_sha256, created_by)
           VALUES ($1, $2, $3, 'openapi', TRUE, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17, $18)
           ON CONFLICT (project_id, method, path) DO UPDATE SET
             spec_id = EXCLUDED.spec_id,
             source_kind = 'openapi',
             anchored = TRUE,
             module = EXCLUDED.module,
             name = EXCLUDED.name,
             operation_id = EXCLUDED.operation_id,
             summary = EXCLUDED.summary,
             parameters_json = EXCLUDED.parameters_json,
             request_schema_json = EXCLUDED.request_schema_json,
             response_schemas_json = EXCLUDED.response_schemas_json,
             default_headers_json = EXCLUDED.default_headers_json,
             default_query_json = EXCLUDED.default_query_json,
             default_body_json = EXCLUDED.default_body_json,
             deprecated = EXCLUDED.deprecated,
             content_sha256 = EXCLUDED.content_sha256,
             updated_at = NOW()
           RETURNING *`,
          [
            randomUUID(),
            input.projectId,
            spec.id,
            op.module || "default",
            op.name,
            op.operationId ?? null,
            op.method,
            op.path,
            op.summary ?? "",
            JSON.stringify(op.parameters ?? []),
            op.requestSchema ? JSON.stringify(op.requestSchema) : null,
            JSON.stringify(op.responseSchemas ?? {}),
            JSON.stringify(op.defaultHeaders ?? {}),
            JSON.stringify(op.defaultQuery ?? {}),
            op.defaultBody !== undefined ? JSON.stringify(op.defaultBody) : null,
            Boolean(op.deprecated),
            contentSha256,
            input.createdBy,
          ],
        );
        endpointRows.push(epRes.rows[0]);
        if (existed) {
          updatedCount += 1;
        } else {
          createdCount += 1;
          existingByMethodPath.add(key);
        }
      }

      const refCounts = await this.getEndpointReferenceCounts(client, input.projectId);
      const endpoints = endpointRows.map((row) =>
        this.parseEndpointRow(row, refCounts.get(String(row.id)) ?? 0),
      );

      return { spec, endpoints, createdCount, updatedCount };
    });
  }

  async listSpecs(projectId: string): Promise<ApiV2SpecRecord[]> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_specs
       WHERE project_id = $1
       ORDER BY created_at DESC, revision DESC`,
      [projectId],
    );
    return res.rows.map((r) => this.parseSpecRow(r));
  }

  async getSpec(projectId: string, specId: string): Promise<ApiV2SpecRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_specs
       WHERE project_id = $1 AND id = $2`,
      [projectId, specId],
    );
    return res.rowCount === 1 ? this.parseSpecRow(res.rows[0]) : null;
  }

  async upsertEndpoint(
    input: ApiEndpointInput & { projectId: string; createdBy: string },
  ): Promise<ApiV2EndpointRecord> {
    const validated = ApiEndpointInputSchema.parse(input);
    validateEndpointDefaultsNoSecrets(
      validated.name,
      validated.defaultHeaders,
      validated.defaultQuery,
      validated.defaultBody,
    );

    const moduleName = validated.module?.trim() || "default";
    const anchored = validated.anchored ?? validated.sourceKind === "openapi";
    const parameters = (validated.parameters ?? []) as ParsedOpenApiParameterV2[];
    const requestSchema = validated.requestSchema ?? null;
    const responseSchemas = validated.responseSchemas ?? {};
    const defaultHeaders = validated.defaultHeaders ?? {};
    const defaultQuery = validated.defaultQuery ?? {};
    const defaultBody = validated.defaultBody ?? null;
    const deprecated = Boolean(validated.deprecated);
    const summary = validated.summary ?? "";
    const operationId = validated.operationId ?? null;

    const contentSha256 = computeEndpointSha256({
      method: validated.method,
      path: validated.path,
      name: validated.name,
      module: moduleName,
      operationId,
      summary,
      parameters,
      requestSchema,
      responseSchemas,
      defaultHeaders,
      defaultQuery,
      defaultBody,
      deprecated,
    });

    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.api_v2_endpoints
        (id, project_id, spec_id, source_kind, anchored, module, name, operation_id, method, path, summary, parameters_json, request_schema_json, response_schemas_json, default_headers_json, default_query_json, default_body_json, deprecated, content_sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb, $17::jsonb, $18, $19, $20)
       ON CONFLICT (project_id, method, path) DO UPDATE SET
         spec_id = COALESCE(EXCLUDED.spec_id, ${this.schema}.api_v2_endpoints.spec_id),
         source_kind = EXCLUDED.source_kind,
         anchored = EXCLUDED.anchored,
         module = EXCLUDED.module,
         name = EXCLUDED.name,
         operation_id = EXCLUDED.operation_id,
         summary = EXCLUDED.summary,
         parameters_json = EXCLUDED.parameters_json,
         request_schema_json = EXCLUDED.request_schema_json,
         response_schemas_json = EXCLUDED.response_schemas_json,
         default_headers_json = EXCLUDED.default_headers_json,
         default_query_json = EXCLUDED.default_query_json,
         default_body_json = EXCLUDED.default_body_json,
         deprecated = EXCLUDED.deprecated,
         content_sha256 = EXCLUDED.content_sha256,
         updated_at = NOW()
       RETURNING *`,
      [
        randomUUID(),
        input.projectId,
        validated.specId ?? null,
        validated.sourceKind,
        anchored,
        moduleName,
        validated.name,
        operationId,
        validated.method,
        validated.path,
        summary,
        JSON.stringify(parameters),
        requestSchema ? JSON.stringify(requestSchema) : null,
        JSON.stringify(responseSchemas),
        JSON.stringify(defaultHeaders),
        JSON.stringify(defaultQuery),
        defaultBody !== undefined ? JSON.stringify(defaultBody) : null,
        deprecated,
        contentSha256,
        input.createdBy,
      ],
    );
    const recordId = String(res.rows[0].id);
    const refs = await this.findReferencingScenariosForEndpoint(input.projectId, recordId);
    return this.parseEndpointRow(res.rows[0], refs.length);
  }

  async updateEndpoint(
    projectId: string,
    endpointId: string,
    patch: Partial<ApiEndpointInput>,
  ): Promise<ApiV2EndpointRecord> {
    const existing = await this.getEndpoint(projectId, endpointId);
    if (!existing) {
      throw new ApiV2StoreError(404, "NOT_FOUND", `接口 ${endpointId} 不存在`);
    }

    const merged = ApiEndpointInputSchema.parse({
      specId: patch.specId !== undefined ? patch.specId : (existing.specId ?? undefined),
      sourceKind: patch.sourceKind ?? existing.sourceKind,
      anchored: patch.anchored ?? existing.anchored,
      module: patch.module ?? existing.module,
      name: patch.name ?? existing.name,
      operationId:
        patch.operationId !== undefined ? patch.operationId : (existing.operationId ?? undefined),
      method: patch.method ?? existing.method,
      path: patch.path ?? existing.path,
      summary: patch.summary ?? existing.summary,
      parameters: patch.parameters ?? existing.parameters,
      requestSchema:
        patch.requestSchema !== undefined ? patch.requestSchema : existing.requestSchema,
      responseSchemas: patch.responseSchemas ?? existing.responseSchemas,
      defaultHeaders: patch.defaultHeaders ?? existing.defaultHeaders,
      defaultQuery: patch.defaultQuery ?? existing.defaultQuery,
      defaultBody: patch.defaultBody !== undefined ? patch.defaultBody : existing.defaultBody,
      deprecated: patch.deprecated ?? existing.deprecated,
    });

    validateEndpointDefaultsNoSecrets(
      merged.name,
      merged.defaultHeaders,
      merged.defaultQuery,
      merged.defaultBody,
    );

    const moduleName = merged.module?.trim() || "default";
    const parameters = (merged.parameters ?? []) as ParsedOpenApiParameterV2[];
    const requestSchema = merged.requestSchema ?? null;
    const responseSchemas = merged.responseSchemas ?? {};
    const defaultHeaders = merged.defaultHeaders ?? {};
    const defaultQuery = merged.defaultQuery ?? {};
    const defaultBody = merged.defaultBody ?? null;
    const deprecated = Boolean(merged.deprecated);
    const summary = merged.summary ?? "";
    const operationId = merged.operationId ?? null;
    const anchored = merged.anchored ?? existing.anchored;

    const contentSha256 = computeEndpointSha256({
      method: merged.method,
      path: merged.path,
      name: merged.name,
      module: moduleName,
      operationId,
      summary,
      parameters,
      requestSchema,
      responseSchemas,
      defaultHeaders,
      defaultQuery,
      defaultBody,
      deprecated,
    });

    try {
      const res = await this.pool.query(
        `UPDATE ${this.schema}.api_v2_endpoints
         SET spec_id = $3,
             source_kind = $4,
             anchored = $5,
             module = $6,
             name = $7,
             operation_id = $8,
             method = $9,
             path = $10,
             summary = $11,
             parameters_json = $12::jsonb,
             request_schema_json = $13::jsonb,
             response_schemas_json = $14::jsonb,
             default_headers_json = $15::jsonb,
             default_query_json = $16::jsonb,
             default_body_json = $17::jsonb,
             deprecated = $18,
             content_sha256 = $19,
             updated_at = NOW()
         WHERE project_id = $1 AND id = $2
         RETURNING *`,
        [
          projectId,
          endpointId,
          merged.specId ?? null,
          merged.sourceKind,
          anchored,
          moduleName,
          merged.name,
          operationId,
          merged.method,
          merged.path,
          summary,
          JSON.stringify(parameters),
          requestSchema ? JSON.stringify(requestSchema) : null,
          JSON.stringify(responseSchemas),
          JSON.stringify(defaultHeaders),
          JSON.stringify(defaultQuery),
          defaultBody !== undefined ? JSON.stringify(defaultBody) : null,
          deprecated,
          contentSha256,
        ],
      );
      if (res.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `接口 ${endpointId} 不存在`);
      }
      return this.parseEndpointRow(res.rows[0], existing.referencingScenarioCount);
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ApiV2StoreError(
          409,
          "CONFLICT",
          `同项目下已存在接口 ${merged.method} ${merged.path}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  async deleteEndpoint(projectId: string, endpointId: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM ${this.schema}.api_v2_endpoints
       WHERE project_id = $1 AND id = $2`,
      [projectId, endpointId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listEndpoints(
    projectId: string,
    filter?: { module?: string; sourceKind?: string; search?: string },
  ): Promise<ApiV2EndpointRecord[]> {
    const values: unknown[] = [projectId];
    const conditions = ["project_id = $1"];

    if (filter?.module?.trim()) {
      values.push(filter.module.trim());
      conditions.push(`module = $${values.length}`);
    }
    if (filter?.sourceKind?.trim()) {
      values.push(filter.sourceKind.trim());
      conditions.push(`source_kind = $${values.length}`);
    }
    if (filter?.search?.trim()) {
      values.push(`%${filter.search.trim()}%`);
      const p = `$${values.length}`;
      conditions.push(
        `(name ILIKE ${p} OR path ILIKE ${p} OR summary ILIKE ${p} OR COALESCE(operation_id, '') ILIKE ${p})`,
      );
    }

    const [res, refCounts] = await Promise.all([
      this.pool.query(
        `SELECT *
         FROM ${this.schema}.api_v2_endpoints
         WHERE ${conditions.join(" AND ")}
         ORDER BY module ASC, path ASC, method ASC`,
        values,
      ),
      this.getEndpointReferenceCounts(this.pool, projectId),
    ]);

    return res.rows.map((row) =>
      this.parseEndpointRow(row, refCounts.get(String(row.id)) ?? 0),
    );
  }

  async getEndpoint(projectId: string, endpointId: string): Promise<ApiV2EndpointRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_endpoints
       WHERE project_id = $1 AND id = $2`,
      [projectId, endpointId],
    );
    if (res.rowCount !== 1) return null;
    const refs = await this.findReferencingScenariosForEndpoint(projectId, endpointId);
    return this.parseEndpointRow(res.rows[0], refs.length);
  }

  async findReferencingScenariosForEndpoint(
    projectId: string,
    endpointId: string,
  ): Promise<ApiV2ReferencingScenarioSummary[]> {
    const res = await this.pool.query(
      `SELECT id, lineage_id, version, name, status, asset_kind
       FROM ${this.schema}.api_v2_scenarios
       WHERE project_id = $1
         AND status != 'superseded'
         AND referenced_endpoint_ids_json ? $2
       ORDER BY updated_at DESC`,
      [projectId, endpointId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      lineageId: String(r.lineage_id),
      version: Number(r.version),
      name: String(r.name),
      status: r.status as ApiScenarioStatus,
      assetKind: r.asset_kind as ApiAssetKind,
    }));
  }

  // ==========================================================================
  // 2. Datasets
  // ==========================================================================

  async createDataset(
    input: ApiDatasetInput & { projectId: string; createdBy: string },
  ): Promise<ApiV2DatasetRecord> {
    const validated = ApiDatasetInputSchema.parse(input);
    validateDatasetNoSecrets(validated.name, validated.rows);

    const moduleName = validated.module?.trim() || "default";
    const description = validated.description ?? "";
    const columns = validated.columns ?? [];
    const contentSha256 = computeDatasetSha256({
      name: validated.name,
      module: moduleName,
      description,
      columns,
      rows: validated.rows,
    });

    try {
      const res = await this.pool.query(
        `INSERT INTO ${this.schema}.api_v2_datasets
          (id, project_id, name, module, description, columns_json, rows_json, content_sha256, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
         RETURNING *`,
        [
          randomUUID(),
          input.projectId,
          validated.name,
          moduleName,
          description,
          JSON.stringify(columns),
          JSON.stringify(validated.rows),
          contentSha256,
          input.createdBy,
        ],
      );
      return this.parseDatasetRow(res.rows[0], 0);
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ApiV2StoreError(
          409,
          "CONFLICT",
          `同项目下已存在同名数据集：${validated.name}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  async updateDataset(
    projectId: string,
    datasetId: string,
    patch: Partial<ApiDatasetInput>,
  ): Promise<ApiV2DatasetRecord> {
    const existing = await this.getDataset(projectId, datasetId);
    if (!existing) {
      throw new ApiV2StoreError(404, "NOT_FOUND", `数据集 ${datasetId} 不存在`);
    }

    const merged = ApiDatasetInputSchema.parse({
      name: patch.name ?? existing.name,
      module: patch.module ?? existing.module,
      description: patch.description ?? existing.description,
      columns: patch.columns ?? existing.columns,
      rows: patch.rows ?? existing.rows,
    });

    validateDatasetNoSecrets(merged.name, merged.rows);

    const moduleName = merged.module?.trim() || "default";
    const description = merged.description ?? "";
    const columns = merged.columns ?? [];
    const contentSha256 = computeDatasetSha256({
      name: merged.name,
      module: moduleName,
      description,
      columns,
      rows: merged.rows,
    });

    try {
      const res = await this.pool.query(
        `UPDATE ${this.schema}.api_v2_datasets
         SET name = $3,
             module = $4,
             description = $5,
             columns_json = $6::jsonb,
             rows_json = $7::jsonb,
             content_sha256 = $8,
             updated_at = NOW()
         WHERE project_id = $1 AND id = $2
         RETURNING *`,
        [
          projectId,
          datasetId,
          merged.name,
          moduleName,
          description,
          JSON.stringify(columns),
          JSON.stringify(merged.rows),
          contentSha256,
        ],
      );
      if (res.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `数据集 ${datasetId} 不存在`);
      }
      return this.parseDatasetRow(res.rows[0], existing.referencingScenarioCount);
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ApiV2StoreError(
          409,
          "CONFLICT",
          `同项目下已存在同名数据集：${merged.name}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  async deleteDataset(projectId: string, datasetId: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM ${this.schema}.api_v2_datasets
       WHERE project_id = $1 AND id = $2`,
      [projectId, datasetId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listDatasets(projectId: string): Promise<ApiV2DatasetRecord[]> {
    const [res, refCounts] = await Promise.all([
      this.pool.query(
        `SELECT *
         FROM ${this.schema}.api_v2_datasets
         WHERE project_id = $1
         ORDER BY updated_at DESC`,
        [projectId],
      ),
      this.getDatasetReferenceCounts(this.pool, projectId),
    ]);
    return res.rows.map((row) =>
      this.parseDatasetRow(row, refCounts.get(String(row.id)) ?? 0),
    );
  }

  async getDataset(projectId: string, datasetId: string): Promise<ApiV2DatasetRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_datasets
       WHERE project_id = $1 AND id = $2`,
      [projectId, datasetId],
    );
    if (res.rowCount !== 1) return null;
    const refs = await this.findReferencingScenariosForDataset(projectId, datasetId);
    return this.parseDatasetRow(res.rows[0], refs.length);
  }

  async findReferencingScenariosForDataset(
    projectId: string,
    datasetId: string,
  ): Promise<ApiV2ReferencingScenarioSummary[]> {
    const res = await this.pool.query(
      `SELECT id, lineage_id, version, name, status, asset_kind
       FROM ${this.schema}.api_v2_scenarios
       WHERE project_id = $1
         AND status != 'superseded'
         AND referenced_dataset_ids_json ? $2
       ORDER BY updated_at DESC`,
      [projectId, datasetId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      lineageId: String(r.lineage_id),
      version: Number(r.version),
      name: String(r.name),
      status: r.status as ApiScenarioStatus,
      assetKind: r.asset_kind as ApiAssetKind,
    }));
  }

  // ==========================================================================
  // 3. Scenarios & Components (Lineage + Drift Engine)
  // ==========================================================================

  async createScenarioDraft(input: CreateScenarioDraftInput): Promise<ApiV2ScenarioRecord> {
    const { document, yamlContent, contentSha256 } = normalizeScenarioDocumentAndYaml(
      input.document,
      input.yamlContent,
    );
    const assetKind: ApiAssetKind = input.assetKind ?? document.asset_kind ?? "testcase";
    const lineageId = randomUUID();
    const id = randomUUID();
    const approvedTestCaseIds = Array.from(new Set(input.approvedTestCaseIds ?? []));
    const primaryTestCaseId = approvedTestCaseIds[0] ?? null;

    return this.withTransaction(async (client) => {
      const refs = await this.resolveScenarioReferences(client, input.projectId, document);
      const res = await client.query(
        `INSERT INTO ${this.schema}.api_v2_scenarios
          (id, project_id, lineage_id, version, asset_kind, status, approved_suite_id, approved_test_case_ids_json, primary_test_case_id, module, name, description, origin, document_json, yaml_content, content_sha256, referenced_endpoint_ids_json, referenced_dataset_ids_json, referenced_component_lineage_ids_json, unanchored_paths_json, bound_refs_sha_json, trace_provider, trace_project_name, trace_id, prompt_version, prompt_sha256, created_by)
         VALUES ($1, $2, $3, 1, $4, 'draft', $5, $6::jsonb, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15::jsonb, $16::jsonb, $17::jsonb, $18::jsonb, '{}'::jsonb, $19, $20, $21, $22, $23, $24)
         RETURNING *`,
        [
          id,
          input.projectId,
          lineageId,
          assetKind,
          input.approvedSuiteId ?? null,
          JSON.stringify(approvedTestCaseIds),
          primaryTestCaseId,
          input.module?.trim() || "default",
          input.name.trim() || document.name,
          input.description ?? document.description ?? "",
          input.origin,
          JSON.stringify(document),
          yamlContent,
          contentSha256,
          JSON.stringify(refs.referencedEndpointIds),
          JSON.stringify(refs.referencedDatasetIds),
          JSON.stringify(refs.referencedComponentLineageIds),
          JSON.stringify(input.unanchoredPaths ?? []),
          input.trace?.provider ?? "",
          input.trace?.projectName ?? "",
          input.trace?.traceId ?? "",
          input.promptVersion ?? "",
          input.promptSha256 ?? "",
          input.createdBy,
        ],
      );
      return this.parseScenarioRowBase(res.rows[0], []);
    });
  }

  async upsertAiScenarioDraft(
    input: CreateScenarioDraftInput & { primaryTestCaseId: string },
  ): Promise<ApiV2ScenarioRecord> {
    const primaryTestCaseId = input.primaryTestCaseId.trim();
    if (!primaryTestCaseId) {
      throw new ApiV2StoreError(400, "INVALID_INPUT", "primaryTestCaseId 不能为空");
    }

    const { document, yamlContent, contentSha256 } = normalizeScenarioDocumentAndYaml(
      input.document,
      input.yamlContent,
    );
    const assetKind: ApiAssetKind = input.assetKind ?? document.asset_kind ?? "testcase";
    const approvedTestCaseIds = Array.from(
      new Set([primaryTestCaseId, ...(input.approvedTestCaseIds ?? [])]),
    );
    const approvedSuiteId = input.approvedSuiteId ?? null;

    return this.withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `api_v2_ai_draft:${input.projectId}:${assetKind}:${approvedSuiteId ?? ""}:${primaryTestCaseId}`,
      ]);

      const existingLineageRes = await client.query(
        `SELECT lineage_id
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1
           AND approved_suite_id IS NOT DISTINCT FROM $2
           AND status != 'superseded'
           AND (primary_test_case_id = $3 OR approved_test_case_ids_json ? $3)
           AND asset_kind = $4
         ORDER BY CASE WHEN primary_test_case_id = $3 THEN 0 ELSE 1 END,
           updated_at DESC,
           version DESC
         LIMIT 1`,
        [input.projectId, approvedSuiteId, primaryTestCaseId, assetKind],
      );

      const refs = await this.resolveScenarioReferences(client, input.projectId, document);

      if (existingLineageRes.rowCount === 1) {
        const lineageId = String(existingLineageRes.rows[0].lineage_id);
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `api_v2_lineage:${lineageId}`,
        ]);

        const existingDraftRes = await client.query(
          `SELECT id
           FROM ${this.schema}.api_v2_scenarios
           WHERE project_id = $1 AND lineage_id = $2 AND status = 'draft'
           LIMIT 1`,
          [input.projectId, lineageId],
        );

        if (existingDraftRes.rowCount === 1) {
          const draftId = String(existingDraftRes.rows[0].id);
          const updated = await client.query(
            `UPDATE ${this.schema}.api_v2_scenarios
             SET asset_kind = $3,
                 approved_suite_id = $4,
                 approved_test_case_ids_json = $5::jsonb,
                 primary_test_case_id = $6,
                 module = $7,
                 name = $8,
                 description = $9,
                 origin = $10,
                 document_json = $11::jsonb,
                 yaml_content = $12,
                 content_sha256 = $13,
                 referenced_endpoint_ids_json = $14::jsonb,
                 referenced_dataset_ids_json = $15::jsonb,
                 referenced_component_lineage_ids_json = $16::jsonb,
                 unanchored_paths_json = $17::jsonb,
                 trace_provider = $18,
                 trace_project_name = $19,
                 trace_id = $20,
                 prompt_version = $21,
                 prompt_sha256 = $22,
                 updated_at = NOW()
             WHERE project_id = $1 AND id = $2 AND status = 'draft'
             RETURNING *`,
            [
              input.projectId,
              draftId,
              assetKind,
              approvedSuiteId,
              JSON.stringify(approvedTestCaseIds),
              primaryTestCaseId,
              input.module?.trim() || "default",
              input.name.trim() || document.name,
              input.description ?? document.description ?? "",
              input.origin,
              JSON.stringify(document),
              yamlContent,
              contentSha256,
              JSON.stringify(refs.referencedEndpointIds),
              JSON.stringify(refs.referencedDatasetIds),
              JSON.stringify(refs.referencedComponentLineageIds),
              JSON.stringify(input.unanchoredPaths ?? []),
              input.trace?.provider ?? "",
              input.trace?.projectName ?? "",
              input.trace?.traceId ?? "",
              input.promptVersion ?? "",
              input.promptSha256 ?? "",
            ],
          );
          return this.parseScenarioRowBase(updated.rows[0], []);
        }

        const nextVerRes = await client.query(
          `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_version
           FROM ${this.schema}.api_v2_scenarios
           WHERE lineage_id = $1`,
          [lineageId],
        );
        const nextVersion = Number(nextVerRes.rows[0]?.next_version ?? 1);

        const inserted = await client.query(
          `INSERT INTO ${this.schema}.api_v2_scenarios
            (id, project_id, lineage_id, version, asset_kind, status, approved_suite_id, approved_test_case_ids_json, primary_test_case_id, module, name, description, origin, document_json, yaml_content, content_sha256, referenced_endpoint_ids_json, referenced_dataset_ids_json, referenced_component_lineage_ids_json, unanchored_paths_json, bound_refs_sha_json, trace_provider, trace_project_name, trace_id, prompt_version, prompt_sha256, created_by)
           VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7::jsonb, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16::jsonb, $17::jsonb, $18::jsonb, $19::jsonb, '{}'::jsonb, $20, $21, $22, $23, $24, $25)
           RETURNING *`,
          [
            randomUUID(),
            input.projectId,
            lineageId,
            nextVersion,
            assetKind,
            approvedSuiteId,
            JSON.stringify(approvedTestCaseIds),
            primaryTestCaseId,
            input.module?.trim() || "default",
            input.name.trim() || document.name,
            input.description ?? document.description ?? "",
            input.origin,
            JSON.stringify(document),
            yamlContent,
            contentSha256,
            JSON.stringify(refs.referencedEndpointIds),
            JSON.stringify(refs.referencedDatasetIds),
            JSON.stringify(refs.referencedComponentLineageIds),
            JSON.stringify(input.unanchoredPaths ?? []),
            input.trace?.provider ?? "",
            input.trace?.projectName ?? "",
            input.trace?.traceId ?? "",
            input.promptVersion ?? "",
            input.promptSha256 ?? "",
            input.createdBy,
          ],
        );
        return this.parseScenarioRowBase(inserted.rows[0], []);
      }

      const lineageId = randomUUID();
      const inserted = await client.query(
        `INSERT INTO ${this.schema}.api_v2_scenarios
          (id, project_id, lineage_id, version, asset_kind, status, approved_suite_id, approved_test_case_ids_json, primary_test_case_id, module, name, description, origin, document_json, yaml_content, content_sha256, referenced_endpoint_ids_json, referenced_dataset_ids_json, referenced_component_lineage_ids_json, unanchored_paths_json, bound_refs_sha_json, trace_provider, trace_project_name, trace_id, prompt_version, prompt_sha256, created_by)
         VALUES ($1, $2, $3, 1, $4, 'draft', $5, $6::jsonb, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15::jsonb, $16::jsonb, $17::jsonb, $18::jsonb, '{}'::jsonb, $19, $20, $21, $22, $23, $24)
         RETURNING *`,
        [
          randomUUID(),
          input.projectId,
          lineageId,
          assetKind,
          approvedSuiteId,
          JSON.stringify(approvedTestCaseIds),
          primaryTestCaseId,
          input.module?.trim() || "default",
          input.name.trim() || document.name,
          input.description ?? document.description ?? "",
          input.origin,
          JSON.stringify(document),
          yamlContent,
          contentSha256,
          JSON.stringify(refs.referencedEndpointIds),
          JSON.stringify(refs.referencedDatasetIds),
          JSON.stringify(refs.referencedComponentLineageIds),
          JSON.stringify(input.unanchoredPaths ?? []),
          input.trace?.provider ?? "",
          input.trace?.projectName ?? "",
          input.trace?.traceId ?? "",
          input.promptVersion ?? "",
          input.promptSha256 ?? "",
          input.createdBy,
        ],
      );
      return this.parseScenarioRowBase(inserted.rows[0], []);
    });
  }

  async updateScenarioDraft(
    projectId: string,
    scenarioId: string,
    patch: UpdateScenarioDraftPatch,
  ): Promise<ApiV2ScenarioRecord> {
    return this.withTransaction(async (client) => {
      const preRes = await client.query(
        `SELECT lineage_id
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, scenarioId],
      );
      if (preRes.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `场景 ${scenarioId} 不存在`);
      }

      const lineageId = String(preRes.rows[0].lineage_id);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `api_v2_lineage:${lineageId}`,
      ]);

      const curRes = await client.query(
        `SELECT *
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, scenarioId],
      );
      if (curRes.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `场景 ${scenarioId} 不存在`);
      }

      const cur = curRes.rows[0];
      if (cur.status !== "draft") {
        throw new ApiV2StoreError(
          409,
          "IMMUTABLE_SCENARIO",
          "已批准或已替代的场景不可修改，请先派生新草稿版本",
        );
      }

      let nextDocument = cur.document_json as ApiScenarioDocumentV2;
      let nextYaml = String(cur.yaml_content);
      let nextSha256 = String(cur.content_sha256);
      let nextRefs: ResolvedScenarioRefs = {
        referencedEndpointIds: asStringArray(cur.referenced_endpoint_ids_json),
        referencedDatasetIds: asStringArray(cur.referenced_dataset_ids_json),
        referencedComponentLineageIds: asStringArray(cur.referenced_component_lineage_ids_json),
      };

      if (patch.document !== undefined || patch.yamlContent !== undefined) {
        const normalized = normalizeScenarioDocumentAndYaml(patch.document, patch.yamlContent);
        nextDocument = normalized.document;
        nextYaml = normalized.yamlContent;
        nextSha256 = normalized.contentSha256;
        nextRefs = await this.resolveScenarioReferences(client, projectId, nextDocument);
      }

      const nextApprovedSuiteId =
        patch.approvedSuiteId !== undefined
          ? patch.approvedSuiteId
          : (cur.approved_suite_id ? String(cur.approved_suite_id) : null);
      const nextApprovedTestCaseIds =
        patch.approvedTestCaseIds !== undefined
          ? Array.from(new Set(patch.approvedTestCaseIds))
          : asStringArray(cur.approved_test_case_ids_json);
      const existingPrimaryTestCaseId = cur.primary_test_case_id
        ? String(cur.primary_test_case_id)
        : null;
      const nextPrimaryTestCaseId =
        patch.approvedTestCaseIds !== undefined
          ? existingPrimaryTestCaseId && nextApprovedTestCaseIds.includes(existingPrimaryTestCaseId)
            ? existingPrimaryTestCaseId
            : (nextApprovedTestCaseIds[0] ?? null)
          : existingPrimaryTestCaseId;
      const nextUnanchoredPaths =
        patch.unanchoredPaths !== undefined
          ? patch.unanchoredPaths
          : asStringArray(cur.unanchored_paths_json);
      const nextName = patch.name !== undefined ? patch.name.trim() || nextDocument.name : String(cur.name);
      const nextDescription =
        patch.description !== undefined ? patch.description : String(cur.description ?? "");
      const nextModule =
        patch.module !== undefined ? patch.module.trim() || "default" : String(cur.module ?? "default");

      const updated = await client.query(
        `UPDATE ${this.schema}.api_v2_scenarios
         SET name = $3,
             description = $4,
             module = $5,
             approved_suite_id = $6,
             approved_test_case_ids_json = $7::jsonb,
             primary_test_case_id = $8,
             document_json = $9::jsonb,
             yaml_content = $10,
             content_sha256 = $11,
             referenced_endpoint_ids_json = $12::jsonb,
             referenced_dataset_ids_json = $13::jsonb,
             referenced_component_lineage_ids_json = $14::jsonb,
             unanchored_paths_json = $15::jsonb,
             updated_at = NOW()
         WHERE project_id = $1 AND id = $2 AND status = 'draft'
         RETURNING *`,
        [
          projectId,
          scenarioId,
          nextName,
          nextDescription,
          nextModule,
          nextApprovedSuiteId,
          JSON.stringify(nextApprovedTestCaseIds),
          nextPrimaryTestCaseId,
          JSON.stringify(nextDocument),
          nextYaml,
          nextSha256,
          JSON.stringify(nextRefs.referencedEndpointIds),
          JSON.stringify(nextRefs.referencedDatasetIds),
          JSON.stringify(nextRefs.referencedComponentLineageIds),
          JSON.stringify(nextUnanchoredPaths),
        ],
      );
      return this.parseScenarioRowBase(updated.rows[0], []);
    });
  }

  async deriveDraftFromApproved(
    projectId: string,
    approvedScenarioId: string,
    actor: string,
  ): Promise<ApiV2ScenarioRecord> {
    return this.withTransaction(async (client) => {
      const preRes = await client.query(
        `SELECT lineage_id
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, approvedScenarioId],
      );
      if (preRes.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `场景 ${approvedScenarioId} 不存在`);
      }

      const lineageId = String(preRes.rows[0].lineage_id);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `api_v2_lineage:${lineageId}`,
      ]);

      const sourceRes = await client.query(
        `SELECT *
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, approvedScenarioId],
      );
      if (sourceRes.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `场景 ${approvedScenarioId} 不存在`);
      }

      const source = sourceRes.rows[0];
      if (source.status !== "approved") {
        throw new ApiV2StoreError(
          409,
          "CONFLICT",
          "仅允许从已批准（approved）版本派生草稿",
        );
      }

      const existingDraft = await client.query(
        `SELECT id
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND lineage_id = $2 AND status = 'draft'
         LIMIT 1`,
        [projectId, lineageId],
      );
      if ((existingDraft.rowCount ?? 0) > 0) {
        throw new ApiV2StoreError(409, "CONFLICT", DUPLICATE_DRAFT_CONFLICT_MESSAGE);
      }

      const verRes = await client.query(
        `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_version
         FROM ${this.schema}.api_v2_scenarios
         WHERE lineage_id = $1`,
        [lineageId],
      );
      const nextVersion = Number(verRes.rows[0]?.next_version ?? 2);

      try {
        const inserted = await client.query(
          `INSERT INTO ${this.schema}.api_v2_scenarios
            (id, project_id, lineage_id, version, asset_kind, status, approved_suite_id, approved_test_case_ids_json, primary_test_case_id, module, name, description, origin, document_json, yaml_content, content_sha256, referenced_endpoint_ids_json, referenced_dataset_ids_json, referenced_component_lineage_ids_json, unanchored_paths_json, bound_refs_sha_json, trace_provider, trace_project_name, trace_id, prompt_version, prompt_sha256, created_by)
           VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7::jsonb, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16::jsonb, $17::jsonb, $18::jsonb, $19::jsonb, '{}'::jsonb, $20, $21, $22, $23, $24, $25)
           RETURNING *`,
          [
            randomUUID(),
            projectId,
            lineageId,
            nextVersion,
            source.asset_kind,
            source.approved_suite_id ?? null,
            JSON.stringify(asStringArray(source.approved_test_case_ids_json)),
            source.primary_test_case_id ?? null,
            String(source.module ?? "default"),
            String(source.name),
            String(source.description ?? ""),
            source.origin,
            JSON.stringify(source.document_json),
            String(source.yaml_content),
            String(source.content_sha256),
            JSON.stringify(asStringArray(source.referenced_endpoint_ids_json)),
            JSON.stringify(asStringArray(source.referenced_dataset_ids_json)),
            JSON.stringify(asStringArray(source.referenced_component_lineage_ids_json)),
            JSON.stringify(asStringArray(source.unanchored_paths_json)),
            String(source.trace_provider ?? ""),
            String(source.trace_project_name ?? ""),
            String(source.trace_id ?? ""),
            String(source.prompt_version ?? ""),
            String(source.prompt_sha256 ?? ""),
            actor,
          ],
        );
        return this.parseScenarioRowBase(inserted.rows[0], []);
      } catch (error) {
        if (isPgUniqueViolation(error, "api_v2_scenarios_one_draft_per_lineage_uq")) {
          throw new ApiV2StoreError(409, "CONFLICT", DUPLICATE_DRAFT_CONFLICT_MESSAGE, {
            cause: error,
          });
        }
        throw error;
      }
    });
  }

  async approveScenario(
    projectId: string,
    draftScenarioId: string,
    actor: string,
  ): Promise<ApiV2ScenarioRecord> {
    return this.withTransaction(async (client) => {
      const preRes = await client.query(
        `SELECT lineage_id
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, draftScenarioId],
      );
      if (preRes.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `场景 ${draftScenarioId} 不存在`);
      }

      const lineageId = String(preRes.rows[0].lineage_id);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `api_v2_lineage:${lineageId}`,
      ]);

      const curRes = await client.query(
        `SELECT *
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, draftScenarioId],
      );
      if (curRes.rowCount !== 1) {
        throw new ApiV2StoreError(404, "NOT_FOUND", `场景 ${draftScenarioId} 不存在`);
      }

      const draft = curRes.rows[0];
      if (draft.status !== "draft") {
        throw new ApiV2StoreError(
          409,
          "CONFLICT",
          "仅草稿（draft）状态的场景允许批准",
        );
      }

      const document = ApiScenarioDocumentV2Schema.parse(draft.document_json);
      const refs = await this.resolveScenarioReferences(client, projectId, document);
      const boundRefsSha = await this.snapshotBoundRefsSha(client, projectId, refs);

      // Atomically supersede prior approved version BEFORE approving this draft
      await client.query(
        `UPDATE ${this.schema}.api_v2_scenarios
         SET status = 'superseded',
             updated_at = NOW()
         WHERE project_id = $1 AND lineage_id = $2 AND status = 'approved'`,
        [projectId, lineageId],
      );

      const approvedRes = await client.query(
        `UPDATE ${this.schema}.api_v2_scenarios
         SET status = 'approved',
             referenced_endpoint_ids_json = $3::jsonb,
             referenced_dataset_ids_json = $4::jsonb,
             referenced_component_lineage_ids_json = $5::jsonb,
             bound_refs_sha_json = $6::jsonb,
             approved_by = $7,
             approved_at = NOW(),
             updated_at = NOW()
         WHERE project_id = $1 AND id = $2 AND status = 'draft'
         RETURNING *`,
        [
          projectId,
          draftScenarioId,
          JSON.stringify(refs.referencedEndpointIds),
          JSON.stringify(refs.referencedDatasetIds),
          JSON.stringify(refs.referencedComponentLineageIds),
          JSON.stringify(boundRefsSha),
          actor,
        ],
      );
      if (approvedRes.rowCount !== 1) {
        throw new ApiV2StoreError(409, "CONFLICT", "批准场景失败，草稿状态已变更");
      }

      return this.parseScenarioRowBase(approvedRes.rows[0], []);
    });
  }

  async deleteDraftScenario(projectId: string, scenarioId: string): Promise<boolean> {
    return this.withTransaction(async (client) => {
      const curRes = await client.query(
        `SELECT lineage_id, status
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, scenarioId],
      );
      if (curRes.rowCount !== 1) return false;

      const lineageId = String(curRes.rows[0].lineage_id);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `api_v2_lineage:${lineageId}`,
      ]);

      const checkRes = await client.query(
        `SELECT status
         FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2`,
        [projectId, scenarioId],
      );
      if (checkRes.rowCount !== 1) return false;
      if (checkRes.rows[0].status !== "draft") {
        throw new ApiV2StoreError(
          409,
          "IMMUTABLE_SCENARIO",
          "仅允许删除草稿（draft）状态的场景",
        );
      }

      const delRes = await client.query(
        `DELETE FROM ${this.schema}.api_v2_scenarios
         WHERE project_id = $1 AND id = $2 AND status = 'draft'`,
        [projectId, scenarioId],
      );
      return (delRes.rowCount ?? 0) > 0;
    });
  }

  async listScenarios(
    projectId: string,
    filter?: {
      assetKind?: ApiAssetKind;
      status?: ApiScenarioStatus;
      approvedSuiteId?: string;
      module?: string;
      includeSuperseded?: boolean;
    },
  ): Promise<ApiV2ScenarioRecord[]> {
    const values: unknown[] = [projectId];
    const conditions = ["project_id = $1"];

    if (filter?.assetKind) {
      values.push(filter.assetKind);
      conditions.push(`asset_kind = $${values.length}`);
    }
    if (filter?.status) {
      values.push(filter.status);
      conditions.push(`status = $${values.length}`);
    } else if (!filter?.includeSuperseded) {
      conditions.push("status != 'superseded'");
    }
    if (filter?.approvedSuiteId) {
      values.push(filter.approvedSuiteId);
      conditions.push(`approved_suite_id = $${values.length}`);
    }
    if (filter?.module?.trim()) {
      values.push(filter.module.trim());
      conditions.push(`module = $${values.length}`);
    }

    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_scenarios
       WHERE ${conditions.join(" AND ")}
       ORDER BY updated_at DESC, version DESC`,
      values,
    );
    return this.hydrateScenariosWithDrift(this.pool, projectId, res.rows);
  }

  async getScenario(projectId: string, scenarioId: string): Promise<ApiV2ScenarioRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_scenarios
       WHERE project_id = $1 AND id = $2`,
      [projectId, scenarioId],
    );
    if (res.rowCount !== 1) return null;
    const hydrated = await this.hydrateScenariosWithDrift(this.pool, projectId, res.rows);
    return hydrated[0] ?? null;
  }

  async getActiveApprovedByLineage(
    projectId: string,
    lineageId: string,
  ): Promise<ApiV2ScenarioRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_scenarios
       WHERE project_id = $1 AND lineage_id = $2 AND status = 'approved'
       LIMIT 1`,
      [projectId, lineageId],
    );
    if (res.rowCount !== 1) return null;
    const hydrated = await this.hydrateScenariosWithDrift(this.pool, projectId, res.rows);
    return hydrated[0] ?? null;
  }

  async listScenarioLineageVersions(
    projectId: string,
    lineageId: string,
  ): Promise<ApiV2ScenarioRecord[]> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_scenarios
       WHERE project_id = $1 AND lineage_id = $2
       ORDER BY version DESC`,
      [projectId, lineageId],
    );
    return this.hydrateScenariosWithDrift(this.pool, projectId, res.rows);
  }

  // ==========================================================================
  // 4. Suites, Suite Runs & Scenario Runs (plus OPA Gate Query)
  // ==========================================================================

  async createSuite(input: CreateSuiteInput): Promise<ApiV2SuiteRecord> {
    const name = input.name.trim();
    if (!name) {
      throw new ApiV2StoreError(400, "INVALID_INPUT", "测试套件名称不能为空");
    }
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.api_v2_suites
        (id, project_id, name, description, approved_suite_id, scenario_lineage_ids_json, before_all_component_refs_json, after_all_component_refs_json, environment_id, stop_on_failure, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11)
       RETURNING *`,
      [
        randomUUID(),
        input.projectId,
        name,
        input.description ?? "",
        input.approvedSuiteId ?? null,
        JSON.stringify(input.scenarioLineageIds ?? []),
        JSON.stringify(input.beforeAllComponentRefs ?? []),
        JSON.stringify(input.afterAllComponentRefs ?? []),
        input.environmentId ?? null,
        Boolean(input.stopOnFailure),
        input.createdBy,
      ],
    );
    return this.parseSuiteRow(res.rows[0]);
  }

  async updateSuite(
    projectId: string,
    suiteId: string,
    patch: UpdateSuitePatch,
  ): Promise<ApiV2SuiteRecord> {
    const existing = await this.getSuite(projectId, suiteId);
    if (!existing) {
      throw new ApiV2StoreError(404, "NOT_FOUND", `测试套件 ${suiteId} 不存在`);
    }
    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!name) {
      throw new ApiV2StoreError(400, "INVALID_INPUT", "测试套件名称不能为空");
    }

    const res = await this.pool.query(
      `UPDATE ${this.schema}.api_v2_suites
       SET name = $3,
           description = $4,
           approved_suite_id = $5,
           scenario_lineage_ids_json = $6::jsonb,
           before_all_component_refs_json = $7::jsonb,
           after_all_component_refs_json = $8::jsonb,
           environment_id = $9,
           stop_on_failure = $10,
           updated_at = NOW()
       WHERE project_id = $1 AND id = $2
       RETURNING *`,
      [
        projectId,
        suiteId,
        name,
        patch.description ?? existing.description,
        patch.approvedSuiteId !== undefined ? patch.approvedSuiteId : existing.approvedSuiteId,
        JSON.stringify(patch.scenarioLineageIds ?? existing.scenarioLineageIds),
        JSON.stringify(patch.beforeAllComponentRefs ?? existing.beforeAllComponentRefs),
        JSON.stringify(patch.afterAllComponentRefs ?? existing.afterAllComponentRefs),
        patch.environmentId !== undefined ? patch.environmentId : existing.environmentId,
        patch.stopOnFailure !== undefined ? Boolean(patch.stopOnFailure) : existing.stopOnFailure,
      ],
    );
    return this.parseSuiteRow(res.rows[0]);
  }

  async deleteSuite(projectId: string, suiteId: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM ${this.schema}.api_v2_suites
       WHERE project_id = $1 AND id = $2`,
      [projectId, suiteId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listSuites(projectId: string): Promise<ApiV2SuiteRecord[]> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_suites
       WHERE project_id = $1
       ORDER BY updated_at DESC`,
      [projectId],
    );
    return res.rows.map((r) => this.parseSuiteRow(r));
  }

  async getSuite(projectId: string, suiteId: string): Promise<ApiV2SuiteRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_suites
       WHERE project_id = $1 AND id = $2`,
      [projectId, suiteId],
    );
    return res.rowCount === 1 ? this.parseSuiteRow(res.rows[0]) : null;
  }

  async createSuiteRun(input: CreateSuiteRunInput): Promise<ApiV2SuiteRunRecord> {
    const startedAt = input.startedAt ? toInputTimestamp(input.startedAt) : new Date().toISOString();
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.api_v2_suite_runs
        (id, project_id, suite_id, suite_name, approved_suite_id, environment_id, run_mode, target_base_url, status, total_scenarios, triggered_by, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'running', $9, $10, $11::timestamptz)
       RETURNING *`,
      [
        randomUUID(),
        input.projectId,
        input.suiteId ?? null,
        input.suiteName,
        input.approvedSuiteId ?? null,
        input.environmentId ?? null,
        input.runMode,
        input.targetBaseUrl,
        Math.max(0, Math.round(input.totalScenarios ?? 0)),
        input.triggeredBy,
        startedAt,
      ],
    );
    return this.parseSuiteRunRow(res.rows[0]);
  }

  async finishSuiteRun(
    projectId: string,
    suiteRunId: string,
    patch: FinishSuiteRunPatch,
  ): Promise<ApiV2SuiteRunRecord | null> {
    const finishedAt = patch.finishedAt ? toInputTimestamp(patch.finishedAt) : new Date().toISOString();
    const res = await this.pool.query(
      `UPDATE ${this.schema}.api_v2_suite_runs
       SET status = $3,
           total_scenarios = COALESCE($4, total_scenarios),
           passed_scenarios = $5,
           failed_scenarios = $6,
           error_scenarios = $7,
           duration_ms = $8,
           before_all_items_json = COALESCE($9::jsonb, before_all_items_json),
           after_all_items_json = COALESCE($10::jsonb, after_all_items_json),
           error_message = $11,
           finished_at = $12::timestamptz
       WHERE project_id = $1 AND id = $2
       RETURNING *`,
      [
        projectId,
        suiteRunId,
        patch.status,
        patch.totalScenarios !== undefined ? Math.max(0, Math.round(patch.totalScenarios)) : null,
        Math.max(0, Math.round(patch.passedScenarios)),
        Math.max(0, Math.round(patch.failedScenarios)),
        Math.max(0, Math.round(patch.errorScenarios ?? 0)),
        Math.max(0, Math.round(patch.durationMs)),
        patch.beforeAllItems !== undefined ? JSON.stringify(patch.beforeAllItems) : null,
        patch.afterAllItems !== undefined ? JSON.stringify(patch.afterAllItems) : null,
        patch.error ?? "",
        finishedAt,
      ],
    );
    return res.rowCount === 1 ? this.parseSuiteRunRow(res.rows[0]) : null;
  }

  async listSuiteRuns(
    projectId?: string,
    filter?: { suiteId?: string; runMode?: ApiRunMode; limit?: number },
  ): Promise<ApiV2SuiteRunRecord[]> {
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (projectId) {
      values.push(projectId);
      conditions.push(`project_id = $${values.length}`);
    }
    if (filter?.suiteId) {
      values.push(filter.suiteId);
      conditions.push(`suite_id = $${values.length}`);
    }
    if (filter?.runMode) {
      values.push(filter.runMode);
      conditions.push(`run_mode = $${values.length}`);
    }
    const limit = Math.min(Math.max(1, Math.round(filter?.limit ?? 100)), 500);
    values.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_suite_runs
       ${whereClause}
       ORDER BY started_at DESC
       LIMIT $${values.length}`,
      values,
    );
    return res.rows.map((r) => this.parseSuiteRunRow(r));
  }

  async getSuiteRun(projectId: string, suiteRunId: string): Promise<ApiV2SuiteRunRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_suite_runs
       WHERE project_id = $1 AND id = $2`,
      [projectId, suiteRunId],
    );
    return res.rowCount === 1 ? this.parseSuiteRunRow(res.rows[0]) : null;
  }

  async saveRun(input: SaveRunInput): Promise<ApiV2RunRecord> {
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.api_v2_runs
        (id, project_id, scenario_id, lineage_id, scenario_version, scenario_name, suite_run_id, environment_id, approved_suite_id, run_mode, target_base_url, status, passed_cases, failed_cases, passed_steps, failed_steps, total_http_requests, duration_ms, items_json, data_cases_json, final_variables_json, error_message, triggered_by, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20::jsonb, $21::jsonb, $22, $23, $24::timestamptz, $25::timestamptz)
       RETURNING *`,
      [
        randomUUID(),
        input.projectId,
        input.scenarioId,
        input.lineageId,
        input.scenarioVersion,
        input.scenarioName,
        input.suiteRunId ?? null,
        input.environmentId ?? null,
        input.approvedSuiteId ?? null,
        input.runMode,
        input.targetBaseUrl,
        input.result.status,
        Math.max(0, Math.round(input.result.passedCases)),
        Math.max(0, Math.round(input.result.failedCases)),
        Math.max(0, Math.round(input.result.passedSteps)),
        Math.max(0, Math.round(input.result.failedSteps)),
        Math.max(0, Math.round(input.result.totalHttpRequests)),
        Math.max(0, Math.round(input.result.durationMs)),
        JSON.stringify(input.result.items ?? []),
        JSON.stringify(input.result.dataCases ?? []),
        JSON.stringify(input.result.finalVariables ?? {}),
        input.result.error ?? "",
        input.triggeredBy,
        toInputTimestamp(input.startedAt),
        toInputTimestamp(input.finishedAt),
      ],
    );
    return this.parseRunRow(res.rows[0]);
  }

  async listRuns(
    projectId?: string,
    filter?: {
      scenarioId?: string;
      lineageId?: string;
      suiteRunId?: string;
      runMode?: ApiRunMode;
      statuses?: Array<"passed" | "failed" | "error">;
      limit?: number;
    },
  ): Promise<ApiV2RunRecord[]> {
    const values: unknown[] = [];
    const conditions: string[] = [];

    if (projectId) {
      values.push(projectId);
      conditions.push(`project_id = $${values.length}`);
    }
    if (filter?.scenarioId) {
      values.push(filter.scenarioId);
      conditions.push(`scenario_id = $${values.length}`);
    }
    if (filter?.lineageId) {
      values.push(filter.lineageId);
      conditions.push(`lineage_id = $${values.length}`);
    }
    if (filter?.suiteRunId) {
      values.push(filter.suiteRunId);
      conditions.push(`suite_run_id = $${values.length}`);
    }
    if (filter?.runMode) {
      values.push(filter.runMode);
      conditions.push(`run_mode = $${values.length}`);
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      values.push(filter.statuses);
      conditions.push(`status = ANY($${values.length}::text[])`);
    }

    const limit = Math.min(Math.max(1, Math.round(filter?.limit ?? 100)), 500);
    values.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_runs
       ${whereClause}
       ORDER BY started_at DESC, created_at DESC
       LIMIT $${values.length}`,
      values,
    );
    return res.rows.map((r) => this.parseRunRow(r));
  }

  async getRun(projectId: string, runId: string): Promise<ApiV2RunRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_runs
       WHERE project_id = $1 AND id = $2`,
      [projectId, runId],
    );
    return res.rowCount === 1 ? this.parseRunRow(res.rows[0]) : null;
  }

  async getRunById(runId: string): Promise<ApiV2RunRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_runs
       WHERE id = $1`,
      [runId],
    );
    return res.rowCount === 1 ? this.parseRunRow(res.rows[0]) : null;
  }

  async listLatestRegressionRunsForSuite(
    projectId: string,
    approvedSuiteId: string,
  ): Promise<ApiV2RunRecord[]> {
    const res = await this.pool.query(
      `SELECT *
       FROM (
         SELECT DISTINCT ON (r.lineage_id) r.*
         FROM ${this.schema}.api_v2_runs r
         INNER JOIN ${this.schema}.api_v2_scenarios s
           ON s.project_id = r.project_id
          AND s.id = r.scenario_id
          AND s.lineage_id = r.lineage_id
          AND s.status = 'approved'
          AND s.asset_kind = 'testcase'
          AND s.approved_suite_id = $2
         WHERE r.project_id = $1
           AND r.run_mode = 'regression'
           AND r.approved_suite_id = $2
         ORDER BY r.lineage_id, r.finished_at DESC, r.started_at DESC, r.created_at DESC, r.id DESC
       ) latest
       ORDER BY latest.finished_at DESC, latest.started_at DESC`,
      [projectId, approvedSuiteId],
    );
    return res.rows.map((r) => this.parseRunRow(r));
  }

  // ==========================================================================
  // 5. Contract Runs & Background Jobs
  // ==========================================================================

  async saveContractRun(input: SaveContractRunInput): Promise<ApiV2ContractRunRecord> {
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.api_v2_contract_runs
        (id, project_id, spec_id, spec_name, spec_revision, approved_suite_id, environment_id, run_mode, target_base_url, status, passed_checks, failed_checks, duration_ms, items_json, summary_json, error_message, triggered_by, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16, $17, $18::timestamptz, $19::timestamptz)
       RETURNING *`,
      [
        randomUUID(),
        input.projectId,
        input.specId,
        input.specName,
        input.specRevision,
        input.approvedSuiteId ?? null,
        input.environmentId ?? null,
        input.runMode,
        input.targetBaseUrl,
        input.status,
        Math.max(0, Math.round(input.passedChecks)),
        Math.max(0, Math.round(input.failedChecks)),
        Math.max(0, Math.round(input.durationMs)),
        JSON.stringify(input.items ?? []),
        JSON.stringify(input.summary ?? {}),
        input.error ?? "",
        input.triggeredBy,
        toInputTimestamp(input.startedAt),
        toInputTimestamp(input.finishedAt),
      ],
    );
    return this.parseContractRunRow(res.rows[0]);
  }

  async listContractRuns(
    projectId?: string,
    filter?: {
      specId?: string;
      approvedSuiteId?: string;
      runMode?: ApiRunMode;
      statuses?: Array<"passed" | "failed" | "error">;
      limit?: number;
    },
  ): Promise<ApiV2ContractRunRecord[]> {
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (projectId) {
      values.push(projectId);
      conditions.push(`project_id = $${values.length}`);
    }
    if (filter?.specId) {
      values.push(filter.specId);
      conditions.push(`spec_id = $${values.length}`);
    }
    if (filter?.approvedSuiteId) {
      values.push(filter.approvedSuiteId);
      conditions.push(`approved_suite_id = $${values.length}`);
    }
    if (filter?.runMode) {
      values.push(filter.runMode);
      conditions.push(`run_mode = $${values.length}`);
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      values.push(filter.statuses);
      conditions.push(`status = ANY($${values.length}::text[])`);
    }

    const limit = Math.min(Math.max(1, Math.round(filter?.limit ?? 100)), 500);
    values.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_contract_runs
       ${whereClause}
       ORDER BY started_at DESC, created_at DESC
       LIMIT $${values.length}`,
      values,
    );
    return res.rows.map((r) => this.parseContractRunRow(r));
  }

  async getContractRun(
    projectId: string,
    runId: string,
  ): Promise<ApiV2ContractRunRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_contract_runs
       WHERE project_id = $1 AND id = $2`,
      [projectId, runId],
    );
    return res.rowCount === 1 ? this.parseContractRunRow(res.rows[0]) : null;
  }

  async getContractRunById(runId: string): Promise<ApiV2ContractRunRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_contract_runs
       WHERE id = $1`,
      [runId],
    );
    return res.rowCount === 1 ? this.parseContractRunRow(res.rows[0]) : null;
  }

  async listLatestRegressionContractRunsForSuite(
    projectId: string,
    approvedSuiteId: string,
  ): Promise<ApiV2ContractRunRecord[]> {
    const res = await this.pool.query(
      `SELECT *
       FROM (
         SELECT DISTINCT ON (spec_id) *
         FROM ${this.schema}.api_v2_contract_runs
         WHERE project_id = $1
           AND approved_suite_id = $2
           AND run_mode = 'regression'
         ORDER BY spec_id, finished_at DESC, started_at DESC, created_at DESC, id DESC
       ) latest
       ORDER BY latest.finished_at DESC, latest.started_at DESC`,
      [projectId, approvedSuiteId],
    );
    return res.rows.map((r) => this.parseContractRunRow(r));
  }

  async createJob(input: CreateJobInput): Promise<ApiV2JobRecord> {
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.api_v2_jobs
        (id, project_id, kind, status, stage, stage_detail, progress, metadata_json, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       RETURNING *`,
      [
        randomUUID(),
        input.projectId,
        input.kind,
        input.status ?? "running",
        input.stage ?? "",
        input.stageDetail ?? "",
        Math.min(100, Math.max(0, Math.round(input.progress ?? 0))),
        JSON.stringify(input.metadata ?? {}),
        input.createdBy,
      ],
    );
    return this.parseJobRow(res.rows[0]);
  }

  async updateJobProgress(
    projectId: string,
    jobId: string,
    patch: {
      status?: "pending" | "running";
      stage?: string;
      stageDetail?: string;
      progress?: number;
      metadata?: Record<string, unknown>;
    },
  ): Promise<ApiV2JobRecord | null> {
    const res = await this.pool.query(
      `UPDATE ${this.schema}.api_v2_jobs
       SET status = COALESCE($3, status),
           stage = COALESCE($4, stage),
           stage_detail = COALESCE($5, stage_detail),
           progress = COALESCE($6, progress),
           metadata_json = CASE
             WHEN $7::jsonb IS NULL THEN metadata_json
             ELSE metadata_json || $7::jsonb
           END,
           updated_at = NOW()
       WHERE project_id = $1 AND id = $2 AND status IN ('pending', 'running')
       RETURNING *`,
      [
        projectId,
        jobId,
        patch.status ?? null,
        patch.stage ?? null,
        patch.stageDetail ?? null,
        patch.progress !== undefined ? Math.min(100, Math.max(0, Math.round(patch.progress))) : null,
        patch.metadata !== undefined ? JSON.stringify(patch.metadata) : null,
      ],
    );
    return res.rowCount === 1 ? this.parseJobRow(res.rows[0]) : null;
  }

  async completeJob(
    projectId: string,
    jobId: string,
    result?: Record<string, unknown>,
    stageDetail?: string,
  ): Promise<ApiV2JobRecord | null> {
    const res = await this.pool.query(
      `UPDATE ${this.schema}.api_v2_jobs
       SET status = 'completed',
           progress = 100,
           stage = 'completed',
           stage_detail = COALESCE($3, stage_detail),
           result_json = $4::jsonb,
           error = '',
           updated_at = NOW(),
           finished_at = NOW()
       WHERE project_id = $1 AND id = $2
       RETURNING *`,
      [
        projectId,
        jobId,
        stageDetail ?? null,
        result !== undefined ? JSON.stringify(result) : null,
      ],
    );
    return res.rowCount === 1 ? this.parseJobRow(res.rows[0]) : null;
  }

  async failJob(
    projectId: string,
    jobId: string,
    error: string,
    stageDetail?: string,
  ): Promise<ApiV2JobRecord | null> {
    const res = await this.pool.query(
      `UPDATE ${this.schema}.api_v2_jobs
       SET status = 'failed',
           stage = 'failed',
           stage_detail = COALESCE($3, stage_detail),
           error = $4,
           updated_at = NOW(),
           finished_at = NOW()
       WHERE project_id = $1 AND id = $2
       RETURNING *`,
      [projectId, jobId, stageDetail ?? null, error],
    );
    return res.rowCount === 1 ? this.parseJobRow(res.rows[0]) : null;
  }

  async getJob(projectId: string, jobId: string): Promise<ApiV2JobRecord | null> {
    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_jobs
       WHERE project_id = $1 AND id = $2`,
      [projectId, jobId],
    );
    return res.rowCount === 1 ? this.parseJobRow(res.rows[0]) : null;
  }

  async listJobs(
    projectId: string,
    filter?: { kind?: string; status?: ApiV2JobStatus; limit?: number },
  ): Promise<ApiV2JobRecord[]> {
    const values: unknown[] = [projectId];
    const conditions = ["project_id = $1"];
    if (filter?.kind) {
      values.push(filter.kind);
      conditions.push(`kind = $${values.length}`);
    }
    if (filter?.status) {
      values.push(filter.status);
      conditions.push(`status = $${values.length}`);
    }
    const limit = Math.min(Math.max(1, Math.round(filter?.limit ?? 50)), 200);
    values.push(limit);

    const res = await this.pool.query(
      `SELECT *
       FROM ${this.schema}.api_v2_jobs
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC
       LIMIT $${values.length}`,
      values,
    );
    return res.rows.map((r) => this.parseJobRow(r));
  }
}
