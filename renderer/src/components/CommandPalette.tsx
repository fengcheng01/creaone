/**
 * 全局命令中枢组件（⌘⇧P / Ctrl+Shift+P）
 * 使用原生 <dialog> + showModal() 提供真模态焦点陷阱与 Esc 分层关闭，
 * 复用现有设置索引、视图离开保护与未保存确认机制。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Command, CornerDownLeft, Search } from "lucide-react";
import { useWorkbench } from "../stores/workbench";
import {
  buildCommandPaletteEntries,
  filterCommandPaletteEntries,
  type CommandPaletteEntry,
  type CommandPaletteGroup,
} from "../utils/commandPalette";
import { confirmLeaveStudio } from "./TaskCenter";
import { requestLeaveDagStudio } from "../utils/dagStudioNavigation";

const GROUP_ORDER: CommandPaletteGroup[] = ["快捷操作", "视图", "会话", "设置直达"];

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({ open, onClose }) => {
  const {
    sessions,
    osStyle,
    theme,
    rightCollapsed,
    pendingApprovals,
    dagStudioOpen,
    createSession,
    selectSession,
    setMainView,
    openOrchestratorStudio,
    openDagStudio,
    closeDagStudio,
    toggleTheme,
    toggleRightPanel,
    openSettings,
    runtimeStatus,
  } = useWorkbench();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const pendingSessionIds = useMemo(
    () => new Set(pendingApprovals.map((a) => a.sessionId).filter(Boolean) as string[]),
    [pendingApprovals],
  );

  const allEntries = useMemo(
    () =>
      buildCommandPaletteEntries({
        sessions,
        osStyle,
        theme,
        rightCollapsed,
        pendingSessionIds,
      }),
    [sessions, osStyle, theme, rightCollapsed, pendingSessionIds],
  );

  const results = useMemo(
    () => filterCommandPaletteEntries(allEntries, query),
    [allEntries, query],
  );

  const grouped = useMemo(() => {
    const map = new Map<CommandPaletteGroup, Array<{ entry: CommandPaletteEntry; index: number }>>();
    results.forEach((entry, index) => {
      const list = map.get(entry.group) ?? [];
      list.push({ entry, index });
      map.set(entry.group, list);
    });
    return GROUP_ORDER.filter((g) => map.has(g)).map((group) => ({
      group,
      items: map.get(group) ?? [],
    }));
  }, [results]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !dialog.contains(active)) {
        returnFocusRef.current = active;
      }
      setQuery("");
      setActiveIndex(0);
      if (!dialog.open) dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
      if (returnFocusRef.current?.isConnected) {
        returnFocusRef.current.focus();
      }
    }
  }, [open]);

  useEffect(() => {
    if (activeIndex >= results.length) setActiveIndex(0);
  }, [activeIndex, results.length]);

  const leaveStudioThen = (fn: () => void) => {
    const runLeave = () => {
      void confirmLeaveStudio().then((ok) => {
        if (!ok) return;
        closeDagStudio();
        fn();
      });
    };
    if (!dagStudioOpen || !requestLeaveDagStudio(runLeave)) {
      runLeave();
    }
  };

  const executeEntry = (entry: CommandPaletteEntry) => {
    onClose();
    if (entry.kind === "action") {
      if (entry.targetId === "new-session") {
        if (runtimeStatus === "online") {
          void createSession().then((session) => {
            if (session) document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
          });
        }
      } else if (entry.targetId === "toggle-theme") {
        toggleTheme();
      } else if (entry.targetId === "toggle-right-panel") {
        toggleRightPanel();
      }
      return;
    }
    if (entry.kind === "view") {
      if (entry.targetId === "chat") leaveStudioThen(() => setMainView("chat"));
      else if (entry.targetId === "tasks") leaveStudioThen(() => setMainView("tasks"));
      else if (entry.targetId === "assistant") leaveStudioThen(() => setMainView("assistant"));
      else if (entry.targetId === "orchestrator") {
        if (dagStudioOpen) {
          if (!requestLeaveDagStudio(() => openOrchestratorStudio())) {
            closeDagStudio();
            openOrchestratorStudio();
          }
        } else {
          openOrchestratorStudio();
        }
      } else if (entry.targetId === "dag") {
        openDagStudio();
      }
      return;
    }
    if (entry.kind === "session") {
      leaveStudioThen(() => {
        setMainView("chat");
        void selectSession(entry.targetId);
      });
      return;
    }
    if (entry.kind === "setting" && entry.settingTab) {
      openSettings(entry.settingTab);
      window.setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent("creaone:locate-setting", { detail: { settingId: entry.targetId } }),
        );
      }, 90);
    }
  };

  if (!open) return <dialog ref={dialogRef} className="cmdk-dialog" aria-label="全局命令中枢" />;

  return (
    <dialog
      ref={dialogRef}
      className="cmdk-dialog"
      aria-label="全局命令中枢"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="cmdk-search-row">
        <Search size={16} aria-hidden="true" />
        <input
          ref={inputRef}
          className="cmdk-search-input"
          type="search"
          aria-label="搜索视图、会话、设置项或指令"
          placeholder="搜索视图、会话、设置项（如：字号 / 托盘 / MCP）或指令…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              if (results.length > 0) setActiveIndex((i) => (i + 1) % results.length);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              if (results.length > 0) setActiveIndex((i) => (i - 1 + results.length) % results.length);
            } else if (event.key === "Home") {
              event.preventDefault();
              setActiveIndex(0);
            } else if (event.key === "End") {
              event.preventDefault();
              if (results.length > 0) setActiveIndex(results.length - 1);
            } else if (event.key === "Enter" && results[activeIndex]) {
              event.preventDefault();
              executeEntry(results[activeIndex]);
            }
          }}
        />
        <span className="cmdk-kbd">Esc</span>
      </div>

      <div className="cmdk-results" role="listbox" aria-label="命令结果">
        {grouped.length === 0 ? (
          <div className="cmdk-empty" role="status">
            <span>无匹配命令。试试：</span>
            <div className="cmdk-empty-suggestions">
              {["字号", "主题", "任务中心", "托盘", "MCP"].map((term) => (
                <button
                  key={term}
                  type="button"
                  className="search-suggest-chip"
                  onClick={() => {
                    setQuery(term);
                    setActiveIndex(0);
                    inputRef.current?.focus();
                  }}
                >
                  {term}
                </button>
              ))}
            </div>
          </div>
        ) : (
          grouped.map(({ group, items }) => (
            <div key={group} role="group" aria-label={group}>
              <div className="cmdk-group-label">{group}</div>
              {items.map(({ entry, index }) => (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={`cmdk-item${index === activeIndex ? " is-selected" : ""}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => executeEntry(entry)}
                >
                  <span className="cmdk-item-main">
                    <Command size={14} aria-hidden="true" />
                    <span className="cmdk-item-label">{entry.label}</span>
                  </span>
                  {entry.shortcut ? (
                    <span className="cmdk-kbd">{entry.shortcut}</span>
                  ) : entry.subtitle ? (
                    <span className="cmdk-item-sub">{entry.subtitle}</span>
                  ) : null}
                </button>
              ))}
            </div>
          ))
        )}
      </div>

      <div className="cmdk-foot">
        <span>↑↓ 选择 · <CornerDownLeft size={11} style={{ verticalAlign: "-1px" }} aria-hidden="true" /> 执行 · Esc 关闭</span>
        <span>{osStyle === "mac" ? "⌘⇧P" : "Ctrl+Shift+P"} 随时呼出</span>
      </div>
    </dialog>
  );
};
