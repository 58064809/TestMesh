import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "antd/dist/reset.css";
import "./styles.css";
import AuthGate from "./AuthGate";
import { ThemeProvider } from "./theme-context";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider>
      <AuthGate><App /></AuthGate>
    </ThemeProvider>
  </React.StrictMode>,
);
