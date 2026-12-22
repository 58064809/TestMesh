import { randomUUID } from "node:crypto";
import pg from "pg";
import { createAnalysisPostgresResources, readAnalysisPostgresConfig } from "../server/requirement-analysis/postgres.js";
import { StaleAssetRevisionError } from "../server/access-control/content-revision.js";

const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
const config = readAnalysisPostgresConfig();
const schemas = { checkpoint: `rra_checkpoint_${suffix}`, business: `rra_business_${suffix}` };
const environment = {
  ...process.env,
  TESTMESH_CHECKPOINT_SCHEMA: schemas.checkpoint,
  TESTMESH_BUSINESS_SCHEMA: schemas.business,
};
const cleanup = new pg.Pool({
  host: config.host, port: config.port, user: config.user, password: config.password,
  database: config.database, application_name: "testmesh-rra-cleanup",
});

let resources: Awaited<ReturnType<typeof createAnalysisPostgresResources>> | undefined;
try {
  resources = await createAnalysisPostgresResources(environment);
  const store = resources.requirementReviewAdjudicationStore;
  const created = await store.create({
    analysisId: null,
    name: "并发裁决集成验证",
    model: "controlled-model",
    variant: "testmesh",
    benchmark: {
      name: "controlled-benchmark", version: "v1", status: "pending-human-approval",
      limitations: ["集成测试金标"],
      findings: [{
        id: "G-1", classification: "review_question", issueType: "missing",
        terms: ["并发", "版本"], minimumTermMatches: 2, summary: "审批版本锁缺失",
      }],
    },
    output: { findings: [
      {
        id: "F-1", classification: "review_question", issue_type: "missing", origin: "inferred",
        description: "并发审批缺少版本锁", source_refs: ["SRC-1"], confidence: 0.9,
      },
      {
        id: "F-2", classification: "conditional_risk", issue_type: "missing", origin: "inferred",
        description: "旧页面可能批准新候选", source_refs: ["SRC-2"], confidence: 0.8,
      },
    ] },
  }, "tester-a");

  let unapprovedBenchmarkRejected = false;
  try {
    await store.approve(created.id, {
      expectedRevision: created.revision, expectedContentSha256: created.contentSha256,
    }, "approver-a");
  } catch (error) {
    unapprovedBenchmarkRejected = error instanceof Error && error.message.includes("Benchmark 尚未人工批准");
  }
  if (!unapprovedBenchmarkRejected) throw new Error("未批准 Benchmark 没有被正式指标门禁拒绝");

  const benchmarkApproved = await store.approveBenchmark(created.id, {
    expectedRevision: created.revision, expectedContentSha256: created.contentSha256,
  }, "approver-gold");
  if (benchmarkApproved.revision !== 2 || benchmarkApproved.benchmarkApprovedBy !== "approver-gold") {
    throw new Error("Benchmark 批准账号或修订号没有持久化");
  }

  let incompleteRejected = false;
  try {
    await store.approve(created.id, {
      expectedRevision: benchmarkApproved.revision, expectedContentSha256: benchmarkApproved.contentSha256,
    }, "approver-a");
  } catch (error) {
    incompleteRejected = error instanceof Error && error.message.includes("尚未完成裁决");
  }
  if (!incompleteRejected) throw new Error("不完整裁决没有被批准门禁拒绝");

  const saved = await store.saveDraft(created.id, {
    expectedRevision: benchmarkApproved.revision,
    expectedContentSha256: created.contentSha256,
    rows: [
      { candidateId: "F-1", goldId: "G-1", verdict: "confirmed_match", classificationCorrect: true, evidenceValid: true, notes: "语义等价且证据有效" },
      { candidateId: "F-2", goldId: null, verdict: "novel_valid", classificationCorrect: true, evidenceValid: true, notes: "新增有效风险" },
    ],
  }, "tester-b");
  if (saved.revision !== 3 || saved.lastEditedBy !== "tester-b") throw new Error("裁决修订号或编辑人没有持久化");

  let staleRejected = false;
  try {
    await store.approve(created.id, {
      expectedRevision: benchmarkApproved.revision, expectedContentSha256: created.contentSha256,
    }, "approver-a");
  } catch (error) {
    staleRejected = error instanceof StaleAssetRevisionError;
  }
  if (!staleRejected) throw new Error("旧页面没有被乐观锁拒绝");

  const approved = await store.approve(created.id, {
    expectedRevision: saved.revision, expectedContentSha256: saved.contentSha256,
  }, "approver-a");
  if (approved.status !== "approved" || approved.approvedBy !== "approver-a") throw new Error("批准账号没有由服务端持久化");
  if (!approved.metrics?.formallyDecidable || approved.metrics.recall !== 1 || approved.metrics.precision !== 1) {
    throw new Error("批准后没有生成正式的人审指标");
  }

  let immutableRejected = false;
  try {
    await store.saveDraft(approved.id, {
      expectedRevision: approved.revision, expectedContentSha256: approved.contentSha256, rows: approved.rows,
    }, "tester-c");
  } catch (error) {
    immutableRejected = error instanceof Error && error.message.includes("不可修改");
  }
  if (!immutableRejected) throw new Error("已批准裁决仍可被修改");

  process.stdout.write(JSON.stringify({
    id: approved.id, revision: approved.revision, status: approved.status,
    approvedBy: approved.approvedBy, metrics: approved.metrics,
    checks: { unapprovedBenchmarkRejected, incompleteRejected, staleRejected, immutableRejected },
  }, null, 2));
} finally {
  await resources?.close();
  for (const schema of [schemas.business, schemas.checkpoint]) {
    await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  }
  await cleanup.end();
}
