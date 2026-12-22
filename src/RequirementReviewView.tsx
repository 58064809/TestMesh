import {
  CheckOutlined,
  CopyOutlined,
  DownOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeOutlined,
  FileDoneOutlined,
  HistoryOutlined,
  LeftOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RightOutlined,
} from "@ant-design/icons";
import { Alert, App as AntdApp, Button, Card, Drawer, Empty, Flex, Input, Modal, Segmented, Select, Space, Table, Tabs, Tag, Tooltip, Typography, Upload, type UploadFile } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { issueTypeLabels, locatorLabels, originLabels } from "./analysis-report";
import { useSessionUser } from "./auth-context";
import DecisionMarkdown from "./DecisionMarkdown";
import { pdfPageRange, sourceFileUrl, visualEvidence } from "./evidence-preview";
import {
  prepareReview,
  renderBaselineProblemListMarkdown,
  renderReviewMarkdown,
  reviewEntries,
  unresolvedDecisionEntries,
  visibleReviewEntries,
  type ReviewDraft,
  type ReviewEntry,
  type ReviewView,
} from "./review-report";
import {
  PENDING_PRD_REVISION,
  type AnalysisAmendmentRecord,
  type AnalysisIssueType,
  type AnalysisResponse,
  type AnalysisReviewRecord,
  type AnalysisReviewStatus,
  type AnalysisSource,
  type BaselineProblemListEntry,
  type RequirementBaselineRecord,
} from "./types";

const { Text, Paragraph } = Typography;

const reviewStatusLabels: Record<AnalysisReviewStatus, string> = {
  accepted: "接受",
  rejected: "驳回",
  merged: "合并",
  clarify: "待澄清",
};

const reviewSegmentOptions: Array<{ label: string; value: AnalysisReviewStatus }> = [
  { label: "接受并裁决", value: "accepted" },
  { label: "驳回", value: "rejected" },
  { label: "合并", value: "merged" },
  { label: "待澄清", value: "clarify" },
];

type ReviewField = keyof ReviewDraft | "amendedDescription";
type BaselineField = "revision" | "previous";
type BaselineLineageMode = "first" | "revision";

const emptyDraft: ReviewDraft = {
  status: "accepted",
  reviewer: "",
  reason: "",
  issueType: "",
  mergeInto: "",
  decision: "",
  decisionBy: "",
  verificationPlan: "",
  prdRevision: "",
};

async function readJson<T>(response: Response): Promise<T> {
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `请求失败（HTTP ${response.status}）`);
  return body;
}

function downloadMarkdown(filename: string, markdown: string): void {
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function requiredLabel(label: string) {
  return <Text strong className="review-field-label"><Text type="danger">*</Text> {label}</Text>;
}

function optionalLabel(label: string) {
  return <Text strong className="review-field-label">{label}</Text>;
}

function fieldHint(message: string, error?: string) {
  return <Text className="review-field-hint" type={error ? "danger" : "secondary"}>{error ?? message}</Text>;
}

function statusDotClass(status?: AnalysisReviewStatus): string {
  if (status === "accepted") return "geist-dot--ok";
  if (status === "rejected") return "geist-dot--danger";
  if (status === "merged") return "geist-dot--info";
  return "geist-dot--warn";
}

function sameSourceRefs(a: readonly string[], b: readonly string[]): boolean {
  const uniqueA = [...new Set(a)];
  const uniqueB = [...new Set(b)];
  if (uniqueA.length !== uniqueB.length) return false;
  return uniqueA.every((value, index) => value === uniqueB[index]);
}

type StoredSourceFile = { sourceFileId: string; mimeType: string; provenance: string };
type OwnerFilter = "all" | "product" | "engineering";

function buildMeetingAgendaMarkdown(
  entries: ReviewEntry[],
  sources: Map<string, AnalysisSource>,
): string {
  const productItems = entries.filter((entry) => entry.policy.decisionRequired);
  const engineeringItems = entries.filter((entry) => !entry.policy.decisionRequired);
  const formatRow = (entry: ReviewEntry) => {
    const severity = "severity" in entry.item && entry.item.severity ? String(entry.item.severity) : "P1";
    const typeLabel = issueTypeLabels[entry.review?.issueType || entry.item.issue_type];
    const refs = entry.item.source_refs
      .map((id) => {
        const src = sources.get(id);
        return src ? `${id}(${src.source_file_name})` : id;
      })
      .join("、") || "全文未明确";
    const desc = entry.item.description.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|");
    const decision = [entry.review?.decision, entry.review?.verificationPlan && `验证约定：${entry.review.verificationPlan}`]
      .filter(Boolean).join("，").replace(/\r?\n+/g, " ").replace(/\|/g, "\\|") || "待评审拍板";
    return `| ${entry.item.id} | ${severity} | ${typeLabel} | ${desc} | ${refs} | ${decision} |`;
  };
  const lines = [
    "# 需求评审议题清单",
    "",
    `> 共 ${entries.length} 项（需正式决策 ${productItems.length} 项 · 研发待确认 ${engineeringItems.length} 项）`,
    "",
  ];
  if (productItems.length) {
    lines.push("## 一、需正式决策（需求缺失 / 歧义 / 冲突 / P0 风险）", "");
    lines.push("| 编号 | 级别 | 类型 | 问题描述 | 原文依据 | 评审结论 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    lines.push(...productItems.map(formatRow), "");
  }
  if (engineeringItems.length) {
    lines.push("## 二、研发 / 架构待确认（契约缺陷 / 技术设计 / 条件性风险）", "");
    lines.push("| 编号 | 级别 | 类型 | 问题描述 | 原文依据 | 确认结论 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    lines.push(...engineeringItems.map(formatRow), "");
  }
  return lines.join("\n");
}

export default function RequirementReviewView({
  response,
  sourceFiles,
  onReviewSaved,
  onPreviewSourceFile,
}: {
  response: AnalysisResponse;
  sourceFiles: StoredSourceFile[];
  onReviewSaved?: () => Promise<void> | void;
  onPreviewSourceFile?: (sourceFileId: string, highlightSource?: AnalysisSource, explicitPage?: number) => void;
}) {
  const { message: toast } = AntdApp.useApp();
  const sessionUser = useSessionUser();
  const currentActor = sessionUser?.displayName || sessionUser?.username || "";

  const [reviewLoaded, setReviewLoaded] = useState(false);
  const [reviews, setReviews] = useState<AnalysisReviewRecord[]>([]);
  const [amendments, setAmendments] = useState<AnalysisAmendmentRecord[]>([]);
  const [baselines, setBaselines] = useState<RequirementBaselineRecord[]>([]);
  const [view, setView] = useState<ReviewView>("pending");
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>("all");

  // Unified Split-Pane Review Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [queueItemIds, setQueueItemIds] = useState<string[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);
  const [draft, setDraft] = useState<ReviewDraft>(emptyDraft);
  const [lastDecisionBy, setLastDecisionBy] = useState("");
  const [decisionPreview, setDecisionPreview] = useState(false);
  const [amendOpen, setAmendOpen] = useState(false);
  const [amendedDescription, setAmendedDescription] = useState("");
  const [amendedSourceRefs, setAmendedSourceRefs] = useState<string[]>([]);
  const [showVerificationPlan, setShowVerificationPlan] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [preview, setPreview] = useState<{ sourceId: string; page: number }>();

  // Baseline & History modals
  const [baselineOpen, setBaselineOpen] = useState(false);
  const [baselineRevision, setBaselineRevision] = useState("");
  const [previousBaselineId, setPreviousBaselineId] = useState("");
  const [baselineLineageMode, setBaselineLineageMode] = useState<BaselineLineageMode>("first");
  const [reviewedPrd, setReviewedPrd] = useState<UploadFile[]>([]);
  const [baselineSnapshot, setBaselineSnapshot] = useState<{
    record: RequirementBaselineRecord;
    accepted: Array<{ section: string; item: { id: string; description: string }; review: AnalysisReviewRecord }>;
    problemList: BaselineProblemListEntry[];
    sourceRefs: AnalysisSource[];
  }>();
  const [history, setHistory] = useState<{ itemId: string; events: AnalysisReviewRecord[] }>();

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [reviewErrors, setReviewErrors] = useState<Partial<Record<ReviewField, string>>>({});
  const [baselineErrors, setBaselineErrors] = useState<Partial<Record<BaselineField, string>>>({});

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetch(`/api/analyses/${encodeURIComponent(response.analysisId)}/reviews`).then((res) => readJson<AnalysisReviewRecord[]>(res)),
      fetch(`/api/analyses/${encodeURIComponent(response.analysisId)}/amendments`).then((res) => readJson<AnalysisAmendmentRecord[]>(res)),
      fetch("/api/requirement-baselines").then((res) => readJson<RequirementBaselineRecord[]>(res)),
    ]).then(([loadedReviews, loadedAmendments, loadedBaselines]) => {
      if (active) {
        setReviews(loadedReviews);
        setAmendments(loadedAmendments);
        setBaselines(loadedBaselines);
        setReviewLoaded(true);
        setError(undefined);
      }
    }).catch((caught) => {
      if (active) setError(caught instanceof Error ? caught.message : "评审资料读取失败");
    });
    return () => { active = false; };
  }, [response.analysisId]);

  const entries = useMemo(() => reviewEntries(response.result, reviews), [response.result, reviews]);
  const entryById = useMemo(() => new Map(entries.map((entry) => [entry.item.id, entry])), [entries]);
  const pending = useMemo(() => visibleReviewEntries(entries, "pending"), [entries]);
  const accepted = useMemo(() => visibleReviewEntries(entries, "accepted"), [entries]);
  const issues = useMemo(() => visibleReviewEntries(entries, "issues"), [entries]);
  const visibleBase = useMemo(() => visibleReviewEntries(entries, view), [entries, view]);
  const visible = useMemo(() => {
    if (ownerFilter === "product") return visibleBase.filter((entry) => entry.policy.decisionRequired);
    if (ownerFilter === "engineering") return visibleBase.filter((entry) => !entry.policy.decisionRequired);
    return visibleBase;
  }, [visibleBase, ownerFilter]);

  const productCount = useMemo(() => visibleBase.filter((entry) => entry.policy.decisionRequired).length, [visibleBase]);
  const engineeringCount = useMemo(() => visibleBase.filter((entry) => !entry.policy.decisionRequired).length, [visibleBase]);

  const queueEntries = useMemo(() => {
    if (!queueItemIds.length) return pending.length > 0 ? pending : issues;
    const resolved = queueItemIds
      .map((id) => entryById.get(id))
      .filter((item): item is ReviewEntry => Boolean(item));
    return resolved.length ? resolved : (pending.length > 0 ? pending : issues);
  }, [queueItemIds, entryById, pending, issues]);

  const activeEntry = queueEntries[queueIndex] ?? queueEntries[0];

  const issueCounts = issues.reduce<Record<AnalysisIssueType, number>>((counts, entry) => {
    if ("issue_type" in entry.item) counts[entry.item.issue_type as AnalysisIssueType] += 1;
    return counts;
  }, { missing: 0, ambiguity: 0, conflict: 0 });

  const draftPolicy = activeEntry ? prepareReview(activeEntry, draft).policy : undefined;
  const analysisBaselines = baselines.filter((item) => item.analysisId === response.analysisId);
  const currentBaseline = analysisBaselines[0];
  const unresolvedDecisions = currentBaseline ? [] : unresolvedDecisionEntries(entries);
  const previousBaselineOptions = baselines
    .filter((item) => item.analysisId !== response.analysisId)
    .map((item) => ({
      value: item.id,
      label: `${item.prdRevision} · ${item.prdFilename} · ${item.approvedBy}`,
    }));
  const mergeTarget = draft.mergeInto ? entryById.get(draft.mergeInto) : undefined;
  const baselineBlockedReason = !reviewLoaded ? "请先载入评审与基线记录" : currentBaseline
    ? `已建立需求基线 v${currentBaseline.version}`
    : pending.length > 0
      ? `还有 ${pending.length} 个问题未完成澄清`
      : unresolvedDecisions.length > 0
        ? `还有 ${unresolvedDecisions.length} 条待确认问题未回写完整决策`
        : undefined;

  const sources = useMemo(() => new Map(response.result.sources.map((source) => [source.id, source])), [response.result.sources]);
  const storedById = useMemo(() => new Map(sourceFiles.map((file) => [file.sourceFileId, file])), [sourceFiles]);

  const isAmended = Boolean(
    activeEntry && (
      amendedDescription.trim() !== activeEntry.item.description.trim()
      || !sameSourceRefs(amendedSourceRefs, activeEntry.item.source_refs)
    ),
  );

  function updateDraft(changes: Partial<ReviewDraft>) {
    setDraft((current) => ({ ...current, ...changes }));
  }

  function clearReviewError(field: ReviewField) {
    setReviewErrors((current) => ({ ...current, [field]: undefined }));
  }

  function clearBaselineError(field: BaselineField) {
    setBaselineErrors((current) => ({ ...current, [field]: undefined }));
  }

  function syncDrawerToEntry(entry?: ReviewEntry, rememberedDecisionBy?: string) {
    if (!entry) return;
    const defaultIssueType = "issue_type" in entry.item ? (entry.item.issue_type as AnalysisIssueType) : "";
    const fallbackDecisionBy = rememberedDecisionBy ?? lastDecisionBy;
    setAmendedDescription(entry.item.description);
    setAmendedSourceRefs([...entry.item.source_refs]);
    setAmendOpen(false);
    setDecisionPreview(false);
    setPreview(undefined);

    const nextDraft: ReviewDraft = entry.review ? {
      status: entry.review.status,
      reviewer: entry.review.reviewer,
      reason: entry.review.reason,
      issueType: entry.review.issueType || defaultIssueType,
      mergeInto: entry.review.mergeInto,
      decision: entry.review.decision,
      decisionBy: entry.review.decisionBy || fallbackDecisionBy,
      verificationPlan: entry.review.verificationPlan ?? "",
      prdRevision: entry.review.prdRevision,
    } : {
      ...emptyDraft,
      issueType: defaultIssueType,
      decisionBy: fallbackDecisionBy,
    };

    setDraft(nextDraft);
    setShowVerificationPlan(Boolean(nextDraft.verificationPlan));
    setAdvancedOpen(Boolean(
      (entry.review?.issueType && entry.review.issueType !== defaultIssueType)
      || (entry.review?.status === "accepted" && entry.review.reason),
    ));
    setReviewErrors({});
    setError(undefined);
  }

  function openReviewDrawer(targetEntry: ReviewEntry, listForQueue?: ReviewEntry[]) {
    const sourceList = listForQueue && listForQueue.length > 0 ? listForQueue : (visible.length > 0 ? visible : entries);
    const hasTarget = sourceList.some((entry) => entry.item.id === targetEntry.item.id);
    const finalList = hasTarget ? sourceList : [targetEntry, ...sourceList];
    const startIdx = Math.max(0, finalList.findIndex((entry) => entry.item.id === targetEntry.item.id));
    setQueueItemIds(finalList.map((entry) => entry.item.id));
    setQueueIndex(startIdx);
    syncDrawerToEntry(finalList[startIdx]);
    setDrawerOpen(true);
  }

  function openContinuousReview() {
    const sourceList = visible.length > 0 ? visible : (pending.length > 0 ? pending : issues);
    if (!sourceList.length) {
      toast.info("当前没有待评审的问题条目");
      return;
    }
    const firstPendingIdx = sourceList.findIndex((entry) => !entry.review || entry.review.status === "clarify");
    const startIdx = firstPendingIdx >= 0 ? firstPendingIdx : 0;
    setQueueItemIds(sourceList.map((entry) => entry.item.id));
    setQueueIndex(startIdx);
    syncDrawerToEntry(sourceList[startIdx]);
    setDrawerOpen(true);
  }

  function jumpToQueueIndex(nextIndex: number, rememberedDecisionBy?: string) {
    if (!queueEntries.length) return;
    const clamped = Math.max(0, Math.min(nextIndex, queueEntries.length - 1));
    setQueueIndex(clamped);
    syncDrawerToEntry(queueEntries[clamped], rememberedDecisionBy);
  }

  async function copyMeetingAgenda() {
    const targetList = visible.length > 0 ? visible : issues;
    if (!targetList.length) {
      toast.info("当前列表没有可复制的问题");
      return;
    }
    const markdown = buildMeetingAgendaMarkdown(targetList, sources);
    try {
      await navigator.clipboard.writeText(markdown);
      toast.success(`已复制 ${targetList.length} 条分组评审议题（可直接粘贴至飞书/企微/文档）`);
    } catch {
      downloadMarkdown(`需求评审议题清单-${response.analysisId}.md`, markdown);
      toast.info("浏览器未授予剪贴板权限，已自动导出为 Markdown 文件");
    }
  }

  async function saveReview(advanceNext: boolean) {
    if (!activeEntry || currentBaseline) return;
    const defaultIssueType = "issue_type" in activeEntry.item ? (activeEntry.item.issue_type as AnalysisIssueType) : "";
    const normalizedDraft: ReviewDraft = {
      ...draft,
      issueType: draft.issueType || defaultIssueType,
    };
    const { payload: fields, errors } = prepareReview(activeEntry, normalizedDraft);
    const validation: Partial<Record<ReviewField, string>> = { ...errors };
    if (!normalizedDraft.status) validation.status = "请选择处理结果。";
    if (normalizedDraft.status === "merged" && !normalizedDraft.mergeInto) {
      validation.mergeInto = "请选择要保留并继续处理的条目。";
    }
    if (isAmended) {
      if (!amendedDescription.trim()) {
        validation.amendedDescription = "修正后的问题描述不能为空。";
        setAmendOpen(true);
      }
      if (!normalizedDraft.reason.trim()) {
        validation.reason = "修改题干或原文引用时必须填写修改理由。";
        setAmendOpen(true);
      }
    }
    if (validation.issueType) setAdvancedOpen(true);
    setReviewErrors(validation);
    if (Object.keys(validation).length > 0) return;

    setSaving(true);
    setError(undefined);
    try {
      const payload = isAmended
        ? { ...fields, amendment: { description: amendedDescription.trim(), sourceRefs: amendedSourceRefs } }
        : fields;
      const savedReview = await readJson<AnalysisReviewRecord>(await fetch(
        `/api/analyses/${encodeURIComponent(response.analysisId)}/reviews/${encodeURIComponent(activeEntry.item.id)}`,
        { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      ));
      const rememberedBy = savedReview.decisionBy.trim() || lastDecisionBy;
      if (savedReview.decisionBy.trim()) setLastDecisionBy(savedReview.decisionBy.trim());

      setReviews((current) => [
        ...current.filter((review) => review.itemId !== savedReview.itemId),
        savedReview,
      ]);
      toast.success(`${savedReview.itemId} 评审结论已保存`);

      if (advanceNext) {
        if (queueIndex < queueEntries.length - 1) {
          jumpToQueueIndex(queueIndex + 1, rememberedBy);
        } else {
          setDrawerOpen(false);
        }
      }

      const [, refreshedReviews, refreshedAmendments] = await Promise.all([
        onReviewSaved?.(),
        readJson<AnalysisReviewRecord[]>(await fetch(
          `/api/analyses/${encodeURIComponent(response.analysisId)}/reviews`,
          { cache: "no-store" },
        )),
        readJson<AnalysisAmendmentRecord[]>(await fetch(
          `/api/analyses/${encodeURIComponent(response.analysisId)}/amendments`,
          { cache: "no-store" },
        )),
      ]);
      setReviews(refreshedReviews);
      setAmendments(refreshedAmendments);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "评审保存失败");
    } finally {
      setSaving(false);
    }
  }

  // Keep latest handlers in a ref for global keyboard shortcuts while drawer is open
  const keyboardHandlersRef = useRef<{
    saveNext: () => void;
    prev: () => void;
    next: () => void;
  }>({
    saveNext: () => {},
    prev: () => {},
    next: () => {},
  });

  useEffect(() => {
    keyboardHandlersRef.current = {
      saveNext: () => {
        if (!currentBaseline && !saving) void saveReview(true);
      },
      prev: () => {
        if (queueIndex > 0) jumpToQueueIndex(queueIndex - 1);
      },
      next: () => {
        if (queueIndex < queueEntries.length - 1) jumpToQueueIndex(queueIndex + 1);
      },
    };
  });

  useEffect(() => {
    if (!drawerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        keyboardHandlersRef.current.saveNext();
        return;
      }
      if (event.altKey && event.key === "[") {
        event.preventDefault();
        keyboardHandlersRef.current.prev();
        return;
      }
      if (event.altKey && event.key === "]") {
        event.preventDefault();
        keyboardHandlersRef.current.next();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [drawerOpen]);

  async function createBaseline() {
    const file = reviewedPrd[0]?.originFileObj;
    const validation: Partial<Record<BaselineField, string>> = {};
    if (!baselineRevision.trim() || baselineRevision.trim() === PENDING_PRD_REVISION) validation.revision = "请填写获批需求基线的正式版本号。";
    if (baselineLineageMode === "revision" && !previousBaselineId) validation.previous = "请选择同一业务的前一需求基线。";
    setBaselineErrors(validation);
    if (Object.keys(validation).length > 0) return;
    setSaving(true);
    setError(undefined);
    try {
      const data = new FormData();
      if (file) data.append("reviewedPrd", file, file.name);
      data.append("prdRevision", baselineRevision.trim());
      if (previousBaselineId) data.append("previousBaselineId", previousBaselineId);
      await readJson<RequirementBaselineRecord>(await fetch(`/api/analyses/${encodeURIComponent(response.analysisId)}/baselines`, { method: "POST", body: data }));
      const [, refreshedBaselines] = await Promise.all([
        onReviewSaved?.(),
        readJson<RequirementBaselineRecord[]>(await fetch("/api/requirement-baselines", { cache: "no-store" })),
      ]);
      setBaselines(refreshedBaselines);
      setBaselineOpen(false);
      setReviewedPrd([]);
      setBaselineRevision("");
      setPreviousBaselineId("");
      setBaselineLineageMode("first");
      setBaselineErrors({});
      toast.success("需求基线已冻结");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法建立基线");
    } finally {
      setSaving(false);
    }
  }

  async function openBaseline(id: string) {
    try {
      const loaded = await readJson<RequirementBaselineRecord & {
        snapshot: {
          accepted: Array<{ section: string; item: { id: string; description: string }; review: AnalysisReviewRecord }>;
          problemList?: BaselineProblemListEntry[];
          sourceRefs: AnalysisSource[];
        };
      }>(await fetch(`/api/requirement-baselines/${encodeURIComponent(id)}`));
      const { snapshot, ...record } = loaded;
      setBaselineSnapshot({ record, accepted: snapshot.accepted, problemList: snapshot.problemList ?? [], sourceRefs: snapshot.sourceRefs });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "基线读取失败");
    }
  }

  async function openHistory(itemId: string) {
    try {
      const events = await readJson<AnalysisReviewRecord[]>(await fetch(
        `/api/analyses/${encodeURIComponent(response.analysisId)}/reviews/${encodeURIComponent(itemId)}/history`,
      ));
      setHistory({ itemId, events });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "评审历史读取失败");
    }
  }

  const activeSeverity = activeEntry && "severity" in activeEntry.item && activeEntry.item.severity
    ? String(activeEntry.item.severity)
    : undefined;
  const activeAiIssueType = activeEntry && "issue_type" in activeEntry.item
    ? (activeEntry.item.issue_type as AnalysisIssueType)
    : undefined;

  return (
    <Card size="small" className="requirement-review" title={<Space><FileDoneOutlined />需求澄清与基线</Space>}>
      <Paragraph type="secondary">
        AI 提取出的需求事实用于阅读、追溯和后续测试设计，不要求逐条批准。请逐项处理缺失、歧义、冲突和风险。完成评审后，上传获批 PRD 冻结基线。
      </Paragraph>
      {error && !drawerOpen && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      {unresolvedDecisions.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={`${unresolvedDecisions.length} 条待确认问题尚未回写完整决策`}
          description={
            <Space direction="vertical" size={4}>
              <Text>请点击问题编号补全评审。P0 风险需填写裁决、决策人和验证约定，合并目标须已接受。</Text>
              <Space size={[8, 4]} wrap>
                {unresolvedDecisions.map((entry) => {
                  const mergedFrom = entry.merged.map(({ item }) => item.id);
                  return (
                    <Button
                      key={entry.item.id}
                      type="link"
                      size="small"
                      style={{ paddingInline: 0 }}
                      onClick={() => openReviewDrawer(entry, unresolvedDecisions)}
                    >
                      处理 {entry.item.id}{mergedFrom.length ? `（已合并 ${mergedFrom.join("、")}）` : ""}
                    </Button>
                  );
                })}
              </Space>
            </Space>
          }
        />
      )}

      <Flex gap={8} wrap align="center" justify="space-between">
        <Space wrap>
          <Tag color="orange">待澄清 {pending.length}</Tag>
          <Tag color="green">已解决 {accepted.length}</Tag>
          <Tag color="gold">AI 发现问题 {issues.length}</Tag>
          {currentBaseline && <Tag color="blue">基线 v{currentBaseline.version} · 已冻结</Tag>}
        </Space>
        <Space wrap>
          <Button
            icon={<PlayCircleOutlined />}
            disabled={!issues.length}
            onClick={openContinuousReview}
          >
            {currentBaseline ? "浏览全部评审" : pending.length > 0 ? `连续评审 (${pending.length})` : "连续复核"}
          </Button>
          <Button icon={<CopyOutlined />} onClick={() => void copyMeetingAgenda()}>
            复制分组议题
          </Button>
          <Button
            icon={<DownloadOutlined />}
            onClick={() => downloadMarkdown(`需求问题验收清单-${response.analysisId}.md`, renderReviewMarkdown(response.result, reviews, "issues"))}
          >
            导出清单
          </Button>
          <Tooltip title={baselineBlockedReason}>
            <span>
              <Button
                type="primary"
                disabled={Boolean(baselineBlockedReason)}
                onClick={() => {
                  setBaselineErrors({});
                  setBaselineOpen(true);
                }}
              >
                建立需求基线
              </Button>
            </span>
          </Tooltip>
        </Space>
      </Flex>

      <Flex justify="space-between" align="center" wrap gap={10} style={{ marginTop: 14, marginBottom: 12 }}>
        <Segmented
          value={view}
          onChange={(value) => setView(value as ReviewView)}
          options={[
            { label: `待澄清 ${pending.length}`, value: "pending" },
            { label: `全部问题 ${issues.length}`, value: "issues" },
            { label: `已解决 ${accepted.length}`, value: "accepted" },
            { label: `处理记录 ${entries.length}`, value: "all" },
          ]}
        />
        <div className="asset-filter-bar" style={{ marginBottom: 0 }}>
          {([
            ["all", "全部责任方", visibleBase.length],
            ["product", "需正式决策", productCount],
            ["engineering", "研发待确认", engineeringCount],
          ] as const).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              className={`filter-pill${ownerFilter === value ? " filter-pill--active" : ""}`}
              onClick={() => setOwnerFilter(value)}
            >
              <span>{label}</span>
              <span className="filter-pill-count tabular-nums">{count}</span>
            </button>
          ))}
        </div>
      </Flex>

      {view === "issues" && (
        <Space size={[8, 6]} wrap style={{ marginBottom: 12 }}>
          <Tag color="orange">缺失 {issueCounts.missing}</Tag>
          <Tag color="gold">歧义 {issueCounts.ambiguity}</Tag>
          <Tag color="red">冲突 {issueCounts.conflict}</Tag>
        </Space>
      )}

      {visible.length ? visible.map((entry) => (
        <Card size="small" key={entry.item.id} className="result-card">
          <Flex justify="space-between" gap={8} wrap align="center">
            <Space wrap>
              <Tag>{entry.item.id}</Tag>
              {"severity" in entry.item && Boolean(entry.item.severity) && (
                <Tag color={entry.item.severity === "P0" ? "red" : "default"}>{String(entry.item.severity)}</Tag>
              )}
              <Tag color={!entry.policy.decisionRequired ? "purple" : "blue"}>
                {!entry.policy.decisionRequired ? "研发待确认" : "需正式决策"}
              </Tag>
              {"issue_type" in entry.item && (
                <Tag color="gold">AI 分类：{issueTypeLabels[entry.item.issue_type as AnalysisIssueType]}</Tag>
              )}
              <Tag color={entry.review?.status === "accepted" ? "green" : entry.review?.status === "rejected" ? "red" : "orange"}>
                {entry.review ? reviewStatusLabels[entry.review.status] : "待评审"}
              </Tag>
              {entry.review?.status === "merged" && <Tag color="blue">合并到 {entry.review.mergeInto}（目标保留）</Tag>}
              {entry.review?.issueType && entry.review.issueType !== entry.item.issue_type && (
                <Tag>人工分类：{issueTypeLabels[entry.review.issueType]}</Tag>
              )}
            </Space>
            <Space>
              <Button size="small" onClick={() => void openHistory(entry.item.id)}>查看历史</Button>
              <Button size="small" onClick={() => openReviewDrawer(entry, visible)}>
                {currentBaseline ? "查看" : "评审"}
              </Button>
            </Space>
          </Flex>
          <Paragraph style={{ marginTop: 8, marginBottom: 6 }}>{entry.item.description}</Paragraph>
          <Space size={[6, 6]} wrap>
            {entry.item.source_refs.map((id) => {
              const source = sources.get(id);
              const hasFile = source ? storedById.has(source.source_file_id) : false;
              return (
                <Tooltip
                  key={id}
                  title={source ? `${source.source_file_name} · ${locatorLabels[source.locator_type]} ${source.locator} · ${source.excerpt || source.description}` : "引用不存在"}
                >
                  {source && hasFile && onPreviewSourceFile ? (
                    <Tag
                      color="geekblue"
                      style={{ cursor: "pointer" }}
                      onClick={() => onPreviewSourceFile(source.source_file_id, source)}
                    >
                      原文 {id}
                    </Tag>
                  ) : (
                    <a href={`#analysis-source-${response.analysisId}-${id}`}><Tag color="geekblue">原文 {id}</Tag></a>
                  )}
                </Tooltip>
              );
            })}
          </Space>
          {entry.merged.length > 0 && (
            <Paragraph type="secondary" style={{ marginTop: 6, marginBottom: 0 }}>
              合并来源 {entry.merged.map(({ item }) => item.id).join("、")}
            </Paragraph>
          )}
          {entry.review?.decision && (
            <div className="review-decision-block">
              <Text strong>正式评审决策</Text>
              <DecisionMarkdown value={entry.review.decision} compact />
              {entry.review.verificationPlan && <Paragraph style={{ marginBottom: 4 }}>验证约定：{entry.review.verificationPlan}</Paragraph>}
              <Text type="secondary">决策人：{entry.review.decisionBy}{entry.review.prdRevision && ` · PRD ${entry.review.prdRevision}`}</Text>
            </div>
          )}
          {entry.review?.reason && <Text type="secondary" style={{ display: "block", marginTop: 6 }}>评审理由：{entry.review.reason}</Text>}
        </Card>
      )) : (
        <Empty description={view === "pending" ? (unresolvedDecisions.length ? "请先补全上方标记的评审决策" : "没有待澄清问题") : "此视图暂无条目"} />
      )}

      {analysisBaselines.length > 0 && (
        <section style={{ marginTop: 14 }}>
          <Text strong>当前需求的基线版本</Text>
          <Space size={[8, 8]} wrap style={{ marginTop: 8 }}>
            {analysisBaselines.map((item) => (
              <Card key={item.id} size="small">
                <Space direction="vertical" size={3}>
                  <Text>v{item.version} · {item.prdRevision} · {item.prdFilename}</Text>
                  <Text type="secondary">登记批准人：{item.approvedBy} · {new Date(item.approvedAt).toLocaleString("zh-CN")}</Text>
                  <Space>
                    <Button size="small" onClick={() => void openBaseline(item.id)}>查看冻结内容</Button>
                    <a href={`/api/requirement-baselines/${encodeURIComponent(item.id)}/prd`} download>
                      <Button size="small">下载获批 PRD</Button>
                    </a>
                  </Space>
                </Space>
              </Card>
            ))}
          </Space>
        </section>
      )}

      {/* Unified Split-Pane Review Drawer */}
      <Drawer
        open={drawerOpen && Boolean(activeEntry)}
        onClose={() => setDrawerOpen(false)}
        width="min(1180px, 96vw)"
        destroyOnHidden
        className="review-split-drawer"
        styles={{
          header: { padding: "12px 20px", borderBottom: "1px solid var(--tm-border)" },
          body: { padding: 0, display: "flex", flexDirection: "column", overflow: "hidden" },
          footer: { padding: "12px 20px", borderTop: "1px solid var(--tm-border)" },
        }}
        title={
          activeEntry ? (
            <Flex justify="space-between" align="center" gap={12} wrap style={{ paddingRight: 16 }}>
              <Space size={8} wrap align="center">
                <span className="asset-id-chip">{activeEntry.item.id}</span>
                {activeSeverity && (
                  <span className={`soft-badge ${activeSeverity === "P0" ? "soft-badge--danger" : "soft-badge--warn"}`}>
                    {activeSeverity}
                  </span>
                )}
                <span className={`soft-badge ${activeEntry.policy.decisionRequired ? "soft-badge--accent" : "soft-badge--neutral"}`}>
                  {activeEntry.policy.decisionRequired ? "需正式决策" : "研发待确认"}
                </span>
                <span className="review-header-status">
                  <span className={`geist-dot ${statusDotClass(activeEntry.review?.status)}`} />
                  <span>{activeEntry.review ? reviewStatusLabels[activeEntry.review.status] : "待评审"}</span>
                </span>
              </Space>
              <Space size={8} wrap align="center">
                <Text type="secondary" className="tabular-nums" style={{ fontSize: 12 }}>
                  第 {queueIndex + 1} / {queueEntries.length} 条 · 待澄清 {pending.length}
                </Text>
                <Tooltip title="上一条（Alt + [）">
                  <Button
                    size="small"
                    icon={<LeftOutlined />}
                    disabled={queueIndex <= 0}
                    onClick={() => jumpToQueueIndex(queueIndex - 1)}
                  >
                    上一条
                  </Button>
                </Tooltip>
                <Tooltip title="下一条（Alt + ]）">
                  <Button
                    size="small"
                    disabled={queueIndex >= queueEntries.length - 1}
                    onClick={() => jumpToQueueIndex(queueIndex + 1)}
                  >
                    下一条 <RightOutlined />
                  </Button>
                </Tooltip>
                <Button size="small" icon={<HistoryOutlined />} onClick={() => void openHistory(activeEntry.item.id)}>
                  历史
                </Button>
              </Space>
            </Flex>
          ) : "人工评审"
        }
        footer={
          activeEntry ? (
            <Flex justify="space-between" align="center" gap={12} wrap>
              <Text type="secondary" style={{ fontSize: 12 }}>
                留痕人：{currentActor || "当前登录账号"}
                {!currentBaseline && draft.status === "accepted" && draftPolicy?.requiresPrdRevision && (
                  <> · 冻结基线时自动关联正式 PRD 版本</>
                )}
              </Text>
              {currentBaseline ? (
                <Button onClick={() => setDrawerOpen(false)}>关闭</Button>
              ) : (
                <Space size={8}>
                  <Button onClick={() => setDrawerOpen(false)}>取消</Button>
                  <Button loading={saving} onClick={() => void saveReview(false)}>
                    仅保存
                  </Button>
                  <Tooltip title="快捷键 Ctrl+Enter">
                    <Button
                      type="primary"
                      icon={<CheckOutlined />}
                      loading={saving}
                      onClick={() => void saveReview(true)}
                    >
                      {queueIndex < queueEntries.length - 1 ? "保存并下一条" : "保存并完成"}
                    </Button>
                  </Tooltip>
                </Space>
              )}
            </Flex>
          ) : null
        }
      >
        {activeEntry && draftPolicy && (
          <>
            {/* Compact Queue Navigation Strip */}
            {queueEntries.length > 1 && (
              <div className="review-queue-strip" role="tablist" aria-label="评审队列">
                {queueEntries.map((entry, idx) => (
                  <button
                    key={entry.item.id}
                    type="button"
                    role="tab"
                    aria-selected={idx === queueIndex}
                    className={`review-queue-pill${idx === queueIndex ? " review-queue-pill--active" : ""}`}
                    onClick={() => jumpToQueueIndex(idx)}
                  >
                    <span className={`geist-dot ${statusDotClass(entry.review?.status)}`} />
                    <span className="mono-text">{entry.item.id}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Split-Pane Main Area: Left Read / Right Decide */}
            <div className="review-drawer-split">
              {/* LEFT COLUMN: Context & Evidence */}
              <div className="review-drawer-left">
                <div className="review-pane-section">
                  <Flex justify="space-between" align="center" gap={8} style={{ marginBottom: 10 }}>
                    <Space size={6} wrap align="center">
                      <Text type="secondary" style={{ fontSize: 12, fontWeight: 600, letterSpacing: "0.02em" }}>
                        问题详情
                      </Text>
                      {activeAiIssueType && (
                        <span className="soft-badge soft-badge--warn">
                          AI：{issueTypeLabels[activeAiIssueType]}
                        </span>
                      )}
                      <span className="soft-badge soft-badge--neutral">
                        {originLabels[activeEntry.item.origin]}
                      </span>
                    </Space>
                    {!currentBaseline && (
                      <Button
                        type="link"
                        size="small"
                        icon={<EditOutlined />}
                        style={{ paddingInline: 0 }}
                        onClick={() => setAmendOpen((open) => !open)}
                      >
                        {amendOpen ? "收起修正" : isAmended ? "已修正题干" : "修正题干 / 引用"}
                      </Button>
                    )}
                  </Flex>

                  <Paragraph className="review-problem-text">
                    {activeEntry.item.description}
                  </Paragraph>

                  {activeEntry.merged.length > 0 && (
                    <div className="review-merged-box">
                      <Text strong style={{ fontSize: 12 }}>本次决策同时承接以下合并项</Text>
                      <div className="review-merged-list">
                        {activeEntry.merged.map(({ item }) => (
                          <div key={item.id} className="review-merged-item">
                            <span className="asset-id-chip">{item.id}</span>
                            {item.severity && <span className="soft-badge soft-badge--neutral">{item.severity}</span>}
                            <span>{item.description}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Progressive Disclosure: Inline AI Amendment Box */}
                  {amendOpen && !currentBaseline && (
                    <div className="review-amend-box">
                      <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
                        <Text strong style={{ fontSize: 12.5 }}>修正 AI 识别结果（保存时记录修改 Diff）</Text>
                        {isAmended && (
                          <Button
                            type="link"
                            size="small"
                            style={{ paddingInline: 0 }}
                            onClick={() => {
                              setAmendedDescription(activeEntry.item.description);
                              setAmendedSourceRefs([...activeEntry.item.source_refs]);
                              clearReviewError("amendedDescription");
                            }}
                          >
                            还原原文
                          </Button>
                        )}
                      </Flex>
                      <Space direction="vertical" size={10} style={{ width: "100%" }}>
                        <div>
                          {requiredLabel("修正后的问题描述（写清缺失/歧义/冲突点，勿写最终答案）")}
                          <Input.TextArea
                            rows={3}
                            status={reviewErrors.amendedDescription ? "error" : undefined}
                            value={amendedDescription}
                            onChange={(event) => {
                              clearReviewError("amendedDescription");
                              setAmendedDescription(event.target.value);
                            }}
                          />
                          {reviewErrors.amendedDescription && (
                            <Text type="danger" className="review-field-hint">{reviewErrors.amendedDescription}</Text>
                          )}
                        </div>
                        <div>
                          {optionalLabel("保留的原文引用")}
                          <Select
                            mode="multiple"
                            style={{ width: "100%" }}
                            value={amendedSourceRefs}
                            onChange={setAmendedSourceRefs}
                            options={response.result.sources.map((source) => ({
                              value: source.id,
                              label: `${source.id} · ${source.source_file_name} · ${source.excerpt.slice(0, 48)}`,
                            }))}
                            optionFilterProp="label"
                          />
                        </div>
                        {isAmended && (
                          <div>
                            {requiredLabel("题干修改理由")}
                            <Input
                              status={reviewErrors.reason ? "error" : undefined}
                              value={draft.reason}
                              placeholder="简述为何修正 AI 原文表述或来源引用"
                              onChange={(event) => {
                                clearReviewError("reason");
                                updateDraft({ reason: event.target.value });
                              }}
                            />
                            {reviewErrors.reason && (
                              <Text type="danger" className="review-field-hint">{reviewErrors.reason}</Text>
                            )}
                          </div>
                        )}
                      </Space>
                    </div>
                  )}
                </div>

                {/* Source Evidence List */}
                <div className="review-pane-section">
                  <Flex justify="space-between" align="center" style={{ marginBottom: 10 }}>
                    <Text type="secondary" style={{ fontSize: 12, fontWeight: 600, letterSpacing: "0.02em" }}>
                      关联原文依据 · {activeEntry.item.source_refs.length}
                    </Text>
                  </Flex>

                  {activeEntry.item.source_refs.length > 0 ? (
                    <div className="review-evidence-list">
                      {activeEntry.item.source_refs.map((id) => {
                        const source = sources.get(id);
                        if (!source) {
                          return <Alert key={id} type="warning" showIcon message={`原文 ${id} 不存在`} />;
                        }
                        const file = storedById.get(source.source_file_id);
                        const visual = file && visualEvidence(source, file.mimeType);
                        const fileUrl = sourceFileUrl(response.analysisId, source.source_file_id);
                        const pageRange = file?.mimeType === "application/pdf" ? pdfPageRange(source.locator) : undefined;
                        const active = preview?.sourceId === id;
                        const activePage = active ? preview?.page : undefined;
                        const currentPage = activePage ?? pageRange?.start;
                        const openUrl = pageRange && currentPage ? `${fileUrl}#page=${currentPage}` : fileUrl;

                        return (
                          <div key={id} className="review-evidence-item">
                            <Flex justify="space-between" align="flex-start" gap={8} wrap>
                              <Space size={6} wrap align="center">
                                <span className="asset-id-chip">{id}</span>
                                <Text strong style={{ fontSize: 13 }}>{source.source_file_name}</Text>
                                <span className="soft-badge soft-badge--neutral">
                                  {locatorLabels[source.locator_type]}{source.locator ? ` ${source.locator}` : ""}
                                </span>
                              </Space>
                              <Space size={6}>
                                {visual && (
                                  <Button
                                    size="small"
                                    type="text"
                                    onClick={() => setPreview(active ? undefined : { sourceId: id, page: visual.pages?.start ?? 1 })}
                                  >
                                    {active ? "收起图页" : "展开图/PDF"}
                                  </Button>
                                )}
                                {file ? (
                                  onPreviewSourceFile ? (
                                    <Button
                                      size="small"
                                      type="link"
                                      style={{ paddingInline: 0 }}
                                      onClick={() => onPreviewSourceFile(source.source_file_id, source, currentPage)}
                                    >
                                      {pageRange ? "预览该页" : "预览全文"}
                                    </Button>
                                  ) : (
                                    <a href={openUrl} target="_blank" rel="noreferrer">
                                      {pageRange ? "打开该页" : "打开原文件"}
                                    </a>
                                  )
                                ) : (
                                  <Text type="secondary" style={{ fontSize: 12 }}>原文件未留存</Text>
                                )}
                              </Space>
                            </Flex>

                            {(source.excerpt || source.description) && (
                              <blockquote className="editorial-quote review-evidence-quote">
                                {source.excerpt || source.description}
                              </blockquote>
                            )}
                            {file?.provenance === "backfilled_after_analysis" && (
                              <Text type="warning" style={{ fontSize: 12 }}>
                                原文件为分析后补录，无法确认与当时上传的文件字节完全一致。
                              </Text>
                            )}

                            {visual && active && typeof activePage === "number" && (
                              <div className="review-evidence-preview">
                                {visual.kind === "image" ? (
                                  <img src={fileUrl} alt={`${id} · ${source.source_file_name} 的图片证据`} />
                                ) : (
                                  <>
                                    <Flex align="center" justify="space-between" gap={8} wrap>
                                      <Text type="secondary" style={{ fontSize: 12 }}>
                                        PDF 第 {activePage} 页{visual.pages?.end !== visual.pages?.start ? `（引用范围 ${visual.pages?.start}-${visual.pages?.end} 页）` : ""}
                                      </Text>
                                      {visual.pages && visual.pages.end > visual.pages.start && (
                                        <Space size={4}>
                                          <Button size="small" disabled={activePage <= visual.pages.start} onClick={() => setPreview({ sourceId: id, page: activePage - 1 })}>上一页</Button>
                                          <Button size="small" disabled={activePage >= visual.pages.end} onClick={() => setPreview({ sourceId: id, page: activePage + 1 })}>下一页</Button>
                                        </Space>
                                      )}
                                    </Flex>
                                    <iframe
                                      key={`${id}-${activePage}`}
                                      title={`${id} · PDF 第 ${activePage} 页证据预览`}
                                      src={`${fileUrl}#page=${activePage}`}
                                      loading="lazy"
                                    />
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="review-empty-evidence">
                      全文未明确定义（该问题为需求缺口，暂无直接原文条款定位）。
                    </div>
                  )}
                </div>
              </div>

              {/* RIGHT COLUMN: Focused Decision Entry */}
              <div className="review-drawer-right">
                {error && <Alert type="error" showIcon message="评审保存失败" description={error} style={{ marginBottom: 14 }} />}

                {currentBaseline ? (
                  <div className="review-readonly-pane">
                    <Text type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>已冻结评审结论（只读）</Text>
                    <Space size={8} style={{ marginTop: 8 }}>
                      <Tag color={activeEntry.review?.status === "accepted" ? "green" : activeEntry.review?.status === "rejected" ? "red" : "blue"}>
                        {activeEntry.review ? reviewStatusLabels[activeEntry.review.status] : "未评审"}
                      </Tag>
                      {activeEntry.review?.issueType && <Tag>分类：{issueTypeLabels[activeEntry.review.issueType]}</Tag>}
                      {activeEntry.review?.mergeInto && <Tag color="blue">合并至 {activeEntry.review.mergeInto}</Tag>}
                    </Space>
                    {activeEntry.review?.decision && (
                      <div className="review-decision-block">
                        <Text strong>正式评审决策</Text>
                        <DecisionMarkdown value={activeEntry.review.decision} compact />
                        {activeEntry.review.verificationPlan && (
                          <Paragraph style={{ marginBottom: 4 }}>验证约定：{activeEntry.review.verificationPlan}</Paragraph>
                        )}
                        <Text type="secondary">
                          决策人：{activeEntry.review.decisionBy}
                          {activeEntry.review.prdRevision && ` · PRD ${activeEntry.review.prdRevision}`}
                        </Text>
                      </div>
                    )}
                    {activeEntry.review?.reason && (
                      <Paragraph type="secondary" style={{ marginTop: 10 }}>
                        评审理由：{activeEntry.review.reason}
                      </Paragraph>
                    )}
                  </div>
                ) : (
                  <div className="review-form-stack">
                    {/* Step 1: Disposition */}
                    <div className="review-field">
                      <Flex justify="space-between" align="center" style={{ marginBottom: 6 }}>
                        {requiredLabel("处理结果")}
                      </Flex>
                      <Segmented
                        block
                        value={draft.status}
                        onChange={(value) => {
                          const status = value as AnalysisReviewStatus;
                          clearReviewError("status");
                          clearReviewError("reason");
                          clearReviewError("mergeInto");
                          updateDraft({
                            status,
                            mergeInto: status === "merged" ? draft.mergeInto : "",
                            ...(status === "accepted"
                              ? { decisionBy: draft.decisionBy || lastDecisionBy }
                              : { decision: "", decisionBy: "", verificationPlan: "", prdRevision: "" }),
                          });
                        }}
                        options={reviewSegmentOptions}
                      />
                      {reviewErrors.status && <Text type="danger" className="review-field-hint">{reviewErrors.status}</Text>}
                    </div>

                    {/* Step 2A: ACCEPTED */}
                    {draft.status === "accepted" && (
                      <>
                        <div className="review-field">
                          <Flex justify="space-between" align="center" style={{ marginBottom: 6 }}>
                            {draftPolicy.decisionRequired
                              ? requiredLabel("正式业务规则 / 裁决结论")
                              : optionalLabel("研发确认结论 / 处理方案（选填）")}
                            <Button
                              type="link"
                              size="small"
                              icon={decisionPreview ? <EditOutlined /> : <EyeOutlined />}
                              style={{ paddingInline: 0 }}
                              onClick={() => setDecisionPreview((value) => !value)}
                            >
                              {decisionPreview ? "返回编辑" : "预览 Markdown"}
                            </Button>
                          </Flex>
                          {decisionPreview ? (
                            <div className="review-markdown-preview">
                              {draft.decision.trim()
                                ? <DecisionMarkdown value={draft.decision} compact />
                                : <Text type="secondary">尚未填写决策内容</Text>}
                            </div>
                          ) : (
                            <Input.TextArea
                              className="review-decision-editor"
                              status={reviewErrors.decision ? "error" : undefined}
                              value={draft.decision}
                              onChange={(event) => {
                                clearReviewError("decision");
                                updateDraft({ decision: event.target.value });
                              }}
                              autoSize={{ minRows: 5, maxRows: 14 }}
                              placeholder={
                                draftPolicy.decisionRequired
                                  ? "直接填写最终拍板的业务规则、阈值或边界结论（支持 Markdown / 表格）"
                                  : "填写研发/架构确认的兜底方案或联调约定（可留空直接确认）"
                              }
                            />
                          )}
                          {reviewErrors.decision && (
                            <Text type="danger" className="review-field-hint">{reviewErrors.decision}</Text>
                          )}
                        </div>

                        <div className="review-field">
                          <Flex justify="space-between" align="center" style={{ marginBottom: 6 }}>
                            {draftPolicy.decisionRequired || draft.decision.trim()
                              ? requiredLabel("决策人")
                              : optionalLabel("确认人（填写结论时必填）")}
                            {currentActor && draft.decisionBy !== currentActor && (
                              <Button
                                type="link"
                                size="small"
                                style={{ paddingInline: 0, fontSize: 12 }}
                                onClick={() => {
                                  clearReviewError("decisionBy");
                                  updateDraft({ decisionBy: currentActor });
                                }}
                              >
                                填入当前账号（{currentActor}）
                              </Button>
                            )}
                          </Flex>
                          <Input
                            status={reviewErrors.decisionBy ? "error" : undefined}
                            value={draft.decisionBy}
                            onChange={(event) => {
                              clearReviewError("decisionBy");
                              updateDraft({ decisionBy: event.target.value });
                            }}
                            placeholder="例如：产品负责人-张三（本场评审自动记忆）"
                          />
                          {reviewErrors.decisionBy && (
                            <Text type="danger" className="review-field-hint">{reviewErrors.decisionBy}</Text>
                          )}
                        </div>

                        {draftPolicy.requiresVerificationPlan || showVerificationPlan || Boolean(draft.verificationPlan) ? (
                          <div className="review-field">
                            {draftPolicy.requiresVerificationPlan
                              ? requiredLabel("验证约定（P0 风险必填）")
                              : optionalLabel("验证约定（选填）")}
                            <Input.TextArea
                              rows={3}
                              status={reviewErrors.verificationPlan ? "error" : undefined}
                              value={draft.verificationPlan}
                              placeholder="说明测试验证场景、验证方式与预期结果，下游测试设计将直接承接"
                              onChange={(event) => {
                                clearReviewError("verificationPlan");
                                updateDraft({ verificationPlan: event.target.value });
                              }}
                            />
                            {reviewErrors.verificationPlan && (
                              <Text type="danger" className="review-field-hint">{reviewErrors.verificationPlan}</Text>
                            )}
                          </div>
                        ) : (
                          <div>
                            <Button
                              type="link"
                              size="small"
                              icon={<PlusOutlined />}
                              style={{ paddingInline: 0 }}
                              onClick={() => setShowVerificationPlan(true)}
                            >
                              添加测试验证约定
                            </Button>
                          </div>
                        )}

                        {/* Progressive Disclosure: Classification override & optional notes */}
                        <div className="review-advanced-section">
                          <button
                            type="button"
                            className="review-advanced-toggle"
                            onClick={() => setAdvancedOpen((open) => !open)}
                          >
                            <DownOutlined className={`review-advanced-chevron${advancedOpen ? " review-advanced-chevron--open" : ""}`} />
                            <span>
                              更多选项 · 分类：
                              {issueTypeLabels[(draft.issueType || activeAiIssueType || "missing") as AnalysisIssueType]}
                              {draft.reason.trim() ? " · 已填备注" : ""}
                            </span>
                          </button>
                          {advancedOpen && (
                            <div className="review-advanced-body">
                              <div className="review-field">
                                {optionalLabel("人工复核问题类型（默认沿用 AI 分类）")}
                                <Select
                                  status={reviewErrors.issueType ? "error" : undefined}
                                  value={draft.issueType || activeAiIssueType}
                                  onChange={(issueType: AnalysisIssueType) => {
                                    clearReviewError("issueType");
                                    updateDraft({ issueType });
                                  }}
                                  options={Object.entries(issueTypeLabels).map(([value, label]) => ({ value, label }))}
                                />
                                {reviewErrors.issueType && (
                                  <Text type="danger" className="review-field-hint">{reviewErrors.issueType}</Text>
                                )}
                              </div>
                              <div className="review-field">
                                {isAmended ? requiredLabel("修改理由 / 补充说明") : optionalLabel("补充备注（选填）")}
                                <Input.TextArea
                                  rows={2}
                                  status={reviewErrors.reason ? "error" : undefined}
                                  value={draft.reason}
                                  placeholder="记录会议上下文、背景说明或修改题干理由"
                                  onChange={(event) => {
                                    clearReviewError("reason");
                                    updateDraft({ reason: event.target.value });
                                  }}
                                />
                                {reviewErrors.reason && (
                                  <Text type="danger" className="review-field-hint">{reviewErrors.reason}</Text>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </>
                    )}

                    {/* Step 2B: REJECTED */}
                    {draft.status === "rejected" && (
                      <div className="review-field">
                        {draftPolicy.requiresRejectionReason || isAmended
                          ? requiredLabel(draftPolicy.requiresRejectionReason ? "驳回理由（P0 / 冲突项必填）" : "驳回理由（已修正题干，必填）")
                          : optionalLabel("驳回理由（选填）")}
                        <Input.TextArea
                          autoSize={{ minRows: 4, maxRows: 8 }}
                          status={reviewErrors.reason ? "error" : undefined}
                          value={draft.reason}
                          placeholder="说明为何该问题不成立、已有明确规则覆盖或不在本期范围"
                          onChange={(event) => {
                            clearReviewError("reason");
                            updateDraft({ reason: event.target.value });
                          }}
                        />
                        {fieldHint("驳回的条目不会进入冻结需求基线，也不会流向下游测试设计。", reviewErrors.reason)}
                      </div>
                    )}

                    {/* Step 2C: MERGED */}
                    {draft.status === "merged" && (
                      <>
                        <div className="review-field">
                          {requiredLabel("合并到（目标保留项）")}
                          <Select
                            showSearch
                            optionFilterProp="label"
                            status={reviewErrors.mergeInto ? "error" : undefined}
                            value={draft.mergeInto || undefined}
                            onChange={(mergeInto) => {
                              clearReviewError("mergeInto");
                              updateDraft({ mergeInto });
                            }}
                            placeholder="选择保留并统一承接决策的同类条目"
                            options={entries
                              .filter((entry) => entry.section === activeEntry.section && entry.item.id !== activeEntry.item.id)
                              .map((entry) => ({
                                value: entry.item.id,
                                label: `${entry.item.id} · ${entry.item.description.slice(0, 48)}`,
                              }))}
                          />
                          {fieldHint(
                            mergeTarget
                              ? `${activeEntry.item.id} 的原文依据将并入 ${mergeTarget.item.id}，由 ${mergeTarget.item.id} 统一承接一次最终决策。`
                              : "当前条目保存后不再单独进入基线。",
                            reviewErrors.mergeInto,
                          )}
                        </div>
                        <div className="review-field">
                          {isAmended ? requiredLabel("合并 / 修改说明") : optionalLabel("合并说明（选填）")}
                          <Input.TextArea
                            rows={2}
                            status={reviewErrors.reason ? "error" : undefined}
                            value={draft.reason}
                            placeholder="说明两条问题重复或合并的原因"
                            onChange={(event) => {
                              clearReviewError("reason");
                              updateDraft({ reason: event.target.value });
                            }}
                          />
                          {reviewErrors.reason && (
                            <Text type="danger" className="review-field-hint">{reviewErrors.reason}</Text>
                          )}
                        </div>
                      </>
                    )}

                    {/* Step 2D: CLARIFY */}
                    {draft.status === "clarify" && (
                      <div className="review-field">
                        {isAmended ? requiredLabel("待澄清说明 / 修改理由") : optionalLabel("待澄清说明 / 跟进备注（选填）")}
                        <Input.TextArea
                          autoSize={{ minRows: 4, maxRows: 8 }}
                          status={reviewErrors.reason ? "error" : undefined}
                          value={draft.reason}
                          placeholder="记录需要找谁确认、还缺什么信息，方便下次继续跟进"
                          onChange={(event) => {
                            clearReviewError("reason");
                            updateDraft({ reason: event.target.value });
                          }}
                        />
                        {fieldHint("条目将保留在「待澄清」列表中；全部处理完成后才可冻结需求基线。", reviewErrors.reason)}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </Drawer>

      {/* Freeze Requirement Baseline Modal */}
      <Modal
        title="建立需求基线"
        open={baselineOpen}
        onCancel={() => setBaselineOpen(false)}
        onOk={() => void createBaseline()}
        okText="冻结基线"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
        width={640}
        style={{ maxWidth: "calc(100vw - 24px)" }}
      >
        <Space direction="vertical" size={16} className="baseline-form">
          <Alert
            type="info"
            showIcon
            message="自动冻结结构化需求资产与全部评审裁决"
            description="系统会将全部已接受的评审裁决与需求快照冻结为不可变基线供下游测试设计消费；无需强制重新上传本地 PRD（如需留存外部定稿文档，可在下方选填上传）。"
          />
          <div className="baseline-form-field">
            {requiredLabel("需求基线修订标识")}
            <Input
              status={baselineErrors.revision ? "error" : undefined}
              value={baselineRevision}
              onChange={(event) => { clearBaselineError("revision"); setBaselineRevision(event.target.value); }}
              placeholder="例如：V2.5-Final"
            />
            {fieldHint("填写本次定稿的正式版本号。", baselineErrors.revision)}
          </div>
          <div className="baseline-form-field">
            <Text type="secondary" style={{ fontSize: 12.5 }}>
              冻结批准人：<Text strong>{currentActor || "当前登录账号"}</Text>（由服务端按当前登录账号自动留痕）
            </Text>
          </div>
          <div className="baseline-form-field">
            <Text strong>版本关系</Text>
            <Segmented
              block
              value={baselineLineageMode}
              onChange={(value) => {
                const mode = value as BaselineLineageMode;
                setBaselineLineageMode(mode);
                clearBaselineError("previous");
                if (mode === "first") setPreviousBaselineId("");
              }}
              options={[{ label: "首次建立", value: "first" }, { label: "已有基线的后续版本", value: "revision" }]}
            />
            {baselineLineageMode === "first" ? (
              <Text type="secondary" style={{ fontSize: 12 }}>
                前一基线保持为空，冻结后基线版本从 v1 开始。
              </Text>
            ) : (
              <>
                {requiredLabel("选择同一业务的前一基线")}
                <Select
                  allowClear
                  showSearch
                  status={baselineErrors.previous ? "error" : undefined}
                  value={previousBaselineId || undefined}
                  onChange={(value) => { clearBaselineError("previous"); setPreviousBaselineId(value ?? ""); }}
                  placeholder="选择本业务上一版已冻结的需求基线"
                  optionFilterProp="label"
                  options={previousBaselineOptions}
                  style={{ width: "100%" }}
                  notFoundContent="没有可关联的历史基线"
                />
                {fieldHint("只能关联同一项目的上一版本基线。", baselineErrors.previous)}
              </>
            )}
          </div>
          <div className="baseline-form-field">
            {optionalLabel("外部定稿 PRD 归档文件（选填）")}
            <Upload.Dragger
              accept=".pdf,.doc,.docx,.rtf,.odt,.md,.txt,.html,.htm"
              beforeUpload={() => false}
              maxCount={1}
              fileList={reviewedPrd}
              onChange={({ fileList }) => { setReviewedPrd(fileList.slice(-1)); }}
            >
              <p className="ant-upload-text">可选：点击或拖入外部定稿需求文件</p>
              <p className="ant-upload-hint">不上传时，系统自动基于原需求与全部评审裁决合成定稿快照 Markdown 并计算 SHA-256</p>
            </Upload.Dragger>
          </div>
        </Space>
      </Modal>

      {/* Baseline Snapshot Modal */}
      <Modal
        title={`需求基线 v${baselineSnapshot?.record.version ?? ""}`}
        open={Boolean(baselineSnapshot)}
        onCancel={() => setBaselineSnapshot(undefined)}
        footer={null}
        width={760}
      >
        {baselineSnapshot && (
          <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Text>获批 PRD：{baselineSnapshot.record.prdFilename} · {baselineSnapshot.record.prdRevision}</Text>
            <Text type="secondary">文件 SHA-256：{baselineSnapshot.record.prdSha256}</Text>
            <Tabs
              items={[
                {
                  key: "problems",
                  label: `问题清单（${baselineSnapshot.problemList.length}）`,
                  children: (
                    <Space direction="vertical" size={8} style={{ width: "100%" }}>
                      <Button
                        icon={<DownloadOutlined />}
                        onClick={() => downloadMarkdown(
                          `问题清单-${baselineSnapshot.record.prdRevision}.md`,
                          renderBaselineProblemListMarkdown(
                            `${baselineSnapshot.record.prdRevision} · ${baselineSnapshot.record.prdFilename}`,
                            baselineSnapshot.problemList,
                            baselineSnapshot.sourceRefs,
                          ),
                        )}
                      >
                        导出问题清单
                      </Button>
                      <Table<BaselineProblemListEntry>
                        size="small"
                        rowKey="id"
                        scroll={{ x: 920 }}
                        pagination={false}
                        dataSource={baselineSnapshot.problemList}
                        locale={{ emptyText: "这份历史基线没有保存问题清单快照" }}
                        columns={[
                          { title: "类型", dataIndex: "issueType", width: 100, render: (value: AnalysisIssueType) => issueTypeLabels[value] },
                          { title: "问题描述", dataIndex: "description", width: 280 },
                          {
                            title: "出处",
                            dataIndex: "sourceRefs",
                            width: 260,
                            render: (refs: string[]) => refs.length
                              ? refs.map((id) => {
                                const source = baselineSnapshot.sourceRefs.find((item) => item.id === id);
                                return source ? `${source.source_file_name} · ${locatorLabels[source.locator_type]} ${source.locator}` : id;
                              }).join("；")
                              : "全文未定义",
                          },
                          {
                            title: "处理",
                            dataIndex: "disposition",
                            width: 130,
                            render: (value: AnalysisReviewStatus, item) => value === "accepted"
                              ? "已接受并决策"
                              : value === "rejected"
                                ? "已驳回"
                                : value === "merged"
                                  ? `合并至 ${item.mergeInto}`
                                  : "待澄清",
                          },
                          {
                            title: "正式决策",
                            dataIndex: "decision",
                            width: 300,
                            render: (value: string, row) => (
                              <>
                                {value || "—"}
                                {row.verificationPlan && <Paragraph>验证约定：{row.verificationPlan}</Paragraph>}
                              </>
                            ),
                          },
                        ]}
                      />
                    </Space>
                  ),
                },
                {
                  key: "accepted",
                  label: `冻结内容（${baselineSnapshot.accepted.length}）`,
                  children: baselineSnapshot.accepted.map((entry) => (
                    <Card size="small" key={entry.item.id} style={{ marginBottom: 8 }}>
                      <Text strong>{entry.item.id} · {entry.section}</Text>
                      <Paragraph>{entry.item.description}</Paragraph>
                      {"issue_type" in entry.item && <Tag color="gold">AI 分类：{issueTypeLabels[entry.item.issue_type as AnalysisIssueType]}</Tag>}
                      {entry.review.issueType && <Tag color="blue">人工分类：{issueTypeLabels[entry.review.issueType]}</Tag>}
                      {entry.review.decision && (
                        <div className="review-decision-block">
                          <Text strong>最终决策</Text>
                          <DecisionMarkdown value={entry.review.decision} compact />
                          {entry.review.verificationPlan && <Paragraph>验证约定：{entry.review.verificationPlan}</Paragraph>}
                        </div>
                      )}
                    </Card>
                  )),
                },
              ]}
            />
          </Space>
        )}
      </Modal>

      {/* Review History Modal */}
      <Modal title={`评审历史 · ${history?.itemId ?? ""}`} open={Boolean(history)} onCancel={() => setHistory(undefined)} footer={null}>
        {history && (history.events.length ? (
          <Space direction="vertical" style={{ width: "100%" }}>
            {amendments.filter((event) => event.itemId === history.itemId).map((event) => (
              <Card size="small" key={event.id} title="人工修正 Diff">
                <Space wrap><Text>{event.editor}</Text><Text type="secondary">{new Date(event.createdAt).toLocaleString("zh-CN")}</Text></Space>
                <Paragraph>修改理由：{event.reason}</Paragraph>
                <Text strong>修改前</Text>
                <pre className="triage-evidence-content">{JSON.stringify(event.before, null, 2)}</pre>
                <Text strong>修改后</Text>
                <pre className="triage-evidence-content">{JSON.stringify(event.after, null, 2)}</pre>
              </Card>
            ))}
            {history.events.map((event) => (
              <Card size="small" key={event.id}>
                <Space wrap>
                  <Tag>{reviewStatusLabels[event.status]}</Tag>
                  <Text>{event.reviewer}</Text>
                  <Text type="secondary">{new Date(event.createdAt).toLocaleString("zh-CN")}</Text>
                </Space>
                {event.reason && <Paragraph>理由：{event.reason}</Paragraph>}
                {event.decision && (
                  <div className="review-decision-block">
                    <Text strong>正式评审决策</Text>
                    <DecisionMarkdown value={event.decision} compact />
                    {event.verificationPlan && <Paragraph>验证约定：{event.verificationPlan}</Paragraph>}
                    <Text type="secondary">决策人：{event.decisionBy}{event.prdRevision && ` · PRD ${event.prdRevision}`}</Text>
                  </div>
                )}
              </Card>
            ))}
          </Space>
        ) : <Empty description="尚无评审记录" />)}
      </Modal>
    </Card>
  );
}
