import { createHash } from "node:crypto";
import { HumanMessage } from "@langchain/core/messages";
import { traceAgent } from "@arizeai/phoenix-otel";
import { createChatModel } from "../llm/model-factory.js";
import { currentPhoenixTraceReference, type PhoenixTraceReference } from "../observability/phoenix.js";
import { MANDATORY_DECISION_CATEGORIES, type RequirementAnalysis } from "../requirement-analysis/schema.js";
import type { EffectiveModelSettings } from "../system-settings/store.js";
import { normalizeChineseGherkin, validateChineseGherkin } from "./gherkin.js";
import {
  AI_DIMENSIONS_V2,
  AiDimensionV2Schema,
  GeneratedTestCaseV2Schema,
  TestCaseBatchV2Schema,
  TestCaseV2Schema,
  TestStrategyDocumentV2Schema,
  TestStrategyProjectionV2Schema,
  type TestCaseSuiteDocumentV2,
  type TestCaseV2,
  type TestCoverageSummaryV2,
  type TestDesignUsage,
  type TestRiskV2,
  type TestScenarioV2,
  type TestStrategyDocumentV2,
  type TestSuiteQualityMetricsV2,
} from "./v2-schema.js";
import { selectV2TestDesignSkills } from "./v2-skills.js";

const STAGE2_BATCH_SIZE = 12;
const STAGE2_CONCURRENCY = 6;
const STAGE2_BATCH_MAX_ATTEMPTS = 3;
const SINGLE_CASE_MAX_ATTEMPTS = 2;
const UNRESOLVED_TBD_PATTERN = /(?:待确认|未决|待定|待明确|未定义|取决于|TBD)/i;
const RESOLVED_DECISION_PATTERN = /(?:正式裁决为|最终决策为)/;

export const V2_PROMPT_VERSIONS = {
  strategy: "test-design-v2-strategy/v2",
  cases: "test-design-v2-cases/v2",
  singleCase: "test-design-v2-single-case/v2",
} as const;

export function computeV2PromptSha256(version: string, parts: readonly string[]): string {
  return createHash("sha256").update([version, ...parts].join("\n---\n")).digest("hex");
}

function createV2Model(
  apiKey: string,
  model: string,
  effort: "none" | "minimal" | "low" | "medium" | "high",
  maxTokens = 36_000,
) {
  return createChatModel({
    apiKey,
    model,
    reasoningEffort: effort,
    maxTokens,
    timeout: 420_000,
    streaming: true,
    maxRetries: 1,
  });
}

function addUsage(acc: TestDesignUsage, meta?: { input_tokens?: number; output_tokens?: number; total_tokens?: number }) {
  acc.calls += 1;
  if (!meta) return;
  acc.inputTokens += meta.input_tokens ?? 0;
  acc.outputTokens += meta.output_tokens ?? 0;
  acc.totalTokens += meta.total_tokens ?? ((meta.input_tokens ?? 0) + (meta.output_tokens ?? 0));
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string"
        ? part
        : (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : "")))
      .join("");
  }
  return String(content ?? "");
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => next()));
  return results;
}

const coverageSections = ["requirements", "business_rules", "exceptions", "constraints", "open_questions"] as const;
type CoverageSection = typeof coverageSections[number];

export interface CompactSourceExcerpt {
  id: string;
  file: string;
  loc: string;
  excerpt: string;
}

export interface CompactRequirementContext {
  validTraceIds: Set<string>;
  validSourceIds: Set<string>;
  unresolvedDecisionIds: Set<string>;
  assetCount: number;
  reqParentMap: Map<string, string[]>;
  assetById: Map<string, unknown>;
  sourceById: Map<string, RequirementAnalysis["sources"][number]>;
  referencedSources: CompactSourceExcerpt[];
  coverageSectionById: Map<string, CoverageSection>;
  totals: Record<CoverageSection, number>;
  compactPayload: Record<string, unknown>;
  signalText: string;
}

export function computeScenarioBudgetGuidance(context: Pick<CompactRequirementContext, "assetCount">): {
  assetCount: number;
  min: number;
  max: number;
} {
  const assetCount = Math.max(1, context.assetCount);
  const min = Math.max(8, Math.min(60, Math.round(assetCount * 0.45)));
  const max = Math.max(min + 10, Math.min(88, Math.round(assetCount * 0.72)));
  return { assetCount, min, max };
}

export function renderRequirementOverview(doc: RequirementAnalysis): string {
  const report = doc.report_markdown?.trim();
  if (report) return report;
  const lines: string[] = [];
  if (doc.executive_summary) {
    lines.push(`范围：${doc.executive_summary.scope}`);
    if (doc.executive_summary.key_takeaways.length) {
      lines.push(`核心要点：${doc.executive_summary.key_takeaways.join("；")}`);
    }
  }
  const rawSummary: unknown = doc.summary;
  const summaryText = typeof rawSummary === "string"
    ? rawSummary.trim()
    : doc.summary?.description?.trim();
  if (summaryText) {
    lines.push(`需求摘要：${summaryText}`);
  }
  if (!lines.length) {
    lines.push("当前输入为已批准且冻结的 Requirement Baseline，仅包含已接受需求资产、正式裁决、契约与原文证据（已排除未裁决或被驳回报告正文）。");
  }
  return lines.join("\n");
}

export function buildCompactRequirementContext(doc: RequirementAnalysis): CompactRequirementContext {
  const sourceById = new Map(doc.sources.map((s) => [s.id, s]));
  const assetById = new Map<string, unknown>();
  const coverageSectionById = new Map<string, CoverageSection>();
  for (const section of coverageSections) {
    for (const item of doc[section]) {
      assetById.set(item.id, item);
      coverageSectionById.set(item.id, section);
    }
  }
  for (const item of [...doc.features, ...doc.flows, ...doc.states]) assetById.set(item.id, item);

  const reqParentMap = new Map<string, string[]>();
  for (const item of [...doc.features, ...doc.business_rules, ...doc.flows, ...doc.states, ...doc.constraints, ...doc.exceptions]) {
    if (item.requirement_refs?.length) {
      reqParentMap.set(item.id, item.requirement_refs.filter((id) => coverageSectionById.get(id) === "requirements"));
    }
  }
  // Older rule views can lack parent links. A shared paragraph alone cannot disambiguate multiple requirements.
  for (const rule of doc.business_rules) {
    if (reqParentMap.has(rule.id) || !rule.source_refs.length) continue;
    const matches = doc.requirements.filter((req) => req.source_refs.length === rule.source_refs.length
      && rule.source_refs.every((src) => req.source_refs.includes(src)));
    if (matches.length === 1) reqParentMap.set(rule.id, [matches[0].id]);
  }

  const referencedSourceIds = new Set<string>(
    [
      ...(doc.actors ?? []),
      ...doc.requirements,
      ...doc.business_rules,
      ...doc.flows,
      ...doc.states,
      ...doc.constraints,
      ...doc.exceptions,
      ...doc.open_questions,
    ].flatMap((item) => item.source_refs ?? []),
  );
  const selectedSources = referencedSourceIds.size > 0
    ? doc.sources.filter((s) => referencedSourceIds.has(s.id))
    : doc.sources;
  const referencedSources: CompactSourceExcerpt[] = selectedSources.map((s) => {
    const raw = s as Record<string, unknown>;
    return {
      id: s.id,
      file: String(raw.source_file_name ?? raw.source_name ?? ""),
      loc: String(raw.locator ?? raw.location ?? ""),
      excerpt: s.excerpt,
    };
  });

  const knowledgeEvidence = (doc.knowledge_evidence ?? []).map((item) => ({
    ...("ref" in item ? { ref: item.ref, pool: item.pool } : {}),
    chunk_id: item.chunkId,
    filename: item.filename,
    headings: item.headings,
    ...("authority" in item && item.authority ? {
      authority: {
        document_key: item.authority.documentKey,
        revision: item.authority.revision,
        effective_from: item.authority.effectiveFrom,
        effective_until: item.authority.effectiveUntil,
        scope: item.authority.scope,
      },
    } : {}),
    text: "text" in item ? item.text : item.textPreview,
  }));

  const compactPayload: Record<string, unknown> = {
    ...(doc.actors?.length ? {
      actors: doc.actors.map((a) => ({
        id: a.id,
        ...(a.title ? { title: a.title } : {}),
        desc: a.description,
        refs: a.source_refs,
      })),
    } : {}),
    requirements: doc.requirements.map((r) => ({
      id: r.id,
      title: r.title,
      desc: r.description,
      ...(r.acceptance_criteria?.length ? { acceptance_criteria: r.acceptance_criteria } : {}),
      refs: r.source_refs,
    })),
    business_rules: doc.business_rules.map((r) => ({
      id: r.id,
      desc: r.description,
      ...(r.rule_details ? { rule_details: r.rule_details } : {}),
      refs: r.source_refs,
      requirement_refs: r.requirement_refs,
    })),
    flows: doc.flows.map((f) => ({
      id: f.id,
      desc: f.description,
      ...(f.flow_details ? { flow_details: f.flow_details } : {}),
      refs: f.source_refs,
      requirement_refs: f.requirement_refs,
    })),
    states: doc.states.map((s) => ({
      id: s.id,
      desc: s.description,
      ...(s.transition ? { transition: s.transition } : {}),
      refs: s.source_refs,
      requirement_refs: s.requirement_refs,
    })),
    constraints: doc.constraints.map((c) => ({ id: c.id, desc: c.description, refs: c.source_refs, requirement_refs: c.requirement_refs, runtime_contract: c.runtime_contract })),
    exceptions: doc.exceptions.map((e) => ({ id: e.id, desc: e.description, refs: e.source_refs, requirement_refs: e.requirement_refs })),
    open_questions: doc.open_questions.map((q) => ({
      id: q.id,
      category: q.category,
      ...(q.severity ? { severity: q.severity } : {}),
      desc: q.description,
      refs: q.source_refs,
    })),
    contracts_summary: (doc.contracts ?? []).map((c) => ({
      filename: c.filename,
      format: c.format,
      operations: c.entries
        .filter((entry) => entry.kind === "operation")
        .map((entry) => ({ name: entry.name, pointer: entry.pointer, value: entry.value })),
      tools: c.entries
        .filter((entry) => entry.kind === "tool")
        .map((entry) => ({ name: entry.name, pointer: entry.pointer, value: entry.value })),
      // JSON registries already embed schemas under each tool, Markdown and OpenAPI keep them separately.
      schemas: c.entries.filter((entry) => entry.kind === "schema" && !entry.pointer.startsWith("#/tools/")),
      output_examples: c.entries.filter((entry) => entry.kind === "output_example"),
      review_signals: c.entries
        .filter((entry) => entry.kind === "review_signal")
        .map((entry) => ({ name: entry.name, pointer: entry.pointer, value: entry.value })),
    })),
    ...(knowledgeEvidence.length ? { knowledge_evidence: knowledgeEvidence } : {}),
  };

  const unresolvedDecisionIds = new Set(
    doc.open_questions
      .filter((q) => Boolean(q.category && MANDATORY_DECISION_CATEGORIES.has(q.category))
        && !RESOLVED_DECISION_PATTERN.test(q.description))
      .map((q) => q.id),
  );
  const assetCount = doc.requirements.length
    + doc.business_rules.length
    + doc.flows.length
    + doc.states.length
    + doc.constraints.length
    + doc.exceptions.length
    + doc.open_questions.length;

  return {
    validTraceIds: new Set(assetById.keys()),
    validSourceIds: new Set(sourceById.keys()),
    unresolvedDecisionIds,
    assetCount,
    coverageSectionById,
    reqParentMap,
    assetById,
    sourceById,
    referencedSources,
    totals: {
      requirements: doc.requirements.length,
      business_rules: doc.business_rules.length,
      exceptions: doc.exceptions.length,
      constraints: doc.constraints.length,
      open_questions: doc.open_questions.length,
    },
    compactPayload,
    signalText: `${renderRequirementOverview(doc)}\n${JSON.stringify(compactPayload)}`,
  };
}

export function computeCoverageMetrics(
  items: Array<{ trace_refs: string[]; source_refs: string[] }>,
  context: CompactRequirementContext,
): TestCoverageSummaryV2 {
  let totalTrace = 0;
  let validTrace = 0;
  let totalSource = 0;
  let validSource = 0;
  const covered: Record<CoverageSection, Set<string>> = {
    requirements: new Set(), business_rules: new Set(), exceptions: new Set(), constraints: new Set(), open_questions: new Set(),
  };

  for (const item of items) {
    // Missing required references must not make an item appear fully traceable.
    totalTrace += Math.max(1, item.trace_refs.length);
    totalSource += Math.max(1, item.source_refs.length);
    for (const ref of item.trace_refs) {
      if (!context.validTraceIds.has(ref)) continue;
      validTrace += 1;
      const section = context.coverageSectionById.get(ref);
      if (section) covered[section].add(ref);
      for (const parent of context.reqParentMap.get(ref) ?? []) covered.requirements.add(parent);
    }
    for (const src of item.source_refs) {
      if (context.validSourceIds.has(src)) validSource += 1;
    }
  }

  const count = (section: CoverageSection) => ({ covered: covered[section].size, total: context.totals[section] });
  return {
    requirements: count("requirements"),
    business_rules: count("business_rules"),
    exceptions: count("exceptions"),
    constraints: count("constraints"),
    open_questions: count("open_questions"),
    valid_trace_ref_pct: totalTrace ? Number((validTrace / totalTrace * 100).toFixed(1)) : 0,
    valid_source_ref_pct: totalSource ? Number((validSource / totalSource * 100).toFixed(1)) : 0,
  };
}

function checkedRefs(owner: string, refs: string[], valid: Set<string>, required = true) {
  const unique = [...new Set(refs)];
  if (required && !unique.length) throw new Error(owner + " 缺少引用");
  const unknown = unique.filter((id) => !valid.has(id));
  if (unknown.length) throw new Error(owner + " 引用了不存在的 ID：" + unknown.join("、"));
  return unique;
}

function caseReferenceContext(context: CompactRequirementContext) {
  const { constraints, business_rules, exceptions, open_questions, contracts_summary } = context.compactPayload;
  const unresolvedLine = context.unresolvedDecisionIds.size > 0
    ? `\n当前未裁决的强制决策项（必须显式标为「待确认/未决」，严禁将未定错误码、阈值或业务口径写成既定断言）：${[...context.unresolvedDecisionIds].join("、")}。`
    : "";
  return `=== 跨约束校验与契约依据 ===
结合全局约束、规则、异常以及评审决策和验证约定，核对负载、限流、超时、重试、熔断与降级的触发条件和可观测结果。未决问题不得视为既定规则。不得编造阈值或假设已隔离，未知条件标为待确认。核对工具输入与输出 Schema，示例不构成强制契约。仅引用本条实际验证的资产（通常 1~4 个），禁止为凑覆盖而添加无关引用。${unresolvedLine}
${JSON.stringify({ constraints, business_rules, exceptions, open_questions, contracts_summary })}`;
}

export function repairDeterministicGherkin(raw: string): { gherkin: string; repaired: boolean; error?: string } {
  const normalized = normalizeChineseGherkin(raw);
  try {
    validateChineseGherkin(normalized);
    return { gherkin: normalized, repaired: false };
  } catch {
    const lines = normalized.split(/\r?\n/).map((line) => line.trimEnd());
    const filtered = lines.filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      // Drop any misplaced/duplicate language headers before prepending one canonical header at line 1.
      if (/^#\s*language\s*[:：]/i.test(trimmed)) return false;
      return /^(#|@|功能:|规则:|背景:|场景:|场景大纲:|例子:|\||假如|假设|假定|当|那么|而且|并且|同时|但是)/.test(trimmed);
    });
    while (filtered.length > 0 && !filtered[0].trim()) filtered.shift();
    filtered.unshift("# language: zh-CN");
    const candidate = normalizeChineseGherkin(filtered.join("\n"));
    try {
      validateChineseGherkin(candidate);
      return { gherkin: candidate, repaired: true };
    } catch (error) {
      return {
        gherkin: normalized,
        repaired: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function validateAndNormalizeGeneratedCase(
  generated: TestCaseV2,
  expected: { caseId: string; scenario?: TestScenarioV2 },
  context: CompactRequirementContext,
  validRiskIds: Set<string>,
): { testCase: TestCaseV2; gherkinRepaired: boolean } {
  const caseId = expected.caseId;
  const scenario = expected.scenario;
  const traceRefs = checkedRefs(`${caseId}.trace_refs`, generated.trace_refs, context.validTraceIds);
  const sourceRefs = checkedRefs(`${caseId}.source_refs`, generated.source_refs, context.validSourceIds);
  const riskRefs = checkedRefs(`${caseId}.risk_refs`, generated.risk_refs, validRiskIds, false);

  if (generated.steps.some((step, idx) => step.order !== idx + 1)) {
    throw new Error(`${caseId}.steps 必须从 1 开始连续编号`);
  }
  if (scenario) {
    if (scenario.is_ai_case && !generated.ai_evaluation) {
      throw new Error(`${caseId} 对应 AI 场景 ${scenario.id}，必须填写 ai_evaluation`);
    }
    if (!scenario.is_ai_case && generated.ai_evaluation !== null) {
      throw new Error(`${caseId} 对应普通业务场景 ${scenario.id}，ai_evaluation 必须为 null`);
    }
    if (scenario.is_ai_case && scenario.ai_dimension && generated.ai_evaluation
      && AiDimensionV2Schema.safeParse(scenario.ai_dimension).success
      && generated.ai_evaluation.dimension !== scenario.ai_dimension) {
      throw new Error(`${caseId}.ai_evaluation.dimension（${generated.ai_evaluation.dimension}）必须与场景 ${scenario.id} 规划的受控维度 ${scenario.ai_dimension} 一致`);
    }
  }

  const hitUnresolved = traceRefs.filter((id) => context.unresolvedDecisionIds.has(id));
  if (hitUnresolved.length > 0) {
    const combinedCaseText = [
      generated.title,
      ...generated.preconditions,
      generated.test_data,
      ...generated.steps.map((step) => step.expected),
    ].join("\n");
    if (!UNRESOLVED_TBD_PATTERN.test(combinedCaseText)) {
      throw new Error(`${caseId} 引用了未裁决的强制决策项（${hitUnresolved.join("、")}），但未在标题、前置条件、测试数据或预期结果中标明「待确认/未决」`);
    }
  }

  const gherkinCheck = repairDeterministicGherkin(generated.gherkin);
  if (gherkinCheck.error) {
    throw new Error(`${caseId} Gherkin 语法校验失败：${gherkinCheck.error}`);
  }

  return {
    testCase: {
      ...generated,
      id: caseId,
      scenario_id: scenario ? scenario.id : generated.scenario_id,
      module: scenario ? scenario.module : generated.module,
      priority: scenario ? scenario.priority : generated.priority,
      gherkin: gherkinCheck.gherkin,
      trace_refs: traceRefs,
      source_refs: sourceRefs,
      risk_refs: riskRefs,
    },
    gherkinRepaired: gherkinCheck.repaired,
  };
}

export function computeSuiteMetrics(
  cases: TestCaseV2[],
  context: CompactRequirementContext,
  previouslyRepairedIds?: ReadonlySet<string>,
): TestSuiteQualityMetricsV2 {
  const priorityCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
  let aiCases = 0;
  let gherkinValid = 0;
  let gherkinRepaired = 0;
  const gherkinFailedIds: string[] = [];

  for (const tc of cases) {
    priorityCounts[tc.priority] += 1;
    if (tc.ai_evaluation) aiCases += 1;
    const check = repairDeterministicGherkin(tc.gherkin);
    tc.gherkin = check.gherkin;
    if (check.error) {
      gherkinFailedIds.push(tc.id);
    } else if (check.repaired || previouslyRepairedIds?.has(tc.id)) {
      gherkinRepaired += 1;
    } else {
      gherkinValid += 1;
    }
  }

  const passed = gherkinValid + gherkinRepaired;
  return {
    total_cases: cases.length,
    ai_cases: aiCases,
    priority_counts: priorityCounts,
    gherkin_valid_count: gherkinValid,
    gherkin_repaired_count: gherkinRepaired,
    gherkin_failed_ids: gherkinFailedIds,
    gherkin_pass_rate_pct: cases.length ? Number((passed / cases.length * 100).toFixed(1)) : 0,
    coverage: computeCoverageMetrics(cases, context),
  };
}

async function generateTestStrategyV2Impl(input: {
  requirementDoc: RequirementAnalysis;
  apiKey: string;
  modelSettings: EffectiveModelSettings;
  userGuidance?: string;
  onProgress?: (stage: string, detail: string) => void | Promise<void>;
}): Promise<{
  document: TestStrategyDocumentV2;
  usage: TestDesignUsage;
  durationMs: number;
  promptVersion: string;
  promptSha256: string;
  observability?: PhoenixTraceReference;
}> {
  const startedAt = Date.now();
  const observability = currentPhoenixTraceReference();
  const usage: TestDesignUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 };
  const context = buildCompactRequirementContext(input.requirementDoc);
  const activeSkills = selectV2TestDesignSkills(context.signalText);
  const budget = computeScenarioBudgetGuidance(context);
  const promptVersion = V2_PROMPT_VERSIONS.strategy;
  const promptSha256 = computeV2PromptSha256(promptVersion, [
    AI_DIMENSIONS_V2.join(","),
    ...activeSkills.map((skill) => `${skill.id}:${skill.instruction}`),
  ]);
  const unresolvedPromptBlock = context.unresolvedDecisionIds.size > 0
    ? `\n5. **未决决策项边界保护**：以下强制决策项尚未完成人工裁决：${[...context.unresolvedDecisionIds].join("、")}。涉及这些 ID 的场景必须在标题或预期结果提示中明确标注「待确认/未决」及需确认口径，严禁将未定错误码、阈值或业务行为当作既定规格写死。`
    : "";

  // Stage 1A: Free Deep Thinking (high/configured effort, zero Strict Schema handcuffs)
  const stage1aModel = createV2Model(
    input.apiKey,
    input.modelSettings.model,
    input.modelSettings.stage1ReasoningEffort,
    36_000,
  );
  const s1aPrompt = `你是 TestMesh 首席测试架构师。请基于下面需求分析专家报告与结构化需求资产，制定一份高密度、风险驱动、可直接供研发与测试评审的 **测试策略与场景大纲**。

核心原则：
1. **按需求规模动态拆解 + 严格原子性（禁止超级打包，也不机械注水）**：
   - 当前共有 ${budget.assetCount} 项结构化需求资产，建议按模块规划约 **${budget.min}~${budget.max} 个**原子测试场景（SCN-001 起连续编号），以充分覆盖又不冗余为准。
   - **禁止把多个独立会话、独立快照或正交业务规则硬塞进同一条场景**（例如禁止在一条场景里写“子场景 A/B”或把“检索命中+检索未命中”两套独立快照打包成一条）；单会话内的多轮递进对话可以作为一条场景，但不同会话、不同故障分支或独立边界规则必须拆成独立场景。
   - **保留核心正向主路径（normal）**：除边界、异常、并发、安全与 AI 专项外，核心业务主链路必须有清晰的正向验收场景，避免整套用例几乎全是复合压测或负向异常。
2. **严格的优先级梯度校准（严禁 P0 通胀）**：
   - **P0（建议占 20%~35%）**：仅限会导致资金错扣、越权/隐私泄露、核心写事务破坏、安全/紧急边界失守或数据错乱的致命风险；
   - **P1（建议占 40%~50%）**：核心业务规则、关键时间/配额边界、主状态流转、接口条件必填契约；
   - **P2（建议占 15%~25%）**：一般异常降级、空态提示、多轮次要分支、兼容性与监控指标；
   - **P3（建议占 0%~10%）**：非语义展示一致性、文案/样式细节。
3. **100% 真实追溯与精准引用**：每个风险和场景必须引用真实存在的资产 ID 及原文证据 ID（SRC-*），每条原子场景聚焦 1~4 个直接验证的资产 ID，禁止堆砌无关引用凑数。保留所属需求和实际验证的规则、约束、接口契约等原始编号（包括 CON-*、CONTRACT-*），非功能及合规类约束须保留可追溯验证场景或明确标注验证边界。
4. **明确具体边界数据提示、跨约束自洽与 AI 维度规范**：
   - 在场景大纲里写清精确端点值、时间戳、JSON 字段、身份上下文与预期断言。当场景同时涉及负载、超时、限流、熔断、重试及降级约束时，前置条件与预期结果必须自洽；未知阈值标为待确认，严禁编造。
   - 涉及 AI/Agent 行为的场景，必须使用以下受控 \`ai_dimension\` 枚举之一：\`${AI_DIMENSIONS_V2.join(" | ")}\`；纯业务/接口/状态场景不设 AI 维度。${unresolvedPromptBlock}
${input.userGuidance?.trim() ? `\n用户额外关注重点：\n${input.userGuidance.trim()}\n` : ""}
${activeSkills.map((skill) => skill.instruction).join("\n\n")}

=== 需求分析专家报告与基线摘要 ===
${renderRequirementOverview(input.requirementDoc)}

=== 结构化需求资产与契约摘要 ===
${JSON.stringify(context.compactPayload)}${context.referencedSources.length ? `\n\n=== 关键原文证据摘录 ===\n${JSON.stringify(context.referencedSources)}` : ""}`;

  await input.onProgress?.("stage1a_strategy", `正在执行 Stage 1A：深度分析风险与原子测试场景大纲（规划规模 ${budget.min}~${budget.max} 条）...`);
  const s1aResp = await stage1aModel.invoke([new HumanMessage(s1aPrompt)], {
    signal: AbortSignal.timeout(420_000),
  });
  addUsage(usage, s1aResp.usage_metadata);
  const strategyMarkdown = extractText(s1aResp.content);

  await input.onProgress?.("stage1b_projection", "Stage 1A 策略大纲已完成，正在执行 Stage 1B：结构化投影与引用校验...");
  // Stage 1B: Fast Structured Projection (use verified stage2ReasoningEffort, default "low")
  const stage1bModel = createV2Model(
    input.apiKey,
    input.modelSettings.model,
    input.modelSettings.stage2ReasoningEffort,
    36_000,
  )
    .withStructuredOutput(TestStrategyProjectionV2Schema, { includeRaw: true });

  const s1bResp = await stage1bModel.invoke([
    new HumanMessage(`请将下面的中文《测试策略与场景大纲》无损投影为结构化 JSON。
要求：
- 保留全部 RISK-* 风险项与 SCN-* 场景（按模块顺序连续编号 SCN-001..SCN-NNN），保持大纲中的 P0/P1/P2/P3 分级不变。
- 每个风险和场景必须有 trace_refs 和 source_refs，分别严格来自合法需求资产 ID 列表与合法 SRC 证据 ID 列表。保留原有约束和接口契约 ID，以及 key_data_hint、expected_outcome_hint 里的跨约束前置条件、阈值、待确认标注和触发结果。
- 仅对 AI 意图/槽位/多轮/RAG/幻觉/工具权限/安全拒答/注入防护/隐私脱敏/鲁棒性场景设 is_ai_case=true，且 ai_dimension 必须严格取自受控枚举之一：${AI_DIMENSIONS_V2.join(" | ")}；纯业务/接口/状态场景设 is_ai_case=false 且 ai_dimension=null。

=== 合法资产 ID ===
${[...context.validTraceIds].join(", ")}

=== 合法 SRC 证据 ID ===
${[...context.validSourceIds].join(", ")}

=== 测试策略与场景大纲 ===
${strategyMarkdown}`),
  ], {
    signal: AbortSignal.timeout(420_000),
  });
  addUsage(usage, (s1bResp.raw as { usage_metadata?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } })?.usage_metadata);

  // Reject ungrounded references before computing coverage.
  const riskIdMap = new Map<string, string>();
  const risks: TestRiskV2[] = s1bResp.parsed.risks.map((risk, idx) => {
    const normalizedId = `RISK-${String(idx + 1).padStart(3, "0")}`;
    if (!riskIdMap.has(risk.id)) riskIdMap.set(risk.id, normalizedId);
    return {
      ...risk,
      id: normalizedId,
      trace_refs: checkedRefs(risk.id + ".trace_refs", risk.trace_refs, context.validTraceIds),
      source_refs: checkedRefs(risk.id + ".source_refs", risk.source_refs, context.validSourceIds),
    };
  });
  const validRiskIds = new Set(risks.map((r) => r.id));
  const scenarios: TestScenarioV2[] = s1bResp.parsed.scenarios.map((sc, idx) => {
    const normalizedId = `SCN-${String(idx + 1).padStart(3, "0")}`;
    const mappedRisks = sc.risk_refs.map((id) => riskIdMap.get(id) ?? id);
    if (sc.is_ai_case && !sc.ai_dimension) {
      throw new Error(`${normalizedId} 标记为 AI 场景（is_ai_case=true），但缺少受控 ai_dimension`);
    }
    return {
      ...sc,
      id: normalizedId,
      ai_dimension: sc.is_ai_case ? sc.ai_dimension : null,
      trace_refs: checkedRefs(sc.id + ".trace_refs", sc.trace_refs, context.validTraceIds),
      source_refs: checkedRefs(sc.id + ".source_refs", sc.source_refs, context.validSourceIds),
      risk_refs: checkedRefs(sc.id + ".risk_refs", mappedRisks, validRiskIds, false),
    };
  });

  const document = TestStrategyDocumentV2Schema.parse({
    ...s1bResp.parsed,
    schema_version: "test-design-plan/v2",
    strategy_markdown: strategyMarkdown,
    activated_skills: activeSkills.map((s) => s.id),
    risks,
    scenarios,
    coverage: computeCoverageMetrics(scenarios, context),
  });

  return {
    document,
    usage,
    durationMs: Date.now() - startedAt,
    promptVersion,
    promptSha256,
    observability,
  };
}

export const generateTestStrategyV2 = traceAgent(generateTestStrategyV2Impl, {
  name: "testmesh.test_design_v2.strategy",
  processInput: (input: Parameters<typeof generateTestStrategyV2Impl>[0]) => ({
    "testmesh.stage": "test-design-v2-strategy",
    "testmesh.model": input.modelSettings.model,
    "testmesh.prompt.version": V2_PROMPT_VERSIONS.strategy,
  }),
  processOutput: (output) => ({
    "testmesh.risk.count": output.document.risks.length,
    "testmesh.scenario.count": output.document.scenarios.length,
    "testmesh.prompt.version": output.promptVersion,
    "testmesh.prompt.package_sha256": output.promptSha256,
    "llm.token_count.total": output.usage.totalTokens,
  }),
});

async function generateTestCasesV2Impl(input: {
  plan: TestStrategyDocumentV2;
  requirementDoc: RequirementAnalysis;
  apiKey: string;
  modelSettings: EffectiveModelSettings;
  onProgress?: (stage: string, detail: string) => void | Promise<void>;
}): Promise<{
  document: TestCaseSuiteDocumentV2;
  usage: TestDesignUsage;
  durationMs: number;
  promptVersion: string;
  promptSha256: string;
  observability?: PhoenixTraceReference;
}> {
  const startedAt = Date.now();
  const observability = currentPhoenixTraceReference();
  const usage: TestDesignUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 };
  const context = buildCompactRequirementContext(input.requirementDoc);
  const promptVersion = V2_PROMPT_VERSIONS.cases;
  const promptSha256 = computeV2PromptSha256(promptVersion, [
    AI_DIMENSIONS_V2.join(","),
    String(STAGE2_BATCH_SIZE),
    String(STAGE2_BATCH_MAX_ATTEMPTS),
  ]);

  // Group scenarios by module and pack into balanced batches (~10-14 cases each) for 6-way 1-wave parallelism
  const byModule = new Map<string, TestScenarioV2[]>();
  for (const sc of input.plan.scenarios) {
    const list = byModule.get(sc.module) ?? [];
    list.push(sc);
    byModule.set(sc.module, list);
  }

  const batches: Array<{
    batchIndex: number;
    modules: string[];
    items: Array<{ caseId: string; scenario: TestScenarioV2 }>;
  }> = [];
  let tcSeq = 1;
  let currentModules: string[] = [];
  let currentItems: Array<{ caseId: string; scenario: TestScenarioV2 }> = [];
  for (const [mod, modScenarios] of byModule.entries()) {
    // Chunk oversized modules to <= STAGE2_BATCH_SIZE so no single batch is overloaded
    for (let start = 0; start < modScenarios.length; start += STAGE2_BATCH_SIZE) {
      const slice = modScenarios.slice(start, start + STAGE2_BATCH_SIZE);
      if (currentItems.length > 0 && currentItems.length + slice.length > STAGE2_BATCH_SIZE) {
        batches.push({ batchIndex: batches.length + 1, modules: [...new Set(currentModules)], items: currentItems });
        currentModules = [];
        currentItems = [];
      }
      currentModules.push(mod);
      for (const sc of slice) {
        currentItems.push({ caseId: `TC-${String(tcSeq++).padStart(3, "0")}`, scenario: sc });
      }
    }
  }
  if (currentItems.length > 0) {
    batches.push({ batchIndex: batches.length + 1, modules: [...new Set(currentModules)], items: currentItems });
  }

  const validRiskIds = new Set(input.plan.risks.map((r) => r.id));
  let completedBatches = 0;
  await input.onProgress?.(
    "stage2_cases",
    `正在并行生成 ${batches.length} 批测试用例（共 ${input.plan.scenarios.length} 条场景）...`,
  );

  // Stage 2: 6-way parallel batch generation at stage2ReasoningEffort (default "low") with bounded deterministic retry
  const batchOutputs = await runWithConcurrency(batches, STAGE2_CONCURRENCY, async (batch) => {
    const traceSet = new Set(batch.items.flatMap((x) => x.scenario.trace_refs));
    const srcSet = new Set(batch.items.flatMap((x) => x.scenario.source_refs));
    const riskSet = new Set(batch.items.flatMap((x) => x.scenario.risk_refs));
    const relAssets = [...traceSet].map((id) => context.assetById.get(id)).filter(Boolean);
    const relSources = [...srcSet].map((id) => context.sourceById.get(id)).filter(Boolean);
    const relRisks = input.plan.risks.filter((r) => riskSet.has(r.id));

    const batchModel = createV2Model(
      input.apiKey,
      input.modelSettings.model,
      input.modelSettings.stage2ReasoningEffort,
      28_000,
    ).withStructuredOutput(TestCaseBatchV2Schema, { includeRaw: true });

    const basePrompt = `你是资深测试工程师，请为下面这批固定场景（模块：${batch.modules.join("、")}）逐一生成高质量、可直接评审与执行的原子测试用例。

严格要求：
1. 必须严格按给定顺序为每一项生成 1 条原子测试用例，使用给定的 \`id\`（TC-xxx）、\`scenario_id\`（SCN-xxx）与 \`priority\`，不得增删合并；每条用例聚焦单一主验证目标，禁止在一则用例内塞入多个独立会话或独立快照（单会话内多轮递进对话除外）。
2. **test_data 必须具体真实且跨约束自洽**：写出精确时间戳、参数 JSON、身份/权限状态、已有业务数据与精确边界值，禁止出现“输入有效参数”“准备测试数据”等空话；若涉及批量/并发/压测负载与限流/频控/熔断规则并存，须在 \`preconditions\` 或 \`test_data\` 中显式说明阈值隔离或预期触发行为，不得出现前置条件与预期结果自相矛盾。
3. **steps 必须可执行、expected 必须可观察**：步骤 \`order\` 从 1 开始连续递增，覆盖页面展示、接口状态码/载荷字段、数据库/库存/会话状态变化等客观断言。
4. **gherkin 必须合法简体中文 Cucumber 语法**：
   - 首行必须是 \`# language: zh-CN\`（必须在 \`@TC-xxx\` 之前，且全文只能出现一次）
   - 紧接 \`@TC-xxx\` 标签
   - 包含 1 个 \`功能:\` 和且仅 1 个 \`场景:\`（或 \`场景大纲:\` + \`例子:\`）
   - 步骤行只能以 \`假如/当/那么/而且/但是\` 开头，禁止混入自由文本、Markdown 或项目符号。
5. **ai_evaluation 与 Oracle 纪律**：
   - 仅当场景 \`is_ai_case === true\` 时填写 \`ai_evaluation\`，且 \`dimension\` 必须与该场景的受控 \`ai_dimension\`（${AI_DIMENSIONS_V2.join(" | ")}）完全一致；普通业务场景填 \`null\`。
   - \`oracle_type\` 按断言本质选型：工具权限/调用/多轮轨迹/注入防护优先 \`tool_trace_assertion\` 或 \`code_evaluator\`；参数提取/结构化输出优先 \`schema_assertion\` 或 \`code_evaluator\`；隐私脱敏/硬规则/RAG 版本过滤优先 \`code_evaluator\` 或 \`tool_trace_assertion\`；**中文自然语言语义判断（如共情、不编造/如实告知、无绝对化用语、合规话术）优先使用 \`llm_judge\`，禁止用脆弱关键词白名单强行凑 \`code_evaluator\`**；**只有既无法代码断言也无法由 LLM Judge 稳定裁判时才使用 \`human_review\`**。
6. 严格保留真实的 \`trace_refs\`、\`source_refs\` 与 \`risk_refs\`；若引用了未裁决的强制决策项，必须在标题、前置条件、测试数据或预期结果中显式标明「待确认/未决」。

=== 本批待生成场景（共 ${batch.items.length} 条）===
${JSON.stringify(batch.items)}

=== 相关风险项 ===
${JSON.stringify(relRisks)}

=== 相关需求资产 ===
${JSON.stringify(relAssets)}

=== 相关原文证据 ===
${JSON.stringify(relSources)}

${caseReferenceContext(context)}`;

    let correction = "";
    let lastError: unknown;
    for (let attempt = 1; attempt <= STAGE2_BATCH_MAX_ATTEMPTS; attempt += 1) {
      const resp = await batchModel.invoke([
        new HumanMessage(`${basePrompt}${correction}`),
      ], {
        signal: AbortSignal.timeout(300_000),
      });
      addUsage(usage, (resp.raw as { usage_metadata?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } })?.usage_metadata);
      try {
        const byScenarioId = new Map<string, TestCaseV2>();
        for (const item of resp.parsed.cases) {
          if (!byScenarioId.has(item.scenario_id)) {
            byScenarioId.set(item.scenario_id, item);
          }
        }
        const missing = batch.items.filter((expected) => !byScenarioId.has(expected.scenario.id));
        if (missing.length > 0) {
          throw new Error(
            `批次 ${batch.batchIndex}（${batch.modules.join("、")}）遗漏了 ${missing.length} 个场景的用例：${missing.map((m) => m.scenario.id).join("、")}；已拒绝静默丢弃，请重试生成`,
          );
        }
        const validatedBatch = batch.items.map((expected) => validateAndNormalizeGeneratedCase(
          byScenarioId.get(expected.scenario.id)!,
          expected,
          context,
          validRiskIds,
        ));
        completedBatches += 1;
        await input.onProgress?.(
          "stage2_cases",
          `已完成 ${completedBatches} / ${batches.length} 批用例生成与 Gherkin 校验...`,
        );
        return validatedBatch;
      } catch (error) {
        lastError = error;
        if (attempt < STAGE2_BATCH_MAX_ATTEMPTS) {
          const message = error instanceof Error ? error.message : String(error);
          correction = `\n\n=== 上次输出未通过确定性门禁（第 ${attempt} 次）===\n错误：${message}\n请仅修复上述问题，保持本批全部场景的 id、scenario_id、合法引用、ai_evaluation 一致性与简体中文 Cucumber Gherkin 语法，重新输出完整 cases。`;
        }
      }
    }
    throw lastError;
  });

  const flatValidated = batchOutputs.flat();
  const cases = flatValidated.map((item) => item.testCase);
  const repairedIds = new Set(flatValidated.filter((item) => item.gherkinRepaired).map((item) => item.testCase.id));
  const metrics = computeSuiteMetrics(cases, context, repairedIds);
  return {
    document: {
      schema_version: "test-case-suite/v2",
      summary: `基于策略方案共生成 ${cases.length} 条可执行原子测试用例（P0 ${metrics.priority_counts.P0} / P1 ${metrics.priority_counts.P1} / P2 ${metrics.priority_counts.P2} / P3 ${metrics.priority_counts.P3}，AI 专项 ${metrics.ai_cases} 条）。`,
      cases,
      metrics,
    },
    usage,
    durationMs: Date.now() - startedAt,
    promptVersion,
    promptSha256,
    observability,
  };
}

export const generateTestCasesV2 = traceAgent(generateTestCasesV2Impl, {
  name: "testmesh.test_design_v2.cases",
  processInput: (input: Parameters<typeof generateTestCasesV2Impl>[0]) => ({
    "testmesh.stage": "test-design-v2-cases",
    "testmesh.model": input.modelSettings.model,
    "testmesh.scenario.count": input.plan.scenarios.length,
    "testmesh.prompt.version": V2_PROMPT_VERSIONS.cases,
  }),
  processOutput: (output) => ({
    "testmesh.test_case.count": output.document.cases.length,
    "testmesh.gherkin.pass_rate_pct": output.document.metrics.gherkin_pass_rate_pct,
    "testmesh.prompt.version": output.promptVersion,
    "testmesh.prompt.package_sha256": output.promptSha256,
    "llm.token_count.total": output.usage.totalTokens,
  }),
});

async function regenerateSingleTestCaseV2Impl(input: {
  existingCase: TestCaseV2;
  plan: TestStrategyDocumentV2;
  requirementDoc: RequirementAnalysis;
  instruction: string;
  apiKey: string;
  modelSettings: EffectiveModelSettings;
}): Promise<{
  testCase: TestCaseV2;
  usage: TestDesignUsage;
  promptVersion: string;
  promptSha256: string;
  observability?: PhoenixTraceReference;
}> {
  const observability = currentPhoenixTraceReference();
  const usage: TestDesignUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 };
  const promptVersion = V2_PROMPT_VERSIONS.singleCase;
  const promptSha256 = computeV2PromptSha256(promptVersion, [AI_DIMENSIONS_V2.join(","), String(SINGLE_CASE_MAX_ATTEMPTS)]);
  const context = buildCompactRequirementContext(input.requirementDoc);
  const scenario = input.plan.scenarios.find((s) => s.id === input.existingCase.scenario_id);
  const relSources = input.existingCase.source_refs.map((id) => context.sourceById.get(id)).filter(Boolean);
  const useStrictAiDimension = !scenario?.ai_dimension || AiDimensionV2Schema.safeParse(scenario.ai_dimension).success;
  const model = createV2Model(input.apiKey, input.modelSettings.model, "low", 8_000)
    .withStructuredOutput(useStrictAiDimension ? GeneratedTestCaseV2Schema : TestCaseV2Schema, { includeRaw: true });
  const validRiskIds = new Set(input.plan.risks.map((r) => r.id));

  const basePrompt = `请按用户的修改意见重写下面这条原子测试用例，保持 \`id\` (${input.existingCase.id}) 和 \`scenario_id\` (${input.existingCase.scenario_id}) 不变，确保具体测试数据、步骤断言与合法简体中文 Gherkin 完整无缺（首行必须是 \`# language: zh-CN\`，紧接 \`@${input.existingCase.id}\` 标签，仅包含 1 个场景）。

用户重写要求：
${input.instruction}

原测试用例：
${JSON.stringify(input.existingCase)}

对应场景规划：
${JSON.stringify(scenario ?? null)}

相关原文证据：
${JSON.stringify(relSources)}

保留真实的 trace_refs、source_refs、risk_refs，前置条件、数据、步骤断言和 Gherkin 必须一致。
${caseReferenceContext(context)}`;

  let correction = "";
  let lastError: unknown;
  for (let attempt = 1; attempt <= SINGLE_CASE_MAX_ATTEMPTS; attempt += 1) {
    const resp = await model.invoke([
      new HumanMessage(`${basePrompt}${correction}`),
    ], {
      signal: AbortSignal.timeout(120_000),
    });
    addUsage(usage, (resp.raw as { usage_metadata?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } })?.usage_metadata);
    try {
      const validated = validateAndNormalizeGeneratedCase(
        {
          ...resp.parsed,
          scenario_id: input.existingCase.scenario_id,
        },
        { caseId: input.existingCase.id, scenario },
        context,
        validRiskIds,
      );
      return {
        testCase: validated.testCase,
        usage,
        promptVersion,
        promptSha256,
        observability,
      };
    } catch (error) {
      lastError = error;
      if (attempt < SINGLE_CASE_MAX_ATTEMPTS) {
        const message = error instanceof Error ? error.message : String(error);
        correction = `\n\n=== 上次重写未通过确定性门禁 ===\n错误：${message}\n请仅修复上述问题后重新输出完整测试用例。`;
      }
    }
  }
  throw lastError;
}

export const regenerateSingleTestCaseV2 = traceAgent(regenerateSingleTestCaseV2Impl, {
  name: "testmesh.test_design_v2.regenerate_case",
  processInput: (input: Parameters<typeof regenerateSingleTestCaseV2Impl>[0]) => ({
    "testmesh.stage": "test-design-v2-single-case",
    "testmesh.model": input.modelSettings.model,
    "testmesh.test_case.id": input.existingCase.id,
    "testmesh.prompt.version": V2_PROMPT_VERSIONS.singleCase,
  }),
  processOutput: (output) => ({
    "testmesh.test_case.id": output.testCase.id,
    "testmesh.prompt.version": output.promptVersion,
    "testmesh.prompt.package_sha256": output.promptSha256,
    "llm.token_count.total": output.usage.totalTokens,
  }),
});
