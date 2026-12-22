import { describe, expect, it } from "vitest";
import { prepareReview, renderBaselineProblemListMarkdown, renderReviewMarkdown, reviewEntries, unresolvedDecisionEntries, visibleReviewEntries } from "../src/review-report";
import { PENDING_PRD_REVISION } from "../src/types";
import type { AnalysisReviewRecord, RequirementAnalysis } from "../src/types";

const item = (id: string, description: string) => ({
  id, description, origin: "inferred" as const, source_refs: [], confidence: 0.9,
});

const document: RequirementAnalysis = {
  summary: item("SUM-1", "需求概述"),
  features: [],
  requirements: [{ ...item("REQ-1", "用户可以退款"), acceptance_criteria: [] }],
  actors: [], business_rules: [], flows: [], states: [], constraints: [], exceptions: [],
  open_questions: [
    { ...item("OQ-1", "退款时限没有定义"), issue_type: "missing" },
    { ...item("OQ-2", "快速退款的含义不明确"), issue_type: "ambiguity" },
  ],
  sources: [],
};

describe("人工评审问题视图", () => {
  const risks: RequirementAnalysis = {
    ...document,
    open_questions: [
      { ...document.open_questions[0], category: "conditional_risk", severity: "P0", knowledge_refs: ["risk-policy"] },
      { ...document.open_questions[1], category: "technical_design", severity: "P1", knowledge_refs: ["design-policy"] },
    ],
  };
  const accepted: AnalysisReviewRecord = {
    id: "REV-1", analysisId: "AN-1", itemId: "OQ-2", status: "accepted", reviewer: "测试评审人",
    reason: "", issueType: "ambiguity", mergeInto: "", decision: "", decisionBy: "", prdRevision: "", createdAt: "",
  };
  const merged: AnalysisReviewRecord = {
    ...accepted, id: "REV-2", itemId: "OQ-1", status: "merged", mergeInto: "OQ-2",
  };
  const ruling = {
    ...accepted, decision: "按原路退款", decisionBy: "测试负责人", verificationPlan: "重放超时回调，验证仅退款一次",
  };
  const blocked = (...reviews: AnalysisReviewRecord[]) =>
    unresolvedDecisionEntries(reviewEntries(risks, reviews)).map(({ item }) => item.id);

  it("合并到提示项后保留 P0 的裁决与验证要求，允许不绑定 PRD 修订标识", () => {
    expect(blocked(merged, accepted)).toEqual(["OQ-2"]);
    expect(blocked(merged, { ...ruling, verificationPlan: " " })).toEqual(["OQ-2"]);
    expect(blocked(merged, ruling)).toEqual([]);
    expect(blocked({ ...ruling, itemId: "OQ-1", verificationPlan: "" }, accepted)).toEqual(["OQ-1"]);
    const markdown = renderReviewMarkdown(risks, [merged, ruling], "accepted");
    expect(markdown).toContain("risk-policy");
    expect(markdown).toContain("design-policy");
    expect(markdown).toContain(ruling.verificationPlan);
    expect(markdown).not.toContain("回写 PRD");
  });

  it("人工确认的冲突在原项或合并项都要求 PRD 版本，合并目标不可被驳回", () => {
    expect(blocked({ ...accepted, issueType: "conflict" })).toEqual(["OQ-2"]);
    expect(blocked({ ...merged, issueType: "conflict" }, ruling)).toEqual(["OQ-2"]);
    expect(blocked({ ...merged, issueType: "conflict" }, { ...ruling, prdRevision: "V1" })).toEqual([]);
    expect(blocked(merged, { ...accepted, status: "rejected" })).toEqual(["OQ-1"]);
    expect(blocked({ ...accepted, itemId: "OQ-1", status: "rejected" })).toEqual(["OQ-1"]);
  });

  it("两种录入模式只为需要回写的决策预留版本，手工改为冲突后立即要求正式结论", () => {
    const [risk, advisory] = reviewEntries(risks, []);
    expect(prepareReview(risk, ruling).payload).toMatchObject({ prdRevision: "", verificationPlan: ruling.verificationPlan });
    expect(prepareReview(risk, { ...ruling, verificationPlan: " " }).errors.verificationPlan).toBeTruthy();
    expect(prepareReview(advisory, accepted).errors).toEqual({});
    const conflict = prepareReview(advisory, { ...accepted, issueType: "conflict" });
    expect(conflict.errors.decision).toBeTruthy();
    expect(conflict.errors.decisionBy).toBeTruthy();
    expect(conflict.payload.prdRevision).toBe(PENDING_PRD_REVISION);
    expect(prepareReview(advisory, { ...ruling, issueType: "conflict", prdRevision: "V2" }).payload.prdRevision).toBe("V2");
  });

  it("只显示缺失、歧义和冲突问题，并能导出独立验收清单", () => {
    const entries = visibleReviewEntries(reviewEntries(document, []), "issues");
    expect(entries.map((entry) => entry.item.id)).toEqual(["OQ-1", "OQ-2"]);
    const markdown = renderReviewMarkdown(document, [], "issues");
    expect(markdown).toContain("# 需求问题验收清单");
    expect(markdown).toContain("OQ-1");
    expect(markdown).not.toContain("REQ-1");
  });

  it("保留长决策中的 Markdown 表格结构", () => {
    const review: AnalysisReviewRecord = {
      id: "REV-1",
      analysisId: "AN-1",
      itemId: "OQ-1",
      status: "accepted",
      reviewer: "产品负责人",
      reason: "已完成业务评审",
      issueType: "missing",
      mergeInto: "",
      decision: "## BR-001：推荐数量\n\n| 场景 | 正式规则 |\n| --- | --- |\n| 未指定数量 | 默认推荐 3 款 |",
      decisionBy: "产品负责人",
      prdRevision: "V1.0",
      createdAt: "2026-11-13T00:00:00.000Z",
    };
    const markdown = renderReviewMarkdown(document, [review], "accepted");
    expect(markdown).toContain("### 正式评审决策\n\n## BR-001：推荐数量");
    expect(markdown).toContain("| 场景 | 正式规则 |");
    expect(markdown).toContain("决策人：产品负责人；回写 PRD：V1.0");
  });

  it("从冻结问题和原文来源生成问题清单汇总表", () => {
    const markdown = renderBaselineProblemListMarkdown("V1.0 · PRD.md", [{
      id: "OQ-1", issueType: "missing", description: "验证码获取方式未定义",
      disposition: "accepted", mergeInto: "", decision: "使用短信验证码", decisionBy: "产品负责人",
      prdRevision: "V1.0", sourceRefs: [],
    }], []);
    expect(markdown).toContain("# 问题清单汇总表");
    expect(markdown).toContain("全文未定义");
    expect(markdown).toContain("使用短信验证码");
  });
});
