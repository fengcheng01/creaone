import { Select } from "./ui/Select";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RootContent } from "hast";
import { LocateFixed } from "lucide-react";
import type { DeliverableInfo } from "../types/contract";
import { fileCategory } from "../utils/fileCatalog";
import { lineRangeForOffsets, type CodeLocation, type CodeQuoteSelection } from "../utils/codeQuote";
import { flattenHighlightNodes, splitCodeSegments, type CodeSegment } from "../utils/codeHighlight";
import { StaticHtmlPreview } from "./StaticHtmlPreview";
import { MarkdownRenderer } from "./MarkdownRenderer";
import HighlightWorker from "./highlight.worker?worker";

const PdfPreview = React.lazy(() => import("./PdfPreview"));

function selectionOffsets(root: HTMLElement, range: Range): { start: number; end: number } | undefined {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return undefined;
  const prefix = document.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  prefix.setEnd(range.endContainer, range.endOffset);
  return { start, end: prefix.toString().length };
}

function locationSummary(location: CodeLocation, lineCount: number, truncated: boolean) {
  if (location.startLine > lineCount) {
    return {
      warning: true,
      text: truncated
        ? `引用从第 ${location.startLine} 行开始，位于当前显示的前 64 KiB 之后`
        : `引用从第 ${location.startLine} 行开始，但当前文件只有 ${lineCount} 行`,
    };
  }
  const endLine = Math.min(location.endLine, lineCount);
  const range = location.startLine === endLine
    ? `第 ${location.startLine} 行`
    : `第 ${location.startLine}–${endLine} 行`;
  if (location.endLine > lineCount) {
    return {
      warning: true,
      text: truncated
        ? `已定位到当前预览的${range}，引用末尾可能位于前 64 KiB 之后`
        : `已定位到${range}，原引用末尾第 ${location.endLine} 行已不存在`,
    };
  }
  return { warning: false, text: `已定位到${range}` };
}

function CodePreview({
  text,
  language,
  path,
  location,
  truncated,
  onQuote,
}: {
  text: string;
  language: string;
  path: string;
  location?: CodeLocation;
  truncated: boolean;
  onQuote(selection: CodeQuoteSelection): void;
}) {
  const [highlighted, setHighlighted] = useState<RootContent[]>();
  const [selected, setSelected] = useState<{ text: string; startLine: number; endLine: number } | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const locatedRef = useRef("");
  useEffect(() => {
    setHighlighted(undefined);
    setSelected(null);
    const worker = new HighlightWorker();
    const stop = () => worker.terminate();
    const timer = setTimeout(stop, 2000);
    worker.onmessage = ({ data }) => {
      if (data) setHighlighted(data);
      stop();
    };
    worker.postMessage({ text, language });
    return () => { clearTimeout(timer); stop(); };
  }, [language, text]);
  useEffect(() => {
    setSelected(null);
  }, [path]);
  const lines = useMemo(
    () => splitCodeSegments(highlighted ? flattenHighlightNodes(highlighted) : [{ text }]),
    [highlighted, text],
  );
  const targetStart = location && location.startLine <= lines.length ? location.startLine : undefined;
  const targetEnd = targetStart === undefined || !location ? undefined : Math.min(location.endLine, lines.length);
  const summary = location ? locationSummary(location, lines.length, truncated) : null;
  useLayoutEffect(() => {
    if (targetStart === undefined || !location || !preRef.current) return;
    const key = `${path}:${location.startLine}:${location.endLine}:${text.length}`;
    if (locatedRef.current === key) return;
    const target = preRef.current.querySelector<HTMLElement>(".code-line-highlight");
    if (!target) return;
    let ran = false;
    const frame = requestAnimationFrame(() => {
      ran = true;
      locatedRef.current = key;
      const reduceMotion = document.documentElement.dataset.reducedMotion === "on";
      const behavior: ScrollBehavior = reduceMotion ? "auto" : "smooth";
      const scroller = target.closest<HTMLElement>(".right-content");
      if (!scroller) {
        target.scrollIntoView({ block: "center", behavior });
        return;
      }
      const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top +
        scroller.scrollTop - scroller.clientHeight * 0.32;
      scroller.scrollTo({ top: Math.max(0, top), behavior });
    });
    return () => {
      cancelAnimationFrame(frame);
      if (!ran && locatedRef.current === key) locatedRef.current = "";
    };
  }, [lines, location, path, targetStart, text.length]);
  const captureSelection = useCallback(() => {
    const root = preRef.current;
    const selection = window.getSelection();
    if (!root || !selection || selection.rangeCount === 0 || selection.isCollapsed) {
      setSelected(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const offsets = selectionOffsets(root, range);
    const selectedText = range.toString();
    if (!offsets || !selectedText.trim()) {
      setSelected(null);
      return;
    }
    const lines = lineRangeForOffsets(text, offsets.start, offsets.end);
    setSelected({ text: selectedText, ...lines });
  }, [text]);
  return <>
    {location && summary && <div className={`code-location-bar${summary.warning ? " warning" : ""}`} role="status" aria-live="polite">
      <LocateFixed size={13} aria-hidden />
      <span>{summary.text}</span>
    </div>}
    {selected && <div className="code-quote-bar" role="status">
      <span>
        已选 {selected.startLine === selected.endLine
          ? `第 ${selected.startLine} 行`
          : `第 ${selected.startLine}–${selected.endLine} 行`}
      </span>
      <button
        type="button"
        onClick={() => {
          onQuote({ path, text: selected.text, startLine: selected.startLine, endLine: selected.endLine, language });
          setSelected(null);
          window.getSelection()?.removeAllRanges();
        }}
      >
        引用到对话
      </button>
    </div>}
    <pre ref={preRef} className="code-preview-pre" onMouseUp={captureSelection} onKeyUp={captureSelection} onTouchEnd={captureSelection}>
      <code>
        {lines.map((segments, index) => {
          const line = index + 1;
          const active = targetStart !== undefined && targetEnd !== undefined &&
            line >= targetStart && line <= targetEnd;
          return <React.Fragment key={line}>
            <span className={active ? "code-line code-line-highlight" : "code-line"} data-line={line}>
              {segments.map((segment: CodeSegment, segmentIndex) => segment.className
                ? <span className={segment.className} key={segmentIndex}>{segment.text}</span>
                : <React.Fragment key={segmentIndex}>{segment.text}</React.Fragment>)}
            </span>
            {index < lines.length - 1 && "\n"}
          </React.Fragment>;
        })}
      </code>
    </pre>
  </>;
}

export default function FilePreview({
  info,
  setSheet,
  path,
  location,
  onQuote,
  onOpenExternal,
}: {
  info: DeliverableInfo;
  setSheet(sheet: string): void;
  path: string;
  location?: CodeLocation;
  onQuote(selection: CodeQuoteSelection): void;
  onOpenExternal?: () => void;
}) {
  const [raw, setRaw] = useState(false);
  const { text = "", name, table, truncated, pdf } = info;
  if (pdf) return <PdfPreview bytes={pdf} />;
  if (table) return <>
    <div className="file-toolbar">
      <Select aria-label="工作表" value={table.sheet} onChange={e => setSheet(e.target.value)}>
        {table.sheets.map(sheet => <Select.Option key={sheet}>{sheet}</Select.Option>)}
      </Select>
      <span>显示 {table.rows.length} / {table.totalRows} 行</span>
    </div>
    {truncated && <small>仅预览前 100 个工作表、每表前 50 行和 20 列，长单元格已截短。</small>}
    {table.columns.length ? <div className="file-grid"><table>
      <thead><tr>{table.columns.map((col, i) => <th key={i}>{col}</th>)}</tr></thead>
      <tbody>{table.rows.map((row, i) => <tr key={i}>{row.map((val, j) => <td key={j}>{val}</td>)}</tr>)}</tbody>
    </table></div> : <small>此工作表为空</small>}
  </>;
  if (/\.docx$/iu.test(name)) return <>
    <small>Word 正文{truncated && " · 仅预览前 32,000 个字符"}</small>
    <div className="word-text">{text || "未提取到正文"}</div>
  </>;
  if (/\.html?$/iu.test(name)) {
    return <StaticHtmlPreview key={path} info={info} located={Boolean(location)} onOpenExternal={onOpenExternal}>
      <CodePreview text={text} language="html" path={path} location={location} truncated={Boolean(truncated)} onQuote={onQuote} />
    </StaticHtmlPreview>;
  }
  const md = /\.md$/iu.test(name);
  const language = name.split(".").pop()!.toLowerCase();
  const aliases: Record<string, string> = { vue: "xml", mjs: "js", cjs: "js", mts: "ts", cts: "ts", patch: "diff", h: "cpp" };
  return <>
    {truncated && <small>仅预览前 64 KiB</small>}
    {md && <div className="file-toolbar"><span>Markdown</span>
      <button type="button" onClick={() => setRaw(!raw)}>{raw ? "查看预览" : "查看源码"}</button></div>}
    {md && !raw ? <div className="msg-prose file-markdown"><MarkdownRenderer localPreview content={text} /></div>
      : fileCategory(name) === "代码"
        ? <CodePreview
            text={text}
            language={aliases[language] ?? language}
            path={path}
            location={location}
            truncated={Boolean(truncated)}
            onQuote={onQuote}
          />
      : <pre>{text}</pre>}
  </>;
}
