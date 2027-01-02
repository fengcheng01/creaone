/**
 * CreaOne 前端入口文件
 */

import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/tokens.css";
import "./styles/lucian-uxui.css";
import "./styles/app.css";
import "./styles/navigation.css";
import "./styles/select.css";
import "./styles/prompt-polish.css";
import "./styles/workbench.css";
import "./styles/project-control.css";
import "./styles/workbench-v3.css";
import "./styles/workbench-slim.css";
import "./styles/motion.css";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { installRendererJankMonitor } from "./utils/jankMonitor";

installRendererJankMonitor();
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary root scope="工作台">
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
