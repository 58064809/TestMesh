import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Command, isInterrupted } from "@langchain/langgraph";
import pg from "pg";
import { AIMessage } from "@langchain/core/messages";
import { fakeModel } from "@langchain/core/testing";
import { runRequirementAnalysisAgent } from "../server/requirement-analysis/agent.js";
import { validateRequirementAnalysis } from "../server/requirement-analysis/validation.js";
import { migrateDeepAgents } from "../scripts/migrate-deepagents.js";
import { RequirementAnalysisService } from "../server/requirement-analysis/service.js";
import { createSources } from "../server/requirement-analysis/sources.js";
import { createRequirementReview } from "../server/requirement-analysis/review.js";
import { createAnalysisPostgresResources, readAnalysisPostgresConfig } from "../server/requirement-analysis/postgres.js";
import { PENDING_PRD_REVISION } from "../server/requirement-analysis/postgres-store.js";
import { BaselineSnapshotSchema } from "../server/test-design/schema.js";

const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
const schemas = {
  checkpoint: `ra_checkpoint_${suffix}`,
  legacyCheckpoint: `old_checkpoint_${suffix}`,
  legacyRuntime: `old_runtime_${suffix}`,
  business: `ra_business_${suffix}`,
};
const environment = {
  ...process.env,
  TESTMESH_CHECKPOINT_SCHEMA: schemas.checkpoint,
  TESTMESH_LEGACY_CHECKPOINT_SCHEMA: schemas.legacyCheckpoint,
  TESTMESH_LEGACY_RUNTIME_SCHEMA: schemas.legacyRuntime,
  TESTMESH_BUSINESS_SCHEMA: schemas.business,
};
const config = readAnalysisPostgresConfig(environment);
const cleanupPool = new pg.Pool({
  host: config.host,
  port: config.port,
  user: config.user,
  password: config.password,
  database: config.database,
  application_name: "testmesh-ra-integration-cleanup",
});

const sources = createSources([{
  originalname: "approved-prd.md",
  mimetype: "text/markdown",
  buffer: Buffer.from("订单 30 分钟未支付自动关闭。\n\n补充说明写订单 15 分钟未支付自动关闭。"),
}], []);
const document = {
  summary: {
    id: "SUM-1",
    description: "订单关闭需求",
    origin: "explicit" as const,
    source_refs: ["SRC-1"],
    confidence: 1,
  },
  features: [],
  requirements: [],
  actors: [],
  business_rules: [],
  flows: [],
  states: [],
  constraints: [],
  exceptions: [],
  open_questions: [{
    id: "OQ-1",
    description: "订单关闭时间存在冲突",
    origin: "explicit" as const,
    source_refs: ["SRC-1", "SRC-2"],
    confidence: 1,
    issue_type: "conflict" as const,
  }],
  sources: [{
    id: "SRC-1",
    description: "关闭时间规则一",
    origin: "explicit" as const,
    source_refs: [],
    confidence: 1,
    source_file_id: "ATT-1",
    source_file_name: "approved-prd.md",
    locator_type: "paragraph" as const,
    locator: "段落 1",
    excerpt: "订单 30 分钟未支付自动关闭。",
  }, {
    id: "SRC-2",
    description: "关闭时间规则二",
    origin: "explicit" as const,
    source_refs: [],
    confidence: 1,
    source_file_id: "ATT-1",
    source_file_name: "approved-prd.md",
    locator_type: "paragraph" as const,
    locator: "段落 2",
    excerpt: "补充说明写订单 15 分钟未支付自动关闭。",
  }],
};

let resources: Awaited<ReturnType<typeof createAnalysisPostgresResources>> | undefined;
try {
  resources = await createAnalysisPostgresResources(environment);
  const taskId = `ra-task-${suffix}`;
  const artifactId = `ra-artifact-${suffix}`;
  const analysisId = `ra-analysis-${suffix}`;
  validateRequirementAnalysis(document, sources);

  // Unresolved mandatory open questions must block baseline freeze (legacy qualityAudit gates no longer block).
  const unreviewedAnalysis = await resources.requirementAnalysisStore.saveAnalysis({
    taskId: `unreviewed-${taskId}`, artifactId: `unreviewed-${artifactId}`, document,
    model: "integration-fake-model", sources,
    runtimeEvidence: {
      sourceMode: "manual_upload", promptPackageSha256: "test", promptVersion: "requirement-analysis/v5",
      rules: [], selectedSkills: [], availableTools: [], toolExecutions: [], knowledgeEvidence: [],
    },
  });
  try {
    await resources.requirementAnalysisStore.createBaseline(unreviewedAnalysis.id, {
      prdRevision: "V1", approvedBy: "产品负责人", previousBaselineId: null, prdFilename: "rules.md",
      prdFile: Buffer.from("订单 30 分钟未支付自动关闭。"),
    });
    throw new Error("未澄清待确认问题未能阻断基线冻结");
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("未完成澄清") || !error.message.includes("OQ-1")) throw error;
  }

  const store = resources.requirementAnalysisStore;
  const risk = {
    ...document.open_questions[0], id: "DEC-001", description: "关闭订单与支付回调并发",
    category: "conditional_risk" as const, severity: "P0" as const, issue_type: "missing" as const,
    source_refs: ["SRC-1"], knowledge_refs: ["risk-policy"],
  };
  const advisory = {
    ...risk, id: "DEC-002", description: "关闭订单时的并发控制",
    category: "technical_design" as const, severity: "P1" as const,
    source_refs: ["SRC-2"], knowledge_refs: ["design-policy"],
  };
  const knowledge = ["risk-policy", "design-policy"].map((chunkId) => ({
    chunkId, documentId: "policy", filename: "policy.md", score: 1, textPreview: chunkId, headings: [],
  }));
  const candidate = await store.saveAnalysis({
    taskId: `risk-${taskId}`, artifactId: `risk-${artifactId}`, model: "integration-fake-model", sources,
    document: { ...document, open_questions: [risk, advisory], knowledge_evidence: knowledge },
  });
  const approved = {
    prdRevision: "V1", approvedBy: "测试批准人", previousBaselineId: null, prdFilename: "rules.md",
    prdFile: Buffer.from("订单 30 分钟未支付自动关闭。"),
  };
  const accept = {
    status: "accepted" as const, reviewer: "测试评审人", reason: "", issueType: "missing" as const,
    mergeInto: "", decision: "", decisionBy: "", prdRevision: "",
  };
  const ruling = {
    ...accept, decision: "并发时已支付订单不得关闭", decisionBy: "测试负责人",
    verificationPlan: "模拟关单与支付回调并发，核对订单和扣款状态",
  };
  const recorded = await store.recordReview(candidate.id, risk.id, ruling);
  assert.equal(recorded.prdRevision, "");
  assert.equal(recorded.verificationPlan, ruling.verificationPlan);
  await assert.rejects(store.recordReview(candidate.id, risk.id, { ...ruling, verificationPlan: "  " }), /验证约定/);
  await assert.rejects(store.recordReview(candidate.id, risk.id, { ...accept, status: "rejected" }), /驳回理由/);
  await assert.rejects(store.recordReview(candidate.id, advisory.id, { ...accept, issueType: "conflict" }), /决策/);
  await assert.rejects(store.recordReview(candidate.id, advisory.id, { ...ruling, issueType: "conflict" }), /PRD/);
  await store.recordReview(candidate.id, advisory.id, accept);
  await store.recordReview(candidate.id, risk.id, { ...accept, status: "merged", mergeInto: advisory.id });
  await assert.rejects(store.createBaseline(candidate.id, approved), /DEC-002/);
  await assert.rejects(store.recordReview(candidate.id, advisory.id, { ...ruling, verificationPlan: "" }), /验证约定/);
  await store.recordReview(candidate.id, advisory.id, ruling);
  await assert.rejects(store.createBaseline(candidate.id, { ...approved, prdRevision: PENDING_PRD_REVISION }), /PRD/);
  const riskBaseline = await store.createBaseline(candidate.id, approved);
  const riskSnapshot = BaselineSnapshotSchema.parse((await store.getBaseline(riskBaseline.id)).snapshot);
  const merged = riskSnapshot.accepted.find(({ item }) => item.id === advisory.id);
  assert.deepEqual(merged?.mergedFrom, [risk.id]);
  assert.deepEqual(merged?.item.source_refs, ["SRC-2", "SRC-1"]);
  assert.deepEqual(merged?.item.knowledge_refs, ["design-policy", "risk-policy"]);
  assert.equal(merged?.review.prdRevision, "");
  assert.equal(merged?.review.verificationPlan, ruling.verificationPlan);
  assert.equal(merged?.review.decisionRequired, true);
  assert.equal(riskSnapshot.problemList?.find((q) => q.id === advisory.id)?.verificationPlan, ruling.verificationPlan);
  assert.equal((await store.listReviewHistory(candidate.id, risk.id))[1]?.verificationPlan, ruling.verificationPlan);

  // A legacy accepted target lacking a PRD revision must be rechecked after a human-classified conflict is merged.
  const conflictCandidate = await store.saveAnalysis({
    taskId: `conflict-${taskId}`, artifactId: `conflict-${artifactId}`, model: "integration-fake-model", sources,
    document: { ...document, open_questions: [{ ...risk, severity: "P1" }, advisory], knowledge_evidence: knowledge },
  });
  await store.recordReview(conflictCandidate.id, advisory.id, { ...ruling, verificationPlan: "" });
  await store.recordReview(conflictCandidate.id, risk.id, {
    ...accept, status: "merged", mergeInto: advisory.id, issueType: "conflict",
  });
  await assert.rejects(store.createBaseline(conflictCandidate.id, approved), /DEC-002/);
  await store.recordReview(conflictCandidate.id, advisory.id, { ...ruling, verificationPlan: "", prdRevision: PENDING_PRD_REVISION });
  const resolved = await store.createBaseline(conflictCandidate.id, approved);
  const resolvedSnapshot = BaselineSnapshotSchema.parse((await store.getBaseline(resolved.id)).snapshot);
  assert.equal(resolvedSnapshot.accepted.find(({ item }) => item.id === advisory.id)?.review.prdRevision, "V1");

  await resources.requirementAnalysisStore.saveAnalysis({
    id: analysisId,
    taskId,
    artifactId,
    document,
    model: "integration-fake-model",
    sources,
    trace: {
      provider: "phoenix",
      projectName: "testmesh-requirement-analysis",
      traceId: "0123456789abcdef0123456789abcdef",
    },
  });
  let graph = createRequirementReview(resources.checkpointer, resources.requirementAnalysisStore);
  const graphConfig = { configurable: { thread_id: taskId } };
  const paused = await graph.invoke(analysisId, graphConfig);
  if (!isInterrupted(paused)) throw new Error("没有停在人工评审恢复点");
  await resources.close();
  resources = await createAnalysisPostgresResources(environment);
  graph = createRequirementReview(resources.checkpointer, resources.requirementAnalysisStore);

  await resources.requirementAnalysisStore.recordReview(analysisId, "OQ-1", {
    status: "accepted", reviewer: "", reason: "评审确认采用 30 分钟", issueType: "conflict",
    mergeInto: "", decision: "订单 30 分钟未支付自动关闭", decisionBy: "产品负责人",
    prdRevision: PENDING_PRD_REVISION,
  });
  await resources.pool.query(
    `INSERT INTO ${schemas.business}.analysis_review_events
      (id, analysis_id, item_id, status, reviewer, reason, issue_type, merge_into, decision, decision_by, prd_revision)
      VALUES ($1, $2, 'SUM-1', 'rejected', '历史评审人', '摘要不进入基线', '', '', '', '', '')`,
    [`historic-review-${suffix}`, analysisId],
  );
  const baseline = await resources.requirementAnalysisStore.createBaseline(analysisId, {
    prdRevision: "RA-PG-1",
    approvedBy: "产品负责人",
    previousBaselineId: null,
    prdFilename: "approved-prd.md",
    prdFile: Buffer.from("订单 30 分钟未支付自动关闭。"),
  });
  const completed = await graph.invoke(
    new Command({ resume: baseline.id }),
    graphConfig,
  );
  if (isInterrupted(completed) || completed.id !== baseline.id) throw new Error("需求分析工作流恢复后没有完成");

  const persisted = await resources.requirementAnalysisStore.getAnalysis(analysisId);
  const loadedBaseline = await resources.requirementAnalysisStore.getBaseline(baseline.id);
  if (persisted.record.status !== "baselined") throw new Error("分析业务状态没有冻结为基线");
  if (persisted.record.traceId !== "0123456789abcdef0123456789abcdef") {
    throw new Error("Phoenix Trace 业务映射没有正确持久化");
  }
  if (!loadedBaseline.file.equals(Buffer.from("订单 30 分钟未支付自动关闭。"))) {
    throw new Error("获批 PRD 字节没有正确持久化");
  }
  const snapshot = loadedBaseline.snapshot as {
    accepted: Array<{ item: { id: string } }>;
    reviews: Array<{ itemId: string; prdRevision: string }>;
    problemList: Array<{ id: string; issueType: string; description: string; disposition: string; decision: string; sourceRefs: string[] }>;
  };
  if (snapshot.accepted.some(({ item }) => item.id === "SUM-1")) throw new Error("历史已驳回事实被重新纳入基线");
  if (snapshot.reviews.find((review) => review.itemId === "OQ-1")?.prdRevision !== "RA-PG-1") {
    throw new Error("待建立版本没有在冻结快照中解析为正式 PRD 版本");
  }
  if (snapshot.problemList[0]?.id !== "OQ-1" || snapshot.problemList[0]?.decision !== "订单 30 分钟未支付自动关闭") {
    throw new Error("基线快照没有保存经评审的问题清单");
  }
  // Exercise offline migration on a real database and verify business data remains intact.
  await cleanupPool.query(`CREATE SCHEMA ${schemas.legacyCheckpoint}`);
  await cleanupPool.query(`CREATE SCHEMA ${schemas.legacyRuntime}`);
  await cleanupPool.query(`CREATE TABLE ${schemas.legacyRuntime}.runs (id text)`);
  const databaseSnapshot = async () => {
    const result = [];
    for (const table of ["requirement_analyses", "analysis_source_files", "analysis_review_events", "requirement_baselines"]) {
      result.push((await cleanupPool.query(`SELECT md5(string_agg(row_to_json(t)::text, '' ORDER BY row_to_json(t)::text)) AS hash FROM ${schemas.business}.${table} t`)).rows[0].hash);
    }
    return JSON.stringify(result);
  };
  const before = await databaseSnapshot();
  const pendingId = `pending-${suffix}`;
  const pendingTask = `pending-task-${suffix}`;
  await resources.requirementAnalysisStore.saveAnalysis({
    id: pendingId, taskId: pendingTask, artifactId: `pending-artifact-${suffix}`,
    document, model: "integration-fake-model", sources,
  });
  const beforeMigration = await databaseSnapshot();
  await resources.checkpointer.deleteThread(taskId);
  const migration = await migrateDeepAgents(environment);
  await migrateDeepAgents(environment); // Idempotent rerun.
  if (beforeMigration !== await databaseSnapshot() || before === beforeMigration) throw new Error("迁移改动了原始业务数据或测试缺少待评审报告");
  const pendingState = await graph.getState({ configurable: { thread_id: pendingTask } });
  if (!pendingState.tasks.some((item) => item.interrupts?.length)) throw new Error("未批准分析没有保持人工评审暂停状态");
  for (const schema of [schemas.legacyCheckpoint, schemas.legacyRuntime]) {
    if ((await cleanupPool.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [schema])).rowCount) throw new Error("旧 Harness Schema 未删除");
  }
  const service = new RequirementAnalysisService(resources);
  const retry = await service.createBaselineAndResume(analysisId, {
    prdRevision: "RA-PG-1", approvedBy: "产品负责人", previousBaselineId: null,
    prdFilename: "approved-prd.md", prdFile: Buffer.from("订单 30 分钟未支付自动关闭。"),
  });
  if (retry.id !== baseline.id) throw new Error("重复提交生成了第二份基线");
  const stage1Model = Object.assign(fakeModel().respond(new AIMessage("## 1. 业务全景\n订单 30 分钟未支付自动关闭 [E1]，优惠券退回待确认 [E2]。")), {
    getName: () => "ChatOpenAI",
  });
  const stage2Model = {
    withStructuredOutput: () => ({
      invoke: async () => ({
        parsed: {
          executive_summary: { scope: "订单超时关闭规则", readiness: "needs_clarification", key_takeaways: ["超时 30 分钟自动关闭"], source_refs: [1, 2] },
          actors: [{ id: "ACT-001", name: "用户", description: "提交订单", source_refs: [1] }],
          capabilities: [{
            id: "CAP-001", name: "超时自动关闭订单", module: "订单", actor_refs: ["ACT-001"],
            description: "订单 30 分钟未支付自动关闭。", acceptance_criteria: ["30 分钟未支付自动关闭"], origin: "explicit", source_refs: [1],
          }],
          rules_and_contracts: [],
          decision_items: [{
            id: "DEC-001", category: "missing", severity: "P1", responsibility: "product",
            title: "优惠券退回规则待确认", trigger_scenario: "订单超时自动关闭",
            problem_detail: "未说明关闭后是否退回优惠券", business_impact: "优惠券权益争议",
            clarification_question: "自动关闭后是否退回优惠券？", recommendation: "原路退回未过期优惠券",
            origin: "explicit", source_refs: [2], knowledge_refs: [], verification_note: "原文明示待确认",
          }],
          filtered_answered: [],
        },
        raw: new AIMessage({ content: "", usage_metadata: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } }),
      }),
    }),
  };
  const generated = await runRequirementAnalysisAgent({
    taskId: `agent-${suffix}`,
    message: "分析需求",
    sources,
    model: stage1Model,
    projectionModel: stage2Model as never,
  });
  if (generated.result.schema_version !== "requirement-analysis/v5" || !generated.result.report_markdown?.includes("[SRC-1]")) {
    throw new Error("官方 Deep Agents 未生成 v5 专家报告与结构化候选");
  }
  if (generated.result.sources.length !== 2 || generated.result.sources[1].excerpt !== document.sources[1].excerpt) {
    throw new Error("官方 Agent 候选未从原文重建来源引用");
  }
  process.stdout.write(JSON.stringify({
    migration,
    taskId,
    analysisId,
    artifactId,
    baselineId: baseline.id,
    status: "completed",
    reviewEvents: (await resources.requirementAnalysisStore.listReviews(analysisId)).length,
    sourceFiles: (await resources.requirementAnalysisStore.listSourceFiles(analysisId)).length,
  }, null, 2));
} finally {
  await resources?.close();
  for (const schema of [schemas.business, schemas.legacyRuntime, schemas.legacyCheckpoint, schemas.checkpoint]) {
    await cleanupPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  }
  await cleanupPool.end();
}
