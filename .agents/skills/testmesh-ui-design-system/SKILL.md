---
name: testmesh-ui-design-system
description: Enforce TestMesh's Vercel Geist dark-first top-navigation UI design system (obsidian #000 canvas, #0A0A0A single-frame bordered lists, two-tier sticky top nav with 2px white underline, inverted white CTAs, and dark/light toggle) when creating or modifying any frontend page or component in src/.
---

# TestMesh UI 设计系统规范（Vercel Geist 暗黑顶栏工作台）

所有前端页面与组件改动必须遵循本规范，单一事实源位于 `src/theme.ts`、`src/theme-context.tsx` 与 `src/styles.css`。

## 1. 色彩与材质（默认纯黑 Vercel Geist，支持一键切浅色）

- **纯黑画布**：暗黑模式 `--tm-bg` (`#000000`)、容器表面 `--tm-surface` (`#0A0A0A`)、悬停 `--tm-surface-hover` (`#111111`)、极细分割线 `--tm-border` (`#222222`)；浅色模式通过 `[data-theme="light"]` 同步切换至 `#FAFAFA` / `#FFFFFF` / `#EAEAEA`。
- **高对比单色主交互**：暗黑模式主按钮为纯白底黑字（`#FFFFFF` / `#000000`），95% 保持克制黑白灰，仅用 5% 语义状态圆点（`.geist-dot--ok` `#50E3C2`、`.geist-dot--warn` `#F5A623`、`.geist-dot--danger` `#FF4D4D`、`.geist-dot--info` `#3291FF`）。
- **无悬浮遮挡框**：账号信息、项目切换与深浅色开关全部原生内嵌在顶栏第一行，禁止使用 `position: fixed` 悬浮盒遮挡顶栏。

## 2. 导航与信息架构（去左侧后台栏）

- **双层粘性顶栏（`.vercel-topnav`）**：
  - 第一行（54px）：几何三角 Logo + `TestMesh` `/` `AI QA` `/` 全局项目切换器；右侧为快捷设置、深/浅主题切换和用户头像退出。
  - 第二行（44px）：通栏水平导航，**第一位为 `工作台`（全局实时仪表盘，绝不造假数据）**，随后为 `需求 / 质量计划 / AI 应用测试 / API 测试 / Web 测试 / TestRun / 质量报告 / 更多`，选中态使用 2px 纯白下划线。
- **Deployments 风格单框分割列表**：列表页与仪表盘使用统一外框（`.geist-list-frame`）+ 水平细线行（`.geist-deployment-row`），不堆叠套娃卡片；报告与详情页享受 `1200px` 全宽居中容器，彻底杜绝横向滚动条。

## 3. 交付自检

前端改动完成后必须同时通过：
1. `npm run lint`（0 warnings）、`npm run test`、`npm run build`；
2. 真实浏览器多页截图验收：核对 `工作台`、需求列表、全宽需求报告（4-Tab + 右侧原文抽屉）与深/浅色切换均无错位、无横向滚动条、0 控制台错误。
