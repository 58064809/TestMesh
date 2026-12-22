import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderAnalysisMarkdown } from "../src/analysis-report.js";
import RequirementAnalysisView from "../src/RequirementAnalysisView.js";
import type { AnalysisResponse } from "../src/types.js";

describe("requirement analysis execution evidence", () => {
  it("renders configured capabilities separately from actual tool and RAG evidence", () => {
    const response: AnalysisResponse = {
      analysisId: "analysis-1", model: "controlled-test", sources: [],
      result: { summary: null, features: [], requirements: [], actors: [], business_rules: [], flows: [], states: [], constraints: [], exceptions: [], open_questions: [], sources: [] },
      runtimeEvidence: {
        sourceMode: "feishu_mcp_simulated", promptPackageSha256: "a".repeat(64), promptVersion: "ra-test",
        rules: [{ id: "evidence-grounding", version: "1", severity: "hard" }],
        selectedSkills: [{ id: "requirement-extraction", version: "1", reason: "需求分析基础能力" }],
        availableTools: ["read_file", "read_source", "search_project_knowledge"],
        toolExecutions: [{ name: "read_source", callId: "call-1", status: "success", arguments: "{\"source_file_id\":\"ATT-1\"}", outputPreview: "智能导购 PRD" }],
        knowledgeEvidence: [{ chunkId: "chunk-1", documentId: "doc-1", filename: "历史缺陷.md", score: 0.91, textPreview: "品牌别名缺陷", headings: ["品牌"] }],
      },
    };
    const html = renderToString(createElement(RequirementAnalysisView, { response }));
    expect(html).toContain("飞书 MCP 模拟");
    expect(html).toContain("可用 3 / 实际调用 1");
    expect(html).toContain("RAG 命中 1");
    expect(html).not.toContain("可用 3 / 实际调用 3");
  });

  it("linkifies inline [SRC-*] references, wraps Markdown tables, and exports category-aware lean vs appendix Markdown", () => {
    const response: AnalysisResponse = {
      analysisId: "analysis-2",
      model: "gpt-6.2-sol",
      sources: [],
      result: {
        schema_version: "requirement-analysis/v5",
        report_markdown: "## 1. 概述\n引用 [SRC-1]–[SRC-2]，代码块 `[SRC-1]` 不转链接。\n\n| 角色 | 能力 |\n| --- | --- |\n| 访客 | 查询号源 |",
        executive_summary: { scope: "门诊服务", readiness: "high_risk", key_takeaways: ["需先确认竞态"], source_refs: ["SRC-1"] },
        summary: null,
        features: [],
        requirements: [],
        actors: [],
        business_rules: [],
        flows: [],
        states: [],
        constraints: [],
        exceptions: [],
        open_questions: [{
          id: "DEC-001",
          description: "旧草稿作废与确认竞态",
          origin: "inferred",
          issue_type: "missing",
          category: "conditional_risk",
          severity: "P0",
          source_refs: ["SRC-1"],
          knowledge_refs: ["chunk-1"],
          confidence: 0.9,
        }],
        sources: [
          { id: "SRC-1", description: "段落 1", origin: "explicit", source_refs: [], confidence: 1, source_file_id: "ATT-1", source_file_name: "01_PRD.md", locator_type: "paragraph", locator: "段落 1", excerpt: "切换就诊人作废旧草稿" },
          { id: "SRC-2", description: "段落 2", origin: "explicit", source_refs: [], confidence: 1, source_file_id: "ATT-1", source_file_name: "01_PRD.md", locator_type: "paragraph", locator: "段落 2", excerpt: "确认通过原生事件提交" },
        ],
        contracts: [{
          source_file_id: "KNOW-3",
          filename: "openapi.yaml",
          format: "openapi",
          sha256: "b".repeat(64),
          entries: [{ kind: "operation", name: "POST /actions/discard", pointer: "#/paths/~1actions~1discard/post", value: { summary: "discard" } }],
        }],
      },
    };
    const html = renderToString(createElement(RequirementAnalysisView, { response }));
    expect(html).toContain('href="#analysis-source-analysis-2-SRC-1"');
    expect(html).toContain('href="#analysis-source-analysis-2-SRC-2"');
    expect(html).toContain('class="decision-src-link"');
    expect(html).toContain('class="decision-markdown-table-wrap"');
    expect(html).toContain("<code>[SRC-1]</code>");
    expect(html).toContain("导出 Markdown");
    expect(html).toContain("含契约附录");

    const leanMarkdown = renderAnalysisMarkdown(response.result);
    expect(leanMarkdown).toContain("DEC-001 · P0 · 基于原文推导 · 类别：条件性风险");
    expect(leanMarkdown).toContain("知识引用：chunk-1");
    expect(leanMarkdown).not.toContain("问题类型：缺失");
    expect(leanMarkdown).toContain("## 结构化契约摘要");
    expect(leanMarkdown).toContain("POST /actions/discard");
    expect(leanMarkdown).not.toContain("```json");

    const fullMarkdown = renderAnalysisMarkdown(response.result, undefined, { includeContractAppendix: true });
    expect(fullMarkdown).toContain("## 结构化契约 · openapi.yaml");
    expect(fullMarkdown).toContain("```json");
  });
});
