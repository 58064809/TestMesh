import { readFile } from "node:fs/promises";
import path from "node:path";
import { createClient } from "@arizeai/phoenix-client";
import { createDataset, getDataset } from "@arizeai/phoenix-client/datasets";
import { SkillRoutingDatasetSchema } from "../server/prompt-engineering/routing-evaluation.js";

const source = path.resolve(import.meta.dirname, "..", "evaluation", "prompt-skill-routing-v1.json");
const dataset = SkillRoutingDatasetSchema.parse(JSON.parse(await readFile(source, "utf8")));
const endpoint = process.env.PHOENIX_ENDPOINT ?? "http://127.0.0.1:6006";
const client = createClient({ options: { baseUrl: endpoint } });
const name = "testmesh-prompt-skill-routing";
const examples = dataset.cases.map((item) => ({
  id: item.id,
  input: { stage: item.stage, ...item.input },
  output: { skillIds: item.expectedSkillIds },
  metadata: {
    benchmarkVersion: dataset.version,
    dataClass: dataset.status,
    rationale: item.rationale,
    limitation: "受控合成路由样本，只验证 Skill 选择；不证明生成结果质量",
  },
  splits: [dataset.status, item.stage, dataset.version],
}));
const { datasetId } = await createDataset({ client, name, description: dataset.description, examples });
const { versionId } = await getDataset({ client, dataset: { datasetId } });
console.log(JSON.stringify({ endpoint, name, datasetId, versionId, examples: examples.length }, null, 2));

