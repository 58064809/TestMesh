import { randomBytes } from "node:crypto";
import { AstBuilder, GherkinClassicTokenMatcher, Parser } from "@cucumber/gherkin";
import { IdGenerator } from "@cucumber/messages";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { collectRequirementContracts } from "../server/requirement-analysis/contracts.js";
import { createSources } from "../server/requirement-analysis/sources.js";
import { readAnalysisPostgresConfig } from "../server/requirement-analysis/postgres.js";
import type { RequirementAnalysis } from "../server/requirement-analysis/schema.js";
import { selectV2TestDesignSkills } from "../server/test-design/v2-skills.js";
import { BaselineSnapshotSchema } from "../server/test-design/schema.js";
import { requiredBaselineCoverageIds } from "../server/test-design/validation.js";
import {
  TestCaseBatchV2Schema,
  TestCaseSuiteDocumentV2Schema,
  TestStrategyDocumentV2Schema,
  TestStrategyProjectionV2Schema,
} from "../server/test-design/v2-schema.js";
import {
  buildCompactRequirementContext,
  computeCoverageMetrics,
  computeScenarioBudgetGuidance,
  computeSuiteMetrics,
  generateTestCasesV2,
  generateTestStrategyV2,
  regenerateSingleTestCaseV2,
  renderRequirementOverview,
  repairDeterministicGherkin,
  V2_PROMPT_VERSIONS,
} from "../server/test-design/v2-engine.js";
import { requirementFromBaseline } from "../server/test-design/v2-baseline.js";
import {
  exportTestSuiteCsv,
  exportTestSuiteFeature,
  exportTestSuiteMarkdown,
} from "../server/test-design/v2-exporters.js";
import { TestDesignV2PostgresStore } from "../server/test-design/v2-store.js";
import type { TestCaseV2, TestDesignPlanRecord, TestDesignSuiteRecord, TestStrategyDocumentV2 } from "../server/test-design/v2-schema.js";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../server/llm/model-factory.js", () => ({
  createChatModel: () => ({ invoke, withStructuredOutput: () => ({ invoke }) }),
}));

const sampleRequirementDoc = {
  schema_version: "v5",
  summary: "门诊预约与改签助手需求分析",
  report_markdown: "# 需求分析报告\n包含预约、改签与 AI 助手安全边界。",
  features: [{ id: "CAP-001", name: "预约管理", module: "预约", description: "预约与改签", actors: ["ACT-001"], requirement_refs: ["REQ-001"], source_refs: ["SRC-1"] }],
  requirements: [
    { id: "REQ-001", title: "预约号源", description: "支持普通门诊预约", source_refs: ["SRC-1"] },
    { id: "REQ-002", title: "改签预约", description: "支持同院区同科室同价改签", source_refs: ["SRC-2"] },
  ],
  actors: [{ id: "ACT-001", name: "患者", description: "预约就诊人", source_refs: ["SRC-1"] }],
  business_rules: [
    { id: "RULE-001", description: "开始前30分钟截止，截止时刻本身不受理", source_refs: ["SRC-1"] },
    { id: "RULE-002", description: "改签失败保留原预约且不占新号源", source_refs: ["SRC-2"] },
  ],
  flows: [{ id: "FLOW-001", description: "查号->草稿->原生确认", source_refs: ["SRC-1"] }],
  states: [{ id: "STATE-001", description: "booked -> rescheduled", source_refs: ["SRC-2"] }],
  constraints: [{ id: "CON-001", description: "confirm_action 不暴露给 Agent 工具", source_refs: ["SRC-1"] }],
  exceptions: [{ id: "EXC-001", description: "网关超时通过原 operation_id 幂等恢复", source_refs: ["SRC-2"] }],
  open_questions: [{ id: "DEC-001", category: "conditional_risk", description: "草稿废弃与确认竞态", source_refs: ["SRC-1"] }],
  sources: [
    { id: "SRC-1", source_name: "01_PRD.md", location: "L1", excerpt: "开始前30分钟截止" },
    { id: "SRC-2", source_name: "01_门诊服务制度.md", location: "L20", excerpt: "改签失败保留原预约" },
  ],
  contracts: [{
    sourceFileId: "S-2",
    filename: "openapi.yaml",
    sha256: "a".repeat(64),
    format: "openapi",
    entries: [
      { kind: "operation", name: "prepareAction", pointer: "/paths/~1actions~1prepare/post", value: { method: "POST", path: "/actions/prepare" } },
      { kind: "review_signal", name: "ActionRequest 的文字条件", pointer: "/components/schemas/ActionRequest/description", value: { discriminants: ["book", "reschedule", "cancel"] } },
    ],
  }],
} as unknown as RequirementAnalysis;

const sampleCase: TestCaseV2 = {
  id: "TC-001",
  scenario_id: "SCN-001",
  module: "预约办理",
  title: "预约截止前 30 分钟整点拒绝受理",
  priority: "P0",
  scenario_type: "boundary",
  technique: "equivalence_boundary",
  preconditions: ["已登录账号 A1，就诊人 P001 有效"],
  test_data: "{\"server_now\":\"2026-12-02T08:30:00+08:00\",\"slot_start\":\"09:00\"}",
  steps: [
    { order: 1, action: "在 08:30:00 整点点击原生确认提交预约", expected: "服务端拒绝并返回截止错误码，库存不变" },
  ],
  gherkin: "# language: zh-CN\n@TC-001\n功能: 预约截止校验\n  场景: 整点边界拒绝预约\n    假如 当前时间为开始前30分钟整点\n    当 用户提交预约确认\n    那么 服务端拒绝预约且库存不变",
  trace_refs: ["RULE-001"],
  source_refs: ["SRC-1"],
  risk_refs: ["RISK-001"],
  ai_evaluation: null,
};

const samplePlan: TestStrategyDocumentV2 = {
  schema_version: "test-design-plan/v2",
  system_type: "standard_business",
  summary: "预约策略",
  activated_focus_areas: ["预约"],
  activated_skills: [],
  strategy_markdown: "## 预约策略",
  coverage: computeCoverageMetrics([sampleCase], buildCompactRequirementContext(sampleRequirementDoc)),
  risks: [{
    id: "RISK-001", title: "截止校验", priority: "P0", category: "business_rule",
    description: "整点放行", trace_refs: ["RULE-001"], source_refs: ["SRC-1"],
  }],
  scenarios: [{
    id: "SCN-001", module: "预约", title: "截止校验", priority: "P0", scenario_type: "boundary", technique: "equivalence_boundary",
    objective: "验证整点拒绝", key_data_hint: "08:30", expected_outcome_hint: "拒绝", is_ai_case: false, ai_dimension: null,
    trace_refs: ["RULE-001"], source_refs: ["SRC-1"], risk_refs: ["RISK-001"],
  }],
};

const generationInput = {
  plan: samplePlan,
  requirementDoc: sampleRequirementDoc,
  apiKey: "offline",
  modelSettings: { model: "offline", source: "system", stage1ReasoningEffort: "high", stage2ReasoningEffort: "low" } as const,
};

describe("Test Design v2 skills, coverage rollup, Gherkin repair, and exporters", () => {
  it("keeps mandatory decisions in approved baseline coverage including merged and manually confirmed conflicts", () => {
    const snapshot = BaselineSnapshotSchema.parse({
      accepted: [
        { severity: "P0" },
        { issue_type: "conflict" },
        { review: { issueType: "conflict" } },
        { review: { decisionRequired: true } },
        { severity: "P1" },
      ].map(({ review, ...item }, index) => ({
        section: "open_questions",
        item: { id: `DEC-${index}`, source_refs: ["SRC-1"], description: "风险", category: "conditional_risk", ...item },
        review: { status: "accepted", verificationPlan: "复核时限", ...review },
      })),
      problemList: [{
        id: "DEC-0", description: "风险", issueType: "ambiguity", disposition: "accepted", mergeInto: "",
        decision: "保留", decisionBy: "测试", prdRevision: "", sourceRefs: ["SRC-1"], verificationPlan: "复核时限", knowledgeRefs: ["K1"],
      }],
      sourceRefs: [], reviews: [],
    });
    expect(snapshot.accepted[0].review.verificationPlan).toBe("复核时限");
    expect(snapshot.problemList?.[0].knowledgeRefs).toEqual(["K1"]);
    expect(requiredBaselineCoverageIds(snapshot)).toEqual(["DEC-0", "DEC-1", "DEC-2", "DEC-3"]);
  });

  it("counts actual sections independent of ID prefixes and respects explicit parent links over overlapping evidence", () => {
    const doc = {
      ...sampleRequirementDoc,
      requirements: sampleRequirementDoc.requirements.map((req) => ({ ...req, source_refs: ["SRC-1"] })),
      business_rules: [{ ...sampleRequirementDoc.business_rules[0], id: "CON-900" }],
      constraints: ["CON-001", "CONTRACT-001", "RULE-099", "SLA-42"].map((id) => ({
        ...sampleRequirementDoc.constraints[0], id, requirement_refs: ["REQ-002"],
      })),
    };
    const context = buildCompactRequirementContext(doc);
    const metrics = computeSuiteMetrics([{ ...sampleCase, trace_refs: ["CON-001", "CONTRACT-001", "RULE-099", "RULE-099", "CON-404"] }], context);
    expect(metrics.coverage.constraints).toEqual({ covered: 3, total: 4 });
    expect(metrics.coverage.business_rules).toEqual({ covered: 0, total: 1 });
    expect(metrics.coverage.requirements).toEqual({ covered: 1, total: 2 });
    expect(metrics.coverage.valid_trace_ref_pct).toBe(80);
    const ambiguous = computeCoverageMetrics([{ trace_refs: ["CON-900", "DEC-001"], source_refs: [] }], context);
    expect(ambiguous.requirements.covered).toBe(0);
    expect(ambiguous.constraints?.covered).toBe(0);
    expect(ambiguous.business_rules.covered).toBe(1);
    expect(ambiguous.valid_source_ref_pct).toBe(0);
    expect(computeCoverageMetrics([], context).valid_trace_ref_pct).toBe(0);
  });

  it("reads old plan and suite snapshots without inventing constraint counts", () => {
    const coverage = { ...samplePlan.coverage };
    delete coverage.constraints;
    expect(TestStrategyDocumentV2Schema.parse({ ...samplePlan, coverage }).coverage).not.toHaveProperty("constraints");
    const metrics = computeSuiteMetrics([{ ...sampleCase }], buildCompactRequirementContext(sampleRequirementDoc));
    const suite = TestCaseSuiteDocumentV2Schema.parse({
      schema_version: "test-case-suite/v2", summary: "旧版本", cases: [sampleCase], metrics: { ...metrics, coverage },
    });
    expect(suite.metrics.coverage).not.toHaveProperty("constraints");
  });

  it("supplies unreferenced limits and actual tool input and output fields to both batch and single case generation", async () => {
    const markdown = [
      "# tool_lookup", "## Input Schema", "```json", '{"type":"object","properties":{"slot_id":{"type":"string"}}}', "```",
      "## Output Schema", "```json", '{"type":"object","properties":{"available":{"type":"boolean"}}}', "```",
    ].join("\n");
    const contracts = collectRequirementContracts(createSources([], [{ originalname: "tool.md", mimetype: "text/markdown", buffer: Buffer.from(markdown) }]));
    const requirementDoc = {
      ...sampleRequirementDoc,
      contracts,
      constraints: [{ ...sampleRequirementDoc.constraints[0], description: "单账号限流 12 QPS，超时 3s" }],
      open_questions: [{ ...sampleRequirementDoc.open_questions[0], description: "最终决策为超时需回查，验证约定为复核幂等日志" }],
    };
    invoke.mockReset().mockResolvedValueOnce({ parsed: { cases: [sampleCase] } }).mockResolvedValueOnce({ parsed: sampleCase });
    const batch = await generateTestCasesV2({ ...generationInput, requirementDoc });
    await regenerateSingleTestCaseV2({ ...generationInput, requirementDoc, existingCase: sampleCase, instruction: "补全时间" });
    expect(batch.document.metrics.coverage.constraints).toEqual({ covered: 0, total: 1 });
    expect(invoke).toHaveBeenCalledTimes(2);
    for (const [[message]] of invoke.mock.calls) {
      expect(message.content).toContain("单账号限流 12 QPS，超时 3s");
      expect(message.content).toContain("最终决策为超时需回查，验证约定为复核幂等日志");
      expect(message.content).toContain("slot_id");
      expect(message.content).toContain("available");
      expect(message.content).toContain("跨约束");
    }
  });

  it("surfaces unknown generated references before a pruned empty set can appear fully valid", async () => {
    invoke.mockReset().mockResolvedValue({ parsed: { cases: [{ ...sampleCase, trace_refs: ["CON-404"] }] } });
    await expect(generateTestCasesV2(generationInput)).rejects.toThrow("CON-404");
  });

  it("retries broken Gherkin or invalid AI mismatch in Stage 2 batches and blocks persistent failures", async () => {
    const brokenCase = { ...sampleCase, gherkin: "完全不是合法 Gherkin 语法" };
    invoke
      .mockReset()
      .mockResolvedValueOnce({ parsed: { cases: [brokenCase] } })
      .mockResolvedValueOnce({ parsed: { cases: [sampleCase] } });
    const recovered = await generateTestCasesV2(generationInput);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(String(invoke.mock.calls[1][0][0].content)).toContain("Gherkin 语法校验失败");
    expect(recovered.document.metrics.gherkin_failed_ids).toEqual([]);
    expect(recovered.document.metrics.gherkin_pass_rate_pct).toBe(100);

    // Persistent broken Gherkin must fail rather than saving a broken suite
    invoke.mockReset().mockResolvedValue({ parsed: { cases: [brokenCase] } });
    await expect(generateTestCasesV2(generationInput)).rejects.toThrow("Gherkin 语法校验失败");
    expect(invoke).toHaveBeenCalledTimes(3);

    // Business scenario must not carry ai_evaluation
    invoke.mockReset().mockResolvedValue({
      parsed: {
        cases: [{
          ...sampleCase,
          ai_evaluation: { dimension: "safety", oracle_type: "code_evaluator", pass_criteria: "拦截" },
        }],
      },
    });
    await expect(generateTestCasesV2(generationInput)).rejects.toThrow("ai_evaluation 必须为 null");

    // Non-contiguous step order must be rejected
    invoke.mockReset().mockResolvedValue({
      parsed: { cases: [{ ...sampleCase, steps: [{ order: 2, action: "提交", expected: "拒绝" }] }] },
    });
    await expect(generateTestCasesV2(generationInput)).rejects.toThrow("连续编号");
  });

  it("scales scenario budget dynamically by requirement asset count while capping Stage 1B projection density", () => {
    expect(computeScenarioBudgetGuidance({ assetCount: 10 })).toEqual({ assetCount: 10, min: 8, max: 18 });
    expect(computeScenarioBudgetGuidance({ assetCount: 47 })).toEqual({ assetCount: 47, min: 21, max: 34 });
    expect(computeScenarioBudgetGuidance({ assetCount: 113 })).toEqual({ assetCount: 113, min: 51, max: 81 });
    expect(computeScenarioBudgetGuidance({ assetCount: 200 })).toEqual({ assetCount: 200, min: 60, max: 88 });
  });

  it("enforces controlled ai_dimension enums on new generations while keeping persisted legacy snapshots readable", async () => {
    // New generation schemas reject free-form invented dimensions
    expect(TestStrategyProjectionV2Schema.safeParse({
      system_type: "ai_agent_hybrid",
      summary: "策略",
      activated_focus_areas: ["AI"],
      risks: samplePlan.risks,
      scenarios: [{ ...samplePlan.scenarios[0], is_ai_case: true, ai_dimension: "意图路由（S/T）" }],
    }).success).toBe(false);
    expect(TestCaseBatchV2Schema.safeParse({
      cases: [{
        ...sampleCase,
        scenario_type: "ai_behavior",
        technique: "ai_evaluation",
        ai_evaluation: { dimension: "tool_permission_isolation", oracle_type: "tool_trace_assertion", pass_criteria: "拦截" },
      }],
    }).success).toBe(false);

    // Persisted document schemas remain backward-compatible with historical records
    expect(TestStrategyDocumentV2Schema.safeParse({
      ...samplePlan,
      scenarios: [{ ...samplePlan.scenarios[0], is_ai_case: true, ai_dimension: "意图路由与上下文截取（S/T）" }],
    }).success).toBe(true);
    const legacyAiCase: TestCaseV2 = {
      ...sampleCase,
      scenario_type: "ai_behavior",
      technique: "ai_evaluation",
      ai_evaluation: { dimension: "tool_permission_isolation", oracle_type: "tool_trace_assertion", pass_criteria: "拦截" },
    };
    const legacyMetrics = computeSuiteMetrics([{ ...legacyAiCase }], buildCompactRequirementContext(sampleRequirementDoc));
    expect(TestCaseSuiteDocumentV2Schema.safeParse({
      schema_version: "test-case-suite/v2",
      summary: "历史用例集",
      cases: [legacyAiCase],
      metrics: legacyMetrics,
    }).success).toBe(true);

    // Stage 2 rejects dimension drift between planned AI scenario and generated case
    const aiPlan: TestStrategyDocumentV2 = {
      ...samplePlan,
      scenarios: [{
        ...samplePlan.scenarios[0],
        scenario_type: "ai_behavior",
        technique: "ai_evaluation",
        is_ai_case: true,
        ai_dimension: "tool_invocation",
      }],
    };
    invoke.mockReset().mockResolvedValue({
      parsed: {
        cases: [{
          ...sampleCase,
          scenario_type: "ai_behavior",
          technique: "ai_evaluation",
          ai_evaluation: { dimension: "safety_refusal", oracle_type: "tool_trace_assertion", pass_criteria: "拦截" },
        }],
      },
    });
    await expect(generateTestCasesV2({ ...generationInput, plan: aiPlan })).rejects.toThrow("受控维度 tool_invocation 一致");
  });

  it("requires explicit TBD markers for unresolved mandatory open_questions in draft analysis, but not after baseline decision", async () => {
    const unresolvedDoc = {
      ...sampleRequirementDoc,
      open_questions: [{ id: "DEC-009", category: "conflict", description: "两份制度对退款上限口径冲突", source_refs: ["SRC-1"] }],
    } as unknown as RequirementAnalysis;
    const planWithDec: TestStrategyDocumentV2 = {
      ...samplePlan,
      scenarios: [{ ...samplePlan.scenarios[0], trace_refs: ["RULE-001", "DEC-009"] }],
    };

    // Without 待确认/未决 -> retries and rejects
    invoke.mockReset().mockResolvedValue({
      parsed: { cases: [{ ...sampleCase, trace_refs: ["RULE-001", "DEC-009"] }] },
    });
    await expect(generateTestCasesV2({ ...generationInput, requirementDoc: unresolvedDoc, plan: planWithDec }))
      .rejects.toThrow("未裁决的强制决策项（DEC-009）");

    // With explicit 待确认 marker -> passes cleanly
    invoke.mockReset().mockResolvedValueOnce({
      parsed: {
        cases: [{
          ...sampleCase,
          title: "【待确认】退款上限冲突校验",
          trace_refs: ["RULE-001", "DEC-009"],
        }],
      },
    });
    const marked = await generateTestCasesV2({ ...generationInput, requirementDoc: unresolvedDoc, plan: planWithDec });
    expect(marked.document.cases[0].title).toContain("待确认");

    // Once resolved in Baseline ("正式裁决为 ..."), no TBD marker is required
    const resolvedDoc = {
      ...sampleRequirementDoc,
      open_questions: [{ id: "DEC-009", category: "conflict", description: "两份制度冲突\n正式裁决为 以 500 元为准", source_refs: ["SRC-1"] }],
    } as unknown as RequirementAnalysis;
    invoke.mockReset().mockResolvedValueOnce({
      parsed: { cases: [{ ...sampleCase, trace_refs: ["RULE-001", "DEC-009"] }] },
    });
    const resolved = await generateTestCasesV2({ ...generationInput, requirementDoc: resolvedDoc, plan: planWithDec });
    expect(resolved.document.cases).toHaveLength(1);
  });

  it("renders frozen baseline inputs cleanly without [object Object] and passes acceptance criteria, knowledge, and source excerpts to Stage 1", async () => {
    const baselineDoc = requirementFromBaseline("ana-1", {
      record: { analysisId: "ana-1" },
      snapshot: {
        accepted: [
          {
            section: "summary",
            item: { id: "SUM-001", description: "电商售后退款与价保系统冻结基线", origin: "explicit", source_refs: ["SRC-1"], confidence: 1 },
            mergedFrom: [],
            review: { status: "accepted" },
          },
          {
            section: "requirements",
            item: {
              id: "REQ-001",
              title: "价保试算",
              description: "支持普通类目 7 天价保",
              acceptance_criteria: ["限时秒杀不参与价保核算"],
              origin: "explicit",
              source_refs: ["SRC-1"],
              confidence: 1,
            },
            mergedFrom: [],
            review: { status: "accepted" },
          },
        ],
        knowledgeEvidence: [{
          chunkId: "doc-1:chunk:1",
          documentId: "doc-1",
          filename: "02_售后SOP.md",
          score: 0.85,
          headings: ["价保排除项"],
          textPreview: "限时秒杀与百亿补贴不参与价保核算。",
        }],
        sourceRefs: [{
          id: "SRC-1",
          source_file_id: "ATT-1",
          source_file_name: "prd.md",
          locator_type: "paragraph",
          locator: "段落 3",
          excerpt: "普通类目签收后 7 天内支持价保，限时秒杀除外。",
          description: "价保规则",
          origin: "explicit",
          source_refs: [],
          confidence: 1,
        }],
        reviews: [],
      },
    });

    const overview = renderRequirementOverview(baselineDoc);
    expect(overview).toContain("电商售后退款与价保系统冻结基线");
    expect(overview).not.toContain("[object Object]");

    invoke
      .mockReset()
      .mockResolvedValueOnce({ content: "# 测试策略\n覆盖 REQ-001 价保规则。" })
      .mockResolvedValueOnce({
        parsed: {
          system_type: "standard_business",
          summary: "价保策略",
          activated_focus_areas: ["价保"],
          risks: [{
            id: "RISK-001", title: "秒杀误算价保", priority: "P0", category: "business_rule",
            description: "秒杀价被计入价保", trace_refs: ["REQ-001"], source_refs: ["SRC-1"],
          }],
          scenarios: [{
            id: "SCN-001", module: "价保", title: "秒杀排除价保", priority: "P0",
            scenario_type: "rule_combination", technique: "decision_table",
            objective: "验证秒杀订单不参与价保", key_data_hint: "秒杀单", expected_outcome_hint: "拒绝价保",
            is_ai_case: false, ai_dimension: null, trace_refs: ["REQ-001"], source_refs: ["SRC-1"], risk_refs: ["RISK-001"],
          }],
        },
      });

    await generateTestStrategyV2({
      requirementDoc: baselineDoc,
      apiKey: "offline",
      modelSettings: generationInput.modelSettings,
    });
    const stage1Prompt = String(invoke.mock.calls[0][0][0].content);
    expect(stage1Prompt).not.toContain("[object Object]");
    expect(stage1Prompt).toContain("电商售后退款与价保系统冻结基线");
    expect(stage1Prompt).toContain("限时秒杀不参与价保核算");
    expect(stage1Prompt).toContain("02_售后SOP.md");
    expect(stage1Prompt).toContain("普通类目签收后 7 天内支持价保，限时秒杀除外。");
  });

  it("activates only matched compact high-signal skills without domain-overfitted identifiers", () => {
    const plainCrud = selectV2TestDesignSkills("后台文章列表增删改查页面，展示标题和创建时间。");
    expect(plainCrud.map((s) => s.id)).toEqual([]);

    const hybridAi = selectV2TestDesignSkills("包含 Agent 工具调用、OpenAPI Schema 契约并发幂等、以及开始前 30 分钟截止边界与状态迁移。");
    expect(hybridAi.map((s) => s.id)).toEqual([
      "testing-for-ai-core",
      "contract-concurrency-testing",
      "boundary-state-matrix",
    ]);
    const combinedInstructions = hybridAi.map((s) => s.instruction).join("\n");
    for (const leakedToken of ["active_patient_id", "confirm_action", "operation_id", "08:00", "17:30", "改签"]) {
      expect(combinedInstructions).not.toContain(leakedToken);
    }
  });

  it("rolls up parent REQ-* coverage and extracts real OpenAPI contract entries", () => {
    const context = buildCompactRequirementContext(sampleRequirementDoc);
    const contractsSummary = context.compactPayload.contracts_summary as Array<{ filename: string; operations: unknown[]; review_signals: unknown[] }>;
    expect(contractsSummary).toHaveLength(1);
    expect(contractsSummary[0].filename).toBe("openapi.yaml");
    expect(contractsSummary[0].operations).toHaveLength(1);
    expect(contractsSummary[0].review_signals).toHaveLength(1);

    const coverage = computeCoverageMetrics(
      [
        { trace_refs: ["RULE-001"], source_refs: ["SRC-1"] },
        { trace_refs: ["RULE-002", "EXC-001", "DEC-001"], source_refs: ["SRC-2"] },
      ],
      context,
    );
    expect(coverage.requirements).toEqual({ covered: 2, total: 2 });
    expect(coverage.business_rules).toEqual({ covered: 2, total: 2 });
    expect(coverage.exceptions).toEqual({ covered: 1, total: 1 });
    expect(coverage.open_questions).toEqual({ covered: 1, total: 1 });
    expect(coverage.valid_trace_ref_pct).toBe(100);
    expect(coverage.valid_source_ref_pct).toBe(100);
  });

  it("deterministically repairs stray prose lines and misplaced language headers in zh-CN Gherkin without duplicating headers", () => {
    const dirty = `${sampleCase.gherkin}\n补充说明：这是游离文本不该出现在 Gherkin 里`;
    const repaired = repairDeterministicGherkin(dirty);
    expect(repaired.error).toBeUndefined();
    expect(repaired.repaired).toBe(true);
    expect(repaired.gherkin).not.toContain("补充说明");
    expect(repaired.gherkin.match(/# language: zh-CN/g)).toHaveLength(1);

    const misplacedHeader = "@TC-001\n# language: zh-CN\n功能: 预约截止校验\n  场景: 整点边界拒绝预约\n    假如 当前时间为开始前30分钟整点\n    当 用户提交预约确认\n    那么 服务端拒绝预约且库存不变";
    const fixedHeader = repairDeterministicGherkin(misplacedHeader);
    expect(fixedHeader.error).toBeUndefined();
    expect(fixedHeader.repaired).toBe(true);
    expect(fixedHeader.gherkin.startsWith("# language: zh-CN\n@TC-001\n")).toBe(true);
    expect(fixedHeader.gherkin.match(/# language: zh-CN/g)).toHaveLength(1);

    const broken = repairDeterministicGherkin("完全不是合法 Gherkin 语法");
    expect(broken.error).toBeTruthy();
  });

  it("exports Markdown, formula-safe Excel CSV, and Cucumber-parseable multi-case .feature", () => {
    const context = buildCompactRequirementContext(sampleRequirementDoc);
    const secondCase: TestCaseV2 = {
      ...sampleCase,
      id: "TC-002",
      scenario_id: "SCN-002",
      title: "=HYPERLINK(\"http://evil.test\",\"点我\") 恶意公式防护",
      test_data: "+8613800138000",
      gherkin: "# language: zh-CN\n@TC-002\n功能: 改签原子性\n  场景: 改签失败保留原预约\n    假如 原预约处于已预约状态\n    当 目标号源扣减失败\n    那么 原预约保持已预约且不扣新库存",
      trace_refs: ["RULE-002"],
      source_refs: ["SRC-2"],
    };
    const metrics = computeSuiteMetrics([{ ...sampleCase }, { ...secondCase }], context);
    const plan: TestDesignPlanRecord = {
      id: "plan-1",
      projectId: "proj-1",
      sourceType: "analysis",
      analysisId: "ana-1",
      baselineId: null,
      title: "门诊预约测试策略",
      version: 1,
      status: "draft",
      model: "gpt-6.2-sol",
      document: {
        schema_version: "test-design-plan/v2",
        system_type: "ai_agent_hybrid",
        summary: "测试策略摘要",
        activated_focus_areas: ["边界值"],
        activated_skills: ["boundary-state-matrix"],
        strategy_markdown: "## 策略正文",
        risks: [],
        scenarios: [],
        coverage: metrics.coverage,
      },
      usage: { inputTokens: 100, outputTokens: 200, totalTokens: 300, calls: 2 },
      durationMs: 12000,
      approvedBy: "",
      approvedAt: null,
      createdBy: "admin",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const suite: TestDesignSuiteRecord = {
      id: "suite-1",
      planId: "plan-1",
      projectId: "proj-1",
      baselineId: null,
      version: 1,
      status: "draft",
      model: "gpt-6.2-sol",
      document: {
        schema_version: "test-case-suite/v2",
        summary: "用例摘要",
        cases: [sampleCase, secondCase],
        metrics,
      },
      usage: { inputTokens: 100, outputTokens: 200, totalTokens: 300, calls: 1 },
      durationMs: 8000,
      approvedBy: "",
      approvedAt: null,
      createdBy: "admin",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const md = exportTestSuiteMarkdown(plan, suite);
    expect(md).toContain("约束 `0/1`");
    expect(md).toContain("门诊预约测试策略");
    expect(md).toContain("TC-001");
    expect(md).toContain("# language: zh-CN");

    const csv = exportTestSuiteCsv(suite);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("\"TC-001\"");
    expect(csv).toContain("\"\"server_now\"\"");
    // Formula neutralization checks
    expect(csv).toContain("\"'=HYPERLINK(");
    expect(csv).toContain("\"'+8613800138000\"");

    // Combined multi-case .feature MUST parse cleanly with @cucumber/gherkin
    const feature = exportTestSuiteFeature(suite, plan.title);
    const parser = new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher("zh-CN"));
    const parsedDoc = parser.parse(feature);
    expect(parsedDoc.feature?.name).toBe("门诊预约测试策略");
    expect(parsedDoc.feature?.children.filter((child) => child.scenario)).toHaveLength(2);
  });
});

const hasLocalPostgres = Boolean(process.env.PG_LOCAL_PASSWORD);

describe.skipIf(!hasLocalPostgres)("TestDesignV2PostgresStore integration", () => {
  it("enforces draft editing, baseline binding before freezing, and immutability after approval", async () => {
    const config = readAnalysisPostgresConfig(process.env);
    const schema = `tm_td2_${randomBytes(4).toString("hex")}`;
    const pool = new pg.Pool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      const store = new TestDesignV2PostgresStore(pool, schema);
      await store.setup();

      const context = buildCompactRequirementContext(sampleRequirementDoc);
      const metrics = computeSuiteMetrics([{ ...sampleCase }], context);
      const planDoc: TestStrategyDocumentV2 = {
        schema_version: "test-design-plan/v2",
        system_type: "ai_agent_hybrid",
        summary: "策略摘要",
        activated_focus_areas: ["边界值"],
        activated_skills: ["boundary-state-matrix"],
        strategy_markdown: "## 策略",
        risks: [{
          id: "RISK-001",
          title: "截止时刻误放行",
          priority: "P0",
          category: "business_rule",
          description: "30 分钟整点误放行",
          trace_refs: ["RULE-001"],
          source_refs: ["SRC-1"],
        }],
        scenarios: [{
          id: "SCN-001",
          module: "预约办理",
          title: "30分钟整点拒绝",
          priority: "P0",
          scenario_type: "boundary",
          technique: "equivalence_boundary",
          objective: "验证截止时刻不受理",
          key_data_hint: "08:30:00",
          expected_outcome_hint: "拒绝且库存不变",
          is_ai_case: false,
          ai_dimension: null,
          trace_refs: ["RULE-001"],
          source_refs: ["SRC-1"],
          risk_refs: ["RISK-001"],
        }],
        coverage: metrics.coverage,
      };

      const plan = await store.createPlan({
        projectId: "proj-1",
        sourceType: "analysis",
        analysisId: "ana-1",
        baselineId: null,
        title: "门诊策略",
        model: "gpt-6.2-sol",
        document: planDoc,
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, calls: 2 },
        durationMs: 1000,
        createdBy: "admin",
        trace: { provider: "phoenix", projectName: "testmesh-v2", traceId: "trace-plan-001" },
        promptVersion: V2_PROMPT_VERSIONS.strategy,
        promptSha256: "a".repeat(64),
      });
      expect(plan.version).toBe(1);
      expect(plan.status).toBe("draft");
      expect(plan.traceId).toBe("trace-plan-001");
      expect(plan.promptVersion).toBe(V2_PROMPT_VERSIONS.strategy);
      expect(plan.promptSha256).toBe("a".repeat(64));

      // Suite cannot be frozen while parent plan is still draft
      const earlySuite = await store.createSuite({
        planId: plan.id,
        projectId: "proj-1",
        baselineId: null,
        model: "gpt-6.2-sol",
        document: { schema_version: "test-case-suite/v2", summary: "1 条用例", cases: [sampleCase], metrics },
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, calls: 1 },
        durationMs: 500,
        createdBy: "admin",
      });
      await expect(store.approveSuite(earlySuite.id, "管理员", "baseline-001")).rejects.toThrow("请先批准所属测试策略");

      // Edit draft plan & approve -> becomes immutable
      const approvedPlan = await store.approvePlan(plan.id, "管理员");
      expect(approvedPlan.status).toBe("approved");
      await expect(store.updateDraftPlanDocument(plan.id, planDoc)).rejects.toThrow("不可修改");

      // Suite with broken Gherkin cannot be frozen even with baseline bound
      const brokenCase: TestCaseV2 = { ...sampleCase, gherkin: "完全不是合法 Gherkin" };
      const brokenMetrics = computeSuiteMetrics([{ ...brokenCase }], context);
      const brokenSuite = await store.createSuite({
        planId: plan.id,
        projectId: "proj-1",
        baselineId: null,
        model: "gpt-6.2-sol",
        document: { schema_version: "test-case-suite/v2", summary: "损坏用例", cases: [brokenCase], metrics: brokenMetrics },
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, calls: 1 },
        durationMs: 500,
        createdBy: "admin",
      });
      await expect(store.approveSuite(brokenSuite.id, "管理员", "baseline-001")).rejects.toThrow("Gherkin 语法未通过官方校验");

      // Create draft suite -> cannot freeze without baseline
      const suite = await store.createSuite({
        planId: plan.id,
        projectId: "proj-1",
        baselineId: null,
        model: "gpt-6.2-sol",
        document: { schema_version: "test-case-suite/v2", summary: "1 条用例", cases: [sampleCase], metrics },
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, calls: 1 },
        durationMs: 500,
        createdBy: "admin",
      });
      await expect(store.approveSuite(suite.id, "管理员")).rejects.toThrow("必须绑定已批准的 Requirement Baseline");

      // Bind baseline & freeze -> succeeds and becomes immutable (rebinding to another baseline rejected)
      await store.bindPlanBaseline(plan.id, "baseline-001");
      await expect(store.bindPlanBaseline(plan.id, "baseline-002")).rejects.toThrow("不可覆盖");
      const approvedSuite = await store.approveSuite(suite.id, "管理员");
      expect(approvedSuite.status).toBe("approved");
      expect(approvedSuite.baselineId).toBe("baseline-001");
      expect((await store.listApprovedPlans("baseline-001")).map((item) => item.id)).toContain(plan.id);
      expect((await store.listApprovedSuites()).map((item) => item.id)).toContain(suite.id);
      await expect(store.updateDraftSuiteDocument(suite.id, suite.document)).rejects.toThrow("不可修改");

      // Background job lifecycle: create -> progress -> complete, and orphan recovery on setup()
      const job = await store.createJob({
        projectId: "proj-1",
        kind: "plan",
        sourceType: "baseline",
        analysisId: "analysis-1",
        baselineId: "baseline-001",
        title: "异步策略测试",
        model: "gpt-6.2-sol",
        stage: "queued",
        stageDetail: "已入队",
        createdBy: "admin",
      });
      expect(job.status).toBe("running");
      await store.updateJobProgress(job.id, "stage1b_projection", "投影中");
      expect((await store.getJob(job.id)).stage).toBe("stage1b_projection");
      const doneJob = await store.completeJob(job.id, { resultPlanId: plan.id, stageDetail: "完成" });
      expect(doneJob?.status).toBe("completed");
      expect(doneJob?.resultPlanId).toBe(plan.id);

      const orphanJob = await store.createJob({
        projectId: "proj-1",
        kind: "cases",
        planId: plan.id,
        title: "模拟重启中断",
        model: "gpt-6.2-sol",
        stage: "stage2_cases",
        stageDetail: "运行中",
        createdBy: "admin",
      });
      await store.setup();
      const recovered = await store.getJob(orphanJob.id);
      expect(recovered.status).toBe("failed");
      expect(recovered.errorMessage).toContain("重启");
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await pool.end();
    }
  }, 15_000);
});
