import { createClient } from "@arizeai/phoenix-client";
import { createDataset, getDataset } from "@arizeai/phoenix-client/datasets";
import { asEvaluator, runExperiment } from "@arizeai/phoenix-client/experiments";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { initializePhoenixTracing } from "../server/observability/phoenix.js";
import { createOpenAIRequirementAnalysisModel } from "../server/requirement-analysis/agent.js";
import {
  EvaluatorCalibrationSampleSchema,
  runCalibrationJudge,
  runControlledCodeEvaluator,
} from "../server/prompt-engineering/requirement-analysis-evaluators.js";
import { REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION } from "../server/prompt-engineering/requirement-analysis-judge-prompt.js";

if (!process.env.OPENAI_API_KEY) throw new Error("缺少 OPENAI_API_KEY");
initializePhoenixTracing();
const root = path.resolve(import.meta.dirname, "..");
const datasetPath = path.resolve(root, "evaluation/datasets/evaluator_benchmark/smart_shopping_v1.1/calibration_samples.jsonl");
const outputPath = path.resolve(root, "evaluation/results/smart-shopping-requirement-evaluator-phoenix-v1.json");
const samples = (await readFile(datasetPath, "utf8")).trim().split(/\r?\n/)
  .map((line) => EvaluatorCalibrationSampleSchema.parse(JSON.parse(line)));
const codeSamples = samples.filter((sample) => sample.evaluator_kind === "code");
const judgeSamples = samples.filter((sample) => sample.evaluator_kind === "llm_judge");
const byId = new Map(samples.map((sample) => [sample.sample_id, sample]));
const endpoint = process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006";
const client = createClient({ options: { baseUrl: endpoint } });

const fullDataset = await createDataset({
  client,
  name: "testmesh-requirement-analysis-evaluator-calibration-smart-shopping-v1-1",
  description: "120 条需求分析 Evaluator 校准样本：60 条确定性断言、60 条独立 LLM Judge；Gold 为候选标注，尚待人工双标。",
  examples: samples.map((sample) => ({
    id: sample.sample_id,
    input: { sampleId: sample.sample_id, evaluatorKind: sample.evaluator_kind, evaluator: sample.evaluator, slice: sample.slice, payload: sample.input },
    output: sample.expected,
    metadata: { annotationStatus: sample.annotation_status, datasetVersion: "1.1.0-candidate", expectedWithheldFromRuntime: true },
    splits: ["calibration", sample.evaluator_kind, sample.slice],
  })),
});
const fullDatasetRecord = await getDataset({ client, dataset: { datasetId: fullDataset.datasetId } });

const codeDataset = await createDataset({
  client,
  name: "testmesh-requirement-analysis-code-evaluator-calibration-v1-1",
  description: "60 条由受控变异构造的 Code Evaluator 校准样本。",
  examples: codeSamples.map((sample) => ({
    id: sample.sample_id, input: { sampleId: sample.sample_id }, output: sample.expected,
    metadata: { evaluator: sample.evaluator, slice: sample.slice, evidenceClass: "controlled-by-construction" },
    splits: ["calibration", "code", sample.slice],
  })),
});
const codeDatasetRecord = await getDataset({ client, dataset: { datasetId: codeDataset.datasetId } });
const codeExperiment = await runExperiment({
  client, dataset: { datasetId: codeDataset.datasetId },
  experimentName: `requirement-analysis-code-evaluator-v1-${Date.now()}`,
  experimentDescription: "实际执行 exact_fact、traceability、forbidden_claim 确定性断言。",
  experimentMetadata: { evaluatorVersion: "1.0.0", evidenceClass: "controlled-by-construction" },
  concurrency: 8,
  task: async (example: { input: { sampleId: string } }) => runControlledCodeEvaluator(byId.get(example.input.sampleId)!),
  evaluators: [asEvaluator({
    name: "code-evaluator-gold-agreement", kind: "CODE",
    evaluate: ({ output, expected }) => {
      const actual = output as { verdict?: string; defectType?: string | null };
      const gold = expected as { verdict?: string; defect_type?: string | null };
      const passed = actual.verdict === gold.verdict && actual.defectType === gold.defect_type;
      return { score: passed ? 1 : 0, label: passed ? "match" : "mismatch", explanation: `actual=${actual.verdict}/${actual.defectType}; expected=${gold.verdict}/${gold.defect_type}` };
    },
  })],
});

const judgeBatchDataset = await createDataset({
  client,
  name: "testmesh-requirement-analysis-llm-judge-batch-calibration-v1-1",
  description: "三次独立批量执行同一 Judge Prompt；每次覆盖60条语义样本，expected 不传给模型。",
  examples: [1, 2, 3].map((repeat) => ({
    id: `JUDGE-REPEAT-${repeat}`, input: { repeat, sampleIds: judgeSamples.map((sample) => sample.sample_id) },
    output: { labels: Object.fromEntries(judgeSamples.map((sample) => [sample.sample_id, sample.expected])) },
    metadata: { promptVersion: REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION, expectedWithheldFromModel: true },
    splits: ["calibration", "llm_judge", "repeat"],
  })),
});
const judgeBatchDatasetRecord = await getDataset({ client, dataset: { datasetId: judgeBatchDataset.datasetId } });
const model = createOpenAIRequirementAnalysisModel(process.env.OPENAI_API_KEY, {
  timeout: 240_000, maxTokens: 20_000, reasoningEffort: "low", streaming: true,
});
const judgeExperiment = await runExperiment({
  client, dataset: { datasetId: judgeBatchDataset.datasetId },
  experimentName: `requirement-analysis-llm-judge-v1-${Date.now()}`,
  experimentDescription: "独立 Judge Prompt 三次重复；不加载需求分析 Agent Prompt、Skills、Rules 或 RAG。",
  experimentMetadata: { promptVersion: REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION, knowledgeBase: null, evidenceClass: "candidate-calibration" },
  concurrency: 1,
  task: async () => ({ results: await runCalibrationJudge({ model, samples: judgeSamples }) }),
  evaluators: [asEvaluator({
    name: "llm-judge-batch-gold-agreement", kind: "CODE",
    evaluate: ({ output, expected }) => {
      const results = (output as { results?: Array<{ sampleId: string; verdict: string; defectType: string | null }> })?.results ?? [];
      const labels = (expected as { labels?: Record<string, { verdict: string; defect_type: string | null }> })?.labels ?? {};
      const matched = results.filter((item) => labels[item.sampleId]?.verdict === item.verdict
        && labels[item.sampleId]?.defect_type === item.defectType).length;
      const score = Object.keys(labels).length ? matched / Object.keys(labels).length : 0;
      return { score, label: score === 1 ? "all_match" : "has_mismatch", explanation: `${matched}/${Object.keys(labels).length} verdict+defectType exact matches` };
    },
  })],
});

const evidence = {
  schemaVersion: "requirement-evaluator-phoenix-evidence/v1",
  generatedAt: new Date().toISOString(), endpoint,
  fullDataset: { id: fullDataset.datasetId, versionId: fullDatasetRecord.versionId, examples: samples.length },
  codeDataset: { id: codeDataset.datasetId, versionId: codeDatasetRecord.versionId },
  codeExperiment: { id: codeExperiment.id, successfulRuns: codeExperiment.successfulRunCount, failedRuns: codeExperiment.failedRunCount },
  judgeBatchDataset: { id: judgeBatchDataset.datasetId, versionId: judgeBatchDatasetRecord.versionId },
  judgeExperiment: { id: judgeExperiment.id, successfulRuns: judgeExperiment.successfulRunCount, failedRuns: judgeExperiment.failedRunCount },
  limitations: ["Judge expected 标签尚未完成人工双标，Phoenix 证据证明真实执行与可追溯性，不等于正式校准通过。"],
};
await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
process.stdout.write(JSON.stringify({ outputPath, ...evidence }, null, 2));
if (codeExperiment.failedRunCount || judgeExperiment.failedRunCount) process.exitCode = 1;
