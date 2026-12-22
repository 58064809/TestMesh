import { readFile } from "node:fs/promises";
import path from "node:path";
import { createAnalysisPostgresResources } from "../server/requirement-analysis/postgres.js";
import { createDoclingClientFromEnvironment } from "../server/document-parsing/docling.js";
import { KnowledgeService } from "../server/knowledge/service.js";
import { QdrantKnowledgeIndex } from "../server/knowledge/qdrant.js";

const sourcePath = process.argv[2];
if (!sourcePath) throw new Error("请提供历史资料汇编 Markdown 路径");
const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("缺少 OPENAI_API_KEY");

const resources = await createAnalysisPostgresResources();
try {
  const projectStore = resources.projectConfigStore;
  const project = (await projectStore.listProjects()).find((item) => item.code === "smart-shopping-simulation")
    ?? await projectStore.createProject({
      name: "智能导购模拟项目",
      code: "smart-shopping-simulation",
      description: "用于演练需求分析、项目 RAG、测试建模与 AI 应用验收的受控模拟项目。",
    });
  const knowledge = new KnowledgeService(
    resources.knowledgeStore,
    createDoclingClientFromEnvironment(),
    new QdrantKnowledgeIndex(),
  );
  const ingested = await knowledge.ingest({
    filename: path.basename(sourcePath),
    mimeType: "text/markdown",
    bytes: await readFile(sourcePath),
    apiKey,
  });
  const bindings = await projectStore.listKnowledgeBindings(project.id);
  const binding = bindings.find((item) => item.documentId === ingested.record.id && item.role === "historical_requirement")
    ?? await projectStore.bindKnowledge(project.id, {
      documentId: ingested.record.id,
      role: "historical_requirement",
      boundBy: "TestMesh controlled simulation",
    });
  const probe = await knowledge.search(
    "V1.0 默认推荐数量、默认预算和轻一点的重量定义是什么？",
    apiKey,
    3,
    [ingested.record.id],
  );
  console.log(JSON.stringify({
    project: { id: project.id, name: project.name, code: project.code },
    document: {
      id: ingested.record.id,
      filename: ingested.record.filename,
      status: ingested.record.status,
      chunkCount: ingested.record.chunkCount,
      reused: ingested.reused,
    },
    binding: { id: binding.id, role: binding.role },
    retrievalProbe: probe.map((item) => ({
      chunkId: item.chunkId,
      score: item.score,
      filename: item.filename,
      headings: item.headings,
      textPreview: item.text.slice(0, 160),
    })),
  }, null, 2));
} finally {
  await resources.close();
}
