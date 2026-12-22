import { readFile } from "node:fs/promises";
import path from "node:path";
import { createAnalysisPostgresResources } from "../server/requirement-analysis/postgres.js";
import { RequirementReviewBenchmarkSchema } from "../server/prompt-engineering/requirement-review-evaluation.js";
import { RequirementReviewOutputSchema } from "../server/prompt-engineering/requirement-review-adjudication-store.js";

const [benchmarkArg, reportArg, variantArg, runArg = "3", actor = "system-import"] = process.argv.slice(2);
if (!benchmarkArg || !reportArg || !["direct", "testmesh"].includes(variantArg ?? "")) {
  throw new Error("用法：tsx scripts/register-requirement-review-evaluation.ts <benchmark.json> <report.json> <direct|testmesh> [run] [actor]");
}
const benchmarkPath = path.resolve(benchmarkArg);
const reportPath = path.resolve(reportArg);
const benchmark = RequirementReviewBenchmarkSchema.parse(JSON.parse(await readFile(benchmarkPath, "utf8")));
const report = JSON.parse(await readFile(reportPath, "utf8")) as {
  directRuns?: Array<{ run: number; findings: unknown[] }>;
  testmeshRuns?: Array<{ run: number; findings: unknown[] }>;
};
const runNumber = Number.parseInt(runArg, 10);
const runs = variantArg === "direct" ? report.directRuns : report.testmeshRuns;
const run = runs?.find((item) => item.run === runNumber);
if (!run) throw new Error(`${variantArg} run ${runArg} 不存在`);
const output = RequirementReviewOutputSchema.parse({ findings: run.findings });
const resources = await createAnalysisPostgresResources();
try {
  const record = await resources.requirementReviewAdjudicationStore.create({
    analysisId: null,
    name: `${benchmark.name} · ${variantArg === "direct" ? "原文直喂" : "TestMesh"} · run ${runNumber}`,
    model: "gpt-5.6-luna",
    variant: variantArg as "direct" | "testmesh",
    benchmark,
    output,
  }, actor);
  process.stdout.write(JSON.stringify({
    id: record.id, name: record.name, revision: record.revision, candidates: record.rows.length,
    contentSha256: record.contentSha256, createdBy: record.createdBy,
  }, null, 2));
} finally {
  await resources.close();
}
