import { createHash } from "node:crypto";
import {
  RequirementAnalysisSchema,
  type AnalysisItemSchema,
  type IndexedRequirementAnalysis,
  type ModelRequirementAnalysis,
  type RequirementAnalysis,
  type V5Projection,
} from "./schema.js";
import type { RequirementContractAssetSchema } from "./contracts.js";
import { storedKnowledgeEntry, type FrozenKnowledgeEvidence } from "./retrieval.js";
import { isRequirementAuthority, isTechnicalRequirementSource, nativeTextParagraphs, validateSourceQuote, type createRequirementEvidenceIndex, type SourceFile } from "./sources.js";
import type { z } from "zod";

export class RequirementAnalysisValidationError extends Error {}

type AnalysisItem = z.infer<typeof AnalysisItemSchema>;

export function projectRequirementView<T extends { id: string; requirement_refs: string[] }>(
  item: T,
  requirementById: ReadonlyMap<string, Pick<AnalysisItem, "description" | "source_refs" | "confidence">>,
) {
  const requirement_refs = [...new Set(item.requirement_refs)];
  const atoms = requirement_refs.map((id) => {
    const atom = requirementById.get(id);
    if (!atom) throw new Error(`模型条目 ${item.id} 引用了不存在的需求项：${id}`);
    return atom;
  });
  return {
    ...item,
    requirement_refs,
    description: atoms.map(({ description }) => description).join("\n"),
    source_refs: [...new Set(atoms.flatMap(({ source_refs }) => source_refs))],
    confidence: Math.min(...atoms.map(({ confidence }) => confidence)),
  };
}

export function bindRequirementEvidence(
  result: IndexedRequirementAnalysis,
  evidence: ReturnType<typeof createRequirementEvidenceIndex>,
  files: SourceFile[],
): RequirementAnalysis {
  const selected = new Set<number>();
  const bind = <T extends { source_refs: number[] }>(item: T) => ({
    ...item,
    source_refs: [...new Set(item.source_refs)].map((number) => {
      selected.add(number);
      return `SRC-${number}`;
    }),
  });
  const authority = new Set(files.filter((file) => isRequirementAuthority(file) || isTechnicalRequirementSource(file)).map(({ id }) => id));
  const requirements = result.requirements.map((item) => {
    if (!item.source_refs.some((number) => authority.has(evidence.entries[number - 1]?.source_file_id))) {
      throw new Error(`需求分析条目 ${item.id} 缺少正式原文来源`);
    }
    return bind(item);
  });
  const requirementById = new Map(requirements.map((item) => [item.id, item]));
  const view = <T extends { id: string; requirement_refs: string[] }>(item: T) => projectRequirementView(item, requirementById);
  return attachRequirementSources({
    summary: null,
    features: result.features.map(bind),
    requirements,
    actors: result.actors.map(bind),
    business_rules: result.business_rules.map(view),
    flows: result.flows.map(view),
    states: result.states.map(view),
    constraints: result.constraints.map(view),
    exceptions: result.exceptions.map(view),
    open_questions: result.open_questions.map(bind),
    sources: evidence.entries.filter(({ number }) => selected.has(number)).map(({ number, source_file_id, locator_type, locator, excerpt }) => ({
      id: `SRC-${number}`, description: locator, origin: "explicit", source_refs: [], confidence: 1,
      source_file_id, locator_type, locator, excerpt,
    })),
  }, files);
}

const ADJACENT_EVIDENCE_RANGE_REGEX = /\[E(\d+)\]\s*[-–—~]\s*\[E(\d+)\]/g;
const SINGLE_BRACKET_EVIDENCE_REGEX = /\[E(\d+(?:\s*[-–—~,，、]\s*E?\d+)*)\]/g;

export function extractMarkdownCitations(markdown: string, maxEvidence: number, prefix: "E" | "K" = "E"): {
  citedNumbers: number[];
  invalidTokens: string[];
} {
  const valid: number[] = [];
  const invalid: string[] = [];
  const adjacent = prefix === "E" ? ADJACENT_EVIDENCE_RANGE_REGEX : /\[K(\d+)\]\s*[-–—~]\s*\[K(\d+)\]/g;
  const bracket = prefix === "E" ? SINGLE_BRACKET_EVIDENCE_REGEX : /\[K(\d+(?:\s*[-–—~,，、]\s*K?\d+)*)\]/g;
  const withoutAdjacentRanges = markdown.replace(adjacent, (full, startRaw: string, endRaw: string) => {
    const start = Number(startRaw);
    const end = Number(endRaw);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > maxEvidence || start > end || end - start > 50) {
      invalid.push(full);
    } else {
      for (let index = start; index <= end; index += 1) valid.push(index);
    }
    return "";
  });
  for (const match of withoutAdjacentRanges.matchAll(bracket)) {
    const body = match[1].replaceAll(prefix, "");
    const parts = body.split(/[,，、]/).map((part) => part.trim()).filter(Boolean);
    for (const part of parts) {
      const range = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(part);
      if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (start < 1 || end > maxEvidence || start > end || end - start > 50) {
          invalid.push(match[0]);
        } else {
          for (let index = start; index <= end; index += 1) valid.push(index);
        }
      } else {
        const value = Number(part);
        if (!Number.isInteger(value) || value < 1 || value > maxEvidence) invalid.push(match[0]);
        else valid.push(value);
      }
    }
  }
  return { citedNumbers: [...new Set(valid)].sort((a, b) => a - b), invalidTokens: [...new Set(invalid)] };
}

export function rewriteMarkdownCitations(markdown: string, maxEvidence: number): {
  rewritten: string;
  citedNumbers: number[];
  invalidTokens: string[];
} {
  const { citedNumbers, invalidTokens } = extractMarkdownCitations(markdown, maxEvidence);
  const withRangesRewritten = markdown.replace(ADJACENT_EVIDENCE_RANGE_REGEX, (full, startRaw: string, endRaw: string) => {
    const start = Number(startRaw);
    const end = Number(endRaw);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > maxEvidence || start > end || end - start > 50) {
      return full;
    }
    return `[SRC-${start}]–[SRC-${end}]`;
  });
  const rewritten = withRangesRewritten.replace(SINGLE_BRACKET_EVIDENCE_REGEX, (full, body: string) => {
    const parts = body.split(/[,，、]/).map((part) => part.trim()).filter(Boolean);
    const expanded: string[] = [];
    for (const part of parts) {
      const range = /^E?(\d+)\s*[-–—~]\s*E?(\d+)$/.exec(part);
      if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (start < 1 || end > maxEvidence || start > end || end - start > 50) return full;
        for (let index = start; index <= end; index += 1) expanded.push(`[SRC-${index}]`);
      } else {
        const value = Number(part.replace(/^E/, ""));
        if (!Number.isInteger(value) || value < 1 || value > maxEvidence) return full;
        expanded.push(`[SRC-${value}]`);
      }
    }
    return expanded.join(" ");
  });
  return { rewritten, citedNumbers, invalidTokens };
}

const DECISION_CATEGORY_LABELS = {
  missing: "缺失",
  ambiguity: "歧义",
  conflict: "冲突",
  conditional_risk: "条件性风险",
  rag_conflict: "存量/历史知识冲突",
  technical_design: "技术设计待定",
} as const;

const RESPONSIBILITY_LABELS = {
  product: "产品",
  business_policy: "业务制度",
  engineering: "研发",
  quality: "质量",
  unknown: "待确认",
} as const;

export function bindV5Projection(input: {
  projected: V5Projection;
  reportMarkdown: string;
  evidence: ReturnType<typeof createRequirementEvidenceIndex>;
  files: SourceFile[];
  contracts: Array<z.infer<typeof RequirementContractAssetSchema>>;
  retrievedKnowledge: ReadonlyMap<string, FrozenKnowledgeEvidence>;
  imageEvidenceNumbers: readonly number[];
}) {
  const { projected, reportMarkdown, evidence, files, contracts, retrievedKnowledge } = input;
  const maxEvidence = evidence.entries.length;
  const imageSet = new Set(input.imageEvidenceNumbers);
  const selected = new Set<number>();
  const citedKnowledge = new Set<string>();
  const warnings: string[] = [];

  const bindRefs = (owner: string, refs: number[]): string[] => {
    const unique = [...new Set(refs)];
    for (const value of unique) {
      if (!Number.isInteger(value) || value < 1 || value > maxEvidence) {
        throw new RequirementAnalysisValidationError(`${owner} 引用了不存在的证据编号 E${value}`);
      }
      selected.add(value);
    }
    return unique.map((value) => `SRC-${value}`);
  };

  const bindKnowledge = (owner: string, refs: string[]): string[] => {
    const unique = [...new Set(refs)];
    for (const chunkId of unique) {
      if (!retrievedKnowledge.has(chunkId)) {
        throw new RequirementAnalysisValidationError(`${owner} 引用了本次未检索到的项目知识片段 ${chunkId}`);
      }
      citedKnowledge.add(chunkId);
    }
    return unique;
  };

  const byRank = new Map([...retrievedKnowledge.values()].map((hit) => [hit.rank, hit]));
  const knowledgeCitations = extractMarkdownCitations(reportMarkdown, byRank.size, "K");
  if (knowledgeCitations.invalidTokens.length) {
    throw new RequirementAnalysisValidationError("专家报告引用了快照外的知识编号 " + knowledgeCitations.invalidTokens.join("、"));
  }
  for (const rank of knowledgeCitations.citedNumbers) {
    const hit = byRank.get(rank);
    if (!hit || hit.ref !== "K" + rank) throw new RequirementAnalysisValidationError("知识快照缺失或编号不一致 K" + rank);
    citedKnowledge.add(hit.chunkId);
  }
  const mdRewrite = rewriteMarkdownCitations(reportMarkdown, maxEvidence);
  if (mdRewrite.invalidTokens.length > 0) {
    warnings.push(`专家报告中存在越界引用标记（已原样保留未绑定）：${mdRewrite.invalidTokens.join("、")}`);
  }
  for (const value of mdRewrite.citedNumbers) selected.add(value);

  const usedIds = new Set<string>();
  const uniqueId = (preferred: string, prefix: string, ordinal: number): string => {
    const clean = preferred.trim() || `${prefix}-${String(ordinal).padStart(3, "0")}`;
    if (!usedIds.has(clean)) {
      usedIds.add(clean);
      return clean;
    }
    let suffix = 2;
    while (usedIds.has(`${clean}-${suffix}`)) suffix += 1;
    const resolved = `${clean}-${suffix}`;
    usedIds.add(resolved);
    return resolved;
  };

  const summaryRefs = bindRefs("executive_summary", projected.executive_summary.source_refs);
  const executiveSummary = {
    scope: projected.executive_summary.scope,
    readiness: projected.executive_summary.readiness,
    key_takeaways: projected.executive_summary.key_takeaways,
    source_refs: summaryRefs,
  };
  if (summaryRefs.length === 0 && maxEvidence > 0) selected.add(1);
  const summaryItem = {
    id: uniqueId("SUM-001", "SUM", 1),
    description: `${executiveSummary.scope}\n${executiveSummary.key_takeaways.map((point) => `- ${point}`).join("\n")}`,
    origin: "inferred" as const,
    source_refs: summaryRefs.length ? summaryRefs : ["SRC-1"],
    confidence: 0.9,
  };

  const actorIdMap = new Map<string, string>();
  const actors = projected.actors.map((actor, index) => {
    const id = uniqueId(actor.id, "ACT", index + 1);
    actorIdMap.set(actor.id, id);
    return {
      id,
      title: actor.name,
      description: `${actor.name}：${actor.description}`,
      origin: "explicit" as const,
      source_refs: bindRefs(id, actor.source_refs),
      confidence: 0.95,
    };
  });

  const capToReqId = new Map<string, string>();
  const seenFeatureKey = new Set<string>();
  const features: RequirementAnalysis["features"] = [];
  const requirements: RequirementAnalysis["requirements"] = [];

  for (const [index, cap] of projected.capabilities.entries()) {
    const capId = uniqueId(cap.id, "CAP", index + 1);
    const reqId = uniqueId(`REQ-${String(index + 1).padStart(3, "0")}`, "REQ", index + 1);
    capToReqId.set(cap.id, reqId);
    capToReqId.set(capId, reqId);
    const refs = bindRefs(capId, cap.source_refs);
    const validActors = [...new Set(cap.actor_refs.map((ref) => actorIdMap.get(ref)).filter((ref): ref is string => Boolean(ref)))];
    let featureName = cap.name.trim();
    const keyBase = `${cap.module.trim().toLocaleLowerCase()}\u0000`;
    if (seenFeatureKey.has(`${keyBase}${featureName.toLocaleLowerCase()}`)) {
      featureName = `${featureName}（${capId}）`;
    }
    seenFeatureKey.add(`${keyBase}${featureName.toLocaleLowerCase()}`);
    requirements.push({
      id: reqId,
      title: cap.name,
      description: `${cap.name}：${cap.description}`,
      origin: cap.origin,
      source_refs: refs,
      confidence: cap.origin === "explicit" ? 0.95 : 0.85,
      acceptance_criteria: cap.acceptance_criteria,
    });
    features.push({
      id: capId,
      name: featureName,
      module: cap.module,
      description: cap.description,
      actor_refs: validActors,
      requirement_refs: [reqId],
      origin: cap.origin,
      source_refs: refs,
      confidence: cap.origin === "explicit" ? 0.95 : 0.85,
    });
  }

  const business_rules: RequirementAnalysis["business_rules"] = [];
  const flows: RequirementAnalysis["flows"] = [];
  const states: RequirementAnalysis["states"] = [];
  const constraints: RequirementAnalysis["constraints"] = [];
  const exceptions: RequirementAnalysis["exceptions"] = [];

  for (const [index, rule] of projected.rules_and_contracts.entries()) {
    const id = uniqueId(rule.id, "RULE", index + 1);
    const refs = bindRefs(id, rule.source_refs);
    const kRefs = bindKnowledge(id, rule.knowledge_refs);
    const reqRefs = [...new Set(rule.capability_refs.map((ref) => capToReqId.get(ref)).filter((ref): ref is string => Boolean(ref)))];
    const baseItem = {
      id,
      title: rule.title,
      description: `${rule.title}：${rule.description}`,
      origin: rule.origin,
      source_refs: refs,
      confidence: rule.origin === "explicit" ? 0.95 : 0.85,
      ...(reqRefs.length ? { requirement_refs: reqRefs } : {}),
      ...(kRefs.length ? { knowledge_refs: kRefs } : {}),
    };
    if (rule.kind === "business_rule") business_rules.push(baseItem);
    else if (rule.kind === "flow") flows.push(baseItem);
    else if (rule.kind === "state_transition") states.push(baseItem);
    else if (rule.kind === "exception") exceptions.push(baseItem);
    else constraints.push(baseItem);
  }

  const open_questions: RequirementAnalysis["open_questions"] = projected.decision_items.map((item, index) => {
    const id = uniqueId(item.id, "DEC", index + 1);
    const refs = bindRefs(id, item.source_refs);
    const kRefs = bindKnowledge(id, item.knowledge_refs);
    if (item.category === "rag_conflict" && kRefs.length === 0) {
      throw new RequirementAnalysisValidationError(`${id} 标记为存量/历史知识冲突，但未引用实际检索到的知识片段`);
    }
    const distinctEvidence = new Set([...refs, ...kRefs]).size;
    let issueType: "missing" | "ambiguity" | "conflict" = item.category === "ambiguity"
      ? "ambiguity"
      : item.category === "conflict" || item.category === "rag_conflict"
        ? "conflict"
        : "missing";
    if (issueType === "conflict" && distinctEvidence < 2) {
      issueType = refs.length >= 1 ? "ambiguity" : "missing";
      warnings.push(`${id} 冲突证据不足两处，已降级为 ${issueType} 保留人工评审`);
    }
    if (issueType === "ambiguity" && refs.length === 0) {
      issueType = "missing";
    }
    const description = [
      `[${item.severity}] ${item.title}`,
      `分类：${DECISION_CATEGORY_LABELS[item.category]}（责任方：${RESPONSIBILITY_LABELS[item.responsibility]}）`,
      ...(kRefs.length ? [`知识证据：${kRefs.join("、")}`] : []),
      `触发场景：${item.trigger_scenario}`,
      `问题详情：${item.problem_detail}`,
      `业务影响：${item.business_impact}`,
      `待确认：${item.clarification_question}`,
      `建议选项：${item.recommendation}`,
    ].join("\n");
    return {
      id,
      title: item.title,
      description,
      issue_type: issueType,
      category: item.category,
      severity: item.severity,
      responsibility: item.responsibility,
      trigger_scenario: item.trigger_scenario,
      problem_detail: item.problem_detail,
      business_impact: item.business_impact,
      clarification_question: item.clarification_question,
      recommendation: item.recommendation,
      verification_note: item.verification_note,
      origin: item.origin,
      source_refs: refs,
      ...(kRefs.length ? { knowledge_refs: kRefs } : {}),
      confidence: item.origin === "explicit" ? 0.95 : 0.85,
    };
  });

  const filteredAnswered = projected.filtered_answered.map((entry) => {
    const refs = bindRefs(`filtered:${entry.title}`, entry.source_refs);
    if (entry.source_refs.some((num) => imageSet.has(num))) {
      warnings.push(`反证过滤项“${entry.title}”涉及图像证据，建议人工复核`);
    }
    return {
      title: entry.title,
      reason: entry.reason,
      answerQuote: entry.answer_quote,
      sourceRefs: refs,
    };
  });

  const knowledge_evidence = [...retrievedKnowledge.values()]
    .filter((hit) => citedKnowledge.has(hit.chunkId)).map(storedKnowledgeEntry);

  const sources = evidence.entries
    .filter(({ number }) => selected.has(number))
    .map(({ number, source_file_id, locator_type, locator, excerpt }) => ({
      id: `SRC-${number}`,
      description: locator,
      origin: "explicit" as const,
      source_refs: [],
      confidence: 1,
      source_file_id,
      locator_type,
      locator,
      excerpt,
    }));

  const document = attachRequirementSources({
    schema_version: "requirement-analysis/v5",
    report_markdown: mdRewrite.rewritten,
    executive_summary: executiveSummary,
    ...(knowledge_evidence.length ? { knowledge_evidence } : {}),
    ...(contracts.length ? { contracts } : {}),
    summary: summaryItem,
    features,
    requirements,
    actors,
    business_rules,
    flows,
    states,
    constraints,
    exceptions,
    open_questions,
    sources,
  }, files);

  const citedImageEvidence = [...selected].filter((num) => imageSet.has(num)).sort((a, b) => a - b);

  return {
    document,
    filteredAnswered,
    citedImageEvidence,
    citedKnowledgeIds: [...citedKnowledge],
    warnings,
  };
}

export function canonicalizeModelRequirementSources(
  result: ModelRequirementAnalysis,
  files: SourceFile[],
): ModelRequirementAnalysis {
  const fileById = new Map(files.map((file) => [file.id, file]));
  return {
    ...result,
    sources: result.sources.map((source) => {
      const file = fileById.get(source.source_file_id);
      if (!file) return source;
      if (file.parser === "native-text" && source.locator_type === "paragraph") {
        const paragraphMatch = source.locator.match(/段落\s*(\d+)/);
        const paragraphs = nativeTextParagraphs(file);
        let paragraphNumber = paragraphMatch ? Number(paragraphMatch[1]) : undefined;
        if (!paragraphNumber) {
          const normalizedExcerpt = source.excerpt.replace(/\s+/g, "").trim();
          const matches = normalizedExcerpt
            ? paragraphs.map((paragraph, index) => ({ paragraph, index }))
              .filter(({ paragraph }) => paragraph.replace(/\s+/g, "").includes(normalizedExcerpt))
            : [];
          if (matches.length !== 1) {
            throw new Error(`来源引用 ${source.id} 缺少可核对的段落编号，且摘录无法唯一反查原文段落`);
          }
          paragraphNumber = matches[0].index + 1;
        }
        const paragraph = paragraphs[paragraphNumber - 1];
        if (!paragraph) throw new Error(`来源引用 ${source.id} 使用了不存在的段落 ${paragraphNumber}`);
        return { ...source, locator: `段落 ${paragraphNumber}`, excerpt: paragraph };
      }
      if (!file.parsed || file.parser !== "docling") return source;
      const elementRef = source.locator.match(/#\/(?:texts|tables|pictures|key_value_items)\/\d+/)?.[0];
      if (!elementRef) throw new Error(`来源引用 ${source.id} 缺少 Docling 元素编号`);
      const element = file.parsed.elements.find((candidate) => candidate.ref === elementRef);
      if (!element) throw new Error(`来源引用 ${source.id} 使用了不存在的 Docling 元素 ${elementRef}`);
      if (element.pageNumbers.length === 0) {
        throw new Error(`来源引用 ${source.id} 的元素 ${elementRef} 没有 Docling 页码`);
      }
      const pages = element.pageNumbers.join("、");
      return { ...source, locator: `第 ${pages} 页 · ${elementRef}`, excerpt: element.text };
    }),
  };
}

function analysisEntries(result: RequirementAnalysis): Array<{
  section: string;
  item: AnalysisItem & { issue_type?: "missing" | "ambiguity" | "conflict"; knowledge_refs?: string[] };
}> {
  return [
    ...(result.summary ? [{ section: "summary", item: result.summary }] : []),
    ...result.features.map((item) => ({ section: "features", item })),
    ...result.requirements.map((item) => ({ section: "requirements", item })),
    ...result.actors.map((item) => ({ section: "actors", item })),
    ...result.business_rules.map((item) => ({ section: "business_rules", item })),
    ...result.flows.map((item) => ({ section: "flows", item })),
    ...result.states.map((item) => ({ section: "states", item })),
    ...result.constraints.map((item) => ({ section: "constraints", item })),
    ...result.exceptions.map((item) => ({ section: "exceptions", item })),
    ...result.open_questions.map((item) => ({ section: "open_questions", item })),
    ...result.sources.map((item) => ({ section: "sources", item })),
  ];
}

export function attachRequirementSources(
  result: ModelRequirementAnalysis & Partial<Pick<RequirementAnalysis, "schema_version" | "report_markdown" | "executive_summary" | "knowledge_evidence" | "contracts">>,
  files: SourceFile[],
): RequirementAnalysis {
  const byId = new Map(files.map((file) => [file.id, file]));
  const sources = result.sources.map((source) => {
    const file = byId.get(source.source_file_id);
    if (!file) throw new Error(`来源引用 ${source.id} 引用了未知文件 ${source.source_file_id}`);
    return {
      ...source,
      source_file_name: file.name,
      ...(file.origin?.authority ? { authority: { ...file.origin.authority, documentId: file.origin.externalId ?? "" } } : {}),
    };
  });
  return RequirementAnalysisSchema.parse({ ...result, sources });
}

export function validateRequirementAnalysis(result: RequirementAnalysis, files: SourceFile[], evidence?: ReturnType<typeof createRequirementEvidenceIndex>): void {
  validateRequirementReferences(result);
  validateFeatureReferences(result);
  validateRequirementSourceLocations(result, files, evidence);
  validateRequirementIssues(result);
  const fileHashes = new Map(files.map((file) => [file.id, file]));
  for (const contract of result.contracts ?? []) {
    const file = fileHashes.get(contract.sourceFileId);
    if (!file || file.name !== contract.filename || createHash("sha256").update(file.buffer).digest("hex") !== contract.sha256) {
      throw new Error(`结构化契约 ${contract.filename} 未匹配本轮原文件和哈希`);
    }
  }
  if (files.length > 1 && result.schema_version !== "requirement-analysis/v5") {
    validateSourcePriorityClaims(result);
  }
}

export function validateFeatureReferences(result: RequirementAnalysis): void {
  const actorIds = new Set(result.actors.map((item) => item.id));
  const requirementIds = new Set(result.requirements.map((item) => item.id));
  const identities = new Set<string>();
  for (const feature of result.features) {
    const identity = `${feature.module.trim().toLocaleLowerCase()}\u0000${feature.name.trim().toLocaleLowerCase()}`;
    if (identities.has(identity)) throw new Error(`功能清单存在重复项：${feature.module} / ${feature.name}`);
    identities.add(identity);
    const unknownActors = feature.actor_refs.filter((id) => !actorIds.has(id));
    if (unknownActors.length) throw new Error(`功能 ${feature.id} 引用了不存在的参与角色：${unknownActors.join("、")}`);
    const unknownRequirements = feature.requirement_refs.filter((id) => !requirementIds.has(id));
    if (unknownRequirements.length) throw new Error(`功能 ${feature.id} 引用了不存在的需求项：${unknownRequirements.join("、")}`);
  }
}

export function validateRequirementReferences(result: RequirementAnalysis): void {
  const entries = analysisEntries(result);
  const itemIds = new Set<string>();
  for (const { item } of entries) {
    if (itemIds.has(item.id)) throw new Error(`需求分析条目 ID 重复：${item.id}`);
    itemIds.add(item.id);
  }
  const sourceIds = new Set(result.sources.map((source) => source.id));
  for (const { section, item } of entries) {
    for (const ref of item.source_refs) {
      if (!sourceIds.has(ref)) throw new Error(`需求分析条目 ${item.id} 引用了不存在的原文来源 ${ref}`);
    }
    const missingQuestion = section === "open_questions" && "issue_type" in item && item.issue_type === "missing";
    const knowledgeBackedQuestion = section === "open_questions" && (item.knowledge_refs?.length ?? 0) > 0;
    if (!missingQuestion && !knowledgeBackedQuestion && item.description && item.source_refs.length === 0 && section !== "sources") {
      throw new Error(`需求分析条目 ${item.id} 缺少原文来源`);
    }
  }
}

export function validateRequirementSourceLocations(
  result: RequirementAnalysis,
  files: SourceFile[],
  evidence?: ReturnType<typeof createRequirementEvidenceIndex>,
): void {
  const fileById = new Map(files.map((file) => [file.id, file]));
  for (const source of result.sources) {
    const file = fileById.get(source.source_file_id);
    if (!file) throw new Error(`来源引用 ${source.id} 引用了未知文件`);
    if (source.source_file_name !== file.name) throw new Error(`来源引用 ${source.id} 的文件名不一致`);
    validateSourceQuote(file, source.locator_type, source.locator, source.excerpt, evidence);
  }
}

export function validateRequirementIssues(result: RequirementAnalysis): void {
  for (const question of result.open_questions) {
    const distinctEvidence = new Set([
      ...question.source_refs,
      ...(question.knowledge_refs ?? []),
    ]).size;
    if (question.issue_type === "conflict" && distinctEvidence < 2) {
      throw new Error(`冲突条目 ${question.id} 至少要关联相互矛盾的两处原文或知识证据；单处表述歧义请作为待确认问题保留，不标成冲突`);
    }
  }
}

const DOCUMENT_KIND = "(?:PRD|需求文档|补充说明|流程图|截图|来源|文档|制度|契约)";
const SOURCE_PRIORITY_PATTERN = new RegExp([
  `${DOCUMENT_KIND}\\s*(?:的(?:规定|版本|内容)\\s*)?(?:优先于|覆盖)\\s*${DOCUMENT_KIND}`,
  `优先(?:采用|采信|使用|参照)\\s*${DOCUMENT_KIND}`,
  `(?:以\\s*)?${DOCUMENT_KIND}\\s*(?:的(?:规定|版本|内容)\\s*)?为准`,
  `${DOCUMENT_KIND}\\s*优先(?:[。；;，,！？!?]|$)`,
  `来源优先级\\s*(?:为|是|[：:])`,
].join("|"), "i");
const NEGATED_PRIORITY_PATTERN = /(?:不存在|没有|不设|不假设|未定义|不得).{0,12}(?:来源)?优先/;
const PRIORITY_QUESTION_PATTERN = /^(?:待确认[：:]\s*)?(?:请(?:确认|明确)|是否|应以哪|哪个|哪份)|[?？]$/;

function isSourcePriorityClaim(description: string): boolean {
  return (description.match(/[^。!?！？\r\n]+[。!?！？]?/g) ?? []).some((part) => {
    const sentence = part.trim();
    return SOURCE_PRIORITY_PATTERN.test(sentence) && !NEGATED_PRIORITY_PATTERN.test(sentence) && !PRIORITY_QUESTION_PATTERN.test(sentence);
  });
}

export function validateSourcePriorityClaims(
  result: RequirementAnalysis,
  approvedRules: readonly string[] = [],
): void {
  const sourceById = new Map(result.sources.map((source) => [source.id, source]));
  for (const { section, item } of analysisEntries(result)) {
    if (section === "sources" || !isSourcePriorityClaim(item.description) || approvedRules.includes(item.description)) continue;
    const evidenceText = item.source_refs
      .map((reference) => sourceById.get(reference)?.excerpt ?? "")
      .join("\n");
    if (section === "open_questions") {
      const normalize = (value: string) => value.replace(/\s+/g, "");
      const cited = normalize(evidenceText);
      const claimsOutsideQuotes = item.description.replace(/^已有规定[：:].*$/gm, (line) =>
        line.replace(/“([^”\r\n]+)”|「([^」\r\n]+)」/g, (match, chinese: string | undefined, corner: string | undefined) =>
          cited.includes(normalize(chinese ?? corner ?? "")) ? "〔可核对的引文〕" : match));
      if (!isSourcePriorityClaim(claimsOutsideQuotes)) continue;
    }
    if (item.origin !== "explicit" || item.source_refs.length === 0) {
      throw new Error(`条目 ${item.id} 声明了来源优先级，但没有已批准规则或明确原文证据`);
    }
    if (!isSourcePriorityClaim(evidenceText)) {
      throw new Error(`条目 ${item.id} 声明了来源优先级，但关联原文没有该规则`);
    }
  }
}
