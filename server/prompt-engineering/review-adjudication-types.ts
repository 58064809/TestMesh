import { isAIMessage, type BaseMessage } from "@langchain/core/messages";
import type { LLMResult } from "@langchain/core/outputs";
import { z } from "zod";

export const CandidateFindingSchema = z.object({
  id: z.string().min(1),
  classification: z.enum(["explicit_open_issue", "review_question", "conditional_risk"]),
  issue_type: z.enum(["missing", "ambiguity", "conflict"]),
  description: z.string().min(1),
  origin: z.enum(["explicit", "inferred"]),
  source_refs: z.array(z.string().min(1)),
  confidence: z.number().min(0).max(1),
}).strict();

export const CandidateRequirementReviewSchema = z.object({
  findings: z.array(CandidateFindingSchema),
}).strict().superRefine((value, context) => {
  for (const [index, finding] of value.findings.entries()) {
    if (finding.classification === "explicit_open_issue" && finding.origin !== "explicit") {
      context.addIssue({ code: "custom", path: ["findings", index, "origin"], message: "原文已披露事项必须标记 explicit" });
    }
    if (finding.classification !== "explicit_open_issue" && finding.origin !== "inferred") {
      context.addIssue({ code: "custom", path: ["findings", index, "origin"], message: "主动审查发现必须标记 inferred" });
    }
    if (finding.issue_type === "ambiguity" && finding.source_refs.length < 1) {
      context.addIssue({ code: "custom", path: ["findings", index, "source_refs"], message: "歧义至少需要一条来源" });
    }
    if (finding.issue_type === "conflict" && new Set(finding.source_refs).size < 2) {
      context.addIssue({ code: "custom", path: ["findings", index, "source_refs"], message: "冲突至少需要两条不同来源" });
    }
  }
});

export type CandidateRequirementReview = z.infer<typeof CandidateRequirementReviewSchema>;

export function usageFromLLMResult(output: LLMResult): { inputTokens: number; outputTokens: number; totalTokens: number } {
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const generation of output.generations.flat()) {
    if (!("message" in generation)) continue;
    const message = generation.message as BaseMessage;
    if (!isAIMessage(message) || !message.usage_metadata) continue;
    usage = {
      inputTokens: usage.inputTokens + (message.usage_metadata.input_tokens ?? 0),
      outputTokens: usage.outputTokens + (message.usage_metadata.output_tokens ?? 0),
      totalTokens: usage.totalTokens + (message.usage_metadata.total_tokens ?? 0),
    };
  }
  return usage;
}
