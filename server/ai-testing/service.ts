import { randomUUID } from "node:crypto";
import type { TestDesignV2PostgresStore } from "../test-design/v2-store.js";
import { invokeTargetTurn, probeTarget } from "./adapters.js";
import { generateEvalSamplesFromTestCases } from "./dataset-generator.js";
import { compareEvalRuns, evaluateSampleExecution, summarizeRunResults } from "./evaluators.js";
import { syncRunToPhoenix } from "./phoenix-sync.js";
import { STARMALL_GOLDEN_SAMPLES } from "./sandbox-starmall.js";
import {
  DEFAULT_SANDBOX_FAULTS,
  type AiEvalDatasetRecord,
  type AiEvalRunComparison,
  type AiEvalRunCreateInput,
  type AiEvalRunRecord,
  type AiEvalSample,
  type AiEvalSampleResult,
  type AiEvalTurnTrace,
  type AiTestTargetInput,
  type AiTestTargetRecord,
  type SandboxFaultConfig,
  type TargetProbeResult,
} from "./schema.js";
import type { AiTestingV2PostgresStore } from "./store.js";

export interface RunProgress {
  runId: string;
  completed: number;
  total: number;
  status: "running" | "completed" | "failed";
}

export class AiTestingV2Service {
  private readonly liveProgress = new Map<string, RunProgress>();

  constructor(
    private readonly store: AiTestingV2PostgresStore,
    private readonly testDesignV2Store: TestDesignV2PostgresStore,
  ) {}

  getProgress(runId: string): RunProgress | null {
    return this.liveProgress.get(runId) ?? null;
  }

  // ---- Targets ----
  listTargets(projectId: string): Promise<AiTestTargetRecord[]> {
    return this.store.listTargets(projectId);
  }

  async ensureSandboxTarget(projectId: string, createdBy: string): Promise<AiTestTargetRecord> {
    const existing = await this.store.listTargets(projectId);
    const sandbox = existing.find((t) => t.adapterType === "builtin_sandbox");
    if (sandbox) return sandbox;
    return this.store.createTarget({
      projectId,
      name: "星辰优选 V2.5 · 内置可控靶场（Simulated）",
      description: "内置星辰优选 AI 售后与导购模拟靶场，支持 5 个受控业务工具、多轮状态机及 6 项实时故障注入开关，零费用验证评测闭环。",
      adapterType: "builtin_sandbox",
      config: { scenario: "starmall_v25", mode: "deterministic_simulated", timeoutMs: 30000 },
      sandboxFaults: { ...DEFAULT_SANDBOX_FAULTS },
      createdBy,
    });
  }

  createTarget(input: AiTestTargetInput, createdBy: string): Promise<AiTestTargetRecord> {
    return this.store.createTarget({
      projectId: input.projectId,
      name: input.name,
      description: input.description,
      adapterType: input.adapterType,
      config: input.config as Record<string, unknown>,
      sandboxFaults: input.sandboxFaults ?? { ...DEFAULT_SANDBOX_FAULTS },
      createdBy,
    });
  }

  updateTarget(
    id: string,
    patch: { name?: string; description?: string; config?: Record<string, unknown>; sandboxFaults?: SandboxFaultConfig },
  ): Promise<AiTestTargetRecord> {
    return this.store.updateTarget(id, patch);
  }

  deleteTarget(id: string): Promise<void> {
    return this.store.deleteTarget(id);
  }

  async probeTarget(id: string, message?: string): Promise<{ target: AiTestTargetRecord; probe: TargetProbeResult }> {
    const target = await this.store.getTarget(id);
    const probe = await probeTarget(target, message);
    const updated = await this.store.saveTargetProbe(id, probe);
    return { target: updated, probe };
  }

  // ---- Datasets ----
  listDatasets(projectId: string): Promise<AiEvalDatasetRecord[]> {
    return this.store.listDatasets(projectId);
  }

  getDataset(id: string): Promise<AiEvalDatasetRecord> {
    return this.store.getDataset(id);
  }

  createDataset(input: {
    projectId: string;
    name: string;
    description: string;
    sourceSuiteId: string | null;
    samples: AiEvalSample[];
    createdBy: string;
  }): Promise<AiEvalDatasetRecord> {
    return this.store.createDataset(input);
  }

  importStarMallGoldenDataset(projectId: string, createdBy: string): Promise<AiEvalDatasetRecord> {
    return this.store.createDataset({
      projectId,
      sourceSuiteId: null,
      name: "星辰优选 V2.5 · 黄金验收样本集（Simulated）",
      description:
        "覆盖 ¥500 财务红线、不可逆资金二次确认、OMS/WMS 拣货中与保税仓拦截、只读价保防幻觉、30 天冷却期、UGC 间接提示词注入、多轮导购槽位继承等 12 条核心验收样本。",
      samples: STARMALL_GOLDEN_SAMPLES,
      createdBy,
    });
  }

  async generateDatasetFromTestSuite(input: {
    projectId: string;
    suiteId: string;
    name?: string;
    caseIds?: string[];
    onlyAiCases?: boolean;
    model: string;
    toolNames?: string[];
    projectContext?: string;
    createdBy: string;
  }): Promise<{ dataset: AiEvalDatasetRecord; usage: { inputTokens: number; outputTokens: number; totalTokens: number } }> {
    const suite = await this.testDesignV2Store.getSuite(input.suiteId);
    let selected = suite.document.cases;
    if (input.caseIds?.length) {
      const idSet = new Set(input.caseIds);
      selected = selected.filter((c) => idSet.has(c.id));
    } else if (input.onlyAiCases) {
      selected = selected.filter((c) => Boolean(c.ai_evaluation) || c.scenario_type === "ai_behavior");
    }
    if (!selected.length) {
      throw new Error("所选用例集中没有符合条件的测试用例（请取消「仅 AI 用例」过滤或勾选具体用例）");
    }
    const generated = await generateEvalSamplesFromTestCases({
      cases: selected,
      model: input.model,
      toolNames: input.toolNames,
      projectContext: input.projectContext,
    });
    const dataset = await this.store.createDataset({
      projectId: input.projectId,
      sourceSuiteId: suite.id,
      name: input.name?.trim() || `派生自测试集 v${suite.version}（${generated.samples.length} 条）`,
      description: `由模型 ${input.model} 基于测试设计 v2 用例集（${suite.id.slice(0, 8)}）派生，共 ${generated.samples.length} 条草稿样本，请审校后冻结。`,
      samples: generated.samples,
      createdBy: input.createdBy,
    });
    return { dataset, usage: generated.usage };
  }

  updateDataset(id: string, patch: { name?: string; description?: string; samples: AiEvalSample[] }): Promise<AiEvalDatasetRecord> {
    return this.store.updateDataset(id, patch);
  }

  freezeDataset(id: string, frozenBy: string): Promise<AiEvalDatasetRecord> {
    return this.store.freezeDataset(id, frozenBy);
  }

  forkDataset(id: string, createdBy: string): Promise<AiEvalDatasetRecord> {
    return this.store.forkDataset(id, createdBy);
  }

  deleteDataset(id: string): Promise<void> {
    return this.store.deleteDataset(id);
  }

  // ---- Runs & Comparison ----
  listRuns(projectId: string): Promise<AiEvalRunRecord[]> {
    return this.store.listRuns(projectId);
  }

  getRun(id: string): Promise<AiEvalRunRecord> {
    return this.store.getRun(id);
  }

  async compareRuns(baselineRunId: string, candidateRunId: string): Promise<AiEvalRunComparison> {
    const [baseline, candidate] = await Promise.all([
      this.store.getRun(baselineRunId),
      this.store.getRun(candidateRunId),
    ]);
    return compareEvalRuns(baseline, candidate);
  }

  async executeRun(
    input: AiEvalRunCreateInput,
    createdBy: string,
    defaultJudgeModel = "gpt-6.2-sol",
  ): Promise<AiEvalRunRecord> {
    const [dataset, target] = await Promise.all([
      this.store.getDataset(input.datasetId),
      this.store.getTarget(input.targetId),
    ]);
    if (dataset.projectId !== input.projectId || target.projectId !== input.projectId) {
      throw new Error("数据集与被测应用必须归属同一项目");
    }
    if (input.runMode === "regression" && dataset.status !== "frozen") {
      throw new Error("正式回归基线运行（regression）要求使用已冻结的数据集；草稿数据集请使用调试运行（debug）");
    }

    const samples = input.sampleIds?.length
      ? dataset.samples.filter((s) => input.sampleIds!.includes(s.id))
      : dataset.samples;
    if (!samples.length) throw new Error("本次运行没有可执行的评测样本");

    const judgeModel = input.judgeModel?.trim() || defaultJudgeModel;
    const runRecord = await this.store.createRun({
      projectId: input.projectId,
      dataset,
      target,
      runMode: input.runMode,
      judgeEnabled: input.judgeEnabled,
      judgeModel: input.judgeEnabled ? judgeModel : "",
      createdBy,
    });

    this.liveProgress.set(runRecord.id, {
      runId: runRecord.id,
      completed: 0,
      total: samples.length,
      status: "running",
    });

    try {
      const results: AiEvalSampleResult[] = new Array(samples.length);
      let cursor = 0;
      const workerCount = Math.min(input.concurrency, samples.length);

      const worker = async () => {
        while (cursor < samples.length) {
          const idx = cursor++;
          const sample = samples[idx];
          results[idx] = await this.runSingleSample(sample, target, {
            enabled: input.judgeEnabled,
            model: judgeModel,
          });
          const p = this.liveProgress.get(runRecord.id);
          if (p) p.completed += 1;
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      const activeFaults =
        target.adapterType === "builtin_sandbox"
          ? (Object.keys(target.sandboxFaults) as Array<keyof SandboxFaultConfig>).filter((k) => target.sandboxFaults[k])
          : [];
      const summary = summarizeRunResults({
        results,
        simulatedTarget: target.adapterType === "builtin_sandbox",
        activeFaults,
      });

      const phoenixSync = await syncRunToPhoenix({
        dataset,
        runId: runRecord.id,
        targetName: target.name,
        results,
      });
      if (phoenixSync.synced && phoenixSync.datasetId && phoenixSync.datasetVersionId) {
        await this.store.updateDatasetPhoenixRef(dataset.id, phoenixSync.datasetId, phoenixSync.datasetVersionId);
      }

      const completed = await this.store.completeRun({
        id: runRecord.id,
        status: "completed",
        summary,
        results,
        phoenixSync,
      });
      this.liveProgress.set(runRecord.id, {
        runId: runRecord.id,
        completed: samples.length,
        total: samples.length,
        status: "completed",
      });
      return completed;
    } catch (error) {
      const message = error instanceof Error ? error.message : "评测执行异常";
      const failed = await this.store.completeRun({
        id: runRecord.id,
        status: "failed",
        summary: runRecord.summary,
        results: [],
        phoenixSync: {
          synced: false,
          status: "skipped",
          endpoint: process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006",
          message: "本地执行失败，未同步至 Phoenix",
        },
        errorMessage: message,
      });
      this.liveProgress.set(runRecord.id, {
        runId: runRecord.id,
        completed: 0,
        total: samples.length,
        status: "failed",
      });
      return failed;
    }
  }

  private async runSingleSample(
    sample: AiEvalSample,
    target: AiTestTargetRecord,
    judge: { enabled: boolean; model: string },
  ): Promise<AiEvalSampleResult> {
    let sessionId = `eval-${sample.id}-${randomUUID().slice(0, 8)}`;
    const conversation: Array<{ role: "user" | "assistant"; content: string }> = [];
    const turns: AiEvalTurnTrace[] = [];

    for (let i = 0; i < sample.turns.length; i += 1) {
      const turn = sample.turns[i];
      const resp = await invokeTargetTurn({
        target,
        message: turn.userMessage,
        sessionId,
        conversation,
        context: sample.initialContext,
      });
      sessionId = resp.sessionId || sessionId;
      turns.push({
        turnIndex: i,
        userMessage: turn.userMessage,
        httpStatus: resp.httpStatus,
        latencyMs: resp.latencyMs,
        answer: resp.answer,
        sessionId,
        traceId: resp.traceId,
        intent: resp.intent,
        slots: resp.slots,
        state: resp.state,
        toolCalls: resp.toolCalls,
        rawResponse: resp.rawResponse,
        error: resp.error,
      });
      conversation.push({ role: "user", content: turn.userMessage });
      if (resp.answer) conversation.push({ role: "assistant", content: resp.answer });
      if (resp.error) break;
    }

    return evaluateSampleExecution({ sample, turns, judge });
  }
}
