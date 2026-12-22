import { describe, expect, it } from "vitest";
import {
  buildRequirementSourceContent,
  createRequirementEvidenceIndex,
  createRequirementSourceTools,
  createSources,
  validateSourceQuote,
} from "../server/requirement-analysis/sources.js";
import { parseAnalysisSources } from "../server/document-parsing/parse-sources.js";
import type { DocumentParser } from "../server/document-parsing/docling.js";

const sourceParser: DocumentParser = {
  async parse(input) {
    return {
      parser: "docling", markdown: "", schemaVersion: "1.9.0", processingTimeSeconds: 0,
      elements: [{
        ref: input.filename.endsWith(".pdf") ? "#/pictures/0" : "#/texts/0",
        kind: input.filename.endsWith(".pdf") ? "picture" : "text",
        text: input.filename.endsWith(".pdf") ? "状态迁移图" : "图片 OCR 文本",
        pageNumbers: [2],
      }],
    };
  },
};

const sources = await parseAnalysisSources(createSources([
  { originalname: "prd.md", mimetype: "text/markdown", buffer: Buffer.from("第一段\n\n第二段") },
  { originalname: "flow.png", mimetype: "image/png", buffer: Buffer.from("image-bytes") },
  { originalname: "state.pdf", mimetype: "application/pdf", buffer: Buffer.from("pdf-bytes") },
], []), sourceParser);

describe("RA01 controlled requirement source reader", () => {
  it("locates top-level JSON array records and dictionary tools in their original bytes", () => {
    const files = createSources([
      { originalname: "rows.json", mimetype: "application/json", buffer: Buffer.from('[{"id":1},{"id":2}]') },
      { originalname: "registry.json", mimetype: "application/json", buffer: Buffer.from('{"tools":{"a/b":{"required":true},"x":{"required":false}}}') },
    ], []);
    const evidence = createRequirementEvidenceIndex(files);
    expect(evidence.entries.map(({ locator }) => locator)).toEqual(["段落 1 · /0", "段落 2 · /1", "段落 1 · /tools/a~1b", "段落 2 · /tools/x"]);
    for (const item of evidence.entries) {
      const file = files.find((candidate) => candidate.id === item.source_file_id)!;
      expect(file.buffer.toString("utf8")).toContain(item.excerpt);
      expect(() => validateSourceQuote(file, "paragraph", item.locator, item.excerpt, evidence)).not.toThrow();
    }
    expect(() => validateSourceQuote(files[0], "paragraph", "段落 1 · /0", '{"id":2}', evidence)).toThrow("逐字原文");
  });
  it("builds one scoped Docling context with stable source markers", () => {
    const blocks = buildRequirementSourceContent("分析完整需求", sources);
    expect(blocks[0]).toMatchObject({ type: "text" });
    expect(JSON.stringify(blocks)).toContain("ATT-1");
    expect(JSON.stringify(blocks)).toContain("【ATT-1 段落 2】");
    expect(JSON.stringify(blocks)).toContain("图片 OCR 文本");
    expect(JSON.stringify(blocks)).toContain("状态迁移图");
    expect(JSON.stringify(blocks)).not.toContain(Buffer.from("image-bytes").toString("base64"));
  });

  it("exposes only read, locate and reference validation tools without returning binary bytes", async () => {
    const tools = createRequirementSourceTools(sources);
    expect(tools.map((item) => item.name)).toEqual([
      "read_source",
      "locate_source",
      "validate_reference",
    ]);

    const readSource = tools.find((item) => item.name === "read_source");
    const textResult = String(await readSource?.invoke({ source_file_id: "ATT-1" }));
    const imageResult = String(await readSource?.invoke({ source_file_id: "ATT-2" }));
    expect(textResult).toContain("【ATT-1 段落 1】");
    expect(imageResult).toContain('"parser":"docling"');
    expect(imageResult).toContain('"multimodal_context":false');
    expect(imageResult).not.toContain(Buffer.from("image-bytes").toString("base64"));
  });

  it("validates PDF image pages and rejects unknown or unverifiable locators", async () => {
    const validate = createRequirementSourceTools(sources)
      .find((item) => item.name === "validate_reference");
    await expect(validate?.invoke({
      source_file_id: "ATT-3",
      locator_type: "image",
      locator: "第 2 页流程图",
    })).resolves.toContain('"valid":true');
    await expect(validate?.invoke({
      source_file_id: "ATT-3",
      locator_type: "image",
      locator: "流程图",
    })).rejects.toThrow("Docling 图片定位没有可核对的页码");
    await expect(validate?.invoke({
      source_file_id: "NOT-FOUND",
      locator_type: "page",
      locator: "第 1 页",
    })).rejects.toThrow("当前任务不存在来源文件");
  });

  it("accepts only verbatim Docling excerpts at the declared page", async () => {
    expect(() => validateSourceQuote(sources[2], "page", "第 2 页", "状态迁移图")).not.toThrow();
    expect(() => validateSourceQuote(sources[2], "page", "第 2 页", "这是模型改写后的内容")).toThrow("逐字原文");
  });

  it("assigns distinct evidence numbers across files and validates page and unpaginated element locations", async () => {
    const pageless = { ...sources[1], capability: "paragraph" as const, parsed: {
      ...sources[1].parsed!, elements: [{ ...sources[1].parsed!.elements[0], pageNumbers: [] }],
    } };
    const inputs = [sources[0], pageless, sources[2]];
    const evidence = createRequirementEvidenceIndex(inputs);
    expect(evidence.entries.map((item) => [item.number, item.source_file_id, item.locator_type])).toEqual([
      [1, "ATT-1", "paragraph"], [2, "ATT-1", "paragraph"], [3, "ATT-2", "paragraph"], [4, "ATT-3", "image"],
    ]);
    for (const entry of evidence.entries) {
      const file = inputs.find((source) => source.id === entry.source_file_id)!;
      expect(() => validateSourceQuote(file, entry.locator_type, entry.locator, entry.excerpt)).not.toThrow();
    }
    const readSource = createRequirementSourceTools(inputs, evidence).find((tool) => tool.name === "read_source");
    expect(String(await readSource?.invoke({ source_file_id: "ATT-3" }))).toContain("[E4] (ATT-3 · 第 2 页 · #/pictures/0)");
  });
});
