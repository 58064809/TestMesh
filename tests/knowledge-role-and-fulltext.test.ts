import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { KnowledgePostgresStore } from "../server/knowledge/postgres-store.js";
import { ProjectConfigPostgresStore } from "../server/project-config/postgres-store.js";
import { ProjectKnowledgeBindingInputSchema, ProjectKnowledgeBindingUpdateSchema } from "../server/project-config/schema.js";
import { inferKnowledgeRoleFromFilename } from "../src/knowledge-role.js";

describe("knowledge role inference and full-text vs RAG separation", () => {
  it("infers sensible knowledge roles from filenames", () => {
    expect(inferKnowledgeRoleFromFilename("openapi.yaml")).toBe("openapi");
    expect(inferKnowledgeRoleFromFilename("outpatient_api_schema.json")).toBe("openapi");
    expect(inferKnowledgeRoleFromFilename("tool_registry.json")).toBe("agent_contract");
    expect(inferKnowledgeRoleFromFilename("05_历史线上事故与缺陷复盘.md")).toBe("historical_defect");
    expect(inferKnowledgeRoleFromFilename("往期需求V1.8.pdf")).toBe("historical_requirement");
    expect(inferKnowledgeRoleFromFilename("领域术语词典.md")).toBe("glossary");
    expect(inferKnowledgeRoleFromFilename("dialogue_samples.jsonl")).toBe("test_data");
    expect(inferKnowledgeRoleFromFilename("隐私合规政策_V2.md")).toBe("policy");
    expect(inferKnowledgeRoleFromFilename("01_系统架构与核心接口规范_V2.0.md")).toBe("business_rules");
  });

  it("validates binding input default and partial update schema", () => {
    const input = ProjectKnowledgeBindingInputSchema.parse({
      documentId: "doc-1",
      role: "business_rules",
      boundBy: "admin",
    });
    expect(input.alwaysIncludeFullText).toBe(false);

    expect(ProjectKnowledgeBindingUpdateSchema.safeParse({}).success).toBe(false);
    expect(ProjectKnowledgeBindingUpdateSchema.parse({ alwaysIncludeFullText: true })).toEqual({ alwaysIncludeFullText: true });
    expect(ProjectKnowledgeBindingUpdateSchema.parse({ role: "historical_defect" })).toEqual({ role: "historical_defect" });
  });

  it("keeps new bindings RAG-only by default and supports inline role/full-text updates in PostgreSQL", async () => {
    const pool = new pg.Pool({ password: process.env.PG_LOCAL_PASSWORD, database: process.env.PGDATABASE || "testmesh" });
    const schema = `kr_binding_${randomUUID().replaceAll("-", "")}`;
    const projectConfigStore = new ProjectConfigPostgresStore(pool, schema);
    const knowledgeStore = new KnowledgePostgresStore(pool, schema);
    const code = `rag-sep-${randomUUID().slice(0, 8)}`;
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await knowledgeStore.setup();
      await projectConfigStore.setup();
      const project = await projectConfigStore.createProject({
        name: "RAG 隔离验证项目",
        code,
        description: "验证默认按需 RAG 与常驻全文开关",
      });
      const projectId = project.id;
      const bytes = Buffer.from(`# 核心规范 ${code}\n退款需校验实付金额`);
      const { record } = await knowledgeStore.beginIndexing({
        filename: "core-spec.md",
        mimeType: "text/markdown",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes,
        embeddingModel: "text-embedding-3-small",
      });
      const docId = record.id;
      await knowledgeStore.markIndexed(docId, 2);

      // Default bind -> alwaysIncludeFullText = false -> NOT returned by listReferenceKnowledgeSources
      const binding = await projectConfigStore.bindKnowledge(projectId, {
        documentId: docId,
        role: "business_rules",
        boundBy: "tester",
      });
      expect(binding.alwaysIncludeFullText).toBe(false);
      expect(await projectConfigStore.listReferenceKnowledgeSources(projectId)).toEqual([]);

      // Toggle on alwaysIncludeFullText + change role inline -> now returned by listReferenceKnowledgeSources
      const updated = await projectConfigStore.updateKnowledgeBinding(projectId, binding.id, {
        role: "policy",
        alwaysIncludeFullText: true,
      });
      expect(updated.role).toBe("policy");
      expect(updated.alwaysIncludeFullText).toBe(true);
      const refSources = await projectConfigStore.listReferenceKnowledgeSources(projectId);
      expect(refSources.map((s) => s.documentId)).toEqual([docId]);

      // Toggle back off -> returns to RAG-only pool
      const ragAgain = await projectConfigStore.updateKnowledgeBinding(projectId, binding.id, {
        alwaysIncludeFullText: false,
      });
      expect(ragAgain.alwaysIncludeFullText).toBe(false);
      expect(await projectConfigStore.listReferenceKnowledgeSources(projectId)).toEqual([]);
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  });
});
