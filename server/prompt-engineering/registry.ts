import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { FAILURE_TRIAGE_INSTRUCTIONS, FAILURE_TRIAGE_PROMPT_VERSION } from "../failure-triage/prompt.js";
import {
  REQUIREMENT_ANALYSIS_INSTRUCTIONS,
  REQUIREMENT_ANALYSIS_PROMPT_VERSION,
} from "../requirement-analysis/prompt.js";
import { PROMPT_VERSIONS } from "../test-design/asset-contracts.js";
import {
  TEST_CASE_INSTRUCTIONS,
  TEST_CONDITION_INSTRUCTIONS,
  TEST_MODEL_INSTRUCTIONS,
} from "../test-design/prompt.js";
import { PROMPT_RULES, type PromptRuleDefinition, type PromptStageId } from "./rules.js";

export interface SkillActivationLike {
  skill_id: string;
  applicable: boolean;
  reason: string;
}

interface PromptStageDefinition {
  id: PromptStageId;
  promptVersion: string;
  outputSchema: string;
  basePrompt: string;
  allowedSkills: string[];
  ruleIds: string[];
}

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const PromptPackageSnapshotSchema = z.object({
  stage: z.enum(["requirement_analysis", "test_model", "test_condition", "test_case", "failure_triage"]),
  promptVersion: z.string().min(1),
  outputSchema: z.string().min(1),
  basePromptSha256: Sha256Schema,
  compiledPromptSha256: Sha256Schema,
  rules: z.array(z.object({
    id: z.string().min(1),
    version: z.string().min(1),
    severity: z.enum(["hard", "guidance"]),
    sha256: Sha256Schema,
  }).strict()),
  skills: z.array(z.object({
    id: z.string().min(1),
    version: z.string().min(1).refine((value) => value !== "unversioned", "Skill 必须声明版本"),
    reason: z.string().min(1),
    description: z.string().min(1).optional(),
    sha256: Sha256Schema,
  }).strict()),
  packageSha256: Sha256Schema,
}).strict();

export type PromptPackageSnapshot = z.infer<typeof PromptPackageSnapshotSchema>;

const REQUIREMENT_SKILLS = [
  "contract-extraction",
  "source-conflict-analysis",
];

const TEST_DESIGN_SKILLS = [
  "test-analysis-planning",
  "scenario-design",
  "equivalence-boundary",
  "decision-table",
  "state-transition",
  "failure-cross-system",
  "testing-for-ai",
  "rag-testing",
  "evaluator-design",
  "agent-security-testing",
];

const COMMON_RULES = [
  "evidence-grounding",
  "stage-boundary",
  "no-silent-fallback",
  "human-approval-boundary",
  "least-privilege-tools",
];

const STAGES: Record<PromptStageId, PromptStageDefinition> = {
  requirement_analysis: {
    id: "requirement_analysis",
    promptVersion: REQUIREMENT_ANALYSIS_PROMPT_VERSION,
    outputSchema: "requirement-analysis/v5",
    basePrompt: REQUIREMENT_ANALYSIS_INSTRUCTIONS,
    allowedSkills: REQUIREMENT_SKILLS,
    ruleIds: [...COMMON_RULES],
  },
  test_model: {
    id: "test_model",
    promptVersion: PROMPT_VERSIONS.testModel,
    outputSchema: "test-model/v2",
    basePrompt: TEST_MODEL_INSTRUCTIONS,
    allowedSkills: TEST_DESIGN_SKILLS,
    ruleIds: [...COMMON_RULES, "project-data-isolation", "deterministic-first-evaluation"],
  },
  test_condition: {
    id: "test_condition",
    promptVersion: PROMPT_VERSIONS.testCondition,
    outputSchema: "test-condition-set/v1",
    basePrompt: TEST_CONDITION_INSTRUCTIONS,
    allowedSkills: TEST_DESIGN_SKILLS,
    ruleIds: [...COMMON_RULES, "project-data-isolation", "deterministic-first-evaluation"],
  },
  test_case: {
    id: "test_case",
    promptVersion: PROMPT_VERSIONS.testCase,
    outputSchema: "test-case-set/v1",
    basePrompt: TEST_CASE_INSTRUCTIONS,
    allowedSkills: TEST_DESIGN_SKILLS,
    ruleIds: [...COMMON_RULES, "project-data-isolation", "deterministic-first-evaluation"],
  },
  failure_triage: {
    id: "failure_triage",
    promptVersion: FAILURE_TRIAGE_PROMPT_VERSION,
    outputSchema: "failure-triage/v1",
    basePrompt: FAILURE_TRIAGE_INSTRUCTIONS,
    allowedSkills: ["evidence-based-failure-triage"],
    ruleIds: [
      "evidence-grounding",
      "stage-boundary",
      "no-silent-fallback",
      "least-privilege-tools",
      "project-data-isolation",
      "facts-before-hypotheses",
    ],
  },
};

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function filesRecursively(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? filesRecursively(path) : [path];
  }).sort();
}

function skillSnapshot(skillRoot: string, activation: SkillActivationLike) {
  const directory = join(skillRoot, activation.skill_id);
  const skillFile = join(directory, "SKILL.md");
  if (!existsSync(skillFile)) throw new Error(`Prompt Skill 不存在：${activation.skill_id}`);
  const content = readFileSync(skillFile, "utf8");
  const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!frontmatterMatch) throw new Error(`Prompt Skill 缺少 YAML frontmatter：${activation.skill_id}`);
  const metadata = parseYaml(frontmatterMatch[1]) as Record<string, unknown>;
  if (metadata.name !== activation.skill_id) throw new Error(`Prompt Skill 名称与目录不一致：${activation.skill_id}`);
  if (typeof metadata.description !== "string" || !metadata.description.trim()) {
    throw new Error(`Prompt Skill 缺少 description：${activation.skill_id}`);
  }
  const version = typeof metadata.metadata === "object" && metadata.metadata
    ? String((metadata.metadata as Record<string, unknown>).version ?? "unversioned")
    : "unversioned";
  const digest = createHash("sha256");
  for (const file of filesRecursively(directory)) {
    digest.update(file.slice(directory.length).replaceAll("\\", "/"));
    digest.update(readFileSync(file));
  }
  return {
    id: activation.skill_id,
    version,
    reason: activation.reason,
    description: String(metadata.description).trim(),
    sha256: digest.digest("hex"),
  };
}

function selectedRules(definition: PromptStageDefinition): PromptRuleDefinition[] {
  return definition.ruleIds.map((id) => {
    const rule = PROMPT_RULES.find((item) => item.id === id);
    if (!rule || !rule.appliesTo.includes(definition.id)) throw new Error(`Prompt Rule 配置无效：${definition.id}/${id}`);
    return rule;
  });
}

export function buildPromptPackage(input: {
  stage: PromptStageId;
  skillRoot?: string;
  skillActivations?: SkillActivationLike[];
}) {
  const definition = STAGES[input.stage];
  const rules = selectedRules(definition);
  const activations = (input.skillActivations ?? []).filter((item) => item.applicable);
  for (const activation of activations) {
    if (!definition.allowedSkills.includes(activation.skill_id)) {
      throw new Error(`阶段 ${input.stage} 不允许加载 Skill：${activation.skill_id}`);
    }
  }
  if (activations.length && !input.skillRoot) throw new Error(`阶段 ${input.stage} 加载 Skill 时必须提供 skillRoot`);
  const skills = activations.map((activation) => skillSnapshot(input.skillRoot!, activation));
  const ruleText = rules.map((rule) => `## ${rule.title} (${rule.id}@${rule.version}, ${rule.severity})\n${rule.content}`).join("\n\n");
  const systemPrompt = `${definition.basePrompt}\n\n# TestMesh Prompt Rules\n\n${ruleText}`;
  const snapshotWithoutPackage = {
    stage: definition.id,
    promptVersion: definition.promptVersion,
    outputSchema: definition.outputSchema,
    basePromptSha256: sha256(definition.basePrompt),
    compiledPromptSha256: sha256(systemPrompt),
    rules: rules.map((rule) => ({
      id: rule.id,
      version: rule.version,
      severity: rule.severity,
      sha256: sha256(rule.content),
    })),
    skills,
  };
  const snapshot = PromptPackageSnapshotSchema.parse({
    ...snapshotWithoutPackage,
    packageSha256: sha256(canonical(snapshotWithoutPackage)),
  });
  return { systemPrompt, snapshot };
}

/**
 * Reconstructs the pre-PE01 runtime for a controlled baseline experiment.
 * Production code must use buildPromptPackage; this variant deliberately omits
 * platform rules while preserving the same base prompt, schema and selected skills.
 */
export function buildBasePromptOnlyExperimentPackage(input: {
  stage: PromptStageId;
  skillRoot?: string;
  skillActivations?: SkillActivationLike[];
}) {
  const definition = STAGES[input.stage];
  const activations = (input.skillActivations ?? []).filter((item) => item.applicable);
  for (const activation of activations) {
    if (!definition.allowedSkills.includes(activation.skill_id)) {
      throw new Error(`阶段 ${input.stage} 不允许加载 Skill：${activation.skill_id}`);
    }
  }
  if (activations.length && !input.skillRoot) throw new Error(`阶段 ${input.stage} 加载 Skill 时必须提供 skillRoot`);
  const skills = activations.map((activation) => skillSnapshot(input.skillRoot!, activation));
  const snapshotWithoutPackage = {
    stage: definition.id,
    promptVersion: `${definition.promptVersion}-base-only`,
    outputSchema: definition.outputSchema,
    basePromptSha256: sha256(definition.basePrompt),
    compiledPromptSha256: sha256(definition.basePrompt),
    rules: [],
    skills,
  };
  const snapshot = PromptPackageSnapshotSchema.parse({
    ...snapshotWithoutPackage,
    packageSha256: sha256(canonical(snapshotWithoutPackage)),
  });
  return { systemPrompt: definition.basePrompt, snapshot };
}

export function promptPackageMetadata(snapshot: PromptPackageSnapshot) {
  return {
    "testmesh.prompt.stage": snapshot.stage,
    "testmesh.prompt.version": snapshot.promptVersion,
    "testmesh.prompt.sha256": snapshot.compiledPromptSha256,
    "testmesh.prompt.package_sha256": snapshot.packageSha256,
    "testmesh.prompt.rule_ids": snapshot.rules.map((item) => `${item.id}@${item.version}`),
    "testmesh.prompt.skill_ids": snapshot.skills.map((item) => `${item.id}@${item.version}`),
  };
}

export function listPromptEngineeringRegistry() {
  return {
    standard: "Agent Skills specification",
    stages: Object.values(STAGES).map((stage) => ({
      id: stage.id,
      loadsPrompt: true,
      promptVersion: stage.promptVersion,
      outputSchema: stage.outputSchema,
      basePromptSha256: sha256(stage.basePrompt),
      allowedSkills: stage.allowedSkills,
      rules: selectedRules(stage).map((rule) => ({
        id: rule.id, version: rule.version, title: rule.title, severity: rule.severity,
        content: rule.content, source: rule.source,
      })),
    })),
    deterministicStages: [
      { id: "approval", loadsPrompt: false, reason: "人工决策与确定性状态迁移" },
      { id: "dataset_export", loadsPrompt: false, reason: "按批准样本确定性冻结与导出" },
      { id: "script_execution", loadsPrompt: false, reason: "Runner 只执行已批准脚本，不让模型介入结果" },
      { id: "release_gate", loadsPrompt: false, reason: "OPA/Rego 确定性策略评估" },
    ],
  };
}

