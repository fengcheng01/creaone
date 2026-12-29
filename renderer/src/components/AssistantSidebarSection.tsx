/**
 * 左侧单一侧栏内的唯一长期个人助手入口区（A10）
 * 保持与下方普通项目工作空间与普通会话列表完全独立；无多 Bot 下拉、无新建 Bot、无圆桌。
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { AssistantProfile } from "../types/contract";
import { createLiveOpenHandler } from "../utils/projectControlLive";

export const AssistantSidebarSection: React.FC = () => {
  const { mainView, setMainView, openAssistantSpace } = useWorkbench();
  const [profile, setProfile] = useState<AssistantProfile | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSidebar = useCallback(async () => {
    try {
      const p = await apiClient.assistantProfile();
      if (!mountedRef.current) return;
      setProfile(p);
    } catch {
      // 侧栏个人助手区块读取失败不影响普通项目列表。
    }
  }, []);

  useEffect(() => {
    void loadSidebar();
  }, [loadSidebar]);

  useEffect(() => {
    const handleOpen = createLiveOpenHandler(() => {
      void loadSidebar();
    });
    const unsubscribe = apiClient.subscribeSessionStream(null, {
      onOpen: handleOpen,
      onAssistantUpdated: () => {
        if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = window.setTimeout(() => {
          refreshTimerRef.current = null;
          void loadSidebar();
        }, 150);
      },
    });
    return () => {
      unsubscribe();
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [loadSidebar]);

  const name = profile?.name ?? "我的 Bot";
  const openSpace = () => {
    if (openAssistantSpace) {
      openAssistantSpace("topics");
    } else {
      setMainView("assistant");
      window.dispatchEvent(new CustomEvent("creaone:assistant-tab", { detail: { tab: "topics" } }));
    }
  };

  return (
    <section className="pa-sidebar-section" aria-label="个人助手入口">
      <button
        type="button"
        className="pa-sidebar-identity"
        aria-current={mainView === "assistant" ? "page" : undefined}
        aria-label={`打开${name}`}
        title={name}
        onClick={openSpace}
      >
        <span className="pa-sidebar-avatar" aria-hidden="true">
          <Bot size={14} />
        </span>
        <strong className="pa-sidebar-name">{name}</strong>
      </button>
    </section>
  );
};
