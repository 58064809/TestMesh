import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const SummarySchema = z.object({
  sampleCount: z.number().int().positive(),
  schemaPassRate: z.number().min(0).max(1),
  defectDetectionRate: z.number().min(0).max(1),
  evidenceLocationRate: z.number().min(0).max(1),
  overreportingPassRate: z.number().min(0).max(1),
  averageTotalTokens: z.number().nonnegative(),
  averageLatencyMs: z.number().nonnegative(),
}).strict();

const VariantSchema = z.object({
  experimentId: z.string().min(1),
  projectName: z.string().nullable(),
  packageHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1),
  promptVersions: z.array(z.string().min(1)).min(1),
  summary: SummarySchema,
}).passthrough();

export const PromptOutcomeReportSchema = z.object({
  schemaVersion: z.literal("prompt-outcome-comparison/v1"),
  createdAt: z.string().datetime(),
  model: z.string().min(1),
  benchmark: z.object({
    version: z.string().min(1),
    status: z.literal("controlled-synthetic"),
    limitations: z.array(z.string().min(1)).min(1),
  }).strict(),
  baselineReusedFrom: z.string().nullable().optional(),
  baseline: VariantSchema,
  candidate: VariantSchema,
  comparison: z.object({
    passed: z.boolean(),
    checks: z.record(z.string(), z.boolean()),
    deltas: z.record(z.string(), z.number()),
  }).strict(),
}).strict();

export type PromptOutcomeReport = z.infer<typeof PromptOutcomeReportSchema>;

export async function readLatestPromptOutcomeReport(directory = path.join(process.cwd(), "data", "prompt-experiments")) {
  let files: string[];
  try {
    files = (await readdir(directory)).filter((file) => file.endsWith(".json")).sort().reverse();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  for (const file of files) {
    const parsed = PromptOutcomeReportSchema.safeParse(JSON.parse(await readFile(path.join(directory, file), "utf8")));
    if (parsed.success) return parsed.data;
  }
  return null;
}

