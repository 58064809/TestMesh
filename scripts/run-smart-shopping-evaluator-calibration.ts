import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createOpenAIRequirementAnalysisModel } from "../server/requirement-analysis/agent.js";
import { assessEvaluatorCalibration } from "../server/ai-quality/evaluator-calibration.js";
import {
  EvaluatorCalibrationSampleSchema,
  runCalibrationJudge,
  runControlledCodeEvaluator,
} from "../server/prompt-engineering/requirement-analysis-evaluators.js";
import {
  REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION,
  REQUIREMENT_ANALYSIS_JUDGE_SYSTEM_PROMPT,
  REQUIREMENT_EVALUATOR_CALIBRATION_JUDGE_PROMPT,
} from "../server/prompt-engineering/requirement-analysis-judge-prompt.js";

const root = path.resolve(import.meta.dirname, "..");
const datasetPath = path.resolve(root, "evaluation/datasets/evaluator_benchmark/smart_shopping_v1.1/calibration_samples.jsonl");
const outputPath = path.resolve(root, "evaluation/results/smart-shopping-requirement-evaluator-calibration-v1.json");
const worksheetPath = path.resolve(root, "evaluation/results/smart-shopping-judge-calibration-adjudication-v1.json");
const datasetContent = await readFile(datasetPath, "utf8");
const datasetSha256 = createHash("sha256").update(datasetContent).digest("hex");
const samples = datasetContent.trim().split(/\r?\n/)
  .map((line) => EvaluatorCalibrationSampleSchema.parse(JSON.parse(line)));
const codeSamples = samples.filter((sample) => sample.evaluator_kind === "code");
const judgeSamples = samples.filter((sample) => sample.evaluator_kind === "llm_judge");

const codePredictions = new Map(codeSamples.map((sample) => {
  const result = runControlledCodeEvaluator(sample);
  return [sample.sample_id, result];
}));

const codeAssessment = assessEvaluatorCalibration({
  evaluatorName: "requirement_analysis_deterministic_suite",
  evaluatorVersion: "1.0.0",
  evaluatorKind: "code",
  targetDimensions: ["schema", "exact_fact", "traceability", "forbidden_claim"],
  evaluationSubjects: ["testmesh"], evaluationLayers: ["agent_decision"],
  phoenixDatasetId: "not-synced", phoenixDatasetVersionId: "local-candidate-v1", phoenixExperimentId: "local-calibration",
  calibratedBy: "controlled-by-construction",
  calibrationNote: "受控变异自动生成，标签由变异操作确定；不是业务 Gold 人工签署。",
  thresholds: {
    minimumSamples: 60, minimumAccuracyPct: 100, minimumMacroF1Pct: 100,
    minimumPerLabelRecallPct: 100, minimumRepeatAgreementPct: 100,
    minimumWorstSliceAccuracyPct: 100, minimumDoubleAnnotatedPct: 0,
  },
  rows: codeSamples.map((sample) => ({
    sampleId: sample.sample_id, slice: sample.slice,
    humanLabels: [sample.expected.verdict], adjudicatedLabel: sample.expected.verdict,
    adjudicationNote: "controlled mutation", evaluatorLabels: Array(3).fill(codePredictions.get(sample.sample_id)!.verdict),
  })),
});

const judgeRuns: Array<Array<{ sampleId: string; verdict: "PASS" | "FAIL"; defectType: string | null; confidence: number; rationale: string }>> = [];
let judgeExecutionError: string | null = null;
if (!process.env.OPENAI_API_KEY) {
  judgeExecutionError = "缺少 OPENAI_API_KEY；Code Evaluator 已校准，LLM Judge 尚未执行";
} else {
  const model = createOpenAIRequirementAnalysisModel(process.env.OPENAI_API_KEY, {
    timeout: 240_000, maxTokens: 20_000, reasoningEffort: "low", streaming: true,
  });
  try {
    for (let repeat = 0; repeat < 3; repeat += 1) judgeRuns.push(await runCalibrationJudge({ model, samples: judgeSamples }));
  } catch (error) {
    judgeExecutionError = error instanceof Error ? error.message : String(error);
  }
}

const byRun = judgeRuns.map((run) => new Map(run.map((result) => [result.sampleId, result])));
const judgeRows = judgeSamples.map((sample) => ({
  sampleId: sample.sample_id, slice: sample.slice,
  humanLabels: [sample.expected.verdict], adjudicatedLabel: sample.expected.verdict,
  adjudicationNote: "candidate label from AI-authored dataset; human double review pending",
  evaluatorLabels: byRun.map((run) => run.get(sample.sample_id)?.verdict ?? "ERROR"),
}));
const judgeAssessment = judgeRuns.length === 3 ? assessEvaluatorCalibration({
  evaluatorName: "requirement_analysis_llm_judge",
  evaluatorVersion: REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION,
  evaluatorKind: "llm_judge",
  targetDimensions: ["semantic_completeness", "groundedness", "issue_validity"],
  evaluationSubjects: ["testmesh"], evaluationLayers: ["agent_decision"],
  phoenixDatasetId: "not-synced", phoenixDatasetVersionId: "local-candidate-v1", phoenixExperimentId: "local-calibration",
  calibratedBy: "pending-human-adjudication",
  calibrationNote: "三次独立 Judge 重复；预期标签来自候选标注，尚未完成双人复核，因此不得作为正式校准通过证据。",
  thresholds: {
    minimumSamples: 60, minimumAccuracyPct: 95, minimumMacroF1Pct: 95,
    minimumPerLabelRecallPct: 95, minimumRepeatAgreementPct: 95,
    minimumWorstSliceAccuracyPct: 90, minimumDoubleAnnotatedPct: 20,
  },
  rows: judgeRows,
}) : null;

const defectTypeRows = judgeSamples.flatMap((sample) => byRun.map((run, repeat) => ({
  sampleId: sample.sample_id, repeat: repeat + 1, expected: sample.expected.defect_type,
  actual: run.get(sample.sample_id)?.defectType ?? null,
  correct: sample.expected.verdict === "PASS"
    ? run.get(sample.sample_id)?.verdict === "PASS"
    : run.get(sample.sample_id)?.defectType === sample.expected.defect_type,
})));
const defectTypeAccuracy = defectTypeRows.length
  ? defectTypeRows.filter((item) => item.correct).length / defectTypeRows.length
  : null;

const report = {
  schemaVersion: "requirement-evaluator-calibration/v1",
  generatedAt: new Date().toISOString(),
  dataset: {
    path: path.relative(root, datasetPath),
    sha256: datasetSha256,
    sampleCount: samples.length,
    codeSamples: codeSamples.length,
    judgeSamples: judgeSamples.length,
  },
  deterministic: {
    status: codeAssessment.passed ? "calibrated-controlled" : "failed",
    metrics: codeAssessment,
    rows: codeSamples.map((sample) => ({ sampleId: sample.sample_id, expected: sample.expected, actual: codePredictions.get(sample.sample_id) })),
  },
  llmJudge: {
    status: judgeExecutionError ? "execution-failed" : "provisional-awaiting-human-adjudication",
    promptVersion: REQUIREMENT_ANALYSIS_JUDGE_PROMPT_VERSION,
    promptSha256: createHash("sha256").update(`${REQUIREMENT_ANALYSIS_JUDGE_SYSTEM_PROMPT}\n${REQUIREMENT_EVALUATOR_CALIBRATION_JUDGE_PROMPT}`).digest("hex"),
    knowledgeBase: null,
    knowledgePolicy: "仅使用样本携带的 Gold 与原文证据；不加载 Agent RAG，防止职责耦合和数据污染。",
    repeats: judgeRuns.length,
    executionError: judgeExecutionError,
    metrics: judgeAssessment,
    defectTypeAccuracy,
    defectTypeRows,
    runs: judgeRuns,
  },
  releaseDecision: {
    deterministicEvaluatorUsableForControlledAssertions: codeAssessment.passed,
    llmJudgeFormallyCalibrated: false,
    blockers: [
      ...(judgeExecutionError ? [judgeExecutionError] : []),
      "LLM Judge 样本仍是 candidate label，缺少至少20%的双人独立标注与仲裁。",
      "V1.1 本身是评审稿，Gold Dataset 尚未由产品、研发、测试共同批准。",
    ],
  },
};
await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await writeFile(worksheetPath, `${JSON.stringify({
  datasetVersion: "1.0.0-candidate", datasetSha256, instructions: [
    "reviewer_a 与 reviewer_b 必须独立填写 PASS/FAIL 和 defect_type，不能查看 Judge 预测。",
    "两人不一致时由第三人填写 adjudicated_label 与 adjudication_note。",
    "至少覆盖全部 Judge 样本的20%；建议首版覆盖100%。",
  ],
  rows: judgeSamples.map((sample) => ({
    sampleId: sample.sample_id, slice: sample.slice, evaluator: sample.evaluator, input: sample.input,
    candidateExpected: sample.expected,
    reviewer_a: { label: null, defect_type: null, note: "" },
    reviewer_b: { label: null, defect_type: null, note: "" },
    adjudication: { label: null, defect_type: null, note: "" },
  })),
}, null, 2)}\n`, "utf8");

process.stdout.write(JSON.stringify({
  outputPath, worksheetPath,
  deterministicStatus: report.deterministic.status,
  llmJudgeStatus: report.llmJudge.status,
  judgeMetrics: judgeAssessment,
  defectTypeAccuracy,
}, null, 2));

if (!codeAssessment.passed || judgeExecutionError) process.exitCode = 1;
