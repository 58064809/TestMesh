import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export interface DecisionMarkdownSourceMeta {
  source_file_name: string;
  locator: string;
  excerpt?: string;
}

function linkifySourceCitations(
  markdown: string,
  sourceAnchorPrefix?: string,
  sourceById?: ReadonlyMap<string, DecisionMarkdownSourceMeta>,
): string {
  if (!sourceAnchorPrefix) return markdown;
  // Preserve fenced code blocks and inline code spans untouched.
  const segments = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments.map((segment, index) => {
    if (index % 2 === 1) return segment;
    return segment.replace(/\[(SRC-\d+)\](?!\()/g, (full, id: string) => {
      if (sourceById && !sourceById.has(id)) return full;
      return `[${id}](#${sourceAnchorPrefix}${id})`;
    });
  }).join("");
}

export default function DecisionMarkdown({
  value,
  compact = false,
  sourceAnchorPrefix,
  sourceById,
  onSourceClick,
}: {
  value: string;
  compact?: boolean;
  sourceAnchorPrefix?: string;
  sourceById?: ReadonlyMap<string, DecisionMarkdownSourceMeta>;
  onSourceClick?: (sourceId: string) => void;
}) {
  const rendered = linkifySourceCitations(value, sourceAnchorPrefix, sourceById);
  return <div className={`decision-markdown${compact ? " decision-markdown-compact" : ""}`}>
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        table: ({ children, ...props }) => <div className="decision-markdown-table-wrap"><table {...props}>{children}</table></div>,
        a: ({ href, children, ...props }) => {
          if (sourceAnchorPrefix && href?.startsWith(`#${sourceAnchorPrefix}`)) {
            const sourceId = href.slice(sourceAnchorPrefix.length + 1);
            const source = sourceById?.get(sourceId);
            const title = source ? `${source.source_file_name} · ${source.locator}${source.excerpt ? ` · ${source.excerpt.slice(0, 80)}` : ""}` : sourceId;
            return (
              <a
                {...props}
                href={href}
                title={title}
                className="decision-src-link"
                onClick={onSourceClick ? (event) => {
                  if (!event.metaKey && !event.ctrlKey && !event.shiftKey) {
                    event.preventDefault();
                    onSourceClick(sourceId);
                  }
                } : undefined}
              >
                {children}
              </a>
            );
          }
          return <a {...props} href={href}>{children}</a>;
        },
      }}
    >{rendered}</ReactMarkdown>
  </div>;
}
