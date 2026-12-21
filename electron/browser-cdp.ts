import type { WebContents } from 'electron';
import { isHttpUrl } from '../src/shared/contract.ts';
import type {
  BrowserAction, BrowserElementInfo, BrowserFormField, BrowserFormFieldReceipt, BrowserPageContent,
  BrowserPageHeading, BrowserPageLink, BrowserPageMatch, BrowserPageRedaction,
} from '../src/shared/contract.ts';
import { ApiError } from '../src/shared/errors.ts';

type AxNode = {
  nodeId?: string;
  backendDOMNodeId?: number;
  parentId?: string;
  childIds?: string[];
  ignored: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
};
type DomNode = { localName: string; attributes?: string[] };
export type BrowserTarget = { nodeId: number; element: BrowserElementInfo };
export type SendCommand = <T>(method: string, params?: object) => Promise<T>;
type Box = NonNullable<BrowserElementInfo['box']>;
type Viewport = { clientWidth: number; clientHeight: number; pageX?: number; pageY?: number };
type Size = { width?: number; height?: number };
type LayoutMetrics = {
  cssVisualViewport: Viewport;
  visualViewport?: Viewport;
  cssLayoutViewport?: Viewport;
  layoutViewport?: Viewport;
  cssContentSize?: Size;
  contentSize?: Size;
};

/** 计算 DOMSnapshot 文档设备像素相对 CSS 像素的缩放比（优先使用浮点 visualViewport 避免缩放取整误差）。 */
function snapshotDeviceScale(metrics: LayoutMetrics): number {
  const pairs: Array<[number | undefined, number | undefined]> = [
    [metrics.visualViewport?.clientWidth, metrics.cssVisualViewport?.clientWidth],
    [metrics.visualViewport?.clientHeight, metrics.cssVisualViewport?.clientHeight],
    [metrics.layoutViewport?.clientWidth, metrics.cssLayoutViewport?.clientWidth],
    [metrics.layoutViewport?.clientHeight, metrics.cssLayoutViewport?.clientHeight],
    [metrics.contentSize?.width, metrics.cssContentSize?.width],
    [metrics.contentSize?.height, metrics.cssContentSize?.height],
  ];
  for (const [device, css] of pairs) {
    if (typeof device === 'number' && Number.isFinite(device) && device > 0 &&
      typeof css === 'number' && Number.isFinite(css) && css > 0) {
      return device / css;
    }
  }
  return 1;
}

/** 将 DOMSnapshot 的设备像素文档坐标统一换算为当前视口的 CSS 像素坐标。 */
function snapshotBoxInViewport(absolute: Box, metrics: LayoutMetrics): Box {
  const scale = snapshotDeviceScale(metrics);
  return {
    x: absolute.x / scale - (metrics.cssVisualViewport.pageX ?? 0),
    y: absolute.y / scale - (metrics.cssVisualViewport.pageY ?? 0),
    width: absolute.width / scale,
    height: absolute.height / scale,
  };
}

const interactive = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox',
  'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem']);
const controlLabels: Record<string, string> = {
  button: '按钮', checkbox: '复选框', radio: '单选框', switch: '开关', tab: '标签页', menuitem: '菜单项',
  option: '选项', textbox: '输入框', searchbox: '搜索框', combobox: '下拉框', spinbutton: '数字输入框', slider: '滑块',
};
const semanticContentRoles = new Set(['heading', 'link', ...Object.keys(controlLabels)]);
const pageCaptureChars = 200_000;
const viewportCaptureChars = 4_000;
const pageMatchLimit = 20;
const pageMatchContextChars = 60;
const keys: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ' ': 32,
};

export function urlChallenge(url: string) {
  if (!url) return null;
  const page = new URL(url);
  const path = page.pathname.toLowerCase();
  if (/(?:^|[/_-])(?:captcha|recaptcha|hcaptcha|turnstile)(?:[/_.-]|$)/u.test(path)) return '页面需要人工完成验证码';
  if (/(?:^|[/_-])(?:2fa|mfa|otp|totp|two-factor)(?:[/_.-]|$)/u.test(path)) return '页面需要人工完成双重认证';
  if (/(?:^|[/_-])(?:log-in|login|sign-in|signin)(?:[/_.-]|$)/u.test(path)) return '页面需要人工登录';
  return null;
}

export async function detectChallenge(send: SendCommand, url: string) {
  const fromUrl = urlChallenge(url);
  if (fromUrl) return fromUrl;
  const { root } = await send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 });
  const matches = async (selector: string) => (await send<{ nodeId: number }>('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId !== 0;
  const [password, code, captcha] = await Promise.all([
    matches('input[type="password" i]:not([hidden])'),
    matches('input[autocomplete="one-time-code" i]:not([hidden])'),
    matches('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="challenges.cloudflare.com" i], iframe[title*="captcha" i]'),
  ]);
  return code ? '页面需要人工完成双重认证' : captcha ? '页面需要人工完成验证码' : password ? '页面需要人工登录' : null;
}

async function bounds(send: SendCommand, backendNodeId: number) {
  const { model: { border } } = await send<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId });
  const xs = [border[0], border[2], border[4], border[6]];
  const ys = [border[1], border[3], border[5], border[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

async function mapInBatches<T, R>(items: T[], size: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += size) {
    results.push(...await Promise.all(items.slice(index, index + size).map((item, offset) => run(item, index + offset))));
  }
  return results;
}

function inViewport(box: Box | undefined, viewport: Viewport) {
  return Boolean(box && box.width > 0 && box.height > 0 &&
    box.x < viewport.clientWidth && box.x + box.width > 0 &&
    box.y < viewport.clientHeight && box.y + box.height > 0);
}

async function snapshotLayoutData(send: SendCommand) {
  try {
    const { documents = [], strings = [] } = await send<{
      strings?: string[];
      documents?: {
        nodes?: { backendNodeId?: number[]; nodeName?: number[] };
        layout?: { nodeIndex?: number[]; bounds?: number[][] };
      }[];
    }>('DOMSnapshot.captureSnapshot', { computedStyles: [] });
    const boxes = new Map<number, Box>();
    const tags = new Map<number, string>();
    for (const document of documents) {
      const backendNodeIds = document.nodes?.backendNodeId ?? [];
      const nodeNames = document.nodes?.nodeName;
      if (nodeNames && strings.length) {
        const limit = Math.min(backendNodeIds.length, nodeNames.length);
        for (let index = 0; index < limit; index++) {
          const backendNodeId = backendNodeIds[index];
          const rawName = strings[nodeNames[index]];
          if (!backendNodeId || typeof rawName !== 'string') continue;
          const tag = rawName.toLowerCase();
          if (/^[a-z][a-z0-9-]*$/u.test(tag)) tags.set(backendNodeId, tag);
        }
      }
      const nodeIndexes = document.layout?.nodeIndex ?? [];
      const boundsList = document.layout?.bounds ?? [];
      for (let index = 0; index < nodeIndexes.length; index++) {
        const backendNodeId = backendNodeIds[nodeIndexes[index]];
        const [x, y, width, height] = boundsList[index] ?? [];
        if (!backendNodeId || ![x, y, width, height].every(Number.isFinite)) continue;
        boxes.set(backendNodeId, { x, y, width, height });
      }
    }
    return { boxes, tags };
  } catch {
    return undefined;
  }
}

export async function collectTargets(send: SendCommand, observationId: string) {
  const { nodes } = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree');
  const candidates = nodes.filter(node => !node.ignored && node.backendDOMNodeId && interactive.has(node.role?.value ?? ''));
  const [metrics, snapshotData] = await Promise.all([
    send<LayoutMetrics>('Page.getLayoutMetrics').catch(() => undefined),
    snapshotLayoutData(send),
  ]);
  const layoutBoxes = snapshotData?.boxes;
  const snapshotTags = snapshotData?.tags;
  const measured = metrics && layoutBoxes
    ? candidates.map(ax => {
      const backendNodeId = ax.backendDOMNodeId!;
      const absolute = layoutBoxes.get(backendNodeId);
      const box = absolute ? snapshotBoxInViewport(absolute, metrics) : undefined;
      return { ax, backendNodeId, box, visible: inViewport(box, metrics.cssVisualViewport) };
    })
    : metrics
      ? await mapInBatches(candidates, 24, async ax => {
      const backendNodeId = ax.backendDOMNodeId!;
      const box = await bounds(send, backendNodeId).catch(() => undefined);
      return { ax, backendNodeId, box, visible: inViewport(box, metrics.cssVisualViewport) };
    })
      : candidates.map(ax => ({ ax, backendNodeId: ax.backendDOMNodeId!, box: undefined, visible: false }));
  const ordered = [...measured.filter(item => item.visible), ...measured.filter(item => !item.visible)].slice(0, 150);
  const items = await mapInBatches(ordered, 24, async ({ ax, backendNodeId, box }, index) => {
    try {
      const cachedTag = snapshotTags?.get(backendNodeId);
      const [localName, finalBox] = await Promise.all([
        cachedTag !== undefined
          ? Promise.resolve(cachedTag)
          : send<{ node: DomNode }>('DOM.describeNode', { backendNodeId }).then(({ node }) => node.localName),
        box ? Promise.resolve(box) : bounds(send, backendNodeId).catch(() => undefined),
      ]);
      const targetId = observationId + ':' + (index + 1);
      const element: BrowserElementInfo = { targetId, role: ax.role!.value!, name: (ax.name?.value ?? '').slice(0, 256), tag: localName };
      if (ax.properties?.some(property => property.name === 'disabled' && property.value.value === true)) element.disabled = true;
      if (finalBox) element.box = finalBox;
      return { nodeId: backendNodeId, element };
    } catch {
      return undefined;
    }
  });
  const targets = new Map<string, BrowserTarget>();
  for (const target of items) if (target) targets.set(target.element.targetId, target);
  return targets;
}

export async function captureScreenshot(send: SendCommand) {
  for (const quality of [86, 64, 44]) {
    const { data } = await send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality, captureBeyondViewport: false });
    if (data.length <= 1_500_000) return 'data:image/jpeg;base64,' + data;
  }
  throw new ApiError(50001, '工作浏览器页面截图过大，请缩小窗口后重试');
}

function attribute(node: DomNode, name: string) {
  const items = node.attributes ?? [];
  const index = items.findIndex((value, position) => position % 2 === 0 && value === name);
  return index < 0 ? undefined : items[index + 1];
}

function normalizePageText(value: unknown) {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value)
    ? String(value) : typeof value === 'boolean' ? String(value) : '';
  return text.replace(/\u00a0/gu, ' ').replace(/\r\n?/gu, '\n')
    .split('\n').map(line => line.replace(/[ \t\f\v]+/gu, ' ').trim()).filter(Boolean).join('\n');
}

function codePointLength(value: string) {
  return Array.from(value).length;
}

function joinLimitedLines(lines: string[], limit: number) {
  let output = '';
  let used = 0;
  for (const line of lines) {
    const separator = output ? 1 : 0;
    const remaining = limit - used - separator;
    if (remaining <= 0) break;
    const points = Array.from(line);
    const piece = points.length <= remaining ? line : points.slice(0, remaining).join('');
    output += (output ? '\n' : '') + piece;
    used += separator + Math.min(points.length, remaining);
    if (points.length > remaining) break;
  }
  return output;
}

function clampPageRead(value: number | undefined, fallback: number, minimum: number, maximum: number) {
  return Math.max(minimum, Math.min(maximum, Math.trunc(value ?? fallback)));
}

type ContentBlock = {
  kind: 'text' | 'heading' | 'link' | 'control';
  text: string;
  role: string;
  backendNodeId?: number;
  order: number;
  level: number | null;
};

export type CollectedPageSnapshot = {
  url: string;
  title: string;
  text: string;
  viewportText: string;
  viewportOffset: number | null;
  anchors: { offset: number; backendNodeId: number }[];
  capturedAt: string;
  includesValues: boolean;
  redactions: BrowserPageRedaction[];
  totalChars: number;
  sourceTruncated: boolean;
  headings: BrowserPageHeading[];
  links: BrowserPageLink[];
};

function controlStates(node: AxNode) {
  const property = (name: string) => node.properties?.find(item => item.name === name)?.value.value;
  const states: string[] = [];
  if (property('disabled') === true) states.push('禁用');
  if (property('required') === true) states.push('必填');
  if (property('readonly') === true || property('readOnly') === true) states.push('只读');
  if (property('selected') === true) states.push('已选中');
  for (const [name, labels] of [
    ['checked', ['已勾选', '未勾选', '部分勾选']],
    ['pressed', ['已按下', '未按下', '部分按下']],
    ['expanded', ['已展开', '已折叠', '']],
  ] as const) {
    const state = property(name);
    const label = state === true || state === 'true' ? labels[0]
      : state === false || state === 'false' ? labels[1]
        : state === 'mixed' ? labels[2] : undefined;
    if (label) states.push(label);
  }
  return states;
}

function editableText(node: AxNode, parents: Map<string, AxNode>) {
  let current: AxNode | undefined = node;
  while (current) {
    const editable = current.properties?.find(item => item.name === 'editable')?.value.value;
    if (editable === true || (typeof editable === 'string' && editable && editable !== 'false')) return true;
    current = current.parentId ? parents.get(current.parentId) : undefined;
  }
  return false;
}

function pageRedactions(nodes: AxNode[], parents: Map<string, AxNode>): BrowserPageRedaction[] {
  let formValues = false;
  let editableContent = false;
  for (const node of nodes) {
    if (node.ignored) continue;
    const role = node.role?.value ?? '';
    if (Object.hasOwn(controlLabels, role)) {
      if (normalizePageText(node.value?.value)) formValues = true;
      continue;
    }
    if (!editableContent && editableText(node, parents) &&
      (normalizePageText(node.name?.value) || normalizePageText(node.value?.value))) {
      editableContent = true;
    }
  }
  return [
    ...(formValues ? ['formValues' as const] : []),
    ...(editableContent ? ['editableText' as const] : []),
  ];
}

function contentBlock(node: AxNode, order: number, parents: Map<string, AxNode>, includeValues: boolean): ContentBlock | undefined {
  if (node.ignored) return undefined;
  const role = node.role?.value ?? '';
  const name = normalizePageText(node.name?.value);
  const value = includeValues ? normalizePageText(node.value?.value) : '';
  if (!includeValues && editableText(node, parents) && !Object.hasOwn(controlLabels, role)) return undefined;
  if (role === 'StaticText') {
    if (!name) return undefined;
    let parentId = node.parentId;
    while (parentId) {
      const parent = parents.get(parentId);
      if (!parent) break;
      const parentRole = parent.role?.value ?? '';
      if (semanticContentRoles.has(parentRole) &&
        (normalizePageText(parent.name?.value) || normalizePageText(parent.value?.value))) return undefined;
      parentId = parent.parentId;
    }
    return { kind: 'text', text: name, role, backendNodeId: node.backendDOMNodeId, order, level: null };
  }
  if (role === 'heading') {
    if (!name) return undefined;
    const rawLevel = node.properties?.find(property => property.name === 'level')?.value.value;
    const level = typeof rawLevel === 'number' && Number.isFinite(rawLevel)
      ? Math.max(1, Math.min(6, Math.trunc(rawLevel))) : null;
    return { kind: 'heading', text: name, role, backendNodeId: node.backendDOMNodeId, order, level };
  }
  if (!semanticContentRoles.has(role)) return undefined;
  if (role === 'link' && !name) return undefined;
  const label = controlLabels[role];
  const states = role === 'link' ? [] : controlStates(node);
  const stateText = states.length ? `（${states.join('，')}）` : '';
  const detail = role === 'link'
    ? `[链接] ${name}`
    : `[${label ?? role}]${name ? ' ' + name : ''}${stateText}${value && value !== name ? '：' + value : ''}`;
  return {
    kind: role === 'link' ? 'link' : 'control',
    text: detail,
    role, backendNodeId: node.backendDOMNodeId, order, level: null,
  };
}

function documentOrderedNodes(nodes: AxNode[]) {
  const byId = new Map(nodes.flatMap(node => node.nodeId ? [[node.nodeId, node] as const] : []));
  const visitedIds = new Set<string>();
  const visitedNodes = new Set<AxNode>();
  const ordered: AxNode[] = [];
  const visit = (node: AxNode) => {
    if (visitedNodes.has(node)) return;
    if (node.nodeId) {
      if (visitedIds.has(node.nodeId)) return;
      visitedIds.add(node.nodeId);
    }
    visitedNodes.add(node);
    ordered.push(node);
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) visit(child);
    }
  };
  for (const node of nodes) {
    if (!node.parentId || !byId.has(node.parentId)) visit(node);
  }
  for (const node of nodes) visit(node);
  return ordered;
}

async function resolvedHref(send: SendCommand, backendNodeId: number) {
  let objectId: string | undefined;
  try {
    const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
    objectId = object.objectId;
    if (!objectId) return undefined;
    const { result } = await send<{ result: { value?: unknown } }>('Runtime.callFunctionOn', {
      objectId, returnByValue: true,
      functionDeclaration: `function () { return typeof this.href === 'string' ? this.href : ''; }`,
    });
    return typeof result.value === 'string' && result.value ? result.value : undefined;
  } catch {
    return undefined;
  } finally {
    if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

export async function collectPageSnapshot(
  send: SendCommand,
  page: { url: string; title: string },
  options: { includeValues?: boolean } = {},
): Promise<CollectedPageSnapshot> {
  const { nodes } = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree');
  const parents = new Map(nodes.flatMap(node => node.nodeId ? [[node.nodeId, node] as const] : []));
  const includeValues = options.includeValues === true;
  const orderedNodes = documentOrderedNodes(nodes);
  const blocks = orderedNodes
    .map((node, order) => contentBlock(node, order, parents, includeValues))
    .filter((block): block is ContentBlock => Boolean(block));
  const redactions = includeValues ? [] : pageRedactions(orderedNodes, parents);
  const backendIds = [...new Set(blocks.flatMap(block => block.backendNodeId === undefined ? [] : [block.backendNodeId]))];
  const [layoutMetrics, snapshotData] = await Promise.all([
    send<LayoutMetrics>('Page.getLayoutMetrics').catch(() => undefined),
    snapshotLayoutData(send),
  ]);
  const layoutBoxes = snapshotData?.boxes;
  const metrics = layoutMetrics?.cssVisualViewport;
  const boxes = new Map<number, Box>();
  if (layoutMetrics && metrics) {
    if (layoutBoxes) {
      for (const backendNodeId of backendIds) {
        const absolute = layoutBoxes.get(backendNodeId);
        if (absolute) {
          boxes.set(backendNodeId, snapshotBoxInViewport(absolute, layoutMetrics));
        }
      }
    } else {
      const measured = await mapInBatches(backendIds, 24, async backendNodeId => ({
        backendNodeId, box: await bounds(send, backendNodeId).catch(() => undefined),
      }));
      for (const item of measured) if (item.box) boxes.set(item.backendNodeId, item.box);
    }
  }
  const visibility = (block: ContentBlock) => {
    if (!metrics) return 1;
    const box = block.backendNodeId === undefined ? undefined : boxes.get(block.backendNodeId);
    if (!box) return 1;
    return inViewport(box, metrics) ? 0 : 2;
  };
  const line = (block: ContentBlock) =>
    block.kind === 'heading' && block.level ? `${'#'.repeat(block.level)} ${block.text}` : block.text;
  const lineOffsets: number[] = [];
  let totalChars = 0;
  const lines = blocks.map((block, index) => {
    if (index) totalChars++;
    lineOffsets.push(totalChars);
    const value = line(block);
    totalChars += codePointLength(value);
    return value;
  });
  const viewportBlocks = metrics ? blocks.flatMap((block, index) =>
    visibility(block) === 0 ? [{ block, index }] : []) : [];
  const viewportLines = viewportBlocks.map(({ block }) => line(block));
  const captured = joinLimitedLines(lines, pageCaptureChars);
  const capturedChars = codePointLength(captured);
  const firstViewportOffset = viewportBlocks.length ? lineOffsets[viewportBlocks[0].index] : null;
  const anchors: CollectedPageSnapshot['anchors'] = blocks.flatMap((block, index) => {
    const offset = lineOffsets[index];
    return block.backendNodeId !== undefined && offset < capturedChars
      ? [{ offset, backendNodeId: block.backendNodeId }] : [];
  });
  const headings: BrowserPageHeading[] = [];
  const seenHeadings = new Set<string>();
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'heading') continue;
    const offset = lineOffsets[index];
    if (offset >= capturedChars) break;
    const key = `${block.level ?? ''}\0${block.text}`;
    if (seenHeadings.has(key)) continue;
    seenHeadings.add(key);
    headings.push({ text: block.text, level: block.level, offset });
    if (headings.length >= 60) break;
  }
  const links: BrowserPageLink[] = [];
  const seenLinks = new Set<string>();
  const linkEntries = blocks.flatMap((block, index) =>
    block.kind === 'link' && block.backendNodeId !== undefined ? [{ block, index }] : []).slice(0, 120);
  const described = await mapInBatches(linkEntries, 16, async ({ block }) => {
    const href = await resolvedHref(send, block.backendNodeId!);
    if (!href) return undefined;
    return isHttpUrl(href) ? { text: block.text.replace(/^\[链接\] /u, ''), url: href } : undefined;
  });
  for (const [position, link] of described.entries()) {
    if (!link) continue;
    const key = `${link.url}\0${link.text}`;
    if (seenLinks.has(key)) continue;
    seenLinks.add(key);
    const offset = lineOffsets[linkEntries[position].index];
    links.push({ ...link, offset: offset < capturedChars ? offset : null });
    if (links.length >= 80) break;
  }
  return {
    url: page.url,
    title: page.title,
    text: captured,
    viewportText: joinLimitedLines(viewportLines, viewportCaptureChars),
    viewportOffset: firstViewportOffset !== null && firstViewportOffset < capturedChars ? firstViewportOffset : null,
    anchors,
    capturedAt: new Date().toISOString(),
    includesValues: includeValues,
    redactions,
    totalChars,
    sourceTruncated: totalChars > capturedChars,
    headings,
    links,
  };
}

export async function scrollSnapshotIntoView(
  send: SendCommand,
  snapshot: Pick<CollectedPageSnapshot, 'text' | 'anchors'>,
  offset: number,
) {
  const textLength = codePointLength(snapshot.text);
  if (!Number.isInteger(offset) || offset < 0 || offset >= textLength) {
    throw new ApiError(40001, '正文偏移超出当前快照范围，请重新读取网页');
  }
  let anchor: CollectedPageSnapshot['anchors'][number] | undefined;
  for (let index = snapshot.anchors.length - 1; index >= 0; index--) {
    if (snapshot.anchors[index].offset <= offset) {
      anchor = snapshot.anchors[index];
      break;
    }
  }
  if (!anchor) throw new ApiError(40001, '该正文位置不在当前快照的可滚动范围内，请重新读取网页');
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: anchor.backendNodeId });
}

export function pageContentFromSnapshot(
  snapshot: CollectedPageSnapshot,
  options: { offset?: number; maxChars?: number; query?: string; matchOffset?: number; includeValues?: boolean } = {},
  snapshotId?: string,
): BrowserPageContent {
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const maxChars = clampPageRead(options.maxChars, 8_000, 500, 16_000);
  const codePoints = Array.from(snapshot.text);
  const start = Math.min(offset, codePoints.length);
  const end = Math.min(start + maxChars, codePoints.length);
  const firstPage = offset === 0;
  const query = options.query?.trim();
  const matchOffset = Math.max(0, Math.trunc(options.matchOffset ?? 0));
  const matches: BrowserPageMatch[] = [];
  let matchCount: number | undefined;
  if (query) {
    let seen = 0;
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu');
    for (const match of snapshot.text.matchAll(pattern)) {
      const index = seen++;
      if (index < matchOffset || matches.length >= pageMatchLimit) continue;
      const charOffset = codePointLength(snapshot.text.slice(0, match.index));
      const matchLength = codePointLength(match[0]);
      const snippet = codePoints.slice(
        Math.max(0, charOffset - pageMatchContextChars),
        Math.min(codePoints.length, charOffset + matchLength + pageMatchContextChars),
      ).join('').replace(/\s+/gu, ' ').trim();
      matches.push({ offset: charOffset, length: matchLength, snippet });
    }
    matchCount = seen;
  }
  return {
    url: snapshot.url,
    title: snapshot.title,
    text: codePoints.slice(start, end).join(''),
    viewportText: firstPage ? snapshot.viewportText : '',
    viewportOffset: firstPage ? snapshot.viewportOffset : null,
    ...(snapshotId ? { snapshotId } : {}),
    capturedAt: snapshot.capturedAt,
    includesValues: snapshot.includesValues,
    redactions: [...snapshot.redactions],
    offset: start,
    totalChars: snapshot.totalChars,
    nextOffset: end < codePoints.length ? end : null,
    sourceTruncated: snapshot.sourceTruncated,
    headings: firstPage ? snapshot.headings.map(item => ({ ...item })) : [],
    links: firstPage ? snapshot.links.map(item => ({ ...item })) : [],
    ...(matchCount !== undefined ? {
      matches, matchCount,
      nextMatchOffset: matchOffset + matches.length < matchCount ? matchOffset + matches.length : null,
    } : {}),
  };
}

export async function collectPageContent(
  send: SendCommand,
  page: { url: string; title: string },
  options: { offset?: number; maxChars?: number; query?: string; matchOffset?: number; includeValues?: boolean } = {},
): Promise<BrowserPageContent> {
  return pageContentFromSnapshot(await collectPageSnapshot(send, page, options), options);
}

function keyEvents(key: string): Array<[string, object]> {
  const code = Object.hasOwn(keys, key) ? keys[key] : undefined;
  if (code === undefined && !/^[a-zA-Z0-9]$/u.test(key)) {
    throw new ApiError(40001, '该按键不在工作浏览器的支持范围内');
  }
  const windowsVirtualKeyCode = code ?? key.toUpperCase().charCodeAt(0);
  const text = code === undefined || key === ' ' ? key : key === 'Enter' ? '\r' : undefined;
  const options = { key, windowsVirtualKeyCode };
  return [
    ['Input.dispatchKeyEvent', { ...options, type: text === undefined ? 'rawKeyDown' : 'keyDown', text }],
    ['Input.dispatchKeyEvent', { ...options, type: 'keyUp' }],
  ];
}

/**
 * 一次动作的派发回执：输入事件确认已交给页面，或带着原因结束。
 * 发出前的检查失败仍然抛错（页面没有收到任何输入）；一旦开始发送输入事件，就只返回回执，不再抛“动作失败”。
 */
export type BrowserDispatchReceipt =
  | { state: 'dispatched'; fields?: BrowserFormFieldReceipt[] }
  | { state: 'not_dispatched' | 'unknown'; error: string; fields?: BrowserFormFieldReceipt[] };

const dispatchOutcome = 'browserDispatchOutcome';

/** 标记一次发送：发出前就被拒绝（页面没有收到），或已交给浏览器但没有拿到确认。 */
export function markDispatch<T>(error: T, outcome: 'not_dispatched' | 'unknown'): T {
  if (error && typeof error === 'object' && !(dispatchOutcome in error)) {
    Object.defineProperty(error, dispatchOutcome, { value: outcome });
  }
  return error;
}

export function dispatchOutcomeOf(error: unknown): 'not_dispatched' | 'unknown' | undefined {
  return error && typeof error === 'object' && dispatchOutcome in error
    ? (error as Record<string, unknown>)[dispatchOutcome] as 'not_dispatched' | 'unknown'
    : undefined;
}

/** 回执里的原因只用固定文案或协议错误文本，不带页面内容。 */
function failureText(error: unknown) {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '工作浏览器页面没有确认这次输入';
}

function dispatchFailure(error: unknown, sent: boolean): BrowserDispatchReceipt {
  const message = failureText(error);
  // 第一步发出前就被拒绝才算未发出；已经发出一部分、超时或断线都算结果未知。
  if (!sent && dispatchOutcomeOf(error) === 'not_dispatched') return { state: 'not_dispatched', error: message };
  return {
    state: 'unknown',
    error: sent && dispatchOutcomeOf(error) === 'not_dispatched'
      ? '页面在动作执行途中跳转或变化，无法确认动作是否完整执行'
      : message,
  };
}

/** 依次发送输入事件，按实际发出到哪一步给出回执。 */
async function sendInput(send: SendCommand, steps: Array<[method: string, params: object]>): Promise<BrowserDispatchReceipt> {
  let sent = false;
  for (const [method, params] of steps) {
    try {
      await send(method, params);
      sent = true;
    } catch (error) {
      return dispatchFailure(error, sent);
    }
  }
  return { state: 'dispatched' };
}

// macOS 的原生菜单不会可靠响应后台窗口的方向键。只在已观察到的 select 上
// 执行固定动作，选项文本始终作为 CDP 数据传递，不拼接到函数中。
async function selectOption(send: SendCommand, backendNodeId: number, text: string): Promise<BrowserDispatchReceipt> {
  const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
  const objectId = object.objectId;
  if (!objectId) throw new ApiError(40001, '下拉元素已失效');
  try {
    let outcome: { result: { value?: boolean } };
    try {
      outcome = await send('Runtime.callFunctionOn', {
        objectId, arguments: [{ value: text }], returnByValue: true,
        functionDeclaration: `function (text) {
          if (!this.isConnected || this.matches(':disabled')) return false;
          const option = Array.from(this.options).find(item =>
            !item.matches(':disabled') && (item.value === text || item.label === text));
          if (!option) return false;
          this.focus();
          if (!this.isConnected || !this.contains(option) || option.matches(':disabled')) return false;
          this.selectedIndex = option.index;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return option.selected;
        }`,
      });
    } catch (error) {
      return dispatchFailure(error, false);
    }
    // 选择由页面脚本完成并带回结果：没有选中就是没有生效，可以重试。
    return outcome.result.value === true
      ? { state: 'dispatched' }
      : { state: 'not_dispatched', error: '下拉元素中未找到可用选项或选择未生效' };
  } finally {
    await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

function clickPoints(box: Box, viewport: Viewport) {
  const left = Math.max(0, box.x);
  const top = Math.max(0, box.y);
  const right = Math.min(viewport.clientWidth, box.x + box.width);
  const bottom = Math.min(viewport.clientHeight, box.y + box.height);
  if (right - left < 1 || bottom - top < 1) return [];
  const ratios = [0.5, 0.25, 0.75, 0.1, 0.9];
  return ratios.flatMap((fy, yIndex) => ratios.map((fx, xIndex) => ({
    x: left + (right - left) * fx,
    y: top + (bottom - top) * fy,
    distance: (fx - 0.5) ** 2 + (fy - 0.5) ** 2,
    order: yIndex * ratios.length + xIndex,
  }))).sort((a, b) => a.distance - b.distance || a.order - b.order)
    .map(({ x, y }) => ({ x, y }));
}

async function pointHitsTarget(send: SendCommand, backendNodeId: number, point: { x: number; y: number }) {
  let targetObjectId: string | undefined;
  try {
    const target = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
    targetObjectId = target.object.objectId;
    if (!targetObjectId) return false;
    const { result } = await send<{ result: { value?: boolean } }>('Runtime.callFunctionOn', {
      objectId: targetObjectId,
      arguments: [{ value: point.x }, { value: point.y }],
      returnByValue: true,
      functionDeclaration: `function (x, y) {
        if (!this.isConnected) return false;
        const root = this.getRootNode();
        const scope = root && typeof root.elementFromPoint === 'function' ? root : this.ownerDocument;
        if (!scope || typeof scope.elementFromPoint !== 'function') return false;
        const hit = scope.elementFromPoint(x, y);
        if (!hit) return false;
        if (hit === this || this.contains(hit)) return true;
        const path = typeof hit.composedPath === 'function' ? hit.composedPath() : [];
        if (path.includes(this)) return true;
        let current = hit;
        while (current) {
          if (current === this) return true;
          current = current.assignedSlot || current.parentNode || current.host || null;
        }
        return false;
      }`,
    });
    return result.value === true;
  } catch {
    return false;
  } finally {
    if (targetObjectId) await send('Runtime.releaseObject', { objectId: targetObjectId }).catch(() => {});
  }
}

async function clickElement(send: SendCommand, backendNodeId: number): Promise<BrowserDispatchReceipt> {
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
  const { x, y, width, height } = await bounds(send, backendNodeId);
  if (width <= 0 || height <= 0) throw new ApiError(40001, '目标元素不可见');
  const { cssVisualViewport } = await send<{ cssVisualViewport: Viewport }>('Page.getLayoutMetrics');
  let clickPoint: { x: number; y: number } | undefined;
  for (const point of clickPoints({ x, y, width, height }, cssVisualViewport)) {
    if (await pointHitsTarget(send, backendNodeId, point)) {
      clickPoint = point;
      break;
    }
  }
  if (!clickPoint) throw new ApiError(40001, '目标被遮挡，未执行点击');
  const mouse = { x: clickPoint.x, y: clickPoint.y, button: 'left', clickCount: 1 };
  // 按下后页面可能立刻跳转（例如提交），松开事件发不出去：这时点击已经到达页面，按结果未知返回。
  return sendInput(send, [
    ['Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed', buttons: 1 }],
    ['Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased', buttons: 0 }],
  ]);
}

/** 固定静态函数：聚焦并按需全选控件原有内容，仅返回是否存在旧值，绝不回传表单文本。 */
async function prepareFieldForType(
  send: SendCommand,
  backendNodeId: number,
  clear: boolean,
): Promise<{ connected: boolean; hadValue: boolean }> {
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
  await send('DOM.focus', { backendNodeId });
  if (!clear) return { connected: true, hadValue: false };
  const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
  const objectId = object.objectId;
  if (!objectId) return { connected: false, hadValue: false };
  try {
    const { result } = await send<{ result: { value?: { connected?: boolean; hadValue?: boolean } } }>('Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        if (!this.isConnected) return { connected: false, hadValue: false };
        if (typeof this.value === 'string') {
          const hadValue = this.value.length > 0;
          if (hadValue && typeof this.select === 'function') this.select();
          return { connected: true, hadValue };
        }
        if (this.isContentEditable) {
          const text = this.textContent ?? '';
          const hadValue = text.length > 0;
          if (hadValue && this.ownerDocument && typeof this.ownerDocument.createRange === 'function') {
            const range = this.ownerDocument.createRange();
            range.selectNodeContents(this);
            const sel = this.ownerDocument.defaultView && this.ownerDocument.defaultView.getSelection();
            if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          }
          return { connected: true, hadValue };
        }
        return { connected: true, hadValue: false };
      }`,
    });
    return {
      connected: result?.value?.connected === true,
      hadValue: result?.value?.hadValue === true,
    };
  } finally {
    await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

/** 固定静态函数：回读输入控件值并核对是否与预期匹配，仅返回布尔结果，绝不回传实际值。 */
async function verifyTypedValue(
  send: SendCommand,
  backendNodeId: number,
  expected: string,
  exact: boolean,
): Promise<{ connected: boolean; matched: boolean }> {
  const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
  const objectId = object.objectId;
  if (!objectId) return { connected: false, matched: false };
  try {
    const { result } = await send<{ result: { value?: { connected?: boolean; matched?: boolean } } }>('Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: expected }, { value: exact }],
      returnByValue: true,
      functionDeclaration: `function (expected, exact) {
        if (!this.isConnected) return { connected: false, matched: false };
        const actual = typeof this.value === 'string'
          ? this.value
          : this.isContentEditable
            ? (this.textContent ?? '').replace(/\\u00a0/gu, ' ')
            : '';
        if (exact) {
          if (actual === expected) return { connected: true, matched: true };
          const tag = typeof this.tagName === 'string' ? this.tagName.toLowerCase() : '';
          const type = typeof this.type === 'string' ? this.type.toLowerCase() : '';
          if (tag === 'input' && type === 'number' && actual !== '' && expected !== '') {
            const actualNum = Number(actual);
            const expectedNum = Number(expected);
            if (Number.isFinite(actualNum) && Number.isFinite(expectedNum) && actualNum === expectedNum) {
              return { connected: true, matched: true };
            }
          }
          return { connected: true, matched: false };
        }
        return { connected: true, matched: actual.endsWith(expected) };
      }`,
    });
    return {
      connected: result?.value?.connected === true,
      matched: result?.value?.matched === true,
    };
  } finally {
    await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

/** 固定静态函数：读取复选框、单选框或开关的选中状态。 */
async function readElementChecked(
  send: SendCommand,
  backendNodeId: number,
): Promise<{ supported: boolean; checked: boolean }> {
  const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
  const objectId = object.objectId;
  if (!objectId) return { supported: false, checked: false };
  try {
    const { result } = await send<{ result: { value?: { supported?: boolean; checked?: boolean } } }>('Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        if (!this.isConnected) return { supported: false, checked: false };
        const tag = typeof this.tagName === 'string' ? this.tagName.toLowerCase() : '';
        const type = typeof this.type === 'string' ? this.type.toLowerCase() : '';
        if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
          return { supported: true, checked: Boolean(this.checked) };
        }
        if (typeof this.getAttribute === 'function' && this.hasAttribute('aria-checked')) {
          return { supported: true, checked: this.getAttribute('aria-checked') === 'true' };
        }
        return { supported: false, checked: false };
      }`,
    });
    return {
      supported: result?.value?.supported === true,
      checked: result?.value?.checked === true,
    };
  } finally {
    await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

/** 检查当前页面可见正文是否包含指定文本，目标文本仅作为 CDP 参数传递。 */
export async function pageContainsText(send: SendCommand, needle: string): Promise<boolean> {
  if (!needle) return false;
  const { root } = await send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 });
  const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { nodeId: root.nodeId });
  const objectId = object.objectId;
  if (!objectId) return false;
  try {
    const { result } = await send<{ result: { value?: boolean } }>('Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: needle }],
      returnByValue: true,
      functionDeclaration: `function (needle) {
        const text = (this.ownerDocument?.body?.innerText ?? this.body?.innerText ?? this.textContent ?? '');
        return text.includes(needle);
      }`,
    });
    return result?.value === true;
  } catch {
    return false;
  } finally {
    await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

function isTypeableTarget(element: BrowserElementInfo, node: DomNode): boolean {
  return ['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(element.role)
    && attribute(node, 'type')?.toLowerCase() !== 'password'
    && attribute(node, 'autocomplete')?.toLowerCase() !== 'one-time-code';
}

function skipRemainingFields(
  fields: BrowserFormField[],
  targets: Map<string, BrowserTarget>,
  results: BrowserFormFieldReceipt[],
  startIndex: number,
  reason?: string,
) {
  for (let index = startIndex; index < fields.length; index++) {
    const field = fields[index];
    const targetName = targets.get(field.targetId)?.element.name;
    results.push({
      targetId: field.targetId,
      ...(targetName ? { targetName } : {}),
      kind: field.kind,
      status: 'skipped',
      ...(index === startIndex && reason ? { error: reason } : {}),
    });
  }
}

/**
 * 批量填写同一观察中的多个表单控件：
 * - 先完成全量预检，任一字段非法（密码框/禁用/类型不符）则整批 0 副作用拒绝；
 * - 逐项写入后经 CDP 回读校验，遇到页面跳转、挑战或值不匹配立即停止剩余字段；
 * - 回执绝不包含任何实际表单值。
 */
async function dispatchFormFill(
  send: SendCommand,
  fields: BrowserFormField[],
  targets: Map<string, BrowserTarget>,
  shouldContinue?: () => Promise<string | undefined> | string | undefined,
): Promise<BrowserDispatchReceipt> {
  const prepared: Array<{ field: BrowserFormField; target: BrowserTarget }> = [];
  for (const field of fields) {
    const target = targets.get(field.targetId);
    if (!target || target.element.disabled) {
      throw new ApiError(40001, '批量填表目标无效或已禁用，未执行任何输入');
    }
    const { node } = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId: target.nodeId });
    const inputType = attribute(node, 'type')?.toLowerCase();
    if (field.kind === 'type') {
      if (!isTypeableTarget(target.element, node)) {
        throw new ApiError(40001, '批量填表包含不支持自动输入的控件（如密码框），未执行任何输入');
      }
    } else if (field.kind === 'select') {
      if (node.localName !== 'select') {
        throw new ApiError(40001, '批量填表 select 项需要原生下拉选择元素，未执行任何输入');
      }
    } else if (field.kind === 'check') {
      const validRole = ['checkbox', 'switch', 'radio'].includes(target.element.role);
      const validInput = node.localName === 'input' && (inputType === 'checkbox' || inputType === 'radio');
      if (!validRole && !validInput) {
        throw new ApiError(40001, '批量填表 check 项需要复选框、单选框或开关控件，未执行任何输入');
      }
    } else {
      const isRadio = target.element.role === 'radio' || (node.localName === 'input' && inputType === 'radio');
      const validRole = ['checkbox', 'switch'].includes(target.element.role);
      const validInput = node.localName === 'input' && inputType === 'checkbox';
      if (isRadio || (!validRole && !validInput)) {
        throw new ApiError(40001, '批量填表 uncheck 项仅支持复选框或开关控件，未执行任何输入');
      }
    }
    prepared.push({ field, target });
  }

  let dispatchedAny = false;
  const results: BrowserFormFieldReceipt[] = [];
  for (let index = 0; index < prepared.length; index++) {
    const { field, target } = prepared[index];
    const targetName = target.element.name;
    const base = {
      targetId: field.targetId,
      ...(targetName ? { targetName } : {}),
      kind: field.kind,
    };
    if (index > 0) {
      const stopReason = await shouldContinue?.();
      if (stopReason) {
        skipRemainingFields(fields, targets, results, index, stopReason);
        return { state: 'unknown', error: stopReason, fields: results };
      }
    }

    if (field.kind === 'type') {
      const clear = field.clear !== false;
      const expected = field.text ?? '';
      let prep: { connected: boolean; hadValue: boolean };
      try {
        prep = await prepareFieldForType(send, target.nodeId, clear);
      } catch (error) {
        const message = failureText(error);
        if (!dispatchedAny && dispatchOutcomeOf(error) === 'not_dispatched') {
          results.push({ ...base, status: 'not_dispatched', error: message });
          skipRemainingFields(fields, targets, results, index + 1);
          return { state: 'not_dispatched', error: message, fields: results };
        }
        results.push({ ...base, status: 'unknown', error: message });
        skipRemainingFields(fields, targets, results, index + 1);
        return { state: 'unknown', error: message, fields: results };
      }
      if (!prep.connected) {
        const message = '目标输入控件已失效或脱离页面';
        results.push({ ...base, status: dispatchedAny ? 'unknown' : 'not_dispatched', error: message });
        skipRemainingFields(fields, targets, results, index + 1);
        return { state: dispatchedAny ? 'unknown' : 'not_dispatched', error: message, fields: results };
      }
      const steps: Array<[method: string, params: object]> = [];
      if (clear && prep.hadValue) {
        steps.push(...keyEvents('Backspace'));
      }
      if (expected.length > 0) {
        steps.push(['Input.insertText', { text: expected }]);
      }
      if (steps.length > 0) {
        const receipt = await sendInput(send, steps);
        if (receipt.state !== 'dispatched') {
          const finalState = receipt.state === 'not_dispatched' && !dispatchedAny ? 'not_dispatched' : 'unknown';
          results.push({ ...base, status: finalState === 'not_dispatched' ? 'not_dispatched' : 'unknown', error: receipt.error });
          skipRemainingFields(fields, targets, results, index + 1);
          return { state: finalState, error: receipt.error, fields: results };
        }
        dispatchedAny = true;
      }
      let check: { connected: boolean; matched: boolean };
      try {
        check = await verifyTypedValue(send, target.nodeId, expected, clear);
      } catch (error) {
        const message = failureText(error);
        results.push({ ...base, status: 'unknown', error: message });
        skipRemainingFields(fields, targets, results, index + 1);
        return { state: 'unknown', error: message, fields: results };
      }
      if (!check.connected || !check.matched) {
        const errorText = check.connected ? '字段写入后回读值与预期不一致' : '目标输入控件已脱离页面，无法核对写入结果';
        results.push({ ...base, status: 'mismatch', error: errorText });
        skipRemainingFields(fields, targets, results, index + 1);
        return {
          state: 'unknown',
          error: `批量填表在第 ${index + 1} 项回读校验未通过，已停止后续字段`,
          fields: results,
        };
      }
      results.push({ ...base, status: 'verified' });
      continue;
    }

    if (field.kind === 'select') {
      const receipt = await selectOption(send, target.nodeId, field.text!);
      if (receipt.state === 'dispatched') {
        dispatchedAny = true;
        results.push({ ...base, status: 'verified' });
        continue;
      }
      if (receipt.state === 'not_dispatched') {
        if (!dispatchedAny) {
          results.push({ ...base, status: 'not_dispatched', error: receipt.error });
          skipRemainingFields(fields, targets, results, index + 1);
          return { state: 'not_dispatched', error: receipt.error, fields: results };
        }
        results.push({ ...base, status: 'mismatch', error: receipt.error });
        skipRemainingFields(fields, targets, results, index + 1);
        return {
          state: 'unknown',
          error: `批量填表在第 ${index + 1} 项选择未生效，已停止后续字段`,
          fields: results,
        };
      }
      results.push({ ...base, status: 'unknown', error: receipt.error });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: 'unknown', error: receipt.error, fields: results };
    }

    const desiredChecked = field.kind === 'check';
    let before: { supported: boolean; checked: boolean };
    try {
      before = await readElementChecked(send, target.nodeId);
    } catch (error) {
      const message = failureText(error);
      results.push({ ...base, status: dispatchedAny ? 'unknown' : 'not_dispatched', error: message });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: dispatchedAny ? 'unknown' : 'not_dispatched', error: message, fields: results };
    }
    if (!before.supported) {
      const errorText = '无法读取勾选控件的当前状态';
      results.push({ ...base, status: dispatchedAny ? 'mismatch' : 'not_dispatched', error: errorText });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: dispatchedAny ? 'unknown' : 'not_dispatched', error: errorText, fields: results };
    }
    if (before.checked === desiredChecked) {
      results.push({ ...base, status: 'verified' });
      continue;
    }
    let clicked: BrowserDispatchReceipt;
    try {
      clicked = await clickElement(send, target.nodeId);
    } catch (error) {
      const message = failureText(error);
      const status = !dispatchedAny ? 'not_dispatched' : 'unknown';
      results.push({ ...base, status, error: message });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: status, error: message, fields: results };
    }
    if (clicked.state !== 'dispatched') {
      const finalState = clicked.state === 'not_dispatched' && !dispatchedAny ? 'not_dispatched' : 'unknown';
      results.push({ ...base, status: finalState === 'not_dispatched' ? 'not_dispatched' : 'unknown', error: clicked.error });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: finalState, error: clicked.error, fields: results };
    }
    dispatchedAny = true;
    let after: { supported: boolean; checked: boolean };
    try {
      after = await readElementChecked(send, target.nodeId);
    } catch (error) {
      const message = failureText(error);
      results.push({ ...base, status: 'unknown', error: message });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: 'unknown', error: message, fields: results };
    }
    if (!after.supported || after.checked !== desiredChecked) {
      results.push({ ...base, status: 'mismatch', error: '点击后勾选状态未达到预期' });
      skipRemainingFields(fields, targets, results, index + 1);
      return {
        state: 'unknown',
        error: `批量填表在第 ${index + 1} 项勾选状态校验未通过，已停止后续字段`,
        fields: results,
      };
    }
    results.push({ ...base, status: 'verified' });
  }
  return { state: 'dispatched', fields: results };
}

export async function dispatchBrowserAction(
  contents: WebContents,
  send: SendCommand,
  action: BrowserAction,
  target?: BrowserTarget,
  targets?: Map<string, BrowserTarget>,
  shouldContinue?: () => Promise<string | undefined> | string | undefined,
): Promise<BrowserDispatchReceipt> {
  if (action.action === 'fill_form') {
    return dispatchFormFill(send, action.fields ?? [], targets ?? new Map(), shouldContinue);
  }
  const { nodeId: backendNodeId, element } = target ?? {};
  if (action.targetId && (!backendNodeId || element?.disabled)) throw new ApiError(40001, '观察中没有可操作的目标元素');
  if (action.action === 'back') {
    if (!contents.navigationHistory.canGoBack()) return { state: 'not_dispatched', error: '没有可以返回的历史页面' };
    contents.navigationHistory.goBack();
    return { state: 'dispatched' };
  }
  if (action.action === 'reload') { contents.reload(); return { state: 'dispatched' }; }
  if (action.action === 'scroll') {
    const { cssVisualViewport } = await send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics');
    return sendInput(send, [['Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: cssVisualViewport.clientWidth / 2, y: cssVisualViewport.clientHeight / 2,
      deltaX: 0, deltaY: action.deltaY,
    }]]);
  }
  if (action.action === 'press') {
    const events = keyEvents(action.key!);
    if (backendNodeId) await send('DOM.focus', { backendNodeId });
    return sendInput(send, events);
  }
  if (!backendNodeId) throw new ApiError(40001, '该动作需要有效的目标元素');
  if (action.action === 'click') {
    const { node } = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId });
    if (['a', 'area'].includes(node.localName) && attribute(node, 'href') !== undefined) {
      const href = await resolvedHref(send, backendNodeId);
      if (!href || !isHttpUrl(href)) throw new ApiError(40001, '目标链接必须使用 HTTP 或 HTTPS');
    }
    return clickElement(send, backendNodeId);
  }
  const { node } = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId });
  if (action.action === 'type') {
    if (!isTypeableTarget(element!, node)) {
      throw new ApiError(40001, '目标元素不支持自动输入，请使用人工接管');
    }
    await send('DOM.focus', { backendNodeId });
    return sendInput(send, [['Input.insertText', { text: action.text }]]);
  }
  if (node.localName !== 'select') throw new ApiError(40001, 'select 动作需要原生下拉选择元素');
  return selectOption(send, backendNodeId, action.text!);
}
