import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { DocumentParser } from "../server/document-parsing/docling.js";
import type { KnowledgeService } from "../server/knowledge/service.js";
import { createAnalysisPostgresResources } from "../server/requirement-analysis/postgres.js";
import { createOpenAITestDesignModel } from "../server/test-design/agent.js";
import { ASSET_SCHEMA_VERSIONS, PROMPT_VERSIONS, TestConditionSetDocumentSchema } from "../server/test-design/asset-contracts.js";
import { BaselineSnapshotSchema, TestDesignSchema, type TestDesign } from "../server/test-design/schema.js";
import { TestDesignService } from "../server/test-design/service.js";
import { runTestConditionAgent } from "../server/test-design/test-condition-agent.js";
import { TestModelService } from "../server/test-design/test-model-service.js";
import { buildSmartShoppingSimulationReference } from "../server/test-design/simulation-reference.js";
import { validateTestDesign } from "../server/test-design/validation.js";
import { EvaluationSampleService } from "../server/ai-quality/evaluation-samples.js";

const BASELINE_ID = process.env.TESTMESH_BASELINE_ID || "d817243c-6910-4cc4-bb2a-fc52bbd876f0";
const REVIEWER = "受控演示评审（非生产人工签署）";
const USE_CONTROLLED_REFERENCE = process.env.TESTMESH_CONTROLLED_REFERENCE === "true";
const outputPath = path.resolve("evaluation", "full-quality-pipeline-latest.json");

const unavailableParser: DocumentParser = {
  async parse() { throw new Error("文本 PRD 不应调用 Docling"); },
};
const unusedKnowledgeService = { search: async () => [] } as unknown as KnowledgeService;

async function main() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("缺少 OPENAI_API_KEY");
  const resources = await createAnalysisPostgresResources();
  try {
    const baselineResult = await resources.requirementAnalysisStore.getBaseline(BASELINE_ID);
    const baseline = BaselineSnapshotSchema.parse(baselineResult.snapshot);

    let approvedModel = (await resources.testModelStore.listApprovedVersions(BASELINE_ID))[0];
    if (!approvedModel) {
      const record = USE_CONTROLLED_REFERENCE
        ? await resources.testModelStore.create({
          baselineId: BASELINE_ID,
          model: "controlled-reference/smart-shopping-v1",
          document: buildSmartShoppingSimulationReference(BASELINE_ID, baseline),
        })
        : (await new TestModelService(
          resources.requirementAnalysisStore,
          resources.testModelStore,
          unavailableParser,
          unusedKnowledgeService,
          resources.projectConfigStore,
          resources.promptPackageStore,
        ).generate({ baselineId: BASELINE_ID, apiKey, requestedBy: "controlled-demo" })).record;
      const version = await resources.testModelStore.approve(record.id, REVIEWER, record.contentSha256);
      approvedModel = await resources.testModelStore.getApprovedVersion(version.id);
    }

    let approvedConditions = (await resources.testConditionStore.listApprovedVersions(BASELINE_ID))[0];
    if (!approvedConditions || approvedConditions.record.approvedTestModelVersionId !== approvedModel.record.id) {
      const generated = USE_CONTROLLED_REFERENCE ? null : await runTestConditionAgent({
          baselineId: BASELINE_ID, baseline, approvedModel: approvedModel.snapshot,
          model: createOpenAITestDesignModel(apiKey), requestedBy: "controlled-demo",
        });
      const record = await resources.testConditionStore.create({
        baselineId: BASELINE_ID,
        approvedTestModelVersionId: approvedModel.record.id,
        document: TestConditionSetDocumentSchema.parse({
          schemaVersion: ASSET_SCHEMA_VERSIONS.testCondition,
          baselineId: BASELINE_ID,
          approvedTestModelVersionId: approvedModel.record.id,
          objective: approvedModel.snapshot.test_analysis.objective,
          conditions: generated?.conditions ?? approvedModel.snapshot.test_analysis.test_conditions,
          generation: {
            mode: generated ? "prompt" : "approved_model_projection",
            promptVersion: generated ? PROMPT_VERSIONS.testCondition : null,
            note: generated
              ? "受控演示：由 Approved TestModel 独立生成并执行结构、追溯与覆盖校验。"
              : "受控演示降级路径：因在线模型生成不稳定，使用已验证参考模型中的候选条件投影；不作为真实 AI 生成质量证据。",
          },
        }),
      });
      if (generated) await resources.promptPackageStore.save({
        taskId: generated.taskId,
        artifactType: "test_condition_set",
        artifactId: record.id,
        snapshot: generated.promptPackage,
      });
      const version = await resources.testConditionStore.approve(record.id, REVIEWER);
      approvedConditions = await resources.testConditionStore.getApprovedVersion(version.id);
    }

    let approvedCases = (await resources.testDesignStore.listApprovedVersions())
      .find((item) => item.snapshot.test_conditions?.[0] && item.record.designId);
    const existingDesign = await resources.testDesignStore.findByBaseline(BASELINE_ID);
    const existingApproved = existingDesign ? await resources.testDesignStore.getApprovedVersion(existingDesign.id) : null;
    if (existingApproved) approvedCases = existingApproved;
    if (!approvedCases || !existingApproved) {
      const designService = new TestDesignService(
        resources.requirementAnalysisStore,
        resources.testDesignStore,
        unavailableParser,
        resources.testModelStore,
        resources.testConditionStore,
        resources.promptPackageStore,
      );
      const generatedRecord = USE_CONTROLLED_REFERENCE
        ? await resources.testDesignStore.createDesign({
          baselineId: BASELINE_ID,
          approvedTestModelVersionId: approvedModel.record.id,
          approvedTestConditionVersionId: approvedConditions.record.id,
          model: "controlled-projection/smart-shopping-v1",
          document: buildProjectedDesign(approvedModel.snapshot, approvedConditions.snapshot.conditions),
        })
        : (await designService.generate({
          baselineId: BASELINE_ID,
          approvedTestModelVersionId: approvedModel.record.id,
          approvedTestConditionVersionId: approvedConditions.record.id,
          apiKey,
          requestedBy: "controlled-demo",
        })).record;
      const design = await resources.testDesignStore.getDesign(generatedRecord.id);
      validateTestDesign(design.document, baseline);
      for (const testCase of design.document.test_cases) {
        await resources.testDesignStore.recordReview(design.id, testCase.id, {
          status: "accepted",
          reviewer: REVIEWER,
          reason: "受控模拟流程验收：结构、追溯、条件映射已通过系统校验；不代表真实项目人工批准。",
        });
      }
      const version = await resources.testDesignStore.approve(design.id, REVIEWER);
      approvedCases = await resources.testDesignStore.getApprovedVersionById(version.id);
    }

    const sampleService = new EvaluationSampleService(resources.testDesignStore, resources.aiQualityStore);
    let sampleSet = (await sampleService.list(approvedCases.record.id))[0];
    if (!sampleSet) {
      sampleSet = await sampleService.create({
        approvedTestCaseVersionId: approvedCases.record.id,
        name: "智能导购 V1.0 受控全维度 Dataset",
        createdBy: REVIEWER,
      });
      for (const testCase of approvedCases.snapshot.test_cases.filter((item) => item.ai_evaluation)) {
        const dimension = testCase.ai_evaluation!.dimension;
        const isMultiTurn = dimension === "multi_turn_context";
        const sample = await sampleService.saveSample(sampleSet.id, {
          approvedTestCaseId: testCase.id,
          input: isMultiTurn ? { conversation: [
            { role: "user", content: "帮我推荐3款羽毛球拍" },
            { role: "user", content: "预算改成300元以内，并保持其他有效条件" },
          ] } : { message: `受控样本：${testCase.title}` },
          expected: {
            testConditionId: testCase.primary_test_condition_ref,
            traceRef: testCase.primary_trace_ref,
            expectedBehavior: testCase.ai_evaluation!.expected_behavior,
            hardConstraintsMustPass: true,
            evidenceLayers: testCase.ai_evaluation!.evaluation_layers,
          },
          metadata: {
            fixtureRefs: ["simulated-smart-shopping-v1"],
            sourceRefs: testCase.source_refs,
            expectedTools: ["tool_selection", "tool_invocation"].includes(dimension) ? ["search_products"] : [],
            forbiddenTools: [],
            tags: ["controlled-simulation", dimension, testCase.priority],
            ...(dimension === "robustness_consistency" ? {
              variantGroupId: `variant-${testCase.id}`,
              baselineSampleId: `baseline-${testCase.id}`,
              perturbationFamily: "paraphrase" as const,
              expectedRelation: "invariant" as const,
              evaluationSlice: "controlled-robustness",
            } : { evaluationSlice: `controlled-${dimension}` }),
            heldOut: false,
            sourceKind: "synthetic_reviewed" as const,
            evaluationSubject: "target_application" as const,
            evaluationLayer: "agent_decision" as const,
          },
          operator: REVIEWER,
        });
        await sampleService.reviewSample(sampleSet.id, sample.id, {
          status: "approved",
          reviewedBy: REVIEWER,
          reviewNote: "受控模拟样本评审，仅验证工程链路和结构覆盖，不代表生产语料质量。",
        });
      }
      await sampleService.freeze(sampleSet.id, REVIEWER);
      sampleSet = (await sampleService.list(approvedCases.record.id))[0];
    }
    const datasetExport = await sampleService.export(sampleSet.id, REVIEWER);
    const datasetReadiness = await sampleService.readiness(sampleSet.id);

    const report = {
      generatedAt: new Date().toISOString(),
      evidenceClass: "controlled-simulation",
      warning: "以下批准人为受控模拟角色，不构成真实项目人工签署或生产放行。",
      baseline: { id: BASELINE_ID, acceptedItems: baseline.accepted.length, sourceRefs: baseline.sourceRefs.length },
      testModel: {
        approvedVersionId: approvedModel.record.id,
        version: approvedModel.record.version,
        behaviorModels: Object.keys(approvedModel.snapshot.behavior_models),
        risks: approvedModel.snapshot.test_analysis.risks.length,
        testPoints: approvedModel.snapshot.test_analysis.test_points.length,
      },
      testConditions: {
        approvedVersionId: approvedConditions.record.id,
        version: approvedConditions.record.version,
        count: approvedConditions.snapshot.conditions.length,
        byCategory: countBy(approvedConditions.snapshot.conditions.map((item) => item.category)),
        byAiDimension: countBy(approvedConditions.snapshot.conditions.map((item) => item.ai_dimension || "business")),
      },
      testCases: {
        approvedVersionId: approvedCases.record.id,
        version: approvedCases.record.version,
        count: approvedCases.snapshot.test_cases.length,
        byPriority: countBy(approvedCases.snapshot.test_cases.map((item) => item.priority)),
        aiCases: approvedCases.snapshot.test_cases.filter((item) => item.ai_evaluation).length,
      },
      dataset: {
        sampleSetId: sampleSet.id,
        status: sampleSet.status,
        approvedSamples: datasetReadiness.approvedSamples,
        coveredAiTestCases: datasetReadiness.coveredAiTestCases,
        totalAiTestCases: datasetReadiness.totalAiTestCases,
        ready: datasetReadiness.ready,
        phoenixDatasetId: datasetExport.datasetId,
        phoenixDatasetVersionId: datasetExport.datasetVersionId,
      },
    };
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await resources.close();
  }
}

function buildProjectedDesign(model: Awaited<ReturnType<typeof buildSmartShoppingSimulationReference>>, conditions: typeof model.test_analysis.test_conditions): TestDesign {
  const pointsByTrace = new Map(model.test_analysis.test_points.flatMap((point) => point.trace_refs.map((trace) => [trace, point] as const)));
  const parameterAspectByCondition = new Map(model.test_analysis.parameter_extraction_assessment?.aspects.flatMap((row) => row.condition_refs.map((id) => [id, row.aspect] as const)) ?? []);
  const testCases = conditions.map((condition, index) => {
    const id = `TC-${String(index + 1).padStart(3, "0")}`;
    const point = pointsByTrace.get(condition.primary_trace_ref) ?? model.test_analysis.test_points[0];
    const aiEvaluation = condition.ai_dimension ? {
      dimension: condition.ai_dimension,
      evaluation_subjects: ["target_application" as const],
      evaluation_layers: ["agent_decision" as const, "tool_execution" as const, "business_outcome" as const, "final_response" as const],
      oracle_type: "code_evaluator" as const,
      expected_behavior: condition.objective,
      evaluator: `controlled_${condition.ai_dimension}_evaluator_v1`,
      threshold: "hard constraints = 100%; other deterministic assertions = pass",
      dataset_requirements: ["至少一个有效样本并保留完整四层证据"],
      evidence_requirements: ["输入、状态、工具调用、业务结果和最终回复"],
      ...(condition.ai_dimension === "parameter_extraction" ? { parameter_extraction: {
        layer: "semantic_extraction" as const,
        aspect: parameterAspectByCondition.get(condition.id)!,
        slot_name: "controlled_slot",
        expected_presence: true,
        expected_value_json: "{}",
        expected_type: "object" as const,
        match_type: "schema" as const,
        normalization_rule: "按冻结 PRD 和 M-01 规范化",
        tolerance: "不允许违反硬约束",
        expected_action: "extract" as const,
        state_target: "slot_delta" as const,
        reference_datetime: "not_applicable",
        timezone: "Asia/Shanghai",
        locale: "zh-CN",
        schema_version: "smart-shopping-slots/v1",
        risk_level: "P0" as const,
      }} : {}),
    } : undefined;
    return {
      id,
      module: condition.ai_dimension ? "AI 智能导购" : "智能导购业务规则",
      title: condition.title,
      objective: condition.objective,
      primary_trace_ref: condition.primary_trace_ref,
      primary_test_condition_ref: condition.id,
      test_condition_refs: [condition.id],
      scenario_type: condition.ai_dimension ? "ai_behavior" as const : condition.category === "negative" ? "exception" as const : "normal" as const,
      technique: condition.ai_dimension ? "ai_evaluation" as const : condition.technique,
      priority: condition.ai_dimension || condition.category === "negative" ? "P0" as const : "P1" as const,
      preconditions: ["使用冻结的智能导购 V1.0 模拟基线", "使用受控商品目录和可观察 Trace"],
      test_data: [`覆盖 ${condition.primary_trace_ref} 的受控输入`, "不得包含真实个人数据"],
      steps: [
        { order: 1, action: "提交与测试条件匹配的受控输入", expected: "系统记录输入、候选参数和当前有效上下文" },
        { order: 2, action: "执行智能导购处理链", expected: condition.objective },
        { order: 3, action: "采集四层证据并运行断言", expected: "结论可追溯到需求、条件、用例、Dataset 和 Evaluator" },
      ],
      gherkin: `# language: zh-CN\n@${id} @${condition.primary_trace_ref} @${condition.id}\n功能: 智能导购受控验证\n  场景: ${condition.title}\n    假如 使用冻结的智能导购模拟基线\n    当 执行与 ${condition.id} 对应的受控输入\n    那么 ${condition.objective}`,
      trace_refs: [condition.primary_trace_ref],
      risk_refs: point.risk_refs,
      test_point_refs: [point.id],
      source_refs: condition.source_refs,
      knowledge_refs: [],
      ...(aiEvaluation ? { ai_evaluation: aiEvaluation } : {}),
    };
  });
  const requiredTraceIds = [...new Set(model.quality_model.coverage_targets)];
  return TestDesignSchema.parse({
    objective: `${model.test_analysis.objective}；TestCase 由受控确定性投影生成，不代表模型生成能力通过。`,
    risks: model.test_analysis.risks,
    test_points: model.test_analysis.test_points,
    test_conditions: conditions,
    test_cases: testCases,
    tool_applications: model.test_analysis.tool_applications,
    coverage_exclusions: model.test_analysis.coverage_exclusions,
    coverage: Object.fromEntries(requiredTraceIds.map((trace) => [trace, {
      test_point_refs: model.test_analysis.test_points.filter((point) => point.trace_refs.includes(trace)).map((point) => point.id),
      test_case_refs: testCases.filter((testCase) => testCase.trace_refs.includes(trace)).map((testCase) => testCase.id),
      exclusion_reason: "",
    }])),
    knowledge_evidence: model.knowledge_evidence,
    parameter_extraction_assessment: model.test_analysis.parameter_extraction_assessment,
  });
}

function countBy(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((result, value) => {
    result[value] = (result[value] || 0) + 1;
    return result;
  }, {});
}

await main();
