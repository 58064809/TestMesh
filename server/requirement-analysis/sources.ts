import { tool } from "@langchain/core/tools";
import path from "node:path";
import { z } from "zod";
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type YAMLMap } from "yaml";
import type { ProjectKnowledgeAuthority } from "../project-config/schema.js";
import type { DoclingParseResult } from "../document-parsing/docling.js";

export const MAX_FILES = 16;
export const MAX_MULTIMODAL_IMAGES = 16;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const PDF_PAGE_LOCATOR_PATTERN = /(?:第\s*)?\d+\s*页|页码\s*(?:第\s*)?\d+(?:\s*页)?|[Pp](?:age)?\.?\s*\d+|^\s*\d+(?:\s*-\s*\d+)?\s*$/;

const TEXT_EXTENSIONS = new Set([".txt", ".md", ".json", ".jsonl", ".xml", ".yaml", ".yml"]);
const DOCUMENT_EXTENSIONS = new Set([
  ".pdf", ".docx", ".odt", ".pptx",
  ".xlsx", ".ods", ".csv", ".html", ".htm",
  ".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp",
]);

export const ACCEPTED_EXTENSIONS = new Set([
  ...TEXT_EXTENSIONS,
  ...DOCUMENT_EXTENSIONS,
]);

export type SourceScope = "attachment" | "knowledge";
export type LocationCapability = "page" | "paragraph" | "image" | "limited";

export interface SourceFile {
  id: string;
  name: string;
  mimeType: string;
  buffer: Buffer;
  scope: SourceScope;
  capability: LocationCapability;
  capabilityNote: string;
  parser?: "native-text" | "docling";
  parsed?: DoclingParseResult;
  visualImages?: SourceVisualImage[];
  origin?: {
    provider: "manual_upload" | "feishu_mcp" | "project_knowledge";
    mode: "live" | "simulated";
    externalId?: string;
    revision?: string;
    sourceUrl?: string;
    materialRole?: string;
    materialPriority?: number;
    authority?: ProjectKnowledgeAuthority;
  };
}

export interface UploadLike {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
}

export type SourceInputContent = { type: "input_text"; text: string };

export type SourceVisualImage = {
  pageNumber?: number;
  dataUri: string;
  mimeType: string;
  sha256: string;
};

export type RequirementSourceContentBlock = { type: "text"; text: string };
export type RequirementMultimodalBlock =
  | { type: "text"; text: string }
  | { type: "image"; url: string; metadata: { detail: "high" } };

export function extensionOf(filename: string): string {
  return path.extname(filename).toLowerCase();
}

export function isAcceptedFilename(filename: string): boolean {
  return ACCEPTED_EXTENSIONS.has(extensionOf(filename));
}

export function normalizeUploadFilename(filename: string): string {
  if (Buffer.byteLength(filename, "utf8") === filename.length || [...filename].some((character) => character.codePointAt(0)! > 0xff)) {
    return filename;
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(filename, "latin1"));
  } catch {
    return filename;
  }
}

function normalizedMime(file: UploadLike): string {
  const ext = extensionOf(file.originalname);
  const byExtension: Record<string, string> = {
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".jsonl": "application/jsonl",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".html": "text/html",
    ".xml": "application/xml",
    ".csv": "text/csv",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".bmp": "image/bmp",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  };

  return byExtension[ext] ?? file.mimetype ?? "application/octet-stream";
}

export function locationCapability(filename: string): {
  capability: LocationCapability;
  note: string;
} {
  const ext = extensionOf(filename);
  if (TEXT_EXTENSIONS.has(ext)) {
    return { capability: "paragraph", note: "纯文本将在发送前加入稳定段落编号。" };
  }
  return {
    capability: "limited",
    note: "等待 Docling 完成 OCR、表格与版面解析后确定引用定位能力。",
  };
}

export function requiresDocumentParser(filename: string): boolean {
  return !TEXT_EXTENSIONS.has(extensionOf(filename));
}

export function createSources(attachments: Array<UploadLike & { origin?: SourceFile["origin"] }>, knowledge: Array<UploadLike & { origin?: SourceFile["origin"] }>): SourceFile[] {
  const scoped = [
    ...attachments.map((file) => ({ file, scope: "attachment" as const, prefix: "ATT" })),
    ...knowledge.map((file) => ({ file, scope: "knowledge" as const, prefix: "KNOW" })),
  ];
  const counters: Record<SourceScope, number> = { attachment: 0, knowledge: 0 };

  return scoped.map(({ file, scope, prefix }) => {
    counters[scope] += 1;
    const name = normalizeUploadFilename(file.originalname);
    const location = locationCapability(name);
    return {
      id: `${prefix}-${counters[scope]}`,
      name,
      mimeType: normalizedMime(file),
      buffer: file.buffer,
      scope,
      capability: location.capability,
      capabilityNote: location.note,
      parser: TEXT_EXTENSIONS.has(extensionOf(name)) ? "native-text" : undefined,
      origin: file.origin ?? { provider: "manual_upload", mode: "live" },
    };
  });
}

export function formatTextWithParagraphs(source: SourceFile): string {
  const paragraphs = nativeTextParagraphs(source);
  return paragraphs
    .map((paragraph, index) => `【${source.id} 段落 ${index + 1}】\n${paragraph.trim()}`)
    .join("\n\n");
}

export function nativeTextParagraphs(source: SourceFile): string[] {
  return nativeFragments(source).map(({ excerpt }) => excerpt);
}

function nativeFragments(source: SourceFile): Array<{ excerpt: string; detail?: string }> {
  const raw = source.buffer.toString("utf8");
  if (/\.(json|ya?ml)$/i.test(source.name) && /(?:^|[\n{,])\s*["']?(?:openapi|swagger)["']?\s*:/m.test(raw)) {
    const fragments = openApiFragments(raw);
    if (fragments.length) return fragments;
  }
  if (extensionOf(source.name) === ".json") {
    const parsed = parseDocument(raw);
    if (!parsed.errors.length && isSeq(parsed.contents) && parsed.contents.items.length) {
      return parsed.contents.items.map((node, index) => {
        if (!node || typeof node !== "object" || !("range" in node) || !Array.isArray(node.range)) throw new Error(`JSON 条目 /${index} 缺少原文定位`);
        return { excerpt: raw.slice(node.range[0], node.range[1]), detail: `/${index}` };
      });
    }
    if (!parsed.errors.length && isMap(parsed.contents)) {
      return parsed.contents.items.flatMap(({ key, value }) => {
        if (!isScalar(key) || !key.range) return [];
        const pointer = `/${String(key.value).replace(/~/g, "~0").replace(/\//g, "~1")}`;
        if (key.value === "tools" && isMap(value) && value.items.length) {
          return value.items.map(({ key: toolKey, value: body }) => {
            if (!isScalar(toolKey) || !toolKey.range || !body || typeof body !== "object" || !("range" in body) || !Array.isArray(body.range)) throw new Error("工具登记缺少原文定位");
            return { excerpt: raw.slice(toolKey.range[0], body.range[1]), detail: pointer + "/" + String(toolKey.value).replace(/~/g, "~0").replace(/\//g, "~1") };
          });
        }
        const nodes = isSeq(value) && value.items.length ? value.items : [null];
        return nodes.flatMap((node, index) => {
          const item = node && typeof node === "object" && "range" in node ? node.range : undefined;
          const end = value && typeof value === "object" && "range" in value && Array.isArray(value.range) ? value.range[1] : key.range![2];
          return [{ excerpt: Array.isArray(item) ? raw.slice(item[0], item[1]) : raw.slice(key.range![0], end), detail: Array.isArray(item) ? `${pointer}/${index}` : pointer }];
        });
      });
    }
  }
  const separator = extensionOf(source.name) === ".jsonl" ? /\r?\n/ : /(?:\r?\n){2,}/;
  return raw.trim().split(separator).map((part) => part.trim()).filter(Boolean).map((excerpt) => ({ excerpt }));
}

function openApiFragments(raw: string) {
  const lineCounter = new LineCounter();
  const document = parseDocument(raw, { lineCounter });
  if (document.errors.length || !isMap(document.contents)) return [];
  const fragments: Array<{ excerpt: string; detail: string }> = [];
  function walk(map: YAMLMap, path: string[]) {
    for (const { key, value } of map.items) {
      if (!isScalar(key) || !key.range) continue;
      const part = String(key.value);
      const next = [...path, part];
      const [root, , schema] = next;
      const split = (root === "paths" && next.length < 3) || (root === "components" && (next.length < 3 || (next[1] === "schemas" && next.length === 3))) ||
        (root === "components" && next[1] === "schemas" && Boolean(schema) && next.length === 4 && part === "properties");
      if (split && isMap(value) && value.items.length) { walk(value, next); continue; }
      const start = key.range[0];
      const end = value && typeof value === "object" && "range" in value && Array.isArray(value.range) ? value.range[1] : key.range[2];
      const excerpt = raw.slice(start, end).trimEnd();
      const firstLine = lineCounter.linePos(start).line;
      const lastLine = lineCounter.linePos(start + excerpt.length - 1).line;
      fragments.push({ excerpt, detail: `${next.join(" → ")} · 第 ${firstLine}${lastLine > firstLine ? `–${lastLine}` : ""} 行` });
    }
  }
  walk(document.contents, []);
  return fragments;
}

export function formattedSourceContent(source: SourceFile): string {
  return sourceSegments(source).map(({ marker, excerpt }) => `【${source.id} ${marker}】\n${excerpt}`).join("\n\n");
}

function sourceSegments(source: SourceFile) {
  if (source.parser !== "docling" || !source.parsed) {
    return nativeFragments(source).map(({ excerpt, detail }, index) => {
      const marker = `段落 ${index + 1}${detail ? ` · ${detail}` : ""}`;
      return { marker, excerpt, locator: marker, locator_type: source.capability };
    });
  }
  return source.parsed.elements.map((element, index) => {
    const withPage = source.capability === "page" && element.pageNumbers.length > 0;
    const pages = element.pageNumbers.join("、");
    const locator = withPage ? `第 ${pages} 页 · ${element.ref}` : `段落 ${index + 1} · ${element.ref}`;
    const marker = withPage ? `页码 ${pages} · ${element.ref} · ${element.kind}` : `${locator} · ${element.kind}`;
    const locator_type: LocationCapability = withPage && element.kind === "picture" ? "image" : source.capability;
    return { marker, excerpt: element.text, locator, locator_type };
  });
}

export function createRequirementEvidenceIndex(sources: SourceFile[]) {
  let number = 0;
  const bySource = new Map([...assertUniqueSources(sources)].map(([id, source]) => [id, sourceSegments(source).map((segment) => ({
    ...segment, number: ++number, source_file_id: id,
  }))]));
  return { bySource, entries: [...bySource.values()].flat() };
}

export function sourceCatalog(sources: SourceFile[]): string {
  return sources
    .map((source) => `- ${source.id} | ${source.name} | 范围=${source.scope} | 角色=${source.origin?.materialRole ?? (source.scope === "attachment" ? "主需求" : "参考附件")}${source.origin?.materialPriority === undefined ? "" : ` | 本次声明优先级=${source.origin.materialPriority}（数值越小越优先）`} | 来源=${source.origin?.provider ?? "manual_upload"}/${source.origin?.mode ?? "live"} | 定位能力=${source.capability} | ${source.capabilityNote}${source.origin?.authority ? ` | 本项目正式依据 ${source.origin.authority.documentKey} ${source.origin.authority.revision} | 生效 ${source.origin.authority.effectiveFrom} | 适用 ${source.origin.authority.scope}` : ""}`)
    .join("\n");
}

export function isRequirementAuthority(source: SourceFile): boolean {
  const role = source.origin?.materialRole;
  return Boolean(source.origin?.authority ||
    (source.scope === "attachment" && (!role || role === "prd")) ||
    (source.origin?.materialPriority !== undefined && (role === "policy" || role === "prd")));
}

export function isTechnicalRequirementSource(source: SourceFile): boolean {
  return source.scope === "attachment" && ["prompt", "runtime_prompt", "openapi", "openapi_contract", "tool_registry"]
    .includes(source.origin?.materialRole ?? "");
}

// Keep preconditions, exceptions and negation in the same sentence. A literal
// substring alone can turn “只有…才允许” or “不得…” into a different rule.
const sourceSentences = new Intl.Segmenter("zh-CN", { granularity: "sentence" });

export function containsCompleteSourceSentence(excerpt: string, quote: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/g, "");
  const needle = normalize(quote);
  if (!needle) return false;
  const segments = [...sourceSentences.segment(excerpt)].map(({ segment }) => normalize(segment)).filter(Boolean);
  for (let start = 0; start < segments.length; start++) {
    let candidate = "";
    for (let end = start; end < segments.length; end++) {
      candidate += segments[end];
      if (candidate === needle) return true;
      if (!needle.startsWith(candidate)) break;
    }
  }
  return false;
}

function assertUniqueSources(sources: SourceFile[]): Map<string, SourceFile> {
  const byId = new Map<string, SourceFile>();
  for (const source of sources) {
    if (byId.has(source.id)) throw new Error(`来源文件 ID 重复：${source.id}`);
    byId.set(source.id, source);
  }
  return byId;
}

export function validateSourceLocator(
  source: SourceFile,
  locatorType: LocationCapability,
  locator: string,
): void {
  if (source.capability === "limited" && locatorType !== "limited") {
    throw new Error(`来源文件 ${source.id} 为定位受限格式，不能使用 ${locatorType}`);
  }
  const isPdfImage = source.capability === "page" && locatorType === "image";
  if (locatorType !== source.capability && !isPdfImage && source.capability !== "limited") {
    throw new Error(`来源文件 ${source.id} 的定位类型 ${locatorType} 与文件定位能力 ${source.capability} 不一致`);
  }
  const hasPage = PDF_PAGE_LOCATOR_PATTERN.test(locator) || /第\s*\d+(?:、\d+)+\s*页/.test(locator);
  if (isPdfImage && !hasPage) {
    throw new Error(`来源文件 ${source.id} 的 Docling 图片定位没有可核对的页码：${locator || "（空）"}`);
  }
  if (source.capability === "page" && locatorType === "page" && !hasPage) {
    throw new Error(`来源文件 ${source.id} 的 Docling 页码定位没有可核对的页码：${locator || "（空）"}`);
  }
}

export function validateSourceQuote(
  source: SourceFile,
  locatorType: LocationCapability,
  locator: string,
  excerpt: string,
  evidence?: ReturnType<typeof createRequirementEvidenceIndex>,
): void {
  validateSourceLocator(source, locatorType, locator);
  if (source.parser === "native-text") {
    const normalizedExcerpt = excerpt.replace(/\s+/g, "").trim();
    const numbered = /^段落\s*(\d+)(?: · .+)?$/.exec(locator);
    const segment = numbered ? (evidence?.bySource.get(source.id) ?? sourceSegments(source))[Number(numbered[1]) - 1] : undefined;
    if (numbered && (!segment || (locator.includes(" · ") && locator !== segment.locator))) throw new Error(`来源 ${source.id} 的段落定位无效：${locator}`);
    const text = segment?.excerpt ?? source.buffer.toString("utf8");
    if (normalizedExcerpt && !text.replace(/\s+/g, "").includes(normalizedExcerpt)) {
      throw new Error(`摘录不是来源 ${source.id} 的逐字原文`);
    }
    return;
  }
  if (source.parser !== "docling" || !source.parsed) return;
  const normalizedExcerpt = excerpt.replace(/\s+/g, "").trim();
  if (!normalizedExcerpt) return;
  const indexMatch = locator.match(/\d+/);
  const index = indexMatch ? Number(indexMatch[0]) : undefined;
  const elementRef = locator.match(/#\/(?:texts|tables|pictures|key_value_items)\/\d+/)?.[0];
  const candidates = elementRef
    ? source.parsed.elements.filter((element) => element.ref === elementRef)
    : locatorType === "paragraph" && index !== undefined
    ? [source.parsed.elements[index - 1]].filter(Boolean)
    : index !== undefined
      ? source.parsed.elements.filter((element) => element.pageNumbers.includes(index))
      : source.parsed.elements;
  if (candidates.length === 0) {
    throw new Error(`来源 ${source.id} 的定位在 Docling 结果中不存在：${locator}`);
  }
  const hasExplicitPageLocator = source.capability === "page" && PDF_PAGE_LOCATOR_PATTERN.test(locator);
  if (elementRef && hasExplicitPageLocator && (locatorType === "page" || locatorType === "image") && index !== undefined && !candidates[0].pageNumbers.includes(index)) {
    throw new Error(`来源 ${source.id} 的元素 ${elementRef} 不属于 ${locator} 声明的页码`);
  }
  if (!candidates.some((element) => element.text.replace(/\s+/g, "").includes(normalizedExcerpt))) {
    throw new Error(`摘录不是来源 ${source.id} 在 ${locator} 下单个 Docling 元素的逐字原文`);
  }
}

export function buildSourceInput(message: string, sources: SourceFile[]): SourceInputContent[] {
  assertUniqueSources(sources);
  const content: SourceInputContent[] = [{
    type: "input_text",
    text: [`固定分析任务：${message}`, "", "来源目录：", sourceCatalog(sources)].join("\n"),
  }];

  for (const source of sources) {
    if (requiresDocumentParser(source.name) && source.parser !== "docling") {
      throw new Error(`来源 ${source.id} 尚未经过 Docling 解析`);
    }
    content.push({
      type: "input_text",
      text: `以下是来源 ${source.id}（${source.name}）的结构化正文：\n\n${formattedSourceContent(source)}`,
    });
  }
  return content;
}

export function buildRequirementSourceContent(
  message: string,
  sources: SourceFile[],
  options: { includeContent?: boolean; completeEvidenceIndexProvided?: boolean; indexedEvidenceViaTools?: boolean; evidenceIndex?: ReturnType<typeof createRequirementEvidenceIndex> } = {},
): RequirementSourceContentBlock[] {
  assertUniqueSources(sources);
  const blocks: RequirementSourceContentBlock[] = [{
    type: "text",
    text: [`固定分析任务：${message}`, "", "来源目录：", sourceCatalog(sources)].join("\n"),
  }];
  if (options.includeContent === false) {
    blocks.push({
      type: "text",
      text: options.completeEvidenceIndexProvided
        ? "正文不在此处重复注入；下方将提供覆盖全部原文的确定性证据索引。证据索引中的 excerpt 即逐字原文，必须按其 source ID 引用并全文回查。"
        : options.indexedEvidenceViaTools
          ? "正文未直接注入。开始分析前，对来源目录中的每个 source_file_id 调用 read_source。source_refs 填正文标记【证据 N | 文件与位置】中的整数 N。"
        : "正文未直接注入上下文。开始分析前必须对来源目录中的每个 source_file_id 调用 read_source。纯文本标记【ATT-1 段落 12】应输出 source_file_id=ATT-1、locator_type=paragraph、locator=段落 12；小节标题写在 description，不写进 locator。需要确认定位规则时调用 locate_source，并对最终引用调用 validate_reference。",
    });
    return blocks;
  }
  for (const source of sources) {
    if (requiresDocumentParser(source.name) && source.parser !== "docling") {
      throw new Error(`来源 ${source.id} 尚未经过 Docling 解析`);
    }
    blocks.push({
      type: "text",
      text: `以下是来源 ${source.id}（${source.name}）的结构化正文：\n\n${options.evidenceIndex ? formattedIndexedSource(source, options.evidenceIndex) : formattedSourceContent(source)}`,
    });
  }
  return blocks;
}

function formattedIndexedSource(source: SourceFile, evidence: ReturnType<typeof createRequirementEvidenceIndex>) {
  return (evidence.bySource.get(source.id) ?? []).map(({ number, locator, excerpt }) => `[E${number}] (${source.id} · ${locator})\n${excerpt}`).join("\n\n");
}

export function buildMultimodalRequirementContent(
  message: string,
  sources: SourceFile[],
  evidence: ReturnType<typeof createRequirementEvidenceIndex>,
  options: { includeImages?: boolean; extraText?: string } = {},
): {
  contentBlocks: RequirementMultimodalBlock[];
  imageEvidenceNumbers: number[];
  attachedImages: Array<{ sourceFileId: string; pageNumber?: number; sha256: string; evidenceNumbers: number[] }>;
} {
  assertUniqueSources(sources);
  const includeImages = options.includeImages ?? true;
  const contentBlocks: RequirementMultimodalBlock[] = [{
    type: "text",
    text: [`固定分析任务：${message}`, "", "来源目录：", sourceCatalog(sources)].join("\n"),
  }];
  const imageEvidenceNumbers = new Set<number>();
  const attachedImages: Array<{ sourceFileId: string; pageNumber?: number; sha256: string; evidenceNumbers: number[] }> = [];

  for (const source of sources) {
    if (requiresDocumentParser(source.name) && source.parser !== "docling") {
      throw new Error(`来源 ${source.id} 尚未经过 Docling 解析`);
    }
    const entries = evidence.bySource.get(source.id) ?? [];
    for (const entry of entries) {
      if (entry.locator_type === "image") imageEvidenceNumbers.add(entry.number);
    }
    const pageImageMap = new Map<number, SourceVisualImage>();
    let standaloneImage: SourceVisualImage | undefined;
    for (const image of source.visualImages ?? []) {
      if (image.pageNumber !== undefined) pageImageMap.set(image.pageNumber, image);
      else standaloneImage = image;
    }

    if (includeImages && source.parser === "docling" && pageImageMap.size > 0) {
      const byPage = new Map<number, typeof entries>();
      const docElements = source.parsed?.elements ?? [];
      for (const [idx, entry] of entries.entries()) {
        const elementPages = docElements[idx]?.pageNumbers ?? [];
        const match = /第\s*(\d+)/.exec(entry.locator);
        const pageNo = elementPages[0] ?? (match ? Number(match[1]) : 0);
        byPage.set(pageNo, [...(byPage.get(pageNo) ?? []), entry]);
      }
      const allPages = [...new Set([...byPage.keys(), ...pageImageMap.keys()])].sort((a, b) => a - b);
      contentBlocks.push({ type: "text", text: `以下是来源 ${source.id}（${source.name}）的带编号正文与含图页面原图：` });
      for (const pageNo of allPages) {
        const pageEntries = byPage.get(pageNo) ?? [];
        const textChunk = pageEntries
          .map(({ number, locator, excerpt }) => `[E${number}] (${source.id} · ${locator})\n${excerpt}`)
          .join("\n\n");
        const pageImage = pageImageMap.get(pageNo);
        if (pageImage) {
          const elementPicRefs = entries
            .filter((entry, idx) => (docElements[idx]?.kind === "picture" || entry.locator_type === "image")
              && (docElements[idx]?.pageNumbers.includes(pageNo) || new RegExp(`第\\s*${pageNo}\\s*页`).test(entry.locator)))
            .map((entry) => entry.number);
          const fallbackRefs = pageEntries.length ? [pageEntries[0].number] : entries.length ? [entries[0].number] : [];
          const anchorNums = elementPicRefs.length ? elementPicRefs : fallbackRefs;
          for (const n of anchorNums) imageEvidenceNumbers.add(n);
          attachedImages.push({ sourceFileId: source.id, pageNumber: pageNo, sha256: pageImage.sha256, evidenceNumbers: anchorNums });
          const headerText = textChunk ? `${textChunk}\n\n` : "";
          contentBlocks.push({
            type: "text",
            text: `${headerText}【第 ${pageNo} 页原生视觉原图 · 对应图元证据 ${anchorNums.map((n) => `[E${n}]`).join("、")} — 请直接审阅下方图像里的流程图、状态图、原型界面与标注文字，引用图内信息时标注上述 [E#]】`,
          });
          contentBlocks.push({ type: "image", url: pageImage.dataUri, metadata: { detail: "high" } });
        } else if (textChunk) {
          contentBlocks.push({ type: "text", text: textChunk });
        }
      }
      continue;
    }

    const formatted = formattedIndexedSource(source, evidence);
    if (includeImages && standaloneImage) {
      const anchorNums = entries.map((entry) => entry.number);
      for (const n of anchorNums) imageEvidenceNumbers.add(n);
      attachedImages.push({ sourceFileId: source.id, sha256: standaloneImage.sha256, evidenceNumbers: anchorNums });
      contentBlocks.push({
        type: "text",
        text: `以下是来源 ${source.id}（${source.name}）的 OCR 文本与原始图片（引用图内视觉内容时标注 ${anchorNums.slice(0, 3).map((n) => `[E${n}]`).join("、")}）：\n\n${formatted}`,
      });
      contentBlocks.push({ type: "image", url: standaloneImage.dataUri, metadata: { detail: "high" } });
    } else {
      contentBlocks.push({
        type: "text",
        text: `以下是来源 ${source.id}（${source.name}）的带编号正文：\n\n${formatted}`,
      });
    }
  }

  if (includeImages) {
    const expectedImages = sources.reduce((sum, source) => sum + (source.visualImages?.length ?? 0), 0);
    if (attachedImages.length !== expectedImages) {
      throw new Error(`多模态图像装配不一致：预期附带 ${expectedImages} 张原图，实际附带 ${attachedImages.length} 张，已停止以避免静默丢图`);
    }
  }
  if (options.extraText) contentBlocks.push({ type: "text", text: options.extraText });
  return {
    contentBlocks,
    imageEvidenceNumbers: [...imageEvidenceNumbers].sort((a, b) => a - b),
    attachedImages,
  };
}

export function createRequirementSourceTools(sources: SourceFile[], evidence?: ReturnType<typeof createRequirementEvidenceIndex>) {
  const byId = assertUniqueSources(sources);
  const sourceIdSchema = z.object({ source_file_id: z.string().min(1) });

  const readSource = tool(({ source_file_id }) => {
    const source = byId.get(source_file_id);
    if (!source) throw new Error(`当前任务不存在来源文件：${source_file_id}`);
    return JSON.stringify({
      source_file_id: source.id,
      filename: source.name,
      mime_type: source.mimeType,
      scope: source.scope,
      capability: source.capability,
      parser: source.parser ?? "unparsed",
      content: evidence
        ? formattedIndexedSource(source, evidence)
        : formattedSourceContent(source),
      multimodal_context: false,
      note: source.capabilityNote,
      authority: source.origin?.authority,
    });
  }, {
    name: "read_source",
    description: "读取当前需求分析任务中的一个来源。复杂文档返回 Docling 解析后的带页码或元素序号正文，不返回原始字节。",
    schema: sourceIdSchema,
  });

  const locateSource = tool(({ source_file_id }) => {
    const source = byId.get(source_file_id);
    if (!source) throw new Error(`当前任务不存在来源文件：${source_file_id}`);
    return JSON.stringify({
      source_file_id: source.id,
      locator_type: source.capability,
      locator_rule: source.capabilityNote,
      page_image_allowed: source.capability === "page",
    });
  }, {
    name: "locate_source",
    description: "查询来源支持的页码、段落、图片或定位受限规则。",
    schema: sourceIdSchema,
  });

  const validateReference = tool(({ source_file_id, locator_type, locator }) => {
    const source = byId.get(source_file_id);
    if (!source) throw new Error(`当前任务不存在来源文件：${source_file_id}`);
    validateSourceLocator(source, locator_type, locator);
    if (source.parser === "native-text" && locator_type === "paragraph") {
      const number = Number(/^段落 ([1-9][0-9]*)(?: · .+)?$/.exec(locator)?.[1]);
      const segment = (evidence?.bySource.get(source.id) ?? sourceSegments(source))[number - 1];
      if (!segment || (locator.includes(" · ") && segment.locator !== locator)) {
        throw new Error(`引用定位无效：请从 read_source 复制实际的“段落 N”，收到“${locator}”`);
      }
    }
    return JSON.stringify({ valid: true, source_file_id, locator_type, locator });
  }, {
    name: "validate_reference",
    description: "校验来源文件、定位类型与定位值是否可核对。",
    schema: z.object({
      source_file_id: z.string().min(1),
      locator_type: z.enum(["page", "paragraph", "image", "limited"]),
      locator: z.string(),
    }),
  });

  return [readSource, locateSource, validateReference];
}
