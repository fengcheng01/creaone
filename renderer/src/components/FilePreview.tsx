import React, { useCallback, useEffect, useRef, useState } from "react";
import type { RootContent } from "hast";
import type { DeliverableInfo } from "../types/contract";
import { fileCategory } from "../utils/fileCatalog";
import { lineRangeForOffsets, type CodeQuoteSelection } from "../utils/codeQuote";
import { MarkdownRenderer } from "./MarkdownRenderer";
import HighlightWorker from "./highlight.worker?worker";

const PdfPreview = React.lazy(() => import("./PdfPreview"));

function tokens(nodes: RootContent[]): React.ReactNode {
  return nodes.map((node, i) => {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const classes = node.properties.className;
    return <span className={Array.isArray(classes) ? classes.join(" ") : ""} key={i}>{tokens(node.children)}</span>;
  });
}

function selectionOffsets(root: HTMLElement, range: Range): { start: number; end: number } | undefined {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return undefined;
  const prefix = document.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  prefix.setEnd(range.endContainer, range.endOffset);
  return { start, end: prefix.toString().length };
}

function CodePreview({
  text,
  language,
  path,
  onQuote,
}: {
  text: string;
  language: string;
  path: string;
  onQuote(selection: CodeQuoteSelection): void;
}) {
  const [content, setContent] = useState<React.ReactNode>();
  const [selected, setSelected] = useState<{ text: string; startLine: number; endLine: number } | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    setContent(undefined);
    setSelected(null);
    const worker = new HighlightWorker();
    const stop = () => worker.terminate();
    const timer = setTimeout(stop, 2000);
    worker.onmessage = ({ data }) => {
      if (data) setContent(tokens(data));
      stop();
    };
    worker.postMessage({ text, language });
    return () => { clearTimeout(timer); stop(); };
  }, [language, text]);
  useEffect(() => {
    setSelected(null);
  }, [path]);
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
    <pre ref={preRef} onMouseUp={captureSelection} onKeyUp={captureSelection} onTouchEnd={captureSelection}>
      {content ?? text}
    </pre>
  </>;
}

export default function FilePreview({
  info,
  setSheet,
  path,
  onQuote,
}: {
  info: DeliverableInfo;
  setSheet(sheet: string): void;
  path: string;
  onQuote(selection: CodeQuoteSelection): void;
}) {
  const [raw, setRaw] = useState(false);
  const { text = "", name, table, truncated, pdf } = info;
  if (pdf) return <PdfPreview bytes={pdf} />;
  if (table) return <>
    <div className="file-toolbar">
      <select aria-label="工作表" value={table.sheet} onChange={e => setSheet(e.target.value)}>
        {table.sheets.map(sheet => <option key={sheet}>{sheet}</option>)}
      </select>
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
  const md = /\.md$/iu.test(name);
  const language = name.split(".").pop()!.toLowerCase();
  const aliases: Record<string, string> = { vue: "xml", mjs: "js", cjs: "js", mts: "ts", cts: "ts", patch: "diff", h: "cpp" };
  return <>
    {truncated && <small>仅预览前 64 KiB</small>}
    {md && <div className="file-toolbar"><span>Markdown</span>
      <button type="button" onClick={() => setRaw(!raw)}>{raw ? "查看预览" : "查看源码"}</button></div>}
    {md && !raw ? <div className="msg-prose file-markdown"><MarkdownRenderer localPreview content={text} /></div>
      : fileCategory(name) === "代码"
        ? <CodePreview text={text} language={aliases[language] ?? language} path={path} onQuote={onQuote} />
      : <pre>{text}</pre>}
  </>;
}
