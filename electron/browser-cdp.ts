import type { WebContents } from 'electron';
import { isHttpUrl } from '../src/shared/contract.ts';
import type {
  BrowserAction, BrowserElementInfo, BrowserFormField, BrowserFormFieldReceipt, BrowserPageContent,
  BrowserPageFrameInfo, BrowserPageHeading, BrowserPageLink, BrowserPageMatch, BrowserPageRedaction,
  BrowserPageTable, BrowserScrollContainerInfo, BrowserWaitCondition,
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
export type BrowserTarget = {
  nodeId: number;
  element: BrowserElementInfo;
  /** 可选：用于元素因动态重绘失效后的唯一语义重定位。 */
  locator?: {
    frameId?: string;
    role: string;
    name: string;
    tag: string;
  };
};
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
  'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem',
  'columnheader', 'row', 'gridcell']);
const controlLabels: Record<string, string> = {
  button: '按钮', checkbox: '复选框', radio: '单选框', switch: '开关', tab: '标签页', menuitem: '菜单项',
  option: '选项', textbox: '输入框', searchbox: '搜索框', combobox: '下拉框', spinbutton: '数字输入框', slider: '滑块',
};
const semanticContentRoles = new Set(['heading', 'link', ...Object.keys(controlLabels)]);
const maxChildFrames = 8;
const maxTableCount = 20;
const maxTableRows = 120;
const maxTableCols = 24;
const maxScrollContainers = 12;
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

type FrameTreeNode = {
  frame: { id: string; loaderId?: string; name?: string; url?: string };
  childFrames?: FrameTreeNode[];
};

function flattenChildFrames(tree: FrameTreeNode | undefined): Array<{ frameId: string; name: string; url: string }> {
  if (!tree) return [];
  const result: Array<{ frameId: string; name: string; url: string }> = [];
  const visit = (node: FrameTreeNode) => {
    for (const child of node.childFrames ?? []) {
      if (result.length >= maxChildFrames) return;
      const rawUrl = String(child.frame?.url ?? '');
      const allowedFrame = !rawUrl || rawUrl === 'about:blank' || rawUrl.startsWith('about:srcdoc') || isHttpUrl(rawUrl);
      if (!allowedFrame) continue;
      result.push({
        frameId: child.frame.id,
        name: (child.frame.name ?? '').slice(0, 120),
        url: rawUrl.slice(0, 512),
      });
      visit(child);
    }
  };
  visit(tree);
  return result;
}

async function listChildFrames(send: SendCommand): Promise<Array<{ frameId: string; name: string; url: string }>> {
  try {
    const res = await send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree');
    return flattenChildFrames(res?.frameTree);
  } catch {
    return [];
  }
}

function frameTreeSignature(tree: FrameTreeNode | undefined) {
  if (!tree) return undefined;
  const frames: string[] = [];
  const visit = (node: FrameTreeNode) => {
    frames.push([node.frame.id, node.frame.loaderId ?? '', node.frame.url ?? ''].join('\0'));
    for (const child of node.childFrames ?? []) visit(child);
  };
  visit(tree);
  return frames.join('\n');
}

async function observeFrameTree(send: SendCommand): Promise<{
  tree?: FrameTreeNode;
  signature?: string;
}> {
  try {
    const result = await send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree');
    return { tree: result?.frameTree, signature: frameTreeSignature(result?.frameTree) };
  } catch {
    return {};
  }
}

async function currentPageMeta(
  send: SendCommand,
  fallback: { url: string; title: string },
  frameTree: FrameTreeNode | undefined,
) {
  try {
    const { result } = await send<{ result?: { value?: { url?: unknown; title?: unknown } } }>('Runtime.evaluate', {
      expression: '({ url: location.href, title: document.title })',
      returnByValue: true,
    });
    const value = result?.value;
    if (typeof value?.url === 'string' && typeof value?.title === 'string') {
      return { url: value.url, title: value.title.slice(0, 1024) };
    }
  } catch {
    // 导航切换执行上下文时回退到新 frame 的地址，不沿用旧页面标题。
  }
  const url = typeof frameTree?.frame.url === 'string' && frameTree.frame.url
    ? frameTree.frame.url : fallback.url;
  return { url, title: url === fallback.url ? fallback.title : '' };
}

async function inspectDomChallengeInFrames(send: SendCommand): Promise<string | null> {
  try {
    const { result } = await send<{ result?: { value?: string | null } }>('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const visited = new Set();
        const checkDoc = (doc) => {
          if (!doc || visited.has(doc)) return null;
          visited.add(doc);
          if (doc.querySelector('input[autocomplete="one-time-code" i]:not([hidden])')) return 'otp';
          if (doc.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="challenges.cloudflare.com" i], iframe[title*="captcha" i]')) return 'captcha';
          if (doc.querySelector('input[type="password" i]:not([hidden])')) return 'password';
          for (const frame of doc.querySelectorAll('iframe, frame')) {
            try {
              const found = checkDoc(frame.contentDocument);
              if (found) return found;
            } catch {}
          }
          return null;
        };
        return checkDoc(document);
      })()`,
    });
    const kind = result?.value;
    return kind === 'otp' ? '页面需要人工完成双重认证'
      : kind === 'captcha' ? '页面需要人工完成验证码'
      : kind === 'password' ? '页面需要人工登录'
      : null;
  } catch {
    return null;
  }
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
  const direct = code ? '页面需要人工完成双重认证' : captcha ? '页面需要人工完成验证码' : password ? '页面需要人工登录' : null;
  if (direct) return direct;
  return await inspectDomChallengeInFrames(send);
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

type CollectedAxCandidate = {
  ax: AxNode;
  backendNodeId: number;
  frameId?: string;
  frameName?: string;
};

function axBoolProp(node: AxNode, name: string): boolean | undefined {
  const value = node.properties?.find(property => property.name === name)?.value.value;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

export async function collectTargets(
  send: SendCommand,
  observationId: string,
  options: { frameId?: string } = {},
) {
  const { nodes: mainNodes } = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree');
  const childFrames = await listChildFrames(send);
  const allCandidates: CollectedAxCandidate[] = [];
  const seenBackendIds = new Set<number>();
  const pushNodes = (nodes: AxNode[], frameId?: string, frameName?: string) => {
    if (options.frameId && frameId !== options.frameId) return;
    for (const ax of nodes) {
      if (ax.ignored || !ax.backendDOMNodeId || !interactive.has(ax.role?.value ?? '')) continue;
      if (seenBackendIds.has(ax.backendDOMNodeId)) continue;
      seenBackendIds.add(ax.backendDOMNodeId);
      allCandidates.push({ ax, backendNodeId: ax.backendDOMNodeId, frameId, frameName });
    }
  };
  pushNodes(mainNodes);
  // 收集 HTTP(S) 子帧中的可交互元素（模拟环境或无权限子帧出错时跳过，不影响主流程）
  for (const frame of childFrames) {
    if (options.frameId && frame.frameId !== options.frameId) continue;
    const childTree = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree', { frameId: frame.frameId })
      .catch(() => undefined);
    if (childTree?.nodes) {
      pushNodes(childTree.nodes, frame.frameId, frame.name || frame.url);
    }
  }

  const [metrics, snapshotData] = await Promise.all([
    send<LayoutMetrics>('Page.getLayoutMetrics').catch(() => undefined),
    snapshotLayoutData(send),
  ]);
  const layoutBoxes = snapshotData?.boxes;
  const snapshotTags = snapshotData?.tags;
  const measured = metrics && layoutBoxes
    ? allCandidates.map(item => {
      const { backendNodeId } = item;
      const absolute = layoutBoxes.get(backendNodeId);
      const box = absolute ? snapshotBoxInViewport(absolute, metrics) : undefined;
      return { ...item, box, visible: inViewport(box, metrics.cssVisualViewport) };
    })
    : metrics
      ? await mapInBatches(allCandidates, 24, async item => {
      const { backendNodeId } = item;
      const box = await bounds(send, backendNodeId).catch(() => undefined);
      return { ...item, box, visible: inViewport(box, metrics.cssVisualViewport) };
    })
      : allCandidates.map(item => ({ ...item, box: undefined, visible: false }));
  const priorityScore = (item: { visible: boolean; frameId?: string; ax: AxNode }) => {
    const role = item.ax.role?.value ?? '';
    const isStrongControl = !['row', 'gridcell', 'columnheader'].includes(role);
    return (item.visible ? 4 : 0) + (isStrongControl ? 2 : 0) + (item.frameId ? 1 : 0);
  };
  const ordered = [...measured].sort((a, b) => priorityScore(b) - priorityScore(a)).slice(0, 150);
  const items = await mapInBatches(ordered, 24, async ({ ax, backendNodeId, box, frameId, frameName }, index) => {
    try {
      const cachedTag = snapshotTags?.get(backendNodeId);
      const [localName, finalBox] = await Promise.all([
        cachedTag !== undefined
          ? Promise.resolve(cachedTag)
          : send<{ node: DomNode }>('DOM.describeNode', { backendNodeId }).then(({ node }) => node.localName),
        box ? Promise.resolve(box) : bounds(send, backendNodeId).catch(() => undefined),
      ]);
      const targetId = observationId + ':' + (index + 1);
      const role = ax.role!.value!;
      const name = (ax.name?.value ?? '').slice(0, 256);
      const element: BrowserElementInfo = { targetId, role, name, tag: localName };
      if (axBoolProp(ax, 'disabled') === true) element.disabled = true;
      const checked = axBoolProp(ax, 'checked');
      if (checked !== undefined) element.checked = checked;
      const selected = axBoolProp(ax, 'selected');
      if (selected !== undefined) element.selected = selected;
      if (frameId) element.frameId = frameId;
      if (frameName) element.frameName = frameName;
      if (finalBox) element.box = finalBox;
      return { nodeId: backendNodeId, element, locator: { frameId, role, name, tag: localName } };
    } catch {
      return undefined;
    }
  });
  const targets = new Map<string, BrowserTarget>();
  for (const target of items) if (target) targets.set(target.element.targetId, target);
  return targets;
}

export async function captureScreenshot(
  send: SendCommand,
  options: { fullPage?: boolean } = {},
) {
  const captureBeyondViewport = options.fullPage === true;
  for (const quality of [86, 64, 44]) {
    const { data } = await send<{ data: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality,
      captureBeyondViewport,
      ...(captureBeyondViewport ? { fromSurface: true } : {}),
    });
    if (data.length <= 2_000_000) return 'data:image/jpeg;base64,' + data;
  }
  throw new ApiError(50001, '工作浏览器页面截图过大，请缩小窗口或改用视口截图后重试');
}

function attribute(node: DomNode, name: string) {
  const items = node.attributes ?? [];
  const index = items.findIndex((value, position) => position % 2 === 0 && value === name);
  return index < 0 ? undefined : items[index + 1];
}

function sensitiveDomAttributes(node: DomNode) {
  if (attribute(node, 'type')?.toLowerCase() === 'password') return true;
  const autocomplete = attribute(node, 'autocomplete')?.toLowerCase().split(/\s+/u) ?? [];
  return autocomplete.some(token => token === 'one-time-code' || token === 'current-password' || token === 'new-password');
}

/**
 * Chromium 的真实 AXTree 不保证提供 input 的 type/autocomplete。读取输入值前，
 * 回到 DOM.describeNode 核对原生属性，不能只信任模拟 AX 节点里的 properties。
 * 节点已失效、属性缺失或查询失败时无法证明该值可以读取，默认同样隐藏。
 */
async function sensitiveDomBackendNodes(send: SendCommand, nodes: readonly AxNode[]) {
  const ids = [...new Set(nodes.flatMap(node => {
    const role = node.role?.value ?? '';
    return !node.ignored && node.backendDOMNodeId && normalizePageText(node.value?.value) &&
      Object.hasOwn(controlLabels, role) ? [node.backendDOMNodeId] : [];
  }))];
  const result = new Set<number>();
  await Promise.all(ids.map(async backendNodeId => {
    const described = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId }).catch(() => undefined);
    if (!described?.node || !Array.isArray(described.node.attributes) || sensitiveDomAttributes(described.node)) {
      result.add(backendNodeId);
    }
  }));
  return result;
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

/** 内部行身份元数据：仅用于分页/虚拟滚动安全去重，不改变对外 BrowserPageTable 契约。 */
export interface TableRowIdentity {
  rowKey?: string;
  rowIndex?: number;
}

export type TablePaginationBindingState =
  | 'bound_next'
  | 'bound_scroll'
  | 'end_bound'
  | 'ambiguous'
  | 'none';

/** 内部表格绑定元数据：严格关联所在同源 frame 路径、文档内表格序号及分页归属状态。 */
export interface TablePaginationBinding {
  index: number;
  framePath: number[];
  docTableIndex: number;
  paginationBinding: TablePaginationBindingState;
  rowIdentities: TableRowIdentity[];
}

export interface MergePaginatedRowsOptions {
  mode?: 'pagination' | 'virtual_scroll';
  existingMeta?: TableRowIdentity[];
  incomingMeta?: TableRowIdentity[];
}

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
  tables?: BrowserPageTable[];
  tableBindings?: TablePaginationBinding[];
  frames?: BrowserPageFrameInfo[];
  loading?: boolean;
  scrollContainers?: BrowserScrollContainerInfo[];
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

function isSensitiveNode(node: AxNode, parents: Map<string, AxNode>, domSensitive: ReadonlySet<number>): boolean {
  let current: AxNode | undefined = node;
  while (current) {
    if (current.backendDOMNodeId && domSensitive.has(current.backendDOMNodeId)) return true;
    const role = (current.role?.value ?? '').toLowerCase();
    if (role === 'password' || role === 'passwordtext') return true;
    const isProtected = current.properties?.some(item => {
      const value = String(item.value.value ?? '').toLowerCase();
      return (item.name === 'protected' && (item.value.value === true || value === 'true'))
        || (item.name === 'inputType' && (value === 'password' || value === 'one-time-code'))
        || ((item.name === 'autocomplete' || item.name === 'htmlAttribute')
          && /(?:one[-_ ]?time[-_ ]?code|current-password|new-password)/u.test(value));
    });
    if (isProtected) return true;
    current = current.parentId ? parents.get(current.parentId) : undefined;
  }
  return false;
}

function contentBlock(
  node: AxNode,
  order: number,
  parents: Map<string, AxNode>,
  includeValues: boolean,
  domSensitive: ReadonlySet<number>,
): ContentBlock | undefined {
  if (node.ignored) return undefined;
  const role = node.role?.value ?? '';
  const name = normalizePageText(node.name?.value);
  const rawValue = includeValues ? normalizePageText(node.value?.value) : '';
  const value = rawValue && isSensitiveNode(node, parents, domSensitive) ? '••••••' : rawValue;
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

type DomSupplementalData = {
  loading: boolean;
  tables: BrowserPageTable[];
  tableBindings?: TablePaginationBinding[];
  scrollContainers: BrowserScrollContainerInfo[];
  iframeSections: Array<{ name: string; url: string; text: string }>;
  visibleTextFallback: string;
};

/**
 * 共享的纯前端只读表格定位与分页归属判定片段（同时用于 DOM 采集与翻页推进，保证口径 100% 一致）：
 * - 按统一可见表格规则枚举 doc 内表格；
 * - 按显式属性绑定 > 专属祖先 > 对称紧邻兄弟 > 单表文档回退顺序定位分页控件；
 * - 多表共存且归属无法唯一确定时返回 ambiguous，绝不猜测推进非目标表格。
 */
const sharedTableBindingHelperJs = `
  const clean = (s) => String(s || '').replace(/\\u00a0/gu, ' ').replace(/\\s+/gu, ' ').trim();
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    if (!style) return true;
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
  };
  const isDisabled = (el) => el.disabled === true
    || el.getAttribute('aria-disabled') === 'true'
    || Boolean(el.classList?.contains?.('disabled'))
    || el.getAttribute('disabled') !== null;
  const safeCellText = (cell) => {
    if (!cell) return '';
    if (cell.querySelector && cell.querySelector('input[type="password" i], input[autocomplete="one-time-code" i]')) return '[敏感字段已隐藏]';
    return clean(cell.innerText || cell.textContent || '').slice(0, 300);
  };
  const tableHasData = (node) => {
    const tag = (node.tagName || '').toLowerCase();
    if (tag === 'table') {
      const hasHead = node.querySelectorAll('thead th, thead td').length > 0;
      const rows = Array.from(node.querySelectorAll('tbody tr, tr')).filter(isVisible);
      return hasHead || rows.some(tr => Array.from(tr.querySelectorAll('th, td')).some(c => Boolean(safeCellText(c))));
    }
    const rows = Array.from(node.querySelectorAll('[role="row"]')).filter(isVisible);
    return rows.some(r => Array.from(r.querySelectorAll('[role="columnheader"], [role="gridcell"], [role="cell"], [role="rowheader"]'))
      .some(c => Boolean(safeCellText(c))));
  };
  const listVisibleTables = (doc) => {
    if (!doc) return [];
    const nodes = Array.from(doc.querySelectorAll('table, [role="table"], [role="grid"], [role="treegrid"]'));
    return nodes.filter(node => isVisible(node) && tableHasData(node));
  };
  const isNextButton = (el) => {
    if (!el || el.nodeType !== 1 || !isVisible(el)) return false;
    const label = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim();
    const rel = (el.getAttribute('rel') || '').toLowerCase();
    const dataPage = (el.getAttribute('data-page') || '').toLowerCase();
    return rel === 'next' || dataPage === 'next'
      || /^(?:下一页|下页|next(?:\\s+page)?|[>›»])$/iu.test(label)
      || /下一页|next\\s*page/iu.test(label);
  };
  const queryNextButtons = (scope) => {
    if (!scope || !scope.querySelectorAll) return [];
    const all = Array.from(scope.querySelectorAll(
      'button, a[href], [role="button"], [rel="next"], [data-page="next"]'
    )).filter(isNextButton);
    // 去重嵌套匹配（例如 button 包裹带 aria-label 的 span）
    return all.filter(el => !all.some(other => other !== el && other.contains?.(el)));
  };
  const extractPaginationText = (scope) => {
    if (!scope || !scope.querySelector) return '';
    const candidate = scope.matches?.('.pagination, [role="navigation"][aria-label*="page" i], [aria-label*="分页"]')
      ? scope
      : scope.querySelector('.pagination, [role="navigation"][aria-label*="page" i], [aria-label*="分页"]');
    return candidate ? clean(candidate.innerText || candidate.textContent || '').slice(0, 160) : '';
  };
  const countTablesInside = (scope, allTables) => {
    if (!scope || !scope.contains) return 0;
    let count = 0;
    for (const t of allTables) {
      if (scope === t || scope.contains(t)) count += 1;
    }
    return count;
  };
  const resolveButtonList = (buttons, scope) => {
    if (buttons.length === 0) return null;
    if (buttons.length > 1) return { state: 'ambiguous', paginationText: extractPaginationText(scope) };
    const btn = buttons[0];
    return {
      state: isDisabled(btn) ? 'end_bound' : 'bound_next',
      button: btn,
      paginationText: extractPaginationText(scope) || extractPaginationText(btn.parentElement),
    };
  };
  const isScrollableContainer = (el, table) => {
    if (!el || el.nodeType !== 1 || !isVisible(el)) return false;
    if (el.scrollHeight <= el.clientHeight + 8) return false;
    if (el === table) return true;
    const role = (el.getAttribute?.('role') || '').toLowerCase();
    if (role === 'grid' || role === 'table' || role === 'list' || el.classList?.contains?.('virtual-list')) return true;
    const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    if (!style) return String(el.getAttribute?.('style') || '').toLowerCase().includes('overflow');
    return /(?:auto|scroll|overlay)/iu.test(String(style.overflowY || style.overflow || ''));
  };
  const resolveTablePaginationBinding = (doc, table, allTables) => {
    const body = doc.body;
    // 1. 显式属性绑定（aria-controls / data-table / data-for）
    const tableId = table.getAttribute?.('id');
    if (tableId) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(tableId)
        : tableId.replace(/[^a-zA-Z0-9_-]/gu, '\\\\$&');
      const explicitScopes = Array.from(doc.querySelectorAll(
        '[aria-controls="' + escaped + '"], [data-table="' + escaped + '"], [data-for="' + escaped + '"]'
      )).filter(isVisible);
      const explicitButtons = [];
      for (const el of explicitScopes) {
        if (isNextButton(el)) explicitButtons.push(el);
        else explicitButtons.push(...queryNextButtons(el));
      }
      const uniqueExplicit = explicitButtons.filter((el, idx, arr) => arr.indexOf(el) === idx);
      const resolvedExplicit = resolveButtonList(uniqueExplicit, explicitScopes[0]);
      if (resolvedExplicit) return resolvedExplicit;
    }

    // 2. 专属祖先作用域（最多向上 6 层，且祖先内部仅包含当前这 1 张可见表格）
    let current = table.parentElement;
    let sharedAncestor = null;
    let exclusiveScrollEl = null;
    if (isScrollableContainer(table, table)) exclusiveScrollEl = table;
    let fallbackPaginationText = '';
    for (let depth = 0; depth < 6 && current && current !== doc.documentElement; depth++) {
      if (current === body && allTables.length > 1) {
        sharedAncestor = current;
        break;
      }
      const count = countTablesInside(current, allTables);
      if (count > 1) {
        sharedAncestor = current;
        break;
      }
      if (count === 1) {
        if (!fallbackPaginationText) fallbackPaginationText = extractPaginationText(current);
        if (!exclusiveScrollEl && current !== body && isScrollableContainer(current, table)) {
          exclusiveScrollEl = current;
        }
        const btns = queryNextButtons(current);
        const resolved = resolveButtonList(btns, current);
        if (resolved) return resolved;
      }
      if (current === body) break;
      current = current.parentElement;
    }

    // 3. 父元素含多张表时，仅当每张表各自紧邻专属分页兄弟（非末尾单一共享分页条）才绑定
    if (sharedAncestor && sharedAncestor === table.parentElement) {
      const siblingTables = allTables.filter(t => t.parentElement === sharedAncestor);
      const getDirectPagerSibling = (t) => {
        const next = t.nextElementSibling;
        if (!next || !isVisible(next)) return null;
        if (countTablesInside(next, allTables) > 0) return null;
        const btns = queryNextButtons(next);
        return btns.length > 0 ? { el: next, btns } : null;
      };
      const allHaveOwnPager = siblingTables.length > 1 && siblingTables.every(t => Boolean(getDirectPagerSibling(t)));
      const myPager = getDirectPagerSibling(table);
      if (allHaveOwnPager && myPager) {
        const resolved = resolveButtonList(myPager.btns, myPager.el);
        if (resolved) return resolved;
      }
    }

    // 4. 若处于多表共享容器内且存在不属于任何单表专属子树的游离下一页按钮，判为 ambiguous（绝不猜测）
    if (sharedAncestor && allTables.length > 1) {
      const allSharedButtons = queryNextButtons(sharedAncestor);
      if (allSharedButtons.length > 0) {
        const hasAmbiguousButton = allSharedButtons.some(btn => {
          let p = btn.parentElement;
          while (p && p !== sharedAncestor) {
            if (countTablesInside(p, allTables) === 1) return false;
            p = p.parentElement;
          }
          return true;
        });
        if (hasAmbiguousButton) {
          return { state: 'ambiguous', paginationText: fallbackPaginationText };
        }
      }
    }

    // 5. 单表文档才允许文档级唯一分页按钮回退
    if (allTables.length === 1 && body) {
      const docButtons = queryNextButtons(body);
      const resolved = resolveButtonList(docButtons, body);
      if (resolved) return resolved;
    }

    // 6. 仅操作目标表格自身或唯一包裹该表格的可滚动容器
    if (exclusiveScrollEl) {
      const canScroll = exclusiveScrollEl.scrollTop + exclusiveScrollEl.clientHeight < exclusiveScrollEl.scrollHeight - 4;
      return {
        state: canScroll ? 'bound_scroll' : 'end_bound',
        scrollEl: exclusiveScrollEl,
        paginationText: fallbackPaginationText,
      };
    }

    return { state: 'none', paginationText: fallbackPaginationText };
  };
  const extractRowIdentity = (el) => {
    if (!el || !el.getAttribute) return {};
    const keyAttrs = ['data-row-key', 'data-id', 'data-key', 'data-record-id', 'id'];
    let rowKey = undefined;
    for (const attr of keyAttrs) {
      const v = clean(el.getAttribute(attr) || '');
      if (v) { rowKey = v; break; }
    }
    let rowIndex = undefined;
    const rawIdx = Number(el.getAttribute('aria-rowindex'));
    if (Number.isInteger(rawIdx) && rawIdx > 0) rowIndex = rawIdx;
    const id = {};
    if (rowKey !== undefined) id.rowKey = rowKey;
    if (rowIndex !== undefined) id.rowIndex = rowIndex;
    return id;
  };
  const sanitizeRowIdentities = (items) => {
    const keyCounts = new Map();
    const indexCounts = new Map();
    for (const item of items) {
      if (item.rowKey !== undefined) keyCounts.set(item.rowKey, (keyCounts.get(item.rowKey) || 0) + 1);
      if (item.rowIndex !== undefined) indexCounts.set(item.rowIndex, (indexCounts.get(item.rowIndex) || 0) + 1);
    }
    const keyDup = Array.from(keyCounts.values()).some(c => c > 1);
    const indexDup = Array.from(indexCounts.values()).some(c => c > 1);
    return items.map(item => {
      const next = {};
      if (!keyDup && item.rowKey !== undefined) next.rowKey = item.rowKey;
      if (!indexDup && item.rowIndex !== undefined) next.rowIndex = item.rowIndex;
      return next;
    });
  };
`;

/** 固定静态只读函数：采集主文档与同源 iframe 内的结构化表格、行身份、分页绑定、加载状态与可滚动容器，绝不读取密码框或执行页面脚本。 */
async function collectDomSupplemental(send: SendCommand): Promise<DomSupplementalData | undefined> {
  try {
    const { result } = await send<{ result?: { value?: DomSupplementalData } }>('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const MAX_TABLES = ${maxTableCount};
        const MAX_ROWS = ${maxTableRows};
        const MAX_COLS = ${maxTableCols};
        const MAX_SCROLLS = ${maxScrollContainers};
        ${sharedTableBindingHelperJs}
        const isLoadingDoc = (doc) => {
          if (!doc) return false;
          if (doc.readyState === 'loading') return true;
          const busy = doc.querySelector('[aria-busy="true"], .skeleton, .loading, [data-loading="true"]');
          return Boolean(busy && isVisible(busy));
        };
        const tables = [];
        const tableBindings = [];
        const scrollContainers = [];
        const iframeSections = [];
        const visitedDocs = new Set();
        let loading = false;

        const scanDoc = (doc, frameName, frameUrl, framePath) => {
          if (!doc || visitedDocs.has(doc)) return;
          visitedDocs.add(doc);
          if (isLoadingDoc(doc)) loading = true;

          // 1. 原生 table 与 ARIA table/grid/treegrid
          const tableNodes = listVisibleTables(doc);
          for (let docTableIndex = 0; docTableIndex < tableNodes.length; docTableIndex++) {
            const node = tableNodes[docTableIndex];
            if (tables.length >= MAX_TABLES) break;
            const tag = (node.tagName || '').toLowerCase();
            let headers = [];
            let rows = [];
            let rowIdentitiesRaw = [];
            let caption = '';
            let virtualized = false;
            let totalRowsHint = null;
            const rowCountAttr = Number(node.getAttribute?.('aria-rowcount'));
            if (Number.isFinite(rowCountAttr) && rowCountAttr > 0) totalRowsHint = Math.trunc(rowCountAttr);

            if (tag === 'table') {
              caption = clean(node.querySelector('caption')?.textContent || '').slice(0, 120);
              const theadRows = node.querySelectorAll('thead tr');
              if (theadRows.length > 0) {
                headers = Array.from(theadRows[theadRows.length - 1].querySelectorAll('th, td'))
                  .slice(0, MAX_COLS).map(safeCellText);
              }
              const bodyRows = Array.from(node.querySelectorAll('tbody tr'));
              const fallbackRows = bodyRows.length > 0 ? bodyRows : Array.from(node.querySelectorAll('tr'));
              for (const tr of fallbackRows) {
                if (rows.length >= MAX_ROWS) break;
                if (!isVisible(tr)) continue;
                const thCells = Array.from(tr.querySelectorAll('th'));
                const tdCells = Array.from(tr.querySelectorAll('td'));
                if (!headers.length && thCells.length > 0 && tdCells.length === 0) {
                  headers = thCells.slice(0, MAX_COLS).map(safeCellText);
                  continue;
                }
                const cells = Array.from(tr.querySelectorAll('th, td')).slice(0, MAX_COLS).map(safeCellText);
                if (cells.some(Boolean)) {
                  rows.push(cells);
                  rowIdentitiesRaw.push(extractRowIdentity(tr));
                }
              }
            } else {
              const allRows = Array.from(node.querySelectorAll('[role="row"]')).filter(isVisible);
              for (const r of allRows) {
                if (rows.length >= MAX_ROWS) break;
                const colHeaders = Array.from(r.querySelectorAll('[role="columnheader"]'));
                if (colHeaders.length > 0 && !headers.length) {
                  headers = colHeaders.slice(0, MAX_COLS).map(safeCellText);
                  continue;
                }
                const cells = Array.from(r.querySelectorAll('[role="gridcell"], [role="cell"], [role="rowheader"]'))
                  .slice(0, MAX_COLS).map(safeCellText);
                if (cells.some(Boolean)) {
                  rows.push(cells);
                  rowIdentitiesRaw.push(extractRowIdentity(r));
                }
              }
            }

            if (totalRowsHint !== null && totalRowsHint > rows.length) virtualized = true;
            if (headers.length > 0 || rows.length > 0) {
              const bindingInfo = resolveTablePaginationBinding(doc, node, tableNodes);
              const pagination = bindingInfo.paginationText || '';
              const index = tables.length;
              tables.push({
                index,
                ...(frameName ? { frameName } : {}),
                ...(caption ? { caption } : {}),
                headers,
                rows,
                totalRowsHint,
                ...(virtualized ? { virtualized: true } : {}),
                ...(pagination ? { pagination } : {}),
              });
              tableBindings.push({
                index,
                framePath: [...framePath],
                docTableIndex,
                paginationBinding: bindingInfo.state,
                rowIdentities: sanitizeRowIdentities(rowIdentitiesRaw),
              });
            }
          }

          // 2. 可滚动容器（虚拟列表/长表格）
          if (scrollContainers.length < MAX_SCROLLS) {
            const candidates = doc.querySelectorAll('[role="list"], [role="grid"], [role="table"], [style*="overflow"], .virtual-list');
            for (const el of candidates) {
              if (scrollContainers.length >= MAX_SCROLLS) break;
              if (!isVisible(el)) continue;
              if (el.scrollHeight > el.clientHeight + 8) {
                const name = clean(el.getAttribute('aria-label') || el.id || el.className || el.tagName || 'scroll-container').slice(0, 80);
                scrollContainers.push({
                  ...(frameName ? { frameId: frameName } : {}),
                  name,
                  scrollTop: Math.round(el.scrollTop || 0),
                  scrollHeight: Math.round(el.scrollHeight || 0),
                  clientHeight: Math.round(el.clientHeight || 0),
                });
              }
            }
          }

          // 3. 递归扫描同源 iframe（记录精确 framePath）
          const frames = Array.from(doc.querySelectorAll('iframe, frame'));
          for (let frameIdx = 0; frameIdx < frames.length; frameIdx++) {
            const frame = frames[frameIdx];
            const name = clean(frame.getAttribute('title') || frame.getAttribute('name') || 'iframe').slice(0, 100);
            const url = String(frame.getAttribute('src') || '').slice(0, 300);
            try {
              const childDoc = frame.contentDocument;
              if (!childDoc || !childDoc.body) continue;
              const bodyText = clean(childDoc.body.innerText || childDoc.body.textContent || '').slice(0, 8000);
              if (bodyText) iframeSections.push({ name, url, text: bodyText });
              scanDoc(childDoc, name || url, url, [...framePath, frameIdx]);
            } catch {
              // 跨域 iframe 遵守同源策略，后续仅通过 CDP AXTree 做只读提取
            }
          }
        };

        scanDoc(document, '', '', []);
        const visibleTextFallback = clean(document.body?.innerText || '').slice(0, 8000);
        return { loading, tables, tableBindings, scrollContainers, iframeSections, visibleTextFallback };
      })()`,
    });
    return result?.value;
  } catch {
    return undefined;
  }
}

async function collectPageSnapshotOnce(
  send: SendCommand,
  page: { url: string; title: string },
  options: { includeValues?: boolean; frameId?: string } = {},
  frameTree?: FrameTreeNode,
): Promise<CollectedPageSnapshot> {
  const { nodes: mainNodes } = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree');
  const childFrames = flattenChildFrames(frameTree);
  const frameInfos: BrowserPageFrameInfo[] = [];
  const childFrameNodes: Array<{ frame: { frameId: string; name: string; url: string }; nodes: AxNode[] }> = [];
  for (const frame of childFrames) {
    if (options.frameId && frame.frameId !== options.frameId) continue;
    const childTree = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree', { frameId: frame.frameId })
      .catch(() => undefined);
    frameInfos.push({
      frameId: frame.frameId,
      name: frame.name,
      url: frame.url,
      accessible: Boolean(childTree?.nodes?.length),
    });
    if (childTree?.nodes?.length) childFrameNodes.push({ frame, nodes: childTree.nodes });
  }

  const includeValues = options.includeValues === true;
  const domSupplemental = await collectDomSupplemental(send);
  const sensitiveSets = includeValues
    ? await Promise.all([mainNodes, ...childFrameNodes.map(item => item.nodes)].map(nodes =>
      sensitiveDomBackendNodes(send, nodes)))
    : [];
  const buildBlocksFromAx = (nodes: AxNode[], domSensitive: ReadonlySet<number>) => {
    const parents = new Map(nodes.flatMap(node => node.nodeId ? [[node.nodeId, node] as const] : []));
    const orderedNodes = documentOrderedNodes(nodes);
    const list = orderedNodes
      .map((node, order) => contentBlock(node, order, parents, includeValues, domSensitive))
      .filter((block): block is ContentBlock => Boolean(block));
    const red = includeValues ? [] : pageRedactions(orderedNodes, parents);
    return { list, red };
  };

  const mainResult = options.frameId
    ? { list: [] as ContentBlock[], red: [] as BrowserPageRedaction[] }
    : buildBlocksFromAx(mainNodes, sensitiveSets[0] ?? new Set());
  const blocks: ContentBlock[] = [...mainResult.list];
  const redactionSet = new Set<BrowserPageRedaction>(mainResult.red);

  // 合入子帧 AXTree 文本
  for (const [index, { frame, nodes }] of childFrameNodes.entries()) {
    const childResult = buildBlocksFromAx(nodes, sensitiveSets[index + 1] ?? new Set());
    for (const r of childResult.red) redactionSet.add(r);
    if (childResult.list.length > 0) {
      blocks.push({
        kind: 'heading',
        text: `[iframe: ${frame.name || frame.url || frame.frameId}]`,
        role: 'heading',
        order: blocks.length,
        level: 3,
      });
      blocks.push(...childResult.list);
    }
  }
  const redactions = [...redactionSet];

  // 把结构化表格文本和同源 iframe 补充文本融合到正文，解决“只能看到骨架、看不到动态表格/子帧”的问题
  const existingJoined = blocks.map(b => b.text).join('\n');
  const tables = domSupplemental?.tables ?? [];
  for (const table of tables) {
    const sampleCell = table.rows[0]?.find(cell => cell.length >= 2 && cell !== '[敏感字段已隐藏]');
    const alreadyPresent = sampleCell ? existingJoined.includes(sampleCell) : false;
    if (!alreadyPresent) {
      const title = table.caption || (table.frameName ? `表格（${table.frameName}）` : `表格 ${table.index + 1}`);
      blocks.push({ kind: 'heading', text: `[${title}]`, role: 'heading', order: blocks.length, level: 3 });
      if (table.headers.length > 0) {
        blocks.push({ kind: 'text', text: table.headers.join(' | '), role: 'StaticText', order: blocks.length, level: null });
      }
      for (const row of table.rows) {
        blocks.push({ kind: 'text', text: row.join(' | '), role: 'StaticText', order: blocks.length, level: null });
      }
      if (table.pagination) {
        blocks.push({ kind: 'text', text: `[分页] ${table.pagination}`, role: 'StaticText', order: blocks.length, level: null });
      }
    }
  }
  // 补充同源 iframe 文本（防止子帧未通过 AXTree 暴露全部文本）
  for (const section of domSupplemental?.iframeSections ?? []) {
    const snippet = section.text.slice(0, 60);
    if (snippet && !existingJoined.includes(snippet) && !blocks.some(b => b.text.includes(snippet))) {
      blocks.push({
        kind: 'heading',
        text: `[iframe: ${section.name || section.url}]`,
        role: 'heading',
        order: blocks.length,
        level: 3,
      });
      blocks.push({ kind: 'text', text: section.text, role: 'StaticText', order: blocks.length, level: null });
    }
  }
  // AXTree 几乎为空但 DOM 有可见正文时，用可见正文兜底
  if (blocks.length === 0 && domSupplemental?.visibleTextFallback) {
    blocks.push({
      kind: 'text',
      text: domSupplemental.visibleTextFallback,
      role: 'StaticText',
      order: 0,
      level: null,
    });
  }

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
    ...(tables.length > 0 ? { tables } : {}),
    ...(domSupplemental?.tableBindings?.length ? { tableBindings: domSupplemental.tableBindings } : {}),
    ...(frameInfos.length > 0 ? { frames: frameInfos } : {}),
    ...(domSupplemental ? { loading: domSupplemental.loading } : {}),
    ...(domSupplemental?.scrollContainers?.length ? { scrollContainers: domSupplemental.scrollContainers } : {}),
  };
}

export async function collectPageSnapshot(
  send: SendCommand,
  page: { url: string; title: string },
  options: { includeValues?: boolean; frameId?: string } = {},
): Promise<CollectedPageSnapshot> {
  let pageMeta = page;
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await observeFrameTree(send);
    if (attempt > 0) pageMeta = await currentPageMeta(send, page, before.tree);
    const snapshot = await collectPageSnapshotOnce(send, pageMeta, options, before.tree);
    const after = await observeFrameTree(send);
    const stable = before.signature === undefined
      ? after.signature === undefined
      : before.signature === after.signature;
    if (stable) return snapshot;
  }
  throw new ApiError(40901, '页面在读取期间发生变化，请重新读取网页');
}

function hasReliableMeta(
  meta: TableRowIdentity[] | undefined,
  length: number,
): meta is TableRowIdentity[] {
  if (!meta || meta.length !== length || length === 0) return false;
  return meta.every(item => (typeof item?.rowKey === 'string' && item.rowKey.length > 0)
    || (typeof item?.rowIndex === 'number' && Number.isInteger(item.rowIndex) && item.rowIndex > 0));
}

function rowIdentityToken(item: TableRowIdentity | undefined): string | undefined {
  if (!item) return undefined;
  if (typeof item.rowKey === 'string' && item.rowKey.length > 0) return `k:${item.rowKey}`;
  if (typeof item.rowIndex === 'number' && Number.isInteger(item.rowIndex) && item.rowIndex > 0) {
    return `i:${item.rowIndex}`;
  }
  return undefined;
}

/**
 * 合并分页或虚拟滚动表格数据：
 * - mode === 'pagination'（真实分页）：默认全量顺序保留全部行，不推测 rowKey/rowIndex 的全局唯一性，确保任何重编号或重复记录都不丢行；
 * - mode === 'virtual_scroll'（虚拟滚动，默认兼容）：优先按可靠 rowKey/rowIndex 精准去重；无可靠标识时仅在连续重叠 >= 2 行时合并重叠，避免单行巧合误删。
 */
export function mergePaginatedTableRows(
  existing: string[][],
  incoming: string[][],
  options: MergePaginatedRowsOptions = {},
): { rows: string[][]; deduped: boolean; meta: TableRowIdentity[]; identityReliable: boolean } {
  const mode = options.mode ?? 'virtual_scroll';
  const existingMeta: TableRowIdentity[] = options.existingMeta ?? existing.map(() => ({}));
  const incomingMeta: TableRowIdentity[] = options.incomingMeta ?? incoming.map(() => ({}));
  if (!existing.length) {
    return {
      rows: incoming.map(r => [...r]),
      deduped: false,
      meta: incomingMeta.map(m => ({ ...m })),
      identityReliable: mode !== 'pagination' && hasReliableMeta(options.incomingMeta, incoming.length),
    };
  }
  if (!incoming.length) {
    return {
      rows: existing,
      deduped: false,
      meta: existingMeta.map(m => ({ ...m })),
      identityReliable: mode !== 'pagination' && hasReliableMeta(options.existingMeta, existing.length),
    };
  }

  // 真实分页默认全量保留，绝不推测行标识全局唯一性（包括末页只有 1 条且重新编号的情况）。
  if (mode === 'pagination') {
    return {
      rows: [...existing.map(r => [...r]), ...incoming.map(r => [...r])],
      deduped: false,
      meta: [...existingMeta.map(m => ({ ...m })), ...incomingMeta.map(m => ({ ...m }))],
      identityReliable: false,
    };
  }

  const rowTextSig = (row: string[]) => JSON.stringify(row);
  const reliableBoth = hasReliableMeta(options.existingMeta, existing.length)
    && hasReliableMeta(options.incomingMeta, incoming.length);

  if (reliableBoth) {
    const seen = new Map<string, string>();
    for (let i = 0; i < existing.length; i++) {
      const token = rowIdentityToken(existingMeta[i]);
      if (token) seen.set(token, rowTextSig(existing[i]));
    }
    const nextRows = existing.map(r => [...r]);
    const nextMeta = existingMeta.map(m => ({ ...m }));
    let deduped = false;
    for (let i = 0; i < incoming.length; i++) {
      const token = rowIdentityToken(incomingMeta[i]);
      const sig = rowTextSig(incoming[i]);
      if (token && seen.has(token) && seen.get(token) === sig) {
        deduped = true;
        continue;
      }
      if (token && !seen.has(token)) seen.set(token, sig);
      nextRows.push([...incoming[i]]);
      nextMeta.push({ ...incomingMeta[i] });
    }
    return { rows: nextRows, deduped, meta: nextMeta, identityReliable: true };
  }

  // 虚拟滚动无可靠行标识时，仅合并首尾连续重叠 >= 2 行的切片，避免单行偶发文本碰撞误删合法记录。
  const maxOverlap = Math.min(existing.length, incoming.length);
  for (let overlap = maxOverlap; overlap >= 2; overlap--) {
    let matched = true;
    for (let i = 0; i < overlap; i++) {
      if (rowTextSig(existing[existing.length - overlap + i]) !== rowTextSig(incoming[i])) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return {
        rows: [...existing.map(r => [...r]), ...incoming.slice(overlap).map(r => [...r])],
        deduped: true,
        meta: [...existingMeta.map(m => ({ ...m })), ...incomingMeta.slice(overlap).map(m => ({ ...m }))],
        identityReliable: false,
      };
    }
  }
  return {
    rows: [...existing.map(r => [...r]), ...incoming.map(r => [...r])],
    deduped: false,
    meta: [...existingMeta.map(m => ({ ...m })), ...incomingMeta.map(m => ({ ...m }))],
    identityReliable: false,
  };
}

/** 固定静态函数：仅在目标 framePath 与 docTableIndex 严格绑定的作用域内点击“下一页”或滚动所属容器，归属不明时返回 ambiguous 不猜测。 */
export async function advanceTablePagination(
  send: SendCommand,
  target: { framePath: number[]; docTableIndex: number },
): Promise<'clicked_next' | 'scrolled' | 'end' | 'ambiguous' | 'missing'> {
  try {
    const safePath = JSON.stringify(target.framePath);
    const safeIndex = Math.trunc(target.docTableIndex);
    const { result } = await send<{ result?: { value?: 'clicked_next' | 'scrolled' | 'end' | 'ambiguous' | 'missing' } }>('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        ${sharedTableBindingHelperJs}
        const framePath = ${safePath};
        const docTableIndex = ${safeIndex};
        let targetDoc = document;
        for (const frameIdx of framePath) {
          const frames = targetDoc.querySelectorAll('iframe, frame');
          const frame = frames[frameIdx];
          if (!frame) return 'missing';
          try {
            if (!frame.contentDocument) return 'missing';
            targetDoc = frame.contentDocument;
          } catch {
            return 'missing';
          }
        }
        const allTables = listVisibleTables(targetDoc);
        const table = allTables[docTableIndex];
        if (!table) return 'missing';
        const binding = resolveTablePaginationBinding(targetDoc, table, allTables);
        if (binding.state === 'ambiguous') return 'ambiguous';
        if (binding.state === 'bound_next' && binding.button) {
          binding.button.click();
          return 'clicked_next';
        }
        if (binding.state === 'bound_scroll' && binding.scrollEl) {
          const el = binding.scrollEl;
          el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + Math.max(120, Math.floor(el.clientHeight * 0.85)));
          return 'scrolled';
        }
        return 'end';
      })()`,
    });
    return result?.value ?? 'missing';
  } catch {
    return 'missing';
  }
}

function sameFramePath(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function findBoundTable(
  snapshot: CollectedPageSnapshot,
  binding: TablePaginationBinding,
): { table: BrowserPageTable; binding: TablePaginationBinding } | undefined {
  const matchedBinding = snapshot.tableBindings?.find(
    item => sameFramePath(item.framePath, binding.framePath) && item.docTableIndex === binding.docTableIndex,
  );
  if (!matchedBinding) return undefined;
  const table = snapshot.tables?.find(t => t.index === matchedBinding.index);
  if (!table) return undefined;
  return { table, binding: matchedBinding };
}

/**
 * 在浏览器内部自动翻页或滚动虚拟容器读取完整表格：
 * - 单次工具调用即可拉齐多页表格数据，显著减少模型往返次数与 Token；
 * - 严格绑定目标表格、分页控件与所在同源 frame，归属歧义或表头变更时停止并返回部分结果；
 * - 区分真实分页与虚拟滚动，绝不仅凭文本去重丢失跨页相同内容的合法记录。
 */
export async function collectPaginatedTables(
  send: SendCommand,
  page: { url: string; title: string },
  options: { maxPages?: number; tableIndex?: number; timeoutMs?: number; includeValues?: boolean; frameId?: string } = {},
): Promise<CollectedPageSnapshot> {
  const maxPages = Math.min(20, Math.max(1, Math.trunc(options.maxPages ?? 10)));
  const maxTotalRows = 2_000;
  const deadline = Date.now() + Math.min(15_000, Math.max(1_000, options.timeoutMs ?? 15_000));
  const first = await collectPageSnapshot(send, page, { includeValues: options.includeValues, frameId: options.frameId });
  const hasExplicitTableIndex = options.tableIndex !== undefined;
  const targetIndex = options.tableIndex ?? 0;
  const baseTable = hasExplicitTableIndex
    ? first.tables?.find(t => t.index === targetIndex)
    : (first.tables?.find(t => t.index === 0) ?? first.tables?.[0]);
  if (!baseTable) return first;

  const baseBinding = first.tableBindings?.find(b => b.index === baseTable.index);
  // 若缺少精确绑定信息或分页控件归属存在歧义，立即返回部分结果，绝不猜测推进非目标表格。
  if (!baseBinding || baseBinding.paginationBinding === 'ambiguous') {
    const partialTable: BrowserPageTable = {
      ...baseTable,
      pagesRead: 1,
      completeness: baseBinding?.paginationBinding === 'ambiguous'
        ? 'partial'
        : (baseTable.totalRowsHint !== null
          ? (baseTable.rows.length >= baseTable.totalRowsHint ? 'complete' : 'partial')
          : 'unknown'),
    };
    const updatedTables = (first.tables ?? [baseTable]).map(t => (t.index === baseTable.index ? partialTable : t));
    return { ...first, tables: updatedTables };
  }

  let mergedRows = baseTable.rows.map(r => [...r]);
  let mergedMeta: TableRowIdentity[] = baseBinding.rowIdentities.map(m => ({ ...m }));
  let deduped = false;
  let pagesRead = 1;
  let lastPageSig = JSON.stringify(baseTable.rows);
  let lastPageIdSig = JSON.stringify(baseBinding.rowIdentities);
  let lastPagination = baseTable.pagination;
  const baseHeadersSig = JSON.stringify(baseTable.headers);
  let stoppedReason: 'end' | 'budget' | 'unchanged' | 'ambiguous' = 'end';
  let totalRowsHint = baseTable.totalRowsHint;

  while (pagesRead < maxPages && mergedRows.length < maxTotalRows && Date.now() < deadline) {
    if (baseBinding.paginationBinding === 'none') {
      stoppedReason = 'end';
      break;
    }
    const step = await advanceTablePagination(send, {
      framePath: baseBinding.framePath,
      docTableIndex: baseBinding.docTableIndex,
    });
    if (step === 'end') {
      stoppedReason = 'end';
      break;
    }
    if (step === 'ambiguous' || step === 'missing') {
      stoppedReason = 'ambiguous';
      break;
    }
    const mergeMode = step === 'clicked_next' ? 'pagination' : 'virtual_scroll';

    // 等待异步翻页/渲染完成
    let changed = false;
    let nextMatch: { table: BrowserPageTable; binding: TablePaginationBinding } | undefined;
    const waitEnd = Math.min(deadline, Date.now() + 2_500);
    while (Date.now() < waitEnd) {
      await new Promise<void>(resolve => setTimeout(resolve, 90));
      const candidate = await collectPageSnapshot(send, page, { includeValues: options.includeValues, frameId: options.frameId });
      const found = findBoundTable(candidate, baseBinding);
      if (!found) continue;
      const sig = JSON.stringify(found.table.rows);
      const idSig = JSON.stringify(found.binding.rowIdentities);
      const paginationChanged = Boolean(found.table.pagination && found.table.pagination !== lastPagination);
      if (sig !== lastPageSig || idSig !== lastPageIdSig || paginationChanged) {
        if (!candidate.loading) {
          nextMatch = found;
          changed = true;
          break;
        }
      }
    }
    if (!changed || !nextMatch) {
      stoppedReason = 'unchanged';
      break;
    }
    // 校验目标表格表头未被页面跳转或 DOM 重排污染
    if (JSON.stringify(nextMatch.table.headers) !== baseHeadersSig) {
      stoppedReason = 'ambiguous';
      break;
    }
    const nextSig = JSON.stringify(nextMatch.table.rows);
    const nextIdSig = JSON.stringify(nextMatch.binding.rowIdentities);
    const paginationChanged = Boolean(nextMatch.table.pagination && nextMatch.table.pagination !== lastPagination);
    if (nextSig === lastPageSig && nextIdSig === lastPageIdSig && !paginationChanged) {
      stoppedReason = 'unchanged';
      break;
    }
    pagesRead += 1;
    lastPageSig = nextSig;
    lastPageIdSig = nextIdSig;
    lastPagination = nextMatch.table.pagination ?? lastPagination;
    if (nextMatch.table.totalRowsHint !== null && nextMatch.table.totalRowsHint > (totalRowsHint ?? 0)) {
      totalRowsHint = nextMatch.table.totalRowsHint;
    }
    const merged = mergePaginatedTableRows(mergedRows, nextMatch.table.rows, {
      mode: mergeMode,
      existingMeta: mergedMeta,
      incomingMeta: nextMatch.binding.rowIdentities,
    });
    mergedRows = merged.rows.slice(0, maxTotalRows);
    mergedMeta = merged.meta.slice(0, maxTotalRows);
    deduped = deduped || merged.deduped;
  }

  if (stoppedReason !== 'ambiguous' && (pagesRead >= maxPages || mergedRows.length >= maxTotalRows || Date.now() >= deadline)) {
    stoppedReason = totalRowsHint !== null && mergedRows.length >= totalRowsHint ? 'end' : 'budget';
  }

  const completeness: BrowserPageTable['completeness'] =
    stoppedReason === 'budget' || stoppedReason === 'ambiguous'
      ? 'partial'
      : totalRowsHint !== null
        ? (mergedRows.length >= totalRowsHint ? 'complete' : 'partial')
        : 'unknown';

  const updatedTable: BrowserPageTable = {
    ...baseTable,
    rows: mergedRows,
    totalRowsHint,
    pagesRead,
    completeness,
    ...(deduped ? { deduped: true } : {}),
    ...(lastPagination ? { pagination: lastPagination } : {}),
  };
  const updatedTables = (first.tables ?? [baseTable]).map(t => (t.index === baseTable.index ? updatedTable : t));
  return { ...first, tables: updatedTables };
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
  options: {
    offset?: number;
    maxChars?: number;
    query?: string;
    matchOffset?: number;
    includeValues?: boolean;
    tableIndex?: number;
    format?: 'full' | 'tables_only' | 'compact';
  } = {},
  snapshotId?: string,
): BrowserPageContent {
  const format = options.format ?? 'full';
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const maxChars = clampPageRead(options.maxChars, format === 'compact' ? 3_000 : 8_000, 500, 16_000);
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
  const tables = firstPage && snapshot.tables?.length
    ? (options.tableIndex !== undefined
        ? snapshot.tables.filter(t => t.index === options.tableIndex)
        : snapshot.tables)
    : undefined;
  const tablesOnly = format === 'tables_only' && Boolean(tables?.length);
  const compactSummary = tablesOnly
    ? tables!.map(t => `表格#${t.index}：${t.headers.join(' | ')}（共 ${t.rows.length} 行${t.pagesRead ? `，已读 ${t.pagesRead} 页` : ''}${t.completeness ? `，${t.completeness}` : ''}）`).join('\n')
    : '';
  return {
    url: snapshot.url,
    title: snapshot.title,
    text: tablesOnly ? compactSummary : codePoints.slice(start, end).join(''),
    viewportText: tablesOnly ? '' : (firstPage ? (format === 'compact' ? snapshot.viewportText.slice(0, 1_500) : snapshot.viewportText) : ''),
    viewportOffset: tablesOnly ? null : (firstPage ? snapshot.viewportOffset : null),
    ...(snapshotId ? { snapshotId } : {}),
    capturedAt: snapshot.capturedAt,
    includesValues: snapshot.includesValues,
    redactions: [...snapshot.redactions],
    offset: tablesOnly ? 0 : start,
    totalChars: snapshot.totalChars,
    nextOffset: tablesOnly ? null : (end < codePoints.length ? end : null),
    sourceTruncated: snapshot.sourceTruncated,
    headings: tablesOnly ? [] : (firstPage ? snapshot.headings.map(item => ({ ...item })) : []),
    links: tablesOnly ? [] : (firstPage ? snapshot.links.map(item => ({ ...item })) : []),
    ...(firstPage && tables?.length ? { tables: tables.map(t => ({ ...t, headers: [...t.headers], rows: t.rows.map(r => [...r]) })) } : {}),
    ...(firstPage && snapshot.frames?.length ? { frames: snapshot.frames.map(f => ({ ...f })) } : {}),
    ...(firstPage && snapshot.loading !== undefined ? { loading: snapshot.loading } : {}),
    ...(firstPage && snapshot.scrollContainers?.length ? { scrollContainers: snapshot.scrollContainers.map(c => ({ ...c })) } : {}),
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
  | { state: 'dispatched'; fields?: BrowserFormFieldReceipt[]; relocated?: boolean }
  | { state: 'not_dispatched' | 'unknown'; error: string; fields?: BrowserFormFieldReceipt[]; relocated?: boolean };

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

type SelectOptionReceipt =
  | { state: 'dispatched' }
  | { state: 'not_dispatched'; error: string }
  | { state: 'unknown'; error: string; mismatch?: boolean }
  | { state: 'stopped'; error: string };

type PreDispatchGuard = () => Promise<string | undefined> | string | undefined;
type StoppedDispatchReceipt = { state: 'stopped'; error: string };

async function runPreDispatchGuard(beforeDispatch?: PreDispatchGuard): Promise<string | undefined> {
  if (!beforeDispatch) return;
  try {
    return await beforeDispatch();
  } catch (error) {
    return failureText(error);
  }
}

async function focusElementForDispatch(send: SendCommand, backendNodeId: number): Promise<boolean> {
  let objectId: string | undefined;
  try {
    const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
    objectId = object.objectId;
  } catch {
    return false;
  }
  if (!objectId) return false;
  try {
    const { result, exceptionDetails } = await send<{
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    }>('Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function focusElementForDispatch() {
        if (this.isConnected !== true || typeof this.focus !== 'function') return false;
        this.focus({ preventScroll: true });
        return this.isConnected === true;
      }`,
    });
    return !exceptionDetails && result?.value === true;
  } catch {
    return false;
  } finally {
    await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

// macOS 的原生菜单不会可靠响应后台窗口的方向键。只在已观察到的 select 上
// 执行固定动作，选项文本始终作为 CDP 数据传递，不拼接到函数中。
async function selectOption(
  send: SendCommand,
  backendNodeId: number,
  text: string,
  beforeDispatch?: PreDispatchGuard,
): Promise<SelectOptionReceipt> {
  let objectId: string | undefined;
  try {
    try {
      const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
      objectId = object.objectId;
    } catch {
      return { state: 'not_dispatched', error: '下拉元素查询失败，未执行选择' };
    }
    if (!objectId) return { state: 'not_dispatched', error: '下拉元素已失效，未执行选择' };
    if (!(await focusElementForDispatch(send, backendNodeId))) {
      return { state: 'not_dispatched', error: '下拉元素无法聚焦，未执行选择' };
    }
    const stopped = await runPreDispatchGuard(beforeDispatch);
    if (stopped) return { state: 'stopped', error: stopped };

    let outcome: { result?: { value?: unknown }; exceptionDetails?: unknown };
    try {
      outcome = await send('Runtime.callFunctionOn', {
        objectId, arguments: [{ value: text }], returnByValue: true,
        functionDeclaration: `function (text) {
          if (!this.isConnected || this.matches(':disabled')) return { dispatched: false };
          const option = Array.from(this.options ?? []).find(item =>
            !item.matches(':disabled') && (item.value === text || item.label === text));
          if (!option) return { dispatched: false };
          if (!this.isConnected || !this.contains(option) || option.matches(':disabled')) return { dispatched: false };
          this.selectedIndex = option.index;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return { dispatched: true };
        }`,
      });
    } catch (error) {
      const failure = dispatchFailure(error, false);
      if (failure.state === 'not_dispatched') return { state: 'not_dispatched', error: failure.error! };
      return { state: 'unknown', error: failure.state === 'unknown' ? failure.error! : failureText(error) };
    }
    if (outcome.exceptionDetails) {
      return { state: 'unknown', error: '下拉选择执行中断，无法确认是否已触发选择事件' };
    }
    const value = outcome.result?.value;
    const dispatched = value === true || (typeof value === 'object' && value !== null &&
      (value as { dispatched?: unknown }).dispatched === true);
    const unavailable = value === false || (typeof value === 'object' && value !== null &&
      (value as { dispatched?: unknown }).dispatched === false);
    if (!dispatched) {
      return unavailable
        ? { state: 'not_dispatched', error: '下拉元素中未找到可用选项或选择未生效' }
        : { state: 'unknown', error: '下拉选择返回结果无效，无法确认是否已触发选择事件' };
    }

    let verified: { result?: { value?: { connected?: boolean; matched?: boolean } }; exceptionDetails?: unknown };
    try {
      verified = await send('Runtime.callFunctionOn', {
        objectId, arguments: [{ value: text }], returnByValue: true,
        functionDeclaration: `function (text) {
          if (!this.isConnected) return { connected: false, matched: false };
          const selected = Array.from(this.selectedOptions ?? []).some(item => item.value === text || item.label === text);
          return { connected: true, matched: selected };
        }`,
      });
    } catch {
      return { state: 'unknown', error: '下拉选择已派发，但无法读取结果' };
    }
    if (verified.exceptionDetails) {
      return { state: 'unknown', error: '下拉选择已派发，但回读校验异常' };
    }
    if (verified.result?.value?.connected !== true) {
      return { state: 'unknown', error: '下拉选择已派发，但目标控件已脱离页面' };
    }
    return verified.result?.value?.matched === true
      ? { state: 'dispatched' }
      : { state: 'unknown', error: '下拉选择事件已派发，但选项未保持为预期结果', mismatch: true };
  } finally {
    if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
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

async function clickElement(
  send: SendCommand,
  backendNodeId: number,
  beforeDispatch?: PreDispatchGuard,
): Promise<BrowserDispatchReceipt | StoppedDispatchReceipt> {
  if (beforeDispatch) {
    if (!(await focusElementForDispatch(send, backendNodeId))) {
      return { state: 'not_dispatched', error: '目标元素无法聚焦，未执行点击' };
    }
  }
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
  if (beforeDispatch) {
    const stopped = await runPreDispatchGuard(beforeDispatch);
    if (stopped) return { state: 'stopped', error: stopped };
  }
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
  if (!(await focusElementForDispatch(send, backendNodeId))) return { connected: false, hadValue: false };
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

/** 检查当前页面（含同源 iframe）是否命中指定等待条件，所有条件参数仅作为 CDP 数据传递。 */
export async function pageMatchesWaitCondition(
  send: SendCommand,
  condition: Pick<BrowserWaitCondition, 'text' | 'textGone' | 'selector'>,
): Promise<{ textOk: boolean; textGoneOk: boolean; selectorOk: boolean; loading: boolean }> {
  const { result } = await send<{ result?: { value?: { textOk: boolean; textGoneOk: boolean; selectorOk: boolean; loading: boolean } } }>('Runtime.evaluate', {
    returnByValue: true,
    expression: `((text, textGone, selector) => {
      const visited = new Set();
      let combinedText = '';
      let selectorFound = !selector;
      let loading = false;
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
        const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
        if (!style) return true;
        return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
      };
      const scan = (doc) => {
        if (!doc || visited.has(doc)) return;
        visited.add(doc);
        if (doc.readyState === 'loading') loading = true;
        const busy = doc.querySelector('[aria-busy="true"], .skeleton, .loading, [data-loading="true"]');
        if (busy && isVisible(busy)) loading = true;
        combinedText += '\\n' + (doc.body?.innerText ?? doc.body?.textContent ?? '');
        if (!selectorFound && selector) {
          try {
            const matched = doc.querySelector(selector);
            if (matched && isVisible(matched)) selectorFound = true;
          } catch {}
        }
        for (const frame of doc.querySelectorAll('iframe, frame')) {
          try { scan(frame.contentDocument); } catch {}
        }
      };
      scan(document);
      return {
        textOk: !text || combinedText.includes(text),
        textGoneOk: !textGone || !combinedText.includes(textGone),
        selectorOk: selectorFound,
        loading,
      };
    })(${JSON.stringify(condition.text ?? '')}, ${JSON.stringify(condition.textGone ?? '')}, ${JSON.stringify(condition.selector ?? '')})`,
  }).catch(() => ({ result: { value: undefined } }));
  if (result?.value) return result.value;
  // 兼容只支持 DOM.getDocument + Runtime.callFunctionOn 的模拟环境
  const textOk = !condition.text || await pageContainsText(send, condition.text);
  const textGoneOk = !condition.textGone || !(await pageContainsText(send, condition.textGone));
  return { textOk, textGoneOk, selectorOk: !condition.selector, loading: false };
}

/**
 * 轻量等待页面加载与异步表格/骨架屏稳定：
 * - 已静态就绪且无加载指示的页面 <150ms 立即返回；
 * - 发现 [aria-busy="true"]/.skeleton/.loading 或 readyState==='loading' 时持续等待至收敛或超时。
 */
export async function waitForPageStable(
  send: SendCommand,
  options: { timeoutMs?: number; stableMs?: number } = {},
): Promise<{ settled: boolean; elapsedMs: number; loading: boolean }> {
  const timeoutMs = Math.min(15_000, Math.max(0, options.timeoutMs ?? 2_000));
  const stableMs = Math.min(2_000, Math.max(50, options.stableMs ?? 120));
  const startedAt = Date.now();
  if (timeoutMs === 0) return { settled: true, elapsedMs: 0, loading: false };
  let lastDigest = '';
  let stableSince = 0;
  let lastLoading = false;
  for (;;) {
    const snap = await send<{ result?: { value?: { ready: string; loading: boolean; digest: string } } }>('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const isVisible = (el) => {
          if (!el || el.nodeType !== 1) return false;
          if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
          const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
          if (!style) return true;
          return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
        };
        const busy = document.querySelector('[aria-busy="true"], .skeleton, .loading, [data-loading="true"]');
        const loading = document.readyState === 'loading' || Boolean(busy && isVisible(busy));
        const textLen = (document.body?.innerText || '').length;
        const rowCount = document.querySelectorAll('tr, [role="row"]').length;
        let iframeCount = 0;
        let iframeReady = true;
        for (const f of document.querySelectorAll('iframe, frame')) {
          iframeCount++;
          try {
            if (f.contentDocument && f.contentDocument.readyState === 'loading') iframeReady = false;
          } catch {}
        }
        return {
          ready: document.readyState,
          loading: loading || !iframeReady,
          digest: document.readyState + ':' + textLen + ':' + rowCount + ':' + iframeCount,
        };
      })()`,
    }).catch(() => undefined);
    const value = snap?.result?.value;
    if (!value) return { settled: true, elapsedMs: Date.now() - startedAt, loading: false };
    lastLoading = value.loading;
    const now = Date.now();
    if (!value.loading && value.ready !== 'loading') {
      if (value.digest === lastDigest) {
        if (stableSince && now - stableSince >= stableMs) {
          return { settled: true, elapsedMs: now - startedAt, loading: false };
        }
      } else {
        lastDigest = value.digest;
        stableSince = now;
      }
    } else {
      lastDigest = value.digest;
      stableSince = 0;
    }
    const remaining = timeoutMs - (now - startedAt);
    if (remaining <= 0) return { settled: !lastLoading, elapsedMs: now - startedAt, loading: lastLoading };
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(60, remaining)));
  }
}

/**
 * 元素失效后的安全重定位：仅当同一 frame、同一 role、非空 name 与同一 tag 的启用非敏感元素
 * 在当前页面严格唯一时返回新 backendNodeId；若 0 个或多个匹配则返回 undefined（绝不猜测）。
 */
async function relocateUniqueTarget(send: SendCommand, target: BrowserTarget): Promise<number | undefined> {
  const locator = target.locator;
  if (!locator || !locator.name || !locator.role) return undefined;
  try {
    const { nodes } = await send<{ nodes: AxNode[] }>(
      'Accessibility.getFullAXTree',
      locator.frameId ? { frameId: locator.frameId } : undefined,
    );
    const matches = nodes.filter(ax =>
      !ax.ignored &&
      ax.backendDOMNodeId &&
      ax.role?.value === locator.role &&
      (ax.name?.value ?? '').slice(0, 256) === locator.name &&
      axBoolProp(ax, 'disabled') !== true,
    );
    if (matches.length !== 1) return undefined;
    const candidateId = matches[0].backendDOMNodeId!;
    const { node } = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId: candidateId });
    if (locator.tag && node.localName !== locator.tag) return undefined;
    if (attribute(node, 'type')?.toLowerCase() === 'password'
      || attribute(node, 'autocomplete')?.toLowerCase() === 'one-time-code') {
      return undefined;
    }
    return candidateId;
  } catch {
    return undefined;
  }
}

// 删除未使用的 isElementConnected 辅助函数，避免 ESLint no-unused-vars 报错。
/** 滚动指定的可滚动容器（用于虚拟列表或内嵌表格分页）。 */
async function scrollContainerElement(
  send: SendCommand,
  backendNodeId: number,
  deltaX: number,
  deltaY: number,
): Promise<BrowserDispatchReceipt> {
  let objectId: string | undefined;
  try {
    const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
    objectId = object.objectId;
    if (!objectId) return { state: 'not_dispatched', error: '滚动容器已失效，未执行滚动' };
    const { result } = await send<{ result?: { value?: { ok: boolean; scrollTop?: number; scrollHeight?: number; clientHeight?: number } } }>('Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: deltaX }, { value: deltaY }],
      returnByValue: true,
      functionDeclaration: `function (dx, dy) {
        if (!this.isConnected) return { ok: false };
        let el = this;
        while (el && el.nodeType === 1) {
          if (el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2) break;
          el = el.parentElement;
        }
        if (!el || el.nodeType !== 1) return { ok: false };
        if (typeof el.scrollBy === 'function') el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        else { el.scrollLeft += dx; el.scrollTop += dy; }
        return { ok: true, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      }`,
    });
    if (result?.value?.ok === true) return { state: 'dispatched' };
    return { state: 'not_dispatched', error: '目标元素及其祖先不是可滚动容器' };
  } catch (error) {
    return dispatchFailure(error, false);
  } finally {
    if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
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

type FormOwnership = 'same' | 'different_document' | 'missing_form' | 'different_form' | 'unconfirmed';

interface BatchFormOwnership {
  verify(backendNodeId: number): Promise<boolean>;
  release(): Promise<void>;
}

async function prepareBatchFormOwnership(
  send: SendCommand,
  prepared: Array<{ field: BrowserFormField; target: BrowserTarget }>,
): Promise<BatchFormOwnership | undefined> {
  if (prepared.length < 2) return;
  const objectIds: string[] = [];
  let formObjectId: string | undefined;
  let outcome: FormOwnership = 'unconfirmed';
  try {
    for (const { target } of prepared) {
      let objectId: string | undefined;
      try {
        const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: target.nodeId });
        objectId = object.objectId;
      } catch {
        objectId = undefined;
      }
      if (!objectId) throw new ApiError(
        40001,
        '无法确认批量填表字段是否属于同一文档和表单，未执行任何输入；请拆分为单项操作',
      );
      objectIds.push(objectId);
    }
    try {
      const { result, exceptionDetails } = await send<{
        result?: { value?: unknown; objectId?: string };
        exceptionDetails?: unknown;
      }>('Runtime.callFunctionOn', {
        objectId: objectIds[0],
        arguments: objectIds.slice(1).map(objectId => ({ objectId })),
        returnByValue: false,
        functionDeclaration: `function batchFormOwnership(...others) {
          const elements = [this, ...others];
          const first = elements[0];
          if (!first || first.isConnected !== true || first.ownerDocument?.nodeType !== 9) return 'unconfirmed';
          const document = first.ownerDocument;
          for (const element of elements) {
            if (!element || element.isConnected !== true) return 'unconfirmed';
            if (element.ownerDocument !== document) return 'different_document';
          }
          const isNative = element => {
            const tag = typeof element.localName === 'string' ? element.localName.toLowerCase() : '';
            return tag === 'button' || tag === 'fieldset' || tag === 'input'
              || tag === 'object' || tag === 'output' || tag === 'select' || tag === 'textarea';
          };
          const view = document.defaultView;
          const Form = view?.HTMLFormElement;
          if (!Form) return 'unconfirmed';
          const formOf = element => {
            if (isNative(element)) return element.form instanceof Form ? element.form : null;
            const ancestor = typeof element.closest === 'function' ? element.closest('form') : null;
            return ancestor instanceof Form ? ancestor : null;
          };
          const form = formOf(first);
          if (!(form instanceof Form) || form.isConnected !== true || form.ownerDocument !== document) {
            return 'missing_form';
          }
          for (const element of elements) {
            const candidate = formOf(element);
            if (!(candidate instanceof Form) || candidate.isConnected !== true || candidate.ownerDocument !== document) {
              return 'missing_form';
            }
            if (candidate !== form) return 'different_form';
          }
          return form;
        }`,
      });
      if (!exceptionDetails && typeof result?.objectId === 'string' && result.objectId.length > 0) {
        formObjectId = result.objectId;
        outcome = 'same';
      } else if (!exceptionDetails && typeof result?.value === 'string') {
        const value = result.value;
        if (value === 'same' || value === 'different_document' || value === 'missing_form' ||
          value === 'different_form' || value === 'unconfirmed') outcome = value;
      }
    } catch {
      outcome = 'unconfirmed';
    }
  } finally {
    await Promise.allSettled(objectIds.map(objectId => send('Runtime.releaseObject', { objectId })));
  }
  if (outcome !== 'same' || !formObjectId) {
    if (outcome === 'different_document') {
      throw new ApiError(40001, '批量填表的字段必须属于同一文档，未执行任何输入；请拆分为单项操作');
    }
    if (outcome === 'different_form') {
      throw new ApiError(40001, '批量填表的字段不属于同一表单，未执行任何输入；请按表单拆分');
    }
    throw new ApiError(40001, '批量填表的字段必须属于同一表单，未执行任何输入；无法确认归属的控件请每次只填写一个字段');
  }

  const retainedFormId = formObjectId;
  let released = false;
  return {
    async verify(backendNodeId: number) {
      let objectId: string | undefined;
      try {
        const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
        objectId = object.objectId;
      } catch {
        return false;
      }
      if (!objectId) return false;
      try {
        const { result, exceptionDetails } = await send<{
          result?: { value?: unknown };
          exceptionDetails?: unknown;
        }>('Runtime.callFunctionOn', {
          objectId,
          arguments: [{ objectId: retainedFormId }],
          returnByValue: true,
          functionDeclaration: `function batchFormStillOwned(expectedForm) {
            const tag = typeof this.localName === 'string' ? this.localName.toLowerCase() : '';
            if (this.isConnected !== true || this.ownerDocument?.nodeType !== 9) return false;
            const Form = this.ownerDocument.defaultView?.HTMLFormElement;
            if (!Form || !(expectedForm instanceof Form)) return false;
            const native = tag === 'button' || tag === 'fieldset' || tag === 'input'
              || tag === 'object' || tag === 'output' || tag === 'select' || tag === 'textarea';
            const form = native
              ? (this.form instanceof Form ? this.form : null)
              : (typeof this.closest === 'function' && this.closest('form') instanceof Form
                ? this.closest('form')
                : null);
            return form instanceof Form
              && form === expectedForm
              && form.isConnected === true
              && expectedForm.isConnected === true
              && form.ownerDocument === this.ownerDocument
              && expectedForm.ownerDocument === this.ownerDocument;
          }`,
        });
        return !exceptionDetails && result?.value === true;
      } catch {
        return false;
      } finally {
        await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    },
    async release() {
      if (released) return;
      released = true;
      await send('Runtime.releaseObject', { objectId: retainedFormId }).catch(() => {});
    },
  };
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
  const ownership = await prepareBatchFormOwnership(send, prepared);

  let dispatchedAny = false;
  const results: BrowserFormFieldReceipt[] = [];
  const checkContinue = async (): Promise<string | undefined> => {
    try {
      return await shouldContinue?.();
    } catch (error) {
      return failureText(error);
    }
  };
  const stopAt = (index: number, reason: string): BrowserDispatchReceipt => {
    skipRemainingFields(fields, targets, results, index, reason);
    return { state: dispatchedAny ? 'unknown' : 'not_dispatched', error: reason, fields: results };
  };

  try {
    for (let index = 0; index < prepared.length; index++) {
      const { field, target } = prepared[index];
      const targetName = target.element.name;
      const base = {
        targetId: field.targetId,
        ...(targetName ? { targetName } : {}),
        kind: field.kind,
      };
      let stopReason = await checkContinue();
      if (stopReason) return stopAt(index, stopReason);

      const beforeDispatch: PreDispatchGuard = async () => {
        if (ownership) {
          let stillOwned = false;
          try {
            stillOwned = await ownership.verify(target.nodeId);
          } catch {
            stillOwned = false;
          }
          if (!stillOwned) return '当前字段已不再属于预检时的同一表单，已停止后续字段';
        }
        return checkContinue();
      };

    if (field.kind === 'type') {
      const clear = field.clear !== false;
      const expected = field.text ?? '';
      let fieldDispatched = false;
      let prep: { connected: boolean; hadValue: boolean };
      try {
        prep = await prepareFieldForType(send, target.nodeId, clear);
      } catch (error) {
        const message = failureText(error);
        const fieldState = dispatchOutcomeOf(error) === 'not_dispatched' ? 'not_dispatched' : 'unknown';
        results.push({ ...base, status: fieldState, error: message });
        skipRemainingFields(fields, targets, results, index + 1);
        return { state: dispatchedAny ? 'unknown' : fieldState, error: message, fields: results };
      }
      if (!prep.connected) {
        const message = '目标输入控件已失效或脱离页面';
        results.push({ ...base, status: 'not_dispatched', error: message });
        skipRemainingFields(fields, targets, results, index + 1);
        return { state: dispatchedAny ? 'unknown' : 'not_dispatched', error: message, fields: results };
      }
      stopReason = await beforeDispatch();
      if (stopReason) return stopAt(index, stopReason);
      if (clear && prep.hadValue) {
        const receipt = await sendInput(send, keyEvents('Backspace'));
        if (receipt.state !== 'dispatched') {
          const fieldState = receipt.state === 'not_dispatched' ? 'not_dispatched' : 'unknown';
          results.push({ ...base, status: fieldState, error: receipt.error });
          skipRemainingFields(fields, targets, results, index + 1);
          return { state: dispatchedAny ? 'unknown' : fieldState, error: receipt.error, fields: results };
        }
        dispatchedAny = true;
        fieldDispatched = true;
      }
      if (expected.length > 0) {
        if (clear && prep.hadValue) {
          stopReason = await beforeDispatch();
          if (stopReason) {
            results.push({ ...base, status: 'unknown', error: stopReason });
            skipRemainingFields(fields, targets, results, index + 1);
            return { state: 'unknown', error: stopReason, fields: results };
          }
        }
        const receipt = await sendInput(send, [['Input.insertText', { text: expected }]]);
        if (receipt.state !== 'dispatched') {
          const fieldState = receipt.state === 'not_dispatched' && !fieldDispatched
            ? 'not_dispatched'
            : 'unknown';
          results.push({ ...base, status: fieldState, error: receipt.error });
          skipRemainingFields(fields, targets, results, index + 1);
          return { state: dispatchedAny ? 'unknown' : fieldState, error: receipt.error, fields: results };
        }
        dispatchedAny = true;
        fieldDispatched = true;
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
      let receipt: SelectOptionReceipt;
      try {
        receipt = await selectOption(send, target.nodeId, field.text!, beforeDispatch);
      } catch (error) {
        const message = failureText(error);
        results.push({ ...base, status: 'unknown', error: message });
        skipRemainingFields(fields, targets, results, index + 1);
        return {
          state: 'unknown',
          error: `批量填表在第 ${index + 1} 项选择时发生异常，无法确认是否已生效`,
          fields: results,
        };
      }
      if (receipt.state === 'stopped') return stopAt(index, receipt.error);
      if (receipt.state === 'dispatched') {
        dispatchedAny = true;
        results.push({ ...base, status: 'verified' });
        continue;
      }
      if (receipt.state === 'not_dispatched') {
        results.push({ ...base, status: 'not_dispatched', error: receipt.error });
        skipRemainingFields(fields, targets, results, index + 1);
        return {
          state: dispatchedAny ? 'unknown' : 'not_dispatched',
          error: dispatchedAny
            ? `批量填表在第 ${index + 1} 项选择前失败，已停止后续字段`
            : receipt.error,
          fields: results,
        };
      }
      results.push({ ...base, status: receipt.mismatch ? 'mismatch' : 'unknown', error: receipt.error });
      skipRemainingFields(fields, targets, results, index + 1);
      return {
        state: 'unknown',
        error: receipt.mismatch
          ? `批量填表在第 ${index + 1} 项选择事件已派发，但结果与预期不符，已停止后续字段`
          : receipt.error,
        fields: results,
      };
    }

    const desiredChecked = field.kind === 'check';
    let before: { supported: boolean; checked: boolean };
    try {
      before = await readElementChecked(send, target.nodeId);
    } catch (error) {
      const message = failureText(error);
      results.push({ ...base, status: 'not_dispatched', error: message });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: dispatchedAny ? 'unknown' : 'not_dispatched', error: message, fields: results };
    }
    if (!before.supported) {
      const errorText = '无法读取勾选控件的当前状态';
      results.push({ ...base, status: 'not_dispatched', error: errorText });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: dispatchedAny ? 'unknown' : 'not_dispatched', error: errorText, fields: results };
    }
    if (before.checked === desiredChecked) {
      stopReason = await beforeDispatch();
      if (stopReason) return stopAt(index, stopReason);
      results.push({ ...base, status: 'verified' });
      continue;
    }
    let clicked: BrowserDispatchReceipt | StoppedDispatchReceipt;
    try {
      clicked = await clickElement(send, target.nodeId, beforeDispatch);
    } catch (error) {
      const message = failureText(error);
      const fieldState = dispatchOutcomeOf(error) === 'not_dispatched' ? 'not_dispatched' : 'unknown';
      results.push({ ...base, status: fieldState, error: message });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: dispatchedAny ? 'unknown' : fieldState, error: message, fields: results };
    }
    if (clicked.state === 'stopped') return stopAt(index, clicked.error);
    if (clicked.state !== 'dispatched') {
      const fieldState = clicked.state === 'not_dispatched' ? 'not_dispatched' : 'unknown';
      results.push({ ...base, status: fieldState, error: clicked.error });
      skipRemainingFields(fields, targets, results, index + 1);
      return { state: dispatchedAny ? 'unknown' : fieldState, error: clicked.error, fields: results };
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
  } finally {
    await ownership?.release();
  }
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
  let backendNodeId = target?.nodeId;
  const element = target?.element;
  if (action.targetId && (!backendNodeId || element?.disabled)) throw new ApiError(40001, '观察中没有可操作的目标元素');
  if (action.action === 'back') {
    if (!contents.navigationHistory.canGoBack()) return { state: 'not_dispatched', error: '没有可以返回的历史页面' };
    contents.navigationHistory.goBack();
    return { state: 'dispatched' };
  }
  if (action.action === 'wait') return { state: 'dispatched' };
  if (action.action === 'reload') { contents.reload(); return { state: 'dispatched' }; }
  if (action.action === 'scroll') {
    const deltaX = action.deltaX ?? 0;
    const deltaY = action.deltaY ?? 0;
    if (backendNodeId) {
      return scrollContainerElement(send, backendNodeId, deltaX, deltaY);
    }
    const { cssVisualViewport } = await send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics');
    return sendInput(send, [['Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: cssVisualViewport.clientWidth / 2, y: cssVisualViewport.clientHeight / 2,
      deltaX, deltaY,
    }]]);
  }
  if (action.action === 'press') {
    const events = keyEvents(action.key!);
    if (backendNodeId) await send('DOM.focus', { backendNodeId });
    return sendInput(send, events);
  }
  if (!backendNodeId) throw new ApiError(40001, '该动作需要有效的目标元素');

  // 目标元素因动态表格刷新或重绘脱离 DOM 时，仅在存在严格唯一语义匹配时自动重定位
  let relocated = false;
  let describeRes = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId }).catch(() => undefined);
  if (!describeRes) {
    const nextNodeId = target ? await relocateUniqueTarget(send, target) : undefined;
    if (!nextNodeId) {
      return { state: 'not_dispatched', error: '目标元素已因页面重绘失效且无法唯一重定位，请重新 browser_observe' };
    }
    describeRes = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId: nextNodeId });
    backendNodeId = nextNodeId;
    relocated = true;
  }
  const { node } = describeRes;

  if (action.action === 'click') {
    if (['a', 'area'].includes(node.localName) && attribute(node, 'href') !== undefined) {
      const href = await resolvedHref(send, backendNodeId);
      if (!href || !isHttpUrl(href)) throw new ApiError(40001, '目标链接必须使用 HTTP 或 HTTPS');
    }
    const clicked = await clickElement(send, backendNodeId);
    const receipt: BrowserDispatchReceipt = clicked.state === 'stopped'
      ? { state: 'not_dispatched', error: clicked.error }
      : clicked;
    return relocated ? { ...receipt, relocated: true } : receipt;
  }
  if (action.action === 'type') {
    if (!isTypeableTarget(element!, node)) {
      throw new ApiError(40001, '目标元素不支持自动输入，请使用人工接管');
    }
    await send('DOM.focus', { backendNodeId });
    const receipt = await sendInput(send, [['Input.insertText', { text: action.text }]]);
    return relocated ? { ...receipt, relocated: true } : receipt;
  }
  if (node.localName !== 'select') throw new ApiError(40001, 'select 动作需要原生下拉选择元素');
  const selected = await selectOption(send, backendNodeId, action.text!);
  const receipt: BrowserDispatchReceipt = selected.state === 'stopped'
    ? { state: 'not_dispatched', error: selected.error }
    : selected.state === 'unknown'
      ? { state: 'unknown', error: selected.error }
      : selected;
  return relocated ? { ...receipt, relocated: true } : receipt;
}
