import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAnalysisSources } from "../server/document-parsing/parse-sources.js";
import { chunkStructuredKnowledge } from "../server/knowledge/service.js";
import { parseOpenApi } from "../server/openapi.js";
import { createSources, formattedSourceContent, isAcceptedFilename } from "../server/requirement-analysis/sources.js";

const filename = "examples/ai-application/smart-shopping.openapi.json";

describe("JSON contract knowledge", () => {
  it("preserves a valid OpenAPI source and makes it indexable as text", async () => {
    const bytes = readFileSync(filename);
    const contract = parseOpenApi(bytes.toString("utf8"));
    const chunks = await chunkStructuredKnowledge({ filename, bytes });
    expect(contract.operations.map((item) => item.operationId)).toContain("invokeSmartShoppingSimulation");
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.some((item) => item.text.includes("invokeSmartShoppingSimulation"))).toBe(true);
    expect(chunks.every((item) => item.metadata.source_format === "json")).toBe(true);
  });

  it("rejects malformed JSON instead of sending it to Docling", async () => {
    await expect(chunkStructuredKnowledge({ filename: "broken.json", bytes: Buffer.from("{invalid") })).rejects.toThrow("JSON 知识文件无效");
  });
});

describe("original YAML contract", () => {
  const text = `# Interface contract
openapi: 3.1.0
info: {title: Sample, version: '1.0'}
paths:
  /records:
    get:
      operationId: listRecords
      responses:
        '200': {description: OK}`;
  const bytes = Buffer.from(text);

  it.each(["openapi.yaml", "openapi.YML"])("accepts and preserves %s for review and indexing", async (filename) => {
    expect(isAcceptedFilename(filename)).toBe(true);
    const files = createSources([], [{ originalname: filename, mimetype: "application/octet-stream", buffer: bytes }]);
    const [source] = await parseAnalysisSources(files, { parse: async () => { throw new Error("YAML must not be sent to Docling"); } });
    expect(source).toMatchObject({ name: filename, parser: "native-text", capability: "paragraph", mimeType: "application/yaml", buffer: bytes });
    expect(formattedSourceContent(source)).toContain("paths → /records → get · 第");
    expect(formattedSourceContent(source)).toContain("operationId: listRecords");
    expect(parseOpenApi(text).operations[0].operationId).toBe("listRecords");
    expect(await chunkStructuredKnowledge({ filename, bytes })).toMatchObject([
      { rawText: text, metadata: { filename, source_format: "yaml" } },
    ]);
  });

  it("reports YAML syntax errors during indexing", async () => {
    await expect(chunkStructuredKnowledge({ filename: "broken.yml", bytes: Buffer.from("paths: [") })).rejects.toThrow("YAML 知识文件无效");
  });
});

describe("original JSONL samples", () => {
  const filename = "dialogue_samples.jsonl";
  const lines = ['{"id":"case-a","message":"查预约"}', '{"id":"case-b","message":"转人工"}'];
  const bytes = Buffer.from(`${lines.join("\r\n")}\r\n`);

  it("accepts the original format and gives each sample an evidence locator", async () => {
    expect(isAcceptedFilename(filename)).toBe(true);
    const files = createSources([], [{ originalname: filename, mimetype: "application/octet-stream", buffer: bytes }]);
    const [source] = await parseAnalysisSources(files, { parse: async () => { throw new Error("JSONL must not be sent to Docling"); } });
    expect(source).toMatchObject({ name: filename, parser: "native-text", buffer: bytes });
    const content = formattedSourceContent(source);
    expect(content).toContain(`【KNOW-1 段落 1】\n${lines[0]}`);
    expect(content).toContain(`【KNOW-1 段落 2】\n${lines[1]}`);
    expect(await chunkStructuredKnowledge({ filename, bytes })).toMatchObject([{ metadata: { filename, source_format: "jsonl" } }]);
  });

  it("reports a malformed JSONL record with its line number during indexing", async () => {
    await expect(chunkStructuredKnowledge({ filename, bytes: Buffer.from(`${lines[0]}\n{bad`) })).rejects.toThrow("第 2 行");
  });
});
