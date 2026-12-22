import type { AnalysisSource } from "./types";

export type LineAnchorRange = {
  startLine: number; // 1-based inclusive
  endLine: number; // 1-based inclusive
  strategy: "line_locator" | "excerpt" | "json_pointer" | "heading";
};

export function normalizeAnchorText(value: string): string {
  return value
    .replace(/[`*_~#>|[\]]/g, " ")
    .replace(/[^\p{L}\p{N}./:_-]+/gu, "")
    .toLowerCase();
}

function parseExplicitLineRange(locator: string, totalLines: number): { startLine: number; endLine: number } | undefined {
  const patterns = [
    /\bL?(\d{1,6})\s*[-–~]\s*L?(\d{1,6})\b/i,
    /第\s*(\d{1,6})\s*[-–~至到]\s*(\d{1,6})\s*行/,
    /第\s*(\d{1,6})\s*行/,
    /\b(?:line|lines|L)\s*[:#]?\s*(\d{1,6})\b/i,
  ];
  for (const pattern of patterns) {
    const match = locator.match(pattern);
    if (!match) continue;
    const rawStart = Number(match[1]);
    const rawEnd = match[2] ? Number(match[2]) : rawStart;
    if (!Number.isInteger(rawStart) || rawStart < 1 || rawStart > totalLines) continue;
    const startLine = Math.max(1, Math.min(rawStart, totalLines));
    const endLine = Math.max(startLine, Math.min(Number.isInteger(rawEnd) ? rawEnd : startLine, totalLines));
    return { startLine, endLine };
  }
  return undefined;
}

function buildSearchClauses(excerpt: string): string[] {
  const cleaned = excerpt.trim();
  if (!cleaned) return [];
  const rawParts = cleaned
    .split(/[\r\n。；;！？!?]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 6);
  const candidates: string[] = [cleaned];
  if (cleaned.length > 60) candidates.push(cleaned.slice(0, 60));
  if (cleaned.length > 32) candidates.push(cleaned.slice(0, 32));
  const sortedParts = [...rawParts].sort((a, b) => b.length - a.length);
  for (const part of sortedParts.slice(0, 4)) {
    candidates.push(part);
    if (part.length > 36) candidates.push(part.slice(0, 36));
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of candidates) {
    const norm = normalizeAnchorText(item);
    if (norm.length >= 6 && !seen.has(norm)) {
      seen.add(norm);
      normalized.push(norm);
    }
  }
  return normalized;
}

function findNormalizedSpanInLines(lines: string[], needle: string): { startLine: number; endLine: number } | undefined {
  if (!needle) return undefined;
  let joined = "";
  const lineStarts: number[] = [];
  const lineEnds: number[] = [];
  for (const line of lines) {
    lineStarts.push(joined.length);
    joined += normalizeAnchorText(line);
    lineEnds.push(joined.length);
  }
  const idx = joined.indexOf(needle);
  if (idx < 0) return undefined;
  const endIdx = idx + needle.length;
  let startLine = 1;
  let endLine = 1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lineEnds[i] > idx) {
      startLine = i + 1;
      break;
    }
  }
  for (let i = startLine - 1; i < lines.length; i += 1) {
    endLine = i + 1;
    if (lineEnds[i] >= endIdx) break;
  }
  return { startLine, endLine };
}

function parseJsonPointerTokens(locator: string): string[] {
  const trimmed = locator.trim();
  if (!trimmed.startsWith("/")) return [];
  return trimmed
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
    .filter((segment) => segment.length >= 2 && !["paths", "properties", "components", "schemas", "items", "responses"].includes(segment.toLowerCase()));
}

export function findLineAnchorRange(text: string, source?: AnalysisSource): LineAnchorRange | undefined {
  if (!text || !source) return undefined;
  const lines = text.split(/\r?\n/);
  if (!lines.length) return undefined;

  // 1. Explicit line locator (e.g. L12-L20, line 12, 第12-18行)
  if (/(?:^|\s)L\d+|\bline\s+\d+|第\s*\d+.*行/i.test(source.locator)) {
    const explicit = parseExplicitLineRange(source.locator, lines.length);
    if (explicit) return { ...explicit, strategy: "line_locator" };
  }

  // 2. Normalized excerpt match (full excerpt -> prefixes -> longest clauses)
  const clauses = buildSearchClauses(source.excerpt || source.description || "");
  for (const clause of clauses) {
    const found = findNormalizedSpanInLines(lines, clause);
    if (found) return { ...found, strategy: "excerpt" };
  }

  // 3. JSON Pointer / OpenAPI path tokens
  const pointerTokens = parseJsonPointerTokens(source.locator);
  if (pointerTokens.length > 0) {
    const ordered = [...pointerTokens].sort((a, b) => b.length - a.length);
    for (const token of ordered) {
      const found = findNormalizedSpanInLines(lines, normalizeAnchorText(token));
      if (found) return { ...found, strategy: "json_pointer" };
    }
  }

  // 4. Section heading / locator phrase fallback
  const locatorClean = source.locator
    .replace(/^[§#\s]+/, "")
    .split(/[>/|·]/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 3)
    .reverse();
  for (const heading of locatorClean) {
    const normHeading = normalizeAnchorText(heading);
    if (normHeading.length < 3) continue;
    const lineIdx = lines.findIndex((line) => normalizeAnchorText(line).includes(normHeading));
    if (lineIdx >= 0) {
      return { startLine: lineIdx + 1, endLine: lineIdx + 1, strategy: "heading" };
    }
  }

  return undefined;
}
