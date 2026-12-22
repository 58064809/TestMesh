import { z } from "zod";
import { nativeTextParagraphs, type SourceFile } from "./sources.js";
import { ProjectKnowledgeAuthorityInputSchema } from "../project-config/schema.js";
import { RequirementContractAssetSchema } from "./contracts.js";
import { FrozenKnowledgeChunkSchema } from "./retrieval.js";
export { FrozenKnowledgeChunkSchema };

export const DecisionCategorySchema = z.enum([
  "missing",
  "ambiguity",
  "conflict",
  "conditional_risk",
  "rag_conflict",
  "technical_design",
]);

export const DecisionSeveritySchema = z.enum(["P0", "P1", "P2"]);
export const DecisionResponsibilitySchema = z.enum(["product", "business_policy", "engineering", "quality", "unknown"]);

export type DecisionCategory = z.infer<typeof DecisionCategorySchema>;

export const MANDATORY_DECISION_CATEGORIES = new Set<DecisionCategory>([
  "missing",
  "ambiguity",
  "conflict",
  "rag_conflict",
]);

export { isAdvisoryDecisionCategory, isAdvisoryDecisionItem, requiresPrdRevisionForDecision } from "./decision-policy.js";

export const AnalysisItemSchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  origin: z.enum(["explicit", "inferred"]),
  source_refs: z.array(z.string().min(1)),
  confidence: z.number().min(0).max(1),
  title: z.string().min(1).optional(),
  knowledge_refs: z.array(z.string().min(1)).optional(),
}).strict();

export const OpenQuestionSchema = AnalysisItemSchema.extend({
  issue_type: z.enum(["missing", "ambiguity", "conflict"]),
  category: DecisionCategorySchema.optional(),
  severity: DecisionSeveritySchema.optional(),
  responsibility: DecisionResponsibilitySchema.optional(),
  trigger_scenario: z.string().optional(),
  problem_detail: z.string().optional(),
  business_impact: z.string().optional(),
  clarification_question: z.string().optional(),
  recommendation: z.string().optional(),
  verification_note: z.string().optional(),
}).strict();

export const FeatureItemSchema = AnalysisItemSchema.extend({
  name: z.string().min(1),
  module: z.string().min(1),
  actor_refs: z.array(z.string().min(1)),
  requirement_refs: z.array(z.string().min(1)),
}).strict();

const StateTransitionSchema = z.object({
  entity: z.string().min(1),
  from: z.string().nullable(),
  event: z.string().nullable(),
  guard: z.string().nullable(),
  to: z.string().nullable(),
  effect: z.string().nullable(),
  kind: z.enum(["transition", "forbidden", "state_only"]),
  domain: z.enum(["business", "client_display", "session"]).optional(),
}).strict();

const BusinessRuleDetailsSchema = z.object({
  entity: z.string().nullable(),
  precondition: z.string().nullable(),
  trigger: z.string().nullable(),
  effect: z.string().nullable(),
  failure: z.string().nullable(),
  invariants: z.array(z.string()),
  external_dependency: z.string().nullable(),
}).strict();

const FlowDetailsSchema = z.object({
  entity: z.string().nullable(),
  trigger: z.string().nullable(),
  preconditions: z.array(z.string()),
  steps: z.array(z.string()),
  branches: z.array(z.string()),
  termination: z.string().nullable(),
}).strict();

const RuntimeContractDetailSchema = z.object({
  kind: z.enum(["output_field", "tool_invocation", "tool_prohibition", "trusted_context"]),
  name: z.string().min(1),
  type: z.string().nullable(),
  required: z.boolean().nullable(),
  allowedValues: z.array(z.string()),
  trigger: z.string().nullable(),
  preconditions: z.array(z.string()),
  inputAuthority: z.string().nullable(),
  resultRule: z.string().nullable(),
}).strict();

export const ExecutiveSummarySchema = z.object({
  scope: z.string().min(1),
  readiness: z.enum(["ready", "needs_clarification", "high_risk"]),
  key_takeaways: z.array(z.string().min(1)).min(1),
  source_refs: z.array(z.string().min(1)),
}).strict();

export const ModelSourceSchema = AnalysisItemSchema.extend({
  source_file_id: z.string().min(1),
  locator_type: z.enum(["page", "paragraph", "image", "limited"]),
  locator: z.string().describe("Docling 返回的真实页码或元素定位，不得推测"),
  excerpt: z.string().describe("从该定位下单个 Docling 元素逐字复制的原文；不得改写、拼接或使用省略号"),
}).strict();

const DOCLING_ELEMENT_LOCATOR_PATTERN = /(?:第\s*)?\d+\s*页.*#\/(?:texts|tables|pictures|key_value_items)\/\d+/;

const modelSourceFields = {
  ...AnalysisItemSchema.shape,
  excerpt: z.string(),
};

function analysisFields<T extends z.ZodType<string | number>>(reference: T) {
  const item = AnalysisItemSchema.extend({ source_refs: z.array(reference) });
  const view = item.extend({ requirement_refs: z.array(z.string().min(1)).min(1).optional() });
  return {
    summary: item.nullable(),
    features: z.array(FeatureItemSchema.extend({ source_refs: item.shape.source_refs })),
    requirements: z.array(item.extend({ acceptance_criteria: z.array(z.string()) })),
    actors: z.array(item),
    business_rules: z.array(view.extend({ rule_details: BusinessRuleDetailsSchema.optional() })),
    flows: z.array(view.extend({ flow_details: FlowDetailsSchema.optional() })),
    states: z.array(view.extend({ transition: StateTransitionSchema.optional() })),
    constraints: z.array(view.extend({ runtime_contract: RuntimeContractDetailSchema.nullable().optional() })),
    exceptions: z.array(view),
    open_questions: z.array(OpenQuestionSchema.extend({ source_refs: item.shape.source_refs })),
  };
}

const documentFields = analysisFields(z.string().min(1));

export function createModelRequirementAnalysisSchema(sources: readonly SourceFile[]) {
  if (sources.length === 0) throw new Error("至少需要一个来源才能构建 RequirementAnalysis Schema");
  const variants: z.ZodType[] = [];
  for (const source of sources) {
    const base = {
      ...modelSourceFields,
      source_file_id: z.literal(source.id),
    };
    if (source.capability === "page") {
      const locator = z.string().regex(
        DOCLING_ELEMENT_LOCATOR_PATTERN,
        "Docling 定位必须同时包含真实页码和元素编号，例如“第 3 页 · #/texts/12”",
      );
      variants.push(
        z.object({ ...base, locator_type: z.literal("page"), locator }).strict(),
        z.object({ ...base, locator_type: z.literal("image"), locator }).strict(),
      );
    } else if (source.capability === "paragraph") {
      const paragraphCount = source.parser === "native-text" ? nativeTextParagraphs(source).length : 0;
      const numberedParagraph = z.string().regex(/^段落 [1-9][0-9]*$/, "使用 read_source 给出的段落定位");
      const locator = source.parser !== "native-text" ? z.string().min(1)
        : paragraphCount > 0 && paragraphCount <= 100
          ? z.enum(Array.from({ length: paragraphCount }, (_, index) => `段落 ${index + 1}`) as [string, ...string[]])
          : numberedParagraph;
      variants.push(z.object({
        ...base,
        locator_type: z.literal("paragraph"),
        locator,
      }).strict());
    } else if (source.capability === "image") {
      variants.push(z.object({
        ...base,
        locator_type: z.literal("image"),
        locator: z.string().min(1),
      }).strict());
    } else {
      variants.push(z.object({
        ...base,
        locator_type: z.literal("limited"),
        locator: z.string(),
      }).strict());
    }
  }
  const sourceSchema = variants.length === 1
    ? variants[0]
    : z.union(variants as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  return z.object({
    ...documentFields,
    sources: z.array(sourceSchema),
  }).strict();
}

export function createV5ProjectionSchema(evidenceCount: number) {
  const eRef = z.number().int().min(1).max(evidenceCount).describe("原文标记 [E#] 中的整数编号");
  return z.object({
    executive_summary: z.object({
      scope: z.string().min(1),
      readiness: z.enum(["ready", "needs_clarification", "high_risk"]),
      key_takeaways: z.array(z.string().min(1)).min(1),
      source_refs: z.array(eRef),
    }).strict(),
    actors: z.array(z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      description: z.string().min(1),
      source_refs: z.array(eRef).min(1),
    }).strict()),
    capabilities: z.array(z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      module: z.string().min(1),
      actor_refs: z.array(z.string().min(1)),
      description: z.string().min(1),
      acceptance_criteria: z.array(z.string().min(1)),
      origin: z.enum(["explicit", "inferred"]),
      source_refs: z.array(eRef).min(1),
    }).strict()),
    rules_and_contracts: z.array(z.object({
      id: z.string().min(1),
      kind: z.enum(["business_rule", "flow", "state_transition", "interface_contract", "constraint", "exception"]),
      title: z.string().min(1),
      description: z.string().min(1),
      capability_refs: z.array(z.string().min(1)),
      origin: z.enum(["explicit", "inferred"]),
      source_refs: z.array(eRef).min(1),
      knowledge_refs: z.array(z.string().min(1)),
    }).strict()),
    decision_items: z.array(z.object({
      id: z.string().min(1),
      category: DecisionCategorySchema,
      severity: DecisionSeveritySchema,
      responsibility: DecisionResponsibilitySchema,
      title: z.string().min(1),
      trigger_scenario: z.string().min(1),
      problem_detail: z.string().min(1),
      business_impact: z.string().min(1),
      clarification_question: z.string().min(1),
      recommendation: z.string().min(1),
      origin: z.enum(["explicit", "inferred"]),
      source_refs: z.array(eRef),
      knowledge_refs: z.array(z.string().min(1)),
      verification_note: z.string().min(1),
    }).strict()),
    filtered_answered: z.array(z.object({
      title: z.string().min(1),
      reason: z.string().min(1),
      answer_quote: z.string().min(1),
      source_refs: z.array(eRef).min(1),
    }).strict()),
  }).strict();
}

export type V5Projection = z.infer<ReturnType<typeof createV5ProjectionSchema>>;

export function createIndexedRequirementAnalysisSchema(evidenceCount: number) {
  const fields = analysisFields(z.number().int().min(1).max(evidenceCount).describe("正文标记 [E#] 中的整数编号"));
  const view = z.object({
    id: z.string().min(1),
    origin: z.enum(["explicit", "inferred"]),
    requirement_refs: z.array(z.string().min(1)).min(1),
  }).strict();
  return z.object({
    ...fields,
    summary: z.null(),
    business_rules: z.array(view.extend({ rule_details: BusinessRuleDetailsSchema })),
    flows: z.array(view.extend({ flow_details: FlowDetailsSchema })),
    states: z.array(view.extend({ transition: StateTransitionSchema.required({ domain: true }) })),
    constraints: z.array(view.extend({ runtime_contract: RuntimeContractDetailSchema.nullable() })),
    exceptions: z.array(view),
  }).strict();
}

export type IndexedRequirementAnalysis = z.infer<ReturnType<typeof createIndexedRequirementAnalysisSchema>>;

export const ModelRequirementAnalysisSchema = z.object({
  ...documentFields,
  sources: z.array(ModelSourceSchema),
}).strict();

const StoredRequirementAnalysisSchema = z.object({
  schema_version: z.literal("requirement-analysis/v5").optional(),
  report_markdown: z.string().optional(),
  executive_summary: ExecutiveSummarySchema.optional(),
  knowledge_evidence: z.array(FrozenKnowledgeChunkSchema).optional(),
  ...documentFields,
  contracts: z.array(RequirementContractAssetSchema).optional(),
  sources: z.array(ModelSourceSchema.extend({
    source_file_name: z.string().min(1),
    authority: ProjectKnowledgeAuthorityInputSchema.safeExtend({
      documentId: z.string(),
      approvedBy: z.string(),
      approvedAt: z.string(),
    }).optional(),
  })),
}).strict();

export const RequirementAnalysisSchema = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || "features" in value) return value;
  return { ...value, features: [] };
}, StoredRequirementAnalysisSchema);

export type ModelRequirementAnalysis = z.infer<typeof ModelRequirementAnalysisSchema>;
export type RequirementAnalysis = z.infer<typeof RequirementAnalysisSchema>;
