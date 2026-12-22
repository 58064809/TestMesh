import { z } from "zod";
import { createSources } from "../requirement-analysis/sources.js";
import { selectRequirementAnalysisSkills } from "../requirement-analysis/skill-selection.js";
import { BaselineSnapshotSchema } from "../test-design/schema.js";
import { selectTestDesignSkills } from "../test-design/skill-selection.js";

export const SkillRoutingDatasetSchema = z.object({
  version: z.string().min(1),
  status: z.literal("controlled-synthetic"),
  description: z.string().min(1),
  cases: z.array(z.object({
    id: z.string().min(1),
    stage: z.enum(["requirement_analysis", "test_design"]),
    input: z.object({
      filename: z.string().min(1),
      text: z.string().min(1),
      baselineSection: z.enum(["requirements", "business_rules", "flows", "states", "constraints", "exceptions", "open_questions"]).optional(),
    }).strict(),
    expectedSkillIds: z.array(z.string().min(1)),
    rationale: z.string().min(1),
  }).strict()).min(1),
}).strict();

export type SkillRoutingDataset = z.infer<typeof SkillRoutingDatasetSchema>;

export function evaluateSkillRouting(dataset: SkillRoutingDataset) {
  const cases = dataset.cases.map((item) => {
    const actualSkillIds = item.stage === "requirement_analysis"
      ? selectRequirementAnalysisSkills(createSources([{
        originalname: item.input.filename,
        mimetype: mimeType(item.input.filename),
        buffer: Buffer.from(item.input.text),
      }], [])).filter((decision) => decision.applicable).map((decision) => decision.skill_id)
      : selectTestDesignSkills(baseline(item.input.text, item.input.baselineSection ?? "requirements"))
        .filter((decision) => decision.applicable).map((decision) => decision.skill_id);
    const expected = new Set(item.expectedSkillIds);
    const actual = new Set(actualSkillIds);
    const falsePositives = actualSkillIds.filter((id) => !expected.has(id));
    const falseNegatives = item.expectedSkillIds.filter((id) => !actual.has(id));
    return {
      id: item.id,
      stage: item.stage,
      expectedSkillIds: item.expectedSkillIds,
      actualSkillIds,
      falsePositives,
      falseNegatives,
      passed: falsePositives.length === 0 && falseNegatives.length === 0,
    };
  });
  const expectedCount = cases.reduce((sum, item) => sum + item.expectedSkillIds.length, 0);
  const actualCount = cases.reduce((sum, item) => sum + item.actualSkillIds.length, 0);
  const truePositives = cases.reduce((sum, item) => sum + item.actualSkillIds.length - item.falsePositives.length, 0);
  return {
    version: dataset.version,
    status: dataset.status,
    total: cases.length,
    passed: cases.filter((item) => item.passed).length,
    exactMatchRate: ratio(cases.filter((item) => item.passed).length, cases.length),
    precision: ratio(truePositives, actualCount),
    recall: ratio(truePositives, expectedCount),
    cases,
  };
}

function ratio(numerator: number, denominator: number) {
  return denominator === 0 ? 1 : Number((numerator / denominator).toFixed(4));
}

function baseline(text: string, section: NonNullable<SkillRoutingDataset["cases"][number]["input"]["baselineSection"]>) {
  const prefix: Record<typeof section, string> = {
    requirements: "REQ",
    business_rules: "BR",
    flows: "FLOW",
    states: "STATE",
    constraints: "CON",
    exceptions: "EXC",
    open_questions: "OQ",
  };
  const item = {
    id: `${prefix[section]}-001`,
    description: text,
    origin: "explicit" as const,
    source_refs: ["SRC-1"],
    confidence: 1,
    ...(section === "requirements" ? { acceptance_criteria: [] } : {}),
    ...(section === "open_questions" ? { issue_type: "missing" as const } : {}),
  };
  return BaselineSnapshotSchema.parse({
    accepted: [{
      section,
      item,
      mergedFrom: [],
      review: { status: "accepted", decision: "routing benchmark", decisionBy: "TestMesh", prdRevision: "controlled-v1" },
    }],
    reviews: [],
    sourceRefs: [{
      id: "SRC-1", description: text, origin: "explicit", source_refs: [], confidence: 1,
      source_file_id: "ATT-1", source_file_name: "routing-case.md", locator_type: "paragraph",
      locator: "段落 1", excerpt: text,
    }],
  });
}

function mimeType(filename: string) {
  return filename.toLowerCase().endsWith(".md") ? "text/markdown" : "application/octet-stream";
}

