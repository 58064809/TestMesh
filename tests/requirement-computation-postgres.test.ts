import { randomUUID } from "node:crypto";
import { AIMessage } from "@langchain/core/messages";
import { fakeModel } from "@langchain/core/testing";
import { expect, it, vi } from "vitest";
import * as agentModule from "../server/requirement-analysis/agent.js";
import { RequirementAnalysisService } from "../server/requirement-analysis/service.js";
import { createAnalysisPostgresResources } from "../server/requirement-analysis/postgres.js";
import { createSources } from "../server/requirement-analysis/sources.js";

it.skipIf(process.env.TEST_RA_COMPUTATION_PG !== "1")(
  "resumes a failed Stage 2 projection from PostgreSQL without repeating Stage 1 or publishing twice, and freezes advisory risk without forced decision",
  async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const environment = {
      ...process.env,
      TESTMESH_CHECKPOINT_SCHEMA: "ra_cp_" + suffix,
      TESTMESH_BUSINESS_SCHEMA: "ra_biz_" + suffix,
    };
    const resources = await createAnalysisPostgresResources(environment);
    try {
      const source = "付款后必须显示收据。";
      const input = {
        runId: randomUUID(),
        requestedBy: "integration-test",
        message: "分析",
        apiKey: "test-only",
        sources: createSources([{ originalname: "prd.md", mimetype: "text/markdown", buffer: Buffer.from(source) }], []),
      };

      const stage1Model = fakeModel().respond(new AIMessage("## 1. 业务全景\n付款后显示收据 [E1]。"));
      vi.spyOn(stage1Model, "getName").mockReturnValue("ChatOpenAI");

      let stage2Attempts = 0;
      const stage2Model = {
        withStructuredOutput: () => ({
          invoke: async () => {
            stage2Attempts += 1;
            if (stage2Attempts === 1) throw new Error("controlled stage2 projection failure");
            return {
              parsed: {
                executive_summary: { scope: "付款收据", readiness: "needs_clarification", key_takeaways: ["付款后需显示收据"], source_refs: [1] },
                actors: [{ id: "ACT-001", name: "付款用户", description: "完成付款", source_refs: [1] }],
                capabilities: [{
                  id: "CAP-001", name: "展示收据", module: "支付", actor_refs: ["ACT-001"],
                  description: "付款后展示收据", acceptance_criteria: ["付款后必须显示收据"], origin: "explicit", source_refs: [1],
                }],
                rules_and_contracts: [],
                decision_items: [{
                  id: "DEC-001", category: "conditional_risk", severity: "P1", responsibility: "engineering",
                  title: "收据渲染失败处理", trigger_scenario: "付款成功但收据生成超时",
                  problem_detail: "未说明收据失败时是否支持重查", business_impact: "用户无法核对凭证",
                  clarification_question: "是否提供补打收据入口？", recommendation: "支持从订单详情重新查看收据",
                  origin: "inferred", source_refs: [1], knowledge_refs: [], verification_note: "原文未定义",
                }],
                filtered_answered: [],
              },
              raw: new AIMessage({ content: "", usage_metadata: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } }),
            };
          },
        }),
      };

      let callIndex = 0;
      const factory = vi.spyOn(agentModule, "createOpenAIRequirementAnalysisModel").mockImplementation(() => {
        callIndex += 1;
        return (callIndex % 2 === 1 ? stage1Model : stage2Model) as unknown as ReturnType<typeof agentModule.createOpenAIRequirementAnalysisModel>;
      });

      await expect(new RequirementAnalysisService(resources).start(input)).rejects.toThrow("controlled stage2 projection failure");
      expect(await resources.requirementAnalysisStore.listAnalyses()).toHaveLength(0);

      const resumed = { ...input, resume: true };
      await expect(new RequirementAnalysisService(resources).start({ ...resumed, message: "不同任务" })).rejects.toThrow("已变化");

      const first = await new RequirementAnalysisService(resources).start(resumed);
      const again = await new RequirementAnalysisService(resources).start(resumed);
      expect(first.analysisId).toBe(again.analysisId);
      expect(await resources.requirementAnalysisStore.listAnalyses()).toHaveLength(1);
      expect(stage1Model.calls).toHaveLength(1);
      expect(stage2Attempts).toBe(2);
      expect(first.result.schema_version).toBe("requirement-analysis/v5");
      expect(first.result.report_markdown).toContain("[SRC-1]");
      expect(factory.mock.calls[0][1]).toMatchObject({ model: "gpt-6.2-sol", reasoningEffort: "high" });
      expect(factory.mock.calls[1][1]).toMatchObject({ model: "gpt-6.2-sol", reasoningEffort: "low" });

      // Advisory conditional_risk can be accepted without mandatory decision/prdRevision and frozen into baseline
      await resources.requirementAnalysisStore.recordReview(first.analysisId, "DEC-001", {
        status: "accepted",
        reviewer: "qa-lead",
        reason: "已知悉并在测试设计关注",
        issueType: "missing",
        mergeInto: "",
        decision: "",
        decisionBy: "",
        prdRevision: "",
      });
      const baseline = await new RequirementAnalysisService(resources).createBaselineAndResume(first.analysisId, {
        prdRevision: "v1.0",
        approvedBy: "qa-lead",
        previousBaselineId: null,
        prdFilename: "prd.md",
        prdFile: Buffer.from(source),
      });
      expect(baseline.version).toBe(1);
    } finally {
      vi.restoreAllMocks();
      for (const schema of [environment.TESTMESH_BUSINESS_SCHEMA, environment.TESTMESH_CHECKPOINT_SCHEMA]) {
        await resources.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
      await resources.close();
    }
  },
  120_000,
);
