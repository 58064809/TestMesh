import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { trace } from "@opentelemetry/api";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import { createOpenAIRequirementAnalysisModel } from "../server/requirement-analysis/agent.js";
import { currentPhoenixTraceReference, initializePhoenixTracing } from "../server/observability/phoenix.js";

const directory = process.argv[2];
const key = process.env.OPENAI_API_KEY;
if (!directory || !key) throw new Error("需要实验结果目录和 OPENAI_API_KEY");
const provider = initializePhoenixTracing();
if (!provider) throw new Error("需要启用 Phoenix");
const parseFile = async (name: string) => JSON.parse(await readFile(path.join(directory, name), "utf8"));
const rows = z.array(z.object({
  id: z.string(), group: z.string(), usage: z.object({ totalTokens: z.number() }), elapsedMs: z.number(), calls: z.number(),
  validated: z.boolean(), metrics: z.record(z.string(), z.unknown()),
  audit: z.array(z.object({ id: z.string(), issue: z.string(), decisionKey: z.string(), knownIds: z.array(z.string()) })),
})).parse((await parseFile("rescore-summary.json").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return parseFile("summary.json");
})).results.filter(Boolean));
const compare = trace.getTracer("testmesh.requirement-model-comparison");

const report = await compare.startActiveSpan("cross-run-semantic-clustering", async (span) => {
  try {
    const ref = currentPhoenixTraceReference();
    const inputs = (await Promise.all(rows.map(async (run) => {
      const saved = await parseFile(`${run.id}.candidate.json`);
      const descriptions = new Map<string, string>(saved.candidate.open_questions.map(
        (item: { id: string; description: string }) => [item.id, item.description]));
      return run.audit.filter((item) => item.issue === "valid_new" || item.issue === "conditional")
        .map((item) => ({ id: `${run.id}/${item.id}`, key: item.decisionKey, knownIds: item.knownIds, description: descriptions.get(item.id) }));
    }))).flat();
    const inputKeys = inputs.map((_, index) => `item_${index + 1}`);
    const clusteringSchema = z.object({
      decisions: z.array(z.object({ id: z.string().min(1), description: z.string().min(1) }).strict()),
      assignments: z.object(Object.fromEntries(inputKeys.map((item) => [item, z.array(z.string().min(1)).min(1)]))).strict(),
    }).strict();
    const judge = createOpenAIRequirementAnalysisModel(key, {
      model: "gpt-5.6-luna", reasoningEffort: "low", maxTokens: 14_000, timeout: 240_000, streaming: true,
    }).withStructuredOutput(clusteringSchema, { name: "requirement_decision_clusters" });
    const prompt = "根据语义把候选问题拆成独立可决策事项，在 decisions 列出唯一事项 ID 和描述。assignments 为每个输入 item 键填对应的事项 ID，一个复合问题可以映射多个事项。按同一个产品决策合并。区分触发条件或处理结果不同、可以分别决定的事项。不能根据模型或条目编号判断。每个输入必须对应至少一个有效事项 ID。只输出结构化结果。";
    const result = inputs.length ? await judge.invoke([new SystemMessage(prompt), new HumanMessage(JSON.stringify(
      Object.fromEntries(inputKeys.map((item, index) => [item, inputs[index]])),
    ))]) : { decisions: [], assignments: {} };
    const clusters = new Map(result.decisions.map((decision) => [decision.id, { decision: decision.description, members: [] as string[] }]));
    if (clusters.size !== result.decisions.length) throw new Error("语义聚类返回重复事项 ID");
    for (const [index, item] of inputKeys.entries()) {
      for (const id of new Set(result.assignments[item])) {
        const cluster = clusters.get(id);
        if (!cluster) throw new Error(`语义聚类引用无效事项 ${id}`);
        cluster.members.push(inputs[index].id);
      }
    }
    const grouped = [...clusters.values()].filter((cluster) => cluster.members.length > 0);
    const metrics = ["strictFactRecall", "contradictedFacts", "inferredRecallAgainstCandidateGold", "inferredPrecision",
      "crossSectionFindings", "atomicity", "sufficientEvidence", "relevantEvidence", "duplicateRate", "overreportRate"];
    const distributions = Object.fromEntries([...new Set(rows.map((row) => row.group))].sort().map((group) => {
      const runs = rows.filter((row) => row.group === group);
      const distribution = (values: Array<number | null>) => {
        const observed = values.filter((value): value is number => value !== null);
        return { values, mean: observed.length ? observed.reduce((a, b) => a + b, 0) / observed.length : null,
          min: observed.length ? Math.min(...observed) : null, max: observed.length ? Math.max(...observed) : null };
      };
      const clusterHits = grouped.map((cluster) => new Set(cluster.members.filter((id) => id.startsWith(group + "-")).map((id) => id.split("/")[0])).size);
      return [group, { completed: runs.length, validated: runs.filter((item) => item.validated).length,
        metrics: Object.fromEntries(metrics.map((metric) => [metric, distribution(runs.map((run) => {
          const value = run.metrics[metric];
          return typeof value === "number" ? value : null;
        }))])),
        tokens: distribution(runs.map((run) => run.usage.totalTokens)),
        calls: distribution(runs.map((run) => run.calls)),
        elapsedMs: distribution(runs.map((run) => run.elapsedMs)),
        uniqueDecisions: clusterHits.filter((count) => count > 0).length,
        consistentDecisions: runs.length === 3 ? clusterHits.filter((count) => count === 3).length : null }];
    }));
    return { ref, distributions, prompt, clusters: grouped.map((cluster) => ({
      ...cluster, groups: [...new Set(cluster.members.map((id) => id[0]))].sort(),
    })), status: "待人工复核，非正式准入结论" };
  } finally { span.end(); }
});
await writeFile(path.join(directory, "comparison.json"), JSON.stringify(report, null, 2) + "\n");
await provider.forceFlush();
console.log(JSON.stringify(report.distributions, null, 2));
