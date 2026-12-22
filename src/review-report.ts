import { analysisSections, issueTypeLabels, locatorLabels, originLabels } from "./analysis-report";
import { PENDING_PRD_REVISION, type AnalysisIssueType, type AnalysisReviewRecord, type AnalysisSource, type BaselineProblemListEntry, type RequirementAnalysis } from "./types";
import { decisionEntries, decisionErrors, decisionPolicy } from "../server/requirement-analysis/decision-policy";

export {
  isAdvisoryDecisionItem as isAdvisoryDecision,
  requiresPrdRevisionForDecision as requiresPrdRevisionForReview,
} from "../server/requirement-analysis/decision-policy";

const reviewLabels = { accepted: "已接受", rejected: "已驳回", merged: "已合并", clarify: "待澄清" } as const;

export type ReviewView = "issues" | "pending" | "accepted" | "all";
export type ReviewEntry = ReturnType<typeof reviewEntries>[number];
export type ReviewDraft = Omit<AnalysisReviewRecord, "id" | "analysisId" | "itemId" | "createdAt">;

export function reviewEntries(document: RequirementAnalysis, reviews: AnalysisReviewRecord[]) {
  const label = analysisSections.find(([section]) => section === "open_questions")?.[1] ?? "待确认问题";
  return decisionEntries(document.open_questions, reviews).map((entry) => ({ section: "open_questions", label, ...entry }));
}

export function prepareReview(entry: ReviewEntry, draft: ReviewDraft) {
  const policy = decisionPolicy(entry.item, draft.issueType, entry.merged);
  const accepted = draft.status === "accepted";
  const payload = {
    ...draft,
    decision: accepted ? draft.decision.trim() : "",
    decisionBy: accepted ? draft.decisionBy.trim() : "",
    verificationPlan: accepted ? draft.verificationPlan?.trim() ?? "" : "",
    prdRevision: accepted ? draft.prdRevision.trim() || (policy.requiresPrdRevision ? PENDING_PRD_REVISION : "") : "",
  };
  // The API supplies the authenticated reviewer. The persisted record is checked again at freeze.
  const errors = decisionErrors(policy, { ...payload, reviewer: undefined });
  return { payload, errors, policy };
}

export function visibleReviewEntries(entries: ReviewEntry[], view: ReviewView): ReviewEntry[] {
  if (view === "issues") return entries.filter((entry) => entry.section === "open_questions");
  if (view === "pending") return entries.filter((entry) => !entry.review || entry.review.status === "clarify");
  if (view === "accepted") return entries.filter((entry) => entry.review?.status === "accepted");
  return entries;
}

export function unresolvedDecisionEntries(entries: ReviewEntry[]): ReviewEntry[] {
  const byId = new Map(entries.map((entry) => [entry.item.id, entry]));
  return entries.filter(({ review, policy }) => {
    if (!review) return false;
    if (review.status === "merged") {
      const target = byId.get(review.mergeInto);
      return !target || target.review?.status === "rejected" || target.review?.status === "merged";
    }
    return Object.keys(decisionErrors(policy, review)).length > 0;
  });
}

export function renderReviewMarkdown(document: RequirementAnalysis, reviews: AnalysisReviewRecord[], view: ReviewView): string {
  const all = reviewEntries(document, reviews);
  const entries = visibleReviewEntries(all, view);
  const sources = new Map(document.sources.map((source) => [source.id, source]));
  const title = view === "issues" ? "需求问题验收清单" : view === "pending" ? "待澄清问题" : view === "accepted" ? "已解决问题" : "完整处理记录";
  const lines = [`# ${title}`, "", `共 ${entries.length} 条。`, ""];
  for (const entry of entries) {
    const merged = view === "accepted" ? entry.merged : [];
    const knowledge = [...new Set([entry, ...merged].flatMap(({ item }) => item.knowledge_refs ?? []))];
    const refs = [...new Set([...entry.item.source_refs, ...merged.flatMap((other) => other.item.source_refs)])];
    lines.push(`## ${entry.label} · ${entry.item.id}`, "", entry.item.description, "",
      `结论来源：${originLabels[entry.item.origin]}${"issue_type" in entry.item ? `；AI 问题分类：${issueTypeLabels[entry.item.issue_type as AnalysisIssueType]}` : ""}；人工评审：${entry.review ? reviewLabels[entry.review.status] : "待评审"}${entry.review?.issueType ? `；人工问题分类：${issueTypeLabels[entry.review.issueType]}` : ""}`, "");
    if (entry.review?.decision) lines.push(
      "### 正式评审决策",
      "",
      entry.review.decision.trim(),
      "",
      `决策人：${entry.review.decisionBy}${entry.review.prdRevision ? `；回写 PRD：${entry.review.prdRevision}` : ""}`,
      "",
    );
    if (entry.review?.verificationPlan) lines.push(`验证约定：${entry.review.verificationPlan}`, "");
    if (knowledge.length) lines.push(`知识证据：${knowledge.join("、")}`, "");
    if (merged.length) lines.push(`合并来源：${merged.map((other) => other.item.id).join("、")}`, "");
    for (const id of refs) {
      const source = sources.get(id);
      if (source) lines.push(`- 原文 ${id}：${source.source_file_name} · ${locatorLabels[source.locator_type]} ${source.locator} · ${source.excerpt || source.description}`);
    }
    if (refs.length) lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

function markdownCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, "<br>");
}

export function renderBaselineProblemListMarkdown(
  baselineLabel: string,
  entries: BaselineProblemListEntry[],
  sourceRefs: AnalysisSource[],
): string {
  const sources = new Map(sourceRefs.map((source) => [source.id, source]));
  const lines = [
    "# 问题清单汇总表",
    "",
    `需求基线：${baselineLabel}`,
    "",
    "| 编号 | 类型 | 问题描述 | 出处 | 处理结果 | 正式决策 |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of entries) {
    const originals = entry.sourceRefs.length
      ? entry.sourceRefs.map((id) => {
        const source = sources.get(id);
        return source ? `${source.source_file_name} · ${locatorLabels[source.locator_type]} ${source.locator}` : `${id}（来源未找到）`;
      }).join("；")
      : "全文未定义";
    const locations = [originals, ...(entry.knowledgeRefs ?? []).map((ref) => `知识 ${ref}`)].join("；");
    const decision = entry.verificationPlan ? `${entry.decision}\n验证约定：${entry.verificationPlan}` : entry.decision;
    const disposition = entry.disposition === "accepted" ? (entry.decision ? "已接受并决策" : "已接受")
      : entry.disposition === "rejected" ? "已驳回"
        : entry.disposition === "merged" ? `已合并至 ${entry.mergeInto}` : "待澄清";
    lines.push(`| ${markdownCell(entry.id)} | ${issueTypeLabels[entry.issueType]} | ${markdownCell(entry.description)} | ${markdownCell(locations)} | ${markdownCell(disposition)} | ${markdownCell(decision || "—")} |`);
  }
  if (entries.length === 0) lines.push("| — | — | 本基线没有需求问题记录 | — | — | — |");
  return `${lines.join("\n")}\n`;
}
