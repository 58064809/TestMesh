import { theme, type ThemeConfig } from "antd";

export type ThemeMode = "dark" | "light";

/**
 * TestMesh Design System — Vercel Geist (Obsidian Dark default + crisp Light toggle)
 * Pure #000000 canvas, #0A0A0A elevated surfaces, razor-sharp 1px #222 hairlines,
 * inverted pure-white primary CTAs, and 5% high-contrast semantic dots.
 */
export function buildTestmeshTheme(mode: ThemeMode = "dark"): ThemeConfig {
  const isDark = mode === "dark";
  return {
    algorithm: isDark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: isDark ? "#FFFFFF" : "#111111",
      colorInfo: "#3291FF",
      colorLink: isDark ? "#3291FF" : "#0070F3",
      colorLinkHover: isDark ? "#66B3FF" : "#0059C1",
      colorSuccess: isDark ? "#50E3C2" : "#0E9F6E",
      colorWarning: "#F5A623",
      colorError: isDark ? "#FF4D4D" : "#E00000",
      colorBgLayout: isDark ? "#000000" : "#FAFAFA",
      colorBgContainer: isDark ? "#0A0A0A" : "#FFFFFF",
      colorBgElevated: isDark ? "#111111" : "#FFFFFF",
      colorBorder: isDark ? "#2E2E2E" : "#EAEAEA",
      colorBorderSecondary: isDark ? "#222222" : "#EAEAEA",
      colorText: isDark ? "#EDEDED" : "#111111",
      colorTextSecondary: isDark ? "#A1A1A1" : "#666666",
      colorTextTertiary: isDark ? "#666666" : "#888888",
      colorFillAlter: isDark ? "#111111" : "#FAFAFA",
      borderRadius: 6,
      borderRadiusLG: 8,
      borderRadiusSM: 5,
      fontSize: 13.5,
      fontFamily:
        'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      fontFamilyCode:
        '"Geist Mono", "JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    },
    components: {
      Layout: {
        headerBg: isDark ? "#000000" : "#FFFFFF",
        bodyBg: isDark ? "#000000" : "#FAFAFA",
        siderBg: isDark ? "#000000" : "#FFFFFF",
      },
      Button: {
        borderRadius: 6,
        borderRadiusSM: 6,
        borderRadiusLG: 7,
        controlHeight: 34,
        controlHeightSM: 28,
        primaryColor: isDark ? "#000000" : "#FFFFFF",
        primaryShadow: "none",
        defaultShadow: "none",
        defaultBg: isDark ? "#0A0A0A" : "#FFFFFF",
        defaultBorderColor: isDark ? "#2E2E2E" : "#EAEAEA",
        defaultColor: isDark ? "#EDEDED" : "#111111",
        fontWeight: 500,
      },
      Card: {
        headerBg: "transparent",
        colorBgContainer: isDark ? "#0A0A0A" : "#FFFFFF",
        headerFontSize: 14,
        headerFontSizeSM: 13.5,
        borderRadiusLG: 8,
        paddingLG: 20,
      },
      Table: {
        headerBg: isDark ? "#0F0F0F" : "#FAFAFA",
        headerColor: isDark ? "#A1A1A1" : "#666666",
        headerSplitColor: "transparent",
        borderColor: isDark ? "#1F1F1F" : "#EAEAEA",
        rowHoverBg: isDark ? "#111111" : "#FAFAFA",
        cellPaddingBlockSM: 10,
        cellPaddingInlineSM: 14,
      },
      Tag: {
        borderRadiusSM: 999,
        defaultBg: isDark ? "#171717" : "#F2F2F2",
        defaultColor: isDark ? "#CCCCCC" : "#444444",
      },
      Segmented: {
        trackBg: isDark ? "#111111" : "#F2F2F2",
        itemSelectedBg: isDark ? "#242424" : "#FFFFFF",
        itemColor: isDark ? "#888888" : "#666666",
        itemSelectedColor: isDark ? "#FFFFFF" : "#111111",
        itemHoverColor: isDark ? "#EDEDED" : "#111111",
        borderRadius: 6,
        borderRadiusSM: 6,
      },
      Input: {
        borderRadius: 6,
        colorBgContainer: isDark ? "#0A0A0A" : "#FFFFFF",
        activeBorderColor: isDark ? "#555555" : "#111111",
        hoverBorderColor: isDark ? "#444444" : "#999999",
        activeShadow: isDark ? "0 0 0 2px rgba(255,255,255,0.12)" : "0 0 0 2px rgba(0,0,0,0.08)",
      },
      Select: {
        borderRadius: 6,
        colorBgContainer: isDark ? "#0A0A0A" : "#FFFFFF",
        optionSelectedBg: isDark ? "#1F1F1F" : "#F2F2F2",
        optionSelectedColor: isDark ? "#FFFFFF" : "#111111",
      },
      Modal: {
        borderRadiusLG: 10,
        contentBg: isDark ? "#0A0A0A" : "#FFFFFF",
        headerBg: isDark ? "#0A0A0A" : "#FFFFFF",
      },
      Drawer: {
        colorBgElevated: isDark ? "#0A0A0A" : "#FFFFFF",
        paddingLG: 22,
      },
      Alert: {
        borderRadiusLG: 8,
      },
    },
  };
}

export const testmeshTheme: ThemeConfig = buildTestmeshTheme("dark");
