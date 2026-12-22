import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { fakeModel } from "@langchain/core/testing";
import { getHarnessProfile } from "deepagents";
import { describe, expect, it, vi } from "vitest";
import { convertMessagesToResponsesInput } from "../node_modules/@langchain/openai/dist/converters/responses.js";
import { DoclingServeClient } from "../server/document-parsing/docling.js";
import { parseAnalysisSources } from "../server/document-parsing/parse-sources.js";
import { createOpenAIRequirementAnalysisModel, runRequirementAnalysisAgent } from "../server/requirement-analysis/agent.js";
import { MODEL, REQUIREMENT_REASONING_EFFORT } from "../server/requirement-analysis/config.js";
import { RequirementRuntimeEvidenceSchema } from "../server/requirement-analysis/execution-evidence.js";
import { hashEvidenceContent } from "../server/requirement-analysis/retrieval.js";
import { RequirementAnalysisSchema } from "../server/requirement-analysis/schema.js";
import type { V5Projection } from "../server/requirement-analysis/schema.js";
import { selectRequirementAnalysisSkills } from "../server/requirement-analysis/skill-selection.js";
import { buildMultimodalRequirementContent, createRequirementEvidenceIndex, createSources } from "../server/requirement-analysis/sources.js";
import { FeishuMcpRequirementSourceConnector, SimulatedFeishuMcpClient } from "../server/requirement-analysis/source-connectors.js";
import { extractMarkdownCitations, rewriteMarkdownCitations } from "../server/requirement-analysis/validation.js";

function openAIModel() {
  const model = fakeModel();
  vi.spyOn(model, "getName").mockReturnValue("ChatOpenAI");
  return model;
}

function fakeProjectionModel(projected: V5Projection, capture?: (messages: HumanMessage[]) => void): BaseChatModel {
  return {
    withStructuredOutput: () => ({
      invoke: async (messages: HumanMessage[]) => {
        capture?.(messages);
        return {
        parsed: projected,
        raw: new AIMessage({ content: "", usage_metadata: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } }),
        };
      },
    }),
  } as unknown as BaseChatModel;
}

const simpleSources = createSources([{
  originalname: "member.md",
  mimetype: "text/markdown",
  buffer: Buffer.from("会员续费成功后，有效期增加 365 天。"),
}], []);

const contractSources = createSources([
  {
    originalname: "prd.md",
    mimetype: "text/markdown",
    buffer: Buffer.from("接口契约：调用 search_products 请求字段 limit 必填，响应返回商品列表。"),
    origin: { provider: "manual_upload", mode: "live", materialRole: "prd" },
  },
  {
    originalname: "policy.md",
    mimetype: "text/markdown",
    buffer: Buffer.from("会员续费成功后，有效期增加 365 天。"),
    origin: { provider: "manual_upload", mode: "live", materialRole: "policy" },
  },
], []);

function validProjection(overrides: Partial<V5Projection> = {}): V5Projection {
  return {
    executive_summary: {
      scope: "会员续费规则分析",
      readiness: "ready",
      key_takeaways: ["续费成功增加 365 天有效期"],
      source_refs: [1],
    },
    actors: [{ id: "ACT-001", name: "会员", description: "发起会员续费", source_refs: [1] }],
    capabilities: [{
      id: "CAP-001",
      name: "会员续费",
      module: "会员",
      actor_refs: ["ACT-001"],
      description: "用户可以续费会员",
      acceptance_criteria: ["续费成功后会员有效期增加 365 天"],
      origin: "explicit",
      source_refs: [1],
    }],
    rules_and_contracts: [{
      id: "RULE-001",
      kind: "business_rule",
      title: "有效期顺延规则",
      description: "会员续费成功后有效期增加 365 天",
      capability_refs: ["CAP-001"],
      origin: "explicit",
      source_refs: [1],
      knowledge_refs: [],
    }],
    decision_items: [],
    filtered_answered: [],
    ...overrides,
  };
}

describe("RA v5 requirement analysis Agent", () => {
  it("applies the official profile to the actual ChatOpenAI provider without a modelName alias", () => {
    const model = createOpenAIRequirementAnalysisModel("constructor-only-no-api-call");
    expect(model.getName()).toBe("ChatOpenAI");
    expect(model.model).toBe(MODEL);
    expect(model.reasoning?.effort).toBe(REQUIREMENT_REASONING_EFFORT);
    const profile = getHarnessProfile("openai");
    expect(profile?.excludedTools.has("delete")).toBe(true);
    expect(profile?.excludedTools.has("execute")).toBe(true);
    expect(profile?.generalPurposeSubagent?.enabled).toBe(false);
  });

  it("mounts only high-signal specialized skills and records read_file via file_path", async () => {
    expect(selectRequirementAnalysisSkills(simpleSources).filter((item) => item.applicable)).toEqual([]);
    expect(selectRequirementAnalysisSkills(contractSources).filter((item) => item.applicable).map((item) => item.skill_id))
      .toEqual(["contract-extraction", "source-conflict-analysis"]);

    const stage1Model = openAIModel()
      .respondWithTools([{ name: "read_file", args: { file_path: "/skills/contract-extraction/SKILL.md" } }])
      .respond(new AIMessage("## 1. 业务全景\n分析结论 [E1] 与 [E2]。"));
    const bind = vi.spyOn(stage1Model, "bindTools");

    const result = await runRequirementAnalysisAgent({
      message: "分析需求",
      sources: contractSources,
      model: stage1Model,
      projectionModel: fakeProjectionModel(validProjection()),
    });
    const tools = bind.mock.calls[0][0].map((value) => ("name" in value ? value.name : value.function?.name));
    expect(tools).toEqual(["read_file"]);
    const loaded = stage1Model.calls[1].messages.find((message) => message instanceof ToolMessage);
    expect(JSON.stringify(loaded?.content)).toContain("name: contract-extraction");
    expect(result.runtimeEvidence.skillEvidence?.find((skill) => skill.skillId === "contract-extraction")).toMatchObject({
      mounted: true,
      loaded: true,
      modelInput: { catalogMetadata: true, instructionBody: true },
      applicationEvidence: "recorded",
    });
    expect(result.result.schema_version).toBe("requirement-analysis/v5");
    expect(result.result.report_markdown).toContain("[SRC-1]");
    expect(result.result.report_markdown).toContain("[SRC-2]");
    expect(result.result.business_rules[0].description).toBe("有效期顺延规则：会员续费成功后有效期增加 365 天");
  });

  it("denies reading source code outside the selected skill directories", async () => {
    const stage1Model = openAIModel()
      .respondWithTools([{ name: "read_file", args: { file_path: "/agent.ts" } }])
      .respond(new AIMessage("## 1. 业务全景\n结论 [E1]。"));
    await runRequirementAnalysisAgent({
      message: "分析需求",
      sources: contractSources,
      model: stage1Model,
      projectionModel: fakeProjectionModel(validProjection()),
    });
    const reply = stage1Model.calls[1].messages.find((message) => message instanceof ToolMessage);
    expect(String(reply?.content)).toMatch(/denied|not permitted|not allowed/i);
    expect(String(reply?.content)).not.toContain("registerHarnessProfile");
  });

  it("freezes report-only K citations, full text, locations and top scores across projection and storage", async () => {
    const hits = Array.from({ length: 12 }, (_, i) => ({
      id: `pt-${i}`, chunkId: `chunk-${i}`, documentId: `doc-${i}`, filename: `${i}.md`,
      score: 0.987654 - i * 0.04, text: "限流".repeat(400) + i, headings: ["限制"], pageNumbers: [5], docItems: ["#/tables/0"],
    }));
    const call = { name: "search_project_knowledge", args: { queries: ["续费限制", "库存超时"] } };
    let projectionInput = "";
    const run = await runRequirementAnalysisAgent({
      message: "分析需求", sources: simpleSources,
      model: openAIModel().respondWithTools([call]).respond(new AIMessage("正文 [E1] 参考 [K1–K2, K10]。")),
      projectionModel: fakeProjectionModel(validProjection(), (messages) => { projectionInput = messages[1].text; }),
      knowledgeSearch: async (query) => query === "续费限制" ? hits : [{ ...hits[0], score: 0.23 }],
    });
    const runtime = RequirementRuntimeEvidenceSchema.parse(run.runtimeEvidence);
    const report = RequirementAnalysisSchema.parse(run.result);
    expect(runtime.knowledgeEvidence).toHaveLength(10);
    expect(runtime.rag?.returnedToAgentChunkIds).toEqual(hits.slice(0, 10).map((hit) => hit.chunkId));
    expect(runtime.rag?.citedChunkIds).toEqual(["chunk-0", "chunk-1", "chunk-9"]);
    expect(report.knowledge_evidence).toEqual([runtime.knowledgeEvidence[0], runtime.knowledgeEvidence[1], runtime.knowledgeEvidence[9]]);
    expect(report.knowledge_evidence?.[0]).toMatchObject({
      ref: "K1", pool: "regular", rank: 1, score: hits[0].score, text: hits[0].text,
      contentHash: hashEvidenceContent(hits[0].text), pageNumbers: [5], docItems: ["#/tables/0"],
    });
    expect(projectionInput).toContain(hashEvidenceContent(hits[9].text));
    expect(projectionInput).not.toContain("chunk-10");
    expect(() => RequirementAnalysisSchema.parse({
      ...report, knowledge_evidence: [{ ...report.knowledge_evidence?.[0], text: "被替换" }],
    })).toThrow();
  });

  it("rejects an unbound K in Markdown even if the projection omits it", async () => {
    await expect(runRequirementAnalysisAgent({
      message: "分析需求", sources: simpleSources,
      model: openAIModel().respond(new AIMessage("正文 [E1] 参考 [K99]。")),
      projectionModel: fakeProjectionModel(validProjection()),
    })).rejects.toThrow(/K99/);
  });

  it("never silently swallows a failed search or invokes a second retrieval batch", async () => {
    const call = { name: "search_project_knowledge", args: { queries: ["续费限制"] } };
    for (const fail of [true, false]) {
      const search = vi.fn(async () => {
        if (fail) throw new Error("检索服务失联");
        return [];
      });
      const model = openAIModel().respondWithTools([call]);
      if (!fail) model.respondWithTools([call]);
      await expect(runRequirementAnalysisAgent({
        message: "分析需求", sources: simpleSources, model: model.respond(new AIMessage("正文 [E1]。")),
        projectionModel: fakeProjectionModel(validProjection()), knowledgeSearch: search,
      })).rejects.toThrow(fail ? /检索服务失联/ : /一[次轮]/);
      expect(search).toHaveBeenCalledTimes(1);
    }
  });

  it("executes batch targeted RAG and binds real knowledge_refs while rejecting fabricated chunk IDs", async () => {
    const ragHit = {
      id: "pt-1", chunkId: "HIST-DEFECT-014", documentId: "doc-hist", filename: "历史复盘.md",
      score: 0.88, text: "库存缓存延迟 5 分钟", headings: ["库存"], pageNumbers: [], docItems: [],
    };
    const stage1Model = openAIModel()
      .respondWithTools([{ name: "search_project_knowledge", args: { queries: ["会员续费 有效期", "库存缓存延迟"] } }])
      .respond(new AIMessage("## 1. 业务全景\n结合 [E1] 与存量知识 [K1]。"));

    const ok = await runRequirementAnalysisAgent({
      message: "分析需求",
      sources: simpleSources,
      model: stage1Model,
      projectionModel: fakeProjectionModel(validProjection({
        decision_items: [{
          id: "DEC-001", category: "rag_conflict", severity: "P0", responsibility: "engineering",
          title: "库存缓存延迟风险", trigger_scenario: "推荐商品展示",
          problem_detail: "未做实时库存复核", business_impact: "推荐售罄商品",
          clarification_question: "是否增加实时库存校验？", recommendation: "展示前二次校验",
          origin: "inferred", source_refs: [1], knowledge_refs: ["HIST-DEFECT-014"], verification_note: "命中历史复盘",
        }],
      })),
      knowledgeSearch: async () => [ragHit],
    });
    expect(ok.runtimeEvidence.rag?.state).toBe("cited");
    expect(ok.runtimeEvidence.rag?.citedChunkIds).toEqual(["HIST-DEFECT-014"]);
    expect(ok.result.knowledge_evidence?.[0].chunkId).toBe("HIST-DEFECT-014");

    const stage1Fail = openAIModel().respond(new AIMessage("## 1. 业务全景\n[E1]"));
    await expect(runRequirementAnalysisAgent({
      message: "分析需求",
      sources: simpleSources,
      model: stage1Fail,
      projectionModel: fakeProjectionModel(validProjection({
        decision_items: [{
          id: "DEC-001", category: "rag_conflict", severity: "P0", responsibility: "engineering",
          title: "伪造知识引用", trigger_scenario: "触发", problem_detail: "问题", business_impact: "影响",
          clarification_question: "问题？", recommendation: "建议", origin: "inferred",
          source_refs: [1], knowledge_refs: ["FABRICATED-CHUNK"], verification_note: "无",
        }],
      })),
      knowledgeSearch: async () => [],
    })).rejects.toThrow("未检索到的项目知识片段");
  });

  it("preserves detail=high in OpenAI Responses API conversion and isolates Docling placeholder vs embedded page images", async () => {
    const doclingForms: FormData[] = [];
    const client = new DoclingServeClient({
      baseUrl: "http://127.0.0.1:5001",
      fetchImpl: (async (_url, init) => {
        doclingForms.push(init?.body as FormData);
        return new Response(JSON.stringify({
          status: "success",
          document: {
            md_content: "正文",
            json_content: {
              version: "1.10.0",
              body: { children: [{ $ref: "#/texts/0" }, { $ref: "#/pictures/0" }] },
              texts: [{ self_ref: "#/texts/0", text: "流程图说明", prov: [{ page_no: 1 }] }],
              pictures: [{ self_ref: "#/pictures/0", prov: [{ page_no: 1 }] }],
              pages: { "1": { image: { uri: "data:image/png;base64,iVBORw0KGgo=", mimetype: "image/png" } } },
            },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });

    // Default parse stays placeholder (never poisons downstream TestModelAgent markdown)
    const textOnly = await client.parse({ filename: "prd.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF") });
    expect(doclingForms[0].get("image_export_mode")).toBe("placeholder");
    expect(textOnly.pageImages).toBeUndefined();

    // Opt-in parse for requirement analysis Stage 0 requests embedded page images via JSON only
    const parsedSources = await parseAnalysisSources(
      createSources([{ originalname: "prd.pdf", mimetype: "application/pdf", buffer: Buffer.from("%PDF") }], []),
      client,
    );
    expect(doclingForms[1].get("image_export_mode")).toBe("embedded");
    expect(doclingForms[1].get("include_page_images")).toBe("true");
    expect(doclingForms[1].get("include_images")).toBe("false");
    expect(doclingForms[1].getAll("to_formats")).toEqual(["json"]);
    expect(parsedSources[0].visualImages).toHaveLength(1);

    const evidence = createRequirementEvidenceIndex(parsedSources);
    const multimodal = buildMultimodalRequirementContent("分析", parsedSources, evidence, { includeImages: true });
    expect(multimodal.attachedImages).toHaveLength(1);
    const converted = convertMessagesToResponsesInput({
      messages: [new HumanMessage({ contentBlocks: multimodal.contentBlocks as never })],
    });
    const imageItem = (converted[0] as { content: Array<{ type: string; detail?: string }> }).content.find((item) => item.type === "input_image");
    expect(imageItem?.detail).toBe("high");
  });

  it("refuses silently dropping images when visual pages exceed MAX_MULTIMODAL_IMAGES", async () => {
    const pages = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [
      String(i + 1),
      { image: { uri: `data:image/png;base64,PAGE${i + 1}`, mimetype: "image/png" } },
    ]));
    const pictures = Array.from({ length: 17 }, (_, i) => ({ self_ref: `#/pictures/${i}`, prov: [{ page_no: i + 1 }] }));
    const client = new DoclingServeClient({
      baseUrl: "http://127.0.0.1:5001",
      fetchImpl: (async () => new Response(JSON.stringify({
        status: "success",
        document: {
          json_content: {
            version: "1.10.0",
            body: { children: pictures.map((p) => ({ $ref: p.self_ref })) },
            pictures,
            pages,
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
    });
    await expect(parseAnalysisSources(
      createSources([{ originalname: "huge.pdf", mimetype: "application/pdf", buffer: Buffer.from("%PDF") }], []),
      client,
    )).rejects.toThrow("超过单次多模态上限");
  });

  it("keeps the Feishu MCP boundary replaceable while the controlled source is explicitly simulated", async () => {
    const connector = new FeishuMcpRequirementSourceConnector(new SimulatedFeishuMcpClient());
    const fetched = await connector.fetch("mock-feishu-smart-shopping-prd-v1");
    expect(fetched.origin).toMatchObject({ provider: "feishu_mcp", mode: "simulated" });
    const stage1Model = openAIModel().respond(new AIMessage("## 1. 概述\n飞书文档分析 [E1]。"));
    const result = await runRequirementAnalysisAgent({
      message: "分析需求",
      sources: createSources([fetched], []),
      model: stage1Model,
      projectionModel: fakeProjectionModel(validProjection()),
    });
    expect(result.runtimeEvidence.sourceMode).toBe("feishu_mcp_simulated");
    expect(result.runtimeEvidence.inputAssets?.[0]).toMatchObject({ provider: "feishu_mcp", mode: "simulated" });
  });

  it("validates standalone multi-element images, unpaginated PDF page images, and knowledge-only rag_conflict cleanly", async () => {
    // Blocker 1: standalone image with 2 OCR elements (段落 2 · #/texts/1) must pass Stage 3 validateSourceQuote
    const imgClient = new DoclingServeClient({
      baseUrl: "http://127.0.0.1:5001",
      fetchImpl: (async () => new Response(JSON.stringify({
        status: "success",
        document: {
          md_content: "第一段\n\n第二段",
          json_content: {
            version: "1.10.0",
            body: { children: [{ $ref: "#/texts/0" }, { $ref: "#/texts/1" }] },
            texts: [
              { self_ref: "#/texts/0", text: "第一段 OCR", prov: [{ page_no: 1 }] },
              { self_ref: "#/texts/1", text: "第二段 OCR", prov: [{ page_no: 1 }] },
            ],
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
    });
    const imgSources = await parseAnalysisSources(
      createSources([{ originalname: "flow.png", mimetype: "image/png", buffer: Buffer.from("PNGDATA") }], []),
      imgClient,
    );
    const stage1Img = openAIModel().respond(new AIMessage("## 1. 概述\n见图 [E2]。"));
    const imgRun = await runRequirementAnalysisAgent({
      message: "分析截图",
      sources: imgSources,
      model: stage1Img,
      projectionModel: fakeProjectionModel(validProjection({
        executive_summary: { scope: "截图", readiness: "ready", key_takeaways: ["见第二段"], source_refs: [2] },
        actors: [{ id: "ACT-001", name: "用户", description: "查看", source_refs: [2] }],
        capabilities: [{
          id: "CAP-001", name: "截图流程", module: "核心", actor_refs: ["ACT-001"],
          description: "第二段 OCR", acceptance_criteria: [], origin: "explicit", source_refs: [2],
        }],
        rules_and_contracts: [],
      })),
    });
    expect(imgRun.result.sources[0].locator).toBe("段落 2 · #/texts/1");

    // High-Risk 3: PDF where one element lacks pageNumbers still attaches all pageImages without silent drop
    const partialPageClient = new DoclingServeClient({
      baseUrl: "http://127.0.0.1:5001",
      fetchImpl: (async () => new Response(JSON.stringify({
        status: "success",
        document: {
          json_content: {
            version: "1.10.0",
            body: { children: [{ $ref: "#/texts/0" }, { $ref: "#/pictures/0" }] },
            texts: [{ self_ref: "#/texts/0", text: "无页码标题", prov: [] }],
            pictures: [{ self_ref: "#/pictures/0", prov: [{ page_no: 2 }] }],
            pages: { "2": { image: { uri: "data:image/png;base64,PAGE2", mimetype: "image/png" } } },
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
    });
    const pdfSources = await parseAnalysisSources(
      createSources([{ originalname: "partial.pdf", mimetype: "application/pdf", buffer: Buffer.from("%PDF") }], []),
      partialPageClient,
    );
    const pdfEvidence = createRequirementEvidenceIndex(pdfSources);
    const multimodal = buildMultimodalRequirementContent("分析", pdfSources, pdfEvidence, { includeImages: true });
    expect(multimodal.attachedImages).toHaveLength(1);
    expect(multimodal.attachedImages[0].pageNumber).toBe(2);

    // High-Risk 4: rag_conflict backed by 2 knowledge_refs and empty source_refs passes Stage 3 cleanly
    const hits = [
      { id: "1", chunkId: "K-A", documentId: "d1", filename: "a.md", score: 0.9, text: "规则 A", headings: [], pageNumbers: [], docItems: [] },
      { id: "2", chunkId: "K-B", documentId: "d2", filename: "b.md", score: 0.85, text: "规则 B", headings: [], pageNumbers: [], docItems: [] },
    ];
    const stage1Rag = openAIModel()
      .respondWithTools([{ name: "search_project_knowledge", args: { queries: ["规则冲突"] } }])
      .respond(new AIMessage("## 1. 概述\n见 [E1] 与 [K1][K2]。"));
    const ragRun = await runRequirementAnalysisAgent({
      message: "分析",
      sources: simpleSources,
      model: stage1Rag,
      projectionModel: fakeProjectionModel(validProjection({
        decision_items: [{
          id: "DEC-RAG", category: "rag_conflict", severity: "P0", responsibility: "business_policy",
          title: "两份历史制度冲突", trigger_scenario: "跨制度核对", problem_detail: "A 与 B 冲突",
          business_impact: "规则歧义", clarification_question: "以哪份为准？", recommendation: "确认生效制度",
          origin: "inferred", source_refs: [], knowledge_refs: ["K-A", "K-B"], verification_note: "两条历史依据",
        }],
      })),
      knowledgeSearch: async () => hits,
    });
    expect(ragRun.result.open_questions[0].knowledge_refs).toEqual(["K-A", "K-B"]);
  });

  it("expands adjacent bracketed citation ranges [E1]–[E4] into full bound sources without dropping middle IDs", async () => {
    const fourParagraphSources = createSources([{
      originalname: "rules.md",
      mimetype: "text/markdown",
      buffer: Buffer.from("第一条规则。\n\n第二条规则。\n\n第三条规则。\n\n第四条规则。"),
    }], []);
    const extracted = extractMarkdownCitations("见 [E1]–[E4] 以及越界 [E1]–[E99]。", 4);
    expect(extracted.citedNumbers).toEqual([1, 2, 3, 4]);
    expect(extracted.invalidTokens).toEqual(["[E1]–[E99]"]);

    const rewritten = rewriteMarkdownCitations("详见 [E1]–[E4] 与 [E2, E3]。", 4);
    expect(rewritten.rewritten).toBe("详见 [SRC-1]–[SRC-4] 与 [SRC-2] [SRC-3]。");
    expect(rewritten.citedNumbers).toEqual([1, 2, 3, 4]);

    const stage1Range = openAIModel().respond(new AIMessage("## 1. 业务全景\n核心规则见 [E1]–[E4]。"));
    const run = await runRequirementAnalysisAgent({
      message: "分析需求",
      sources: fourParagraphSources,
      model: stage1Range,
      projectionModel: fakeProjectionModel(validProjection()),
    });
    expect(run.result.report_markdown).toContain("[SRC-1]–[SRC-4]");
    expect(run.result.sources.map((source) => source.id)).toEqual(["SRC-1", "SRC-2", "SRC-3", "SRC-4"]);
  });
});
