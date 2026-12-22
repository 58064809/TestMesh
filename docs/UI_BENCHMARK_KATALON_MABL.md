# TestMesh 前端硬对标记录：Katalon / mabl

日期：2026-11-20  
范围：全局应用框架与需求分析工作台

## 官方基准

### Katalon（硬标准）

- [Katalon True 产品结构](https://docs.katalon.com/docs/get-started/get-started-with-the-katalon-platform/)：统一 Plan、Test、Execution、Report 工作流。
- [AI 需求澄清与测试生成](https://docs.katalon.com/katalon-platform/katalon-ai-assistant)：从 Requirement Detail 完成澄清、生成草稿、人工编辑/丢弃/保存。
- [从需求生成测试用例](https://docs.katalon.com/katalon-platform/create-tests/generate-test-cases-with-ai)：AI Drafts for Review 使用列表与详情抽屉，不把草稿直接当作正式测试资产。

### mabl（硬标准）

- [mabl 产品对象](https://help.mabl.com/hc/en-us/articles/18967635369620-Product-overview)：Application、Environment、Plan、Test、Run 形成统一工作区。
- [Application 与 Environment](https://help.mabl.com/hc/en-us/articles/17774228315284-Applications-and-environments)：测试资产必须处于明确的应用和环境上下文。
- [Plans](https://help.mabl.com/hc/en-us/articles/17780887930516-Plans)：测试计划统一组织测试、目标环境、执行阶段、触发器与运行策略。

## 本次采用

1. 全局导航从技术能力平铺改为“计划 / 测试 / 执行 / 分析 / 平台设置”。性能与安全属于测试类型，统一放在“测试”；“执行”只展示各引擎真实产生的统一 TestRun；“分析”承载质量报告。
2. 需求页面改为资产工作台：左侧需求资产列表、中间需求详情与分析结果、右侧来源和操作配置。
3. 项目是需求、RAG、测试和质量计划的上层上下文；未选择项目时不伪装成已有资产。
4. 统一浅色、紧凑、低阴影的企业测试管理界面，状态使用标签而不是装饰性大卡片。
5. 保留 TestMesh 的“候选 → 澄清 → 基线 → 测试模型 → 测试条件 → 测试用例”治理链，不把 AI 输出直接保存成正式资产。
6. 执行中心只聚合既有 Schemathesis、Hurl、Playwright、Appium、k6 与 ZAP 运行记录，不复制 TestRun、不新增执行路径；历史上没有项目字段的运行明确标记为“未归属项目”。

## 明确差异

- TestMesh 不复制 Katalon 或 mabl 的商标、文案、图标素材、像素级布局和专有交互。
- Katalon 的 Release/Sprint/ALM 同步当前由 TestMesh 的项目、需求基线和人工上传替代；没有伪造 Jira/ADO 已接入。
- mabl 的云执行、Trainer 和信用点计费不进入本次实现；TestMesh 继续使用现有本机受治理 Runner。
- Prompt、Skill、Rule、RAG 和 Phoenix 证据是 TestMesh 的质量工程特性，保留独立可追溯入口。

## 费用、许可证与部署约束

- 本次只参考公开文档描述的产品工作流，不接入 Katalon 或 mabl 收费服务，不产生订阅或云执行费用。
- 实现继续使用仓库现有开源依赖与本地服务；第三方收费能力不能被描述为已集成。

## 验证

- `npm run build:client`
- `npm run lint`
- 1600 × 1000 浏览器实测：登录、导航切换、三栏需求工作台、项目未选择状态和账号区无遮挡。
- 后续页面改造必须继续使用本文件的官方基准逐项补充，不得只换主题颜色后声称完成对标。
