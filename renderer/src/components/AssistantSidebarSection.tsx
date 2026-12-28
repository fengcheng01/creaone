/**
 * 左侧单一侧栏内的唯一长期个人助手入口区（A10）
 * 保持与下方普通项目工作空间与普通会话列表完全独立；无多 Bot 下拉、无新建 Bot、无圆桌。
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, Clock3, MessageSquare, Plus, Settings2, Sparkles } from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { AssistantProfile, AssistantTopic } from "../types/contract";
import { createLiveOpenHandler } from "../utils/projectControlLive";

function openAssistantTab(
  tab: "topics" | "memory" | "watches" | "drafts",
  setMainView: (view: "chat" | "studio" | "tasks" | "assistant") => void,
  openAssistantSpace?: (tab: "topics" | "memory" | "watches" | "drafts") => void,
) {
  if (openAssistantSpace) {
    openAssistantSpace(tab);
  } else {
    setMainView("assistant");
    window.dispatchEvent(new CustomEvent("creaone:assistant-tab", { detail: { tab } }));
  }
}

export const AssistantSidebarSection: React.FC = () => {
  const { activeSession, selectSession, setMainView, openAssistantSpace, pushToast, runtimeStatus } = useWorkbench();
  const [profile, setProfile] = useState<AssistantProfile | null>(null);
  const [topics, setTopics] = useState<AssistantTopic[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [creating, setCreating] = useState(false);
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
      const [p, ts, ds] = await Promise.all([
        apiClient.assistantProfile(),
        apiClient.assistantTopics(),
        apiClient.assistantDrafts(),
      ]);
      if (!mountedRef.current) return;
      setProfile(p);
      setTopics(ts);
      setPendingCount(ds.filter((d) => d.status === "pending").length);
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

  const homeTopic = topics.find((t) => t.topicKind === "home") ?? topics[0] ?? null;
  const recentTopics = topics.filter((t) => t.sessionId !== homeTopic?.sessionId).slice(0, 4);

  const openTopic = async (sessionId: string) => {
    await selectSession(sessionId);
    setMainView("chat");
  };

  const handleNewTopic = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const created = await apiClient.createAssistantTopic({ title: "新话题" });
      await loadSidebar();
      if (!mountedRef.current) return;
      await openTopic(created.sessionId);
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "创建话题失败", "error");
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  return (
    <section className="pa-sidebar-section" aria-label="个人助手入口">
      <div className="pa-sidebar-card">
        <button
          type="button"
          className="pa-sidebar-identity"
          onClick={() => {
            if (homeTopic) void openTopic(homeTopic.sessionId);
            else setMainView("assistant");
          }}
          aria-label={`打开${profile?.name ?? "小一"}主对话`}
        >
          <span className="pa-sidebar-avatar" aria-hidden="true">
            <Bot size={15} />
          </span>
          <span className="pa-sidebar-meta">
            <strong>{profile?.name ?? "小一"}</strong>
            <small>你的个人助手</small>
          </span>
        </button>
        <button
          type="button"
          className="pa-icon-btn"
          title="助手空间与设置"
          aria-label="打开助手空间"
          onClick={() => openAssistantTab("topics", setMainView, openAssistantSpace)}
        >
          <Settings2 size={14} />
        </button>
      </div>

      <div className="pa-sidebar-topics">
        <div className="pa-sidebar-row-head">
          <span>对话话题</span>
          <button
            type="button"
            className="pa-mini-action"
            disabled={creating || runtimeStatus !== "online"}
            onClick={() => void handleNewTopic()}
            aria-label="新建助手话题"
          >
            <Plus size={12} aria-hidden="true" />
            新话题
          </button>
        </div>
        {homeTopic && (
          <button
            type="button"
            className={`pa-sidebar-link ${activeSession?.id === homeTopic.sessionId ? "active" : ""}`}
            onClick={() => void openTopic(homeTopic.sessionId)}
          >
            <MessageSquare size={13} aria-hidden="true" />
            <span>主对话</span>
            {(homeTopic.queuedEngine || homeTopic.overrideEngine) && (
              <span className="pa-sidebar-dot" title="已设置临时或待生效底座" />
            )}
          </button>
        )}
        {recentTopics.map((topic) => (
          <button
            key={topic.sessionId}
            type="button"
            className={`pa-sidebar-link ${activeSession?.id === topic.sessionId ? "active" : ""}`}
            onClick={() => void openTopic(topic.sessionId)}
          >
            <MessageSquare size={13} aria-hidden="true" />
            <span>{topic.title || "未命名话题"}</span>
            {(topic.queuedEngine || topic.overrideEngine) && (
              <span className="pa-sidebar-dot" title="已设置临时或待生效底座" />
            )}
          </button>
        ))}
      </div>

      <div className="pa-sidebar-spaces" role="navigation" aria-label="助手空间">
        <button
          type="button"
          className="pa-sidebar-space-btn"
          onClick={() => openAssistantTab("memory", setMainView, openAssistantSpace)}
        >
          <Sparkles size={13} aria-hidden="true" />
          <span>记忆</span>
        </button>
        <button
          type="button"
          className="pa-sidebar-space-btn"
          onClick={() => openAssistantTab("watches", setMainView, openAssistantSpace)}
        >
          <Clock3 size={13} aria-hidden="true" />
          <span>提醒</span>
        </button>
        <button
          type="button"
          className="pa-sidebar-space-btn"
          onClick={() => openAssistantTab("drafts", setMainView, openAssistantSpace)}
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          <span>活动{pendingCount > 0 ? ` (${pendingCount})` : ""}</span>
        </button>
      </div>
    </section>
  );
};
