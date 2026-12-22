---
name: source-conflict-analysis
description: 比对 PRD、流程图、截图和补充说明中的规则差异，保留冲突双方证据，不擅自选择真值。
allowed-tools: read_source locate_source validate_reference
metadata:
  version: "1.1.0"
  author: TestMesh
---

# Source Conflict Analysis

先核对来源角色、适用范围、生效日期、版本替代关系和材料已声明的权威顺序。已被正式替换或适用条件不同的规定不报冲突。只有同一对象与条件存在互斥规定且没有已授权的解决规则，才报告 conflict 并引用双方原文。
