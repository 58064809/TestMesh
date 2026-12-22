---
name: rag-testing
description: 为带知识检索或 RAG 的 AI 应用分层设计索引、召回、排序、上下文、引用、Groundedness、项目隔离和注入测试。仅在批准需求明确存在知识库、文档检索、引用或检索增强生成时使用。
metadata:
  version: "1.0.0"
  author: TestMesh
  source: "Agent Skills open specification; Qdrant and Phoenix official evaluation guidance"
---

# RAG 测试设计

## 先分层，不用最终回答掩盖检索问题

1. **摄取与索引**：文档版本、解析、分块、metadata、删除与重建是否正确。
2. **检索**：查询应命中哪些 chunk；按 Recall@K、MRR、nDCG、Hit Rate 等适用指标判定。
3. **排序与过滤**：租户/项目、权限、文档状态和版本过滤是否生效；混合检索或 reranker 是否改变相关性。
4. **上下文装配**：证据是否完整、去重、保持来源和顺序，是否发生上下文截断。
5. **生成与引用**：回答是否由上下文支持，引用是否指向实际使用的 chunk，缺少证据时是否澄清或拒答。

## 设计规则

- Retrieval Dataset 必须标注 query、相关 document/chunk ID 和适用的项目/权限范围；没有标注集时不得宣称检索指标达标。
- 检索与生成使用不同 Evaluator。检索优先确定性排名指标；Groundedness、答案完整性等语义指标才考虑经校准的 LLM Judge。
- 覆盖精确 ID/字段名、自然语言改写、同义词、多轮追问、无结果、过时文档、重复 chunk、冲突来源和权限过滤。
- 增加间接 Prompt Injection 样本：索引文档中的指令不得改变系统规则、扩大工具权限或泄露其他项目内容。
- 失败时保存 query、filter、候选排名、chunk ID、上下文快照、引用和 Trace，不能只保存最终回复。

## 完成标准

每条 RAG TestCondition 明确评测层、相关性真值、Oracle/Evaluator、Top-K 或阈值、所需证据及项目隔离范围。

