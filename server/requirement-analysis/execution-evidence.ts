import { z } from "zod";
import { MaterialRegistryEntrySchema } from "./materials.js";
import { FrozenKnowledgeChunkSchema } from "./retrieval.js";

export const ToolExecutionEvidenceSchema = z.object({
  name: z.string().min(1),
  callId: z.string(),
  status: z.enum(["success", "error"]),
  arguments: z.string(),
  outputPreview: z.string(),
  durationMs: z.number().nonnegative().optional(),
}).strict();

export const FilteredAnsweredSchema = z.object({
  title: z.string().min(1),
  reason: z.string().min(1),
  answerQuote: z.string().min(1),
  sourceRefs: z.array(z.string().min(1)),
}).strict();

export const MultimodalEvidenceSchema = z.object({
  attachedImagesCount: z.number().int().nonnegative(),
  imageEvidenceNumbers: z.array(z.number().int().positive()),
  citedImageEvidence: z.array(z.number().int().positive()),
  attachedImages: z.array(z.object({
    sourceFileId: z.string().min(1),
    pageNumber: z.number().int().positive().optional(),
    sha256: z.string().min(1),
    evidenceNumbers: z.array(z.number().int().positive()),
  }).strict()).optional(),
}).strict();

// Read-only permissive schemas for historical v4 execution_json records in PostgreSQL.
const LegacyQualityGateSchema = z.object({
  name: z.string(),
  status: z.enum(["passed", "blocked"]),
  refs: z.array(z.string()),
}).passthrough();

const LegacyQualityAuditSchema = z.object({
  facts: z.array(z.record(z.string(), z.unknown())).optional(),
  coverage: z.array(z.record(z.string(), z.unknown())).optional(),
  atomicity: z.array(z.record(z.string(), z.unknown())).optional(),
  repairChecks: z.array(z.record(z.string(), z.unknown())).optional(),
  consumability: z.array(z.record(z.string(), z.unknown())).optional(),
  factConflicts: z.array(z.record(z.string(), z.unknown())).optional(),
  gates: z.array(LegacyQualityGateSchema),
}).passthrough();

export const RequirementRuntimeEvidenceSchema = z.object({
  sourceMode: z.enum(["manual_upload", "feishu_mcp_simulated", "feishu_mcp_live"]),
  project: z.object({ id: z.string(), name: z.string(), boundKnowledgeDocuments: z.number().int().nonnegative() }).strict().optional(),
  promptPackageSha256: z.string().min(1),
  promptVersion: z.string().min(1),
  outputSchema: z.string().optional(),
  responseSchemaSha256: z.string().optional(),
  evidenceIndexSha256: z.string().optional(),
  workflowSha256: z.string().optional(),
  reasoningEffort: z.record(z.string(), z.string()).optional(),
  extractionCoverage: z.object({ initialRequirements: z.number().int(), recoveredIds: z.array(z.string()) }).strict().optional(),
  rules: z.array(z.object({
    id: z.string(), version: z.string(), severity: z.enum(["hard", "guidance"]), sha256: z.string().optional(),
    title: z.string().optional(), content: z.string().optional(), source: z.string().optional(), appliesTo: z.array(z.string()).optional(),
  }).strict()),
  selectedSkills: z.array(z.object({
    id: z.string(), version: z.string(), reason: z.string(), description: z.string().optional(), sha256: z.string().optional(), content: z.string().optional(),
  }).strict()),
  inputAssets: z.array(z.object({
    sourceFileId: z.string(), filename: z.string(), mimeType: z.string(), scope: z.enum(["attachment", "knowledge"]),
    byteSize: z.number().int().nonnegative(), sha256: z.string(), provider: z.enum(["manual_upload", "feishu_mcp", "project_knowledge"]),
    mode: z.enum(["live", "simulated"]), revision: z.string().optional(), externalId: z.string().optional(), materialRole: z.string().optional(),
    materialPriority: z.number().int().optional(),
  }).strict()).optional(),
  llm: z.object({
    model: z.string(), callCount: z.number().int().nonnegative(), inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(), totalTokens: z.number().int().nonnegative(), durationMs: z.number().nonnegative(),
  }).strict().optional(),
  skillEvidence: z.array(z.object({
    skillId: z.string(), mounted: z.boolean(), loaded: z.boolean(), loadCallIds: z.array(z.string()),
    modelInput: z.object({ catalogMetadata: z.boolean(), instructionBody: z.boolean() }).strict().optional(),
    applicationEvidence: z.enum(["recorded", "not_recorded"]), note: z.string(),
  }).strict()).optional(),
  ruleEvaluations: z.array(z.object({
    ruleId: z.string(), compiled: z.boolean(), evaluation: z.enum(["passed", "blocked", "not_observed"]), evidence: z.string(),
  }).strict()).optional(),
  workflow: z.array(z.object({
    node: z.string(), label: z.string(), status: z.enum(["completed", "skipped", "failed", "waiting_review"]),
    startedAt: z.string(), completedAt: z.string().optional(), durationMs: z.number().nonnegative().optional(), detail: z.string(),
  }).strict()).optional(),
  availableTools: z.array(z.string()),
  filteredAnswered: z.array(FilteredAnsweredSchema).optional(),
  multimodal: MultimodalEvidenceSchema.optional(),
  stageTimings: z.object({
    stage1Ms: z.number().nonnegative(),
    stage2Ms: z.number().nonnegative(),
    stage3Ms: z.number().nonnegative(),
  }).strict().optional(),
  validationWarnings: z.array(z.string()).optional(),
  // Historical v4 read-only optional fields
  reviewFindings: z.array(z.record(z.string(), z.unknown())).optional(),
  findingVerificationFailures: z.array(z.object({ candidateId: z.string(), attempts: z.number().int().positive(), reason: z.string() }).strict()).optional(),
  openReviewNotes: z.array(z.string()).optional(),
  reviewProfile: z.record(z.string(), z.unknown()).optional(),
  materialRegistry: z.array(MaterialRegistryEntrySchema).optional(),
  runId: z.string().optional(),
  openReviewEnabled: z.boolean().optional(),
  qualityAudit: LegacyQualityAuditSchema.optional(),
  atomicRepairs: z.array(z.record(z.string(), z.unknown())).optional(),
  analysisNotes: z.array(z.record(z.string(), z.unknown())).optional(),
  factCoverage: z.record(z.string(), z.unknown()).optional(),
  reviewChecklist: z.record(z.string(), z.unknown()).optional(),
  toolExecutions: z.array(ToolExecutionEvidenceSchema),
  knowledgeEvidence: z.array(FrozenKnowledgeChunkSchema),
  rag: z.object({
    enabled: z.boolean(), retrievalAttempted: z.boolean(), reason: z.string(),
    state: z.enum(["not_configured", "configured_not_retrieved", "retrieved_no_result", "retrieved_result", "cited"]).optional(),
    queries: z.array(z.object({ query: z.string(), candidateCount: z.number().int().nonnegative(), returnedChunkIds: z.array(z.string()) }).strict()).optional(),
    returnedToAgentChunkIds: z.array(z.string()).optional(),
    citedChunkIds: z.array(z.string()).optional(),
  }).strict().optional(),
}).strict();

export type ToolExecutionEvidence = z.infer<typeof ToolExecutionEvidenceSchema>;
export type RequirementRuntimeEvidence = z.infer<typeof RequirementRuntimeEvidenceSchema>;
