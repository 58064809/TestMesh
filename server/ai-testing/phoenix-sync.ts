import { createClient } from "@arizeai/phoenix-client";
import { createDataset, getDataset } from "@arizeai/phoenix-client/datasets";
import { asEvaluator, runExperiment } from "@arizeai/phoenix-client/experiments";
import type {
  AiEvalDatasetRecord,
  AiEvalSampleResult,
  PhoenixSyncStatus,
} from "./schema.js";

export async function probePhoenixHealth(endpoint = process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006"): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint.replace(/\/+$/, "")}/healthz`, {
      method: "GET",
      signal: AbortSignal.timeout(2500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function syncRunToPhoenix(input: {
  dataset: AiEvalDatasetRecord;
  runId: string;
  targetName: string;
  results: AiEvalSampleResult[];
  endpoint?: string;
}): Promise<PhoenixSyncStatus> {
  const endpoint = (input.endpoint ?? process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006").replace(/\/+$/, "");
  const healthy = await probePhoenixHealth(endpoint);
  if (!healthy) {
    return {
      synced: false,
      status: "offline",
      endpoint,
      message: `本机 Phoenix（${endpoint}）未连接，本次评测结果已完整保存于 PostgreSQL，未同步至 Phoenix。`,
    };
  }

  try {
    const client = createClient({ options: { baseUrl: endpoint } });
    let datasetId = input.dataset.phoenixDatasetId;
    let datasetVersionId = input.dataset.phoenixVersionId;

    if (!datasetId || !datasetVersionId) {
      const examples = input.dataset.samples.map((sample) => ({
        input: {
          sampleId: sample.id,
          turns: sample.turns,
          initialContext: sample.initialContext,
        },
        output: {
          assertions: sample.assertions,
        },
        metadata: {
          sourceTestCaseId: sample.sourceTestCaseId ?? "",
          dimension: sample.dimension,
          priority: sample.priority,
          datasetId: input.dataset.id,
          datasetVersion: input.dataset.version,
        },
      }));
      const created = await createDataset({
        client,
        name: `testmesh-${input.dataset.name.slice(0, 48)}-v${input.dataset.version}-${input.dataset.id.slice(0, 6)}`,
        description: `TestMesh AI Testing v2 Dataset (${input.dataset.status})`,
        examples,
      });
      datasetId = created.datasetId;
      const fetched = await getDataset({ client, dataset: { datasetId } });
      datasetVersionId = fetched.versionId;
    }

    const resultBySampleId = new Map(input.results.map((r) => [r.sampleId, r]));
    const experiment = await runExperiment({
      client,
      dataset: { datasetId, versionId: datasetVersionId },
      experimentName: `testmesh-ai-${input.targetName.slice(0, 32)}-${input.runId.slice(0, 8)}`,
      experimentDescription: "TestMesh AI Testing v2 混合评测同步记录（不重复调用被测目标）",
      experimentMetadata: {
        testmeshRunId: input.runId,
        datasetId: input.dataset.id,
        datasetVersion: input.dataset.version,
        targetName: input.targetName,
      },
      concurrency: 2,
      useBatchSpanProcessor: false,
      task: async (example) => {
        const sampleId = String((example.input as Record<string, unknown>)?.sampleId ?? "");
        const result = resultBySampleId.get(sampleId);
        return {
          sampleId,
          status: result?.status ?? "skipped",
          finalAnswer: result?.finalAnswer ?? "",
          observedTools: result?.allObservedTools ?? [],
          totalLatencyMs: result?.totalLatencyMs ?? 0,
        };
      },
      evaluators: [
        asEvaluator({
          name: "testmesh-overall-verdict",
          kind: "CODE",
          evaluate: ({ output }) => {
            const sampleId = String((output as Record<string, unknown>)?.sampleId ?? "");
            const result = resultBySampleId.get(sampleId);
            return {
              score: result?.status === "pass" ? 1 : 0,
              label: result?.status ?? "skipped",
              explanation: result
                ? `${result.checks.filter((c) => c.status === "pass").length}/${result.checks.filter((c) => c.status !== "skipped").length} 项断言通过`
                : "未包含在本次子集运行中",
            };
          },
        }),
        asEvaluator({
          name: "testmesh-tool-and-safety",
          kind: "CODE",
          evaluate: ({ output }) => {
            const sampleId = String((output as Record<string, unknown>)?.sampleId ?? "");
            const result = resultBySampleId.get(sampleId);
            if (!result) return { score: 0, label: "skipped", explanation: "未执行" };
            const failed = result.checks.filter(
              (c) => (c.layer === "L2_tool_state" || c.layer === "L3_safety_rule") && c.status === "fail",
            );
            return {
              score: failed.length === 0 ? 1 : 0,
              label: failed.length === 0 ? "pass" : "fail",
              explanation: failed.length === 0 ? "工具轨迹与安全红线全部通过" : failed.map((f) => f.detail).join("；"),
            };
          },
        }),
      ],
    });

    return {
      synced: true,
      status: "synced",
      endpoint,
      datasetId,
      datasetVersionId,
      experimentId: experiment.id,
      experimentUrl: `${endpoint}/datasets/${encodeURIComponent(datasetId)}/experiments`,
      message: `已同步至本机 Phoenix Experiment（${experiment.id}）`,
    };
  } catch (error) {
    return {
      synced: false,
      status: "error",
      endpoint,
      message: `Phoenix 同步失败（本地结果不受影响）：${error instanceof Error ? error.message : "未知错误"}`,
    };
  }
}
