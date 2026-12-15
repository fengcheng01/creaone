import { useEffect, useRef, useState } from "react";
import { Link2 } from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { MoveResult, SessionFile } from "../types/contract";
import { uniqueMoves } from "../utils/fileCatalog";

const batchSize = 20;

export function BatchMoves({ sessionId, files }: { sessionId: string; files: SessionFile[] }) {
  const { isStreaming, openDeliverable, refreshSnapshots, pushToast } = useWorkbench();
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<MoveResult>();
  const [selected, setSelected] = useState(new Map<string, string>());
  const [busy, setBusy] = useState<"scan" | "linkBatch">();
  const [error, setError] = useState("");
  const scan = useRef<AbortController | null>(null);
  useEffect(() => () => scan.current?.abort(), []);
  const rows = result?.preview ?? [];
  const unique = uniqueMoves(rows);
  const links = rows.flatMap(({ path, choices }) => {
    const choice = choices.find(item => item.destination === selected.get(path));
    return choice?.plan ? [{ path, destination: choice.destination, plan: choice.plan }] : [];
  });
  const repeated = new Set(links.filter((item, i) => links.findIndex(other =>
    other.destination === item.destination) !== i).map(item => item.destination));
  const choose = (path: string, destination: string) => {
    const next = new Map(selected);
    if (destination) next.set(path, destination);
    else next.delete(path);
    setSelected(next);
  };
  const search = async (start: number) => {
    const controller = new AbortController();
    scan.current = controller;
    setOffset(start);
    setSelected(new Map());
    setResult(undefined);
    setError("");
    setBusy("scan");
    try {
      const paths = files.slice(start, start + batchSize).map(file => file.path);
      const value = await apiClient.versionMove(sessionId, { action: "scan", paths }, controller.signal);
      if (!controller.signal.aborted) setResult(value);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "查找失败");
    } finally { setBusy(undefined); }
  };
  const link = async () => {
    setBusy("linkBatch");
    setError("");
    try {
      const value = await apiClient.versionMove(sessionId, { action: "linkBatch", links });
      setResult(undefined);
      pushToast("已关联 " + value.linked + " 个文件的历史版本");
      await refreshSnapshots();
    } catch (err) {
      setError(err instanceof Error ? err.message : "关联失败，请重新查找");
    } finally { setBusy(undefined); }
  };
  if (!result && !busy && !error) return <button type="button" className="btn btn-subtle" onClick={() => void search(0)}>
    <Link2 size={14} />批量查找新位置{files.length > batchSize && "（每组 20 个）"}</button>;
  return <section className="version-tools batch-moves" aria-label="批量关联">
    <div className="linked-file"><strong>批量关联 · {offset + 1}–{Math.min(offset + batchSize, files.length)} / {files.length}</strong>
      <button type="button" disabled={busy === "linkBatch"} onClick={() => {
        scan.current?.abort(); setResult(undefined); setError("");
      }}>收起</button>
    </div>
    {busy && <p role="status">{busy === "scan" ? "正在查找相同内容…" : "正在重新核对所选文件…"}</p>}
    {error && <p role="alert">{error}</p>}
    <fieldset disabled={!!busy}>
      {result && <>
        <p>仅关联历史，不移动文件。请核对新位置，未选择的文件会跳过。</p>
        {result.limited ? <p>搜索达到上限，仅列出部分候选，请逐项选择。</p> :
          <div className="linked-file">
            <button type="button" disabled={!unique.size} onClick={() => setSelected(new Map([...unique, ...selected]))}>
              选中唯一匹配（{unique.size}）</button>
            <button type="button" disabled={!links.length} onClick={() => setSelected(new Map())}>清空选择</button>
          </div>}
        <div className="move-choices">{rows.map(({ path, choices, issue }) => {
          const value = selected.get(path) ?? "";
          const available = choices.filter(item => item.plan);
          const conflict = repeated.has(value);
          return <div className="move-choice" key={path}>
            <strong>{path}{conflict && <em>新位置重复</em>}</strong>
            {!choices.length && <p>{issue || "未找到相同内容，可打开原文件手动指定。"}</p>}
            {available.length === 1 && <label>
              <input type="checkbox" checked={!!value} aria-label={"关联 " + path} aria-invalid={conflict}
                onChange={event => choose(path, event.target.checked ? available[0].destination : "")} />
              <span>{available[0].destination}</span>
            </label>}
            {available.length > 1 && <select aria-label={"新位置 " + path} value={value} aria-invalid={conflict}
              title={value} onChange={event => choose(path, event.target.value)}>
              <option value="">多个候选，请选择或跳过</option>
              {available.map(item => <option key={item.destination} value={item.destination}>{item.destination}</option>)}
            </select>}
            {available.length > 1 && value.length > 20 && <span>→ {value}</span>}
            {choices.filter(item => item.conflict).map(item =>
              <p key={item.destination}>{item.conflict}
                <button type="button" onClick={() => openDeliverable(sessionId, item.destination)}>查看 {item.destination}</button>
              </p>)}
          </div>;
        })}</div>
        {!!repeated.size && <p role="alert">多个原文件选中了同一位置，请更换或跳过重复项。</p>}
        <button type="button" className="tool-primary" disabled={!links.length || !!repeated.size || isStreaming || !!error}
          onClick={() => void link()}>确认关联 {links.length} 项</button>
      </>}
      {!busy && <div className="move-pages">
        {offset > 0 && <button type="button" onClick={() => void search(offset - batchSize)}>上一组</button>}
        <button type="button" onClick={() => void search(offset)}>重新查找</button>
        {offset + batchSize < files.length && <button type="button" onClick={() => void search(offset + batchSize)}>下一组</button>}
      </div>}
    </fieldset>
  </section>;
}
