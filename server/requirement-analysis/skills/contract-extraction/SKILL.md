---
name: contract-extraction
description: 逐项提取外部接口、工具调用及结构化输入输出契约，保留字段级约束与异常语义。
allowed-tools: read_source locate_source validate_reference
metadata:
  version: "1.1.0"
  author: TestMesh
---

# Contract Extraction

当资料包含 API、工具、消息、Schema、JSON 或字段表时，建立字段级契约清单：

1. 调用条件与禁止调用条件。
2. 请求对象、必填字段、可选字段、固定字段、类型、范围、枚举和字段间约束。
3. 响应码、响应对象、必填字段、数组、数量、空值及跨字段不变量。
4. 正常结果、无结果、部分结果、业务违规数据、结构异常、超时和技术失败的处理动作。
5. PRD 只核对可观察行为和业务不变量；有字段契约才核对字段约束；有技术设计才核对幂等键、退避、补偿或锁。已有业务结果明确时，技术方案未给出不等于需求缺口。

每个可以独立改变实现或断言的字段契约都必须保留。不得只输出接口名称、示例 JSON 的概述或“符合 Schema”之类不可核对的句子。
