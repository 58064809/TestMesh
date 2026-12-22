import { afterEach, describe, expect, it, vi } from "vitest";
import { DoclingServeClient, type DoclingChunk } from "../server/document-parsing/docling.js";
import { validateKnowledgeChunks } from "../server/knowledge/service.js";

function chunk(text: string, docItems: string[] = []): DoclingChunk {
  return { index: 0, text, rawText: text, headings: [], captions: [], pageNumbers: [], docItems, tokenCount: null, metadata: {} };
}
const table = "| 接口 | QPS |\n| --- | :---: |\n| 订单 | 100 |";

describe("Docling and embedding budgets", () => {
  afterEach(() => vi.unstubAllEnvs());
  const input = { filename: "rules.md", mimeType: "text/markdown", bytes: Buffer.from("test") };
  it.each([[undefined, "1024"], ["2048", "2048"]])("sends the configured hybrid chunk budget %s", async (override, sent) => {
    vi.stubEnv("DOCLING_CHUNKING_MAX_TOKENS", override);
    const client = new DoclingServeClient({ fetchImpl: async (_, options) => {
      expect((options?.body as FormData).get("chunking_max_tokens")).toBe(sent);
      return Response.json({ processing_time: 0.2, chunks: [{ filename: "rules.md", chunk_index: 0, text: table, doc_items: ["#/tables/0"] }] });
    } });
    expect((await client.chunk(input))[0].text).toBe(table);
  });
  it.each(["-1", "0", "1024.5", "NaN", "8192"])("rejects invalid token settings %s before contacting Docling", async (value) => {
    vi.stubEnv("DOCLING_CHUNKING_MAX_TOKENS", value);
    const client = new DoclingServeClient({ fetchImpl: async () => { throw new Error("unexpected request"); } });
    await expect(client.chunk(input)).rejects.toThrow(/DOCLING_CHUNKING_MAX_TOKENS/);
  });
  it("checks actual model tokens when Docling returns null or a small estimate", () => {
    for (const tokenCount of [null, 80]) {
      expect(() => validateKnowledgeChunks([{ ...chunk("测试 ".repeat(8_200)), tokenCount }], "x.md")).toThrow(/Embedding/);
    }
    expect(() => validateKnowledgeChunks([chunk(" abc".repeat(8191))], "x.md")).not.toThrow();
  });
});

describe("knowledge chunk integrity", () => {
  it.each([
    "| 订单 | 100 |",
    "| --- | --- |\n| 订单 | 100 |",
    "| 接口 | QPS |\n| --- | --- |\n| 订单 |",
    `${table}\n正文\n| 孤立 | 200 |`,
    `${table}\n| 产品 | 100 | 额外 |`,
    "截断的表格正文",
  ])("rejects fragmented Docling tables %s", (text) => {
    expect(() => validateKnowledgeChunks([chunk(text, ["#/tables/1"])], "x.md")).toThrow(/表格|表头/);
  });
  it("validates each table while preserving escaped pipes, fenced code, adjacent tables and YAML", () => {
    const text = `${table}\n| 订单\\|查询 | 100 |\n${table}\n\n\`\`\`sh\n| grep note\n\`\`\``;
    expect(() => validateKnowledgeChunks([chunk(text, ["#/tables/1", "#/tables/2"])], "x.md")).not.toThrow();
    expect(() => validateKnowledgeChunks([chunk("text: |\n  | grep shell")], "x.yaml")).not.toThrow();
  });
  it("rejects duplicate indexes that would produce ambiguous evidence IDs", () => {
    expect(() => validateKnowledgeChunks([chunk("one"), chunk("two")], "x.md")).toThrow(/序号/);
  });
});
