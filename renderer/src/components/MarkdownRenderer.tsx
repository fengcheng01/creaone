/**
 * 全功能 GFM Markdown 渲染组件
 * 支持标题、粗斜体/删除线、列表、横向滚动表格、引用块、分割线、安全外链与带一键复制按钮的代码块
 */

import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { streamMarkdown, type MarkdownFrame } from "../utils/streamMarkdown";
import { HistoryState, useHistoryState } from "./chat/HistoryState";
import { Quote } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { PluggableList } from "unified";
import { CodeQuoteLink, FileLink } from "./Deliverable";
import { deliverableKind, deliverablePath } from "../../../common/deliverable";
import { gfmOptions } from "../../../common/markdown-gfm.ts";
import { openExternalSafe } from "../utils/browserUpdate";
import { parseCodeQuoteReference } from "../utils/codeQuote";
import { remarkFileRefs } from "../utils/remarkFileRefs";
import type { DeliverableContext } from "../types/contract";

interface MarkdownRendererProps {
  content: string;
  streaming?: boolean;
  stateKey?: string;
  files?: boolean;
  fileContext?: DeliverableContext;
  localPreview?: boolean;
  onLinkError?: (message: string) => void;
}

interface ReplyQuoteTarget {
  text: string;
  x: number;
  y: number;
}

const quoteIgnoredSelector = ".answer-outline, .md-code-head";
const quoteBlockTags = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DETAILS", "DIV", "DL", "DT",
  "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6",
  "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY",
  "TABLE", "TBODY", "TFOOT", "THEAD", "TR", "UL",
]);

/** 从当选区片段提取纯正文，跳过代码块语言栏、复制按钮和回复目录等界面控件。 */
function selectedFragmentText(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  const element = node.nodeType === 1 ? node as Element : null;
  if (!element && node.nodeType !== 11) return "";
  if (element?.matches(quoteIgnoredSelector)) return "";
  const tag = element?.tagName ?? "";
  if (tag === "BR") return "\n";

  let text = "";
  for (let index = 0; index < node.childNodes.length; index++) {
    const child = node.childNodes[index];
    const childTag = child.nodeType === 1 ? (child as Element).tagName : "";
    if (quoteBlockTags.has(childTag) && text && !text.endsWith("\n")) text += "\n";
    text += selectedFragmentText(child);
  }
  if (tag === "TD" || tag === "TH") {
    return text && !text.endsWith("\t") && !text.endsWith("\n") ? text + "\t" : text;
  }
  if (quoteBlockTags.has(tag)) {
    if (tag === "TR") text = text.replace(/[ \t]+$/u, "");
    if (text && !text.endsWith("\n")) text += "\n";
  }
  return text;
}

function ReplyQuoteMenu({
  target,
  onQuote,
  close,
}: {
  target: ReplyQuoteTarget;
  onQuote(text: string): void;
  close(restoreFocus?: boolean): void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const normalized = target.text.replace(/\s+/gu, " ").trim();
  const characters = Array.from(normalized);
  const preview = characters.slice(0, 44).join("") + (characters.length > 44 ? "…" : "");

  useLayoutEffect(() => {
    const element = menu.current!;
    element.style.left = Math.max(6, Math.min(target.x, innerWidth - element.offsetWidth - 6)) + "px";
    element.style.top = Math.max(6, Math.min(target.y, innerHeight - element.offsetHeight - 6)) + "px";
    element.querySelector("button")?.focus({ preventScroll: true });
    const dismiss = () => close();
    const outside = (event: Event) => {
      if (!element.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [target, close]);

  const quote = () => {
    const text = target.text;
    close();
    window.getSelection()?.removeAllRanges();
    onQuote(text);
  };

  return createPortal(
    <div
      ref={menu}
      role="menu"
      aria-label="回复引用操作"
      className="file-menu reply-quote-menu"
      onKeyDown={event => {
        if (event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          close(true);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          event.currentTarget.querySelector("button")?.focus();
        }
      }}
    >
      <button type="button" role="menuitem" aria-label="引用到对话" className="reply-quote-action" onClick={quote}>
        <Quote size={15} aria-hidden />
        <span className="reply-quote-copy">
          <strong>引用到对话</strong>
          <small aria-hidden>{preview}</small>
        </span>
      </button>
    </div>,
    document.body,
  );
}

/** 递归提取 React 子节点中的纯文本内容（用于代码块复制） */
function extractPlainText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return "";
}

/** 带语言标签与一键复制反馈的多行代码块卡片 */
const BlockOffset = React.createContext(0);
const CodeBlockCard: React.FC<{ language: string; code: string; block: string; offset: number }> = ({ language, code, block, offset }) => {
  const key = block + ":" + (React.useContext(BlockOffset) + offset);
  const [copiedUntil, setCopiedUntil] = useHistoryState(key + ":copy", 0);
  const copied = copiedUntil > Date.now();
  const [folded, setFolded] = useHistoryState(key + ":fold", false);
  const codeId = React.useId();
  const lines = useMemo(() => {
    let count = 1;
    for (let pos = code.indexOf("\n"); pos >= 0; pos = code.indexOf("\n", pos + 1)) count++;
    return count;
  }, [code]);
  const collapsed = folded && lines >= 12;

  useEffect(() => {
    if (!copiedUntil) return;
    const timer = window.setTimeout(() => setCopiedUntil(0), Math.max(0, copiedUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [copiedUntil, setCopiedUntil]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedUntil(Date.now() + 1600);
    } catch {
      // 无剪贴板权限时降级使用隐藏文本域复制
      const ta = document.createElement("textarea");
      ta.value = code;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        setCopiedUntil(Date.now() + 1600);
      } finally {
        document.body.removeChild(ta);
      }
    }
  };

  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span className="md-code-lang">{language || "text"}</span>
        {lines >= 12 && (
          <button type="button" className="md-code-copy" aria-controls={codeId} aria-expanded={!collapsed}
            onClick={() => setFolded(!collapsed)}>
            {collapsed ? "展开" : "折叠"} · {lines} 行
          </button>
        )}
        <button
          type="button"
          className={`md-code-copy ${copied ? "copied" : ""}`}
          onClick={() => void handleCopy()}
        >
          {copied ? "✓ 已复制" : "复制"}
        </button>
      </div>
      <pre id={codeId} className="md-code-pre" hidden={collapsed}>
        <code>{code}</code>
      </pre>
    </div>
  );
};

const InLink = React.createContext(false);
/** 只有段落、列表和表格单元格里的行内代码才尝试解析代码引用，围栏代码块保持原样。 */
const InlineCodeContext = React.createContext(false);
const remarkPlugins = [[remarkGfm, gfmOptions]] as PluggableList;
const fileRefPlugins: PluggableList = [[remarkGfm, gfmOptions], remarkFileRefs];

export function AnswerProse({
  content,
  streaming,
  stateKey,
  fileContext,
  onLinkError,
  onQuote,
}: MarkdownRendererProps & { onQuote?: (text: string) => void }) {
  const body = useRef<HTMLDivElement>(null);
  const [outlineOpen, setOutlineOpen] = useHistoryState(stateKey + ":outline", false);
  const [headings, setHeadings] = useState<HTMLElement[]>([]);
  const [quoteTarget, setQuoteTarget] = useState<ReplyQuoteTarget | null>(null);
  const closeQuoteMenu = React.useCallback((restoreFocus = false) => {
    setQuoteTarget(null);
    if (restoreFocus) body.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (streaming || !body.current) return;
    const nodes = Array.from(body.current.querySelectorAll<HTMLElement>(":scope > :is(h1,h2,h3,h4,h5,h6)"))
      .filter(node => node.textContent?.trim());
    setHeadings(previous => nodes.length >= 3 ? nodes : previous.length ? [] : previous);
  }, [content, streaming]);
  const level = headings.reduce((min, node) => Math.min(min, Number(node.tagName[1])), 6);
  return (
    <div
      ref={body}
      className="msg-prose answer-prose"
      tabIndex={-1}
      onContextMenu={event => {
        if (!onQuote || !body.current) return;
        const selection = window.getSelection();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
        const range = selection.getRangeAt(0);
        if (!body.current.contains(range.startContainer) || !body.current.contains(range.endContainer)) return;
        const startElement = range.startContainer instanceof Element
          ? range.startContainer
          : range.startContainer.parentElement;
        const endElement = range.endContainer instanceof Element
          ? range.endContainer
          : range.endContainer.parentElement;
        if (
          startElement?.closest(quoteIgnoredSelector)
          || endElement?.closest(quoteIgnoredSelector)
        ) return;
        const text = selectedFragmentText(range.cloneContents()).replace(/\r\n?/gu, "\n").trim();
        if (!text) return;
        event.preventDefault();
        const rect = range.getBoundingClientRect();
        const fromPointer = event.button === 2 && (event.clientX !== 0 || event.clientY !== 0);
        setQuoteTarget({
          text,
          x: fromPointer ? event.clientX : rect.left,
          y: fromPointer ? event.clientY : rect.bottom,
        });
      }}
    >
      {!streaming && headings.length > 0 && (
        <details className="answer-outline" open={outlineOpen} onToggle={event => setOutlineOpen(event.currentTarget.open)} onKeyDown={event => {
          if (event.key !== "Escape") return;
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }}>
          <summary>回复目录 · {headings.length} 节</summary>
          <nav aria-label="回复目录">
            {headings.map((node, index) => (
              <button type="button" key={index}
                style={{ paddingInlineStart: 10 + 12 * (Number(node.tagName[1]) - level) }}
                onClick={event => {
                  const outline = event.currentTarget.closest("details");
                  if (outline) outline.open = false;
                  node.tabIndex = -1;
                  node.focus({ preventScroll: true });
                  node.scrollIntoView({ block: "start" });
                }}>
                <span>{index + 1}</span>{node.textContent}
              </button>
            ))}
          </nav>
        </details>
      )}
      <MarkdownRenderer files streaming={streaming} stateKey={stateKey} fileContext={fileContext} content={content} onLinkError={onLinkError} />
      {quoteTarget && onQuote && (
        <ReplyQuoteMenu target={quoteTarget} onQuote={onQuote} close={closeQuoteMenu} />
      )}
    </div>
  );
}

/** 判断图片地址是否为本地安全来源；阻止第三方远程图片自动发起请求导致提示词注入静默外泄。 */
function isSafeLocalImageSrc(src: string | undefined): boolean {
  if (!src) return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (/^(?:data:image\/|blob:)/iu.test(trimmed)) return true;
  if (/^https?:\/\/127\.0\.0\.1(?::\d+)?\//iu.test(trimmed)) return true;
  if (/^[a-z][a-z\d+.-]*:/iu.test(trimmed) || trimmed.startsWith('//')) return false;
  return true;
}

/**
 * 记忆化：内容与链接错误回调都不变时整段跳过，流式输出刷新其它消息时历史消息不重新解析 Markdown。
 * 组件映射同样保持稳定：否则每次渲染都是新的组件类型，代码块等会被整体重新挂载。
 */
const MarkdownBlock = memo(function MarkdownBlock({ text, offset, components, plugins }: {
  text: string; offset: number; components: Components; plugins: PluggableList;
}) {
  return <BlockOffset.Provider value={offset}>
    <ReactMarkdown remarkPlugins={plugins} components={components}>{text}</ReactMarkdown>
  </BlockOffset.Provider>;
});

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = memo(function MarkdownRenderer({ content, streaming, stateKey, files, fileContext, localPreview, onLinkError }) {
  const localId = React.useId();
  const block = stateKey ?? localId;
  const page = React.useContext(HistoryState);
  const interactive = Boolean(files) && !streaming;
  const plugins = interactive ? fileRefPlugins : remarkPlugins;
  const [local] = useState(() => new Map<string, unknown>());
  const previous = useRef<MarkdownFrame | undefined>(undefined);
  const frame = useMemo(() => {
    if (streaming) return streamMarkdown(content, previous.current);
    if (previous.current?.blocks.length && content.startsWith(previous.current.source)) {
      return streamMarkdown(content, undefined, true);
    }
    return undefined;
  }, [streaming, content]);
  useLayoutEffect(() => { previous.current = frame; }, [frame]);
  const components = useMemo<Components>(
    () => ({
      img: ({ alt, src, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) => {
        if (localPreview) return <span>[图片 · {alt || "已阻止外部加载"}]</span>;
        if (!isSafeLocalImageSrc(src)) {
          let label = alt || "外部图片";
          try {
            if (src) label = alt ? `${alt} · ${new URL(src).hostname}` : new URL(src).hostname;
          } catch {
            // 保留回退文本
          }
          return <span>[已阻止自动加载外部图片 · {label}]</span>;
        }
        return <img src={src} alt={alt ?? ""} {...props} />;
      },
      p({ children, node: _node, ...props }) {
        return <p {...props}><InlineCodeContext.Provider value={interactive}>{children}</InlineCodeContext.Provider></p>;
      },
      li({ children, node: _node, ...props }) {
        return <li {...props}><InlineCodeContext.Provider value={interactive}>{children}</InlineCodeContext.Provider></li>;
      },
      span({ children, node: _node, ...props }) {
        const data = props as Record<string, unknown>;
        const ref = data["data-file-ref"];
        if (interactive && typeof ref === "string") {
          const kind = data["data-file-kind"] === "directory" ? "directory" : "file";
          return <FileLink path={ref} kind={kind} context={fileContext}>{children}</FileLink>;
        }
        return <span {...props}>{children}</span>;
      },
      pre({ children, node }) {
        const offset = node?.position?.start.offset ?? 0;
        const child = Array.isArray(children) ? children[0] : children;
        if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
          const langMatch = /language-([^\s]+)/i.exec(child.props.className ?? "");
          const language = langMatch?.[1] ?? "text";
          const rawCode = extractPlainText(child.props.children).replace(/\n$/, "");
          return <CodeBlockCard key={offset} block={block} offset={offset} language={language} code={rawCode} />;
        }
        const fallbackCode = extractPlainText(children).replace(/\n$/, "");
        return <CodeBlockCard key={offset} block={block} offset={offset} language="text" code={fallbackCode} />;
      },
      code: function InlineCode({ className, children, node: _node, ...props }) {
        const nested = React.useContext(InLink);
        const inline = React.useContext(InlineCodeContext);
        const text = extractPlainText(children);
        const reference = interactive && inline && !nested ? parseCodeQuoteReference(text) : null;
        if (reference) return <CodeQuoteLink reference={reference} />;
        const path = interactive && !nested ? deliverablePath(text) : undefined;
        if (path) return <FileLink path={path} kind={deliverableKind(path)} context={fileContext} />;
        return (
          <code className={`md-inline-code ${className ?? ""}`.trim()} {...props}>
            {children}
          </code>
        );
      },
      td({ children, node: _node, ...props }) {
        return <td {...props}><InlineCodeContext.Provider value={interactive}>
          {children}
        </InlineCodeContext.Provider></td>;
      },
      th({ children, node: _node, ...props }) {
        return <th {...props}><InlineCodeContext.Provider value={interactive}>{children}</InlineCodeContext.Provider></th>;
      },
      table({ children }) {
        return (
          <div className="md-table-wrap">
            <table className="md-table">{children}</table>
          </div>
        );
      },
      a({ href, children }) {
        const path = interactive && href ? deliverablePath(href, true) : undefined;
        if (path) return <FileLink path={path} kind={deliverableKind(path)} context={fileContext}>{extractPlainText(children)}</FileLink>;
        return (
          <a
            href={href ?? "#"}
            className="md-link"
            onClick={(e) => {
              e.preventDefault();
              if (!href) return;
              void openExternalSafe(href, window.creaoneHost).then((res) => {
                if (!res.ok && res.error) {
                  onLinkError?.(res.error);
                }
              });
            }}
          >
            <InLink.Provider value>{children}</InLink.Provider>
          </a>
        );
      }
    }),
    [block, interactive, fileContext, localPreview, onLinkError]
  );

  const blocks = frame ? [...frame.blocks, frame.tail] : [{ text: content, offset: 0 }];
  return <HistoryState.Provider value={page ?? local}>
    {blocks.map(item => <MarkdownBlock key={item.offset} {...item} components={components} plugins={plugins} />)}
  </HistoryState.Provider>;
});
