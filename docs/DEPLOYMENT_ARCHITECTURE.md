# TestMesh 部署演进方案

## 当前阶段：本机模块化单体

当前没有稳定测试服务器，优先保证一条命令可以启动并验证完整链路：

- React 前端由独立构建产物组成，但本机由 Node 服务托管。
- Node API 负责账号、项目、需求分析、测试资产和编排。
- Python FastAPI Runner 作为传统 API 自动化的独立执行器。
- PostgreSQL 保存业务资产、审批、账号和 LangGraph 检查点。
- Docling、Qdrant、Phoenix 分别承担文档解析、知识检索和可观测性。

`npm start` 必须启动或检查核心依赖，再启动 TestMesh。`npm run start:app` 只用于明确知道依赖已经就绪的开发者。

## 前后端分离预留

前端只能通过 `/api` 契约访问后端，不读取数据库或本地目录。部署到测试环境时可直接拆为：

1. `testmesh-web`：静态 SPA，部署到 Nginx 或对象存储。
2. `testmesh-api`：Node API，无状态横向扩容，Session 继续存 PostgreSQL。
3. `testmesh-runner-api`：Python API Runner，按执行任务独立扩容。
4. 共享基础设施：PostgreSQL、Qdrant、Phoenix、对象存储。
5. 文档解析 Worker：Docling 独立部署，避免占用 API 服务资源。

前端使用环境变量或反向代理决定 API 地址；浏览器不直接访问数据库、Qdrant 或 Docling。

## 不立即拆微服务的原因

当前核心问题是业务链路、资产契约、证据与 Agent 质量尚未稳定。此时拆微服务会增加服务发现、认证、网络失败、日志关联、部署和数据一致性成本，却不会改善需求分析质量。

只有出现以下信号才拆分对应服务：

- 文档解析或执行任务需要独立扩缩容。
- 单一模块发布频率与其他模块明显不同。
- 服务需要独立安全边界或独立团队负责。
- 单体发布窗口或故障域已经影响团队效率。
- 已经具备集中日志、Trace、配置、Secret 和服务健康治理。

## 测试环境目标拓扑

推荐先采用 Docker Compose 或同类编排部署到一台测试服务器，而不是直接上 Kubernetes：

`Nginx -> Web / API -> PostgreSQL + Qdrant + Phoenix + Docling + Runner`

当单机资源或团队规模确实不足时，再迁移到 Kubernetes。所有服务必须提供 readiness/liveness，发布前由 TestMesh 聚合依赖状态；依赖不可用时相关按钮必须禁用并显示原因。

