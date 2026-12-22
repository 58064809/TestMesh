import type { AnalysisIssueType, AnalysisItem, AnalysisOrigin, LocatorType, RequirementAnalysis, RequirementRuntimeEvidence } from "./types";

export const analysisSections = [
  ["requirements", "需求项"],
  ["actors", "参与角色"],
  ["business_rules", "业务规则"],
  ["flows", "业务流程"],
  ["states", "状态及状态迁移"],
  ["constraints", "约束条件"],
  ["exceptions", "明确的异常处理"],
  ["open_questions", "待决策与待确认事项"],
] as const;

export const originLabels: Record<AnalysisOrigin, string> = {
  explicit: "原文明确",
  inferred: "基于原文推导",
};
export const issueTypeLabels: Record<AnalysisIssueType, string> = { missing: "缺失", ambiguity: "歧义", conflict: "冲突" };
export const decisionCategoryLabels: Record<string, string> = {
  missing: "缺失",
  ambiguity: "歧义",
  conflict: "冲突",
  conditional_risk: "条件性风险",
  rag_conflict: "存量/历史知识冲突",
  technical_design: "技术设计待定",
};
export const requirementGateLabels = { citation: "引用真实性", consistency: "事实一致性", coverage: "义务覆盖", contract: "契约依据",
  atomicity: "需求原子性", consumability: "下游可消费性", finding_verification: "反证技术核验" };
export const locatorLabels: Record<LocatorType, string> = { page: "页码", paragraph: "段落", image: "图片", limited: "定位受限" };

function formatLocator(locatorType: LocatorType, locator: string) {
  const label = locatorLabels[locatorType];
  if (!locator) return label;
  return locator.startsWith(label) || (locatorType === "page" && /^第.+页/.test(locator)) ? locator : `${label} ${locator}`;
}

export const findingLabels: Record<string, string> = { requirement_gap: "需求缺口", external_dependency: "外部资料依赖", technical_design: "技术设计待定", conditional_risk: "条件性风险", acceptance_detail: "验收待确认", explicit_open_issue: "原文明示待办", contract_defect: "契约表达缺陷", delivery_dependency: "交付依赖" };
export const contractEntryLabels = { operation: "接口", schema: "Schema", field: "字段", tool: "工具", output_example: "输出示例", review_signal: "契约复核线索" };
export const factAuditLabels = { missing: "疑似遗漏", partial: "部分提取", incorrect: "疑似事实错误", mislinked: "疑似关联错误" };

export function blockedFactIds(evidence?: RequirementRuntimeEvidence) {
  return new Set(evidence?.qualityAudit?.gates.filter(({ name, status }) => status === "blocked" && (name === "citation" || name === "consistency"))
    .flatMap(({ refs }) => refs));
}

export function reviewAnalysisSections(evidence?: RequirementRuntimeEvidence | null) {
  const active = (evidence?.reviewFindings ?? []).filter((item) => !["rejected_answered", "technical_verification_failed"].includes(item.verification_status));
  const risks = active.filter((item) => item.assessment?.classification === "conditional_risk");
  const unverified = active.filter((item) => item.assessment?.classification !== "conditional_risk" && (item.assessment?.classification === "technical_design" || !item.evidence_refs.length));
  const findingRow = (item: (typeof active)[number]) => ({ label: item.title, details: [item.undefined_behavior, item.potential_impact, item.clarification_question, item.evidence_refs.join("、")].filter((value): value is string => Boolean(value)) });
  const notes = evidence?.analysisNotes ?? [];
  return [
    { heading: "推导规则", items: notes.filter((item) => item.kind === "derived_rule" && item.audit?.verdict === "entailed").map((item) => ({ label: item.statement,
      details: [item.rationale, ...item.evidence.map((source) => `${source.filename} · ${source.locator}`)] })) },
    { heading: "条件性风险", items: risks.map(findingRow) },
    { heading: "待核实事项", items: [...unverified.map(findingRow),
      ...notes.filter((item) => item.kind === "derived_rule" && item.audit?.verdict !== "entailed").map((item) => ({ label: item.statement,
        details: [item.audit?.reason ?? "推导依据待核实", ...item.evidence.map((source) => `${source.filename} · ${source.locator}`)] }))] },
    { heading: "评审建议", items: notes.filter((item) => item.kind === "recommendation").map((item) => ({ label: item.statement,
      details: [item.rationale, ...item.evidence.map((source) => `${source.filename} · ${source.locator}`)] })) },
  ].filter(({ items }) => items.length);
}

export function analysisItemDetails(item: AnalysisItem) {
  const { transition, flow_details: flow, rule_details: rule, runtime_contract: runtime } = item;
  const fields: Array<[string, string | null]> = transition ? [
    ["状态对象", transition.entity], ["迁移类型", { transition: "明确迁移", forbidden: "禁止迁移", state_only: "仅定义状态" }[transition.kind]],
    ["源状态", transition.from], ["事件", transition.event], ["守卫条件", transition.guard], ["目标状态", transition.to], ["副作用", transition.effect],
  ] : flow ? [["流程对象", flow.entity], ["触发", flow.trigger], ["前置条件", flow.preconditions.join("；")], ["步骤", flow.steps.join(" → ")], ["分支", flow.branches.join("；")], ["终止", flow.termination]]
    : rule ? [["业务对象", rule.entity], ["前置条件", rule.precondition], ["触发", rule.trigger], ["正常结果", rule.effect], ["失败处理", rule.failure], ["不变量", rule.invariants.join("；")], ["外部依赖", rule.external_dependency]]
      : runtime ? [["契约项", runtime.name], ["类型", runtime.type], ["必填", runtime.required === null ? null : runtime.required ? "是" : "否"], ["允许值", runtime.allowedValues.join("、")], ["触发", runtime.trigger], ["前置条件", runtime.preconditions.join("；")], ["输入来源", runtime.inputAuthority], ["结果处理", runtime.resultRule]] : [];
  const domain = transition?.domain;
  if (domain) fields.push(["状态域", { business: "业务", client_display: "客户端展示", session: "会话" }[domain]]);
  if (item.requirement_refs?.length) fields.push(["关联需求", item.requirement_refs.join("、")]);
  return fields.filter(([, value]) => value);
}

export function requirementOverview(document: RequirementAnalysis): string {
  return `共 ${document.requirements.length} 条需求候选、${document.open_questions.length} 个待确认事项，引用 ${document.sources.length} 处原文。`;
}

function itemMarkdown(item: AnalysisItem, document: RequirementAnalysis, blocked = false): string[] {
  const sources = new Map(document.sources.map((source) => [source.id, source]));
  const references = item.source_refs.map((id) => {
    const source = sources.get(id);
    return source
      ? `${source.source_file_name}${source.authority ? `（${source.authority.documentKey} · ${source.authority.revision}）` : ""} · ${formatLocator(source.locator_type, source.locator)} · ${id}`
      : `${id}（来源未找到）`;
  });
  const severityLabel = "severity" in item && item.severity ? ` · ${String(item.severity)}` : "";
  const categoryLabel = "category" in item && item.category
    ? ` · 类别：${decisionCategoryLabels[String(item.category)] ?? String(item.category)}`
    : "issue_type" in item
      ? ` · 问题类型：${issueTypeLabels[item.issue_type as AnalysisIssueType]}`
      : "";
  const knowledgeRefs = "knowledge_refs" in item && Array.isArray(item.knowledge_refs) ? item.knowledge_refs : [];
  return [
    `- ${item.id}${severityLabel} · ${blocked ? "事实核验未通过" : originLabels[item.origin]}${categoryLabel}：${item.description}`,
    ...(references.length ? [`  - 原文引用：${references.join("；")}`] : []),
    ...(knowledgeRefs.length ? [`  - 知识引用：${knowledgeRefs.join("、")}`] : []),
    ...analysisItemDetails(item).map(([label, value]) => `  - ${label}：${value}`),
  ];
}

export function renderAnalysisMarkdown(
  document: RequirementAnalysis,
  evidence?: RequirementRuntimeEvidence,
  options: { includeContractAppendix?: boolean } = {},
): string {
  const blocked = blockedFactIds(evidence);
  const lines = ["# 需求分析报告", ""];
  if (document.report_markdown) {
    lines.push(document.report_markdown.trim(), "", "---", "");
  }
  lines.push("## 需求概述", "");
  lines.push(...(document.summary ? itemMarkdown(document.summary, document, blocked.has(document.summary.id)) : [requirementOverview(document)]));
  lines.push("", "## 功能清单", "");
  if (document.features.length === 0) lines.push("暂无已识别功能。");
  for (const feature of document.features) {
    lines.push(
      `### ${feature.id} · ${feature.name}`,
      "",
      `- 所属模块：${feature.module}`,
      `- 功能描述：${feature.description}`,
      `- 参与角色：${feature.actor_refs.length ? feature.actor_refs.join("、") : "未明确"}`,
      `- 关联需求：${feature.requirement_refs.length ? feature.requirement_refs.join("、") : "未明确"}`,
      ...(blocked.has(feature.id) ? ["- 事实核验未通过。"] : []),
      ...itemMarkdown(feature, document).slice(1),
      "",
    );
  }
  for (const [key, label] of analysisSections) {
    lines.push("", `## ${label}`, "");
    const items = document[key];
    if (items.length === 0) {
      lines.push("暂无已识别内容。");
      continue;
    }
    for (const item of items) {
      lines.push(...itemMarkdown(item, document, blocked.has(item.id)));
      if (key === "requirements") {
        const requirement = item as RequirementAnalysis["requirements"][number];
        if (requirement.acceptance_criteria.length > 0) {
          lines.push(`  - 原文验收标准：${requirement.acceptance_criteria.join("；")}`);
        }
      }
    }
  }
  for (const { heading, items } of reviewAnalysisSections(evidence)) {
    lines.push("", `## ${heading}`, "");
    for (const item of items) lines.push(`- ${item.label}`, ...item.details.map((detail) => `  - ${detail}`));
  }
  lines.push("", "## 原文引用", "");
  if (document.sources.length === 0) lines.push("暂无原文引用。");
  for (const source of document.sources) {
    lines.push(`- ${source.id} · ${source.source_file_name} · ${formatLocator(source.locator_type, source.locator)}`);
    if (source.authority) lines.push(`  - 项目正式依据：${source.authority.documentKey} · 版本 ${source.authority.revision} · 生效 ${source.authority.effectiveFrom}${source.authority.effectiveUntil ? ` · 失效 ${source.authority.effectiveUntil}` : ""} · 适用范围 ${source.authority.scope} · 确认人 ${source.authority.approvedBy}`);
    if (source.excerpt) lines.push(`  - 摘录：${source.excerpt}`);
    if (source.description) lines.push(`  - 说明：${source.description}`);
  }
  if (document.contracts && document.contracts.length > 0) {
    if (options.includeContractAppendix) {
      for (const asset of document.contracts) {
        lines.push("", `## 结构化契约 · ${asset.filename}`, "", `- 文件 SHA-256：${asset.sha256}`);
        for (const item of asset.entries) lines.push("", `### ${contractEntryLabels[item.kind]} · ${item.name}`, "", `原文位置 \`${item.pointer}\``, "", "```json", JSON.stringify(item.value, null, 2), "```");
      }
    } else {
      lines.push("", "## 结构化契约摘要", "", "默认导出为精简评审版，已省略完整 JSON 字段展开；如需逐字段契约附录请在页面选择“含契约附录”。");
      for (const asset of document.contracts) {
        const counts = new Map<string, number>();
        for (const entry of asset.entries) {
          const label = contractEntryLabels[entry.kind] ?? entry.kind;
          counts.set(label, (counts.get(label) ?? 0) + 1);
        }
        const summary = [...counts.entries()].map(([label, count]) => `${label} ${count}`).join("、");
        const primaryNames = asset.entries
          .filter((entry) => entry.kind === "operation" || entry.kind === "tool")
          .map((entry) => entry.name);
        lines.push(
          "",
          `- **${asset.filename}**（SHA-256：\`${asset.sha256}\`）：共 ${asset.entries.length} 项（${summary}）`,
          ...(primaryNames.length ? [`  - 主要接口/工具：${primaryNames.join("、")}`] : []),
        );
      }
    }
  }
  if (evidence) {
    lines.push("", "## 运行与复核记录", "", `- Prompt：${evidence.promptVersion}`);
    if (evidence.reviewProfile) lines.push(`- 领域 ${evidence.reviewProfile.domain} · 审查包 ${evidence.reviewProfile.packVersion} · 每个视角 ${evidence.reviewProfile.repeats} 轮`);
    for (const item of evidence.inputAssets ?? []) if (item.materialPriority !== undefined) lines.push(`- ${item.filename} · ${item.materialRole ?? "资料"} · 优先级 ${item.materialPriority}`);
    for (const skill of evidence.selectedSkills) {
      const event = evidence.skillEvidence?.find((item) => item.skillId === skill.id);
      lines.push(`- Skill ${skill.id}@${skill.version} · ${skill.sha256 ?? "历史记录无哈希"} · ${event?.loaded ? `已读取 ${event.loadCallIds.join("、")}` : "无读取记录"}`,
        ...(event?.modelInput ? [`  - 模型输入目录：${event.modelInput.catalogMetadata ? "已观察到" : "未观察到"} · 正文：${event.modelInput.instructionBody ? "已观察到" : "未观察到"} · 应用：${event.applicationEvidence === "recorded" ? "有记录" : "无证据"}`] : []));
    }
    if (evidence.materialRegistry) {
      lines.push("", "### 材料登记", "");
      for (const material of evidence.materialRegistry) lines.push(`- ${material.materialId} · ${material.name} · ${material.role} / ${material.authority}${material.version ? ` · ${material.version}` : ""}${material.priority === null ? "" : ` · 优先级 ${material.priority}`}`);
    }
    if (evidence.qualityAudit) {
      const audit = evidence.qualityAudit;
      lines.push("", "### 需求资产质量核验", "");
      for (const gate of audit.gates) lines.push(`- ${requirementGateLabels[gate.name]} · ${gate.status === "passed" ? "通过" : `阻断 ${gate.refs.join("、")}`}`);
      const applicable = audit.coverage.filter(({ verdict }) => verdict !== "not_applicable");
      const assessed = audit.coverage.flatMap(({ semanticAssessment }) => semanticAssessment && semanticAssessment.verdict !== "not_applicable" ? [semanticAssessment] : []);
      if (assessed.length) lines.push(`- 语义完整覆盖 ${assessed.filter(({ verdict }) => verdict === "covered").length}/${assessed.length}`);
      lines.push(`- 有证据支撑的原文覆盖 ${applicable.filter(({ verdict }) => verdict === "covered").length}/${applicable.length} · 不纳入覆盖 ${audit.coverage.length - applicable.length} 条`);
      for (const item of applicable.filter(({ verdict }) => verdict !== "covered")) {
        lines.push(`  - ${item.statementId} · ${item.filename} ${item.locator} · ${item.text} · ${item.reason}`);
        if (item.context) lines.push(`    - 原句：${item.context}`);
      }
      for (const item of audit.facts.filter(({ verdict }) => verdict !== "entailed")) lines.push(`- ${item.assetId} · ${item.verdict === "contradicted" ? "与依据矛盾" : "依据不足"} · ${item.reason}`);
      for (const item of audit.factConflicts ?? []) lines.push(`- ${item.assetId ?? item.id} · ${factAuditLabels[item.kind]} · ${item.statement}`);
      for (const item of audit.atomicity?.filter(({ verdict }) => verdict !== "atomic") ?? []) lines.push(`- ${item.assetId} · 原子性未通过 · ${item.reason}`);
      for (const item of audit.repairChecks ?? []) {
        const original = evidence.atomicRepairs?.find(({ original }) => original.id === item.originalId)?.original;
        lines.push(`- 定向修订 · ${item.originalId}${item.replacementIds.length ? ` → ${item.replacementIds.join("、")}` : ""} · ${item.verdict === "equivalent" ? "组合语义等价" : "修订未通过"} · ${item.reason}`,
          ...(original ? [`  - 修订前：${original.description} · ${original.source_refs.join("、")}`] : []));
      }
      for (const item of audit.consumability?.filter(({ status }) => status === "blocked") ?? []) lines.push(`- ${item.assetId} · 下游不可消费 · ${item.reasons.join("；")}`);
    }
    if (evidence.factCoverage) {
      lines.push("", "### 事实复核", "", `- 原文片段 ${evidence.factCoverage.segments.length}，待复核 ${evidence.factCoverage.gaps.length} 项。`);
      for (const gap of evidence.factCoverage.gaps) lines.push(`- ${factAuditLabels[gap.kind]}：${gap.statement} · ${gap.evidence.map((item) => `${item.filename} ${item.locator}`).join("、")}`);
    }
    if (evidence.reviewChecklist) {
      lines.push("", `### Checklist ${evidence.reviewChecklist.version ?? ""}`, "");
      for (const item of evidence.reviewChecklist.entries) lines.push(`- ${item.rule_id}${item.ruleVersion ? `@${item.ruleVersion}` : ""} · ${item.disposition} · ${item.rationale}${item.finding_ids.length ? ` · ${item.finding_ids.join("、")}` : ""}`);
    }
    if (evidence.reviewFindings) {
      lines.push("", "### 反证记录", "");
      for (const failure of evidence.findingVerificationFailures ?? []) lines.push(`- ${failure.candidateId} · 技术核验失败 · 尝试 ${failure.attempts} 次 · ${failure.reason}`);
      for (const item of evidence.reviewFindings) lines.push(`- ${item.title} · ${item.verification_status}${item.assessment ? ` · ${findingLabels[item.assessment.classification]} · ${item.assessment.evidence_status}` : ""}${item.candidate_finding_ids?.length ? ` · ${item.candidate_finding_ids.join("、")}` : ""}`,
        ...(item.counterevidence.map((entry) => `  - 反证：${entry}`)),
        ...(item.verification_status === "rejected_answered" && item.assessment?.answer_quote ? [`  - 原文依据：${item.assessment.answer_quote}`] : []),
        ...(item.verification_evidence?.map((entry) => `  - 复核依据：${entry}`) ?? []),
        ...(item.assessment?.knowledge_refs.map((id) => `  - 知识证据：${evidence.knowledgeEvidence.find((hit) => hit.chunkId === id)?.filename ?? id} · ${id}`) ?? []));
    }
  }
  return `${lines.join("\n")}\n`;
}
