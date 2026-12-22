# TestMesh 接口自动化 V2（四层解耦架构）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build TestMesh API Automation V2 as a 4-layer decoupled workbench (`API 库` → `测试数据` → `TestCase & 公共组件` → `Test Suite` + `契约探索`) unified inside the main Node/TS server (`3011`) and PostgreSQL `testmesh_business`, retiring standalone Python FastAPI (`8000`) and legacy SQLite API storage, with a realistic StarMall V2.5 sandbox API for end-to-end verification.

**Architecture:** All API specs, reusable endpoints, named datasets, versioned scenarios/components, test suites, execution runs, Schemathesis contract runs, and background jobs persist in PostgreSQL (`server/api-testing-v2/store.ts`). A pure TypeScript deterministic HTTP runner (`server/api-testing-v2/runner.ts`) resolves `endpoint_ref`, `dataset_ref`, `setup`/`teardown`/`include` components, built-in generators (`${uuid()}`/`${timestamp()}`/`${now_iso()}`), safe expressions (zero `eval`), JSONPath/OpenAPI Schema assertions, and sensitive header redaction. AI generation and AI failure repair run asynchronously via `api_v2_jobs` with Phoenix tracing, while downstream `QualityManagement`, `ExecutionCenter`, and `FailureTriage` consume V2 regression evidence directly.

**Tech Stack:** TypeScript 6, Node 22+, Express 5, PostgreSQL (`pg`), Zod 4, `yaml`, `@langchain/core`, `@arizeai/phoenix-otel`, React 19, Ant Design 5 (Vercel Geist dark/light tokens), Vitest 4, Schemathesis CLI 4.29.3.

**Spec:** `docs/superpowers/specs/2026-12-18-api-automation-v2-design.md`

---

## Global Constraints

- Single Node/TS runtime on port `3011` and PostgreSQL schema `testmesh_business` (retire `backend/` FastAPI port `8000` and legacy SQLite API routes).
- OpenAPI 3.x (`3.0.x` / `3.1.x`) only; Swagger 2.0 must fail explicitly with a clear conversion message.
- Zero credential persistence in PostgreSQL, YAML, or `items_json`: runtime auth headers (`authorization`, `cookie`, `set-cookie`, `proxy-authorization`, `*token*`, `*secret*`, `*password*`, `*api[-_]?key*`) are injected only in memory and redacted to `***REDACTED***` before persistence.
- Relative request paths only (must start with `/`, must not contain `://`); target `baseUrl` comes exclusively from `project_environments` validated by `validateTargetBaseUrl`; URL-imported OpenAPI enforces `http:`/`https:`, no embedded credentials, `≤ 2 MB`, `10s` timeout.
- Zero `eval` / `new Function` / arbitrary script execution; hard runtime caps: YAML ≤ 512 KB, HTTP requests ≤ 500/run, `foreach` ≤ 100 items, control/component nesting ≤ 3 levels.
- Scenario linear version lineage (`lineage_id`, `UNIQUE (lineage_id, version)`, at most 1 `draft` per lineage); approving `v2` atomically marks previous `approved` `v1` as `superseded`; approval snapshots upstream endpoint/dataset/component SHA-256 into `bound_refs_sha_json` to detect drift without mutating frozen records.
- OPA Quality Gate (`QualityManagementService`) counts ONLY `run_mode = 'regression'` runs matching `approved_suite_id = plan.approvedTestCaseVersionId`, taking the latest regression run per active `approved` scenario lineage (counted by data-driven case rows or 1 per scenario) and latest formal contract run per spec.
- UI follows `testmesh-ui-design-system` (Vercel Geist dark/light, global top-nav `projectId`, no fake operator/approver text inputs, zero console errors, zero horizontal overflow).

## Review Focus

1. **Cyclic component includes (`A -> B -> A`) or nesting > 3 levels**: runner and validator must reject cycles and depth > 3 deterministically before issuing HTTP calls (pinned in Task 2).
2. **Sensitive header leakage on failed/errored HTTP steps**: runtime `Authorization`/`Cookie`/`X-Api-Key` headers must be redacted even when the remote server times out, resets, or returns 5xx (pinned in Task 2).
3. **Upstream endpoint/dataset update drift on already-approved TestCase**: updating an endpoint or dataset must keep `endpoint.id` stable, surface `upstreamChanged: true` on referencing approved TestCases, and preserve historical `api_v2_runs` request/response snapshots untouched (pinned in Task 3).
4. **Concurrent or duplicate approval / draft derivation on the same lineage**: PostgreSQL advisory lock + unique index must prevent two simultaneous drafts or two co-active `approved` versions in the same `lineage_id` (pinned in Task 3).
5. **Exploratory Schemathesis run without `approved_suite_id` vs OPA `deny`**: unlinked Schemathesis runs must be forced to `run_mode = 'debug'` and ignored by `QualityManagementService.snapshot()` so ad-hoc fuzzing never deadlocks release gates (pinned in Task 7).

---

## File Structure Map

### Backend (Create)
- `server/api-testing-v2/schema.ts` — Zod schemas (`ApiScenarioDocumentV2Schema`, steps, assertions, datasets, endpoints, suites, runs, jobs), `testmesh-api/v2` YAML bidirectional codec, reference extractor, sensitive header redactor.
- `server/api-testing-v2/openapi-parser.ts` — OpenAPI 3.x parser with local `$ref` resolution, rich operation metadata (`parameters`, `requestBodySchema`, `responseSchemas`, example body builder), and `(method, path)` template matcher.
- `server/api-testing-v2/expression.ts` — Pure TS safe condition parser/evaluator, template interpolator, built-in generators (`${uuid()}`, `${timestamp()}`, `${timestamp_ms()}`, `${now_iso()}`, `${random_int(min,max)}`), JSONPath evaluator, and JSON Schema validator.
- `server/api-testing-v2/runner.ts` — Deterministic HTTP scenario & suite runner (resolves `endpoint_ref`, `dataset_ref`, `setup`/`teardown`/`include` components, `before_all`/`after_all`, retries, assertions, redaction, 500-request cap).
- `server/api-testing-v2/store.ts` — `ApiAutomationV2PostgresStore` managing 9 PostgreSQL tables (`api_v2_specs`, `api_v2_endpoints`, `api_v2_datasets`, `api_v2_scenarios`, `api_v2_suites`, `api_v2_suite_runs`, `api_v2_runs`, `api_v2_contract_runs`, `api_v2_jobs`), drift detection, and startup orphan recovery.
- `server/api-testing-v2/schemathesis-runner.ts` — PostgreSQL-backed async Schemathesis runner reusing `api_v2_specs` and `api_v2_contract_runs`.
- `server/api-testing-v2/ai-generator.ts` — Phoenix-traced AI Endpoint Discovery, parallel batched AI Scenario Orchestration from frozen Test Design V2 suites, and AI 1-click failure repair.
- `server/routes/api-automation-v2.ts` — All `/api/api-v2/*` Express routes (auth/RBAC enforced, async `202 { job }` for long operations).

### Backend (Modify / Retire)
- `server/routes/context.ts` & `server/index.ts` — Instantiate `ApiAutomationV2PostgresStore`, run `setup()`, wire `registerApiAutomationV2Routes`.
- `server/quality-management/postgres-store.ts` & `server/quality-management/service.ts` — Read latest regression `api_v2_runs` and `api_v2_contract_runs` scoped to `approved_suite_id`.
- `server/executions.ts` & `server/routes/execution-automation.ts` — Merge V2 runs into `GET /api/executions`, remove legacy SQLite `/api/api-automation/*` routes.
- `server/failure-triage/schema.ts`, `postgres-store.ts`, `service.ts`, `evidence.ts` — Add `api_v2_scenario` and `api_v2_contract` run kinds.
- `server/routes/system-admin.ts`, `src/WorkbenchDashboard.tsx` — Remove dead `FastAPI Runner (8000)` probe.
- Delete: `backend/`, `requirements-fastapi.txt`, `scripts/start-fastapi.ps1`, `scripts/setup-fastapi.ps1`, `scripts/test-fastapi.ps1`; update `scripts/start-stack.ps1` & `package.json`.

### StarMall Sandbox Target (Create)
- `examples/starmall-api-sandbox/openapi.yaml` — OpenAPI 3.0.3 spec for StarMall V2.5 6 core endpoints.
- `examples/starmall-api-sandbox/server.mjs` — Zero-dependency local Node HTTP server (port `3901`) implementing the 6 endpoints + 2 intentional defects (`CROSS_BORDER` refund acceptance & `summary > 500` missing rejection).

### Frontend (Create / Modify / Retire)
- `src/api-testing-v2/types.ts` — Frontend TypeScript interfaces & JSON fetch helper.
- `src/api-testing-v2/ApiLibraryTab.tsx` — Tab 1 (`API 库`: OpenAPI sync/upload/URL, AI discover, manual create/edit, Quick Send, impact list).
- `src/api-testing-v2/DatasetsTab.tsx` — Tab 2 (`测试数据`: reusable dataset table & row JSON editor, impact list).
- `src/api-testing-v2/TestCaseTab.tsx` — Tab 3 (`TestCase`: scenario + shared component directory, AI generate drawer, visual step editor + YAML dual view, debug runner, AI fix, approve/derive, step replay + FailureDiagnosis).
- `src/api-testing-v2/TestSuiteTab.tsx` — Tab 4 (`Test Suite`: suite composer with `before_all`/`after_all`, concurrent regression run, suite run history).
- `src/api-testing-v2/ContractExploreTab.tsx` — Tab 5 (`契约探索`: async Schemathesis fuzzing + curl reproduction).
- `src/ApiTestingV2Workbench.tsx` — 5-Tab Geist shell with global `projectId` and persistent async job banner.
- Modify `src/App.tsx` (mount `ApiTestingV2Workbench` with `projectId` & `effectiveModelLabel`) & `src/styles.css`.
- Delete `src/ApiTesting.tsx` & `src/ApiScenarioTesting.tsx`.

### Tests (Create / Update)
- `tests/api-testing-v2-runner.test.ts` — Unit tests for schema/YAML codec, OpenAPI 3.x parser, safe expressions, generators, JSONPath/JSON Schema, runner execution, cycle/depth caps, redaction.
- `tests/api-testing-v2-store.test.ts` — Live PostgreSQL integration tests for all 9 tables, endpoint upsert, lineage/supersede/drift, suite runs, job orphan recovery.
- `tests/api-testing-v2-ai.test.ts` — Mocked LLM unit tests for AI endpoint discovery, batch scenario generation with retry, AI failure fix.
- `tests/starmall-api-sandbox.test.ts` — Smoke tests against `examples/starmall-api-sandbox/server.mjs` proving normal paths pass and both intentional defects reproduce.
- Update `tests/quality-management.test.ts`, `tests/failure-triage.test.ts`, `tests/app-smoke.test.tsx`.

---

### Task 1: Protocol Schema, OpenAPI 3.x Rich Parser & YAML Bidirectional Codec

**Files:**
- Create: `server/api-testing-v2/schema.ts`
- Create: `server/api-testing-v2/openapi-parser.ts`
- Test: `tests/api-testing-v2-runner.test.ts`

**Interfaces:**
- Consumes: `validateTargetBaseUrl` from `server/openapi.ts`, `yaml` package, `zod`.
- Produces:
  - `API_V2_YAML_FORMAT = "testmesh-api/v2"`
  - `ApiScenarioDocumentV2Schema`, `ApiScenarioDocumentV2`, `ApiStepV2`, `ApiAssertionV2`, `ApiCaptureV2`, `ApiDatasetRowV2Schema`, `ApiEndpointInputSchema`, `RuntimeAuthInputSchema`
  - `parseScenarioYamlV2(yamlContent: string): ApiScenarioDocumentV2`
  - `serializeScenarioYamlV2(doc: ApiScenarioDocumentV2): string`
  - `redactHeaders(headers: Record<string, string>): Record<string, string>`
  - `parseOpenApi3Rich(content: string): { name: string; version: string; operations: ParsedOpenApiOperationV2[] }`
  - `matchEndpointPathTemplate(templatePath: string, concretePath: string): boolean`

- [ ] **Step 1: Write failing tests in `tests/api-testing-v2-runner.test.ts`** covering:
  - `parseScenarioYamlV2` ↔ `serializeScenarioYamlV2` round-trip preserving `endpoint_ref`, `dataset_ref`, `setup_refs`, `teardown_refs`, `condition`, `foreach`, `include`, and `json_schema` assertions.
  - Rejecting absolute URLs (`https://...`) in `request.path`, YAML > 512 KB, invalid variable names, and nesting > 3 levels.
  - `parseOpenApi3Rich` resolving local `#/components/schemas/...` `$ref`, extracting request/response schemas and building a default JSON example body, and rejecting `swagger: "2.0"` with an explicit conversion message.
  - `matchEndpointPathTemplate("/v1/orders/{order_id}", "/v1/orders/O_014") === true` and `redactHeaders` redacting `Authorization`, `Cookie`, `X-API-Key` while preserving `X-Request-Id`.
- [ ] **Step 2: Run test to verify failure**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-runner.test.ts --pool=forks --maxWorkers=1`
  Expected: FAIL (modules not found).
- [ ] **Step 3: Implement `server/api-testing-v2/schema.ts` and `server/api-testing-v2/openapi-parser.ts`** with exact signatures above, strict Zod schemas, max-depth validator (≤ 3), and local `$ref` dereferencing with cycle protection.
- [ ] **Step 4: Run test to verify pass**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-runner.test.ts --pool=forks --maxWorkers=1`
  Expected: PASS.

---

### Task 2: Safe Expression Engine, JSONPath/JSON-Schema Evaluator & Deterministic HTTP Runner

**Files:**
- Create: `server/api-testing-v2/expression.ts`
- Create: `server/api-testing-v2/runner.ts`
- Test: `tests/api-testing-v2-runner.test.ts`

**Interfaces:**
- Consumes: `ApiScenarioDocumentV2`, `redactHeaders` from Task 1.
- Produces:
  - `interpolateValue(template: unknown, vars: Record<string, unknown>, generatorCtx?: GeneratorContext): unknown`
  - `evaluateCondition(expr: string, vars: Record<string, unknown>): boolean`
  - `evaluateJsonPath(target: unknown, expression: string): unknown[]`
  - `validateJsonSchemaSubset(data: unknown, schema: Record<string, unknown>): { valid: boolean; errors: string[] }`
  - `runApiScenarioV2(input: RunApiScenarioV2Input): Promise<ApiScenarioRunExecutionResult>`

- [ ] **Step 1: Add failing tests to `tests/api-testing-v2-runner.test.ts`** covering:
  - Type-preserving single-expression interpolation (`"${amount}"` → number `500`), embedded string interpolation (`"/orders/${id}"`), and built-in generators (`${uuid()}`, `${timestamp()}`, `${timestamp_ms()}`, `${now_iso()}`, `${random_int(1,10)}`).
  - Safe condition evaluation (`==`, `!=`, `>`, `<`, `in`, `not in`, `contains`, `exists`, `and`, `or`, `not`, parentheses) and explicit rejection of function calls/injection attempts (`process.exit()`, `__proto__`).
  - Against an ephemeral `node:http` local server: multi-step execution resolving `endpoint_ref` from an in-memory endpoint map, `dataset_ref` row iteration (`continue_on_failure`), `setup_refs` + `include` + `teardown_refs` (teardown runs even on step failure!), `json_schema` assertion pass & fail, cyclic component include rejection (`A -> B -> A`), 500-request cap rejection, and sensitive header redaction even on HTTP 500 / timeout errors.
- [ ] **Step 2: Run test to verify failure**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-runner.test.ts --pool=forks --maxWorkers=1`
  Expected: FAIL.
- [ ] **Step 3: Implement `server/api-testing-v2/expression.ts` and `server/api-testing-v2/runner.ts`** (pure recursive-descent condition parser with zero `eval`; JSONPath supporting root `$`, dot/bracket keys, array index `[0]` and wildcard `[*]`; JSON Schema validator supporting `type`, `required`, `properties`, `items`, `enum`, `minimum`/`maximum`, `minLength`/`maxLength`, `nullable`, `oneOf`/`anyOf`; `fetch`-based HTTP execution with AbortSignal timeout, retries, delay, 32 KB response body cap, and mandatory header redaction).
- [ ] **Step 4: Run test to verify pass**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-runner.test.ts --pool=forks --maxWorkers=1`
  Expected: PASS.

---

### Task 3: PostgreSQL Store (`ApiAutomationV2PostgresStore`) & Drift/Lineage Engine

**Files:**
- Create: `server/api-testing-v2/store.ts`
- Test: `tests/api-testing-v2-store.test.ts`

**Interfaces:**
- Consumes: `pg.Pool`, `ApiScenarioDocumentV2`, `ParsedOpenApiOperationV2`, `ApiScenarioRunExecutionResult` from Tasks 1–2.
- Produces: `ApiAutomationV2PostgresStore` with:
  - `setup(): Promise<void>` (idempotent DDL for `api_v2_specs`, `api_v2_endpoints`, `api_v2_datasets`, `api_v2_scenarios`, `api_v2_suites`, `api_v2_suite_runs`, `api_v2_runs`, `api_v2_contract_runs`, `api_v2_jobs` + orphan `running` job recovery)
  - Spec & Endpoint methods: `importOpenApiSpec`, `listSpecs`, `getSpec`, `upsertEndpoint`, `updateEndpoint`, `deleteEndpoint`, `listEndpoints`, `getEndpoint`, `findReferencingScenariosForEndpoint`
  - Dataset methods: `createDataset`, `updateDataset`, `deleteDataset`, `listDatasets`, `getDataset`, `findReferencingScenariosForDataset`
  - Scenario/Component methods: `createScenarioDraft`, `updateScenarioDraft`, `deriveDraftFromApproved`, `approveScenario` (atomic supersede of prior `approved` in same `lineage_id`, snapshots `bound_refs_sha_json`), `deleteDraftScenario`, `listScenarios` (computes live `upstreamChanged` & `changedRefs`!), `getScenario`, `getActiveApprovedByLineage`
  - Suite & Run methods: `createSuite`, `updateSuite`, `deleteSuite`, `listSuites`, `getSuite`, `createSuiteRun`, `finishSuiteRun`, `listSuiteRuns`, `saveRun`, `listRuns`, `getRun`, `listLatestRegressionRunsForSuite` (OPA query!)
  - Contract Run & Job methods: `saveContractRun`, `listContractRuns`, `getContractRun`, `listLatestRegressionContractRunsForSuite`, `createJob`, `updateJobProgress`, `completeJob`, `failJob`, `getJob`, `listJobs`

- [ ] **Step 1: Write failing live-PostgreSQL integration test in `tests/api-testing-v2-store.test.ts`** (isolated temporary schema `td_api_v2_test_*`, cleaned up in `finally`) covering:
  - OpenAPI spec import upserting endpoints by `(project_id, method, path)` and keeping `endpoint.id` stable on re-import.
  - Dataset CRUD + referencing scenario lookup.
  - Linear lineage: create `v1` draft → approve `v1` (records `bound_refs_sha_json`) → updating referenced endpoint flips `upstreamChanged = true` on `v1` → derive `v2` draft → reject creating a second concurrent draft in same lineage → approve `v2` atomically sets `v1.status = 'superseded'`.
  - OPA query `listLatestRegressionRunsForSuite`: ignores `debug` runs, ignores `superseded` scenarios, returns only the latest `regression` run per active `approved` lineage (so a fixed failure no longer blocks).
  - Job lifecycle + `setup()` marking stale `running` jobs as `failed`.
- [ ] **Step 2: Run test to verify failure**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-store.test.ts --pool=forks --maxWorkers=1`
  Expected: FAIL.
- [ ] **Step 3: Implement `server/api-testing-v2/store.ts`** using PostgreSQL transactions and `pg_advisory_xact_lock` for lineage version sequencing.
- [ ] **Step 4: Run test to verify pass**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-store.test.ts --pool=forks --maxWorkers=1`
  Expected: PASS.

---

### Task 4: Schemathesis PostgreSQL Adapter & Async Runner

**Files:**
- Create: `server/api-testing-v2/schemathesis-runner.ts`
- Test: `tests/api-testing-v2-runner.test.ts` (append Schemathesis XML/command builder tests)

**Interfaces:**
- Consumes: `ApiAutomationV2PostgresStore` (Task 3), `SCHEMATHESIS_VERSION` / `parseJUnitReport` patterns from `server/schemathesis.ts`.
- Produces:
  - `runSchemathesisV2(input: RunSchemathesisV2Input, store: ApiAutomationV2PostgresStore): Promise<ApiV2ContractRunRecord>`
  - Enforces `run_mode = approvedSuiteId ? (requestedMode ?? 'regression') : 'debug'` (unlinked exploratory runs are ALWAYS `debug`!).

- [ ] **Step 1: Add failing unit tests** verifying command construction (`--include-path-regex` / operation filters, temporary auth headers never stored in result, unlinked runs forced to `debug`, JUnit failure extraction with `curl` reproduction).
- [ ] **Step 2: Run test to verify failure.**
- [ ] **Step 3: Implement `server/api-testing-v2/schemathesis-runner.ts`** (spawning local `.venv/Scripts/schemathesis.exe` or `schemathesis`, writing spec to temp file, cleaning up temp file in `finally`, redacting auth headers from `runner_output`, saving to `api_v2_contract_runs`).
- [ ] **Step 4: Run test to verify pass.**

---

### Task 5: AI Endpoint Discovery, Batch Scenario Orchestrator & AI Failure Repair

**Files:**
- Create: `server/api-testing-v2/ai-generator.ts`
- Test: `tests/api-testing-v2-ai.test.ts`

**Interfaces:**
- Consumes: `createChatModel` from `server/llm/model-factory.ts`, `traceAgent` / `currentPhoenixTraceReference` from `server/observability/phoenix.ts`, `ApiScenarioDocumentV2Schema` / `serializeScenarioYamlV2` from Task 1, `EffectiveModelSettings`.
- Produces:
  - `API_V2_PROMPT_VERSIONS` & `computeApiV2PromptSha256`
  - `discoverApiEndpointsWithAi(input): Promise<{ endpoints: ApiEndpointInput[]; usage; observability; promptVersion; promptSha256 }>`
  - `generateApiScenariosFromSuiteV2(input): Promise<{ generated: Array<{ testCaseId: string; module: string; document: ApiScenarioDocumentV2; yamlContent: string; unanchoredPaths: string[] }>; suggestedDatasets: ApiDatasetInput[]; usage; observability; promptVersion; promptSha256 }>`
  - `repairApiScenarioWithAi(input): Promise<{ document: ApiScenarioDocumentV2; yamlContent: string; changeSummary: string; usage; observability }>`

- [ ] **Step 1: Write failing tests in `tests/api-testing-v2-ai.test.ts`** (mocking `createChatModel`) verifying:
  - `discoverApiEndpointsWithAi` extracts structured `method`/`path`/`requestSchema`/`responseSchemas` from StarMall-style Markdown contracts.
  - `generateApiScenariosFromSuiteV2` maps each selected V2 TestCase to a validated scenario referencing existing `endpoint_ref`s, retries once when the first LLM response violates YAML/path rules, flags unanchored paths when no OpenAPI matches, and rejects silent dropping of missing TestCases.
  - `repairApiScenarioWithAi` consumes failed debug run evidence and produces a valid patched `ApiScenarioDocumentV2` + `changeSummary`.
- [ ] **Step 2: Run test to verify failure**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-ai.test.ts --pool=forks --maxWorkers=1`
  Expected: FAIL.
- [ ] **Step 3: Implement `server/api-testing-v2/ai-generator.ts`** with 4-way bounded parallel batching (≤ 6 cases/batch), deterministic validation retry (max 2 retries), `onProgress` callback, and Phoenix `traceAgent` wrapping.
- [ ] **Step 4: Run test to verify pass**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-ai.test.ts --pool=forks --maxWorkers=1`
  Expected: PASS.

---

### Task 6: Express API V2 Routes & Server Context Wiring

**Files:**
- Create: `server/routes/api-automation-v2.ts`
- Modify: `server/routes/context.ts`
- Modify: `server/index.ts`

**Interfaces:**
- Consumes: `ApiAutomationV2PostgresStore`, `runApiScenarioV2`, `runSchemathesisV2`, `discoverApiEndpointsWithAi`, `generateApiScenariosFromSuiteV2`, `repairApiScenarioWithAi`, `projectConfigStore`, `knowledgeStore`, `testDesignV2Store`, `requirementAnalysisStore`, `systemSettingsStore`.
- Produces REST endpoints under `/api/api-v2/*` (all project-RBAC checked):
  - **API 库**: `GET /api/api-v2/specs`, `POST /api/api-v2/specs/upload`, `POST /api/api-v2/specs/import-url`, `POST /api/api-v2/specs/sync-knowledge`, `GET /api/api-v2/endpoints`, `POST /api/api-v2/endpoints`, `PUT /api/api-v2/endpoints/:id`, `DELETE /api/api-v2/endpoints/:id`, `POST /api/api-v2/endpoints/:id/quick-send`, `POST /api/api-v2/jobs/discover-endpoints` (`202`)
  - **测试数据**: `GET /api/api-v2/datasets`, `POST /api/api-v2/datasets`, `PUT /api/api-v2/datasets/:id`, `DELETE /api/api-v2/datasets/:id`
  - **TestCase & 公共组件**: `GET /api/api-v2/scenarios`, `GET /api/api-v2/scenarios/:id`, `POST /api/api-v2/scenarios`, `PUT /api/api-v2/scenarios/:id`, `POST /api/api-v2/scenarios/:id/derive`, `POST /api/api-v2/scenarios/:id/approve`, `DELETE /api/api-v2/scenarios/:id`, `POST /api/api-v2/scenarios/:id/run` (supports `runMode: 'debug' | 'regression'`), `POST /api/api-v2/scenarios/:id/ai-fix`, `POST /api/api-v2/jobs/generate-scenarios` (`202`), `GET /api/api-v2/runs`
  - **Test Suite**: `GET /api/api-v2/suites`, `POST /api/api-v2/suites`, `PUT /api/api-v2/suites/:id`, `DELETE /api/api-v2/suites/:id`, `POST /api/api-v2/suites/:id/run` (`202`), `GET /api/api-v2/suite-runs`
  - **契约探索 & 后台任务**: `GET /api/api-v2/contract-runs`, `POST /api/api-v2/jobs/schemathesis` (`202`), `GET /api/api-v2/jobs`, `GET /api/api-v2/jobs/:id`

- [ ] **Step 1: Implement `server/routes/api-automation-v2.ts`** enforcing `PROJECT_WRITE_ROLES` / `PROJECT_APPROVER_ROLES`, SSRF-checked URL import, `actor = request.user!.displayName || request.user!.username`, and non-blocking async job execution.
- [ ] **Step 2: Wire `apiAutomationV2Store` into `server/routes/context.ts` and `server/index.ts`** (call `await apiAutomationV2Store.setup()` at boot and register `registerApiAutomationV2Routes(routeContext)`).
- [ ] **Step 3: Verify TypeScript compiles cleanly**
  Run: `node .\node_modules\typescript\bin\tsc -p tsconfig.server.json --noEmit`
  Expected: exit 0.

---

### Task 7: Downstream Convergence (`QualityManagement`, `ExecutionCenter`, `FailureTriage`, `system-admin`) & Legacy FastAPI/SQLite Retirement

**Files:**
- Modify: `server/quality-management/postgres-store.ts`, `server/quality-management/service.ts`
- Modify: `server/executions.ts`, `server/routes/execution-automation.ts`
- Modify: `server/failure-triage/schema.ts`, `postgres-store.ts`, `service.ts`, `evidence.ts`
- Modify: `server/routes/system-admin.ts`, `src/WorkbenchDashboard.tsx`
- Modify: `package.json`, `scripts/start-stack.ps1`
- Delete: `backend/`, `requirements-fastapi.txt`, `scripts/start-fastapi.ps1`, `scripts/setup-fastapi.ps1`, `scripts/test-fastapi.ps1`
- Test: `tests/quality-management.test.ts`, `tests/failure-triage.test.ts`, `tests/executions.test.ts`

- [ ] **Step 1: Add failing tests** in `tests/quality-management.test.ts` and `tests/failure-triage.test.ts` verifying:
  - `QualityManagementService.snapshot()` aggregates latest `regression` `api_v2_runs` (data-case / scenario count) & formal `api_v2_contract_runs` matching `approvedTestCaseVersionId`, while ignoring `debug` runs, `superseded` scenarios, and unlinked exploratory Schemathesis runs.
  - `FailureTriage` accepts `runKind: "api_v2_scenario"` and `"api_v2_contract"` and extracts redacted request/response/assertion failure evidence.
- [ ] **Step 2: Run targeted tests to verify failures.**
- [ ] **Step 3: Implement downstream integrations** across `quality-management`, `executions`, `failure-triage`, `system-admin`, and `WorkbenchDashboard.tsx`; remove legacy SQLite `/api/api-automation/*` routes from `server/routes/execution-automation.ts` (keep `/api/api-automation/approved-versions` or redirect cleanly if UI tests use it) and delete `backend/` + `*fastapi*` scripts.
- [ ] **Step 4: Run tests and server typecheck**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/quality-management.test.ts tests/failure-triage.test.ts tests/executions.test.ts --pool=forks --maxWorkers=1`
  Expected: PASS.

---

### Task 8: StarMall V2.5 After-Sales Sandbox API & OpenAPI 3.0.3 Spec

**Files:**
- Create: `examples/starmall-api-sandbox/openapi.yaml`
- Create: `examples/starmall-api-sandbox/server.mjs`
- Test: `tests/starmall-api-sandbox.test.ts`

**Interfaces:**
- Produces: standalone Node HTTP server (`PORT` default `3901`, exportable `createStarMallSandboxServer()` for tests) + standard OpenAPI 3.0.3 spec covering:
  - `POST /v1/auth/token` (test login returning a bearer token, enabling reusable `before_all` auth component demo!)
  - `POST /v1/orders/query`
  - `POST /v1/refunds/instant` (enforces V1–V5 caps including V5 ¥500 `ERR_AMOUNT_EXCEEDED`, `user_confirmed`, `idempotency_key` deduplication, `POP_THIRD_PARTY` rejection; **Intentional Defect A**: forgets to reject `CROSS_BORDER` merchant!)
  - `POST /v1/orders/cancel-intercept` (`CREATED_UNPAID`, `PAID_PENDING_WAREHOUSE`, `PACKED_AWAITING_PICKUP`/`CUSTOMS_CLEARED` → `ERR_INTERCEPT_FORBIDDEN`)
  - `POST /v1/price-protection/check` (read-only diff calculation, 7d/15d window, promo exclusions, POP → `POP_MANUAL_APPLY_REQUIRED`)
  - `POST /v1/coupons/compensate` (`COMP_10/20/50_YUAN`, 30-day cooldown `ERR_COOLDOWN_ACTIVE`)
  - `POST /v1/escalations` (`queue_group` validation, `QUEUE_OVERFLOW`; **Intentional Defect B**: misses `summary.length > 500` validation!)

- [ ] **Step 1: Write failing test `tests/starmall-api-sandbox.test.ts`** testing `openapi.yaml` parses cleanly via `parseOpenApi3Rich`, normal flows return expected status/body, and both intentional defects reproduce deterministically.
- [ ] **Step 2: Run test to verify failure.**
- [ ] **Step 3: Implement `examples/starmall-api-sandbox/openapi.yaml` and `examples/starmall-api-sandbox/server.mjs`.**
- [ ] **Step 4: Run test to verify pass**
  Run: `node .\node_modules\vitest\vitest.mjs run tests/starmall-api-sandbox.test.ts --pool=forks --maxWorkers=1`
  Expected: PASS.

---

### Task 9: Modular Geist Frontend Workbench (`API 测试 V2`)

**Files:**
- Create: `src/api-testing-v2/types.ts`
- Create: `src/api-testing-v2/ApiLibraryTab.tsx`
- Create: `src/api-testing-v2/DatasetsTab.tsx`
- Create: `src/api-testing-v2/TestCaseTab.tsx`
- Create: `src/api-testing-v2/TestSuiteTab.tsx`
- Create: `src/api-testing-v2/ContractExploreTab.tsx`
- Create: `src/ApiTestingV2Workbench.tsx`
- Modify: `src/App.tsx`, `src/styles.css`
- Delete: `src/ApiTesting.tsx`, `src/ApiScenarioTesting.tsx`

- [ ] **Step 1: Implement `src/api-testing-v2/types.ts`** and the 5 focused Tab components strictly following Vercel Geist tokens (`--tm-bg`, `--tm-surface`, `--tm-border`, `.geist-list-frame`, `.asset-id-chip`, `.soft-badge`, dark/light toggle safe).
- [ ] **Step 2: Implement `src/ApiTestingV2Workbench.tsx`** hosting the 5-Tab Segmented/Pill bar (`API 库`, `测试数据`, `TestCase`, `Test Suite`, `契约探索`), global `projectId` reactivity, and 2.5s async job polling banner (`api_v2_jobs`).
- [ ] **Step 3: Wire `ApiTestingV2Workbench` into `src/App.tsx`** passing `projectId={activeProjectId}`, `projectName`, `effectiveModelLabel`, and delete `src/ApiTesting.tsx` & `src/ApiScenarioTesting.tsx`.
- [ ] **Step 4: Run ESLint, frontend typecheck, and smoke test**
  Run:
  - `node .\node_modules\eslint\bin\eslint.js src/ApiTestingV2Workbench.tsx src/api-testing-v2/ src/App.tsx --max-warnings 0`
  - `node .\node_modules\typescript\bin\tsc -p tsconfig.app.json --noEmit`
  - `node .\node_modules\vitest\vitest.mjs run tests/app-smoke.test.tsx --pool=forks --maxWorkers=1`
  Expected: 0 warnings, 0 errors, smoke test PASS.

---

### Task 10: Full Build, Verification Gate, Live Server Restart & Real Browser StarMall E2E Verification

**Files:**
- No new product code unless E2E verification uncovers a real defect.

- [ ] **Step 1: Run full repository lint, typecheck, server+client build, and test suites**
  Run sequentially:
  - `node .\node_modules\eslint\bin\eslint.js server/ src/ tests/ --max-warnings 0` (or all touched files)
  - `node .\node_modules\typescript\bin\tsc -p tsconfig.app.json --noEmit`
  - `node .\node_modules\typescript\bin\tsc -p tsconfig.server.json` + `node scripts/copy-agent-skills.mjs`
  - `node .\node_modules\vite\bin\vite.js build`
  - `node .\node_modules\vitest\vitest.mjs run tests/api-testing-v2-runner.test.ts tests/api-testing-v2-store.test.ts tests/api-testing-v2-ai.test.ts tests/starmall-api-sandbox.test.ts tests/quality-management.test.ts tests/failure-triage.test.ts tests/app-smoke.test.tsx --pool=forks --maxWorkers=1`
- [ ] **Step 2: Restart local TestMesh (`3011`) and start StarMall API Sandbox (`3901`) as daemons.**
- [ ] **Step 3: Real browser E2E verification on `http://127.0.0.1:3011/`** verifying all 5 Tabs in dark & light themes, importing `examples/starmall-api-sandbox/openapi.yaml` into `API 库`, running Quick Send against `http://127.0.0.1:3901`, creating a shared dataset & reusable auth component, running a real draft debug test (confirming intentional defects surface clearly), approving & running a Test Suite, and confirming zero console errors & zero horizontal overflow. (Note: any real paid LLM batch generation during E2E waits for explicit user initiation/authorization per `AGENTS.md`!)
