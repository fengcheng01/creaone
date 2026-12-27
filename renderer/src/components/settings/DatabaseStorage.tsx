import { Select } from "../ui/Select";
import { useEffect, useState } from "react";
import {
  AlertTriangle, ChevronRight, Clock3, FolderOpen, RefreshCw, RotateCcw, ShieldCheck, Trash2, X,
} from "lucide-react";
import { apiClient } from "../../api/client";
import { useWorkbench } from "../../stores/workbench";
import type {
  StorageFileEntry, StorageOverview, StorageRetentionArea, StorageRetentionPolicy,
  StorageRetentionPolicyInput, StorageRetentionReason, StorageRetentionRun, StorageRetentionState,
} from "../../types/contract";
import {
  retentionAttentionTitle, retentionCompletionMessage, retentionItemPreview, retentionRunStatus,
} from "../../utils/storageRetention";

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + " MiB";
  return (bytes / 1073741824).toFixed(2) + " GiB";
}

const storageEntryKey = (item: Pick<StorageFileEntry, "area" | "path">) => item.area + "\u0000" + item.path;
const retentionIntervals = [
  { hours: 6, label: "每 6 小时" },
  { hours: 12, label: "每 12 小时" },
  { hours: 24, label: "每天" },
  { hours: 168, label: "每 7 天" },
];
const retentionAreaLabels: Record<StorageRetentionArea, string> = {
  attachments: "会话附件",
  exports: "个人空间导出",
};

function retentionDraft(policy: StorageRetentionPolicy): StorageRetentionPolicyInput {
  return {
    attachments: { ...policy.attachments },
    exports: { ...policy.exports },
    autoEnabled: policy.autoEnabled,
    intervalHours: policy.intervalHours,
    totalMaxBytes: policy.totalMaxBytes,
  };
}

function sameRetentionPolicy(left?: StorageRetentionPolicyInput, right?: StorageRetentionPolicyInput) {
  return !!left && !!right &&
    left.autoEnabled === right.autoEnabled &&
    left.intervalHours === right.intervalHours &&
    left.totalMaxBytes === right.totalMaxBytes &&
    left.attachments.enabled === right.attachments.enabled &&
    left.attachments.maxAgeDays === right.attachments.maxAgeDays &&
    left.attachments.maxBytes === right.attachments.maxBytes &&
    left.exports.enabled === right.exports.enabled &&
    left.exports.maxAgeDays === right.exports.maxAgeDays &&
    left.exports.maxBytes === right.exports.maxBytes;
}

function retentionMiB(bytes: number) {
  return bytes ? Number((bytes / 1048576).toFixed(6)) : 0;
}

function retentionBytes(value: string) {
  const mib = Number(value);
  return Number.isFinite(mib) && mib > 0 ? Math.round(Math.min(1048576, mib) * 1048576) : 0;
}

function retentionInteger(value: string, max: number) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.min(max, Math.trunc(numeric)) : 0;
}

function retentionReason(reason: StorageRetentionReason) {
  return reason === "age" ? "超过保留天数" : reason === "size" ? "超出目录上限" : "超出文件总预算";
}

function RetentionItemResults({ run }: { run: StorageRetentionRun }) {
  if (!run.items.length) return null;
  const preview = retentionItemPreview(run.items);
  return <details className="storage-retention-item-results">
    <summary>逐项结果 · 成功 {preview.removedTotal} 项 · 失败 {preview.failedTotal} 项</summary>
    <ul>
      {preview.failed.map((item, index) => <li key={"failed:" + item.area + ":" + item.path + ":" + index}
        className="is-failed">
        <span className="storage-retention-item-state">失败</span>
        <span><strong>{item.area === "attachments" ? "附件" : "导出"} · {item.path}</strong>
          <small>{item.error || "删除失败，文件已保留"}</small>
          {item.removedFiles > 0 && <small className="storage-retention-item-progress">
            已移除 {item.removedFiles} 个文件，释放 {size(item.removedBytes)}
          </small>}</span>
      </li>)}
      {preview.removed.map((item, index) => <li key={"removed:" + item.area + ":" + item.path + ":" + index}>
        <span className="storage-retention-item-state">已删除</span>
        <span><strong>{item.area === "attachments" ? "附件" : "导出"} · {item.path}</strong>
          <small>{item.removedFiles} 个文件 · {size(item.removedBytes)}</small></span>
      </li>)}
    </ul>
    {(preview.hiddenFailed > 0 || preview.hiddenRemoved > 0) && <small className="storage-retention-item-more">
      {preview.hiddenFailed > 0 ? "另有 " + preview.hiddenFailed + " 项失败记录。" : ""}
      {preview.hiddenRemoved > 0 ? "另有 " + preview.hiddenRemoved + " 项成功记录未展开。" : ""}
    </small>}
  </details>;
}

export function DatabaseStorage() {
  const { openStoragePanel } = useWorkbench();
  const [stats, setStats] = useState<StorageOverview>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [openArea, setOpenArea] = useState<"attachments" | "exports" | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [pendingDelete, setPendingDelete] = useState<StorageFileEntry[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [retention, setRetention] = useState<StorageRetentionState>();
  const [draft, setDraft] = useState<StorageRetentionPolicyInput>();
  const [savedDraft, setSavedDraft] = useState<StorageRetentionPolicyInput>();
  const [retentionBusy, setRetentionBusy] = useState(false);
  const [retentionConfirm, setRetentionConfirm] = useState(false);
  const [clock, setClock] = useState(Date.now());

  const refresh = async (signal?: AbortSignal, quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const [value, retentionValue] = await Promise.all([
        apiClient.storageOverview(signal),
        apiClient.storageRetention(signal),
      ]);
      if (!signal?.aborted) {
        setStats(value);
        setRetention(retentionValue);
        const nextDraft = retentionDraft(retentionValue.policy);
        setDraft(nextDraft);
        setSavedDraft(nextDraft);
        setRetentionConfirm(false);
        const available = new Set([
          ...value.attachments.items.map(storageEntryKey),
          ...value.exports.items.map(storageEntryKey),
        ]);
        setSelected(current => new Set([...current].filter(key => available.has(key))));
        setPendingDelete(null);
        setMessage("");
      }
    } catch {
      if (!signal?.aborted) setMessage("暂时无法读取本地存储用量或保留策略");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal, true);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!retention?.policy.nextRetryAt) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [retention?.policy.nextRetryAt]);

  const compact = async () => {
    if (busy || deleting || retentionBusy) return;
    setBusy(true);
    setMessage("正在整理，请稍候。");
    try {
      const { before, after } = await apiClient.compactDatabase();
      const saved = before.diskBytes - after.diskBytes;
      await refresh(undefined, true);
      setMessage(saved > 0 ? "整理完成，释放 " + size(saved) : "整理完成，暂无可释放空间");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "数据库整理失败");
    } finally {
      setBusy(false);
    }
  };

  const reveal = async (area: "attachments" | "exports", path: string) => {
    if (!window.creaoneHost?.revealStorageEntry) {
      setMessage("当前环境无法打开文件所在位置。");
      return;
    }
    const result = await window.creaoneHost.revealStorageEntry(area, path).catch(() => ({
      ok: false, message: "无法打开文件所在位置",
    }));
    if (!result.ok) setMessage(result.message ?? "无法打开文件所在位置");
  };

  const deleteFiles = async () => {
    if (!pendingDelete?.length || busy || deleting || retentionBusy) return;
    const requested = pendingDelete;
    setDeleting(true);
    setMessage("正在删除 " + requested.length + " 个文件…");
    try {
      const result = await apiClient.deleteStorageFiles({
        items: requested.map(item => ({
          area: item.area,
          path: item.path,
          expectedBytes: item.bytes,
          expectedModifiedAt: item.modifiedAt,
        })),
      });
      if (result.overview) setStats(result.overview);
      const retentionValue = await apiClient.storageRetention().catch(() => null);
      if (retentionValue) {
        setRetention(retentionValue);
        const nextDraft = retentionDraft(retentionValue.policy);
        setDraft(nextDraft);
        setSavedDraft(nextDraft);
      }
      const removedKeys = new Set(result.items
        .filter(item => item.status === "removed")
        .map(item => item.area + "\u0000" + item.path));
      const failedKeys = new Set(result.items
        .filter(item => item.status === "failed")
        .map(item => item.area + "\u0000" + item.path));
      setSelected(current => new Set([...current].filter(key => !removedKeys.has(key))));
      const failedItems = requested.filter(item => failedKeys.has(storageEntryKey(item)));
      setPendingDelete(failedItems.length ? failedItems : null);
      const firstFailure = result.items.find(item => item.status === "failed")?.error;
      let summary: string;
      if (result.status === "partial") {
        summary = "部分完成：已移除 " + result.removedFiles + " 个文件（" + result.removedEntries +
          " 项），释放 " + size(result.removedBytes) + "；" + result.failedEntries +
          " 项未完成并保留在磁盘中" + (firstFailure ? "；" + firstFailure : "") + "。可检查原因后重试。";
      } else if (result.status === "failed") {
        summary = "删除失败：" + result.failedEntries + " 项均未删除，文件仍保留" +
          (firstFailure ? "；" + firstFailure : "") + "。";
      } else {
        const metadataCount = result.removedFiles - result.removedEntries;
        summary = requested.length === 1
          ? "已删除「" + requested[0].name + "」，释放 " + size(result.removedBytes) +
            (metadataCount > 0 ? "（含 " + metadataCount + " 个关联元数据）" : "")
          : "已删除 " + result.removedEntries + " 项，释放 " + size(result.removedBytes) +
            (metadataCount > 0 ? "（含 " + metadataCount + " 个关联元数据）" : "");
      }
      setMessage(summary + (result.overview ? "" : " 存储统计暂不可用，请稍后刷新。"));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "无法删除所选存储文件");
    } finally {
      setDeleting(false);
    }
  };

  const previewRetention = async () => {
    if (!draft || retentionBusy || busy || deleting) return;
    setRetentionBusy(true);
    setRetentionConfirm(false);
    setMessage("正在估算文件保留策略的影响，尚未删除文件。");
    try {
      const result = await apiClient.manageStorageRetention({ action: "preview", policy: draft });
      if ("run" in result) throw new Error("估算结果无效");
      setRetention(result);
      const eligible = result.areas.attachments.eligibleFiles + result.areas.exports.eligibleFiles;
      const eligibleBytes = result.areas.attachments.eligibleBytes + result.areas.exports.eligibleBytes;
      setMessage(eligible
        ? "估算完成，预计清理 " + eligible + " 项并释放 " + size(eligibleBytes) + "。尚未删除文件。"
        : "估算完成，当前没有符合规则且未被引用的文件。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "无法估算文件保留策略");
    } finally {
      setRetentionBusy(false);
    }
  };

  const saveRetention = async () => {
    if (!draft || retentionBusy || busy || deleting) return;
    setRetentionBusy(true);
    setRetentionConfirm(false);
    setMessage("正在保存文件保留策略，尚未删除文件。");
    try {
      const result = await apiClient.manageStorageRetention({ action: "save", policy: draft });
      if ("run" in result) throw new Error("保存结果无效");
      setRetention(result);
      const nextDraft = retentionDraft(result.policy);
      setDraft(nextDraft);
      setSavedDraft(nextDraft);
      setMessage("保留策略已保存。本次只更新规则，未删除任何文件。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "无法保存文件保留策略");
    } finally {
      setRetentionBusy(false);
    }
  };

  const runRetention = async () => {
    if (!retention || !retentionConfirm || retentionBusy || busy || deleting) return;
    setRetentionBusy(true);
    setRetentionConfirm(false);
    setMessage("正在按保留策略清理未被引用的文件…");
    try {
      const result = await apiClient.manageStorageRetention({
        action: "run",
        trigger: "manual",
        plan: retention.plan,
      });
      if (!("run" in result)) throw new Error("清理结果无效");
      setRetention(result.state);
      if (result.overview) setStats(result.overview);
      const nextDraft = retentionDraft(result.state.policy);
      setDraft(nextDraft);
      setSavedDraft(nextDraft);
      setMessage(retentionCompletionMessage(result.run, size, !!result.overview));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "无法执行文件保留策略");
      const latest = await apiClient.storageRetention().catch(() => null);
      if (latest) {
        setRetention(latest);
        const nextDraft = retentionDraft(latest.policy);
        setDraft(nextDraft);
        setSavedDraft(nextDraft);
      }
    } finally {
      setRetentionBusy(false);
    }
  };

  const updateRetentionRule = (area: StorageRetentionArea,
    patch: Partial<StorageRetentionPolicyInput[StorageRetentionArea]>) => {
    setDraft(current => current ? {
      ...current,
      [area]: { ...current[area], ...patch },
    } : current);
    setRetentionConfirm(false);
  };

  const toggleSelected = (item: StorageFileEntry) => {
    const key = storageEntryKey(item);
    setSelected(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const pendingBytes = pendingDelete?.reduce((sum, item) => sum + item.bytes, 0) ?? 0;
  const pendingReferenced = pendingDelete?.filter(item => item.referenced).length ?? 0;
  const retentionDirty = !!draft && !sameRetentionPolicy(draft, savedDraft);
  const retentionAreas = retention
    ? [
      retention.areas.attachments,
      retention.areas.exports,
    ] : [];
  const retentionEligibleFiles = retentionAreas.reduce((sum, area) => sum + area.eligibleFiles, 0);
  const retentionEligibleBytes = retentionAreas.reduce((sum, area) => sum + area.eligibleBytes, 0);
  const retentionProtectedBytes = retentionAreas.reduce((sum, area) => sum + area.protectedBytes, 0);
  const retentionProtectedFiles = retentionAreas.reduce((sum, area) => sum + area.protectedFiles, 0);
  const retentionCurrentBytes = retentionAreas.reduce((sum, area) => sum + area.bytes, 0);
  const retentionRemainingBytes = retentionAreas.reduce((sum, area) => sum + area.remainingBytes, 0);
  const retentionCandidates = retentionAreas.flatMap(area => area.preview).slice(0, 10);
  const retentionPreviewLimited = retentionAreas.some(area => area.previewLimited) ||
    retentionAreas.reduce((sum, area) => sum + area.preview.length, 0) > 10;
  const retentionBlocked = !!retention && (retention.incomplete || retention.truncated);
  const canRunRetention = !!retention && !retentionDirty && !retentionBlocked &&
    retentionEligibleFiles > 0 && !retentionBusy && !busy && !deleting;
  const retentionFailure = retention?.policy.lastResult &&
    (retention.policy.lastResult.status === "failed" || retention.policy.lastResult.status === "partial" ||
      retention.policy.lastResult.status === "blocked")
    ? retention.policy.lastResult : null;
  const retentionRetryPaused = retention?.policy.autoEnabled === false;
  const retentionRetryAt = retention?.policy.nextRetryAt
    ? Date.parse(retention.policy.nextRetryAt) : Number.NaN;
  const retentionRetrySeconds = Number.isFinite(retentionRetryAt)
    ? Math.max(0, Math.ceil((retentionRetryAt - clock) / 1000)) : 0;
  const retentionRetryCountdown = !Number.isFinite(retentionRetryAt) ? ""
    : retentionRetrySeconds <= 0 ? "即将执行"
      : retentionRetrySeconds < 60 ? retentionRetrySeconds + " 秒后"
        : Math.floor(retentionRetrySeconds / 60) + " 分 " + retentionRetrySeconds % 60 + " 秒后";
  const storageActionBusy = busy || deleting || retentionBusy;

  const rows = stats ? [
    { key: "database", label: "本地数据库", bytes: stats.database.diskBytes,
      detail: "主库与写入日志 · 预览缓存 " + size(stats.database.cacheBytes) + " · 空闲页 " + size(stats.database.freeBytes) },
    { key: "history", label: "历史副本", bytes: stats.history.bytes,
      detail: "写入前备份 " + size(stats.history.backups) + " · 版本内容 " + size(stats.history.contents) +
        " · 可清理 " + size(stats.history.reclaimable) },
    { key: "attachments", label: "会话附件", bytes: stats.attachments.bytes,
      detail: stats.attachments.files + " 个文件，包含元数据" },
    { key: "exports", label: "个人空间导出", bytes: stats.exports.bytes,
      detail: stats.exports.files + " 个文件" },
  ] : [];
  const trend = stats?.trend.slice(-24) ?? [];
  const trendMax = Math.max(1, ...trend.map(point => point.totalBytes));
  const trendDelta = trend.length > 1 ? trend[trend.length - 1].totalBytes - trend[0].totalBytes : 0;
  const trendLabel = trend.length < 2
    ? "首次采样，后续变化会显示在这里"
    : trendDelta === 0
      ? "较首次采样持平"
      : (trendDelta > 0 ? "较首次采样增加 " : "较首次采样减少 ") + size(Math.abs(trendDelta));
  const pointTime = new Intl.DateTimeFormat("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });

  return (
    <div className="ext-card storage-overview" data-testid="database-storage">
      <div className="ext-top">
        <strong>本地存储{stats && " · " + size(stats.totalBytes)}</strong>
        <div className="storage-overview-actions">
          <button type="button" className="btn btn-subtle" disabled={loading || storageActionBusy} aria-label="刷新存储统计"
            onClick={() => void refresh()}><RefreshCw size={13} /></button>
          <button type="button" className="btn btn-subtle" disabled={!stats || storageActionBusy} onClick={() => void compact()}>
            {busy ? "整理中…" : "整理数据库"}
          </button>
        </div>
      </div>
      {stats && <>
        <div className="storage-overview-meter" aria-hidden>
          {rows.map(row => <i key={row.key} data-area={row.key}
            style={{ width: (stats.totalBytes ? row.bytes / stats.totalBytes * 100 : 0) + "%" }} />)}
        </div>
        <div className="storage-overview-grid">
          {rows.map(row => {
            const area = row.key === "attachments" || row.key === "exports" ? row.key : null;
            const items = area === "attachments" ? stats.attachments.items : area === "exports" ? stats.exports.items : [];
            const limited = area === "attachments" ? stats.attachments.itemsLimited : area === "exports" ? stats.exports.itemsLimited : false;
            const expanded = area === openArea;
            const areaSelected = items.filter(item => selected.has(storageEntryKey(item)));
            const allAreaSelected = !!items.length && areaSelected.length === items.length;
            const content = <>
              <span><i data-area={row.key} />{row.label}</span>
              <strong>{size(row.bytes)}</strong>
              <small>{row.detail}{area && row.bytes > 0 ? " · 点击查看文件" : ""}</small>
            </>;
            return <div key={row.key} className="storage-overview-row-wrap">
              {area ? <button type="button" className="storage-overview-row storage-overview-row-button"
                aria-expanded={expanded} aria-controls={"storage-area-" + area} disabled={storageActionBusy}
                onClick={() => {
                  setPendingDelete(null);
                  setSelected(new Set());
                  setOpenArea(expanded ? null : area);
                }}>
                {content}
              </button> : <div className="storage-overview-row">{content}</div>}
              {area && expanded && <div id={"storage-area-" + area} className="storage-overview-files"
                role="region" aria-label={area === "attachments" ? "会话附件文件" : "个人空间导出文件"}>
                {items.length ? <>
                  <div className="storage-overview-batchbar">
                    <label>
                      <input type="checkbox" checked={allAreaSelected} disabled={storageActionBusy}
                        onChange={() => setSelected(current => {
                          const next = new Set(current);
                          for (const item of items) {
                            const key = storageEntryKey(item);
                            if (allAreaSelected) next.delete(key);
                            else next.add(key);
                          }
                          return next;
                        })} />
                      全选当前 {items.length} 项
                    </label>
                    <span>已选 {areaSelected.length} 项{areaSelected.length ? " · " + size(areaSelected.reduce(
                      (sum, item) => sum + item.bytes, 0)) : ""}</span>
                    <button type="button" className="danger" disabled={!areaSelected.length || storageActionBusy}
                      onClick={() => setPendingDelete(areaSelected)}><Trash2 size={12} />删除所选</button>
                  </div>
                  <ul>{items.map(item => <li key={item.path}>
                  <div className="storage-overview-file-row">
                    <input type="checkbox" aria-label={"选择 " + item.name}
                      checked={selected.has(storageEntryKey(item))} disabled={storageActionBusy}
                      onChange={() => toggleSelected(item)} />
                    <span className="storage-overview-file-copy">
                      <strong title={item.name}>{item.name}</strong>
                      <small>{item.sessionTitle} · {item.path}</small>
                      {item.referenced && <em>
                        {area === "attachments" ? "已被历史消息引用" : "存在历史版本记录"}
                      </em>}
                    </span>
                    <span className="storage-overview-file-size">{size(item.bytes)}
                      <button type="button" aria-label={"定位 " + item.path} title="打开文件所在位置"
                        onClick={() => void reveal(area, item.path)}><FolderOpen size={13} /></button>
                      <button type="button" className="storage-delete-trigger" aria-label={"删除 " + item.path}
                        title="删除文件" disabled={storageActionBusy || loading}
                        onClick={() => setPendingDelete([item])}><Trash2 size={13} /></button>
                    </span>
                  </div>
                </li>)}</ul>
                </> : <p>目录中暂无文件。</p>}
                {!!pendingDelete?.length && <>
                  {pendingDelete.length === 1
                    ? <div className="storage-overview-delete-confirm" role="alertdialog"
                      aria-label={"确认删除 " + pendingDelete[0].name}>
                      <p>永久删除「{pendingDelete[0].name}」并释放 {size(pendingBytes)}？</p>
                      <small>{pendingDelete[0].area === "attachments"
                        ? (pendingDelete[0].referenced
                          ? "该附件仍被历史消息引用。删除后，原消息可能无法再预览或再次发送给模型；关联的元数据会一并移除。"
                          : "这是未被历史消息引用的附件。删除后无法恢复，关联的元数据会一并移除。")
                        : (pendingDelete[0].referenced
                          ? "该导出文件存在历史版本记录。删除后当前文件及历史版本入口可能提示文件不存在，已有回滚快照仍会保留。"
                          : "删除后无法从磁盘恢复；已有回滚快照不会随之删除。")}</small>
                      <div>
                        <button type="button" disabled={deleting}
                          onClick={() => setPendingDelete(null)}><X size={12} />取消</button>
                        <button type="button" className="danger" disabled={deleting}
                          onClick={() => void deleteFiles()}><Trash2 size={12} />{deleting ? "正在删除…" : "确认删除"}</button>
                      </div>
                    </div>
                    : <div className="storage-overview-delete-confirm" role="alertdialog"
                      aria-label="确认批量删除存储文件">
                      <p>永久删除选中的 {pendingDelete.length} 个文件并预计释放 {size(pendingBytes)}？</p>
                      <small>
                        {pendingReferenced > 0
                          ? "其中 " + pendingReferenced + " 个仍被历史消息或版本记录引用，删除后相关预览或历史入口可能无法使用。"
                          : "所选文件未被历史消息或版本记录引用。"}
                        附件元数据会一并移除，已有回滚快照会保留；删除后无法恢复。
                      </small>
                      <div>
                        <button type="button" disabled={deleting}
                          onClick={() => setPendingDelete(null)}><X size={12} />取消</button>
                        <button type="button" className="danger" disabled={deleting}
                          onClick={() => void deleteFiles()}><Trash2 size={12} />{deleting ? "正在删除…" : "确认删除所选"}</button>
                      </div>
                    </div>}
                </>}
                {limited && <small>仅显示占用最大的 {items.length} 个文件。</small>}
              </div>}
            </div>;
          })}
        </div>
        <section className="storage-retention" aria-labelledby="storage-retention-title">
          <div className="storage-retention-head">
            <div>
              <strong id="storage-retention-title">文件保留策略</strong>
              <small>按文件年龄或目录总大小清理未被引用的会话附件与个人空间导出。</small>
            </div>
            {retention && <div className="storage-retention-schedule-meta">
              {retentionDirty
                ? <span>策略有未保存修改</span>
                : <>
                  <span><Clock3 size={12} />{retention.policy.lastRunAt
                    ? "上次执行 " + pointTime.format(new Date(retention.policy.lastRunAt)) : "尚未执行"}</span>
                  <span>{retention.policy.autoEnabled && retention.policy.nextRunAt
                    ? "下次计划 " + pointTime.format(new Date(retention.policy.nextRunAt)) : "自动清理未开启"}</span>
                </>}
            </div>}
          </div>
          {draft && retention && <>
            {retentionFailure && <div className={"storage-retention-alert " + retentionFailure.status}
              role="alert">
              <AlertTriangle size={16} />
              <div>
                <strong>{retentionAttentionTitle(retentionFailure.status)}</strong>
                <span>{retentionFailure.message}</span>
                <small>
                  {retention.policy.retryCount > 0
                    ? "第 " + retention.policy.retryCount + "/" + retention.policy.maxRetries +
                      " 次自动重试" + (retentionRetryCountdown ? " · " + retentionRetryCountdown : "")
                    : retentionRetryPaused
                      ? "自动清理已关闭，恢复后会按当前规则重新计划"
                      : retentionFailure.status === "blocked"
                        ? "为避免误删，本次不会自动重试，请检查目录后手动重试"
                        : "自动重试已结束，请检查原因后手动重试"}
                </small>
              </div>
              <button type="button" disabled={!canRunRetention}
                title={retentionBlocked ? "请先处理目录扫描问题并刷新"
                  : retentionDirty ? "请先保存当前策略"
                    : !retentionEligibleFiles ? "当前没有可清理文件" : "立即重新执行"}
                onClick={() => setRetentionConfirm(true)}>
                <RotateCcw size={12} />立即重试
              </button>
            </div>}
            <div className="storage-retention-rules">
              {(["attachments", "exports"] as const).map(area => {
                const rule = draft[area];
                const label = retentionAreaLabels[area];
                return <div key={area} className="storage-retention-rule" data-retention-area={area}>
                  <label className="storage-retention-toggle">
                    <input type="checkbox" checked={rule.enabled} disabled={storageActionBusy}
                      onChange={event => updateRetentionRule(area, { enabled: event.target.checked })} />
                    <span><i data-area={area} />{label}</span>
                  </label>
                  <label className="storage-retention-field">
                    <span>保留天数</span>
                    <span className="storage-retention-input">
                      <input type="number" min={0} max={3650} step={1} aria-label={label + "最长保留天数"}
                        disabled={!rule.enabled || storageActionBusy}
                        value={rule.maxAgeDays}
                        onChange={event => updateRetentionRule(area, {
                          maxAgeDays: retentionInteger(event.target.value, 3650),
                        })} />
                      <b>天</b>
                    </span>
                  </label>
                  <label className="storage-retention-field">
                    <span>目录上限</span>
                    <span className="storage-retention-input">
                      <input type="number" min={0} max={1048576} step="any" aria-label={label + "目录上限 MiB"}
                        disabled={!rule.enabled || storageActionBusy}
                        value={retentionMiB(rule.maxBytes)}
                        onChange={event => updateRetentionRule(area, {
                          maxBytes: retentionBytes(event.target.value),
                        })} />
                      <b>MiB</b>
                    </span>
                  </label>
                </div>;
              })}
            </div>
            <div className="storage-retention-auto">
              <label>
                <input type="checkbox" checked={draft.autoEnabled} disabled={storageActionBusy}
                  onChange={event => {
                    setDraft(current => current
                      ? { ...current, autoEnabled: event.target.checked } : current);
                    setRetentionConfirm(false);
                  }} />
                <span>空闲时自动执行</span>
              </label>
              <label>
                <span>执行间隔</span>
                <Select value={draft.intervalHours} disabled={!draft.autoEnabled || storageActionBusy}
                  onChange={event => {
                    setDraft(current => current
                      ? { ...current, intervalHours: Number(event.target.value) } : current);
                    setRetentionConfirm(false);
                  }}>
                  {!retentionIntervals.some(option => option.hours === draft.intervalHours) &&
                    <Select.Option value={draft.intervalHours}>每 {draft.intervalHours} 小时</Select.Option>}
                  {retentionIntervals.map(option => <Select.Option key={option.hours} value={option.hours}>
                    {option.label}
                  </Select.Option>)}
                </Select>
              </label>
              <label className="storage-retention-budget">
                <span>受管文件总预算</span>
                <span className="storage-retention-input">
                  <input type="number" min={0} max={1048576} step="any"
                    aria-label="会话附件与导出文件总预算 MiB"
                    disabled={storageActionBusy}
                    value={retentionMiB(draft.totalMaxBytes)}
                    onChange={event => {
                      setDraft(current => current
                        ? { ...current, totalMaxBytes: retentionBytes(event.target.value) } : current);
                      setRetentionConfirm(false);
                    }} />
                  <b>MiB</b>
                </span>
              </label>
              <small>总预算统计所有会话的附件与个人空间导出，并按最旧文件优先追加清理。保留天数、目录上限或总预算为 0 时忽略对应条件。</small>
            </div>
            <div className="storage-retention-actions">
              <button type="button" disabled={retentionBusy || busy || deleting}
                onClick={() => void previewRetention()}>
                {retentionBusy ? "处理中…" : "估算影响"}
              </button>
              <button type="button" className="primary" disabled={retentionBusy || busy || deleting}
                onClick={() => void saveRetention()}>保存策略</button>
              <button type="button" className="danger" disabled={!canRunRetention}
                title={retentionDirty ? "请先保存当前策略" : retentionBlocked
                  ? "扫描不完整或候选文件过多，本次已阻止清理" : undefined}
                onClick={() => setRetentionConfirm(true)}>
                <Trash2 size={12} />按策略清理
              </button>
              {retentionDirty && <small>当前修改尚未保存，保存后可执行清理。</small>}
            </div>
            {!!retentionConfirm && <div className="storage-retention-confirm" role="alertdialog"
              aria-label="确认按文件保留策略清理">
              <p>确认清理 {retentionEligibleFiles} 项未被引用的文件并释放约 {size(retentionEligibleBytes)}？</p>
              <small>仅删除当前方案列出的候选文件，被历史消息、版本记录或移动记录引用的文件不会被清理。附件关联元数据会一并移除，删除后无法恢复。</small>
              <div>
                <button type="button" disabled={retentionBusy}
                  onClick={() => setRetentionConfirm(false)}><X size={12} />取消</button>
                <button type="button" className="danger" disabled={retentionBusy}
                  onClick={() => void runRetention()}><Trash2 size={12} />确认按策略清理</button>
              </div>
            </div>}
            <div className="storage-retention-preview">
              <div className="storage-retention-preview-head">
                <strong>影响估算</strong>
                <small>估算过程不会删除文件</small>
              </div>
              <div className="storage-retention-metrics">
                <div>
                  <span>当前空间</span>
                  <strong>{size(retentionCurrentBytes)}</strong>
                  <small>{retentionAreas.reduce((sum, area) => sum + area.files, 0)} 个文件</small>
                </div>
                <div>
                  <span>历史引用保护</span>
                  <strong>{size(retentionProtectedBytes)}</strong>
                  <small>{retentionProtectedFiles} 个文件不会被清理</small>
                </div>
                <div className="accent">
                  <span>预计释放</span>
                  <strong>{size(retentionEligibleBytes)}</strong>
                  <small>{retentionEligibleFiles} 个候选文件</small>
                </div>
                <div>
                  <span>清理后剩余</span>
                  <strong>{size(retentionRemainingBytes)}</strong>
                  <small>{retentionAreas.some(area => area.overLimitBytes > 0)
                    ? "受保护文件仍可能使目录超过上限" : "按当前规则估算"}</small>
                </div>
                <div className={retention.totalOverLimitBytes > 0 ? "" : "accent"}>
                  <span>受管文件总预算</span>
                  <strong>{retention.totalMaxBytes ? size(retention.totalMaxBytes) : "不限"}</strong>
                  <small>{retention.totalOverLimitBytes > 0
                    ? "当前超出 " + size(retention.totalOverLimitBytes) + "，跨目录追加清理"
                    : retention.totalMaxBytes ? "当前总量未超出预算" : "设置后可跨会话控制文件总量"}</small>
                </div>
              </div>
              <div className="storage-retention-area-states">
                {retentionAreas.map(area => <div key={area.area} className="storage-retention-area-state">
                  <div>
                    <span><i data-area={area.area} />{retentionAreaLabels[area.area]}</span>
                    <strong>{area.eligibleFiles
                      ? "清理 " + area.eligibleFiles + " 项 · " + size(area.eligibleBytes)
                      : (area.scanned ? "无需清理" : "尚未扫描")}</strong>
                  </div>
                  <small>当前 {size(area.bytes)} · 受保护 {size(area.protectedBytes)}
                    {area.overLimitBytes > 0 ? " · 超出上限 " + size(area.overLimitBytes) : ""}</small>
                </div>)}
              </div>
              {(retention.incomplete || retention.truncated) && <p className="storage-retention-blocked" role="alert">
                {retention.incomplete
                  ? "目录中存在链接、无法读取的项目或超过扫描预算，为避免误删，本次不会执行清理。"
                  : "符合策略的候选文件超过 5000 项，为避免部分删除，本次不会执行清理。"}
              </p>}
              {retentionCandidates.length ? <div className="storage-retention-candidates">
                <div className="storage-retention-preview-head">
                  <strong>候选文件</strong>
                  <small>按最旧文件优先，最多展示 10 项</small>
                </div>
                <ul>{retentionCandidates.map(file => <li key={storageEntryKey(file)}>
                  <span className="storage-retention-area-tag" data-retention-area={file.area}>
                    {file.area === "attachments" ? "附件" : "导出"}
                  </span>
                  <span className="storage-retention-candidate-copy">
                    <strong title={file.name}>{file.name}</strong>
                    <small title={file.path}>{file.sessionTitle} · {file.path}</small>
                  </span>
                  <span className="storage-retention-candidate-meta">
                    <strong>{size(file.reclaimableBytes)}</strong>
                    <small>{file.reasons.map(retentionReason).join(" · ")}</small>
                  </span>
                </li>)}</ul>
                {retentionPreviewLimited && <small className="storage-retention-note">
                  还有更多候选文件，执行时会按当前方案完整处理。
                </small>}
              </div> : <div className="storage-retention-empty">
                <ShieldCheck size={15} />
                <span>没有符合当前规则且未被历史记录引用的文件。</span>
              </div>}
            </div>
            {!!retention.timeline.length && <details className="storage-retention-history">
              <summary>空间时间线 <small>{retention.timeline.length} 条</small></summary>
              <ul>{retention.timeline.slice(0, 16).map(entry => <li key={entry.id}>
                {entry.run ? <>
                  <span className={"storage-retention-status " + entry.run.status}>
                    {retentionRunStatus(entry.run.status)}
                  </span>
                  <span className="storage-retention-history-copy">
                    <strong>{entry.run.trigger === "schedule"
                      ? "自动执行" : entry.run.trigger === "retry" ? "自动重试" : "手动执行"}
                      {" · "}{entry.run.message}</strong>
                    <small>{pointTime.format(new Date(entry.run.at))}
                      {entry.run.removedEntries > 0
                        ? " · 清理 " + entry.run.removedEntries + " 项，释放 " + size(entry.run.removedBytes) : ""}
                      {entry.run.failedEntries > 0
                        ? " · " + entry.run.failedEntries + " 项失败并保留" : ""}
                      {entry.run.nextRetryAt
                        ? " · 下次重试 " + pointTime.format(new Date(entry.run.nextRetryAt)) : ""}</small>
                    <RetentionItemResults run={entry.run} />
                  </span>
                </> : entry.usage ? <>
                  <span className="storage-retention-status sample">空间采样</span>
                  <span className="storage-retention-history-copy">
                    <strong>本地存储占用 {size(entry.usage.totalBytes)}</strong>
                    <small>{pointTime.format(new Date(entry.usage.at))} · 附件 {size(entry.usage.attachmentBytes)}
                      {" · "}导出 {size(entry.usage.exportBytes)}</small>
                  </span>
                </> : null}
              </li>)}</ul>
            </details>}
          </>}
          {!retention && loading && <div role="status" className="storage-retention-loading">正在读取保留策略…</div>}
        </section>
        {!!trend.length && <div className="storage-overview-trend">
          <div className="storage-overview-sessions-head">
            <strong>空间趋势</strong>
            <small>{trendLabel}</small>
          </div>
          <div className="storage-trend-chart" role="img"
            aria-label={"最近 " + trend.length + " 次空间采样，" + trendLabel}>
            {trend.map((point, index) => {
              const label = pointTime.format(new Date(point.at)) + " · " + size(point.totalBytes);
              const height = Math.max(2, point.totalBytes / trendMax * 100);
              const part = (bytes: number) => point.totalBytes ? bytes / point.totalBytes * 100 + "%" : "0%";
              return <span key={point.at + "-" + index} className="storage-trend-column" title={label}>
                <span className="storage-trend-stack" style={{ height: height + "%" }}>
                  <i data-area="database" style={{ height: part(point.databaseBytes) }} />
                  <i data-area="history" style={{ height: part(point.historyBytes) }} />
                  <i data-area="attachments" style={{ height: part(point.attachmentBytes) }} />
                  <i data-area="exports" style={{ height: part(point.exportBytes) }} />
                </span>
              </span>;
            })}
          </div>
          <div className="storage-trend-legend" aria-hidden>
            <span><i data-area="database" />数据库</span><span><i data-area="history" />历史副本</span>
            <span><i data-area="attachments" />附件</span><span><i data-area="exports" />导出</span>
          </div>
        </div>}
        {!!stats.history.sessions.length && <div className="storage-overview-sessions">
          <div className="storage-overview-sessions-head">
            <strong>历史副本占用排行</strong>
            <small>点击打开对应会话的全部会话清理范围</small>
          </div>
          <div className="storage-overview-session-list">
            {stats.history.sessions.map((session, index) => <button key={session.id} type="button"
              className="storage-overview-session" disabled={busy}
              aria-label={"打开会话「" + (session.title || "未命名会话") + "」的全部会话清理范围"}
              onClick={() => void openStoragePanel(session.id, "all")}>
              <span className="storage-overview-session-rank">{index + 1}</span>
              <span className="storage-overview-session-copy">
                <strong>{session.title || "未命名会话"}</strong>
                <small>{session.copies} 份副本{session.reclaimable
                  ? " · 可清理 " + size(session.reclaimable) : " · 当前均受保护"}</small>
              </span>
              <span className="storage-overview-session-size">{size(session.bytes)}
                <ChevronRight size={13} /></span>
            </button>)}
          </div>
          {stats.history.sessionsLimited && <small className="storage-overview-sessions-note">
            仅显示占用最高的 {stats.history.sessions.length} 个会话。
          </small>}
        </div>}
        {!!stats.history.files.length && <div className="storage-overview-cleanup">
          <div className="storage-overview-sessions-head">
            <strong>可清理历史文件</strong>
            <small>点击带入「全部会话」清理范围并选中该文件</small>
          </div>
          <div className="storage-overview-session-list">
            {stats.history.files.map(file => <button key={file.sessionId + "\u0000" + file.path} type="button"
              className="storage-overview-session storage-overview-cleanup-file" disabled={busy}
              aria-label={"清理文件「" + file.sessionTitle + " / " + file.path + "」"}
              onClick={() => void openStoragePanel(file.sessionId, "all", {
                selection: [file.path], expandFiles: true,
              })}>
              <span className="storage-overview-session-copy">
                <strong>{file.path}</strong>
                <small>{file.sessionTitle} · {file.copies} 份副本 · 共 {size(file.bytes)}</small>
              </span>
              <span className="storage-overview-session-size">可释放 {size(file.reclaimable)}
                <ChevronRight size={13} /></span>
            </button>)}
          </div>
          {stats.history.filesLimited && <small className="storage-overview-sessions-note">
            仅显示占用最高的 {stats.history.files.length} 个可清理文件。
          </small>}
        </div>}
        {(stats.limited || stats.attachments.incomplete || stats.exports.incomplete || stats.history.incomplete) &&
          <p role="alert">部分目录超过扫描上限或无法安全核对，以上统计仅包含已扫描的内容。</p>}
      </>}
      {!stats && loading && <div role="status" style={{ fontSize: "var(--ui-font-sm)" }}>正在统计本地存储…</div>}
      <div style={{ color: "var(--text-muted)", fontSize: "var(--ui-font-sm)", lineHeight: 1.5 }}>
        本页统计数据库、历史副本、附件和导出目录，不包含项目工作空间与 Git 对象。删除附件会同步移除关联元数据；删除导出文件不会清除已有回滚快照。整理数据库会清除可重建缓存并压缩空闲页，保留会话、附件和回滚记录，整理期间暂停写入。
      </div>
      {message && <div role="status" style={{ fontSize: "var(--ui-font-sm)" }}>{message}</div>}
    </div>
  );
}
