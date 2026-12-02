/**
 * 右侧按需上下文面板组件
 * 核心实现代码快照列表、Unified Diff 着色对比、单文件/整轮一键撤销及 40901 外部修改冲突强覆盖弹窗
 * 同时为表格与图表、评审清单、工作浏览器提供清晰的 v0.1 状态与 Phase 2/3 路线引导
 */

import React, { useEffect, useMemo, useState } from "react";
import type { FileSnapshot, RightTabType } from "../types/contract";
import { useWorkbench } from "../stores/workbench";

const RIGHT_TABS: Array<{ id: RightTabType; label: string }> = [
  { id: "diff", label: "代码与 Diff" },
  { id: "table", label: "表格与图表" },
  { id: "review", label: "评审清单" },
  { id: "browser", label: "工作浏览器" }
];

/** 解析 Unified Diff 文本并返回带样式分类的行数组 */
function parseDiffLines(diffText: string): Array<{ kind: "hunk" | "add" | "del" | "ctx"; text: string }> {
  if (!diffText) return [];
  return diffText.split(/\r?\n/).map((line) => {
    if (line.startsWith("@@") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("Index:") || line.startsWith("===")) {
      return { kind: "hunk", text: line };
    }
    if (line.startsWith("+")) {
      return { kind: "add", text: line };
    }
    if (line.startsWith("-")) {
      return { kind: "del", text: line };
    }
    return { kind: "ctx", text: line };
  });
}

/** 冲突二次确认待执行动作 */
type ConflictPendingAction =
  | { kind: "single"; snapshotId: string; filePath: string; message: string }
  | { kind: "turn"; turnId: string; message: string };

export const RightPanel: React.FC = () => {
  const {
    rightTab,
    setRightTab,
    activeSession,
    snapshots,
    refreshSnapshots,
    revertSingleSnapshot,
    revertTurnSnapshots,
    pushToast
  } = useWorkbench();

  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string | null>(null);
  const [busyRevertId, setBusyRevertId] = useState<string | null>(null);
  const [conflictAction, setConflictAction] = useState<ConflictPendingAction | null>(null);

  // 本地辅助复核清单状态（v0.1 会话内自检使用）
  const [localChecks, setLocalChecks] = useState<Array<{ id: string; text: string; done: boolean }>>([]);
  const [newCheckText, setNewCheckText] = useState("");

  /** 当快照列表变更时默认选中第一条 */
  useEffect(() => {
    if (snapshots.length === 0) {
      setSelectedSnapshotId(null);
      return;
    }
    if (!selectedSnapshotId || !snapshots.some((s) => s.id === selectedSnapshotId)) {
      setSelectedSnapshotId(snapshots[0].id);
    }
  }, [snapshots, selectedSnapshotId]);

  const activeSnapshot: FileSnapshot | null = useMemo(
    () => snapshots.find((s) => s.id === selectedSnapshotId) ?? snapshots[0] ?? null,
    [snapshots, selectedSnapshotId]
  );

  /** 按 turnId 分组统计，便于提供整轮撤销 */
  const turnGroups = useMemo(() => {
    const map = new Map<string, FileSnapshot[]>();
    for (const snap of snapshots) {
      const list = map.get(snap.turnId) ?? [];
      list.push(snap);
      map.set(snap.turnId, list);
    }
    return Array.from(map.entries()).map(([turnId, items]) => ({
      turnId,
      items,
      hasActive: items.some((i) => !i.reverted),
      totalAdd: items.reduce((sum, i) => sum + i.additions, 0),
      totalDel: items.reduce((sum, i) => sum + i.deletions, 0)
    }));
  }, [snapshots]);

  const diffLines = useMemo(
    () => (activeSnapshot ? parseDiffLines(activeSnapshot.diffText) : []),
    [activeSnapshot]
  );

  /** 执行单文件撤销 */
  const handleRevertSingle = async (snap: FileSnapshot, force = false) => {
    setBusyRevertId(snap.id);
    try {
      const res = await revertSingleSnapshot(snap.id, force);
      if (res.conflict) {
        setConflictAction({
          kind: "single",
          snapshotId: snap.id,
          filePath: snap.filePath,
          message: res.message || "文件已被外部修改，是否确认强制覆盖回滚？"
        });
      }
    } finally {
      setBusyRevertId(null);
    }
  };

  /** 执行整轮撤销 */
  const handleRevertTurn = async (turnId: string, force = false) => {
    setBusyRevertId(`turn-${turnId}`);
    try {
      const res = await revertTurnSnapshots(turnId, force);
      if (res.conflict) {
        setConflictAction({
          kind: "turn",
          turnId,
          message: res.message || "本轮存在已被外部修改的文件，是否确认整轮强制覆盖回滚？"
        });
      }
    } finally {
      setBusyRevertId(null);
    }
  };

  /** 冲突确认后强制执行覆盖回滚 */
  const handleConfirmForceRevert = async () => {
    if (!conflictAction) return;
    const pending = conflictAction;
    setConflictAction(null);
    if (pending.kind === "single") {
      setBusyRevertId(pending.snapshotId);
      try {
        await revertSingleSnapshot(pending.snapshotId, true);
      } finally {
        setBusyRevertId(null);
      }
    } else {
      setBusyRevertId(`turn-${pending.turnId}`);
      try {
        await revertTurnSnapshots(pending.turnId, true);
      } finally {
        setBusyRevertId(null);
      }
    }
  };

  const handleAddLocalCheck = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newCheckText.trim();
    if (!trimmed) return;
    setLocalChecks((prev) => [...prev, { id: `chk-${Date.now()}`, text: trimmed, done: false }]);
    setNewCheckText("");
    pushToast("已添加本地复核检查项");
  };

  return (
    <>
      <aside className="right-panel">
        {/* 顶部 4 Tab 切换栏 */}
        <div className="right-tabs">
          {RIGHT_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`right-tab ${rightTab === tab.id ? "active" : ""}`}
              onClick={() => setRightTab(tab.id)}
            >
              {tab.label}
              {tab.id === "diff" && snapshots.length > 0 ? ` (${snapshots.length})` : ""}
            </button>
          ))}
        </div>

        <div className="right-content">
          {/* Tab 1: 代码与 Diff（完整对接 /snapshots 与撤销接口） */}
          {rightTab === "diff" && (
            <>
              <div className="panel-card anim-in">
                <div className="panel-title">
                  <span>写入前快照与变更文件 ({snapshots.length})</span>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "3px 8px", fontSize: 11 }}
                    disabled={!activeSession}
                    onClick={() => void refreshSnapshots()}
                  >
                    刷新快照
                  </button>
                </div>

                {snapshots.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
                    当前会话尚无代码写入快照。每次执行 <code>write_file</code> 或 <code>patch_file</code>{" "}
                    前，Runtime 会自动计算 SHA-256 并保存原始文件快照。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {turnGroups.map((grp) => (
                      <div
                        key={grp.turnId}
                        style={{
                          border: "1px solid var(--border-hairline)",
                          borderRadius: "var(--radius-sm)",
                          padding: 6,
                          background: "var(--bg-shell)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 4
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                            padding: "2px 4px",
                            fontSize: 11
                          }}
                        >
                          <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                            轮次 {grp.turnId.slice(0, 8)} · +{grp.totalAdd} / -{grp.totalDel}
                          </span>
                          {grp.hasActive ? (
                            <button
                              type="button"
                              className="btn btn-danger"
                              style={{ padding: "2px 8px", fontSize: 11 }}
                              disabled={busyRevertId === `turn-${grp.turnId}`}
                              onClick={() => void handleRevertTurn(grp.turnId)}
                            >
                              {busyRevertId === `turn-${grp.turnId}` ? "撤销中…" : "↺ 整轮撤销"}
                            </button>
                          ) : (
                            <span className="source-tag">已整轮回滚</span>
                          )}
                        </div>

                        {grp.items.map((snap) => (
                          <div
                            key={snap.id}
                            className={`diff-file-row ${activeSnapshot?.id === snap.id ? "active" : ""}`}
                            onClick={() => setSelectedSnapshotId(snap.id)}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                              <span
                                style={{
                                  color: snap.reverted
                                    ? "var(--text-muted)"
                                    : snap.isNew
                                      ? "var(--green)"
                                      : "var(--accent)",
                                  fontWeight: 700
                                }}
                              >
                                {snap.reverted ? "↺" : snap.isNew ? "A" : "M"}
                              </span>
                              <span
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                  textDecoration: snap.reverted ? "line-through" : "none",
                                  color: snap.reverted ? "var(--text-muted)" : "var(--text-primary)"
                                }}
                                title={snap.filePath}
                              >
                                {snap.filePath}
                              </span>
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                              <span style={{ fontSize: 11, color: "var(--green)" }}>+{snap.additions}</span>
                              <span style={{ fontSize: 11, color: "var(--red)" }}>-{snap.deletions}</span>
                              {snap.reverted ? (
                                <span className="source-tag">已撤销</span>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-subtle"
                                  style={{ padding: "2px 7px", fontSize: 11 }}
                                  disabled={busyRevertId === snap.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleRevertSingle(snap);
                                  }}
                                >
                                  {busyRevertId === snap.id ? "…" : "撤销"}
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {activeSnapshot && (
                <div className="panel-card anim-in">
                  <div className="panel-title">
                    <span
                      style={{
                        fontFamily: "var(--font-mono)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap"
                      }}
                      title={activeSnapshot.filePath}
                    >
                      {activeSnapshot.filePath}
                    </span>
                    <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                      {activeSnapshot.reverted ? "已恢复快照" : "Unified Diff"}
                    </span>
                  </div>

                  <div className="diff-code">
                    {diffLines.length === 0 ? (
                      <div style={{ padding: 10, color: "var(--text-muted)" }}>无文本 Diff 差异内容</div>
                    ) : (
                      diffLines.map((line, idx) => {
                        const cls =
                          line.kind === "hunk"
                            ? "diff-line diff-hunk"
                            : line.kind === "add"
                              ? "diff-line diff-add"
                              : line.kind === "del"
                                ? "diff-line diff-del"
                                : "diff-line";
                        return (
                          <div key={idx} className={cls}>
                            <span>{line.text || " "}</span>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {/* Tab 2: 表格与图表（v0.1 状态与 Phase 2 引导） */}
          {rightTab === "table" && (
            <div className="panel-card anim-in">
              <div className="panel-title">
                <span>表格与图表预览</span>
                <span className="source-tag team">Phase 2 扩展能力</span>
              </div>
              <div className="phase-placeholder">
                <strong style={{ color: "var(--text-primary)" }}>纯 Node 零 Python 办公数据引擎</strong>
                <p>
                  当前处于 CreaOne v0.1 基础闭环阶段：对话区已支持附加 `.xlsx` / `.csv` / `.docx`
                  路径进行上下文协作，右侧交互式数据表格、聚合图表渲染与 `.xlsx` 导出能力将在 Phase 2
                  接入 <code>exceljs</code> 与 <code>papaparse</code> 后自动启用。
                </p>
              </div>
            </div>
          )}

          {/* Tab 3: 评审清单（v0.1 本地自检项 + Phase 2 结构化文档导出引导） */}
          {rightTab === "review" && (
            <div className="panel-card anim-in">
              <div className="panel-title">
                <span>需求评审复核清单 ({localChecks.filter((c) => c.done).length}/{localChecks.length})</span>
                <span className="source-tag">v0.1 本地笔记</span>
              </div>
              <p style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 10 }}>
                结构化 PRD 自动抽取与 Word 意见书导出将于 Phase 2 接入；当前可记录并勾选人工复核项：
              </p>

              <form onSubmit={handleAddLocalCheck} style={{ display: "flex", gap: 6, marginBottom: 10 }}>
                <input
                  className="form-input"
                  style={{ flex: 1, padding: "5px 8px", fontSize: 12 }}
                  value={newCheckText}
                  onChange={(e) => setNewCheckText(e.target.value)}
                  placeholder="添加需要核对的边界条件或风险项..."
                />
                <button type="submit" className="btn btn-subtle" style={{ padding: "5px 10px" }}>
                  添加
                </button>
              </form>

              {localChecks.length === 0 ? (
                <div className="phase-placeholder">暂无待确认检查项，可在上方快速记录。</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {localChecks.map((item) => (
                    <label
                      key={item.id}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        fontSize: 12.5,
                        padding: "6px 0",
                        borderBottom: "1px solid var(--border-hairline)",
                        cursor: "pointer"
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={item.done}
                        onChange={() =>
                          setLocalChecks((prev) =>
                            prev.map((c) => (c.id === item.id ? { ...c, done: !c.done } : c))
                          )
                        }
                        style={{ marginTop: 3, accentColor: "var(--accent)" }}
                      />
                      <span
                        style={{
                          textDecoration: item.done ? "line-through" : "none",
                          color: item.done ? "var(--text-muted)" : "var(--text-primary)"
                        }}
                      >
                        {item.text}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Tab 4: 工作浏览器（v0.1 状态与 Phase 3 引导） */}
          {rightTab === "browser" && (
            <div className="panel-card anim-in">
              <div className="panel-title">
                <span>内置双会话工作浏览器</span>
                <span className="source-tag team">Phase 3 扩展能力</span>
              </div>
              <div className="phase-placeholder">
                <strong style={{ color: "var(--text-primary)" }}>
                  持久化工作区 &amp; 隔离临时区（Electron Partition）
                </strong>
                <p>
                  基于 <code>persist:creaone-work</code> 与 <code>ephemeral:task</code> 的双会话隔离浏览器、CDP
                  Accessibility 语义抓图与人工 SSO 接管弹窗将在 Phase 3 接入。
                </p>
                <div style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-muted)" }}>
                  当前 v0.1 问题排查模式已支持本地日志搜索、大文件分段读取与只读诊断命令。
                </div>
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* 40901 外部修改冲突强制覆盖确认弹窗 */}
      {conflictAction && (
        <div className="modal-backdrop" onClick={() => setConflictAction(null)}>
          <div className="dialog-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ color: "var(--amber)" }}>⚠ 检测到文件外部修改冲突 (40901)</strong>
              <button type="button" className="icon-btn" onClick={() => setConflictAction(null)}>
                ✕
              </button>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.6 }}>
              <p>{conflictAction.message}</p>
              {conflictAction.kind === "single" && (
                <p style={{ marginTop: 6, fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
                  目标文件：{conflictAction.filePath}
                </p>
              )}
              <p style={{ marginTop: 6 }}>
                当前磁盘内容与快照记录的 <code>afterHash</code> 不一致，强制覆盖将丢失您在快照之后对文件做出的手动编辑。
              </p>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn btn-subtle" onClick={() => setConflictAction(null)}>
                取消回滚
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmForceRevert()}
              >
                确认强制覆盖回滚
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
