import { createClient } from "@arizeai/phoenix-client";
import { createDataset, getDataset } from "@arizeai/phoenix-client/datasets";
import { asEvaluator, runExperiment } from "@arizeai/phoenix-client/experiments";
import { EvaluatorCalibrationService } from "../server/ai-quality/evaluator-calibration.js";
import { createAnalysisPostgresResources } from "../server/requirement-analysis/postgres.js";

const endpoint = process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006";
const client = createClient({ options: { baseUrl: endpoint } });
const examples = Array.from({ length: 20 }, (_, index) => {
  const gold = index % 2 === 0 ? "pass" : "fail";
  const deliberatelyWrong = index === 8 || index === 19;
  const predicted = deliberatelyWrong ? (gold === "pass" ? "fail" : "pass") : gold;
  return {
    id: `CAL-${String(index + 1).padStart(3, "0")}`,
    input: { predicted, artifact: `controlled-evaluator-artifact-${index + 1}` },
    output: { gold },
    metadata: {
      slice: index < 10 ? "business-rules" : "tool-evidence",
      evidenceClass: "controlled-synthetic",
      limitation: "仅用于验证 Evaluator 校准、切片和门禁链路，不代表生产分布。",
    },
    splits: ["calibration", index < 10 ? "business-rules" : "tool-evidence"],
  };
});

const datasetName = `testmesh-evaluator-calibration-controlled-v1`;
const { datasetId } = await createDataset({
  client,
  name: datasetName,
  description: "20 条受控二分类金标准，用于演示 Evaluator 独立校准；非生产证据。",
  examples,
});
const dataset = await getDataset({ client, dataset: { datasetId } });
const experiment = await runExperiment({
  client,
  dataset: { datasetId },
  experimentName: `controlled-code-evaluator-calibration-${Date.now()}`,
  experimentDescription: "运行确定性二分类代码 Evaluator，并保留实际 Phoenix Experiment 证据。",
  experimentMetadata: { evidenceClass: "controlled-synthetic", evaluatorVersion: "1.0.0" },
  concurrency: 4,
  task: async (example: { input: { predicted: string } }) => ({ predicted: example.input.predicted }),
  evaluators: [asEvaluator({
    name: "controlled-gold-label-code",
    kind: "CODE",
    evaluate: ({ output, expected }) => {
      const predicted = String((output as { predicted?: string } | undefined)?.predicted ?? "missing");
      const gold = String((expected as { gold?: string } | undefined)?.gold ?? "missing");
      return { score: predicted === gold ? 1 : 0, label: predicted, explanation: `predicted=${predicted}; gold=${gold}` };
    },
  })],
});

const resources = await createAnalysisPostgresResources();
try {
  const service = new EvaluatorCalibrationService(resources.aiQualityStore);
  const record = await service.calibrate({
    evaluatorName: "controlled_gold_label_code",
    evaluatorVersion: "1.0.0",
    evaluatorKind: "code",
    targetDimensions: ["business_rule", "tool_evidence"],
    evaluationSubjects: ["target_application", "testmesh"],
    evaluationLayers: ["agent_decision", "tool_execution", "business_outcome", "final_response"],
    phoenixDatasetId: datasetId,
    phoenixDatasetVersionId: dataset.versionId,
    phoenixExperimentId: experiment.id,
    calibratedBy: "受控演示双人标注组（非生产签署）",
    calibrationNote: "controlled-synthetic：20 条二分类、2 个切片、3 次确定性重复；仅演示 Evaluator 质量门禁。",
    thresholds: {
      minimumSamples: 20, minimumAccuracyPct: 85, minimumMacroF1Pct: 80,
      minimumPerLabelRecallPct: 75, minimumRepeatAgreementPct: 90,
      minimumWorstSliceAccuracyPct: 70, minimumDoubleAnnotatedPct: 20,
    },
    rows: examples.map((example, index) => ({
      sampleId: example.id,
      slice: String(example.metadata.slice),
      humanLabels: index < 4 ? [String(example.output.gold), String(example.output.gold)] : [String(example.output.gold)],
      adjudicatedLabel: String(example.output.gold),
      adjudicationNote: "",
      evaluatorLabels: [String(example.input.predicted), String(example.input.predicted), String(example.input.predicted)],
    })),
  });
  console.log(JSON.stringify({
    calibrationId: record.id,
    passed: record.passed,
    metrics: record.metrics,
    phoenixDatasetId: datasetId,
    phoenixDatasetVersionId: dataset.versionId,
    phoenixExperimentId: experiment.id,
    successfulRuns: experiment.successfulRunCount,
    failedRuns: experiment.failedRunCount,
  }, null, 2));
} finally {
  await resources.close();
}
