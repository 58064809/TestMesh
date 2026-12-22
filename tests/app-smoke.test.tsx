import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import App from "../src/App.js";

vi.mock("../src/ApiTestingV2Workbench.js", () => ({ default: () => null }));
vi.mock("../src/UiTesting.js", () => ({ default: () => null }));
vi.mock("../src/AppTesting.js", () => ({ default: () => null }));
vi.mock("../src/PerformanceTesting.js", () => ({ default: () => null }));
vi.mock("../src/SecurityTesting.js", () => ({ default: () => null }));
vi.mock("../src/RequirementAnalysisView.js", () => ({ default: () => null }));

describe("workbench first render", () => {
  it("renders the grouped quality workbench without a startup exception", () => {
    const html = renderToString(createElement(App));
    expect(html).toContain("计划");
    expect(html).toContain("需求");
    expect(html).toContain("AI 应用测试");
  });
});
