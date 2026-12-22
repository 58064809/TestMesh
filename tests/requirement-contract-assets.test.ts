import { describe, expect, it } from "vitest";
import { collectRequirementContracts } from "../server/requirement-analysis/contracts.js";
import { hashEvidenceContent } from "../server/requirement-analysis/retrieval.js";
import { createRequirementEvidenceIndex, createSources } from "../server/requirement-analysis/sources.js";
import { bindV5Projection, extractMarkdownCitations, rewriteMarkdownCitations } from "../server/requirement-analysis/validation.js";

const file = (originalname: string, text: string) => ({ originalname, mimetype: "text/plain", buffer: Buffer.from(text) });

describe("requirement contract and v5 projection regression", () => {
  it("binds nested Markdown schemas to the active tool and direction at the opening fence line", () => {
    const markdown = [
      "# 工具 `query_order`", "## 输入参数", "### JSON Schema", "", "```json",
      '{"type":"object","properties":{"order/id":{"type":["string","null"]}},"required":["order/id"]}', "```",
      "## 返回参数", "### 成功时", "~~~yaml", "oneOf:", "  - $ref: '#/$defs/ok'", "  - type: 'null'", "~~~",
      "## 响应示例", "```yaml", "order: paid", "```",
      "# 其他模型", "## JSON Schema", "```json", '{"type":"object","properties":{"id":{"type":"integer"}}}', "```",
    ].join("\r\n");
    const [asset] = collectRequirementContracts(createSources([], [file("tools.md", markdown)]));
    expect(asset.entries.filter((entry) => entry.kind === "schema").map(({ name, pointer }) => [name, pointer])).toEqual([
      ["query_order 输入", "L5/parameters"],
      ["query_order 输出", "L10/response"],
      ["JSON Schema", "L21/schema"],
    ]);
    expect(asset.entries.find((entry) => entry.name === "order/id")).toMatchObject({
      pointer: "L5/parameters/properties/order~1id", value: { requiredByParent: true },
    });
    expect(asset.entries.filter((entry) => entry.kind === "output_example")).toMatchObject([{ pointer: "L16", value: { order: "paid" } }]);
  });

  it("distinguishes response parameters, explicit examples, malformed schemas and fenced Markdown illustrations", () => {
    const markdown = [
      "---", 'name: "query_order" # 工具标识', "---",
      "## 返回参数 Schema", "```json", '{"type":"object","properties":{"status":{"enum":["OK"]}}}', "```",
      "**输入参数 Schema**", "```json", '{"type":"object","properties":{"id":{"type":"string"}}}', "```",
      "## 请求示例", "```json", '{"type":"object","properties":{"sample":{"type":"string"}}}', "```",
      "## 返回示例", "```json", '[{"status":"OK"}]', "```",
      "## Output schema", "```json", "{", "```",
      "````markdown", "## 伪契约 fake_tool", "```json", '{"$schema":"fake"}', "```", "````",
    ].join("\n");
    const [asset] = collectRequirementContracts(createSources([], [file("SKILL.md", markdown)]));
    expect(asset.entries.filter(({ kind }) => kind === "tool").map(({ name }) => name)).toEqual(["query_order"]);
    expect(asset.entries.filter(({ kind }) => kind === "schema").map(({ pointer }) => pointer)).toEqual(["L5/response", "L9/parameters"]);
    expect(asset.entries.filter(({ kind }) => kind === "output_example")).toMatchObject([{ pointer: "L17", value: [{ status: "OK" }] }]);
    expect(asset.entries.filter(({ kind }) => kind === "review_signal")).toMatchObject([{ pointer: "L21" }]);
  });

  it("locates individual tool and example rows in native JSON using verbatim slices", () => {
    const sources = createSources([file("registry.json", '{"tools":[{"name":"lookup"},{"name":"confirm"}],"examples":[{"patient":"sample"}]}')], []);
    expect(createRequirementEvidenceIndex(sources).entries.map(({ locator, excerpt }) => [locator.split(" · ").at(-1), excerpt])).toEqual([
      ["/tools/0", '{"name":"lookup"}'], ["/tools/1", '{"name":"confirm"}'], ["/examples/0", '{"patient":"sample"}'],
    ]);
  });

  it("keeps OpenAPI field types, conditions and response schemas and tool input and output by pointer", () => {
    const openapi = {
      openapi: "3.1.0",
      info: { title: "Operations", version: "1" },
      paths: { "/items": { get: { operationId: "fetchItems", responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Result" } } } } } } } },
      components: {
        schemas: {
          Result: {
            type: "object",
            additionalProperties: false,
            required: ["count"],
            properties: { count: { type: "integer", minimum: 0 } },
            if: { properties: { status: { const: "done" } } },
            then: { required: ["count"] },
          },
        },
      },
    };
    const registry = {
      tools: [{
        name: "fetch_items",
        parameters: { type: "object", properties: { limit: { type: "integer", maximum: 10 } }, required: ["limit"] },
        returns: { type: "object", properties: { count: { type: "integer" } } },
      }],
    };
    const result = collectRequirementContracts(createSources([], [
      file("openapi.json", JSON.stringify(openapi)),
      file("tool_registry.json", JSON.stringify(registry)),
      file("demo_data.json", '{"items":[]}'),
    ]));
    expect(result.map((item) => item.format)).toEqual(["openapi", "tool_registry"]);
    expect(result[0].entries.find((entry) => entry.pointer === "#/components/schemas/Result")?.value).toEqual(openapi.components.schemas.Result);
    expect(result[0].entries.find((entry) => entry.pointer === "#/components/schemas/Result/properties/count")?.value).toEqual({
      requiredByParent: true,
      schema: { type: "integer", minimum: 0 },
    });
    expect(result[0].entries.some((entry) => entry.pointer === "#/paths/~1items/get")).toBe(true);
    expect(result[1].entries.some((entry) => entry.pointer === "#/tools/0/returns/properties/count")).toBe(true);
  });

  it("surfaces multiple prose-only conditional schemas without flagging one with executable branches", () => {
    const model = {
      type: "object",
      properties: { operation: { enum: ["create", "cancel"] }, result: { type: "string" } },
      description: "create contains result; cancel must not contain result",
    };
    const input = {
      openapi: "3.1.0",
      info: { title: "Contract branches", version: "1" },
      paths: { "/items": { get: { responses: {} } } },
      components: {
        schemas: {
          Draft: model,
          Result: model,
          Enforced: { ...model, if: { properties: { operation: { const: "create" } } }, then: { required: ["result"] } },
        },
      },
    };
    const [asset] = collectRequirementContracts(createSources([], [file("openapi.json", JSON.stringify(input))]));
    expect(asset.entries.filter((item) => item.kind === "review_signal").map((item) => item.pointer)).toEqual([
      "#/components/schemas/Draft/description",
      "#/components/schemas/Result/description",
    ]);
  });

  it("rewrites grouped and ranged [E#] citations to [SRC-#] and flags out-of-range references", () => {
    const extracted = extractMarkdownCitations("依据 [E1, E2] 与 [E3-E5]，越界 [E99]", 10);
    expect(extracted.citedNumbers).toEqual([1, 2, 3, 4, 5]);
    expect(extracted.invalidTokens).toEqual(["[E99]"]);

    const rewritten = rewriteMarkdownCitations("结论见 [E1, E2] 和 [E3-E4]。", 10);
    expect(rewritten.rewritten).toBe("结论见 [SRC-1] [SRC-2] 和 [SRC-3] [SRC-4]。");
  });

  it("preserves contracts, conditional_risk, rag_conflict, and independent rule descriptions in v5 projection", () => {
    const sources = createSources([file("prd.md", "公开查询商品。\n\n操作超时客户端展示处理中。")], []);
    const evidence = createRequirementEvidenceIndex(sources);
    const hitMap = new Map([
      ["HIST-001", {
        ref: "K1", rank: 1, pool: "regular" as const, contentHash: hashEvidenceContent("网关硬超时 10 秒"),
        id: "pt-1", chunkId: "HIST-001", documentId: "doc-1", filename: "历史复盘.md",
        score: 0.91, text: "网关硬超时 10 秒", headings: ["超时"], pageNumbers: [], docItems: [],
      }],
    ]);
    const bound = bindV5Projection({
      projected: {
        executive_summary: { scope: "商品查询与超时展示", readiness: "needs_clarification", key_takeaways: ["需明确超时终态"], source_refs: [1, 2] },
        actors: [{ id: "ACT-001", name: "用户", description: "发起查询", source_refs: [1] }],
        capabilities: [{
          id: "CAP-001", name: "公开商品查询", module: "商品", actor_refs: ["ACT-001"],
          description: "支持未登录公开查询商品", acceptance_criteria: ["可公开查询"], origin: "explicit", source_refs: [1],
        }],
        rules_and_contracts: [{
          id: "EXC-001", kind: "exception", title: "超时展示规则",
          description: "操作超时时客户端仅展示处理中，不直接判定成功或失败",
          capability_refs: ["CAP-001"], origin: "explicit", source_refs: [2], knowledge_refs: [],
        }],
        decision_items: [
          {
            id: "DEC-001", category: "conditional_risk", severity: "P1", responsibility: "engineering",
            title: "超时后的最终状态收敛", trigger_scenario: "查询超过客户端阈值",
            problem_detail: "仅定义展示处理中，未定义终态回查", business_impact: "用户反复重试",
            clarification_question: "如何收敛终态？", recommendation: "增加状态查询接口",
            origin: "inferred", source_refs: [2], knowledge_refs: [], verification_note: "原文未回答",
          },
          {
            id: "DEC-002", category: "rag_conflict", severity: "P0", responsibility: "engineering",
            title: "与存量网关 10 秒超时冲突", trigger_scenario: "后端处理超过 10 秒",
            problem_detail: "未说明与网关 10 秒 504 硬超时的关系", business_impact: "触发 504 中断",
            clarification_question: "是否调整超时预算？", recommendation: "对齐网关超时预算",
            origin: "inferred", source_refs: [2], knowledge_refs: ["HIST-001"], verification_note: "命中存量网关约束",
          },
        ],
        filtered_answered: [{ title: "是否支持公开查询", reason: "原文明确支持", answer_quote: "公开查询商品。", source_refs: [1] }],
      },
      reportMarkdown: "## 1. 总结\n见 [E1, E2]。",
      evidence,
      files: sources,
      contracts: [],
      retrievedKnowledge: hitMap,
      imageEvidenceNumbers: [],
    });

    expect(bound.document.schema_version).toBe("requirement-analysis/v5");
    expect(bound.document.report_markdown).toContain("[SRC-1] [SRC-2]");
    expect(bound.document.exceptions[0].description).toBe("超时展示规则：操作超时时客户端仅展示处理中，不直接判定成功或失败");
    expect(bound.document.open_questions).toHaveLength(2);
    expect(bound.document.open_questions[0].category).toBe("conditional_risk");
    expect(bound.document.open_questions[1].category).toBe("rag_conflict");
    expect(bound.document.open_questions[1].knowledge_refs).toEqual(["HIST-001"]);
    expect(bound.document.knowledge_evidence?.[0].chunkId).toBe("HIST-001");
    expect(bound.filteredAnswered).toHaveLength(1);
  });
});
