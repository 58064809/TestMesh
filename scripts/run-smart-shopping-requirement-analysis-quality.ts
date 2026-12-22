import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { initializePhoenixTracing } from "../server/observability/phoenix.js";
import { createOpenAIRequirementAnalysisModel, runRequirementAnalysisAgent } from "../server/requirement-analysis/agent.js";
import { createSources } from "../server/requirement-analysis/sources.js";
import { RequirementAnalysisSchema } from "../server/requirement-analysis/schema.js";
import { MODEL } from "../server/requirement-analysis/config.js";
import {
  RequirementGoldItemSchema,
  RequirementSourceCatalogItemSchema,
  runRequirementAnalysisDeterministicEvaluation,
  runRequirementAnalysisSemanticJudge,
  runRequirementIssueValidityJudge,
} from "../server/prompt-engineering/requirement-analysis-evaluators.js";

if (!process.env.OPENAI_API_KEY) throw new Error("缺少 OPENAI_API_KEY");
initializePhoenixTracing();
const root = path.resolve(import.meta.dirname, "..");
const datasetRoot = path.resolve(root, "evaluation/datasets/requirement_analysis/smart_shopping_v1.1");
const sourcePath = path.join(datasetRoot, "prd_v1.1.md");
const outputRoot = path.resolve(root, "evaluation/results");
const qualityVariant = (process.env.REQUIREMENT_ANALYSIS_QUALITY_VARIANT ?? "v1").replaceAll(/[^a-zA-Z0-9._-]/g, "-");
const candidatePath = path.join(outputRoot, `smart-shopping-requirement-analysis-agent-output-${qualityVariant}.json`);
const reportPath = path.join(outputRoot, `smart-shopping-requirement-analysis-agent-quality-${qualityVariant}.json`);
const sourceBytes = await readFile(sourcePath);
const sources = createSources([{ originalname: "智能导购产品需求文档-PRD-V1.1-评审稿.md", mimetype: "text/markdown", buffer: sourceBytes }], []);
const readJsonl = async (name: string) => (await readFile(path.join(datasetRoot, name), "utf8"))
  .trim().split(/\r?\n/).map((line) => JSON.parse(line));
const sourceCatalog = (await readJsonl("source_catalog.jsonl")).map((item) => RequirementSourceCatalogItemSchema.parse(item));
const gold = (await Promise.all([
  readJsonl("core_facts.jsonl"), readJsonl("state_transitions.jsonl"), readJsonl("interface_contracts.jsonl"),
  readJsonl("cross_section_rules.jsonl"), readJsonl("explicit_open_issues.jsonl"),
])).flat().map((item) => RequirementGoldItemSchema.parse(item));

const agentModelId = process.env.REQUIREMENT_ANALYSIS_EXPERIMENT_MODEL ?? MODEL;
const agentModel = createOpenAIRequirementAnalysisModel(process.env.OPENAI_API_KEY, {
  model: agentModelId,
  timeout: 300_000, maxTokens: 40_000, reasoningEffort: "low", streaming: true,
});
await mkdir(outputRoot, { recursive: true });
const reuseCandidate = process.env.REUSE_REQUIREMENT_ANALYSIS_CANDIDATE === "true";
const run = reuseCandidate ? null : await runRequirementAnalysisAgent({
  taskId: `ra-quality-${randomUUID()}`,
  message: "请对上传的 PRD 做完整、忠实、可追溯的结构化需求分析；不要读取任何评测 Gold 或变异定义。",
  sources,
  model: agentModel,
  requestedBy: "quality-benchmark",
});
const candidate = run?.result ?? RequirementAnalysisSchema.parse(JSON.parse(await readFile(candidatePath, "utf8")));
if (run) await writeFile(candidatePath, `${JSON.stringify(run.result, null, 2)}\n`, "utf8");

const deterministic = runRequirementAnalysisDeterministicEvaluation({ candidate, goldItems: gold });
const judgeModel = createOpenAIRequirementAnalysisModel(process.env.OPENAI_API_KEY, {
  timeout: 300_000, maxTokens: 20_000, reasoningEffort: "low", streaming: true,
});
const reuseSemantic = process.env.REUSE_REQUIREMENT_ANALYSIS_SEMANTIC === "true";
const previousReport = reuseSemantic ? JSON.parse(await readFile(reportPath, "utf8")) as {
  evaluator: { judgePromptVersion: string; judgeUsage: { inputTokens: number; outputTokens: number; totalTokens: number } };
  semantic: { results: Awaited<ReturnType<typeof runRequirementAnalysisSemanticJudge>>["results"] };
} : null;
const semantic = previousReport ? {
  promptVersion: previousReport.evaluator.judgePromptVersion,
  usage: previousReport.evaluator.judgeUsage,
  results: previousReport.semantic.results,
} : await runRequirementAnalysisSemanticJudge({
  model: judgeModel, candidate, goldItems: gold, sourceCatalog, batchSize: 18,
});
const issueValidity = await runRequirementIssueValidityJudge({ model: judgeModel, candidate, sourceCatalog });
const ratio = (count: number, total: number) => total ? count / total : 1;
const covered = semantic.results.filter((item) => item.verdict === "covered");
const partial = semantic.results.filter((item) => item.verdict === "partial");
const missing = semantic.results.filter((item) => item.verdict === "missing");
const contradicted = semantic.results.filter((item) => item.verdict === "contradicted");
const byGold = new Map(gold.map((item) => [item.gold_id, item]));
const categories = [...new Set(gold.map((item) => item.category))].sort();
const categoryMetrics = Object.fromEntries(categories.map((category) => {
  const ids = new Set(gold.filter((item) => item.category === category).map((item) => item.gold_id));
  const rows = semantic.results.filter((item) => ids.has(item.goldId));
  return [category, {
    total: rows.length, covered: rows.filter((item) => item.verdict === "covered").length,
    partial: rows.filter((item) => item.verdict === "partial").length,
    missing: rows.filter((item) => item.verdict === "missing").length,
    contradicted: rows.filter((item) => item.verdict === "contradicted").length,
    strictRecall: ratio(rows.filter((item) => item.verdict === "covered").length, rows.length),
  }];
}));
const criticalIds = new Set(gold.filter((item) => item.criticality === "high").map((item) => item.gold_id));
const criticalResults = semantic.results.filter((item) => criticalIds.has(item.goldId));
const openIssueIds = new Set(gold.filter((item) => item.category === "explicit_open_issue").map((item) => item.gold_id));
const openIssueResults = semantic.results.filter((item) => openIssueIds.has(item.goldId));
const evidenceRows = semantic.results.filter((item) => item.verdict === "covered" || item.verdict === "partial");
const metrics = {
  goldCount: gold.length,
  covered: covered.length, partial: partial.length, missing: missing.length, contradicted: contradicted.length,
  strictRecall: ratio(covered.length, gold.length),
  lenientCoverage: ratio(covered.length + partial.length, gold.length),
  evidenceSupportRate: ratio(evidenceRows.filter((item) => item.evidenceSupported).length, evidenceRows.length),
  criticalRecall: ratio(criticalResults.filter((item) => item.verdict === "covered").length, criticalResults.length),
  explicitOpenIssueRecall: ratio(openIssueResults.filter((item) => item.verdict === "covered").length, openIssueResults.length),
  categoryMetrics,
  issueValidity: {
    reported: issueValidity.results.length,
    explicit: issueValidity.results.filter((item) => item.verdict === "explicit_open_issue").length,
    validInferred: issueValidity.results.filter((item) => item.verdict === "valid_review_question" || item.verdict === "conditional_risk").length,
    invalidOverreport: issueValidity.results.filter((item) => item.verdict === "invalid_overreport").length,
    duplicate: issueValidity.results.filter((item) => item.verdict === "duplicate").length,
  },
};
const checks = {
  schemaValid: deterministic.schemaValid,
  uniqueIds: deterministic.uniqueIds,
  sourceReferencesValid: deterministic.sourceReferencesValid,
  criticalRecall100: metrics.criticalRecall === 1,
  overallStrictRecallAtLeast95: metrics.strictRecall >= 0.95,
  evidenceSupportAtLeast95: metrics.evidenceSupportRate >= 0.95,
  explicitOpenIssues100: metrics.explicitOpenIssueRecall === 1,
  noInvalidOrDuplicateIssues: metrics.issueValidity.invalidOverreport === 0 && metrics.issueValidity.duplicate === 0,
};
const report = {
  schemaVersion: "requirement-analysis-agent-quality/v1",
  generatedAt: new Date().toISOString(),
  evidenceClass: "candidate-gold-evaluation",
  sourceDataset: "RA-SMART-SHOPPING-V1.1-CANDIDATE@1.0.0-candidate",
  sourceDocumentStatus: "under_review",
  agent: {
    model: run?.runtimeEvidence.llm?.model ?? (reuseCandidate ? null : agentModelId), promptVersion: run?.promptPackage.promptVersion ?? null,
    promptPackageSha256: run?.promptPackage.packageSha256 ?? null,
    skills: run?.promptPackage.skills.map((item) => `${item.id}@${item.version}`) ?? null,
    rules: run?.promptPackage.rules.map((item) => `${item.id}@${item.version}`) ?? null,
    usage: run?.runtimeEvidence.llm ?? null,
    reusedCandidate: reuseCandidate,
    metadataLimitation: reuseCandidate ? "首次运行在报告组装阶段失败；候选输出已落盘，但 Agent usage/package 元数据未随候选保存。" : null,
  },
  evaluator: {
    deterministicVersion: "requirement-analysis-deterministic/v1",
    judgePromptVersion: semantic.promptVersion,
    judgeModel: MODEL,
    judgeKnowledgeBase: null,
    judgeUsage: semantic.usage,
  },
  deterministic,
  semantic: { metrics, results: semantic.results },
  issueValidity,
  gate: { passed: Object.values(checks).every(Boolean), checks },
  limitations: [
    "Gold 与 PRD 均处于待人工评审状态，本报告不能作为正式发布结论。",
    "本轮未对 inferred issues 和全部 over-reporting 做最终人工裁决。",
    "LLM Judge 已通过受控样本校准，但人工双标覆盖率仍为0%。",
    "词面命中率仅用于诊断输出是否显式包含关键术语，不作为自由文本语义质量门禁；事实完整性由独立 LLM Judge 判定。",
  ],
};
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
process.stdout.write(JSON.stringify({
  candidatePath, reportPath, agentUsage: report.agent.usage, judgeUsage: semantic.usage,
  metrics, gate: report.gate,
  misses: [...missing, ...contradicted].map((item) => ({ ...item, description: byGold.get(item.goldId)?.description })),
}, null, 2));
