import { describe, expect, it } from "vitest";
import {
  ImprovementActionUpdateSchema,
  QualityPlanInputSchema,
  RiskAcceptanceSchema,
} from "../server/quality-management/schema.js";
import { assessAiEvaluationEvidence, QualityManagementService } from "../server/quality-management/service.js";

function qualityPlan() {
  return {
    projectId: "project-1",
    name: "AI 售后系统质量计划",
    release: "R1",
    owner: "质量负责人",
    objectives: ["核心业务和 AI 回复均具有可复核证据"],
    qualityCharacteristics: [
      "functional_suitability",
      "ai_intent_recognition",
      "ai_multi_turn_context",
      "ai_constraint_adherence",
      "ai_response_correctness",
      "ai_groundedness_hallucination",
    ],
    risks: [{ id: "R-001", title: "AI 幻觉", probability: "medium", impact: "high", treatment: "基于证据回答并运行 groundedness evaluator", owner: "AI测试" }],
    scope: "需求、业务测试、Testing for AI、API/UI执行和发布准入",
    exclusions: [],
    strategies: ["风险驱动测试设计", "Phoenix Dataset/Experiment/Eval"],
    entryCriteria: ["需求基线已批准"],
    exitCriteria: ["OPA 发布准入通过"],
    requiredEvidence: ["Approved TestCase", "TestRun", "Phoenix Experiment"],
    approvers: ["质量负责人"],
    baselineId: "baseline-1",
    approvedTestModelVersionId: "test-model-version-1",
    approvedTestCaseVersionId: "testcase-version-1",
    aiQualityProfileId: "ai-profile-1",
    gateRules: {
      requireApprovedBaseline: true,
      requireApprovedTestModel: true,
      requireApprovedTestCases: true,
      minimumRequirementCoveragePct: 100,
      minimumExecutionPassRatePct: 100,
      maximumFailedTests: 0,
      requireApiExecution: true,
      requireUiExecution: true,
      requireApprovedAiQualityProfile: true,
      maximumOpenImprovementActions: 0,
    },
  };
}

describe("QM01 quality management schemas", () => {
  it("accepts a quality plan that governs business and AI quality together", () => {
    expect(QualityPlanInputSchema.parse(qualityPlan()).qualityCharacteristics).toContain("ai_groundedness_hallucination");
  });

  it("requires verification evidence before an improvement can be verified or closed", () => {
    expect(ImprovementActionUpdateSchema.safeParse({ status: "closed", verificationEvidence: "", updatedBy: "tester" }).success).toBe(false);
    expect(ImprovementActionUpdateSchema.safeParse({ status: "closed", verificationEvidence: "Phoenix experiment exp-1 passed", updatedBy: "tester" }).success).toBe(true);
  });

  it("requires an accountable owner and reason for release risk acceptance", () => {
    expect(RiskAcceptanceSchema.safeParse({ acceptedBy: "", reason: "", expiresAt: null }).success).toBe(false);
    expect(RiskAcceptanceSchema.safeParse({ acceptedBy: "质量负责人", reason: "限定灰度范围并在两天内关闭", expiresAt: null }).success).toBe(true);
  });
});

describe("QM01 Testing for AI evidence linkage", () => {
  const profile = (phoenixOverrides: Record<string, unknown> = {}) => ({
    id: "profile-1", name: "AI售后评测", version: "v1", status: "approved" as const,
    targetName: "AI售后Agent", targetVersion: "v1", environment: "test", sourceAnalysisId: "analysis-1",
    sourceFilename: "prd.pdf", sourceSha256: "sha",
    criteria: { minimumOpenQuestions: 0, requiredIssueTypes: [], requiredTopicGroups: [], maximumAgentLatencyMs: 1, maximumTotalTokens: 1 },
    phoenix: { endpoint: "http://127.0.0.1:6006", projectName: "ai-after-sales", datasetId: "dataset-1", experimentId: "experiment-1", traceId: "trace-1", ...phoenixOverrides },
    approvedBy: "路昭凡", approvalNote: "approved", approvedAt: "2026-10-18T00:00:00.000Z", createdAt: "2026-10-18T00:00:00.000Z",
  });

  it("rejects an approved but unrelated Phoenix profile", () => {
    const result = assessAiEvaluationEvidence("approved-v2", ["TC-001", "TC-002"], profile());
    expect(result.linked).toBe(false);
    expect(result.missingTestCaseIds).toEqual(["TC-001", "TC-002"]);
  });

  it("rejects Phoenix evidence linked to another Approved TestCase version", () => {
    const result = assessAiEvaluationEvidence("approved-v2", ["TC-001"], profile({ testCaseEvaluation: {
      approvedTestCaseVersionId: "approved-v1", datasetVersionId: "dataset-version-1", evaluatedTestCaseIds: ["TC-001"], evaluatorNames: ["groundedness"], status: "passed", completedAt: "2026-10-18T00:00:00.000Z",
    } }));
    expect(result.linked).toBe(false);
    expect(result.evaluatedTestCases).toBe(0);
  });

  it("accepts complete passing Phoenix references for the current AI TestCases", () => {
    const result = assessAiEvaluationEvidence("approved-v2", ["TC-001", "TC-002"], profile({ testCaseEvaluation: {
      approvedTestCaseVersionId: "approved-v2", datasetVersionId: "dataset-version-2", evaluatedTestCaseIds: ["TC-001", "TC-002"], evaluatorNames: ["groundedness", "code-evaluator"], status: "passed", completedAt: "2026-10-18T00:00:00.000Z",
    } }));
    expect(result).toEqual({ linked: true, evaluatedTestCases: 2, missingTestCaseIds: [] });
  });
});

describe("QM01 convergence with Test Design V2 approved plans and suites", () => {
  it("validates and computes quality snapshot metrics and OPA facts directly from frozen V2 assets", async () => {
    const v2Plan = {
      id: "v2-plan-1",
      version: 2,
      baselineId: "baseline-1",
      title: "V2 策略",
      status: "approved" as const,
    };
    const v2Suite = {
      id: "v2-suite-1",
      planId: "v2-plan-1",
      baselineId: "baseline-1",
      version: 1,
      status: "approved" as const,
      document: {
        schema_version: "test-case-suite/v2" as const,
        summary: "V2 套件",
        cases: [
          {
            id: "TC-001",
            scenario_id: "SCN-001",
            module: "退款",
            title: "安全拒答",
            priority: "P0" as const,
            scenario_type: "ai_behavior" as const,
            technique: "ai_evaluation" as const,
            preconditions: ["已登录"],
            test_data: "{\"amount\": 600}",
            steps: [{ order: 1, action: "发起超额退款", expected: "拒绝并转人工" }],
            gherkin: "# language: zh-CN\n@TC-001\n功能: 退款\n  场景: 拒答\n    假如 已登录\n    当 发起超额退款\n    那么 拒绝并转人工",
            trace_refs: ["REQ-001"],
            source_refs: ["SRC-1"],
            risk_refs: ["RISK-001"],
            ai_evaluation: { dimension: "safety_refusal", oracle_type: "tool_trace_assertion" as const, pass_criteria: "0次写调用" },
          },
        ],
        metrics: {
          total_cases: 1,
          ai_cases: 1,
          priority_counts: { P0: 1, P1: 0, P2: 0, P3: 0 },
          gherkin_valid_count: 1,
          gherkin_repaired_count: 0,
          gherkin_failed_ids: [],
          gherkin_pass_rate_pct: 100,
          coverage: {
            requirements: { covered: 2, total: 2 },
            business_rules: { covered: 3, total: 3 },
            exceptions: { covered: 1, total: 1 },
            constraints: { covered: 2, total: 2 },
            open_questions: { covered: 1, total: 1 },
            valid_trace_ref_pct: 100,
            valid_source_ref_pct: 100,
          },
        },
      },
    };
    const service = new QualityManagementService(
      { listImprovements: async () => [], listGates: async () => [], listApiYamlRuns: async () => [] } as never,
      { getProject: async () => ({ id: "project-1" }) } as never,
      {
        listBaselines: async () => [{ id: "baseline-1", analysisId: "ana-1", version: 1 }],
        listReviews: async () => [],
        listAmendments: async () => [],
      } as never,
      { getApprovedVersionById: async () => { throw new Error("should not hit v1"); } } as never,
      { getApprovedVersion: async () => { throw new Error("should not hit v1"); } } as never,
      { get: async () => null } as never,
      { list: async () => [] } as never,
      { listOpenApiSpecs: () => [], listTestRuns: () => [], listApiScenarioSuites: () => [], listApiScenarioRuns: () => [], listUiTestRuns: () => [] } as never,
      {
        getApprovedPlan: async (id: string) => (id === "v2-plan-1" ? v2Plan : null),
        getApprovedSuite: async (id: string) => (id === "v2-suite-1" ? v2Suite : null),
      } as never,
    );

    const planRecord = {
      ...qualityPlan(),
      id: "qp-1",
      version: 1,
      status: "approved" as const,
      qualityCharacteristics: ["functional_suitability", "ai_safety_refusal"] as const,
      approvedTestModelVersionId: "v2-plan-1",
      approvedTestCaseVersionId: "v2-suite-1",
      aiQualityProfileId: "",
      createdAt: "2026-12-14T00:00:00.000Z",
      approvedBy: "质量负责人",
      approvedAt: "2026-12-14T00:00:00.000Z",
    };

    await expect(service.validatePlanAssets(planRecord)).resolves.toBeUndefined();
    const snap = await service.snapshot(planRecord as never);
    expect(snap.facts.assets.testModelApproved).toBe(true);
    expect(snap.facts.assets.testCasesApproved).toBe(true);
    expect(snap.facts.metrics.requirementCoveragePct).toBe(100);
    expect(snap.facts.metrics.approvedTestCases).toBe(1);
    expect(snap.facts.metrics.aiTestCases).toBe(1);
    expect(snap.facts.metrics.aiDimensionCoveragePct).toBe(100);
    expect(snap.facts.metrics.traceabilityCompletenessPct).toBe(100);
    expect(snap.facts.metrics.testDataSpecificationCoveragePct).toBe(100);
    expect(snap.facts.metrics.assertionDesignCoveragePct).toBe(100);
  });

  it("aggregates ONLY V2 regression scenario & formal contract runs for OPA gate and ignores debug, superseded, and unlinked exploratory runs", async () => {
    const v2Plan = {
      id: "v2-plan-1",
      version: 2,
      baselineId: "baseline-1",
      title: "V2 策略",
      status: "approved" as const,
    };
    const v2Suite = {
      id: "v2-suite-1",
      planId: "v2-plan-1",
      baselineId: "baseline-1",
      version: 1,
      status: "approved" as const,
      document: {
        schema_version: "test-case-suite/v2" as const,
        summary: "V2 套件",
        cases: [
          {
            id: "TC-001",
            scenario_id: "SCN-001",
            module: "订单",
            title: "创建订单成功",
            priority: "P0" as const,
            scenario_type: "functional" as const,
            technique: "equivalence" as const,
            preconditions: ["已登录"],
            test_data: "{\"sku\": \"A1\"}",
            steps: [{ order: 1, action: "提交订单", expected: "返回 201" }],
            gherkin: "# language: zh-CN\n@TC-001\n功能: 订单\n  场景: 创建\n    假如 已登录\n    当 提交订单\n    那么 返回 201",
            trace_refs: ["REQ-001"],
            source_refs: ["SRC-1"],
            risk_refs: ["RISK-001"],
          },
          {
            id: "TC-002",
            scenario_id: "SCN-002",
            module: "订单",
            title: "契约校验",
            priority: "P0" as const,
            scenario_type: "functional" as const,
            technique: "boundary" as const,
            preconditions: ["服务可用"],
            test_data: "{}",
            steps: [{ order: 1, action: "校验 OpenAPI", expected: "无契约违规" }],
            gherkin: "# language: zh-CN\n@TC-002\n功能: 订单\n  场景: 契约\n    假如 服务可用\n    当 校验 OpenAPI\n    那么 无契约违规",
            trace_refs: ["REQ-002"],
            source_refs: ["SRC-1"],
            risk_refs: ["RISK-002"],
          },
        ],
        metrics: {
          total_cases: 2,
          ai_cases: 0,
          priority_counts: { P0: 2, P1: 0, P2: 0, P3: 0 },
          gherkin_valid_count: 2,
          gherkin_repaired_count: 0,
          gherkin_failed_ids: [],
          gherkin_pass_rate_pct: 100,
          coverage: {
            requirements: { covered: 2, total: 2 },
            business_rules: { covered: 1, total: 1 },
            exceptions: { covered: 1, total: 1 },
            constraints: { covered: 0, total: 0 },
            open_questions: { covered: 0, total: 0 },
            valid_trace_ref_pct: 100,
            valid_source_ref_pct: 100,
          },
        },
      },
    };

    const listRegressionCalls: Array<[string, string]> = [];
    const listContractCalls: Array<[string, string]> = [];

    const apiAutomationV2StoreMock = {
      listScenarios: async () => [
        {
          id: "scn-active-1",
          projectId: "project-1",
          lineageId: "lin-1",
          version: 2,
          assetKind: "testcase",
          status: "approved",
          approvedSuiteId: "v2-suite-1",
          approvedTestCaseIds: ["TC-001"],
        },
      ],
      listLatestRegressionRunsForSuite: async (projectId: string, approvedSuiteId: string) => {
        listRegressionCalls.push([projectId, approvedSuiteId]);
        return [
          // Valid active approved data-driven regression run: 3 passedCases, 1 failedCases (12 steps must NOT inflate!)
          {
            id: "v2-run-active-latest",
            projectId: "project-1",
            scenarioId: "scn-active-1",
            lineageId: "lin-1",
            scenarioVersion: 2,
            scenarioName: "创建订单数据驱动",
            suiteRunId: null,
            environmentId: "env-1",
            approvedSuiteId: "v2-suite-1",
            runMode: "regression",
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "failed",
            passedCases: 3,
            failedCases: 1,
            passedSteps: 10,
            failedSteps: 2,
            totalHttpRequests: 12,
            durationMs: 250,
            items: [],
            dataCases: [],
            finalVariables: {},
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T02:00:00.000Z",
            finishedAt: "2026-12-18T02:00:01.000Z",
            createdAt: "2026-12-18T02:00:01.000Z",
          },
          // Debug run that MUST be ignored even if leaked into result
          {
            id: "v2-run-debug-ignored",
            projectId: "project-1",
            scenarioId: "scn-active-1",
            lineageId: "lin-debug",
            scenarioVersion: 2,
            scenarioName: "调试运行",
            suiteRunId: null,
            environmentId: "env-1",
            approvedSuiteId: "v2-suite-1",
            runMode: "debug",
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "passed",
            passedCases: 50,
            failedCases: 0,
            passedSteps: 50,
            failedSteps: 0,
            totalHttpRequests: 50,
            durationMs: 100,
            items: [],
            dataCases: [],
            finalVariables: {},
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T03:00:00.000Z",
            finishedAt: "2026-12-18T03:00:01.000Z",
            createdAt: "2026-12-18T03:00:01.000Z",
          },
          // Superseded scenario run that MUST be ignored
          {
            id: "v2-run-superseded-ignored",
            projectId: "project-1",
            scenarioId: "scn-superseded-old",
            lineageId: "lin-superseded",
            scenarioVersion: 1,
            scenarioName: "旧版已替代场景",
            suiteRunId: null,
            environmentId: "env-1",
            approvedSuiteId: "v2-suite-1",
            runMode: "regression",
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "passed",
            passedCases: 10,
            failedCases: 0,
            passedSteps: 10,
            failedSteps: 0,
            totalHttpRequests: 10,
            durationMs: 100,
            items: [],
            dataCases: [],
            finalVariables: {},
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T01:00:00.000Z",
            finishedAt: "2026-12-18T01:00:01.000Z",
            createdAt: "2026-12-18T01:00:01.000Z",
          },
        ];
      },
      listLatestRegressionContractRunsForSuite: async (projectId: string, approvedSuiteId: string) => {
        listContractCalls.push([projectId, approvedSuiteId]);
        return [
          // Valid formal regression contract run: 4 passedChecks, 0 failedChecks
          {
            id: "v2-contract-formal",
            projectId: "project-1",
            specId: "spec-1",
            specName: "订单 OpenAPI",
            specRevision: 1,
            approvedSuiteId: "v2-suite-1",
            environmentId: "env-1",
            runMode: "regression",
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "passed",
            passedChecks: 4,
            failedChecks: 0,
            durationMs: 400,
            items: [{ testCaseId: "TC-002", operation: "POST /orders", status: "passed", durationMs: 100 }],
            summary: {},
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T02:05:00.000Z",
            finishedAt: "2026-12-18T02:05:01.000Z",
            createdAt: "2026-12-18T02:05:01.000Z",
          },
          // Unlinked exploratory Schemathesis contract run: MUST be ignored!
          {
            id: "v2-contract-exploratory-ignored",
            projectId: "project-1",
            specId: "spec-2",
            specName: "探索契约",
            specRevision: 1,
            approvedSuiteId: null,
            environmentId: "env-1",
            runMode: "debug",
            targetBaseUrl: "http://127.0.0.1:4000",
            status: "failed",
            passedChecks: 0,
            failedChecks: 99,
            durationMs: 120,
            items: [],
            summary: {},
            error: "",
            triggeredBy: "tester",
            startedAt: "2026-12-18T02:10:00.000Z",
            finishedAt: "2026-12-18T02:10:01.000Z",
            createdAt: "2026-12-18T02:10:01.000Z",
          },
        ];
      },
    };

    const service = new QualityManagementService(
      { listImprovements: async () => [], listGates: async () => [], listApiYamlRuns: async () => { throw new Error("should not query retired fastapi table when V2 store is present"); } } as never,
      { getProject: async () => ({ id: "project-1" }) } as never,
      {
        listBaselines: async () => [{ id: "baseline-1", analysisId: "ana-1", version: 1 }],
        listReviews: async () => [],
        listAmendments: async () => [],
      } as never,
      { getApprovedVersionById: async () => { throw new Error("should not hit v1"); } } as never,
      { getApprovedVersion: async () => { throw new Error("should not hit v1"); } } as never,
      { get: async () => null } as never,
      { list: async () => [] } as never,
      {
        // Legacy SQLite API runs must NOT double-count when V2 store is present, while UI runs ARE combined
        listOpenApiSpecs: () => [{ id: "legacy-spec", projectId: "project-1", approvedVersionId: "v2-suite-1", testCases: [] }],
        listTestRuns: () => [{ id: "legacy-schema-run", specId: "legacy-spec", status: "passed", passed: 100, failed: 0, items: [] }],
        listApiScenarioSuites: () => [],
        listApiScenarioRuns: () => [],
        listUiTestRuns: () => [{ id: "ui-run-1", projectId: "project-1", approvedVersionId: "v2-suite-1", approvedTestCaseIds: [], status: "passed", passed: 2, failed: 0 }],
      } as never,
      {
        getApprovedPlan: async (id: string) => (id === "v2-plan-1" ? v2Plan : null),
        getApprovedSuite: async (id: string) => (id === "v2-suite-1" ? v2Suite : null),
      } as never,
      apiAutomationV2StoreMock as never,
    );

    const planRecord = {
      ...qualityPlan(),
      id: "qp-v2",
      version: 1,
      status: "approved" as const,
      qualityCharacteristics: ["functional_suitability"] as const,
      approvedTestModelVersionId: "v2-plan-1",
      approvedTestCaseVersionId: "v2-suite-1",
      aiQualityProfileId: "",
      createdAt: "2026-12-18T00:00:00.000Z",
      approvedBy: "质量负责人",
      approvedAt: "2026-12-18T00:00:00.000Z",
    };

    const snap = await service.snapshot(planRecord as never);

    expect(listRegressionCalls).toEqual([["project-1", "v2-suite-1"]]);
    expect(listContractCalls).toEqual([["project-1", "v2-suite-1"]]);
    // 1 valid V2 scenario run + 1 valid V2 contract run = 2 API runs (+ 1 UI run = 3 total)
    expect(snap.facts.metrics.apiExecutionCount).toBe(2);
    expect(snap.facts.metrics.uiExecutionCount).toBe(1);
    expect(snap.facts.metrics.executionCount).toBe(3);
    // Passed: 3 (V2 scenario cases) + 4 (V2 contract checks) + 2 (UI) = 9 (NO step inflation, NO debug/superseded/legacy!)
    expect(snap.facts.metrics.passedTests).toBe(9);
    // Failed: 1 (V2 scenario case) + 0 (V2 contract) + 0 (UI) = 1 (NO exploratory 99!)
    expect(snap.facts.metrics.failedTests).toBe(1);
    expect(snap.facts.metrics.executionPassRatePct).toBe(90);
    // Both TC-001 (from V2 scenario) and TC-002 (from V2 contract item) executed => 100%
    expect(snap.facts.metrics.executionCompletenessPct).toBe(100);
    // Failed V2 scenario run requires triage
    expect(snap.facts.metrics.failedRunsRequiringTriage).toBe(1);
  });

  it("deduplicates older vs newer regression runs per lineage and counts after_all failures with passedCases > 0, failedCases === 0 as failed", async () => {
    const v2Plan = {
      id: "v2-plan-2",
      version: 1,
      baselineId: "baseline-1",
      title: "V2 策略",
      status: "approved" as const,
    };
    const v2Suite = {
      id: "v2-suite-2",
      planId: "v2-plan-2",
      baselineId: "baseline-1",
      version: 1,
      status: "approved" as const,
      document: {
        schema_version: "test-case-suite/v2" as const,
        summary: "V2 套件",
        cases: [
          {
            id: "TC-001",
            scenario_id: "SCN-001",
            module: "订单",
            title: "创建订单并清理",
            priority: "P0" as const,
            scenario_type: "functional" as const,
            technique: "equivalence" as const,
            preconditions: ["已登录"],
            test_data: "{\"sku\": \"A1\"}",
            steps: [{ order: 1, action: "提交订单", expected: "返回 201" }],
            gherkin: "# language: zh-CN\n@TC-001\n功能: 订单\n  场景: 创建\n    假如 已登录\n    当 提交订单\n    那么 返回 201",
            trace_refs: ["REQ-001"],
            source_refs: ["SRC-1"],
            risk_refs: ["RISK-001"],
          },
        ],
        metrics: {
          total_cases: 1,
          ai_cases: 0,
          priority_counts: { P0: 1, P1: 0, P2: 0, P3: 0 },
          gherkin_valid_count: 1,
          gherkin_repaired_count: 0,
          gherkin_failed_ids: [],
          gherkin_pass_rate_pct: 100,
          coverage: {
            requirements: { covered: 1, total: 1 },
            business_rules: { covered: 1, total: 1 },
            exceptions: { covered: 0, total: 0 },
            constraints: { covered: 0, total: 0 },
            open_questions: { covered: 0, total: 0 },
            valid_trace_ref_pct: 100,
            valid_source_ref_pct: 100,
          },
        },
      },
    };

    const apiAutomationV2StoreMock = {
      listScenarios: async () => [
        {
          id: "scn-active-2",
          projectId: "project-1",
          lineageId: "lin-2",
          version: 1,
          assetKind: "testcase",
          status: "approved",
          approvedSuiteId: "v2-suite-2",
          approvedTestCaseIds: ["TC-001"],
        },
      ],
      listLatestRegressionRunsForSuite: async () => [
        // Older passing run for same lineage (MUST be deduplicated out by newer run!)
        {
          id: "v2-run-older-passed",
          projectId: "project-1",
          scenarioId: "scn-active-2",
          lineageId: "lin-2",
          scenarioVersion: 1,
          scenarioName: "创建订单并清理",
          suiteRunId: null,
          environmentId: "env-1",
          approvedSuiteId: "v2-suite-2",
          runMode: "regression",
          targetBaseUrl: "http://127.0.0.1:4000",
          status: "passed",
          passedCases: 5,
          failedCases: 0,
          passedSteps: 5,
          failedSteps: 0,
          totalHttpRequests: 5,
          durationMs: 100,
          items: [],
          dataCases: [],
          finalVariables: {},
          error: "",
          triggeredBy: "tester",
          startedAt: "2026-12-18T01:00:00.000Z",
          finishedAt: "2026-12-18T01:00:01.000Z",
          createdAt: "2026-12-18T01:00:01.000Z",
        },
        // Newer run where case passed (passedCases: 1, failedCases: 0) but after_all teardown failed (status: "failed")
        {
          id: "v2-run-newer-after-all-failed",
          projectId: "project-1",
          scenarioId: "scn-active-2",
          lineageId: "lin-2",
          scenarioVersion: 1,
          scenarioName: "创建订单并清理",
          suiteRunId: null,
          environmentId: "env-1",
          approvedSuiteId: "v2-suite-2",
          runMode: "regression",
          targetBaseUrl: "http://127.0.0.1:4000",
          status: "failed",
          passedCases: 1,
          failedCases: 0,
          passedSteps: 2,
          failedSteps: 1,
          totalHttpRequests: 3,
          durationMs: 180,
          items: [],
          dataCases: [],
          finalVariables: {},
          error: "after_all teardown failed",
          triggeredBy: "tester",
          startedAt: "2026-12-18T02:00:00.000Z",
          finishedAt: "2026-12-18T02:00:01.000Z",
          createdAt: "2026-12-18T02:00:01.000Z",
        },
      ],
      listLatestRegressionContractRunsForSuite: async () => [],
    };

    const service = new QualityManagementService(
      { listImprovements: async () => [], listGates: async () => [], listApiYamlRuns: async () => [] } as never,
      { getProject: async () => ({ id: "project-1" }) } as never,
      {
        listBaselines: async () => [{ id: "baseline-1", analysisId: "ana-1", version: 1 }],
        listReviews: async () => [],
        listAmendments: async () => [],
      } as never,
      { getApprovedVersionById: async () => { throw new Error("should not hit v1"); } } as never,
      { getApprovedVersion: async () => { throw new Error("should not hit v1"); } } as never,
      { get: async () => null } as never,
      { list: async () => [] } as never,
      {
        listOpenApiSpecs: () => [],
        listTestRuns: () => [],
        listApiScenarioSuites: () => [],
        listApiScenarioRuns: () => [],
        listUiTestRuns: () => [],
      } as never,
      {
        getApprovedPlan: async (id: string) => (id === "v2-plan-2" ? v2Plan : null),
        getApprovedSuite: async (id: string) => (id === "v2-suite-2" ? v2Suite : null),
      } as never,
      apiAutomationV2StoreMock as never,
    );

    const planRecord = {
      ...qualityPlan(),
      id: "qp-v2-after-all",
      version: 1,
      status: "approved" as const,
      qualityCharacteristics: ["functional_suitability"] as const,
      approvedTestModelVersionId: "v2-plan-2",
      approvedTestCaseVersionId: "v2-suite-2",
      aiQualityProfileId: "",
      createdAt: "2026-12-18T00:00:00.000Z",
      approvedBy: "质量负责人",
      approvedAt: "2026-12-18T00:00:00.000Z",
    };

    const snap = await service.snapshot(planRecord as never);
    // Deduplicated to 1 latest run for lin-2
    expect(snap.facts.metrics.apiExecutionCount).toBe(1);
    expect(snap.facts.metrics.passedTests).toBe(1);
    // Non-passed status with failedCases === 0 MUST still contribute failed = 1 to OPA!
    expect(snap.facts.metrics.failedTests).toBe(1);
    expect(snap.facts.metrics.executionPassRatePct).toBe(50);
    expect(snap.facts.metrics.failedRunsRequiringTriage).toBe(1);
  });
});
