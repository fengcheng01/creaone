import type { WebContents } from 'electron';
import { isHttpUrl } from '../src/shared/contract.ts';
import type { BrowserAction, BrowserElementInfo } from '../src/shared/contract.ts';
import { ApiError } from '../src/shared/errors.ts';

type AxNode = {
  backendDOMNodeId?: number;
  ignored: boolean;
  role?: { value?: string };
  name?: { value?: string };
  properties?: { name: string; value: { value?: unknown } }[];
};
type DomNode = { localName: string; attributes?: string[] };
export type BrowserTarget = { nodeId: number; element: BrowserElementInfo };
export type SendCommand = <T>(method: string, params?: object) => Promise<T>;
type Box = NonNullable<BrowserElementInfo['box']>;
type Viewport = { clientWidth: number; clientHeight: number };

const interactive = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox',
  'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem']);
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

export async function collectTargets(send: SendCommand, observationId: string) {
  const { nodes } = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree');
  const candidates = nodes.filter(node => !node.ignored && node.backendDOMNodeId && interactive.has(node.role?.value ?? ''));
  const metrics = await send<{ cssVisualViewport: Viewport }>('Page.getLayoutMetrics').catch(() => undefined);
  const measured = metrics
    ? await mapInBatches(candidates, 24, async ax => {
      const backendNodeId = ax.backendDOMNodeId!;
      const box = await bounds(send, backendNodeId).catch(() => undefined);
      return { ax, backendNodeId, box, visible: inViewport(box, metrics.cssVisualViewport) };
    })
    : candidates.map(ax => ({ ax, backendNodeId: ax.backendDOMNodeId!, box: undefined, visible: false }));
  const ordered = [...measured.filter(item => item.visible), ...measured.filter(item => !item.visible)].slice(0, 150);
  const items = await mapInBatches(ordered, 24, async ({ ax, backendNodeId, box }, index) => {
    try {
      const [{ node }, finalBox] = await Promise.all([
        send<{ node: DomNode }>('DOM.describeNode', { backendNodeId }),
        box ? Promise.resolve(box) : bounds(send, backendNodeId).catch(() => undefined),
      ]);
      const targetId = observationId + ':' + (index + 1);
      const element: BrowserElementInfo = { targetId, role: ax.role!.value!, name: (ax.name?.value ?? '').slice(0, 256), tag: node.localName };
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

async function press(send: SendCommand, key: string) {
  const code = Object.hasOwn(keys, key) ? keys[key] : undefined;
  if (code === undefined && !/^[a-zA-Z0-9]$/u.test(key)) {
    throw new ApiError(40001, '该按键不在工作浏览器的支持范围内');
  }
  const windowsVirtualKeyCode = code ?? key.toUpperCase().charCodeAt(0);
  const text = code === undefined || key === ' ' ? key : key === 'Enter' ? '\r' : undefined;
  const options = { key, windowsVirtualKeyCode };
  await send('Input.dispatchKeyEvent', { ...options, type: text === undefined ? 'rawKeyDown' : 'keyDown', text });
  await send('Input.dispatchKeyEvent', { ...options, type: 'keyUp' });
}

// macOS 的原生菜单不会可靠响应后台窗口的方向键。只在已观察到的 select 上
// 执行固定动作，选项文本始终作为 CDP 数据传递，不拼接到函数中。
async function selectOption(send: SendCommand, backendNodeId: number, text: string) {
  const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId });
  const objectId = object.objectId;
  if (!objectId) throw new ApiError(40001, '下拉元素已失效');
  try {
    const { result } = await send<{ result: { value?: boolean } }>('Runtime.callFunctionOn', {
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
    if (result.value !== true) throw new ApiError(40001, '下拉元素中未找到可用选项或选择未生效');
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

export async function dispatchBrowserAction(contents: WebContents, send: SendCommand, action: BrowserAction, target?: BrowserTarget) {
  const { nodeId: backendNodeId, element } = target ?? {};
  if (action.targetId && (!backendNodeId || element?.disabled)) throw new ApiError(40001, '观察中没有可操作的目标元素');
  if (action.action === 'back') {
    if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    return;
  }
  if (action.action === 'reload') { contents.reload(); return; }
  if (action.action === 'scroll') {
    const { cssVisualViewport } = await send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics');
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cssVisualViewport.clientWidth / 2, y: cssVisualViewport.clientHeight / 2,
      deltaX: 0, deltaY: action.deltaY });
    return;
  }
  if (action.action === 'press') {
    if (backendNodeId) await send('DOM.focus', { backendNodeId });
    await press(send, action.key!);
    return;
  }
  if (!backendNodeId) throw new ApiError(40001, '该动作需要有效的目标元素');
  if (action.action === 'click') {
    const { node } = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId });
    const href = ['a', 'area'].includes(node.localName) ? attribute(node, 'href') : undefined;
    if (href && !isHttpUrl(new URL(href, contents.getURL()).href)) throw new ApiError(40001, '目标链接必须使用 HTTP 或 HTTPS');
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
    await send('Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed', buttons: 1 });
    await send('Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased', buttons: 0 });
    return;
  }
  const { node } = await send<{ node: DomNode }>('DOM.describeNode', { backendNodeId });
  if (action.action === 'type') {
    if (!['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(element!.role) ||
      attribute(node, 'type')?.toLowerCase() === 'password' || attribute(node, 'autocomplete')?.toLowerCase() === 'one-time-code') {
      throw new ApiError(40001, '目标元素不支持自动输入，请使用人工接管');
    }
    await send('DOM.focus', { backendNodeId });
    await send('Input.insertText', { text: action.text });
    return;
  }
  if (node.localName !== 'select') throw new ApiError(40001, 'select 动作需要原生下拉选择元素');
  await selectOption(send, backendNodeId, action.text!);
}
