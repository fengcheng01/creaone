/**
 * CreaOne 桌面端主应用根组件
 * 组装自定义标题栏、三栏工作台、设置弹窗与全局 Toast 容器
 */

import React from "react";
import { WorkbenchProvider, useWorkbench } from "./stores/workbench";
import { TitleBar } from "./components/TitleBar";
import { Sidebar } from "./components/Sidebar";
import { ChatStage } from "./components/ChatStage";
import { RightPanel } from "./components/RightPanel";
import { OrchestratorStudio } from "./components/studio/OrchestratorStudio";
import { SettingsModal } from "./components/SettingsModal";
import { ToastContainer } from "./components/ToastContainer";

const WorkbenchShell: React.FC = () => {
  const { rightCollapsed, mainView } = useWorkbench();

  return (
    <div className="app-shell">
      <TitleBar />
      {mainView === "studio" ? (
        <OrchestratorStudio />
      ) : (
        <div className={`workspace-layout ${rightCollapsed ? "right-collapsed" : ""}`}>
          <Sidebar />
          <ChatStage />
          <RightPanel />
        </div>
      )}
      <SettingsModal />
      <ToastContainer />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <WorkbenchProvider>
      <WorkbenchShell />
    </WorkbenchProvider>
  );
};

export default App;
