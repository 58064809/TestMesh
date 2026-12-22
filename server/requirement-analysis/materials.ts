import { z } from "zod";
import { knowledgeAuthorityStatus, projectKnowledgeDate } from "../project-config/schema.js";
import { isRequirementAuthority, type SourceFile } from "./sources.js";

const roles = ["prd", "policy", "prompt", "openapi", "tool_registry", "example", "faq", "release_note", "demo_data", "other"] as const;
const Role = z.enum(roles);
export const MaterialRegistryEntrySchema = z.object({
  materialId: z.string(), name: z.string(), role: Role,
  authority: z.enum(["authoritative", "supplemental", "example_only", "historical_reference"]),
  priority: z.number().int().nullable(), version: z.string().nullable(),
  effectiveStatus: z.enum(["active", "scheduled", "expired", "unspecified"]),
  sourceChannel: z.enum(["manual_upload", "feishu_mcp", "project_knowledge"]),
  includedInPrimaryContext: z.boolean(),
}).strict();

export function registerRequirementMaterials(sources: SourceFile[]): z.infer<typeof MaterialRegistryEntrySchema>[] {
  const date = projectKnowledgeDate();
  return sources.map((source) => {
    const origin = source.origin;
    const declared = origin?.materialRole;
    const authority = origin?.authority;
    const role = Role.safeParse(declared);
    const normalizedRole = role.success ? role.data
      : declared === "runtime_prompt" ? "prompt"
      : declared === "openapi_contract" ? "openapi"
      : declared === "business_rule" ? "policy"
      : !declared && source.scope === "attachment" ? "prd" : "other";
    return {
      materialId: source.id, name: source.name, role: normalizedRole,
      authority: normalizedRole === "example" || normalizedRole === "faq" || normalizedRole === "demo_data" ? "example_only"
        : isRequirementAuthority(source) ? "authoritative"
        : declared?.startsWith("historical_") ? "historical_reference" : "supplemental",
      priority: origin?.materialPriority ?? null, version: authority?.revision ?? origin?.revision ?? null,
      effectiveStatus: authority ? z.enum(["active", "scheduled", "expired"]).parse(knowledgeAuthorityStatus(authority, date)) : "unspecified",
      sourceChannel: origin?.provider ?? "manual_upload", includedInPrimaryContext: true,
    };
  });
}
