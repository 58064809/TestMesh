import { describe, expect, it } from "vitest";
import { projectRetrievalScope } from "../server/requirement-analysis/retrieval.js";
import { requirementFromBaseline } from "../server/test-design/v2-baseline.js";
import { buildCompactRequirementContext } from "../server/test-design/v2-engine.js";

describe("frozen requirement boundaries", () => {
  it("pins active versions and keeps defect-only projects out of the regular pool", async () => {
    let current: string | null = null;
    const active = async () => [{ documentId: "incident", indexVersion: current }];
    const load = () => projectRetrievalScope(
      [{ documentId: "incident", role: "historical_defect" }, { documentId: "incident", role: "reference" }],
      active, async () => [],
    );
    const first = await load();
    expect(first.knowledgeSearch).toBeUndefined();
    expect(first.knowledgeScope).toHaveLength(1);
    await expect(first.historicalDefectSearch!("订单退款")).resolves.toEqual([]);
    current = "second";
    expect((await load()).knowledgeScope).not.toEqual(first.knowledgeScope);
    await expect(first.historicalDefectSearch!("订单退款")).rejects.toThrow(/索引版本/);
    expect((await projectRetrievalScope([], active, async () => [])).knowledgeScope).toEqual([]);
  });

  it("uses only approved snapshot assets and carries the human decision and verification plan into cases", () => {
    const item = { id: "DEC-1", description: "退款限流", source_refs: [], confidence: 1, origin: "inferred", issue_type: "ambiguity" };
    const baseline = {
      record: { analysisId: "a1" },
      snapshot: {
        accepted: [{ section: "open_questions", item, review: {
          status: "accepted", decision: "以 80 QPS 为准", verificationPlan: "验证 81 QPS 拒绝",
        } }],
        reportMarkdown: "候选中被驳回的 200 QPS", sourceRefs: [], reviews: [],
      },
    };
    expect(() => requirementFromBaseline("a2", baseline)).toThrow(/同一份需求分析/);
    const context = buildCompactRequirementContext(requirementFromBaseline("a1", baseline));
    const text = JSON.stringify(context.compactPayload);
    expect(text).toContain("以 80 QPS 为准");
    expect(text).toContain("验证 81 QPS 拒绝");
    expect(context.signalText).not.toContain("200 QPS");
    expect(context.validTraceIds).toEqual(new Set(["DEC-1"]));
  });
});
