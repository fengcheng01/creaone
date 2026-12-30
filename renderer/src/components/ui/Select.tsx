import {
  Children, Fragment, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useAnimatedPresence } from "../../hooks/useAnimatedPresence";

type SelectValue = string | number | boolean | null | undefined;

interface SelectOptionProps<T extends SelectValue = string> {
  value?: T;
  disabled?: boolean;
  hidden?: boolean;
  children?: ReactNode;
}

interface SelectGroupProps {
  label?: ReactNode;
  children?: ReactNode;
}

interface ParsedOption {
  value: SelectValue;
  label: string;
  disabled: boolean;
  hidden: boolean;
  group: string;
}

interface SelectProps<T extends SelectValue = string> {
  value?: T;
  defaultValue?: T;
  onChange?: (event: {
    target: { value: T };
    currentTarget: { value: T };
  }) => void;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  id?: string;
  title?: string;
  name?: string;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling";
  children?: ReactNode;
}

interface MenuPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  placement: "top" | "bottom";
}

const menuMargin = 8;
const menuGap = 6;
const menuMaxHeight = 320;

function SelectOption<T extends SelectValue = string>(_props: SelectOptionProps<T>): null {
  return null;
}

function SelectGroup(_props: SelectGroupProps): null {
  return null;
}

function textContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (!isValidElement(node)) return "";
  const props = node.props as { children?: ReactNode };
  return textContent(props.children);
}

function collectOptions(node: ReactNode, group = "", options: ParsedOption[] = []): ParsedOption[] {
  Children.forEach(node, child => {
    if (!isValidElement(child)) return;
    if ((child.type as unknown) === SelectOption) {
      const props = child.props as SelectOptionProps;
      const label = textContent(props.children).replace(/\s+/gu, " ").trim();
      options.push({
        value: props.value === undefined ? label : props.value,
        label,
        disabled: Boolean(props.disabled),
        hidden: Boolean(props.hidden),
        group,
      });
      return;
    }
    if ((child.type as unknown) === SelectGroup) {
      const props = child.props as SelectGroupProps;
      collectOptions(props.children, textContent(props.label).trim(), options);
      return;
    }
    if (child.type === Fragment) {
      collectOptions((child.props as { children?: ReactNode }).children, group, options);
    }
  });
  return options;
}

function sameValue(left: SelectValue, right: SelectValue) {
  if (left === right) return true;
  if (left === null || left === undefined || right === null || right === undefined) return false;
  return String(left) === String(right);
}

export const Select = Object.assign(function SelectComponent<T extends SelectValue = string>({
  value,
  defaultValue,
  onChange,
  disabled = false,
  className = "",
  style,
  id,
  title,
  placeholder = "请选择",
  searchable,
  searchPlaceholder = "搜索选项",
  children,
  ...aria
}: SelectProps<T>) {
  const generatedId = useId().replace(/:/gu, "");
  const triggerId = id ?? `creaone-select-${generatedId}`;
  const listboxId = `${triggerId}-listbox`;
  const [internalValue, setInternalValue] = useState<T | undefined>(defaultValue);
  const currentValue = value === undefined ? internalValue : value;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const menuPresence = useAnimatedPresence(open, 115);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<MenuPosition>({
    left: menuMargin, top: menuMargin, width: 0, maxHeight: menuMaxHeight, placement: "bottom",
  });
  const options = useMemo(() => collectOptions(children).filter(option => !option.hidden), [children]);
  const useSearch = searchable ?? options.length > 8;
  const normalizedQuery = useSearch ? query.trim().toLocaleLowerCase() : "";
  const filtered = useMemo(() => normalizedQuery
    ? options.filter(option => option.label.toLocaleLowerCase().includes(normalizedQuery) ||
      String(option.value).toLocaleLowerCase().includes(normalizedQuery))
    : options, [normalizedQuery, options]);
  const selectableIndexes = useMemo(
    () => filtered.map((option, index) => option.disabled ? -1 : index).filter(index => index >= 0),
    [filtered],
  );
  const selected = options.find(option => sameValue(option.value, currentValue));
  const [activeIndex, setActiveIndex] = useState(-1);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const desiredHeight = Math.min(menuMaxHeight, 44 + Math.max(1, filtered.length) * 34 + 12);
    const spaceBelow = viewportHeight - rect.bottom - menuGap - menuMargin;
    const spaceAbove = rect.top - menuGap - menuMargin;
    const placement = spaceBelow < desiredHeight && spaceAbove > spaceBelow ? "top" : "bottom";
    const top = placement === "top"
      ? Math.min(rect.top - menuGap, viewportHeight - menuMargin)
      : Math.max(rect.bottom + menuGap, menuMargin);
    const available = Math.max(120, placement === "top"
      ? top - menuMargin
      : viewportHeight - top - menuMargin);
    const width = Math.min(Math.max(rect.width, 180), viewportWidth - menuMargin * 2);
    const left = Math.max(menuMargin, Math.min(rect.left, viewportWidth - width - menuMargin));
    const maxHeight = Math.min(menuMaxHeight, available);
    setPosition({
      left,
      top,
      width,
      maxHeight,
      placement,
    });
  }, [filtered.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, query, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
      setQuery("");
    };
    const onViewportChange = () => updatePosition();
    document.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    window.visualViewport?.addEventListener("resize", onViewportChange);
    window.visualViewport?.addEventListener("scroll", onViewportChange);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onViewportChange);
    if (triggerRef.current) observer?.observe(triggerRef.current);
    observer?.observe(document.documentElement);
    const frame = requestAnimationFrame(onViewportChange);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      window.visualViewport?.removeEventListener("resize", onViewportChange);
      window.visualViewport?.removeEventListener("scroll", onViewportChange);
      observer?.disconnect();
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(selectableIndexes[0] ?? -1);
    const focusTarget = useSearch ? searchRef.current : listboxRef.current;
    requestAnimationFrame(() => focusTarget?.focus({ preventScroll: true }));
  }, [open, useSearch]);

  useEffect(() => {
    if (activeIndex < 0) return;
    document.getElementById(`${listboxId}-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, listboxId]);

  useEffect(() => {
    if (!open || selectableIndexes.includes(activeIndex)) return;
    setActiveIndex(selectableIndexes[0] ?? -1);
  }, [activeIndex, open, normalizedQuery, selectableIndexes]);

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const choose = (option: ParsedOption | undefined, restoreFocus = true) => {
    if (!option || option.disabled) return;
    if (value === undefined) setInternalValue(option.value as T);
    onChange?.({ target: { value: option.value as T }, currentTarget: { value: option.value as T } });
    close(restoreFocus);
  };

  const move = (direction: 1 | -1) => {
    if (!selectableIndexes.length) return;
    const currentPosition = selectableIndexes.indexOf(activeIndex);
    const nextPosition = currentPosition < 0
      ? direction > 0 ? 0 : selectableIndexes.length - 1
      : (currentPosition + direction + selectableIndexes.length) % selectableIndexes.length;
    setActiveIndex(selectableIndexes[nextPosition]);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (disabled) return;
    if (event.key === "Tab") {
      if (open) {
        event.preventDefault();
        close(true);
      }
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      move(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      if (!open || !selectableIndexes.length) return;
      event.preventDefault();
      setActiveIndex(event.key === "Home" ? selectableIndexes[0] : selectableIndexes.at(-1)!);
      return;
    }
    const typingInSearch = event.target instanceof HTMLInputElement && event.target.type === "search";
    if ((event.key === "Enter" || event.key === " ") && open) {
      if (event.key === " " && typingInSearch) return;
      event.preventDefault();
      choose(filtered[activeIndex]);
    } else if (event.key === "Enter" && !open) {
      event.preventDefault();
      setOpen(true);
    }
  };

  const toggle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (disabled) return;
    event.preventDefault();
    if (open) close(false);
    else setOpen(true);
  };

  const groups: Array<{ label: string; options: Array<{ option: ParsedOption; index: number }> }> = [];
  filtered.forEach((option, index) => {
    const last = groups.at(-1);
    if (!last || last.label !== option.group) groups.push({ label: option.group, options: [{ option, index }] });
    else last.options.push({ option, index });
  });

  const menuStyle: CSSProperties = {
    left: position.left,
    top: position.top,
    width: position.width,
    maxHeight: position.maxHeight,
    transform: position.placement === "top" ? "translateY(-100%)" : undefined,
  };
  const label = selected?.label || (currentValue === null || currentValue === undefined || currentValue === ""
    ? placeholder
    : String(currentValue));
  const portalHost = menuPresence.mounted && triggerRef.current
    ? triggerRef.current.closest('dialog[open], [role="dialog"][aria-modal="true"]') ?? document.body
    : document.body;

  return <>
    <button
      {...aria}
      ref={triggerRef}
      id={triggerId}
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={open ? listboxId : undefined}
      className={"crea-select-trigger " + className}
      style={style}
      disabled={disabled}
      title={title ?? label}
      onClick={toggle}
      onKeyDown={onKeyDown}
    >
      <span className="crea-select-value">{label}</span>
      <span className="crea-select-caret" aria-hidden="true" />
    </button>
    {menuPresence.mounted && createPortal(
      <div
        ref={menuRef}
        className={"crea-select-menu is-" + position.placement}
        data-state={menuPresence.state}
        style={menuStyle}
        onKeyDown={onKeyDown}
      >
        {useSearch && <div className="crea-select-search">
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            aria-controls={listboxId}
            aria-activedescendant={activeIndex >= 0 ? `${listboxId}-option-${activeIndex}` : undefined}
            onChange={event => { setQuery(event.target.value); setActiveIndex(-1); }}
          />
        </div>}
        <div
          ref={listboxRef}
          id={listboxId}
          role="listbox"
          tabIndex={-1}
          aria-label={aria["aria-label"] ?? aria["aria-labelledby"]}
          aria-activedescendant={activeIndex >= 0 ? `${listboxId}-option-${activeIndex}` : undefined}
        >
          {groups.map(group => <div key={group.label || "ungrouped"} role={group.label ? "group" : undefined}
            aria-label={group.label || undefined}>
            {group.label && <div className="crea-select-group-label" aria-hidden="true">{group.label}</div>}
            {group.options.map(({ option, index }) => <div
              key={String(option.value) + "-" + index}
              id={`${listboxId}-option-${index}`}
              role="option"
              aria-selected={sameValue(option.value, currentValue)}
              aria-disabled={option.disabled || undefined}
              className={"crea-select-option" +
                (sameValue(option.value, currentValue) ? " is-selected" : "") +
                (index === activeIndex ? " is-active" : "") +
                (option.disabled ? " is-disabled" : "")}
              onPointerMove={() => { if (!option.disabled) setActiveIndex(index); }}
              onPointerDown={event => event.preventDefault()}
              onClick={() => choose(option)}
            >
              <span>{option.label}</span>
              {sameValue(option.value, currentValue) && <span className="crea-select-check" aria-hidden="true">✓</span>}
            </div>)}
          </div>)}
          {!filtered.length && <div className="crea-select-empty">没有匹配选项</div>}
        </div>
      </div>,
      portalHost,
    )}
  </>;
}, {
  Option: SelectOption,
  Group: SelectGroup,
});
