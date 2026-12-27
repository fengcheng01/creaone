import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import {
  buildFontFamilyCss, sanitizeFontFamilyName, type FontChannel, type SystemFontMeta
} from "../../../../common/appearance.ts";
import { FONT_ROW_HEIGHT, fontLabel, fontPickerBounds, fontRows, visibleFontRange } from "../../utils/fontPicker";

type FontCatalog = { fonts: SystemFontMeta[] | null; busy: boolean; error?: string };
let catalog: FontCatalog = { fonts: null, busy: false };
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(next: FontCatalog) {
  catalog = next;
  listeners.forEach(listener => listener());
}
export function useFontCatalog() {
  return useSyncExternalStore(subscribe, () => catalog);
}

async function scanFonts() {
  const list = window.creaoneHost?.listSystemFonts;
  if (!list || catalog.busy) return;
  const refresh = !!catalog.fonts;
  publish({ ...catalog, busy: true, error: undefined });
  try {
    const fonts = await list({ refresh });
    publish({ fonts, busy: false });
  } catch {
    publish({ fonts: null, busy: false, error: "读取失败，可重试或输入字体名称" });
  }
}

type FontPickerProps = {
  channel: FontChannel;
  label: string;
  value: string;
  onChange: (name: string) => void;
};

export function FontPicker(props: FontPickerProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const dialog = trigger.current?.closest("dialog");
  return <>
    <button ref={trigger} type="button" className="ap-font-trigger" title={fontLabel(props.value)} aria-label={props.label + "，" + fontLabel(props.value)}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span>{fontLabel(props.value)}</span><ChevronDown size={14} />
    </button>
    {open && dialog && trigger.current && createPortal(
      <FontMenu {...props} anchor={trigger.current} close={() => setOpen(false)} />, dialog
    )}
  </>;
}

function FontMenu({ channel, label, value, onChange, anchor, close }: FontPickerProps & {
  anchor: HTMLButtonElement; close: () => void;
}) {
  const { fonts, busy, error } = useFontCatalog();
  const [mono, setMono] = useState(channel === "code");
  const [query, setQuery] = useState("");
  const [custom, setCustom] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [active, setActive] = useState(-1);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const measure = () => fontPickerBounds(anchor.getBoundingClientRect(), window.innerWidth, window.innerHeight);
  const [bounds, setBounds] = useState(measure);
  const rows = useMemo(() => fontRows(channel, fonts, mono, query), [channel, fonts, mono, query]);
  const { start, end } = visibleFontRange(scrollTop, rows.length);
  const customFamily = sanitizeFontFamilyName(custom);
  const canApply = !!customFamily && !customFamily.startsWith("__");
  const desktop = !!window.creaoneHost?.listSystemFonts;

  function dismiss() {
    close();
    anchor.focus({ preventScroll: true });
  }
  function choose(family: string) {
    onChange(family);
    dismiss();
  }
  useLayoutEffect(() => {
    list.current!.scrollTop = 0;
    setScrollTop(0);
    setActive(-1);
  }, [rows]);

  useLayoutEffect(() => {
    const reposition = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) return;
      setBounds(measure());
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !anchor.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener("resize", reposition);
    document.addEventListener("scroll", reposition, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("scroll", reposition, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, [anchor]);

  function move(direction: number) {
    const view = list.current!;
    let index = active < 0 && direction < 0 ? rows.length : active;
    for (index += direction; index >= 0 && index < rows.length; index += direction) {
      if (!("family" in rows[index])) continue;
      const y = index * FONT_ROW_HEIGHT;
      view.scrollTop = Math.max(y + FONT_ROW_HEIGHT - view.clientHeight, Math.min(y, view.scrollTop));
      setScrollTop(view.scrollTop);
      setActive(index);
      return;
    }
  }

  return <div ref={menu} className="ap-font-menu" style={bounds} role="dialog" aria-label={label + "选择器"}>
    <div className="ap-font-toolbar">
      <label><Search size={14} /><input autoFocus type="search" placeholder="搜索字体" aria-label="搜索字体"
        role="combobox" aria-controls={id} aria-expanded="true"
        aria-activedescendant={active >= start && active < end ? id + active : undefined}
        value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            move(event.key === "ArrowDown" ? 1 : -1);
          }
          const row = rows[active];
          if (event.key === "Enter" && !event.nativeEvent.isComposing && row && "family" in row) choose(row.family);
        }} /></label>
      {channel === "code" && <button type="button" aria-pressed={mono} onClick={() => setMono(!mono)}>{mono ? "仅等宽" : "全部字体"}</button>}
      {desktop && <button type="button" disabled={busy} onClick={scanFonts}>{busy ? "读取中…" : fonts ? "重新扫描" : "读取本机"}</button>}
    </div>
    {(!desktop || error) && <small role="status">{error ?? "浏览器预览无法读取本机字体，可直接输入名称"}</small>}
    <div id={id} className="ap-font-list" ref={list} role="listbox" aria-label={label}
      onScroll={event => setScrollTop(event.currentTarget.scrollTop)}>
      {!rows.length && <small>没有匹配的字体</small>}
      <div style={{ height: rows.length * FONT_ROW_HEIGHT }}>
        {rows.slice(start, end).map((row, offset) => {
          const index = start + offset;
          const style = { top: index * FONT_ROW_HEIGHT, height: FONT_ROW_HEIGHT };
          if ("title" in row) return <div key={index} role="presentation" style={style}>{row.title}</div>;
          const selected = value.toLowerCase() === row.family.toLowerCase();
          return <button key={index} type="button" role="option" id={id + index} tabIndex={-1} aria-selected={selected}
            data-active={index === active} style={style} onClick={() => choose(row.family)}>
            <span style={{ fontFamily: buildFontFamilyCss(row.family, channel) }}>{fontLabel(row.family)}</span>
            {row.mono && <small>等宽</small>}
            {row.status !== "installed" && <small>{row.status === "missing" ? "未安装" : "尚未检测"}</small>}
            {selected && <Check size={14} />}
          </button>;
        })}
      </div>
    </div>
    <form className="ap-font-toolbar" onSubmit={event => {
      event.preventDefault();
      if (canApply) choose(customFamily);
    }}>
      <input maxLength={160} placeholder="自定义字体家族名" aria-label="自定义字体家族名" value={custom}
        onChange={event => setCustom(event.target.value)} />
      <button type="submit" disabled={!canApply}>应用</button>
    </form>
  </div>;
}
