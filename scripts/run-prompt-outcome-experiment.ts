import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createClient } from "@arizeai/phoenix-client";
import { asEvaluator, runExperiment } from "@arizeai/phoenix-client/experiments";
import { ControlledBenchmarkSchema } from "../server/ai-quality/benchmark.js";
import { instrumentLangChainForPhoenix, refreshPhoenixInstrumentationProvider } from "../server/observability/phoenix.js";
import {
  comparePromptOutcomeSummaries, evaluatePromptOutcome, PromptOutcomeExpectedSchema,
  summarizePromptOutcomes, type PromptOutcomeSample,
} from "../server/prompt-engineering/outcome-evaluation.js";
import { MODEL } from "../server/requirement-analysis/config.js";
import { createSources } from "../server/requirement-analysis/sources.js";

type Variant = "baseline-pre-pe01" | "candidate";
interface DatasetExample { input: { message: string; sourceFilename: string; documentText: string }; output?: unknown }
interface ExperimentOutput extends PromptOutcomeSample { variant: Variant; packageSha256: string; promptVersion: string }

if (!process.env.OPENAI_API_KEY) throw new Error("缺少 OPENAI_API_KEY，Prompt Outcome Experiment 已停止");
const root = path.resolve(import.meta.dirname, "..");
const benchmark = ControlledBenchmarkSchema.parse(JSON.parse(await readFile(path.join(root, "evaluation", "requirement-analysis-controlled-v0.json"), "utf8")));
const endpoint = process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006";
process.env.PHOENIX_ENDPOINT = endpoint;
process.env.PHOENIX_COLLECTOR_ENDPOINT = endpoint;
instrumentLangChainForPhoenix();
const client = createClient({ options: { baseUrl: endpoint } });
const expectedByCase = new Map(benchmark.cases.map((item) => [item.id, item.expected]));
const caseIdFrom = (example: DatasetExample) => path.basename(example.input.sourceFilename, path.extname(example.input.sourceFilename));

function phoenixEvaluators() {
  const evaluate = (output: unknown, expected: unknown) => {
    if (!output) throw new Error("Agent 未返回结果");
    return evaluatePromptOutcome(output as ExperimentOutput, PromptOutcomeExpectedSchema.parse(expected));
  };
  return [
    asEvaluator({ name: "production-schema", kind: "CODE", evaluate: ({ output, expected }) => { const row = evaluate(output, expected); return { score: row.schemaPass ? 1 : 0, label: row.schemaPass ? "pass" : "fail", explanation: "使用 TestMesh 生产 Schema 判定。" }; } }),
    asEvaluator({ name: "controlled-defect-detected", kind: "CODE", evaluate: ({ output, expected }) => { const row = evaluate(output, expected); return { score: row.defectDetected ? 1 : 0, label: row.defectDetected ? "detected" : "missed", explanation: `目标缺陷${row.defectDetected ? "已" : "未"}检出。` }; } }),
    asEvaluator({ name: "controlled-evidence-located", kind: "CODE", evaluate: ({ output, expected }) => { const row = evaluate(output, expected); return { score: row.evidenceLocated ? 1 : 0, label: row.evidenceLocated ? "pass" : "review", explanation: `证据定位${row.evidenceLocated ? "满足" : "不满足"}预期。` }; } }),
    asEvaluator({ name: "controlled-overreporting", kind: "CODE", evaluate: ({ output, expected }) => { const row = evaluate(output, expected); return { score: row.overreportingPass ? 1 : 0, label: row.overreportingPass ? "pass" : "review", explanation: `共报告 ${row.openQuestionCount} 个问题，其中 ${row.additionalQuestionCount} 个不属于本样本目标；只有人工金标显式给出额外问题上限时才据此拦截。` }; } }),
  ];
}

async function runVariant(variant: Variant) {
  const experiment = await runExperiment({
    client, dataset: { datasetName: "testmesh-requirement-analysis-controlled" },
    experimentName: `prompt-outcome-${variant}-${MODEL}-${benchmark.version}`,
    experimentDescription: "相同模型、相同受控数据，仅比较 pre-PE01 base prompt 与当前 Prompt Package。",
    experimentMetadata: { model: MODEL, benchmarkVersion: benchmark.version, variant, dataClass: benchmark.status },
    concurrency: 2, useBatchSpanProcessor: false,
    task: async (example: DatasetExample): Promise<ExperimentOutput> => {
      refreshPhoenixInstrumentationProvider();
      const sources = createSources([{ originalname: example.input.sourceFilename, mimetype: "text/markdown", buffer: Buffer.from(example.input.documentText, "utf8") }], []);
      const startedAt = performance.now();
      const { createOpenAIRequirementAnalysisModel, runRequirementAnalysisAgent } = await import("../server/requirement-analysis/agent.js");
      const result = await runRequirementAnalysisAgent({
        message: example.input.message, sources, model: createOpenAIRequirementAnalysisModel(process.env.OPENAI_API_KEY!),
        requestedBy: "phoenix-prompt-outcome-experiment", promptExperimentVariant: variant,
      });
      return { caseId: caseIdFrom(example), variant, analysis: result.result, usage: result.usage,
        latencyMs: Math.round(performance.now() - startedAt), packageSha256: result.promptPackage.packageSha256,
        promptVersion: result.promptPackage.promptVersion };
    }, evaluators: phoenixEvaluators(),
  });
  const outputs = Object.values(experiment.runs).filter((run) => run.output && !run.error).map((run) => run.output as ExperimentOutput);
  const evaluations = outputs.map((output) => {
    const expected = expectedByCase.get(output.caseId);
    if (!expected) throw new Error(`找不到受控预期：${output.caseId}`);
    return evaluatePromptOutcome(output, expected);
  });
  if (outputs.length !== benchmark.cases.length) throw new Error(`${variant} 只完成 ${outputs.length}/${benchmark.cases.length} 条，禁止生成比较结论`);
  return { experimentId: experiment.id, datasetId: experiment.datasetId, projectName: experiment.projectName,
    packageHashes: [...new Set(outputs.map((output) => output.packageSha256))],
    promptVersions: [...new Set(outputs.map((output) => output.promptVersion))], summary: summarizePromptOutcomes(evaluations) };
}

const baselineReportPath = process.env.PROMPT_OUTCOME_BASELINE_REPORT;
let baseline;
if (baselineReportPath) {
  const previous = JSON.parse(await readFile(path.resolve(baselineReportPath), "utf8")) as {
    model: string;
    benchmark: { version: string };
    baseline: Awaited<ReturnType<typeof runVariant>>;
  };
  if (previous.model !== MODEL || previous.benchmark.version !== benchmark.version || previous.baseline.summary.sampleCount !== benchmark.cases.length) {
    throw new Error("复用的 baseline 与当前模型、Dataset 版本或样本数量不一致");
  }
  baseline = previous.baseline;
} else {
  baseline = await runVariant("baseline-pre-pe01");
}
const candidate = await runVariant("candidate");
const report = { schemaVersion: "prompt-outcome-comparison/v1", createdAt: new Date().toISOString(), model: MODEL,
  benchmark: { version: benchmark.version, status: benchmark.status, limitations: benchmark.limitations },
  baselineReusedFrom: baselineReportPath ? path.resolve(baselineReportPath) : null, baseline, candidate,
  comparison: comparePromptOutcomeSummaries(baseline.summary, candidate.summary) };
const reportDirectory = path.join(root, "data", "prompt-experiments");
await mkdir(reportDirectory, { recursive: true });
const reportPath = path.join(reportDirectory, `${report.createdAt.replaceAll(":", "-")}.json`);
await writeFile(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ reportPath, ...report }, null, 2));

