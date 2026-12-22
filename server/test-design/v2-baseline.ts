import { RequirementAnalysisSchema } from "../requirement-analysis/schema.js";
import { BaselineSnapshotSchema } from "./schema.js";

/** The mutable analysis report can include rejected rules and unadjudicated proposals. */
export function requirementFromBaseline(
  analysisId: string, baseline: { record: { analysisId: string }; snapshot: unknown },
) {
  if (baseline.record.analysisId !== analysisId) throw new Error("测试策略与需求基线必须来自同一份需求分析");
  const snapshot = BaselineSnapshotSchema.parse(baseline.snapshot);
  const items = (section: typeof snapshot.accepted[number]["section"]) => snapshot.accepted
    .filter((entry) => entry.section === section)
    .map(({ item, review }) => {
      if (section !== "open_questions") return item;
      const description = [
        item.description,
        review.decision && "正式裁决为 " + review.decision,
        review.verificationPlan && "验证约定为 " + review.verificationPlan,
      ].filter(Boolean).join("\n");
      return { ...item, description };
    });
  return RequirementAnalysisSchema.parse({
    summary: items("summary")[0] ?? null,
    features: items("features"), actors: items("actors"), requirements: items("requirements"),
    business_rules: items("business_rules"), constraints: items("constraints"),
    flows: items("flows"), states: items("states"), exceptions: items("exceptions"),
    open_questions: items("open_questions"), sources: snapshot.sourceRefs,
    contracts: snapshot.contracts, knowledge_evidence: snapshot.knowledgeEvidence,
  });
}
