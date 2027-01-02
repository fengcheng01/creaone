import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Minus, Plus } from "lucide-react";
import {
  activeProfile, clampFontSize, DEFAULT_APPEARANCE_SETTINGS, DEFAULT_TYPOGRAPHY_PROFILE,
  FONT_SIZE_LIMITS, normalizeFontWeight, resolveFontAvailability, toggleSeparateLightDark, updateProfile,
  type FontAvailability, type FontChannel, type TypographyProfile
} from "../../../../common/appearance.ts";
import { fontWeightOptions, weightLabel } from "../../utils/fontPicker";
import { useWorkbench } from "../../stores/workbench";
import { Switch } from "../ui/Switch";
import { Select } from "../ui/Select";
import { FontPicker, useFontCatalog } from "./FontPicker";
import { ConfirmDialog } from "../ConfirmDialog";
import "../../styles/appearance.css";

const labels = { ui: "界面", content: "内容", code: "代码" };
const sizeDescriptions = {
  ui: "调整菜单和控件的基础字号",
  content: "调整对话消息、页面和输入框的字号",
  code: "调整聊天、文件预览和差异视图中的代码字号"
};

function Row({ label, description, status, note, settingId, children }: {
  label: string; description: string; status?: FontAvailability; note?: ReactNode;
  settingId?: string; children: ReactNode;
}) {
  return <div className="ap-row" data-setting-id={settingId}>
    <div className="ap-info">
      <div>{label}
        {status === "missing" && <span className="ap-badge missing">未安装，已回退</span>}
        {status === "unknown" && <span className="ap-badge">尚未检测</span>}
      </div>
      <p>{description}</p>
      {note}
    </div>
    <div className="ap-control">{children}</div>
  </div>;
}

function Segments<T extends string>({ label, options, value, change }: {
  label: string; options: Record<T, string>; value: T; change: (key: T) => void;
}) {
  return <div className="ap-segments" role="group" aria-label={label}>
    {(Object.keys(options) as T[]).map(key => <button key={key} type="button" aria-pressed={key === value}
      onClick={() => change(key)}>{options[key]}</button>)}
  </div>;
}

function SizeControl({ channel, value, change }: {
  channel: FontChannel; value: number; change: (size: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const { min, max, step } = FONT_SIZE_LIMITS[channel];
  const label = labels[channel] + (channel === "ui" ? "字号" : "字体大小");
  function commit(raw: string | number) {
    setDraft(null);
    change(clampFontSize(channel, raw).value);
  }
  const settingId = { ui: "ui-font-size", content: "content-font-size", code: undefined }[channel];
  return <Row label={label} settingId={settingId} description={sizeDescriptions[channel] + "（" + min + "–" + max + " px）"}>
    <div className="ap-size">
      <button type="button" aria-label={"减小" + label} disabled={value <= min} onClick={() => commit(value - step)}><Minus size={13} /></button>
      <input type="number" aria-label={label} min={min} max={max} step={step} inputMode="decimal"
        value={draft ?? value} onChange={event => {
          const raw = event.target.value;
          setDraft(raw);
          if (+raw >= min && +raw <= max) change(clampFontSize(channel, raw).value);
        }}
        onBlur={event => commit(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            commit(value + (event.key === "ArrowUp" ? step : -step));
          }
        }} />
      <span>px</span>
      <button type="button" aria-label={"增大" + label} disabled={value >= max} onClick={() => commit(value + step)}><Plus size={13} /></button>
    </div>
  </Row>;
}

function Preview({ profile }: { profile: TypographyProfile }) {
  const { uiFontSize: ui, contentFontSize: content, codeFontSize: code } = profile;
  return <section className="ap-preview" aria-label="实时预览">
    <header>实时预览<span>{ui} / {content} / {code} px</span></header>
    <p>在 CreaOne 中，以 <code className="md-inline-code">0.5px</code> 为步长微调中英文排版。</p>
    <pre><span>const</span> profile = {"{\n  "}ui: {ui}, content: {content}, code: {code}{"\n};  "}<em>{"// 0O 1lI => !=="}</em></pre>
  </section>;
}

export function AppearanceTab() {
  const { theme, appearance, setAppearance, appearanceSaved } = useWorkbench();
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const { fonts } = useFontCatalog();
  const installed = useMemo(() => fonts && new Set(fonts.map(f => f.family.toLowerCase())), [fonts]);
  const { separateLightDark: separate, advancedExpanded: expanded } = appearance;
  const profile = activeProfile(appearance, theme);
  const edit = (patch: Partial<TypographyProfile>) => setAppearance(prev => updateProfile(prev, theme, patch));
  const themeNames = { light: "浅色", dark: "深色" };
  const mode = separate ? themeNames[theme] + "模式" : "统一配置";

  const weights = {
    ui: fontWeightOptions(profile, "ui", fonts),
    content: fontWeightOptions(profile, "content", fonts),
    code: fontWeightOptions(profile, "code", fonts)
  };

  function weightNote(channel: FontChannel) {
    const { selected, fallback } = weights[channel];
    if (!fallback) return null;
    return <p id={"ap-weight-" + channel} className="ap-weight-note" role="status">
      本机未检测到 {selected} 字重，浏览器可能使用相近字重或合成效果。
    </p>;
  }

  function weight(channel: FontChannel) {
    const key = `${channel}FontWeight` as const;
    const { selected, native, other, group, fallback } = weights[channel];
    const option = (value: number) => <Select.Option key={value} value={value}>{weightLabel(value)}</Select.Option>;
    return <Select<number> className="ap-weight" aria-label={labels[channel] + "字体样式"}
      aria-describedby={fallback ? "ap-weight-" + channel : undefined}
      searchable={false} value={selected} onChange={event => edit({ [key]: normalizeFontWeight(event.target.value) })}>
      <Select.Group label="本机字重">{native.map(option)}</Select.Group>
      <Select.Group label={group}>{other.map(option)}</Select.Group>
    </Select>;
  }

  function family(channel: FontChannel, description: string) {
    const key = `${channel}FontFamily` as const;
    const label = labels[channel] + "字体";
    return <Row label={channel === "ui" ? "字体" : label} description={description}
      note={channel !== "ui" && weightNote(channel)}
      status={resolveFontAvailability(profile[key], installed)}>
      <FontPicker channel={channel} label={label} value={profile[key]} onChange={name => edit({ [key]: name })} />
      {channel !== "ui" && weight(channel)}
    </Row>;
  }

  return <>
    <div className="ap-scroll">
      {separate && <div className="ap-split">
        <span>正在编辑{mode}</span>
        <Segments label="选择要编辑的主题配置" options={themeNames} value={theme}
          change={themePreference => setAppearance(prev => ({ ...prev, themePreference }))} />
      </div>}
      <Row label="外观主题" settingId="appearance-theme" description="选择浅色、深色或跟随系统">
        <Segments label="外观主题" options={{ system: "系统", ...themeNames }} value={appearance.themePreference}
          change={themePreference => setAppearance(prev => ({ ...prev, themePreference }))} />
      </Row>
      {family("ui", "设置菜单和控件的字体")}
      <Preview profile={profile} />
      <button type="button" className="ap-advanced" aria-expanded={expanded} aria-controls="ap-advanced"
        onClick={() => setAppearance(prev => ({ ...prev, advancedExpanded: !expanded }))}>
        高级<ChevronDown size={15} /><span>字号 · 动态效果 · 深浅分设 · 内容与代码字体</span>
      </button>
      <div id="ap-advanced" hidden={!expanded}>
        {(["ui", "content", "code"] as const).map(channel =>
          <SizeControl key={mode + channel} channel={channel} value={profile[`${channel}FontSize`]}
            change={value => edit({ [`${channel}FontSize`]: value })} />)}
        <Row label="减少动态效果" settingId="reduced-motion" description="减少动画效果或跟随系统">
          <Segments label="减少动态效果" options={{ system: "系统", on: "开启", off: "关闭" }} value={appearance.reducedMotion}
            change={reducedMotion => setAppearance(prev => ({ ...prev, reducedMotion }))} />
        </Row>
        <Row label="分别设置浅色和深色模式" description="关闭后再开启，会恢复两套独立的字体、字号和样式">
          <Switch checked={separate} label="分别设置浅色和深色模式"
            onClick={() => setAppearance(prev => toggleSeparateLightDark(prev, theme, !prev.separateLightDark))} />
        </Row>
        <Row label="界面字体样式" description="调整菜单和控件的文字粗细" note={weightNote("ui")}>{weight("ui")}</Row>
        {family("content", "设置聊天消息和页面的字体")}
        {family("code", "默认只显示等宽字体，可切换到全部字体")}
        <Row label="快捷预设" description="只调整当前配置的三个字号">
          <button type="button" className="ap-button" onClick={() => edit({ uiFontSize: 13.5, contentFontSize: 15, codeFontSize: 12 })}>CreaOne 默认</button>
          <button type="button" className="ap-button" onClick={() => edit({ uiFontSize: 14, contentFontSize: 15, codeFontSize: 12 })}>Codex 风格</button>
        </Row>
        <p className="ap-note">推荐字体需在本机安装。缺少字体时会自动使用系统回退字体。</p>
      </div>
    </div>
    <footer className="ap-footer">
      <span role="status">{appearanceSaved ? "已实时保存" : "无法保存，仅本次生效"} · {mode}</span>
      <button type="button" className="ap-button" onClick={() => edit(DEFAULT_TYPOGRAPHY_PROFILE)}>重置当前模式</button>
      <button type="button" className="ap-button" onClick={() => setConfirmResetAll(true)}>全部恢复默认</button>
    </footer>
    {confirmResetAll && <ConfirmDialog
      title="全部恢复默认外观？"
      description={separate
        ? "将同时恢复浅色与深色两套字体、字号和字重，并关闭深浅分设。外观主题、减少动态效果和高级区域展开状态也会回到默认。"
        : "将恢复界面、内容和代码的字体、字号与字重，并关闭深浅分设。外观主题、减少动态效果和高级区域展开状态也会回到默认。"}
      detail={<span>只影响本机外观偏好，不会修改对话、任务或工作区内容。当前更改会实时保存，确认后不提供撤销。</span>}
      confirmLabel="恢复全部默认"
      onCancel={() => setConfirmResetAll(false)}
      onConfirm={() => {
        setConfirmResetAll(false);
        setAppearance(DEFAULT_APPEARANCE_SETTINGS);
      }}
    />}
  </>;
}
