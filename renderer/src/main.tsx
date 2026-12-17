/**
 * CreaOne 前端入口文件
 */

import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/tokens.css";
import "./styles/lucian-uxui.css";
import "./styles/app.css";
import "./styles/navigation.css";
import { App } from "./App";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
