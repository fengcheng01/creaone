import {
  COMPUTER_USE_LIMITS,
  type DesktopCompleteness, type DesktopElementInfo, type DesktopElementSelector, type DesktopObservation,
  type DesktopObservationDelta, type DesktopRedaction, type DesktopTruncatedReason, type DesktopWindowIdentity,
} from '../../../common/computer-use.ts';
import type { WireElement, WireObserveResult } from './protocol.ts';

/**
 * 观察构建：把 helper 返回的控件列表整理成带短 ID 的紧凑观察。
 * 短 ID 只在当前绑定与观察内有效；定位依据是从窗口根开始的路径，派发前由 helper 重新解析。
 */
export type PathKey = string;

export function pathKey(path: readonly number[]): PathKey {
  return path.join('/');
}

export function parentKeyOf(key: PathKey): PathKey | null {
  const index = key.lastIndexOf('/');
  return index < 0 ? null : key.slice(0, index);
}

export interface BuiltElement {
  key: PathKey;
  parentKey: PathKey | null;
  wire: WireElement;
  info: DesktopElementInfo;
}

export interface BuiltObservation {
  elements: Map<PathKey, BuiltElement>;
  order: PathKey[];
  completeness: DesktopCompleteness;
  truncatedReason: DesktopTruncatedReason | undefined;
  redactions: DesktopRedaction[];
  capturedAt: string;
  dataVersion: string | null;
}

/** 同一绑定内按路径稳定分配短 ID：delta 观察里未变化的控件保持同一个 ID。 */
export class ElementIdAllocator {
  private readonly ids = new Map<PathKey, string>();
  private next = 1;

  assign(key: PathKey): string {
    let id = this.ids.get(key);
    if (!id) {
      id = 'e' + (this.next++).toString(36);
      this.ids.set(key, id);
    }
    return id;
  }

  /** 完整观察替换基准后丢弃不再存在的键，避免长会话里无限增长。 */
  retain(keys: ReadonlySet<PathKey>): void {
    for (const key of this.ids.keys()) if (!keys.has(key)) this.ids.delete(key);
  }

  reset(): void {
    this.ids.clear();
    this.next = 1;
  }
}

/** 这些角色的值是用户输入或个人内容：默认不返回，显式 includeValues 才读取。 */
const fieldValueRoles: ReadonlySet<string> = new Set([
  'text_field', 'textarea', 'search_field', 'combobox', 'popup_button', 'slider', 'spinner', 'date_field', 'stepper',
]);
/** 没有名称、没有动作的纯布局容器不进入观察；有保留子控件的容器留下以维持归属。 */
const layoutRoles: ReadonlySet<string> = new Set(['group', 'layout_area', 'generic', 'unknown', 'window', 'splitter']);

const maxNodes = COMPUTER_USE_LIMITS.observation.maxNodes;
const maxDepth = COMPUTER_USE_LIMITS.observation.maxDepth;
const maxStringChars = COMPUTER_USE_LIMITS.observation.maxStringChars;
const maxBytes = COMPUTER_USE_LIMITS.observation.maxBytes;
/** 超过这个长度的文本按长文本处理，只保留截断后的开头。 */
const longTextChars = 1024;

function clip(text: string | undefined, max = maxStringChars): { value?: string; truncated: boolean } {
  if (text === undefined) return { truncated: false };
  const characters = Array.from(text);
  if (characters.length <= max) return { value: text, truncated: false };
  return { value: characters.slice(0, max).join(''), truncated: true };
}

function secureElement(element: WireElement): boolean {
  return element.secure === true || element.role === 'secure_text_field';
}

/**
 * 值策略：敏感控件在源头就不回传值；输入类字段默认只给标签；其余显示文本按长度上限截断。
 * 返回 redacted 表示该控件的值被策略排除。
 */
function elementValue(element: WireElement, includeValues: boolean): {
  value?: string; truncated?: boolean; redacted?: DesktopRedaction;
} {
  if (secureElement(element)) return { redacted: 'secure_value' };
  if (element.redacted === 'sensitive_value' || element.redacted === 'secure_value') return { redacted: element.redacted };
  if (element.value === undefined) return {};
  if (fieldValueRoles.has(element.role) && !includeValues) return { redacted: 'field_value' };
  const { value, truncated } = clip(element.value);
  const longText = Array.from(element.value).length > longTextChars;
  const redacted: DesktopRedaction | undefined = longText ? 'long_text' : element.redacted;
  return { value, truncated, ...(redacted ? { redacted } : {}) };
}

/** 由线元素生成对外控件信息；应用值策略与长度上限。 */
export function toInfo(wire: WireElement, elementId: string, parentId: string | undefined, includeValues: boolean): DesktopElementInfo {
  const name = clip(wire.name);
  const value = elementValue(wire, includeValues);
  return {
    elementId,
    role: wire.role,
    ...(name.value !== undefined ? { name: name.value } : {}),
    ...(value.value !== undefined ? { value: value.value } : {}),
    ...(parentId ? { parentId } : {}),
    depth: wire.path.length,
    // 敏感控件不声明任何可执行动作：值与写入都在源头排除，派发前宿主还会再拒绝一次。
    actions: secureElement(wire) ? [] : wire.actions,
    enabled: wire.enabled,
    ...(wire.checked ? { checked: wire.checked } : {}),
    ...(wire.offscreen ? { offscreen: true } : {}),
    ...(wire.box ? { box: wire.box } : {}),
    ...(value.redacted || wire.redacted ? { redacted: value.redacted ?? wire.redacted } : {}),
    ...(name.truncated || value.truncated ? { truncated: true } : {}),
  };
}

interface RawNode {
  key: PathKey;
  parentKey: PathKey | null;
  wire: WireElement;
  keep: boolean;
}

export interface BuildObservationInput {
  wire: WireObserveResult;
  allocator: ElementIdAllocator;
  includeValues: boolean;
  observationId: string;
  revision: number;
  mode: 'full' | 'delta';
  windowBindingId: string;
  driverGeneration: number;
  grantEpoch: number;
  target: Pick<DesktopWindowIdentity, 'appName' | 'title' | 'appId' | 'pid' | 'nativeWindowId' | 'windowEpoch'>;
  /** 覆盖采集时间；缺省使用 helper 返回的时间。 */
  capturedAt?: string;
}

export function buildObservation(input: BuildObservationInput): { built: BuiltObservation; observation: DesktopObservation } {
  const { wire, allocator, includeValues } = input;
  const nodes = new Map<PathKey, RawNode>();
  let truncatedReason: DesktopTruncatedReason | undefined = wire.truncatedReason ?? undefined;
  wire.elements.forEach(element => {
    if (nodes.size >= maxNodes * 4) { truncatedReason ??= 'node_limit'; return; }
    if (element.path.length > maxDepth) { truncatedReason ??= 'depth_limit'; return; }
    const key = pathKey(element.path);
    if (nodes.has(key)) return;
    nodes.set(key, { key, parentKey: parentKeyOf(key), wire: element, keep: false });
  });
  // 自底向上判断：空的布局容器丢弃，带保留子控件的容器保留。
  const keptChildren = new Map<PathKey, number>();
  const byDepth = [...nodes.values()].sort((left, right) => right.wire.path.length - left.wire.path.length);
  for (const node of byDepth) {
    const { role, name, value, actions, identifier } = node.wire;
    const droppable = layoutRoles.has(role) && !name && value === undefined && actions.length === 0 && !identifier &&
      !secureElement(node.wire) && (keptChildren.get(node.key) ?? 0) === 0;
    node.keep = !droppable;
    if (node.keep && node.parentKey) keptChildren.set(node.parentKey, (keptChildren.get(node.parentKey) ?? 0) + 1);
  }
  const elements = new Map<PathKey, BuiltElement>();
  const order: PathKey[] = [];
  const redactions = new Set<DesktopRedaction>(wire.redactions);
  let bytes = 0;
  for (const node of nodes.values()) {
    if (!node.keep) continue;
    if (order.length >= maxNodes) { truncatedReason ??= 'node_limit'; break; }
    const elementId = allocator.assign(node.key);
    const parentId = node.parentKey ? elements.get(node.parentKey)?.info.elementId : undefined;
    const info = toInfo(node.wire, elementId, parentId, includeValues);
    const size = JSON.stringify(info).length;
    if (bytes + size > maxBytes) { truncatedReason ??= 'byte_limit'; break; }
    bytes += size;
    if (info.redacted) redactions.add(info.redacted);
    elements.set(node.key, { key: node.key, parentKey: node.parentKey, wire: node.wire, info });
    order.push(node.key);
  }
  allocator.retain(new Set(order));
  const completeness: DesktopCompleteness = truncatedReason ? 'partial' : wire.completeness;
  const capturedAt = input.capturedAt ?? wire.capturedAt;
  const redactionList = [...redactions];
  const built: BuiltObservation = {
    elements, order, completeness, truncatedReason, redactions: redactionList, capturedAt, dataVersion: wire.dataVersion,
  };
  const observation: DesktopObservation = {
    observationId: input.observationId,
    capturedAt,
    revision: input.revision,
    windowBindingId: input.windowBindingId,
    driverGeneration: input.driverGeneration,
    grantEpoch: input.grantEpoch,
    target: input.target,
    elements: order.map(key => elements.get(key)!.info),
    completeness,
    ...(truncatedReason ? { truncatedReason } : {}),
    redactions: redactionList,
    mode: input.mode,
  };
  return { built, observation };
}

const comparedFields = ['role', 'name', 'value', 'enabled', 'checked', 'actions', 'redacted', 'offscreen', 'truncated', 'box', 'parentId'] as const;

function changedFields(before: DesktopElementInfo, after: DesktopElementInfo): Omit<DesktopObservationDelta['changed'][number], 'elementId'> | null {
  const changed: Record<string, unknown> = {};
  for (const field of comparedFields) {
    const left = before[field];
    const right = after[field];
    if (JSON.stringify(left) === JSON.stringify(right)) continue;
    changed[field] = right ?? (field === 'offscreen' || field === 'truncated' ? false : null);
  }
  return Object.keys(changed).length ? changed : null;
}

/** 差量超过这个比例时不把差量当完整快照，改为返回完整观察。 */
const maxDeltaRatio = 0.6;

export interface DeltaResult {
  delta: Omit<DesktopObservationDelta, 'baseObservationId' | 'baseRevision'>;
  unreliable: boolean;
}

/**
 * 比较两次观察：返回新增、移除与状态变化。
 * 对 Chromium/Edge 等复杂窗口（常规命中 node_limit/depth_limit 为 partial），仅在截断原因、可见路径及标识一致
 * 且变化比例未超阈值，仍返回可靠增量 delta，避免反复推回整棵控件树；其他截断或前后不一致仍回退 full。
 */
export function computeDelta(base: BuiltObservation, next: BuiltObservation): DeltaResult {
  const consistentLimitTruncation =
    base.completeness === 'partial' &&
    next.completeness === 'partial' &&
    base.truncatedReason === next.truncatedReason &&
    base.order.length > 0 && base.order.length === next.order.length &&
    base.order.every((key, index) => key === next.order[index] &&
      base.elements.get(key)?.wire.identifier === next.elements.get(key)?.wire.identifier) &&
    (base.truncatedReason === 'node_limit' || base.truncatedReason === 'depth_limit');
  const hardTruncated = !consistentLimitTruncation && (base.completeness !== 'complete' || next.completeness !== 'complete');
  const added: DesktopElementInfo[] = [];
  const removed: string[] = [];
  const changed: DesktopObservationDelta['changed'] = [];
  for (const key of next.order) {
    const element = next.elements.get(key)!;
    const previous = base.elements.get(key);
    if (!previous) added.push(element.info);
    else {
      const fields = changedFields(previous.info, element.info);
      if (fields) changed.push({ elementId: element.info.elementId, ...fields });
    }
  }
  for (const key of base.order) if (!next.elements.has(key)) removed.push(base.elements.get(key)!.info.elementId);
  const changedCount = added.length + removed.length + changed.length;
  const ratio = changedCount / Math.max(1, base.order.length);
  const unreliable = hardTruncated || ratio > maxDeltaRatio;
  return {
    delta: { added, removed, changed, unreliable },
    unreliable,
  };
}

/** 当前观察内的语义匹配；不做 OCR、不猜测坐标。 */
export function findElements(
  elements: readonly DesktopElementInfo[], selector: DesktopElementSelector,
): DesktopElementInfo[] {
  const needle = selector.nameContains?.toLocaleLowerCase();
  return elements.filter(element =>
    (selector.elementId === undefined || element.elementId === selector.elementId) &&
    (selector.role === undefined || element.role === selector.role) &&
    (selector.name === undefined || element.name === selector.name) &&
    (selector.value === undefined || element.value === selector.value) &&
    (needle === undefined || (element.name ?? '').toLocaleLowerCase().includes(needle)));
}

export function emptyBuilt(capturedAt = new Date().toISOString()): BuiltObservation {
  return {
    elements: new Map(), order: [], completeness: 'unknown', truncatedReason: undefined, redactions: [],
    capturedAt, dataVersion: null,
  };
}
