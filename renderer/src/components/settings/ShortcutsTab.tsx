import React, { useEffect, useMemo, useState } from "react";
import { RotateCcw, Trash2 } from "lucide-react";
import { useWorkbench } from "../../stores/workbench";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { DEFAULT_GLOBAL_SHORTCUT } from "../../types/contract";
import {
  APP_SHORTCUT_IDS,
  appShortcutValidationError,
  resolveAppShortcuts,
  shortcutFromEvent,
  shortcutsConflict,
  type AppShortcutConfig,
  type AppShortcutId
} from "../../../../common/shortcuts.ts";
import {
  APP_SHORTCUT_ACTIONS,
  appShortcutAction,
  appShortcutErrorMap,
  hasAppShortcutErrors,
  shortcutDisplayParts,
  shortcutDisplayText
} from "../../utils/appShortcuts";

const GLOBAL_PRESETS = ["Alt+Space", "Ctrl+Shift+Space", "Ctrl+Alt+C", "F9"];

function isModifierKey(key: string) {
  return key === "Alt" || key === "Control" || key === "Meta" || key === "Shift" || key === "OS";
}

export const ShortcutsTab: React.FC = () => {
  const {
    appShortcuts,
    desktopConfig,
    osStyle,
    saveAppShortcuts,
    saveGlobalShortcut,
    savingGlobalShortcut
  } = useWorkbench();
  const [draft, setDraft] = useState<AppShortcutConfig>(() => ({ ...appShortcuts }));
  const [editedIds, setEditedIds] = useState<Set<AppShortcutId>>(() => new Set());
  const [recordingId, setRecordingId] = useState<AppShortcutId | null>(null);
  const [recorderError, setRecorderError] = useState("");
  const [recorderHint, setRecorderHint] = useState("");
  const [savingAppShortcuts, setSavingAppShortcuts] = useState(false);
  const [globalDraft, setGlobalDraft] = useState(desktopConfig?.globalShortcut ?? "");
  const [globalEdited, setGlobalEdited] = useState(false);
  const [globalError, setGlobalError] = useState("");

  const savedGlobalShortcut = desktopConfig?.globalShortcut ?? "";
  useEffect(() => {
    if (!globalEdited) setGlobalDraft(savedGlobalShortcut);
  }, [savedGlobalShortcut, globalEdited]);

  useEffect(() => {
    setDraft((previous) => {
      let next = previous;
      for (const id of APP_SHORTCUT_IDS) {
        if (!editedIds.has(id) && previous[id] !== appShortcuts[id]) {
          if (next === previous) next = { ...previous };
          next[id] = appShortcuts[id];
        }
      }
      return next;
    });
  }, [appShortcuts, editedIds]);

  const effectiveDraft = useMemo(() => {
    const resolved = { ...draft };
    for (const id of APP_SHORTCUT_IDS) {
      if (!editedIds.has(id)) resolved[id] = appShortcuts[id];
    }
    return resolved;
  }, [appShortcuts, draft, editedIds]);
  const globalValue = globalEdited ? globalDraft : savedGlobalShortcut;

  const errors = useMemo(
    () => appShortcutErrorMap(effectiveDraft, osStyle, savedGlobalShortcut),
    [effectiveDraft, osStyle, savedGlobalShortcut]
  );
  const dirty = APP_SHORTCUT_IDS.some(
    (id) => editedIds.has(id) && effectiveDraft[id] !== appShortcuts[id]
  );
  useUnsavedChangesGuard(dirty || globalEdited, "快捷键草稿", "settings");
  const blocked = hasAppShortcutErrors(errors);
  const shortcutHostAvailable = Boolean(window.creaoneHost);

  const globalDraftConflict = useMemo(() => {
    const candidate = globalValue.trim();
    if (!candidate) return "";
    const conflict = APP_SHORTCUT_IDS.find((id) =>
      effectiveDraft[id] && shortcutsConflict(candidate, effectiveDraft[id], osStyle)
    );
    return conflict
      ? `与「${appShortcutAction(conflict).label}」使用了相同快捷键，请先调整应用内快捷键`
      : "";
  }, [globalValue, effectiveDraft, osStyle]);

  const stopRecording = () => {
    setRecordingId(null);
    setRecorderError("");
    setRecorderHint("");
  };

  const startRecording = (id: AppShortcutId) => {
    if (recordingId === id) {
      stopRecording();
      return;
    }
    setRecordingId(id);
    setRecorderError("");
    setRecorderHint("请按下组合键，Esc 取消");
  };

  const handleRecorderKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    id: AppShortcutId
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      stopRecording();
      return;
    }
    if (event.repeat || event.nativeEvent.isComposing) return;
    if (isModifierKey(event.key)) {
      setRecorderHint("继续按下主键，Esc 取消");
      return;
    }
    const shortcut = shortcutFromEvent({
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
      getModifierState: (modifier) =>
        event.nativeEvent.getModifierState?.(modifier) ?? false
    }, osStyle);
    if (!shortcut) {
      setRecorderError("请使用字母、数字、F1–F24、Space 或 Enter 组合");
      setRecorderHint("请重新按下组合键，Esc 取消");
      return;
    }
    const validationError = appShortcutValidationError(shortcut, osStyle);
    if (validationError) {
      setRecorderError(validationError);
      setRecorderHint("请重新按下组合键，Esc 取消");
      return;
    }
    setDraft((previous) => ({ ...previous, [id]: shortcut }));
    setEditedIds((previous) => new Set(previous).add(id));
    stopRecording();
  };

  const handleSaveAppShortcuts = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dirty || blocked || savingAppShortcuts) return;
    setSavingAppShortcuts(true);
    try {
      const saved = await saveAppShortcuts(effectiveDraft);
      if (saved) {
        setDraft(resolveAppShortcuts(saved.appShortcuts, osStyle));
        setEditedIds(new Set());
      }
    } finally {
      setSavingAppShortcuts(false);
    }
  };

  const saveGlobalValue = async (accelerator: string) => {
    const candidate = accelerator.trim();
    if (candidate) {
      const conflict = APP_SHORTCUT_IDS.find((id) =>
        effectiveDraft[id] && shortcutsConflict(candidate, effectiveDraft[id], osStyle)
      );
      if (conflict) {
        setGlobalError(`与「${appShortcutAction(conflict).label}」使用了相同快捷键，请先调整应用内快捷键`);
        return null;
      }
    }
    setGlobalError("");
    const saved = await saveGlobalShortcut(candidate);
    if (saved) {
      setGlobalDraft(saved.globalShortcut);
      setGlobalEdited(false);
    }
    return saved;
  };

  const handleSaveGlobal = async (event: React.FormEvent) => {
    event.preventDefault();
    if (globalDraftConflict) {
      setGlobalError(globalDraftConflict);
      return;
    }
    await saveGlobalValue(globalValue);
  };

  return (
    <div className="shortcuts-settings" data-setting-id="shortcuts">
      <form className="ext-card shortcut-card" onSubmit={(event) => void handleSaveAppShortcuts(event)}>
        <div className="ext-top">
          <div className="shortcut-card-title">
            <strong>应用内快捷键</strong>
            <span className="source-tag builtin">仅 CreaOne 聚焦时生效</span>
          </div>
          <span className="source-tag">{savingAppShortcuts ? "保存中…" : "按动作自定义"}</span>
        </div>
        <p className="shortcut-intro">
          点击按键组合后直接按下新的快捷键。需要使用 Ctrl、Command 或 Alt，功能键可单独使用；文本编辑、窗口关闭等必要组合保持固定。
        </p>

        <div className="shortcut-list">
          {APP_SHORTCUT_ACTIONS.map((action) => {
            const shortcut = effectiveDraft[action.id];
            const recording = recordingId === action.id;
            const actionError = errors[action.id];
            const parts = shortcutDisplayParts(shortcut, osStyle);
            return (
              <div
                key={action.id}
                className={`shortcut-row${recording ? " is-recording" : ""}${actionError ? " is-conflict" : ""}`}
              >
                <div className="shortcut-copy">
                  <strong>{action.label}</strong>
                  <span>{action.description}</span>
                  {actionError && <span className="shortcut-row-error" role="alert">{actionError}</span>}
                </div>
                <div className="shortcut-controls">
                  <button
                    type="button"
                    className="shortcut-recorder"
                    aria-label={`${recording ? "正在录制" : "修改"}${action.label}快捷键`}
                    aria-pressed={recording}
                    aria-invalid={Boolean(actionError)}
                    disabled={!recording && savingAppShortcuts}
                    onClick={() => startRecording(action.id)}
                    onBlur={() => {
                      if (recording) stopRecording();
                    }}
                    onKeyDownCapture={(event) => {
                      if (recording) handleRecorderKeyDown(event, action.id);
                    }}
                  >
                    {recording ? (
                      <span className="shortcut-recording-label">请按组合键…</span>
                    ) : parts.length > 0 ? (
                      <span className="shortcut-keycaps" aria-label={shortcutDisplayText(shortcut, osStyle)}>
                        {parts.map((part, index) => <kbd key={`${part}-${index}`}>{part}</kbd>)}
                      </span>
                    ) : (
                      <span className="shortcut-unset">未设置</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="icon-btn shortcut-tool-btn"
                    title="清除该快捷键"
                    aria-label={`清除${action.label}快捷键`}
                    disabled={!shortcut || savingAppShortcuts}
                    onClick={() => {
                      stopRecording();
                      setEditedIds((previous) => new Set(previous).add(action.id));
                      setDraft((previous) => ({ ...previous, [action.id]: "" }));
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn shortcut-tool-btn"
                    title={`恢复默认（${shortcutDisplayText(action.defaultShortcut, osStyle)}）`}
                    aria-label={`恢复${action.label}默认快捷键`}
                    disabled={shortcut === action.defaultShortcut || savingAppShortcuts}
                    onClick={() => {
                      stopRecording();
                      setEditedIds((previous) => new Set(previous).add(action.id));
                      setDraft((previous) => ({ ...previous, [action.id]: action.defaultShortcut }));
                    }}
                  >
                    <RotateCcw size={14} />
                  </button>
                </div>
                {recording && (
                  <div className="shortcut-recording-help" aria-live="polite">
                    {recorderHint}
                  </div>
                )}
                {recording && recorderError && (
                  <div className="shortcut-row-error shortcut-recording-error" role="alert">
                    {recorderError}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {blocked && (
          <div className="shortcut-conflict" role="alert">
            请先处理标红的快捷键冲突或保留组合，再保存设置。
          </div>
        )}

        <div className="shortcut-actions">
          <button
            type="button"
            className="btn btn-subtle"
            disabled={savingAppShortcuts}
            onClick={() => {
              stopRecording();
              setEditedIds(new Set(APP_SHORTCUT_IDS));
              setDraft({ ...resolveAppShortcuts(undefined, osStyle) });
            }}
          >
            全部恢复默认
          </button>
          <button
            type="submit"
            className="btn btn-accent"
            disabled={!dirty || blocked || savingAppShortcuts}
          >
            {savingAppShortcuts ? "保存中…" : "保存应用内快捷键"}
          </button>
        </div>
      </form>

      <form className="ext-card" onSubmit={(event) => void handleSaveGlobal(event)}>
        <div className="ext-top">
          <div className="shortcut-card-title">
            <strong>全局唤起快捷键</strong>
            <span className="source-tag builtin">
              {savedGlobalShortcut ? `当前：${savedGlobalShortcut}` : "已关闭"}
            </span>
          </div>
        </div>

        <p className="shortcut-intro">
          在任意应用中按下快捷键即可呼出 CreaOne 工作台，因此会直接占用系统组合键。支持 Electron Accelerator 写法；
          无效或已被其它软件占用时会保留原设置。
        </p>

        {shortcutHostAvailable ? (
          <>
            <div className="form-grid">
              <label className="form-field">
                <span className="form-label">快捷键（留空表示关闭）</span>
                <input
                  type="text"
                  className="form-input"
                  style={{ fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-sm)" }}
                  value={globalValue}
                  onChange={(event) => {
                    setGlobalDraft(event.target.value);
                    setGlobalEdited(true);
                    setGlobalError("");
                  }}
                  placeholder="Alt+Space"
                  maxLength={64}
                  aria-invalid={Boolean(globalError || globalDraftConflict)}
                />
              </label>

              <label className="about-checkbox-row">
                <input
                  type="checkbox"
                  checked={Boolean(savedGlobalShortcut)}
                  disabled={savingGlobalShortcut}
                  onChange={(event) => void saveGlobalValue(
                    event.target.checked ? DEFAULT_GLOBAL_SHORTCUT : ""
                  )}
                  style={{ accentColor: "var(--accent)" }}
                />
                <span>启用全局唤起快捷键（关闭后仍可从托盘或任务栏打开）</span>
              </label>
            </div>

            {(globalError || globalDraftConflict) && (
              <div className="shortcut-conflict" role="alert">
                {globalError || globalDraftConflict}
              </div>
            )}

            <div className="shortcut-actions">
              {GLOBAL_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="btn btn-subtle"
                  disabled={savingGlobalShortcut}
                  onClick={() => void saveGlobalValue(preset)}
                >
                  {preset}
                </button>
              ))}
              <button
                type="submit"
                className="btn btn-accent"
                disabled={savingGlobalShortcut || Boolean(globalDraftConflict)}
              >
                {savingGlobalShortcut ? "保存中…" : "保存快捷键"}
              </button>
            </div>
          </>
        ) : (
          <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>全局唤起快捷键仅在桌面端可用。</div>
        )}
      </form>
    </div>
  );
};
