import path from "node:path";
import type { DocumentParser } from "./docling.js";

const NATIVE_TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".jsonl", ".xml", ".yaml", ".yml", ".csv"]);

export async function readSourceMarkdown(input: {
  filename: string;
  bytes: Buffer;
  parser: DocumentParser;
  mimeType: string;
}): Promise<string> {
  if (NATIVE_TEXT_EXTENSIONS.has(path.extname(input.filename).toLowerCase())) {
    return input.bytes.toString("utf8");
  }
  const parsed = await input.parser.parse({
    filename: input.filename,
    mimeType: input.mimeType,
    bytes: input.bytes,
  });
  return parsed.markdown;
}
