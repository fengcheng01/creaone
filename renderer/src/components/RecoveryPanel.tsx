import { useEffect, useRef, useState } from "react";
import { FileCheck2, RefreshCw } from "lucide-react";
import type { WriteRecovery } from "../../../src/shared/contract.ts";
import { apiClient } from "../api/client";
import { confirmAction } from "../utils/appDialog";
import { useComposerText } from "../stores/composerDrafts";
import { useWorkbench } from "../stores/workbench";
import { useSessionActivity } from "./TaskCenter";
import "../styles/recovery.css";

const labels = { applied: "已落盘", unchanged: "与写前一致", conflict: "存在冲突", unavailable: "无法核对" };
function guidance(item: WriteRecovery) {
  if (item.state === "applied") return "当前内容与预期结果一致，无需重复写入。";
  if (item.state === "conflict") return "内容或权限发生变化。请手动检查，系统不会覆盖。";
  if (item.state === "unavailable") return "路径或备份不可用，或文件在工作空间之外。请手动核对。";
  if (item.canApply) return "可以补写保存的内容，不会重新执行整轮任务。";
  if (item.source === "merge") return "此文件属于工作树合并，请整体核对变更。";
  return "已有后续写入或无法补写，请检查当前文件。";
}

export function RecoveryPanel({ sessionId }: { sessionId: string }) {
  const activity = useSessionActivity(sessionId);
  const { refreshSnapshots, pushToast, openOrchestratorStudio } = useWorkbench();
  const [draft, setDraft] = useComposerText(sessionId);
  const [items, setItems] = useState<WriteRecovery[] | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const mounted = useRef(false);
  const count = activity?.recoveryCount ?? 0;
  const interrupted = activity?.status === "interrupted";
  const visible = Boolean(count || interrupted);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!visible) return;
    let ignore = false;
    setError(false);
    setItems(null);
    void apiClient.listWriteRecovery(sessionId).then(
      (list) => { if (!ignore) setItems(list); },
      () => { if (!ignore) setError(true); }
    );
    return () => { ignore = true; };
  }, [sessionId, count, visible, refresh]);

  if (!visible || (!count && activity?.workflowId && !items?.length)) return null;
  const resolve = async (item: WriteRecovery, decision: "apply" | "keep") => {
    if (busy) return;
    if (decision === "apply" && !(await confirmAction({
      title: "确认补写文件？",
      description: `确认仅补写「${item.filePath}」？将再次核对文件并保留撤销快照。`,
      confirmLabel: "确认补写",
    }))) return;
    if (decision === "keep" && item.canApply && !(await confirmAction({
      title: "放弃这次补写？",
      description: "保留当前文件并放弃这次补写？保存的待写内容将被清除。",
      confirmLabel: "保留并放弃",
      tone: "danger",
    }))) return;
    setBusy(true);
    try {
      const result = await apiClient.resolveWrite(sessionId, item.id, { decision, observedHash: item.observedHash });
      if (!mounted.current) return;
      if (result.applied) await refreshSnapshots();
      pushToast(decision === "apply" ? "已补写并保存快照" : "已核对，文件未改动");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "核对失败，请重试", "error");
    } finally {
      if (mounted.current) {
        setBusy(false);
        setRefresh((value) => value + 1);
      }
    }
  };
  const prepareDraft = () => {
    const text = "继续上次中断的任务。先读取当前文件并核对已完成的步骤，保留现有改动。只处理尚未完成的部分，遇到冲突或无法确认的操作先询问我。";
    if (!draft.includes(text)) setDraft([draft, text].filter(Boolean).join("\n\n"));
    document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
  };

  return (
    <section className="panel-card recovery" aria-label="中断恢复">
      <header>
        <FileCheck2 size={16} />
        <strong>中断恢复</strong>
        <button className="icon-btn" title="重新核对" aria-label="重新核对" disabled={busy}
          onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={14} /></button>
      </header>
      {error ? <p role="alert">无法读取写入记录，请重新核对。</p> : !items ? <p>正在核对文件…</p> :
        items.length > 0 ? <>
          <p>{items.length} 项写入待核对。仅补写你确认的文件。</p>
          {items.map((item) => (
            <article key={item.id}>
              <div><code title={item.filePath}>{item.filePath}</code>
                <b className={item.state}>{labels[item.state]}</b></div>
              <p>{guidance(item)}</p>
              <details>
                <summary>查看写入记录</summary>
                <small>{new Date(item.createdAt).toLocaleString()} · {item.source === "merge" ? "工作树合并" : "文件写入"}</small>
                <small>写入前 {item.beforeHash.slice(0, 12) || "文件不存在"} · 预期 {item.afterHash.slice(0, 12) || "删除"}</small>
                <small>当前 {item.observedHash === null ? "无法读取" : item.observedHash.slice(0, 12) || "文件不存在"}</small>
                {item.preview && <pre>{item.preview}{item.preview.length >= 16000 && "\n…预览已截断"}</pre>}
              </details>
              <footer>
                <button className="btn btn-subtle" disabled={busy} onClick={() => void resolve(item, "keep")}>
                  {item.state === "applied" ? "确认已完成" : "保留现状"}
                </button>
                {item.canApply && <button className="btn btn-accent" disabled={busy}
                  onClick={() => void resolve(item, "apply")}>确认补写</button>}
              </footer>
            </article>
          ))}
        </> : <>
          <p>没有待核对的文件写入。请检查命令、外部工具及其他操作的结果，再继续任务。</p>
          {!activity?.workflowId && <button className="btn btn-subtle" onClick={prepareDraft}>起草继续指令</button>}
        </>}
      {activity?.workflowId && <button className="btn btn-subtle"
        onClick={() => openOrchestratorStudio("runtime", null, activity.workflowId)}>查看中断阶段</button>}
    </section>
  );
}
