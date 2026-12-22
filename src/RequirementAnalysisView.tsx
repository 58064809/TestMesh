import { DownloadOutlined, FileTextOutlined, FundProjectionScreenOutlined } from "@ant-design/icons";
import { Alert, Button, Card, Collapse, Divider, Drawer, Flex, List, Popover, Segmented, Space, Table, Tag, Tooltip, Typography } from "antd";
import { useEffect, useState } from "react";
import { analysisItemDetails, analysisSections, blockedFactIds, contractEntryLabels, decisionCategoryLabels, factAuditLabels, findingLabels, issueTypeLabels, locatorLabels, originLabels, renderAnalysisMarkdown, requirementGateLabels, requirementOverview, reviewAnalysisSections } from "./analysis-report";
import DecisionMarkdown from "./DecisionMarkdown";
import { pdfPageRange } from "./evidence-preview";
import SourceFilePreviewModal, { type SourceFilePreviewTarget } from "./SourceFilePreviewModal";
import type { AnalysisFeature, AnalysisIssueType, AnalysisItem, AnalysisResponse, RequirementRuntimeEvidence } from "./types";
import RequirementReviewView from "./RequirementReviewView";

const { Text, Paragraph } = Typography;
const coverageLabels = { covered: "已覆盖", partially_covered: "部分覆盖", uncovered: "未覆盖", not_applicable: "不纳入覆盖" };
type StoredSourceFile = { sourceFileId: string; filename: string; mimeType: string; sha256: string; provenance: string; storedAt: string; origin?: AnalysisResponse["sources"][number]["origin"] };
type WorkspaceTab = "report" | "review" | "assets" | "evidence";
type AssetFilter = "all" | "business_rules" | "exceptions" | "constraints" | "requirements" | "flows_states";

function downloadMarkdown(
  response: AnalysisResponse,
  evidence?: RequirementRuntimeEvidence,
  options: { includeContractAppendix?: boolean } = {},
): void {
  const markdown = renderAnalysisMarkdown(response.result, evidence, options);
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = options.includeContractAppendix
    ? `需求分析报告-含契约附录-${response.analysisId}.md`
    : `需求分析报告-${response.analysisId}.md`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ItemCard({
  item,
  response,
  onOpenSource,
}: {
  item: AnalysisItem;
  response: AnalysisResponse;
  onOpenSource: (sourceId: string) => void;
}) {
  const byId = new Map(response.result.sources.map((source) => [source.id, source]));
  const blocked = blockedFactIds(response.runtimeEvidence).has(item.id);
  const notConsumable = response.runtimeEvidence?.qualityAudit?.consumability?.some(({ assetId, status }) => assetId === item.id && status === "blocked");
  return (
    <div className="asset-row" key={item.id}>
      <Flex gap={8} wrap align="center" className="asset-row-head">
        <span className="asset-id-chip">{item.id}</span>
        <span className={`soft-badge ${blocked ? "soft-badge--warn" : item.origin === "explicit" ? "soft-badge--neutral" : "soft-badge--accent"}`}>
          {blocked ? "事实核验未通过" : originLabels[item.origin]}
        </span>
        {notConsumable && <span className="soft-badge soft-badge--warn">下游不可消费</span>}
        {"severity" in item && item.severity ? (
          <span className={`soft-badge ${item.severity === "P0" ? "soft-badge--danger" : item.severity === "P1" ? "soft-badge--warn" : "soft-badge--neutral"}`}>
            {String(item.severity)}
          </span>
        ) : null}
        {"category" in item && item.category ? (
          <span className={`soft-badge ${item.category === "rag_conflict" || item.category === "conflict" ? "soft-badge--danger" : item.category === "conditional_risk" ? "soft-badge--warn" : "soft-badge--neutral"}`}>
            {decisionCategoryLabels[String(item.category)] ?? String(item.category)}
          </span>
        ) : "issue_type" in item ? (
          <span className={`soft-badge ${item.issue_type === "conflict" ? "soft-badge--danger" : "soft-badge--warn"}`}>
            {issueTypeLabels[item.issue_type as AnalysisIssueType]}
          </span>
        ) : null}
      </Flex>
      {item.description && <Paragraph className="asset-row-desc">{item.description}</Paragraph>}
      {analysisItemDetails(item).length > 0 && (
        <div className="asset-row-details">
          {analysisItemDetails(item).map(([label, value]) => (
            <div key={label} className="asset-detail-line">
              <Text type="secondary">{label}：</Text>
              <span>{value}</span>
            </div>
          ))}
        </div>
      )}
      {"acceptance_criteria" in item && Array.isArray(item.acceptance_criteria) && item.acceptance_criteria.length > 0 && (
        <div className="criteria-list">
          <Text type="secondary">原文验收标准</Text>
          <ul>{item.acceptance_criteria.map((criterion: string, index: number) => <li key={`${index}-${criterion}`}>{criterion}</li>)}</ul>
        </div>
      )}
      {item.source_refs.length > 0 && (
        <Flex gap={6} wrap className="asset-row-refs">
          {item.source_refs.map((id) => {
            const source = byId.get(id);
            return (
              <Tooltip key={id} title={source ? `${source.source_file_name} · ${locatorLabels[source.locator_type]} ${source.locator} · ${source.excerpt || source.description}` : "原文引用不存在"}>
                <a
                  href={`#analysis-source-${response.analysisId}-${id}`}
                  className="decision-src-link"
                  onClick={(event) => {
                    if (!event.metaKey && !event.ctrlKey) {
                      event.preventDefault();
                      onOpenSource(id);
                    }
                  }}
                >
                  {id}
                </a>
              </Tooltip>
            );
          })}
        </Flex>
      )}
    </div>
  );
}

function FeatureList({ response, onOpenSource }: { response: AnalysisResponse; onOpenSource: (sourceId: string) => void }) {
  const actors = new Map(response.result.actors.map((item) => [item.id, item.description]));
  const sourceById = new Map(response.result.sources.map((source) => [source.id, source]));
  return <Table<AnalysisFeature>
    size="small"
    rowKey="id"
    tableLayout="fixed"
    className="feature-list-table"
    dataSource={response.result.features}
    pagination={response.result.features.length > 20 ? { pageSize: 20, showSizeChanger: false } : false}
    locale={{ emptyText: "暂无已识别功能" }}
    columns={[
      {
        title: "能力与模块",
        dataIndex: "name",
        width: "22%",
        render: (value: string, item) => (
          <Space direction="vertical" size={4} style={{ width: "100%" }}>
            <Flex gap={6} wrap align="center">
              <span className="asset-id-chip">{item.id}</span>
              <span className="soft-badge soft-badge--neutral">{item.module}</span>
            </Flex>
            <Text strong>{value}</Text>
          </Space>
        ),
      },
      { title: "功能描述", dataIndex: "description", width: "36%" },
      {
        title: "关联角色与需求",
        dataIndex: "actor_refs",
        width: "22%",
        render: (_refs: string[], item) => (
          <Flex gap={4} wrap>
            {item.requirement_refs.map((id) => <span key={id} className="soft-badge soft-badge--accent">{id}</span>)}
            {item.actor_refs.map((id) => <Tooltip key={id} title={actors.get(id) ?? "参与角色不存在"}><span className="asset-id-chip">{id}</span></Tooltip>)}
            {!item.requirement_refs.length && !item.actor_refs.length && <Text type="secondary">未明确</Text>}
          </Flex>
        ),
      },
      {
        title: "原文证据",
        dataIndex: "source_refs",
        width: "20%",
        render: (refs: string[]) => refs.length ? <Flex gap={4} wrap>{refs.map((id) => (
          <Tooltip key={id} title={sourceById.get(id)?.excerpt ?? "原文引用不存在"}>
            <a
              href={`#analysis-source-${response.analysisId}-${id}`}
              className="decision-src-link"
              onClick={(event) => {
                if (!event.metaKey && !event.ctrlKey) {
                  event.preventDefault();
                  onOpenSource(id);
                }
              }}
            >
              {id}
            </a>
          </Tooltip>
        ))}</Flex> : <Text type="secondary">—</Text>,
      },
    ]}
  />;
}

export default function RequirementAnalysisView({ response, onReviewSaved }: { response: AnalysisResponse; onReviewSaved?: () => Promise<void> | void }) {
  const { result } = response;
  const extractedFactCount = (result.summary ? 1 : 0) + result.features.length + result.requirements.length + result.actors.length
    + result.business_rules.length + result.flows.length + result.states.length + result.constraints.length + result.exceptions.length;
  const issueCounts = result.open_questions.reduce((counts, item) => ({
    ...counts,
    [item.issue_type]: counts[item.issue_type] + 1,
  }), { missing: 0, ambiguity: 0, conflict: 0 });
  const defaultTab: WorkspaceTab = result.report_markdown ? "report" : "review";
  const [tabSelection, setTabSelection] = useState<{ analysisId: string; tab: WorkspaceTab }>({ analysisId: response.analysisId, tab: defaultTab });
  const [filterSelection, setFilterSelection] = useState<{ analysisId: string; filter: AssetFilter }>({ analysisId: response.analysisId, filter: "all" });
  const [sourceSelection, setSourceSelection] = useState<{ analysisId: string; sourceId?: string }>({ analysisId: response.analysisId });
  const activeTab = tabSelection.analysisId === response.analysisId ? tabSelection.tab : defaultTab;
  const assetFilter = filterSelection.analysisId === response.analysisId ? filterSelection.filter : "all";
  const inspectedSourceId = sourceSelection.analysisId === response.analysisId ? sourceSelection.sourceId : undefined;
  const setActiveTab = (tab: WorkspaceTab) => setTabSelection({ analysisId: response.analysisId, tab });
  const setAssetFilter = (filter: AssetFilter) => setFilterSelection({ analysisId: response.analysisId, filter });
  const setInspectedSourceId = (sourceId?: string) => setSourceSelection({ analysisId: response.analysisId, sourceId });
  const [storedFiles, setStoredFiles] = useState<{ analysisId: string; files: StoredSourceFile[] }>();
  const [storedError, setStoredError] = useState<{ analysisId: string; message: string }>();
  const [storedRuntimeEvidence, setStoredRuntimeEvidence] = useState<{ analysisId: string; value: RequirementRuntimeEvidence | null }>();
  const [phoenixReady, setPhoenixReady] = useState<boolean>();
  const [previewTarget, setPreviewTarget] = useState<SourceFilePreviewTarget>();

  useEffect(() => {
    let active = true;
    void fetch(`/api/analyses/${encodeURIComponent(response.analysisId)}/source-files`)
      .then(async (reply) => {
        if (!reply.ok) throw new Error(`原文件目录读取失败（HTTP ${reply.status}）`);
        return reply.json() as Promise<StoredSourceFile[]>;
      })
      .then((files) => { if (active) { setStoredFiles({ analysisId: response.analysisId, files }); setStoredError(undefined); } })
      .catch((error) => { if (active) setStoredError({ analysisId: response.analysisId, message: error instanceof Error ? error.message : "原文件目录读取失败" }); });
    return () => { active = false; };
  }, [response.analysisId]);
  useEffect(() => {
    if (response.runtimeEvidence) return;
    let active = true;
    void fetch(`/api/analyses/${encodeURIComponent(response.analysisId)}/runtime-evidence`)
      .then((reply) => reply.ok ? reply.json() as Promise<RequirementRuntimeEvidence | null> : null)
      .then((value) => { if (active) setStoredRuntimeEvidence({ analysisId: response.analysisId, value }); });
    return () => { active = false; };
  }, [response.analysisId, response.runtimeEvidence]);
  useEffect(() => {
    if (!response.observability) return;
    let active = true;
    void fetch("/api/health/dependencies", { cache: "no-store" })
      .then((reply) => reply.ok ? reply.json() as Promise<{ services: Array<{ id: string; status: string }> }> : Promise.reject(new Error("依赖状态读取失败")))
      .then((payload) => { if (active) setPhoenixReady(payload.services.some((service) => service.id === "phoenix" && service.status === "ready")); })
      .catch(() => { if (active) setPhoenixReady(false); });
    return () => { active = false; };
  }, [response.analysisId, response.observability]);

  const runtimeEvidence = response.runtimeEvidence ?? (storedRuntimeEvidence?.analysisId === response.analysisId ? storedRuntimeEvidence.value : undefined);
  const sourceFiles = storedFiles?.analysisId === response.analysisId ? storedFiles.files : [];
  const sourceFileError = storedError?.analysisId === response.analysisId ? storedError.message : undefined;
  const storedById = new Map(sourceFiles.map((file) => [file.sourceFileId, file]));
  const sourceById = new Map(result.sources.map((source) => [source.id, source]));
  const p0Count = result.open_questions.filter((item) => "severity" in item && item.severity === "P0").length;
  const knowledgeHitCount = runtimeEvidence?.knowledgeEvidence.length ?? result.knowledge_evidence?.length ?? 0;
  const inspectedSource = inspectedSourceId ? sourceById.get(inspectedSourceId) : undefined;
  const inspectedStoredFile = inspectedSource ? storedById.get(inspectedSource.source_file_id) : undefined;

  function openSourcePreview(sourceFileId: string, highlightSource?: AnalysisResponse["result"]["sources"][number], explicitPage?: number) {
    const file = storedById.get(sourceFileId);
    if (!file) return;
    const range = file.mimeType === "application/pdf" && highlightSource ? pdfPageRange(highlightSource.locator) : undefined;
    setPreviewTarget({
      analysisId: response.analysisId,
      sourceFileId: file.sourceFileId,
      filename: file.filename,
      mimeType: file.mimeType,
      page: explicitPage ?? range?.start,
      highlightSource,
    });
  }

  function jumpToSourceList(sourceId: string) {
    setInspectedSourceId(undefined);
    setActiveTab("evidence");
    window.setTimeout(() => {
      document.getElementById(`analysis-source-${response.analysisId}-${sourceId}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 40);
  }

  const visibleSections = analysisSections.filter(([key]) => {
    if (key === "open_questions") return false;
    if (assetFilter === "all") return true;
    if (assetFilter === "business_rules") return key === "business_rules";
    if (assetFilter === "exceptions") return key === "exceptions";
    if (assetFilter === "constraints") return key === "constraints";
    if (assetFilter === "requirements") return key === "requirements" || key === "actors";
    return key === "flows" || key === "states";
  });

  const tabOptions: Array<{ label: string; value: WorkspaceTab }> = [
    ...(result.report_markdown ? [{ label: "专家报告", value: "report" as const }] : []),
    { label: `决策评审 · ${result.open_questions.length}`, value: "review" },
    { label: `结构化资产 · ${extractedFactCount}`, value: "assets" },
    { label: `原文与运行 · ${result.sources.length}`, value: "evidence" },
  ];

  return (
    <div className="analysis-result analysis-report editorial-sheet">
      {/* Editorial Hero Header (Zero nested boxes!) */}
      <header className="editorial-hero">
        <Flex justify="space-between" align="flex-start" gap={16} wrap>
          <div className="editorial-hero-left">
            <div className="editorial-eyebrow">
              <span className="eyebrow-dot" aria-hidden="true" />
              <span>分析完成</span>
              <span className="eyebrow-sep">·</span>
              <span className="mono-text">{response.model}</span>
              {runtimeEvidence?.llm && (
                <>
                  <span className="eyebrow-sep">·</span>
                  <span className="tabular-nums">{(runtimeEvidence.llm.durationMs / 1000).toFixed(1)}s</span>
                </>
              )}
              {response.usage && (
                <>
                  <span className="eyebrow-sep">·</span>
                  <span className="tabular-nums">{response.usage.totalTokens.toLocaleString()} tokens</span>
                </>
              )}
              {result.executive_summary && (
                <span className={`soft-badge ${result.executive_summary.readiness === "ready" ? "soft-badge--ok" : result.executive_summary.readiness === "high_risk" ? "soft-badge--danger" : "soft-badge--warn"}`}>
                  {{ ready: "可进入测试建模", needs_clarification: "需关键澄清", high_risk: "存在高风险项" }[result.executive_summary.readiness]}
                </span>
              )}
            </div>
            <Typography.Title level={2} className="editorial-title">
              需求分析报告
            </Typography.Title>
            {result.executive_summary?.scope && (
              <Paragraph className="editorial-lead" ellipsis={{ rows: 2, expandable: true, symbol: "展开" }}>
                {result.executive_summary.scope}
              </Paragraph>
            )}
          </div>

          <Space wrap size={8} className="editorial-actions">
            {response.observability && (
              <Tooltip title={phoenixReady === false ? "Phoenix 当前不可用。请使用 npm start 启动完整依赖栈后重试。" : phoenixReady === undefined ? "正在检查 Phoenix 服务" : "打开本次 Phoenix Trace"}>
                <Button
                  size="small"
                  icon={<FundProjectionScreenOutlined />}
                  href={phoenixReady ? response.observability.traceUrl : undefined}
                  target={phoenixReady ? "_blank" : undefined}
                  disabled={!phoenixReady}
                >
                  {phoenixReady === false ? "Phoenix 未就绪" : "轨迹"}
                </Button>
              </Tooltip>
            )}
            <Button size="small" icon={<DownloadOutlined />} onClick={() => downloadMarkdown(response, runtimeEvidence ?? undefined)}>
              导出 Markdown
            </Button>
            {result.contracts && result.contracts.length > 0 && (
              <Button size="small" icon={<DownloadOutlined />} onClick={() => downloadMarkdown(response, runtimeEvidence ?? undefined, { includeContractAppendix: true })}>
                含契约附录
              </Button>
            )}
          </Space>
        </Flex>

        {/* Borderless 4-Column Architectural Metrics (Hairline vertical dividers only) */}
        <div className="editorial-metrics">
          <button type="button" className="editorial-metric" onClick={() => setActiveTab("assets")}>
            <span className="editorial-metric-label">结构化事实</span>
            <span className="editorial-metric-value tabular-nums">{extractedFactCount}</span>
            <span className="editorial-metric-sub">规则 {result.business_rules.length} · 异常 {result.exceptions.length}</span>
          </button>
          <button type="button" className="editorial-metric" onClick={() => setActiveTab("review")}>
            <span className="editorial-metric-label">待决策项</span>
            <span className={`editorial-metric-value tabular-nums ${p0Count > 0 ? "editorial-metric-value--danger" : ""}`}>{result.open_questions.length}</span>
            <span className="editorial-metric-sub">{p0Count > 0 ? `含 ${p0Count} 项 P0 风险` : `缺失 ${issueCounts.missing} · 歧义 ${issueCounts.ambiguity}`}</span>
          </button>
          <button type="button" className="editorial-metric" onClick={() => setActiveTab("evidence")}>
            <span className="editorial-metric-label">原文证据</span>
            <span className="editorial-metric-value tabular-nums">{result.sources.length}</span>
            <span className="editorial-metric-sub">
              {runtimeEvidence?.multimodal && runtimeEvidence.multimodal.attachedImagesCount > 0
                ? `含 ${runtimeEvidence.multimodal.attachedImagesCount} 张多模态原图`
                : "100% 原文定位"}
            </span>
          </button>
          <button type="button" className="editorial-metric" onClick={() => setActiveTab("evidence")}>
            <span className="editorial-metric-label">存量知识</span>
            <span className="editorial-metric-value tabular-nums">{knowledgeHitCount}</span>
            <span className="editorial-metric-sub">
              已引用 {result.knowledge_evidence?.length ?? 0} 条
            </span>
          </button>
        </div>

        {/* iOS Segmented Workspace Switcher */}
        <Flex justify="space-between" align="center" wrap gap={12} className="editorial-tabbar">
          <Segmented
            value={activeTab}
            onChange={(value) => setActiveTab(value as WorkspaceTab)}
            options={tabOptions}
          />
          {activeTab === "report" && (
            <Text type="secondary" className="editorial-tab-hint">
              点击正文 <span className="mono-text">SRC</span> 胶囊可在右侧速览原文，不打断阅读
            </Text>
          )}
        </Flex>
      </header>

      {/* TAB 1: Pure Editorial Expert Report (No Card Border, Airy Typography!) */}
      {result.report_markdown && (
        <div className={`tab-pane editorial-reading-pane ${activeTab === "report" ? "" : "tab-pane--hidden"}`}>
          <DecisionMarkdown
            value={result.report_markdown}
            compact
            sourceAnchorPrefix={`analysis-source-${response.analysisId}-`}
            sourceById={sourceById}
            onSourceClick={setInspectedSourceId}
          />
        </div>
      )}

      {/* TAB 2: Focused Human Review & Baseline Triage */}
      <div className={`tab-pane ${activeTab === "review" ? "" : "tab-pane--hidden"}`}>
        <section id="current-requirement-review" className="editorial-section">
          <RequirementReviewView
            key={response.analysisId}
            response={response}
            sourceFiles={sourceFiles}
            onReviewSaved={onReviewSaved}
            onPreviewSourceFile={openSourcePreview}
          />
        </section>
      </div>

      {/* TAB 3: Clean Filterable Structured Assets */}
      <div className={`tab-pane ${activeTab === "assets" ? "" : "tab-pane--hidden"}`}>
        <div className="editorial-section">
          <div className="asset-filter-bar" role="group" aria-label="结构化资产分类筛选">
            {([
              ["all", `全部`, extractedFactCount],
              ["business_rules", "业务规则", result.business_rules.length],
              ["exceptions", "异常处理", result.exceptions.length],
              ["constraints", "约束与契约", result.constraints.length],
              ["requirements", "功能与需求", result.features.length + result.requirements.length],
              ["flows_states", "流程与状态", result.flows.length + result.states.length],
            ] as const).map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                className={`filter-pill${assetFilter === value ? " filter-pill--active" : ""}`}
                onClick={() => setAssetFilter(value)}
              >
                <span>{label}</span>
                <span className="filter-pill-count tabular-nums">{count}</span>
              </button>
            ))}
          </div>

          {assetFilter === "all" && (
            <section className="editorial-subsection">
              <Typography.Title level={5}>需求概述</Typography.Title>
              {result.summary ? <ItemCard item={result.summary} response={response} onOpenSource={setInspectedSourceId} /> : <Text type="secondary">{requirementOverview(result)}</Text>}
            </section>
          )}

          {(assetFilter === "all" || assetFilter === "requirements") && result.features.length > 0 && (
            <section className="editorial-subsection">
              <Typography.Title level={5}>功能清单 <Text type="secondary">{result.features.length}</Text></Typography.Title>
              <FeatureList response={response} onOpenSource={setInspectedSourceId} />
            </section>
          )}

          {visibleSections.map(([key, label]) => (
            <section key={key} className="editorial-subsection">
              <Typography.Title level={5}>{label} <Text type="secondary">{result[key].length}</Text></Typography.Title>
              {result[key].length ? (
                <div className="asset-row-list">
                  {result[key].map((item) => <ItemCard key={item.id} item={item} response={response} onOpenSource={setInspectedSourceId} />)}
                </div>
              ) : <Text type="secondary">暂无已识别内容</Text>}
            </section>
          ))}
        </div>
      </div>

      {/* TAB 4: Sources, Contracts & Runtime Evidence */}
      <div className={`tab-pane ${activeTab === "evidence" ? "" : "tab-pane--hidden"}`}>
        <div className="editorial-section">
          {sourceFileError && <Alert type="warning" message={sourceFileError} showIcon style={{ marginBottom: 16 }} />}

          {runtimeEvidence && (
            <Card size="small" variant="borderless" title="运行追溯与装配证据" className="subtle-surface-card">
              <Space size={[6, 6]} wrap style={{ marginBottom: 10 }}>
                <span className={`soft-badge ${runtimeEvidence.sourceMode === "feishu_mcp_live" ? "soft-badge--ok" : runtimeEvidence.sourceMode === "feishu_mcp_simulated" ? "soft-badge--warn" : "soft-badge--accent"}`}>
                  {runtimeEvidence.sourceMode === "manual_upload" ? "人工上传" : runtimeEvidence.sourceMode === "feishu_mcp_simulated" ? "飞书 MCP 模拟" : "飞书 MCP 真实连接"}
                </span>
                <span className="asset-id-chip">Prompt {runtimeEvidence.promptVersion}</span>
                {runtimeEvidence.outputSchema && <Tooltip title={runtimeEvidence.responseSchemaSha256}><span className="asset-id-chip">{runtimeEvidence.outputSchema}</span></Tooltip>}
                {runtimeEvidence.reasoningEffort && <span className="asset-id-chip">{Object.entries(runtimeEvidence.reasoningEffort).map(([k, v]) => `${k}=${v}`).join(" · ")}</span>}
                {runtimeEvidence.project && <span className="soft-badge soft-badge--neutral">项目：{runtimeEvidence.project.name} · 知识 {runtimeEvidence.project.boundKnowledgeDocuments} 份</span>}
                <Tooltip title={runtimeEvidence.promptPackageSha256}>
                  <Text type="secondary" copyable={{ text: runtimeEvidence.promptPackageSha256 }}>包哈希 {runtimeEvidence.promptPackageSha256.slice(0, 12)}…</Text>
                </Tooltip>
              </Space>

              <Collapse ghost size="small" items={[
                { key: "inputs", label: `输入资产（${runtimeEvidence.inputAssets?.length ?? response.sources.length}）`, children: <>
                  <List size="small" dataSource={runtimeEvidence.inputAssets ?? []} locale={{ emptyText: "历史运行未保存输入资产指纹" }} renderItem={(item) => <List.Item>
                    <Space direction="vertical" size={2} style={{ width: "100%" }}>
                      <Space wrap><span className="asset-id-chip">{item.sourceFileId}</span><Text strong>{item.filename}</Text><span className="soft-badge soft-badge--neutral">{item.provider === "project_knowledge" ? item.sourceFileId.startsWith("POL-") ? "项目正式依据" : "项目参考知识" : item.provider === "feishu_mcp" ? "飞书 MCP" : "人工上传"}</span>{item.materialRole && <span className="soft-badge soft-badge--neutral">{item.materialRole}</span>}<Text type="secondary">{(item.byteSize / 1024).toFixed(1)} KB</Text></Space>
                      <Tooltip title={item.sha256}><Text type="secondary" copyable={{ text: item.sha256 }}>SHA-256 {item.sha256.slice(0, 16)}…</Text></Tooltip>
                    </Space>
                  </List.Item>} />
                </> },
                { key: "assembly", label: `Harness 装配（${runtimeEvidence.selectedSkills.length} Skills / ${runtimeEvidence.rules.length} Rules）`, children: <>
                  <List size="small" dataSource={runtimeEvidence.selectedSkills} renderItem={(item) => {
                    const evidence = runtimeEvidence.skillEvidence?.find((value) => value.skillId === item.id);
                    return <List.Item>
                      <Space direction="vertical" size={2} style={{ width: "100%" }}>
                        <Space wrap><span className="soft-badge soft-badge--accent">Skill</span><Popover trigger="click" title={`${item.id}@${item.version}`} content={<div style={{ width: 600, maxHeight: 480, overflow: "auto", whiteSpace: "pre-wrap" }}>{item.content || "历史运行未保存 Skill 完整指令"}</div>}><Button type="link" size="small" style={{ padding: 0 }}><Text strong>{item.id}@{item.version}</Text></Button></Popover><span className={`soft-badge ${evidence?.loaded ? "soft-badge--ok" : "soft-badge--neutral"}`}>{evidence ? (evidence.loaded ? "已读取" : "未观察到读取") : "未记录"}</span></Space>
                        {evidence?.modelInput && <Text type="secondary">模型输入目录 {evidence.modelInput.catalogMetadata ? "已观察到" : "未观察到"} · 正文 {evidence.modelInput.instructionBody ? "已观察到" : "未观察到"} · 应用 {evidence.applicationEvidence === "recorded" ? "有记录" : "无证据"}</Text>}
                      </Space>
                    </List.Item>;
                  }} />
                  <Divider orientation="left" plain>平台 Rules</Divider>
                  <Space size={[6, 6]} wrap>{runtimeEvidence.rules.map((item) => {
                    const evaluation = runtimeEvidence.ruleEvaluations?.find((value) => value.ruleId === item.id);
                    return <Popover key={item.id} trigger="click" title={`${item.title || item.id}`} content={<Space direction="vertical" size={4} style={{ maxWidth: 460 }}><Text>{item.content || "历史运行未保存 Rule 正文"}</Text><Text type="secondary">运行证据：{evaluation?.evidence ?? "未保存独立校验事件"}</Text></Space>}><Tag>{item.id}@{item.version}</Tag></Popover>;
                  })}</Space>
                </> },
                { key: "workflow", label: `执行时间线（${runtimeEvidence.workflow?.length ?? 0} 节点）`, children: <>
                  {runtimeEvidence.llm && <Alert type="info" showIcon style={{ marginBottom: 10 }} message={`${runtimeEvidence.llm.model} · LLM 消息 ${runtimeEvidence.llm.callCount} 次 · ${runtimeEvidence.llm.totalTokens.toLocaleString()} tokens · ${(runtimeEvidence.llm.durationMs / 1000).toFixed(1)} 秒`} />}
                  <List size="small" dataSource={runtimeEvidence.workflow ?? []} locale={{ emptyText: "历史运行未保存节点级时间线" }} renderItem={(item) => <List.Item>
                    <Space direction="vertical" size={2}><Space><span className={`soft-badge ${item.status === "completed" ? "soft-badge--ok" : item.status === "failed" ? "soft-badge--danger" : "soft-badge--warn"}`}>{item.status}</span><Text strong>{item.label}</Text>{item.durationMs !== undefined && <Text type="secondary">{item.durationMs} ms</Text>}</Space><Text type="secondary">{item.detail}</Text></Space>
                  </List.Item>} />
                </> },
                ...(runtimeEvidence.qualityAudit ? [{
                  key: "quality-audit", label: "需求资产质量核验", children: <>
                    <Space wrap>{runtimeEvidence.qualityAudit.gates.map((gate) => <Tag key={gate.name} color={gate.status === "passed" ? "green" : "orange"}>{requirementGateLabels[gate.name]} · {gate.status === "passed" ? "通过" : `阻断 ${gate.refs.length} 项`}</Tag>)}</Space>
                    <List size="small" pagination={{ pageSize: 8 }} dataSource={runtimeEvidence.qualityAudit.coverage} renderItem={(item) => <List.Item>
                      <Space direction="vertical" size={2}><Text strong>{item.statementId} · {item.filename} {item.locator} · {coverageLabels[item.verdict]}</Text><Text>{item.text}</Text></Space>
                    </List.Item>} />
                  </>,
                }] : []),
                ...(runtimeEvidence.factCoverage ? [{
                  key: "fact-coverage", label: `事实复核（${runtimeEvidence.factCoverage.gaps.length} 项待核对）`, children: (
                    <List size="small" dataSource={runtimeEvidence.factCoverage.gaps} locale={{ emptyText: "复核未报告漏项" }} renderItem={(gap) => <List.Item><Text><Tag>{factAuditLabels[gap.kind]}</Tag>{gap.statement}</Text></List.Item>} />
                  ),
                }] : []),
                ...(runtimeEvidence.reviewFindings ? [{
                  key: "finding-verification", label: `反证记录（${runtimeEvidence.reviewFindings.length} 项）`, children: (
                    <List size="small" dataSource={runtimeEvidence.reviewFindings} locale={{ emptyText: "无反证记录" }} renderItem={(item) => <List.Item>
                      <Space direction="vertical" size={2}><Text strong>{item.title}</Text>{item.assessment && <Text type="secondary">{findingLabels[item.assessment.classification]}</Text>}</Space>
                    </List.Item>} />
                  ),
                }] : []),
                ...(runtimeEvidence.filteredAnswered ? [{
                  key: "filtered-answered", label: `轻量反证过滤（${runtimeEvidence.filteredAnswered.length} 条原文已回答）`, children: (
                    <List size="small" dataSource={runtimeEvidence.filteredAnswered} locale={{ emptyText: "本次未过滤任何候选问题" }} renderItem={(item) => <List.Item>
                      <Space direction="vertical" size={2}><Text strong>{item.title}</Text><Text>{item.reason}</Text><Text type="secondary">原文依据：{item.answerQuote}（{item.sourceRefs.join("、")}）</Text></Space>
                    </List.Item>} />
                  ),
                }] : []),
                { key: "tools", label: `工具：可用 ${runtimeEvidence.availableTools.length} / 实际调用 ${runtimeEvidence.toolExecutions.length}`, children: <>
                  <Space size={[4, 4]} wrap style={{ marginBottom: 8 }}>{runtimeEvidence.availableTools.map((name) => <span key={name} className="asset-id-chip">{name}</span>)}</Space>
                  <List size="small" locale={{ emptyText: "本次没有工具调用" }} dataSource={runtimeEvidence.toolExecutions} renderItem={(item) => <List.Item>
                    <Space direction="vertical" size={2}><Space><span className={`soft-badge ${item.status === "success" ? "soft-badge--ok" : "soft-badge--danger"}`}>{item.status}</span><Text strong>{item.name}</Text></Space><Text code>{item.arguments}</Text><Text type="secondary">{item.outputPreview}</Text></Space>
                  </List.Item>} />
                </> },
                { key: "rag", label: `RAG 命中 ${runtimeEvidence.knowledgeEvidence.length}`, children: <>
                  <Alert
                    type={runtimeEvidence.rag?.enabled && runtimeEvidence.rag.retrievalAttempted ? "success" : "warning"}
                    showIcon
                    style={{ marginBottom: 10 }}
                    message={runtimeEvidence.rag?.reason || "RAG 检索状态"}
                    description={runtimeEvidence.project ? `项目 ${runtimeEvidence.project.name}，绑定知识 ${runtimeEvidence.project.boundKnowledgeDocuments} 份。` : undefined}
                  />
                  <List size="small" locale={{ emptyText: "没有可展示的 RAG 命中" }} dataSource={runtimeEvidence.knowledgeEvidence} renderItem={(item) => <List.Item>
                    <Space direction="vertical" size={2} style={{ minWidth: 0 }}>
                      <Space wrap>
                        {item.ref && <Text strong>[{item.ref}]</Text>}
                        <span className="soft-badge soft-badge--accent">{item.filename}</span>
                        {item.pool && <Tag>{item.pool === "historical_defect" ? "历史缺陷" : "常规知识"}</Tag>}
                        {runtimeEvidence.rag?.citedChunkIds?.includes(item.chunkId) && <Tag color="blue">已引用</Tag>}
                        <Text type="secondary">得分 {item.score.toFixed(4)}</Text>
                        <Text code copyable={{ text: item.chunkId }}>{item.chunkId.slice(0, 24)}…</Text>
                      </Space>
                      {item.text ? <details><summary>查看冻结原文与内容哈希</summary>
                        <Paragraph style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.text}</Paragraph>
                        <Text code copyable>{item.contentHash}</Text>
                      </details> : <Text type="secondary">{item.textPreview}</Text>}
                    </Space>
                  </List.Item>} />
                </> },
              ]} />
            </Card>
          )}
          {runtimeEvidence === null && <Alert type="info" showIcon message="这份历史报告生成时尚未保存运行证据。" />}

          {reviewAnalysisSections(runtimeEvidence).map(({ heading, items }) => (
            <section key={heading} className="editorial-subsection">
              <Typography.Title level={5}>{heading}</Typography.Title>
              <List size="small" dataSource={items} pagination={items.length > 8 ? { pageSize: 8 } : false} renderItem={(item) => <List.Item>
                <Space direction="vertical" size={2}><Text strong>{item.label}</Text>{item.details.map((detail, index) => <Text key={index}>{detail}</Text>)}</Space>
              </List.Item>} />
            </section>
          ))}

          {!!result.contracts?.length && (
            <section className="editorial-subsection">
              <Typography.Title level={5}>结构化契约</Typography.Title>
              <Collapse ghost items={result.contracts.map((asset) => ({
                key: asset.sourceFileId,
                label: `${asset.filename} · ${asset.entries.length} 项`,
                children: (
                  <List size="small" rowKey="pointer" pagination={{ pageSize: 8 }} dataSource={asset.entries} renderItem={(item) => (
                    <List.Item>
                      <Space wrap>
                        <span className="soft-badge soft-badge--neutral">{contractEntryLabels[item.kind]}</span>
                        <Text strong>{item.name}</Text>
                        <Text code>{item.pointer}</Text>
                        <Popover content={<pre style={{ maxWidth: 540, maxHeight: 400, overflow: "auto" }}>{JSON.stringify(item.value, null, 2)}</pre>}>
                          <Button size="small">查看定义</Button>
                        </Popover>
                      </Space>
                    </List.Item>
                  )} />
                ),
              }))} />
            </section>
          )}

          <section className="editorial-subsection">
            <Typography.Title level={5}>原文引用 <Text type="secondary">{result.sources.length}</Text></Typography.Title>
            {result.sources.length ? (
              <div className="asset-row-list">
                {result.sources.map((source) => (
                  <div className="asset-row" key={source.id} id={`analysis-source-${response.analysisId}-${source.id}`}>
                    <Flex gap={8} wrap align="center" justify="space-between">
                      <Flex gap={8} wrap align="center">
                        <span className="asset-id-chip">{source.id}</span>
                        <Text strong>{source.source_file_name}</Text>
                        <span className="soft-badge soft-badge--neutral">{locatorLabels[source.locator_type]}{source.locator ? ` ${source.locator}` : ""}</span>
                        {source.authority && <span className="soft-badge soft-badge--ok">项目正式依据 · {source.authority.revision}</span>}
                      </Flex>
                      {storedById.has(source.source_file_id) && (
                        <Button
                          type="link"
                          size="small"
                          style={{ paddingInline: 0 }}
                          onClick={() => openSourcePreview(source.source_file_id, source)}
                        >
                          站内预览原文件
                        </Button>
                      )}
                    </Flex>
                    {source.excerpt && <blockquote className="editorial-quote">{source.excerpt}</blockquote>}
                    {source.description && <Paragraph className="asset-row-desc">{source.description}</Paragraph>}
                  </div>
                ))}
              </div>
            ) : <Text type="secondary">暂无原文引用</Text>}
          </section>
        </div>
      </div>

      {/* Apple Frosted-Glass Slide-Over Evidence Inspector Drawer */}
      <Drawer
        title={
          <Flex align="center" gap={8}>
            <FileTextOutlined />
            <span>原文证据速览</span>
            {inspectedSource && <span className="asset-id-chip">{inspectedSource.id}</span>}
          </Flex>
        }
        width="min(460px, 100vw)"
        open={Boolean(inspectedSourceId)}
        onClose={() => setInspectedSourceId(undefined)}
        className="evidence-inspector-drawer"
      >
        {inspectedSource ? (
          <div className="evidence-drawer-body">
            <div className="evidence-drawer-meta">
              <div className="evidence-drawer-file">{inspectedSource.source_file_name}</div>
              <Space size={6} wrap>
                <span className="soft-badge soft-badge--neutral">
                  {locatorLabels[inspectedSource.locator_type]}{inspectedSource.locator ? ` · ${inspectedSource.locator}` : ""}
                </span>
                {inspectedSource.authority && (
                  <span className="soft-badge soft-badge--ok">
                    正式依据 · {inspectedSource.authority.revision}
                  </span>
                )}
              </Space>
            </div>
            {inspectedSource.excerpt && (
              <blockquote className="editorial-quote">{inspectedSource.excerpt}</blockquote>
            )}
            {inspectedSource.description && (
              <Paragraph className="asset-row-desc">{inspectedSource.description}</Paragraph>
            )}
            <Flex gap={10} wrap className="evidence-drawer-actions">
              {inspectedStoredFile && (
                <Button
                  type="primary"
                  size="small"
                  onClick={() => openSourcePreview(inspectedSource.source_file_id, inspectedSource)}
                >
                  站内预览原文件
                </Button>
              )}
              <Button size="small" onClick={() => jumpToSourceList(inspectedSource.id)}>
                在原文列表中查看
              </Button>
            </Flex>
          </div>
        ) : (
          <Text type="secondary">未找到对应原文引用。</Text>
        )}
      </Drawer>

      <SourceFilePreviewModal
        target={previewTarget}
        allSources={result.sources}
        onClose={() => setPreviewTarget(undefined)}
      />
    </div>
  );
}
