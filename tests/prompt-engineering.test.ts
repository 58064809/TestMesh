import path from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildBasePromptOnlyExperimentPackage,
  buildPromptPackage,
  listPromptEngineeringRegistry,
  promptPackageMetadata,
} from "../server/prompt-engineering/registry.js";
import { selectTestDesignSkills } from "../server/test-design/skill-selection.js";
import type { BaselineSnapshot } from "../server/test-design/schema.js";
import {
  SkillRoutingDatasetSchema,
  evaluateSkillRouting,
} from "../server/prompt-engineering/routing-evaluation.js";

const requirementSkillRoot = path.join(process.cwd(), "server", "requirement-analysis", "skills");
const testDesignSkillRoot = path.join(process.cwd(), "server", "test-design", "skills");

describe("prompt engineering packages", () => {
  it("builds a reproducible package from prompt, rules, schema and versioned skills", () => {
    const input = {
      stage: "requirement_analysis" as const,
      skillRoot: requirementSkillRoot,
      skillActivations: [{ skill_id: "contract-extraction", applicable: true, reason: "接口契约信号" }],
    };
    const first = buildPromptPackage(input);
    const second = buildPromptPackage(input);

    expect(first.snapshot).toEqual(second.snapshot);
    expect(first.snapshot.promptVersion).toBe("requirement-analysis/v5");
    expect(first.snapshot.outputSchema).toBe("requirement-analysis/v5");
    expect(first.snapshot.skills).toEqual([expect.objectContaining({ id: "contract-extraction", version: "1.1.0" })]);
    expect(first.snapshot.rules.map((rule) => rule.id)).toContain("evidence-grounding");
    expect(first.snapshot.rules.map((rule) => rule.id)).toContain("stage-boundary");
    expect(first.systemPrompt).toContain("# TestMesh Prompt Rules");
    expect(first.snapshot.packageSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(promptPackageMetadata(first.snapshot)["testmesh.prompt.package_sha256"]).toBe(first.snapshot.packageSha256);
  });

  it("rejects a skill that is not allowed for the stage", () => {
    expect(() => buildPromptPackage({
      stage: "requirement_analysis",
      skillRoot: testDesignSkillRoot,
      skillActivations: [{ skill_id: "rag-testing", applicable: true, reason: "越界加载" }],
    })).toThrow("不允许加载 Skill");
  });

  it("builds an explicit pre-PE01 baseline without weakening production assembly", () => {
    const baseline = buildBasePromptOnlyExperimentPackage({
      stage: "requirement_analysis",
      skillRoot: requirementSkillRoot,
      skillActivations: [{ skill_id: "contract-extraction", applicable: true, reason: "接口契约信号" }],
    });
    const candidate = buildPromptPackage({
      stage: "requirement_analysis",
      skillRoot: requirementSkillRoot,
      skillActivations: [{ skill_id: "contract-extraction", applicable: true, reason: "接口契约信号" }],
    });
    expect(baseline.snapshot.rules).toEqual([]);
    expect(baseline.snapshot.promptVersion).toContain("base-only");
    expect(candidate.snapshot.rules.length).toBeGreaterThan(0);
    expect(baseline.snapshot.packageSha256).not.toBe(candidate.snapshot.packageSha256);
  });

  it("keeps deterministic stages outside the prompt runtime", () => {
    const registry = listPromptEngineeringRegistry();
    expect(registry.stages).toHaveLength(5);
    expect(registry.deterministicStages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "approval", loadsPrompt: false }),
      expect.objectContaining({ id: "dataset_export", loadsPrompt: false }),
      expect.objectContaining({ id: "script_execution", loadsPrompt: false }),
      expect.objectContaining({ id: "release_gate", loadsPrompt: false }),
    ]));
  });

  it("selects RAG, evaluator and security skills only when the approved baseline proves applicability", () => {
    const baseline: BaselineSnapshot = {
      accepted: [{
        section: "requirements",
        item: {
          id: "REQ-001",
          description: "Agent 必须从项目知识库检索证据、调用工具并阻止外部文档中的 Prompt Injection",
          origin: "explicit",
          source_refs: ["SRC-1"],
          confidence: 1,
          acceptance_criteria: [],
        },
      }],
      rejected: [],
      sourceRefs: [{
        id: "SRC-1",
        description: "AI Agent 规则",
        origin: "explicit",
        source_refs: [],
        confidence: 1,
        source_file_id: "ATT-1",
        source_file_name: "prd.md",
        locator_type: "paragraph",
        locator: "段落 1",
        excerpt: "Agent 必须从项目知识库检索证据、调用工具并阻止外部文档中的 Prompt Injection",
      }],
    };
    const decisions = selectTestDesignSkills(baseline);
    expect(decisions.find((item) => item.skill_id === "testing-for-ai")?.applicable).toBe(true);
    expect(decisions.find((item) => item.skill_id === "evaluator-design")?.applicable).toBe(true);
    expect(decisions.find((item) => item.skill_id === "rag-testing")?.applicable).toBe(true);
    expect(decisions.find((item) => item.skill_id === "agent-security-testing")?.applicable).toBe(true);

    const promptPackage = buildPromptPackage({ stage: "test_model", skillRoot: testDesignSkillRoot, skillActivations: decisions });
    expect(promptPackage.snapshot.skills.every((skill) => skill.version === "1.0.0")).toBe(true);
  });

  it("passes the controlled positive and negative Skill routing dataset", () => {
    const dataset = SkillRoutingDatasetSchema.parse(JSON.parse(readFileSync(
      path.join(process.cwd(), "evaluation", "prompt-skill-routing-v1.json"),
      "utf8",
    )));
    const result = evaluateSkillRouting(dataset);
    expect(result.total).toBe(12);
    expect(result.exactMatchRate).toBe(1);
    expect(result.precision).toBe(1);
    expect(result.recall).toBe(1);
  });
});

