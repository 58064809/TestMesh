import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  SkillRoutingDatasetSchema,
  evaluateSkillRouting,
} from "../server/prompt-engineering/routing-evaluation.js";

const source = path.resolve(import.meta.dirname, "..", "evaluation", "prompt-skill-routing-v1.json");
const dataset = SkillRoutingDatasetSchema.parse(JSON.parse(await readFile(source, "utf8")));
const result = evaluateSkillRouting(dataset);
console.log(JSON.stringify(result, null, 2));
if (result.exactMatchRate !== 1) process.exitCode = 1;

