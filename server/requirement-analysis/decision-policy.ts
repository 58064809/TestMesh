// Shared by the review UI and PostgreSQL. Keep this module free of server dependencies.
type DecisionItem = { id?: string; category?: string; severity?: string; issue_type?: string };

type DecisionReview = {
  status: string;
  issueType: string;
  decision: string;
  decisionBy: string;
  verificationPlan?: string;
  prdRevision: string;
  reason: string;
  reviewer?: string;
};

export function isAdvisoryDecisionCategory(category?: string): boolean {
  return category === "conditional_risk" || category === "technical_design";
}

// The retained question inherits every merged obligation, even when it was accepted first.
export function decisionPolicy(
  item: DecisionItem,
  issueType?: string,
  merged: readonly { item: DecisionItem; review?: { issueType: string } }[] = [],
) {
  const entries = [{ item, review: { issueType } }, ...merged];
  const conflict = (item: DecisionItem, manualType?: string) =>
    manualType === "conflict" || item.issue_type === "conflict"
    || item.category === "conflict" || item.category === "rag_conflict";
  // A rejected target cannot discharge merged decisions. Those sources have to be reassigned.
  const requiresRejectionReason = item.severity === "P0" || conflict(item, issueType);
  const requiresPrdRevision = entries.some(({ item, review }) =>
    conflict(item, review?.issueType) || !isAdvisoryDecisionCategory(item.category));
  const requiresVerificationPlan = entries.some(({ item }) =>
    item.severity === "P0" && isAdvisoryDecisionCategory(item.category));
  return { requiresRejectionReason, requiresPrdRevision, requiresVerificationPlan, decisionRequired: requiresVerificationPlan || requiresPrdRevision };
}

export function isAdvisoryDecisionItem(item: DecisionItem): boolean {
  return !decisionPolicy(item).decisionRequired;
}

export function requiresPrdRevisionForDecision(item: DecisionItem): boolean {
  return decisionPolicy(item).requiresPrdRevision;
}

export function decisionEntries<Item extends DecisionItem & { id: string }, Review extends DecisionReview & { itemId: string; mergeInto: string }>(
  items: readonly Item[], reviews: readonly Review[],
) {
  const byId = new Map(reviews.map((review) => [review.itemId, review]));
  const mergedByTarget = new Map<string, { item: Item; review: Review }[]>();
  for (const item of items) {
    const review = byId.get(item.id);
    if (review?.status !== "merged") continue;
    const sources = mergedByTarget.get(review.mergeInto) ?? [];
    sources.push({ item, review });
    mergedByTarget.set(review.mergeInto, sources);
  }
  return items.map((item) => {
    const review = byId.get(item.id);
    const merged = mergedByTarget.get(item.id) ?? [];
    return { item, review, merged, policy: decisionPolicy(item, review?.issueType, merged) };
  });
}

export function decisionErrors(policy: ReturnType<typeof decisionPolicy>, review: DecisionReview) {
  const errors: Partial<Record<keyof DecisionReview, string>> = {};
  if (review.status === "rejected" && policy.requiresRejectionReason) {
    if (!review.reason.trim()) errors.reason = "驳回 P0 或冲突项时请填写驳回理由";
    if (review.reviewer !== undefined && !review.reviewer.trim()) errors.reviewer = "驳回 P0 或冲突项时需要具名评审人";
  }
  if (review.status !== "accepted") return errors;
  if (!review.issueType) errors.issueType = "请明确待确认问题是缺失、歧义还是冲突";
  if (policy.decisionRequired && !review.decision.trim()) errors.decision = "请填写最终评审决策";
  if ((policy.decisionRequired || review.decision.trim()) && !review.decisionBy.trim()) errors.decisionBy = "请填写决策人";
  if (policy.requiresVerificationPlan && !review.verificationPlan?.trim()) errors.verificationPlan = "请填写 P0 风险的验证约定";
  if (policy.requiresPrdRevision && !review.prdRevision.trim()) errors.prdRevision = "请填写要回写的 PRD 修订标识";
  return errors;
}
