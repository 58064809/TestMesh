import type { TestDesignPlanRecord, TestDesignSuiteRecord } from "./v2-schema.js";

function csvEscape(value: string): string {
  const normalized = value.replace(/\r?\n/g, "\n");
  // Neutralize Excel formula injection (=, +, -, @, tab, CR) even after leading spaces
  const neutralized = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(normalized) ? `'${normalized}` : normalized;
  return `"${neutralized.replace(/"/g, "\"\"")}"`;
}

function mdTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br/>");
}

function gherkinFence(source: string): string {
  return source.includes("```") ? "````" : "```";
}

export function exportTestSuiteMarkdown(plan: TestDesignPlanRecord, suite: TestDesignSuiteRecord): string {
  const { metrics, cases } = suite.document;
  const { constraints } = metrics.coverage;
  const constraintCount = constraints ? `\`${constraints.covered}/${constraints.total}\`` : "未统计";
  const lines: string[] = [
    `# ${plan.title} — 测试策略与可执行测试用例包`,
    ``,
    `- **版本**：策略 v${plan.version}（${plan.status === "approved" ? `已批准 · ${plan.approvedBy}` : "草稿"}） / 用例集 v${suite.version}（${suite.status === "approved" ? `已冻结 · ${suite.approvedBy}` : "草稿"}）`,
    `- **生成模型**：\`${suite.model}\` ｜ **耗时**：策略 ${(plan.durationMs / 1000).toFixed(1)}s / 用例 ${(suite.durationMs / 1000).toFixed(1)}s`,
    `- **用例分布**：共 **${metrics.total_cases} 条**（P0: ${metrics.priority_counts.P0} / P1: ${metrics.priority_counts.P1} / P2: ${metrics.priority_counts.P2} / P3: ${metrics.priority_counts.P3}；AI 专项 ${metrics.ai_cases} 条）`,
    `- **格式与追溯**：\`@cucumber/gherkin\` 通过率 **${metrics.gherkin_pass_rate_pct}%** ｜ 资产 ID 有效率 **${metrics.coverage.valid_trace_ref_pct}%** ｜ 原文证据 ID 有效率 **${metrics.coverage.valid_source_ref_pct}%**`,
    `- **覆盖概览**：需求 \`${metrics.coverage.requirements.covered}/${metrics.coverage.requirements.total}\` · 规则 \`${metrics.coverage.business_rules.covered}/${metrics.coverage.business_rules.total}\` · 异常 \`${metrics.coverage.exceptions.covered}/${metrics.coverage.exceptions.total}\` · 约束 ${constraintCount} · 决策 \`${metrics.coverage.open_questions.covered}/${metrics.coverage.open_questions.total}\``,
    ``,
    `---`,
    ``,
    `## 一、测试策略与风险分析`,
    ``,
    plan.document.strategy_markdown,
    ``,
    `---`,
    ``,
    `## 二、可执行原子测试用例（共 ${cases.length} 条）`,
    ``,
  ];

  for (const tc of cases) {
    lines.push(`### ${tc.id}｜[${tc.priority}] ${tc.title}`);
    lines.push(`- **模块**：${tc.module} ｜ **类型**：\`${tc.scenario_type}\` ｜ **技法**：\`${tc.technique}\` ｜ **场景**：\`${tc.scenario_id}\``);
    lines.push(`- **追溯**：资产 ${tc.trace_refs.map((r) => `\`${r}\``).join(" ") || "—"} ｜ 原文 ${tc.source_refs.map((r) => `\`${r}\``).join(" ") || "—"}${tc.risk_refs.length ? ` ｜ 风险 ${tc.risk_refs.map((r) => `\`${r}\``).join(" ")}` : ""}`);
    lines.push(`- **前置条件**：${tc.preconditions.join("；")}`);
    lines.push(`- **具体测试数据**：${tc.test_data}`);
    if (tc.ai_evaluation) {
      lines.push(`- **AI 评测标准**：维度 \`${tc.ai_evaluation.dimension}\` ｜ Oracle \`${tc.ai_evaluation.oracle_type}\` ｜ 通过标准：${tc.ai_evaluation.pass_criteria}`);
    }
    lines.push(``);
    lines.push(`| 步骤 | 操作 | 可观察预期结果 |`);
    lines.push(`| :---: | :--- | :--- |`);
    for (const step of tc.steps) {
      lines.push(`| ${step.order} | ${mdTableCell(step.action)} | ${mdTableCell(step.expected)} |`);
    }
    lines.push(``);
    const fence = gherkinFence(tc.gherkin);
    lines.push(`${fence}gherkin`);
    lines.push(tc.gherkin);
    lines.push(fence);
    lines.push(``);
  }

  return lines.join("\n");
}

export function exportTestSuiteCsv(suite: TestDesignSuiteRecord): string {
  const header = [
    "用例编号",
    "所属模块",
    "优先级",
    "标题",
    "场景类型",
    "测试技法",
    "前置条件",
    "具体测试数据",
    "操作步骤",
    "预期结果",
    "AI评测标准",
    "关联需求资产",
    "原文证据",
    "关联风险",
    "中文Gherkin",
  ];
  const rows = [header.map(csvEscape).join(",")];
  for (const tc of suite.document.cases) {
    rows.push([
      tc.id,
      tc.module,
      tc.priority,
      tc.title,
      tc.scenario_type,
      tc.technique,
      tc.preconditions.join("\n"),
      tc.test_data,
      tc.steps.map((s) => `${s.order}. ${s.action}`).join("\n"),
      tc.steps.map((s) => `${s.order}. ${s.expected}`).join("\n"),
      tc.ai_evaluation ? `[${tc.ai_evaluation.dimension}/${tc.ai_evaluation.oracle_type}] ${tc.ai_evaluation.pass_criteria}` : "",
      tc.trace_refs.join(", "),
      tc.source_refs.join(", "),
      tc.risk_refs.join(", "),
      tc.gherkin,
    ].map(csvEscape).join(","));
  }
  // Prepend UTF-8 BOM so Microsoft Excel on Windows opens Chinese cleanly without garbled text
  return `\uFEFF${rows.join("\n")}`;
}

export function exportTestSuiteFeature(suite: TestDesignSuiteRecord, featureTitle = "TestMesh 测试用例集"): string {
  const safeTitle = featureTitle.replace(/\r?\n/g, " ").trim() || "TestMesh 测试用例集";
  const blocks: string[] = [
    "# language: zh-CN",
    `功能: ${safeTitle}`,
    "",
  ];
  for (const tc of suite.document.cases) {
    const rawLines = tc.gherkin.split(/\r?\n/);
    const bodyLines: string[] = [];
    let skippedFeature = false;
    let sawScenario = false;
    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^#\s*language:/i.test(trimmed)) continue;
      if (!skippedFeature && /^(?:功能|Feature)\s*[:：]/i.test(trimmed)) {
        skippedFeature = true;
        continue;
      }
      if (!sawScenario && trimmed.startsWith("@")) {
        // Defer case-level tags until right before scenario
        continue;
      }
      if (/^(?:规则|Rule)\s*[:：]/i.test(trimmed)) continue;
      if (/^(?:场景|场景大纲|Scenario|Scenario Outline)\s*[:：]/i.test(trimmed)) {
        sawScenario = true;
        bodyLines.push(`  ${trimmed}`);
      } else {
        bodyLines.push(`    ${trimmed}`);
      }
    }
    const tagTokens = [
      `@${tc.id}`,
      `@${tc.priority}`,
      ...tc.trace_refs.slice(0, 3).map((ref) => `@${ref.replace(/\s+/g, "_")}`),
    ];
    blocks.push(`  # [${tc.module}] ${tc.title}`);
    blocks.push(`  ${tagTokens.join(" ")}`);
    blocks.push(...bodyLines);
    blocks.push("");
  }
  return blocks.join("\n").trimEnd() + "\n";
}
