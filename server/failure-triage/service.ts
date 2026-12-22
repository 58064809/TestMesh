import { randomUUID } from "node:crypto";
import type { DomainStore } from "../store.js";
import type { TestDesignPostgresStore } from "../test-design/postgres-store.js";
import type { TestDesignV2PostgresStore } from "../test-design/v2-store.js";
import type { ApiAutomationV2PostgresStore } from "../api-testing-v2/store.js";
import { MODEL } from "../requirement-analysis/config.js";
import { resolvePhoenixTraceUrl } from "../observability/phoenix.js";
import { createOpenAIFailureTriageModel, runFailureTriageAgent } from "./agent.js";
import {
  buildApiV2ContractFailureEvidence,
  buildApiV2ScenarioFailureEvidence,
  buildApiYamlFailureEvidence,
  buildFailureEvidence,
  listFailureRuns,
  resolveFailureContext,
} from "./evidence.js";
import type { FailureTriagePostgresStore } from "./postgres-store.js";
import type { FailureDiagnosisContext, FailureDiagnosisRequest, FailureEvidence, FailureRunOption } from "./schema.js";
import type { PromptPackagePostgresStore } from "../prompt-engineering/postgres-store.js";

export class FailureTriageService {
  constructor(
    private readonly runStore: DomainStore,
    private readonly triageStore: FailureTriagePostgresStore,
    private readonly testDesignStore: TestDesignPostgresStore,
    private readonly promptPackageStore: PromptPackagePostgresStore,
    private readonly apiAutomationV2Store?: ApiAutomationV2PostgresStore,
    private readonly testDesignV2Store?: TestDesignV2PostgresStore,
  ) {}

  async listFailureRuns(): Promise<FailureRunOption[]> {
    const [fastApiRawRuns, v2ScenarioRawRuns, v2ContractRawRuns] = await Promise.all([
      this.triageStore.listApiYamlFailureRuns(),
      this.apiAutomationV2Store
        ? this.apiAutomationV2Store.listRuns(undefined, { statuses: ["failed", "error"], limit: 100 })
        : Promise.resolve([]),
      this.apiAutomationV2Store
        ? this.apiAutomationV2Store.listContractRuns(undefined, { statuses: ["failed", "error"], limit: 100 })
        : Promise.resolve([]),
    ]);
    const fastApiRuns: FailureRunOption[] = fastApiRawRuns.map((run) => ({
      kind: "fastapi_yaml",
      id: run.id,
      projectId: run.projectId,
      environmentId: run.environmentId,
      label: `FastAPI YAML · ${run.scenarioName} · ${run.failed} 个失败`,
      status: run.status,
      startedAt: run.startedAt,
      failed: run.failed,
    }));
    const v2ScenarioRuns: FailureRunOption[] = v2ScenarioRawRuns
      .filter((run): run is typeof run & { status: "failed" | "error" } => run.status === "failed" || run.status === "error")
      .map((run) => {
        const failedCount = Math.max(run.failedCases, run.failedSteps, 1);
        return {
          kind: "api_v2_scenario",
          id: run.id,
          projectId: run.projectId,
          environmentId: run.environmentId ?? "",
          label: `API v2 场景 · ${run.scenarioName} · ${failedCount} 个失败`,
          status: run.status,
          startedAt: run.startedAt,
          failed: failedCount,
        };
      });
    const v2ContractRuns: FailureRunOption[] = v2ContractRawRuns
      .filter((run): run is typeof run & { status: "failed" | "error" } => run.status === "failed" || run.status === "error")
      .map((run) => {
        const failedCount = Math.max(run.failedChecks, 1);
        return {
          kind: "api_v2_contract",
          id: run.id,
          projectId: run.projectId,
          environmentId: run.environmentId ?? "",
          label: `API v2 契约 · ${run.specName} · ${failedCount} 个失败`,
          status: run.status,
          startedAt: run.startedAt,
          failed: failedCount,
        };
      });
    return [...listFailureRuns(this.runStore), ...fastApiRuns, ...v2ScenarioRuns, ...v2ContractRuns]
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  }

  async analyze(input: { request: FailureDiagnosisRequest; apiKey: string; requestedBy?: string }) {
    const taskId = randomUUID();
    let context: FailureDiagnosisContext;
    let evidence: FailureEvidence[];
    if (input.request.runKind === "fastapi_yaml") {
      const run = await this.triageStore.getApiYamlRun(input.request.runId);
      if (run.status !== "failed" && run.status !== "error") throw new Error("所选 FastAPI YAML TestRun 尚未失败");
      context = {
        ...input.request, projectId: run.projectId, environmentId: run.environmentId,
        approvedVersionId: run.approvedVersionId, approvedTestCaseIds: run.approvedTestCaseIds,
      };
      evidence = buildApiYamlFailureEvidence(run);
    } else if (input.request.runKind === "api_v2_scenario") {
      if (!this.apiAutomationV2Store) throw new Error("API v2 存储未初始化，无法分析该 TestRun");
      const run = await this.apiAutomationV2Store.getRunById(input.request.runId);
      if (!run) throw new Error(`API v2 场景 TestRun ${input.request.runId} 不存在`);
      if (run.status !== "failed" && run.status !== "error") throw new Error("所选 API v2 场景 TestRun 尚未失败");
      if (!run.environmentId) throw new Error("所选 API v2 场景 TestRun 未绑定测试环境，无法进行缺陷定位");
      const scenario = await this.apiAutomationV2Store.getScenario(run.projectId, run.scenarioId).catch(() => null);
      context = {
        ...input.request,
        projectId: run.projectId,
        environmentId: run.environmentId,
        approvedVersionId: run.approvedSuiteId ?? "",
        approvedTestCaseIds: scenario?.approvedTestCaseIds ?? [],
      };
      evidence = buildApiV2ScenarioFailureEvidence(run);
    } else if (input.request.runKind === "api_v2_contract") {
      if (!this.apiAutomationV2Store) throw new Error("API v2 存储未初始化，无法分析该 TestRun");
      const run = await this.apiAutomationV2Store.getContractRunById(input.request.runId);
      if (!run) throw new Error(`API v2 契约 TestRun ${input.request.runId} 不存在`);
      if (run.status !== "failed" && run.status !== "error") throw new Error("所选 API v2 契约 TestRun 尚未失败");
      if (!run.environmentId) throw new Error("所选 API v2 契约 TestRun 未绑定测试环境，无法进行缺陷定位");
      const failedTestCaseIds = [
        ...new Set(
          run.items
            .filter((item) => item.status !== "passed")
            .map((item) => item.testCaseId)
            .filter((id): id is string => typeof id === "string" && id.trim().length > 0),
        ),
      ];
      context = {
        ...input.request,
        projectId: run.projectId,
        environmentId: run.environmentId,
        approvedVersionId: run.approvedSuiteId ?? "",
        approvedTestCaseIds: failedTestCaseIds,
      };
      evidence = buildApiV2ContractFailureEvidence(run);
    } else {
      context = resolveFailureContext(this.runStore, input.request);
      evidence = buildFailureEvidence(this.runStore, context);
    }
    await this.appendApprovedTestCases(context.approvedVersionId, context.approvedTestCaseIds, evidence);
    const candidate = await runFailureTriageAgent({
      taskId,
      context,
      evidence,
      model: createOpenAIFailureTriageModel(input.apiKey),
      requestedBy: input.requestedBy,
    });
    const record = await this.triageStore.create({
      taskId,
      context,
      evidence,
      result: candidate.result,
      model: MODEL,
      trace: candidate.observability,
    });
    await this.promptPackageStore.save({
      taskId: candidate.taskId,
      artifactType: "failure_triage",
      artifactId: record.id,
      snapshot: candidate.promptPackage,
    });
    return {
      record,
      usage: candidate.usage,
      promptPackage: candidate.promptPackage,
      traceUrl: candidate.observability ? await resolvePhoenixTraceUrl(candidate.observability) : "",
    };
  }

  private async appendApprovedTestCases(versionId: string, ids: string[], evidence: FailureEvidence[]): Promise<void> {
    if (!versionId || ids.length === 0) return;
    const wanted = new Set(ids);
    if (this.testDesignV2Store) {
      const v2Suite = await this.testDesignV2Store.getApprovedSuite(versionId).catch(() => null);
      if (v2Suite) {
        const testCases = v2Suite.document.cases.filter((item) => wanted.has(item.id));
        if (testCases.length === 0) throw new Error("失败 TestRun 关联的 Approved TestCase 在冻结套件中不存在");
        evidence.unshift({
          id: "EVD-APPROVED-TESTCASES",
          category: "test_case",
          title: `Approved Test Suite v${v2Suite.version}`,
          locator: `approved-test-suite:${v2Suite.id}`,
          direct: true,
          content: JSON.stringify(testCases.map((item) => ({
            id: item.id,
            title: item.title,
            preconditions: item.preconditions,
            test_data: item.test_data,
            steps: item.steps,
            gherkin: item.gherkin,
            trace_refs: item.trace_refs,
          })), null, 2),
        });
        return;
      }
    }
    const approved = await this.testDesignStore.getApprovedVersionById(versionId);
    const testCases = approved.snapshot.test_cases.filter((item) => wanted.has(item.id));
    if (testCases.length === 0) throw new Error("失败 TestRun 关联的 Approved TestCase 在冻结版本中不存在");
    evidence.unshift({
      id: "EVD-APPROVED-TESTCASES",
      category: "test_case",
      title: `Approved TestCase v${approved.record.version}`,
      locator: `approved-test-case-version:${approved.record.id}`,
      direct: true,
      content: JSON.stringify(testCases.map((item) => ({
        id: item.id, title: item.title, objective: item.objective, preconditions: item.preconditions,
        test_data: item.test_data, steps: item.steps, gherkin: item.gherkin, trace_refs: item.trace_refs,
      })), null, 2),
    });
  }
}
