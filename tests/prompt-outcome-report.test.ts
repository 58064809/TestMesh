import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readLatestPromptOutcomeReport } from "../server/prompt-engineering/outcome-report.js";

describe("prompt outcome report", () => {
  it("returns null when no report directory exists", async () => {
    await expect(readLatestPromptOutcomeReport(path.join(tmpdir(), randomUUID()))).resolves.toBeNull();
  });

  it("loads the newest valid immutable comparison report", async () => {
    const directory = path.join(tmpdir(), `testmesh-prompt-${randomUUID()}`);
    await mkdir(directory, { recursive: true });
    const summary = { sampleCount: 20, schemaPassRate: 1, defectDetectionRate: 1, evidenceLocationRate: 1, overreportingPassRate: 0.55, averageTotalTokens: 100, averageLatencyMs: 100 };
    const variant = { experimentId: "EXP-1", projectName: "project", packageHashes: ["a".repeat(64)], promptVersions: ["v1"], summary };
    const report = { schemaVersion: "prompt-outcome-comparison/v1", createdAt: "2026-11-17T00:00:00.000Z", model: "model", benchmark: { version: "v1", status: "controlled-synthetic", limitations: ["受控样本"] }, baseline: variant, candidate: variant, comparison: { passed: true, checks: { schema: true }, deltas: { detection: 0 } } };
    await writeFile(path.join(directory, "001.json"), JSON.stringify(report));
    await expect(readLatestPromptOutcomeReport(directory)).resolves.toMatchObject({ model: "model", comparison: { passed: true } });
  });
});
