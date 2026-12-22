import { describe, expect, it } from "vitest";
import { findLineAnchorRange } from "../src/source-anchor";
import type { AnalysisSource } from "../src/types";

function makeSource(overrides: Partial<AnalysisSource>): AnalysisSource {
  return {
    id: "SRC-1",
    source_file_id: "DOC-1",
    source_file_name: "prd.md",
    locator_type: "paragraph",
    locator: "",
    excerpt: "",
    description: "",
    ...overrides,
  };
}

describe("findLineAnchorRange", () => {
  const sampleMarkdown = [
    "# 门诊服务制度",
    "",
    "## 3.2 改签与取消规则",
    "1. 预约改签截止时间为原就诊开始前 2 小时（截止时刻本身不受理）。",
    "2. 线上取消不收取违约金，截止时间为原就诊开始前 30 分钟。",
    "",
    "## 4 权限与授权",
    "授权生效端点包含，失效端点不包含。",
  ].join("\n");

  it("locates explicit line ranges from line locators", () => {
    const result = findLineAnchorRange(sampleMarkdown, makeSource({
      locator_type: "paragraph",
      locator: "L4-L5",
    }));
    expect(result).toEqual({ startLine: 4, endLine: 5, strategy: "line_locator" });
  });

  it("locates exact lines from excerpt even when markdown formatting differs", () => {
    const result = findLineAnchorRange(sampleMarkdown, makeSource({
      locator_type: "paragraph",
      locator: "3.2 改签与取消规则",
      excerpt: "预约改签截止时间为原就诊开始前 2 小时（截止时刻本身不受理）",
    }));
    expect(result).toEqual({ startLine: 4, endLine: 4, strategy: "excerpt" });
  });

  it("locates OpenAPI paths from JSON pointers", () => {
    const sampleOpenApi = [
      "openapi: 3.1.0",
      "paths:",
      "  /actions/prepare:",
      "    post:",
      "      summary: 创建草稿",
      "  /actions/confirm:",
      "    post:",
      "      summary: 原生确认",
    ].join("\n");
    const result = findLineAnchorRange(sampleOpenApi, makeSource({
      locator_type: "paragraph",
      locator: "/paths/~1actions~1confirm/post",
      excerpt: "",
    }));
    expect(result).toEqual({ startLine: 6, endLine: 6, strategy: "json_pointer" });
  });

  it("falls back to heading match when excerpt is absent", () => {
    const result = findLineAnchorRange(sampleMarkdown, makeSource({
      locator_type: "paragraph",
      locator: "4 权限与授权",
      excerpt: "",
    }));
    expect(result).toEqual({ startLine: 7, endLine: 7, strategy: "heading" });
  });
});
