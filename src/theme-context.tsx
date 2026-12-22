import { ConfigProvider } from "antd";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { buildTestmeshTheme, type ThemeMode } from "./theme";
import { ThemeContext, type ThemeContextValue } from "./theme-store";

const STORAGE_KEY = "testmesh:theme-mode";

function readInitialMode(): ThemeMode {
  if (typeof window === "undefined") return "dark";
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore storage access issues
  }
  return "dark";
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readInitialMode);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", mode);
    try {
      window.localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // ignore
    }
  }, [mode]);

  const value = useMemo<ThemeContextValue>(() => ({
    mode,
    setMode: setModeState,
    toggleMode: () => setModeState((current) => (current === "dark" ? "light" : "dark")),
  }), [mode]);

  const themeConfig = useMemo(() => buildTestmeshTheme(mode), [mode]);

  return (
    <ThemeContext.Provider value={value}>
      <ConfigProvider theme={themeConfig}>{children}</ConfigProvider>
    </ThemeContext.Provider>
  );
}
