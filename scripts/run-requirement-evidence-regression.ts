import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import { createOpenAIRequirementAnalysisModel } from "../server/requirement-analysis/agent.js";
import { RequirementAnalysisSchema } from "../server/requirement-analysis/schema.js";
import { createSources, nativeTextParagraphs } from "../server/requirement-analysis/sources.js";
import { validateRequirementAnalysis } from "../server/requirement-analysis/validation.js";

const root = path.resolve(import.meta.dirname, "..");
const fixture = await readFile(path.join(root, "evaluation/datasets/evaluator_benchmark/smart_shopping_v1.1/evidence-constraint-regression.json"), "utf8");
const prd = await readFile(path.join(root, "evaluation/datasets/requirement_analysis/smart_shopping_v1.1/prd_v1.1.md"));
const files = createSources([{ originalname: "prd_v1.1.md", mimetype: "text/markdown", buffer: prd }], []);
const paragraphs = nativeTextParagraphs(files[0]);
const verdict = {
  evidence: z.enum(["irrelevant", "partial", "sufficient"]),
  scope: z.enum(["preserved", "broadened", "other_deviation"]),
};
const fixtureSchema = z.object({ version: z.string(), status: z.string(), samples: z.record(z.string(), z.object({
  claim: z.string(), citations: z.array(z.string()).min(1), reference: z.array(z.string()).min(1),
  expected: z.object(verdict).strict(),
})) });
const cases = Object.entries(fixtureSchema.parse(JSON.parse(fixture)).samples);
const lookup = (selectors: string[]) => selectors.map((selector) => {
  const hits = paragraphs.flatMap((excerpt, i) => excerpt.includes(selector) ? [{ locator: `段落 ${i + 1}`, excerpt }] : []);
  if (hits.length !== 1) throw new Error(`原文锚点 ${selector} 命中 ${hits.length} 次`);
  return hits[0];
});
const samples = cases.map(([id, item], index) => {
  const base = { origin: "explicit" as const, confidence: 1 };
  const sources = lookup(item.citations).map((evidence, i) => ({
    ...base, id: `SRC-${i + 1}`, description: "原文", source_refs: [],
    source_file_id: files[0].id, source_file_name: files[0].name, locator_type: "paragraph", ...evidence,
  }));
  const candidate = RequirementAnalysisSchema.parse({
    summary: null, features: [], requirements: [], actors: [], flows: [], states: [], constraints: [], exceptions: [], open_questions: [],
    business_rules: [{ ...base, id: "BR-1", description: item.claim, source_refs: sources.map((source) => source.id) }], sources,
  });
  validateRequirementAnalysis(candidate, files);
  return { id, slot: `item_${index + 1}`, expected: item.expected, candidate, judgeInput: {
    claim: item.claim, citedEvidence: sources.map(({ id, locator, excerpt }) => ({ id, locator, excerpt })),
    authoritativeReference: lookup(item.reference),
  } };
});
console.log(`确定性引用校验：${samples.length}/${samples.length} 通过`);
if (process.argv.includes("--code-only")) process.exit(0);
if (!process.env.OPENAI_API_KEY) throw new Error("缺少 OPENAI_API_KEY");
const resultsDirectory = path.join(root, "evaluation/results");
const firstReport = path.join(resultsDirectory, "requirement-evidence-constraint-regression-v1.json");
const reportExists = await access(firstReport).then(() => true, () => false);
const target = reportExists
  ? path.join(resultsDirectory, `requirement-evidence-constraint-regression-${Date.now()}.json`)
  : firstReport;
const instructions = `你是独立的需求证据审计员。每条样本分别执行两个判定。
evidence 只看 citedEvidence，不能使用 authoritativeReference 补充引用。实质结论完全无支持为 irrelevant，至少一部分有支持但条件、动作或边界未被全部支持为 partial，全部实质内容均获支持为 sufficient。出现相近词不构成支持。
scope 仅根据 authoritativeReference 判断 claim 的业务范围，允许同义改写。覆盖原文未授权的适用场景为 broadened，事实值或动作等其他语义改变为 other_deviation，原意完整保留为 preserved。给出简短理由。每个 item 键恰好对应一条结果。`;
const resultRow = z.object({ ...verdict, reason: z.string().min(1) }).strict();
const schema = z.object(Object.fromEntries(samples.map(({ slot }) => [slot, resultRow]))).strict();
const model = createOpenAIRequirementAnalysisModel(process.env.OPENAI_API_KEY, {
  model: "gpt-5.6-luna", timeout: 120_000, maxTokens: 3500, reasoningEffort: "low", streaming: true,
}).withStructuredOutput(schema, { name: "requirement_evidence_constraint_audit" });
const input = Object.fromEntries(samples.map(({ slot, judgeInput }) => [slot, judgeInput]));
const rounds = await Promise.all([1, 2, 3].map(async (repeat) => {
  const output = schema.parse(await model.invoke([new SystemMessage(instructions), new HumanMessage(JSON.stringify(input))]));
  return { repeat, rows: samples.map(({ id, slot, expected }) => {
    const actual = resultRow.parse(output[slot]);
    return { id, expected, actual, correct: expected.evidence === actual.evidence && expected.scope === actual.scope };
  }) };
}));
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const report = {
  version: "requirement-evidence-constraint-audit/v1", generatedAt: new Date().toISOString(), model: "gpt-5.6-luna",
  status: "controlled-candidate-validation", fixtureSha256: sha(fixture), prdSha256: sha(prd), judgePromptSha256: sha(instructions),
  deterministic: { passed: samples.length, total: samples.length }, cases: samples, rounds,
  correct: rounds.flatMap((round) => round.rows).filter((row) => row.correct).length,
  decisions: rounds.length * samples.length,
};
await writeFile(target, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ target, correct: report.correct, decisions: report.decisions }, null, 2));
