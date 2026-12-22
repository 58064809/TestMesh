import { AimOutlined, DownloadOutlined, FileTextOutlined } from "@ant-design/icons";
import { Alert, Button, Empty, Flex, Modal, Segmented, Space, Spin, Typography } from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DecisionMarkdown from "./DecisionMarkdown";
import { locatorLabels } from "./analysis-report";
import { findLineAnchorRange, normalizeAnchorText } from "./source-anchor";
import type { AnalysisSource } from "./types";

const { Text, Paragraph } = Typography;

export type SourceFilePreviewTarget = {
  analysisId: string;
  sourceFileId: string;
  filename: string;
  mimeType: string;
  page?: number;
  highlightSource?: AnalysisSource;
};

function classifyPreviewKind(filename: string, mimeType: string): "pdf" | "image" | "markdown" | "text" | "office" {
  const lower = filename.toLowerCase();
  if (mimeType === "application/pdf" || lower.endsWith(".pdf")) return "pdf";
  if (/^image\/(png|jpeg|jpg|webp|gif|bmp)$/i.test(mimeType) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(lower)) return "image";
  if (/\.(md|markdown)$/i.test(lower) || mimeType === "text/markdown") return "markdown";
  if (
    mimeType.startsWith("text/")
    || /^application\/(json|ld\+json|x-ndjson|yaml|x-yaml|xml|javascript)$/i.test(mimeType)
    || /\.(txt|json|jsonl|ya?ml|csv|xml|html?|svg)$/i.test(lower)
  ) {
    return "text";
  }
  return "office";
}

function highlightRenderedMarkdownAnchor(container: HTMLElement, source?: AnalysisSource): boolean {
  container.querySelectorAll(".source-anchor-highlight").forEach((node) => {
    node.classList.remove("source-anchor-highlight");
  });
  if (!source) return false;
  const clauses = [
    source.excerpt,
    ...(source.excerpt || "").split(/[\r\n。；;！？!?]+/).filter((part) => part.trim().length >= 6),
    source.locator.replace(/^[§#\s]+/, ""),
  ]
    .map((item) => normalizeAnchorText(item))
    .filter((item) => item.length >= 4);
  if (!clauses.length) return false;

  const blocks = Array.from(container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,p,li,tr,blockquote,pre"));
  let bestNode: HTMLElement | undefined;
  let bestScore = 0;

  for (const block of blocks) {
    const text = normalizeAnchorText(block.textContent ?? "");
    if (!text) continue;
    for (let i = 0; i < clauses.length; i += 1) {
      const needle = clauses[i];
      const probe = needle.length > 48 ? needle.slice(0, 48) : needle;
      if (text.includes(probe)) {
        // Prefer earlier clauses (full excerpt) and tighter blocks over huge wrapper elements
        const specificity = Math.min(1, probe.length / Math.max(text.length, 1));
        const score = (clauses.length - i) * 10 + specificity * 5;
        if (score > bestScore) {
          bestScore = score;
          bestNode = block;
        }
        break;
      }
    }
  }

  if (!bestNode) return false;
  bestNode.classList.add("source-anchor-highlight");
  bestNode.scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}

export default function SourceFilePreviewModal({
  target,
  allSources,
  onClose,
}: {
  target?: SourceFilePreviewTarget;
  allSources: AnalysisSource[];
  onClose: () => void;
}) {
  const targetKey = target ? `${target.analysisId}:${target.sourceFileId}` : "";
  const [loaded, setLoaded] = useState<{ key: string; content: string; error?: string }>();
  const [viewModeState, setViewModeState] = useState<{ key: string; mode: "rendered" | "raw" }>({ key: "", mode: "rendered" });
  const [markdownAnchorHit, setMarkdownAnchorHit] = useState<{ key: string; found: boolean }>({ key: "", found: false });

  const markdownContainerRef = useRef<HTMLDivElement>(null);
  const anchorLineRef = useRef<HTMLDivElement>(null);
  const officeAnchorRef = useRef<HTMLDivElement>(null);

  const kind = target ? classifyPreviewKind(target.filename, target.mimeType) : "text";
  const needsTextFetch = Boolean(target && (kind === "markdown" || kind === "text"));
  const inlineUrl = target
    ? `/api/analyses/${encodeURIComponent(target.analysisId)}/source-files/${encodeURIComponent(target.sourceFileId)}`
    : "";
  const downloadUrl = inlineUrl ? `${inlineUrl}?download=1` : "";
  const viewMode = viewModeState.key === targetKey ? viewModeState.mode : "rendered";
  const setViewMode = (mode: "rendered" | "raw") => setViewModeState({ key: targetKey, mode });
  const currentLoaded = loaded?.key === targetKey ? loaded : undefined;
  const content = currentLoaded?.content ?? "";
  const error = currentLoaded?.error;
  const loading = needsTextFetch && !currentLoaded;

  const fileExtractedSources = useMemo(
    () => (target ? allSources.filter((item) => item.source_file_id === target.sourceFileId) : []),
    [allSources, target],
  );

  useEffect(() => {
    if (!needsTextFetch || !targetKey || !inlineUrl) return;
    let active = true;
    void fetch(inlineUrl, { credentials: "same-origin" })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`原文加载失败（HTTP ${response.status}）`);
        }
        return response.text();
      })
      .then((text) => {
        if (active) setLoaded({ key: targetKey, content: text });
      })
      .catch((caught) => {
        if (active) setLoaded({ key: targetKey, content: "", error: caught instanceof Error ? caught.message : "原文加载失败" });
      });
    return () => { active = false; };
  }, [needsTextFetch, targetKey, inlineUrl]);

  const formattedText = useMemo(() => {
    if (!target || kind !== "text" || !content) return content;
    if (viewMode === "rendered" && /\.json$/i.test(target.filename) && content.length <= 500_000) {
      try {
        return JSON.stringify(JSON.parse(content), null, 2);
      } catch {
        return content;
      }
    }
    return content;
  }, [target, kind, content, viewMode]);

  const displayLines = useMemo(() => {
    const raw = kind === "markdown" ? content : formattedText;
    return raw ? raw.split(/\r?\n/) : [];
  }, [kind, content, formattedText]);

  const lineAnchor = useMemo(() => {
    const raw = kind === "markdown" ? content : formattedText;
    return findLineAnchorRange(raw, target?.highlightSource);
  }, [kind, content, formattedText, target?.highlightSource]);

  const anchorRenderKey = `${targetKey}:${target?.highlightSource?.id ?? ""}:${viewMode}`;

  const scrollToAnchor = useCallback(() => {
    if (!target?.highlightSource) return;
    if (kind === "markdown" && viewMode === "rendered" && markdownContainerRef.current) {
      const found = highlightRenderedMarkdownAnchor(markdownContainerRef.current, target.highlightSource);
      setMarkdownAnchorHit({ key: anchorRenderKey, found });
      return;
    }
    if ((kind === "text" || (kind === "markdown" && viewMode === "raw")) && anchorLineRef.current) {
      anchorLineRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (kind === "office" && officeAnchorRef.current) {
      officeAnchorRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [target, kind, viewMode, anchorRenderKey]);

  useEffect(() => {
    if (!target?.highlightSource || loading) return;
    const timer = window.setTimeout(() => {
      scrollToAnchor();
    }, 80);
    return () => window.clearTimeout(timer);
  }, [target, loading, viewMode, content, scrollToAnchor]);

  const renderedMarkdownMatched = markdownAnchorHit.key === anchorRenderKey && markdownAnchorHit.found;
  const anchorStatusLabel = target?.highlightSource
    ? kind === "pdf" && target.page
      ? `已定位至第 ${target.page} 页`
      : kind === "markdown" && viewMode === "rendered"
        ? renderedMarkdownMatched
          ? "已高亮定位原文段落"
          : lineAnchor
            ? `原文第 ${lineAnchor.startLine}${lineAnchor.endLine > lineAnchor.startLine ? `-${lineAnchor.endLine}` : ""} 行`
            : undefined
        : lineAnchor
          ? `已定位至第 ${lineAnchor.startLine}${lineAnchor.endLine > lineAnchor.startLine ? `-${lineAnchor.endLine}` : ""} 行`
          : kind === "office" && fileExtractedSources.some((item) => item.id === target.highlightSource?.id)
            ? `已定位至 ${target.highlightSource.id}`
            : undefined
    : undefined;

  return (
    <Modal
      open={Boolean(target)}
      onCancel={onClose}
      footer={null}
      width="min(1040px, calc(100vw - 32px))"
      destroyOnHidden
      title={
        target ? (
          <Flex align="center" justify="space-between" gap={12} wrap style={{ paddingRight: 28 }}>
            <Space size={8} wrap>
              <FileTextOutlined />
              <Text strong>{target.filename}</Text>
              <span className="soft-badge soft-badge--neutral">
                {kind === "pdf" ? "PDF 在线预览" : kind === "image" ? "原图预览" : kind === "markdown" ? "Markdown 站内预览" : kind === "text" ? "文本/契约预览" : "已解析原文视图"}
              </span>
            </Space>
            <Space size={8}>
              {(kind === "markdown" || (kind === "text" && /\.json$/i.test(target.filename))) && (
                <Segmented
                  size="small"
                  value={viewMode}
                  onChange={(value) => setViewMode(value as "rendered" | "raw")}
                  options={[
                    { label: kind === "markdown" ? "排版视图" : "格式化", value: "rendered" },
                    { label: "原始文本", value: "raw" },
                  ]}
                />
              )}
              <Button size="small" icon={<DownloadOutlined />} href={downloadUrl}>
                下载原文件
              </Button>
            </Space>
          </Flex>
        ) : null
      }
    >
      {target && (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          {target.highlightSource && (
            <Alert
              type="info"
              showIcon
              message={
                <Flex justify="space-between" align="center" gap={8} wrap>
                  <Space size={6} wrap>
                    <span className="asset-id-chip">{target.highlightSource.id}</span>
                    <span>
                      定位：{locatorLabels[target.highlightSource.locator_type]}
                      {target.highlightSource.locator ? ` · ${target.highlightSource.locator}` : ""}
                    </span>
                    {anchorStatusLabel && (
                      <span className="soft-badge soft-badge--ok">{anchorStatusLabel}</span>
                    )}
                  </Space>
                  <Space size={6}>
                    {kind === "markdown" && viewMode === "rendered" && !renderedMarkdownMatched && lineAnchor && (
                      <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => setViewMode("raw")}>
                        切到原文第 {lineAnchor.startLine} 行
                      </Button>
                    )}
                    {kind !== "pdf" && kind !== "image" && (
                      <Button size="small" icon={<AimOutlined />} onClick={scrollToAnchor}>
                        回到锚点
                      </Button>
                    )}
                  </Space>
                </Flex>
              }
              description={target.highlightSource.excerpt || target.highlightSource.description}
            />
          )}

          {error && <Alert type="error" showIcon message={error} />}

          {loading ? (
            <Flex justify="center" align="center" style={{ minHeight: 280 }}>
              <Spin tip="正在站内加载原文件内容并定位锚点..." />
            </Flex>
          ) : kind === "pdf" ? (
            <iframe
              key={`${target.sourceFileId}-${target.page ?? 1}`}
              title={`站内预览 ${target.filename}`}
              src={target.page ? `${inlineUrl}#page=${target.page}` : inlineUrl}
              style={{
                width: "100%",
                height: "72vh",
                border: "1px solid var(--tm-border)",
                borderRadius: 8,
                background: "#ffffff",
              }}
            />
          ) : kind === "image" ? (
            <Flex
              justify="center"
              align="center"
              style={{
                maxHeight: "72vh",
                overflow: "auto",
                padding: 16,
                border: "1px solid var(--tm-border)",
                borderRadius: 8,
                background: "var(--tm-surface)",
              }}
            >
              <img
                src={inlineUrl}
                alt={target.filename}
                style={{ maxWidth: "100%", maxHeight: "68vh", objectFit: "contain", borderRadius: 4 }}
              />
            </Flex>
          ) : kind === "markdown" && viewMode === "rendered" ? (
            <div
              ref={markdownContainerRef}
              style={{
                maxHeight: "70vh",
                overflow: "auto",
                padding: "16px 20px",
                border: "1px solid var(--tm-border)",
                borderRadius: 8,
                background: "var(--tm-surface)",
              }}
            >
              <DecisionMarkdown value={content} compact />
            </div>
          ) : kind === "markdown" || kind === "text" ? (
            <div className="source-preview-code">
              {displayLines.map((line, index) => {
                const lineNo = index + 1;
                const isHit = Boolean(lineAnchor && lineNo >= lineAnchor.startLine && lineNo <= lineAnchor.endLine);
                const isFirstHit = Boolean(lineAnchor && lineNo === lineAnchor.startLine);
                return (
                  <div
                    key={lineNo}
                    ref={isFirstHit ? anchorLineRef : undefined}
                    className={`source-preview-line${isHit ? " source-preview-line--anchor" : ""}`}
                  >
                    <span className="source-preview-lineno tabular-nums">{lineNo}</span>
                    <span className="source-preview-text">{line || " "}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <Space direction="vertical" size={10} style={{ width: "100%" }}>
              <Alert
                type="info"
                showIcon
                message="浏览器不支持直接渲染 Office 原文件，以下展示 Docling 已解析的站内原文片段；如需查看原始排版可点击右上角「下载原文件」。"
              />
              {fileExtractedSources.length > 0 ? (
                <div
                  style={{
                    maxHeight: "60vh",
                    overflow: "auto",
                    border: "1px solid var(--tm-border)",
                    borderRadius: 8,
                    padding: 12,
                    background: "var(--tm-surface)",
                  }}
                >
                  <Space direction="vertical" size={10} style={{ width: "100%" }}>
                    {fileExtractedSources.map((src) => {
                      const isTargetSrc = src.id === target.highlightSource?.id;
                      return (
                        <div
                          key={src.id}
                          ref={isTargetSrc ? officeAnchorRef : undefined}
                          className={`asset-row${isTargetSrc ? " source-anchor-highlight" : ""}`}
                        >
                          <Space size={6} wrap>
                            <span className="asset-id-chip">{src.id}</span>
                            <span className="soft-badge soft-badge--neutral">
                              {locatorLabels[src.locator_type]}
                              {src.locator ? ` · ${src.locator}` : ""}
                            </span>
                          </Space>
                          {src.excerpt && <blockquote className="editorial-quote">{src.excerpt}</blockquote>}
                          {src.description && <Paragraph className="asset-row-desc">{src.description}</Paragraph>}
                        </div>
                      );
                    })}
                  </Space>
                </div>
              ) : (
                <Empty description="暂未索引该文件的原文摘录，可点击右上角下载查看" />
              )}
            </Space>
          )}
        </Space>
      )}
    </Modal>
  );
}
