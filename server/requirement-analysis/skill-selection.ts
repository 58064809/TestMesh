import { extensionOf, type SourceFile } from "./sources.js";

export interface SkillActivationDecision {
  skill_id: string;
  applicable: boolean;
  reason: string;
}

const CONTRACT_ROLES = new Set(["openapi", "openapi_contract", "tool_registry", "contract", "runtime_prompt", "prompt"]);

export function selectRequirementAnalysisSkills(
  sources: SourceFile[],
): SkillActivationDecision[] {
  const inspectableText = sources
    .filter((source) => [".txt", ".md", ".json", ".yaml", ".yml", ".html", ".xml"].includes(extensionOf(source.name)))
    .map((source) => source.buffer.toString("utf8"))
    .join("\n");

  const hasContractRole = sources.some((source) => CONTRACT_ROLES.has(source.origin?.materialRole ?? ""));
  const hasContractFile = sources.some((source) => /\.(json|ya?ml)$/i.test(source.name));
  const hasContractSignal = hasContractRole || hasContractFile
    || /openapi|swagger|tool_calls|json\s*schema|请求字段|响应字段|错误码|接口契约|工具调用/i.test(inspectableText);

  const hasMultiDoc = sources.length >= 2;

  return [
    {
      skill_id: "contract-extraction",
      applicable: hasContractSignal,
      reason: hasContractRole || hasContractFile
        ? "输入包含接口/工具/Schema 契约资料，启用专项契约审查"
        : hasContractSignal
          ? "文本出现接口字段、工具调用或错误码契约信号"
          : "当前材料无外部接口或结构化工具契约信号",
    },
    {
      skill_id: "source-conflict-analysis",
      applicable: hasMultiDoc,
      reason: hasMultiDoc
        ? `本次联合审查 ${sources.length} 份来源资料，启用跨文档权威与冲突分析`
        : "单份来源材料无需跨文档权威冲突比对",
    },
  ];
}
