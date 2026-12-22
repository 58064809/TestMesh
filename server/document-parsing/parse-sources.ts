import { createHash } from "node:crypto";
import type { DocumentParser } from "./docling.js";
import {
  extensionOf,
  MAX_MULTIMODAL_IMAGES,
  requiresDocumentParser,
  type SourceFile,
  type SourceVisualImage,
} from "../requirement-analysis/sources.js";

const DIRECT_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export async function parseAnalysisSources(
  sources: SourceFile[],
  parser: DocumentParser,
  options: { includeVisualContext?: boolean } = {},
): Promise<SourceFile[]> {
  const includeVisualContext = options.includeVisualContext ?? true;
  const parsedSources = await Promise.all(sources.map(async (source) => {
    if (!requiresDocumentParser(source.name)) {
      return {
        ...source,
        parser: "native-text" as const,
        capability: "paragraph" as const,
        capabilityNote: "纯文本由 TestMesh 加入稳定段落编号；复杂文档统一交给 Docling。",
      };
    }
    const ext = extensionOf(source.name);
    const isPdf = ext === ".pdf";
    const isDirectImage = DIRECT_IMAGE_EXTENSIONS.has(ext);
    const parsed = await parser.parse(
      { filename: source.name, mimeType: source.mimeType, bytes: source.buffer },
      includeVisualContext && isPdf ? { includePageImages: true, imagesScale: 1.5 } : undefined,
    );
    const hasPageProvenance = parsed.elements.every((element) => element.pageNumbers.length > 0);
    const visualImages: SourceVisualImage[] = [];
    if (includeVisualContext && isPdf && parsed.pageImages?.length) {
      for (const page of parsed.pageImages) {
        visualImages.push({
          pageNumber: page.pageNumber,
          dataUri: page.dataUri,
          mimeType: page.mimeType,
          sha256: page.sha256,
        });
      }
    } else if (includeVisualContext && isDirectImage && source.buffer.length > 0) {
      const dataUri = `data:${source.mimeType};base64,${source.buffer.toString("base64")}`;
      visualImages.push({
        dataUri,
        mimeType: source.mimeType,
        sha256: createHash("sha256").update(source.buffer).digest("hex"),
      });
    }
    const visualNote = visualImages.length
      ? `；已附带 ${visualImages.length} 张高清原生视觉图供多模态直读`
      : "";
    return {
      ...source,
      parser: "docling" as const,
      parsed,
      ...(visualImages.length ? { visualImages } : {}),
      capability: isDirectImage ? "image" as const : hasPageProvenance ? "page" as const : "paragraph" as const,
      capabilityNote: isDirectImage
        ? `Docling ${parsed.schemaVersion} 已完成 OCR 解析${visualNote}。`
        : hasPageProvenance
          ? `Docling ${parsed.schemaVersion} 已完成 OCR、表格与版面解析；引用使用原文页码${visualNote}。`
          : `Docling ${parsed.schemaVersion} 已完成结构化解析；该格式未为全部元素提供页码，引用使用稳定元素序号${visualNote}。`,
    };
  }));

  const totalImages = parsedSources.reduce((sum, source) => sum + (source.visualImages?.length ?? 0), 0);
  if (totalImages > MAX_MULTIMODAL_IMAGES) {
    throw new Error(`本次分析包含 ${totalImages} 张含图页/独立图片，超过单次多模态上限（${MAX_MULTIMODAL_IMAGES} 张）。请拆分文档或圈定范围后重试，系统不会静默丢弃视觉内容。`);
  }
  return parsedSources;
}
