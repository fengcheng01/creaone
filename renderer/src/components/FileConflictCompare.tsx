import { useEffect, useRef, useState } from "react";
import type { FileConflictPreviewData, FileConflictSide } from "../types/contract";
import { focusAdjacentButton } from "../utils/buttonNavigation";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";

function formatSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function sideSummary(side: FileConflictSide) {
  if (side.state === "missing") return "文件不存在";
  return `${formatSize(side.size)}${side.binary ? " · 二进制或较大文件" : ""} · ${side.sha256.slice(0, 10) || "无内容指纹"}`;
}

function SideText({ side, label }: { side: FileConflictSide; label: string }) {
  return <section className="conflict-side">
    <div className="conflict-side-head">
      <strong>{label}</strong>
      <span>{sideSummary(side)}</span>
    </div>
    {side.state === "missing"
      ? <div className="conflict-side-empty">此版本不包含该文件。</div>
      : side.textPreview !== undefined
        ? <>
          <pre>{side.textPreview || "（空文件）"}</pre>
          {side.truncated && <small>仅显示首段内容，完整修改请查看逐行差异。</small>}
        </>
        : <div className="conflict-side-empty">二进制或较大文件未展开正文，请根据大小与指纹确认。</div>}
  </section>;
}

export function FileConflictCompare({ preview }: { preview: FileConflictPreviewData }) {
  const [selected, setSelected] = useState(0);
  const [mode, setMode] = useState<"diff" | "sides">("diff");
  const viewSwitchRef = useRef<HTMLDivElement>(null);
  const viewIndicator = useSlidingIndicator(
    viewSwitchRef,
    '[aria-selected="true"]',
    [mode, preview.files.length],
  );
  useEffect(() => {
    setSelected(index => Math.min(index, Math.max(0, preview.files.length - 1)));
  }, [preview]);
  const file = preview.files[selected];
  if (!file) return null;
  return <div className="conflict-compare">
    <div className="conflict-compare-summary">
      <span><strong>{preview.files.length}</strong> 个冲突文件</span>
      <div ref={viewSwitchRef} className="conflict-view-switch crea-sliding-tabs" role="tablist" aria-label="冲突内容查看方式" onKeyDown={focusAdjacentButton}>
        <span
          className={`crea-sliding-indicator${viewIndicator.ready ? " is-ready" : ""}${!viewIndicator.visible ? " is-hidden" : ""}`}
          aria-hidden="true"
          style={{
            "--indicator-x": `${viewIndicator.left}px`,
            "--indicator-w": `${viewIndicator.width}px`,
          } as React.CSSProperties}
        />
        <button type="button" role="tab" aria-selected={mode === "diff"} tabIndex={mode === "diff" ? 0 : -1} className={mode === "diff" ? "active" : ""}
          onClick={() => setMode("diff")}>逐行差异</button>
        <button type="button" role="tab" aria-selected={mode === "sides"} tabIndex={mode === "sides" ? 0 : -1} className={mode === "sides" ? "active" : ""}
          onClick={() => setMode("sides")}>两侧内容</button>
      </div>
    </div>
    {preview.files.length > 1 && <div className="conflict-file-list" role="tablist" aria-label="冲突文件" onKeyDown={focusAdjacentButton}>
      {preview.files.map((item, index) => <button key={item.filePath} type="button" role="tab"
        aria-selected={index === selected} tabIndex={index === selected ? 0 : -1} className={index === selected ? "active" : ""} onClick={() => setSelected(index)}>
        <code>{item.filePath}</code>
        <span>+{item.additions} −{item.deletions}</span>
      </button>)}
    </div>}
    <div className="conflict-file-head">
      <code>{file.filePath}</code>
      <span>+{file.additions} −{file.deletions}</span>
    </div>
    {mode === "diff" ? file.diffText
      ? <div className="conflict-diff" aria-label="冲突文件逐行差异">
        {file.diffText.split("\n").map((line, index) => <div key={index} className={
          line.startsWith("@@") ? "diff-line conflict-diff-hunk"
            : line.startsWith("+") && !line.startsWith("+++") ? "diff-line diff-add"
              : line.startsWith("-") && !line.startsWith("---") ? "diff-line diff-del"
                : "diff-line"
        }><span>{line || " "}</span></div>)}
        {file.diffTruncated && <div className="conflict-preview-note">差异较长，以上为前段内容。</div>}
      </div>
      : <div className="conflict-preview-note">{file.reason || "两个版本没有可显示的逐行文本差异。"}</div>
      : <div className="conflict-sides">
        <SideText side={file.current} label={preview.currentLabel} />
        <SideText side={file.incoming} label={preview.incomingLabel} />
      </div>}
    {mode === "diff" && file.reason && file.diffText &&
      <div className="conflict-preview-note">{file.reason}</div>}
  </div>;
}
