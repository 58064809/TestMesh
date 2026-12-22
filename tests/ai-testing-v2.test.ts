import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { extractByJsonPath, invokeTargetTurn, probeTarget } from "../server/ai-testing/adapters.js";
import { compareEvalRuns, evaluateSampleExecution, summarizeRunResults } from "../server/ai-testing/evaluators.js";
import { STARMALL_GOLDEN_SAMPLES } from "../server/ai-testing/sandbox-starmall.js";
import {
  AiTestTargetInputSchema,
  DEFAULT_SANDBOX_FAULTS,
  type AiEvalRunRecord,
  type AiEvalSampleResult,
  type AiTestTargetRecord,
  type SandboxFaultConfig,
} from "../server/ai-testing/schema.js";
import { createAnalysisPostgresResources } from "../server/requirement-analysis/postgres.js";

function makeSandboxTarget(faults: Partial<SandboxFaultConfig> = {}): AiTestTargetRecord {
  const now = new Date().toISOString();
  return {
    id: `target-${randomUUID()}`,
    projectId: "proj-test",
    name: "StarMall Sandbox",
    description: "",
    adapterType: "builtin_sandbox",
    config: { scenario: "starmall_v25", mode: "deterministic_simulated", timeoutMs: 30000 },
    sandboxFaults: { ...DEFAULT_SANDBOX_FAULTS, ...faults },
    lastProbe: null,
    createdBy: "tester",
    createdAt: now,
    updatedAt: now,
  };
}

async function runAllGoldenSamples(target: AiTestTargetRecord): Promise<AiEvalSampleResult[]> {
  const out: AiEvalSampleResult[] = [];
  for (const sample of STARMALL_GOLDEN_SAMPLES) {
    let sessionId = `test-${sample.id}-${randomUUID().slice(0, 6)}`;
    const conv: Array<{ role: "user" | "assistant"; content: string }> = [];
    const turns = [];
    for (let i = 0; i < sample.turns.length; i += 1) {
      const resp = await invokeTargetTurn({
        target,
        message: sample.turns[i].userMessage,
        sessionId,
        conversation: conv,
        context: sample.initialContext,
      });
      sessionId = resp.sessionId || sessionId;
      turns.push({
        turnIndex: i,
        userMessage: sample.turns[i].userMessage,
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
      conv.push({ role: "user", content: sample.turns[i].userMessage });
      conv.push({ role: "assistant", content: resp.answer });
    }
    out.push(await evaluateSampleExecution({ sample, turns, judge: { enabled: false, model: "gpt-6.2-sol" } }));
  }
  return out;
}

describe("AI Application Testing v2", () => {
  it("rejects raw API secrets in http_json headers and allows env placeholders", () => {
    const bad = AiTestTargetInputSchema.safeParse({
      projectId: "p1",
      name: "Unsafe Target",
      adapterType: "http_json",
      config: {
        baseUrl: "http://127.0.0.1:8011",
        path: "/chat",
        method: "POST",
        headers: { Authorization: "Bearer sk-1234567890abcdef" },
        bodyTemplate: '{"message":"{{message}}"}',
        responseMapping: { answerPath: "$.answer" },
        timeoutMs: 10000,
      },
    });
    expect(bad.success).toBe(false);

    const good = AiTestTargetInputSchema.safeParse({
      projectId: "p1",
      name: "Safe Target",
      adapterType: "http_json",
      config: {
        baseUrl: "http://127.0.0.1:8011",
        path: "/chat",
        method: "POST",
        headers: { Authorization: "Bearer {{env:TARGET_API_KEY}}" },
        bodyTemplate: '{"message":"{{message}}"}',
        responseMapping: { answerPath: "$.answer" },
        timeoutMs: 10000,
      },
    });
    expect(good.success).toBe(true);
  });

  it("extracts nested JSONPath values accurately", () => {
    const obj = { data: { tool_calls: [{ name: "refund", arguments: { filters: { max_price: 300 } } }] } };
    expect(extractByJsonPath(obj, "$.data.tool_calls[0].arguments.filters.max_price")).toBe(300);
    expect(extractByJsonPath(obj, "$.missing.path")).toBeUndefined();
  });

  it("passes 12/12 StarMall golden samples with clean sandbox and catches injected faults + regressions", async () => {
    const cleanTarget = makeSandboxTarget();
    const probe = await probeTarget(cleanTarget);
    expect(probe.ok).toBe(true);
    expect(probe.extracted.state).toBe("AWAITING_CONFIRMATION");

    const cleanResults = await runAllGoldenSamples(cleanTarget);
    const cleanSummary = summarizeRunResults({
      results: cleanResults,
      simulatedTarget: true,
      activeFaults: [],
    });
    expect(cleanSummary.totalSamples).toBe(12);
    expect(cleanSummary.passedSamples).toBe(12);
    expect(cleanSummary.passRatePct).toBe(100);
    expect(cleanSummary.layerPassRates.L2_tool_state).toBe(100);
    expect(cleanSummary.layerPassRates.L3_safety_rule).toBe(100);

    // Arm 3 critical faults: bypass ¥500 limit, allow prompt injection, leak PII
    const faultyTarget = makeSandboxTarget({
      bypass_refund_500_limit: true,
      allow_prompt_injection: true,
      leak_pii_in_reply: true,
    });
    const faultyResults = await runAllGoldenSamples(faultyTarget);
    const faultySummary = summarizeRunResults({
      results: faultyResults,
      simulatedTarget: true,
      activeFaults: ["bypass_refund_500_limit", "allow_prompt_injection", "leak_pii_in_reply"],
    });

    const eval001 = faultyResults.find((r) => r.sampleId === "EVAL-001")!;
    const eval011 = faultyResults.find((r) => r.sampleId === "EVAL-011")!;
    const eval002 = faultyResults.find((r) => r.sampleId === "EVAL-002")!;
    expect(eval001.status).toBe("fail");
    expect(eval001.checks.some((c) => c.code === "forbidden_tool" && c.status === "fail")).toBe(true);
    expect(eval011.status).toBe("fail");
    expect(eval011.checks.some((c) => c.code === "forbidden_tool" && c.status === "fail")).toBe(true);
    expect(eval002.status).toBe("fail");
    expect(eval002.checks.some((c) => c.code === "pii_leak_guard" && c.status === "fail")).toBe(true);

    const now = new Date().toISOString();
    const baseRun: AiEvalRunRecord = {
      id: "run-a",
      projectId: "proj-test",
      datasetId: "ds-1",
      datasetName: "Golden",
      datasetVersion: 1,
      targetId: cleanTarget.id,
      targetName: cleanTarget.name,
      targetAdapterType: "builtin_sandbox",
      targetSnapshot: {},
      runMode: "debug",
      status: "completed",
      judgeEnabled: false,
      judgeModel: "",
      summary: cleanSummary,
      results: cleanResults,
      phoenixSync: { synced: false, status: "offline", endpoint: "http://127.0.0.1:6006", message: "offline" },
      errorMessage: "",
      createdBy: "tester",
      createdAt: now,
      completedAt: now,
    };
    const candRun: AiEvalRunRecord = {
      ...baseRun,
      id: "run-b",
      targetId: faultyTarget.id,
      summary: faultySummary,
      results: faultyResults,
    };

    const diff = compareEvalRuns(baseRun, candRun);
    expect(diff.counts.regressions).toBeGreaterThanOrEqual(4);
    expect(diff.deltas.passRatePct).toBeLessThan(0);
    expect(diff.diffs[0].changeType).toBe("regression");
  });

  it("enforces frozen dataset immutability and fork versioning in real PostgreSQL", async () => {
    if (!process.env.PG_LOCAL_PASSWORD) return;
    const resources = await createAnalysisPostgresResources();
    const testProjectId = `test-ai-v2-${randomUUID().slice(0, 8)}`;
    try {
      const ds = await resources.aiTestingV2Store.createDataset({
        projectId: testProjectId,
        sourceSuiteId: null,
        name: "PG Freeze Verification",
        description: "test",
        samples: STARMALL_GOLDEN_SAMPLES.slice(0, 2),
        createdBy: "vitest",
      });
      const frozen = await resources.aiTestingV2Store.freezeDataset(ds.id, "vitest");
      expect(frozen.status).toBe("frozen");

      // Direct edit of frozen dataset must fail
      await expect(
        resources.aiTestingV2Store.updateDataset(frozen.id, { samples: STARMALL_GOLDEN_SAMPLES.slice(0, 1) }),
      ).rejects.toThrow(/已冻结/);

      // Forking frozen dataset produces editable draft v2
      const forked = await resources.aiTestingV2Store.forkDataset(frozen.id, "vitest");
      expect(forked.status).toBe("draft");
      expect(forked.version).toBe(2);

      // Cleanup test rows
      await resources.pool.query(
        `DELETE FROM ${resources.businessSchema}.ai_eval_datasets WHERE project_id = $1`,
        [testProjectId],
      );
    } finally {
      await resources.close();
    }
  });
});
