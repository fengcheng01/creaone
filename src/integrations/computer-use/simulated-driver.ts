import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../../../common/computer-use.ts';
import type {
  DesktopDriverEvent, DesktopDriverInfo, DesktopHostBridge, DesktopHostStatus,
} from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import { desktopError } from './errors.ts';
import {
  DESKTOP_RPC_ERROR, DESKTOP_RPC_METHODS, isDesktopRpcMethod, wireWindowSchema,
} from './protocol.ts';
import type { WireElement, WireReadResult } from './protocol.ts';

/** 模拟应用的窗口；elements 是带路径的控件树，tables / texts 是可直读的容器。 */
export interface SimulatedWindow {
  nativeWindowId: string;
  windowEpoch: number;
  title: string;
  minimized?: boolean;
  onScreen?: boolean;
  elements: WireElement[];
  tables?: Record<string, SimulatedTable>;
  /** 正文；给出对象表示由子文本收集而成、无法确认是否全部暴露。 */
  texts?: Record<string, string | { text: string; textTotalChars: null }>;
}

export interface SimulatedTable {
  headers: string[] | null;
  rows: Array<{ id: string | null; index: number | null; values: string[] }>;
  /** 每页可见行数；缺省一次读完。pageSize 小于 rows.length 时相邻两页重叠 overlap 行，模拟滚动窗口平移。 */
  pageSize?: number;
  overlap?: number;
  /** 应用明确声明的总行数；拿不到时为 null。 */
  expectedTotal: number | null;
  /** 虚拟化列表无法确认末尾时为 null；此时只有翻不动了才报告末尾。 */
  endReached: boolean | null;
  /** 当前页码（受控翻页会推进）。 */
  page?: number;
}

export interface SimulatedApp {
  pid: number;
  processStartTime?: number;
  appId: string;
  appName: string;
  windows: SimulatedWindow[];
}

export interface SimulatedDesktopOptions {
  apps?: SimulatedApp[];
  permissions?: { accessibility: boolean | null; screenRecording: boolean | null; inputObservation: boolean | null };
  capabilities?: Partial<DesktopDriverInfo['capabilities']>;
  /** 握手时上报的协议版本；用来验证版本不符时拒绝加载。 */
  protocolVersion?: number;
  /** 这些方法收到后模拟 helper 崩溃：在途请求按「已写出、结果未知」失败。 */
  crashOn?: string[];
  /** 这些方法收到后不回应，触发宿主超时。 */
  hangOn?: string[];
  /** 自定义动作结果；返回 Error 表示 helper 抛错。 */
  act?: (window: SimulatedWindow, element: WireElement | undefined, action: Record<string, unknown>) =>
    { state: 'not_dispatched' | 'dispatched' | 'verified' | 'unknown'; reason?: string } | Error | undefined;
  /** 拦截任意请求；返回非 undefined 时直接作为结果。 */
  respond?: (method: string, params: unknown) => unknown;
  /** session/stop 的结果；缺省确认释放。 */
  stopResult?: { released: boolean; inFlight: number } | 'hang';
}

/**
 * 内存版 DesktopHostBridge：实现同一套线协议，但完全不接触真实桌面。
 * 供离线测试与设置页的「模拟回执」诊断使用。
 */
export function createSimulatedDesktop(options: SimulatedDesktopOptions = {}) {
  const apps: SimulatedApp[] = structuredClone(options.apps ?? []);
  const requests: Array<{ method: string; params: unknown }> = [];
  const captures: { count: number; rois: unknown[] } = { count: 0, rois: [] };
  const permissions = {
    accessibility: true, screenRecording: true, inputObservation: true, ...options.permissions,
  };
  const capabilities: DesktopDriverInfo['capabilities'] = {
    modes: ['background', 'drive'], reads: ['table', 'list', 'tree', 'text'], vision: true, inputGuard: true,
    ...options.capabilities,
  };
  let running = false;
  let generation = 0;
  let stopped = 0;
  const listeners = new Set<(event: DesktopDriverEvent & { driverGeneration: number; at: string }) => void>();
  let crashed = false;

  function emit(event: DesktopDriverEvent): void {
    const payload = { ...event, driverGeneration: generation, at: new Date().toISOString() };
    for (const listener of listeners) {
      try { listener(payload); } catch { /* 订阅方异常不影响驱动 */ }
    }
  }

  function findWindow(value: unknown): SimulatedWindow & { app: SimulatedApp } | undefined {
    const parsed = wireWindowSchema.safeParse(value);
    if (!parsed.success) return undefined;
    for (const app of apps) {
      const window = app.windows.find(item => item.nativeWindowId === parsed.data.nativeWindowId &&
        item.windowEpoch === parsed.data.windowEpoch);
      if (window) return { ...window, app };
    }
    return undefined;
  }

  function secureView(element: WireElement, includeValues: boolean): WireElement {
    if (element.secure || element.role === 'secure_text_field') {
      const { value: _value, ...rest } = element;
      void _value;
      return { ...rest, secure: true, redacted: 'secure_value' };
    }
    if (!includeValues) {
      const { value: _value, ...rest } = element;
      void _value;
      return ['text_field', 'textarea', 'search_field'].includes(element.role) && element.value !== undefined
        ? { ...rest, redacted: 'field_value' } : rest;
    }
    return element;
  }

  function pageCount(table: SimulatedTable): number {
    const size = table.pageSize ?? Math.max(1, table.rows.length);
    const step = Math.max(1, size - (table.overlap ?? 0));
    return 1 + Math.ceil(Math.max(0, table.rows.length - size) / step);
  }

  function tablePage(table: SimulatedTable): Pick<WireReadResult, 'rows' | 'expectedTotal' | 'endReached' | 'pageKey' | 'visibleRange'> {
    const page = table.page ?? 0;
    const size = table.pageSize ?? Math.max(1, table.rows.length);
    // 窗口每次向前移动 size - overlap 行，和真实滚动窗口一样带着一段重叠。
    const step = Math.max(1, size - (table.overlap ?? 0));
    const start = page * step;
    const end = Math.min(table.rows.length, start + size);
    const rows = table.rows.slice(start, end);
    return {
      rows, expectedTotal: table.expectedTotal,
      endReached: table.endReached === null ? null : page + 1 >= pageCount(table),
      pageKey: 'page:' + page,
      visibleRange: rows.length && rows.every(row => row.index !== null)
        ? { start: rows[0].index!, end: rows.at(-1)!.index! + 1 } : null,
    };
  }

  function readCompletenessOf(table: SimulatedTable) {
    if (table.expectedTotal === null && table.endReached === null) return 'unknown';
    return table.endReached === false ? 'partial' : 'complete';
  }

  function elementAt(path: number[]): { element: WireElement; window: SimulatedWindow } | undefined {
    for (const app of apps) for (const window of app.windows) {
      const element = window.elements.find(item => item.path.join('/') === path.join('/'));
      if (element) return { element, window };
    }
    return undefined;
  }

  function conditionHolds(condition: Record<string, unknown>): WireElement | undefined {
    const path = condition.path as number[] | undefined;
    const found = path ? elementAt(path) : undefined;
    const { path: _path, gone, selector, ...rest } = condition;
    void _path;
    if (selector && typeof selector === 'object') {
      const spec = selector as { role?: string; name?: string; nameContains?: string; value?: string };
      const matches: WireElement[] = [];
      for (const app of apps) for (const window of app.windows) {
        for (const element of window.elements) {
          if (spec.role && element.role !== spec.role) continue;
          if (spec.name && element.name !== spec.name) continue;
          if (spec.nameContains && !(element.name ?? '').includes(spec.nameContains)) continue;
          if (spec.value && element.value !== spec.value) continue;
          matches.push(element);
        }
      }
      const unique = matches.length === 1 ? matches[0] : undefined;
      return gone ? undefined : unique;
    }
    if (!found) return undefined;
    const element = found.element;
    if (gone === true) return undefined;
    const restRecord = rest as { textContains?: string; valueEquals?: string; enabled?: boolean; checked?: boolean };
    if (restRecord.textContains !== undefined && !(element.value ?? element.name ?? '').includes(restRecord.textContains)) return undefined;
    if (restRecord.valueEquals !== undefined && element.value !== restRecord.valueEquals) return undefined;
    if (restRecord.enabled !== undefined && element.enabled !== restRecord.enabled) return undefined;
    if (restRecord.checked !== undefined && (element.checked === 'checked') !== restRecord.checked) return undefined;
    return element;
  }

  async function handle(method: string, params: unknown): Promise<unknown> {
    const input = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case DESKTOP_RPC_METHODS.initialize:
        return {
          protocolVersion: options.protocolVersion ?? COMPUTER_USE_PROTOCOL_VERSION, helperVersion: COMPUTER_USE_HELPER_VERSION,
          platform: process.platform, arch: process.arch, pid: 4242, permissions, capabilities,
        };
      case DESKTOP_RPC_METHODS.permissions:
        return permissions;
      case DESKTOP_RPC_METHODS.listTargets: {
        const appId = typeof input.appId === 'string' ? input.appId.toLowerCase() : '';
        return {
          targets: apps
            .filter(app => !appId || app.appId.toLowerCase() === appId)
            .map(app => ({
              pid: app.pid, processStartTime: app.processStartTime, appId: app.appId, appName: app.appName,
              windows: app.windows.map(window => ({
                nativeWindowId: window.nativeWindowId, windowEpoch: window.windowEpoch, title: window.title,
                minimized: window.minimized, onScreen: window.onScreen,
              })),
            })),
          truncated: false,
        };
      }
      case DESKTOP_RPC_METHODS.verifyWindow: {
        const found = findWindow(input.window);
        return found
          ? { ok: true, window: { pid: found.app.pid, processStartTime: found.app.processStartTime, appId: found.app.appId,
            nativeWindowId: found.nativeWindowId, windowEpoch: found.windowEpoch, title: found.title, appName: found.app.appName } }
          : { ok: false, reason: 'not_found' };
      }
      case DESKTOP_RPC_METHODS.observe: {
        const found = findWindow(input.window);
        if (!found) throw rpcError(DESKTOP_RPC_ERROR.notDispatched, 'window_not_found');
        const focus = input.focus as { path: number[] } | undefined;
        const limits = (input.limits ?? {}) as { maxNodes?: number; maxStringChars?: number };
        const prefix = focus ? focus.path.join('/') + '/' : '';
        const base = focus ? focus.path.join('/') : '';
        const elements = found.elements
          .filter(element => !focus || element.path.join('/') === base || element.path.join('/').startsWith(prefix))
          .slice(0, limits.maxNodes ?? 600)
          .map(element => secureView(element, input.includeValues === true));
        return {
          capturedAt: new Date().toISOString(), dataVersion: null, completeness: 'complete', truncatedReason: null,
          redactions: elements.some(element => element.redacted) ? ['secure_value', 'field_value'] : [], elements,
          window: { pid: found.app.pid, processStartTime: found.app.processStartTime, appId: found.app.appId,
            nativeWindowId: found.nativeWindowId, windowEpoch: found.windowEpoch, title: found.title, appName: found.app.appName },
        };
      }
      case DESKTOP_RPC_METHODS.read: {
        const found = findWindow(input.window);
        if (!found) throw rpcError(DESKTOP_RPC_ERROR.notDispatched, 'window_not_found');
        const container = input.container as { path: number[] } | null;
        const firstTable = Object.keys(found.tables ?? {})[0];
        const firstText = Object.keys(found.texts ?? {})[0];
        // 不指定容器时按读取模式取第一个支持该模式的容器。
        const key = container ? container.path.join('/') : (input.mode === 'text' ? firstText : firstTable);
        if (input.mode === 'text') {
          const source = found.texts?.[key];
          if (source === undefined) throw rpcError(DESKTOP_RPC_ERROR.unsupported, 'no_text');
          const text = typeof source === 'string' ? source : source.text;
          const collected = typeof source !== 'string';
          return {
            capturedAt: new Date().toISOString(), dataVersion: null, headers: null, rows: [], text,
            textTotalChars: collected ? null : text.length, visibleRange: null, expectedTotal: null, endReached: null,
            pageKey: null, completeness: collected ? 'unknown' : 'complete', truncatedReason: null, redactions: [],
          };
        }
        const table = found.tables?.[key];
        if (!table) throw rpcError(DESKTOP_RPC_ERROR.unsupported, 'no_pattern');
        return {
          capturedAt: new Date().toISOString(), dataVersion: null, headers: table.headers,
          ...tablePage(table), completeness: readCompletenessOf(table), truncatedReason: null, redactions: [],
        };
      }
      case DESKTOP_RPC_METHODS.scroll: {
        const found = findWindow(input.window);
        if (!found) throw rpcError(DESKTOP_RPC_ERROR.notDispatched, 'window_not_found');
        const container = input.container as { path: number[] } | null;
        const key = container ? container.path.join('/') : Object.keys(found.tables ?? {})[0];
        const table = found.tables?.[key];
        if (!table) return { state: 'not_dispatched', reason: 'unsupported_action', pageKey: null, endReached: null };
        const last = (table.page ?? 0) + 1 >= pageCount(table);
        if (table.endReached === null && last) {
          // 末尾无法从数据确认：已经翻不动时才报告末尾，翻页后一律未知。
          return { state: 'dispatched', pageKey: tablePage(table).pageKey, endReached: true };
        }
        table.page = Math.min((table.page ?? 0) + 1, pageCount(table) - 1);
        return { state: 'dispatched', pageKey: tablePage(table).pageKey, endReached: tablePage(table).endReached };
      }
      case DESKTOP_RPC_METHODS.act: {
        const found = findWindow(input.window);
        if (!found) throw rpcError(DESKTOP_RPC_ERROR.notDispatched, 'window_not_found');
        const elementRef = input.element as { path: number[]; role: string } | null;
        const element = elementRef ? found.elements.find(item => item.path.join('/') === elementRef.path.join('/')) : undefined;
        if (elementRef && (!element || element.role !== elementRef.role)) {
          return { state: 'not_dispatched', reason: 'target_changed' };
        }
        const action = (input.action ?? {}) as Record<string, unknown>;
        const custom = await options.act?.(found, element, action);
        if (custom instanceof Error) throw custom;
        if (custom) return custom;
        if (!element) return { state: 'dispatched' };
        switch (action.kind) {
          case 'set_value': element.value = String(action.value); break;
          case 'select': element.value = String(action.option); break;
          case 'toggle': element.checked = element.checked === 'checked' ? 'unchecked' : 'checked'; break;
          case 'click':
            if (element.role === 'checkbox' || element.role === 'radio' || element.role === 'switch') {
              element.checked = element.checked === 'checked' ? 'unchecked' : 'checked';
            }
            break;
          default: break;
        }
        const verified = ['set_value', 'select', 'toggle'].includes(String(action.kind)) ||
          (action.kind === 'click' && ['checkbox', 'radio', 'switch'].includes(element.role));
        return { state: verified ? 'verified' : 'dispatched', after: element };
      }
      case DESKTOP_RPC_METHODS.wait: {
        const found = findWindow(input.window);
        if (!found) throw rpcError(DESKTOP_RPC_ERROR.notDispatched, 'window_not_found');
        const started = performance.now();
        const timeoutMs = Math.min(Number(input.timeoutMs) || 0, 400);
        for (;;) {
          const element = conditionHolds((input.condition ?? {}) as Record<string, unknown>);
          if (element) return { matched: true, elapsedMs: Math.round(performance.now() - started), element };
          if (performance.now() - started >= timeoutMs) return { matched: false, elapsedMs: Math.round(performance.now() - started) };
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      case DESKTOP_RPC_METHODS.capture: {
        const found = findWindow(input.window);
        if (!found) throw rpcError(DESKTOP_RPC_ERROR.notDispatched, 'window_not_found');
        captures.count += 1;
        captures.rois.push(input.roi ?? null);
        const roi = (input.roi ?? { x: 0, y: 0, width: 800, height: 600 }) as { x: number; y: number; width: number; height: number };
        // 1x1 像素的最小 PNG：只用于验证句柄与投影路径，不含任何真实画面。
        return {
          mimeType: 'image/png', width: 1, height: 1,
          bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64').toString('base64'),
          frameRevision: captures.count, windowWidth: 800, windowHeight: 600, scale: 1, roi,
        };
      }
      case DESKTOP_RPC_METHODS.stop: {
        stopped += 1;
        return options.stopResult === 'hang' ? { released: true, inFlight: 0 } : options.stopResult ?? { released: true, inFlight: 0 };
      }
      case DESKTOP_RPC_METHODS.ping:
        return { pong: true, inFlight: 0 };
      default:
        throw rpcError(DESKTOP_RPC_ERROR.methodNotFound, method);
    }
  }

  function rpcError(code: number, message: string): ApiError {
    return Object.assign(new ApiError(50201, '模拟 helper 拒绝了请求：' + message), { rpcCode: code });
  }

  const bridge: DesktopHostBridge & {
    simulate: {
      apps: SimulatedApp[]; requests: Array<{ method: string; params: unknown }>; captures: { count: number; rois: unknown[] };
      stops: () => number; emit: (event: DesktopDriverEvent) => void; crash: () => void; closeWindow: (nativeWindowId: string) => void;
    };
  } = {
    async status(): Promise<DesktopHostStatus> {
      return {
        available: true, helperVersion: COMPUTER_USE_HELPER_VERSION,
        protocolVersion: options.protocolVersion ?? COMPUTER_USE_PROTOCOL_VERSION, arch: process.arch,
        running, driverGeneration: generation, permissions,
      };
    },
    async start(): Promise<DesktopDriverInfo> {
      if (crashed) throw desktopError('driver_unavailable', '模拟 helper 已崩溃');
      if (!running) {
        running = true;
        generation += 1;
      }
      return {
        protocolVersion: options.protocolVersion ?? COMPUTER_USE_PROTOCOL_VERSION, helperVersion: COMPUTER_USE_HELPER_VERSION,
        platform: process.platform, arch: process.arch, driverGeneration: generation, capabilities,
      };
    },
    async stop(): Promise<void> {
      if (!running) return;
      running = false;
      emit({ type: 'driver_stopped', reason: 'shutdown' });
    },
    async request<T>(method: string, params: unknown, options2: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
      if (!isDesktopRpcMethod(method)) throw desktopError('invalid_request', '未知协议方法');
      if (!running || crashed) throw writtenError(false);
      requests.push({ method, params });
      if (options2.signal?.aborted) throw writtenError(false);
      if ((options.crashOn ?? []).includes(method)) {
        running = false;
        crashed = true;
        emit({ type: 'driver_stopped', reason: 'crashed' });
        throw writtenError(true);
      }
      if ((options.hangOn ?? []).includes(method) ||
          (method === DESKTOP_RPC_METHODS.stop && options.stopResult === 'hang')) {
        await never(options2);
      }
      const override = await options.respond?.(method, params);
      return (override !== undefined ? override : await handle(method, params)) as T;
    },
    onEvent(listener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    simulate: {
      apps, requests, captures,
      stops: () => stopped,
      emit,
      crash: () => {
        running = false;
        crashed = true;
        emit({ type: 'driver_stopped', reason: 'crashed' });
      },
      closeWindow: nativeWindowId => {
        for (const app of apps) app.windows = app.windows.filter(window => window.nativeWindowId !== nativeWindowId);
      },
    },
  };
  return bridge;
}

/** 一直等到超时或取消：请求已经写给 helper，结果按未知处理。 */
function never(options: { timeoutMs?: number; signal?: AbortSignal }): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(writtenError(true)); };
    const timer = setTimeout(() => {
      options.signal?.removeEventListener('abort', abort);
      reject(writtenError(true));
    }, options.timeoutMs ?? 15_000);
    options.signal?.addEventListener('abort', abort, { once: true });
  });
}

function writtenError(written: boolean): ApiError {
  return Object.assign(desktopError('driver_unavailable'), { written });
}

/** 一份标准测试桌面：记事本式窗口，含表单、按钮、表格与文本。 */
export function sampleDesktop(): SimulatedApp[] {
  return [
    {
      pid: 1001, processStartTime: 1_700_000_000_000, appId: 'com.example.notes', appName: 'Notes',
      windows: [
        {
          nativeWindowId: 'w-1', windowEpoch: 1, title: '测试文稿 - Notes', onScreen: true,
          elements: [
            { path: [0], role: 'text_field', name: '标题', value: '未命名', enabled: true, actions: ['focus', 'set_value'] },
            { path: [1], role: 'checkbox', name: '自动保存', value: '0', enabled: true, checked: 'unchecked', actions: ['press', 'click'] },
            { path: [2], role: 'button', name: '保存', enabled: true, actions: ['press', 'click'] },
            { path: [3], role: 'secure_text_field', name: '密码', value: 'secret-value', enabled: true, actions: ['focus', 'set_value'], secure: true },
            { path: [4], role: 'table', name: '明细', enabled: true, actions: [] },
            { path: [5], role: 'textarea', name: '正文', value: '第一段正文。', enabled: true, actions: ['focus', 'set_value'] },
            { path: [6], role: 'button', name: '导出', enabled: true, actions: ['press', 'click'] },
            { path: [7], role: 'group', enabled: true, actions: [] },
            { path: [8], role: 'link', name: '帮助', enabled: true, actions: ['press', 'click'] },
          ],
          tables: {
            '4': {
              headers: ['编号', '金额', '备注'],
              rows: [
                { id: 'r1', index: 0, values: ['007', '12.50', ''] },
                { id: 'r2', index: 1, values: ['008', '3.10', '重复'] },
                { id: 'r3', index: 2, values: ['009', '3.10', '重复'] },
                { id: 'r4', index: 3, values: ['010', '0.00', ''] },
              ],
              expectedTotal: 4, endReached: true,
            },
          },
          texts: { '5': '第一段正文。\n第二段正文。' },
        },
      ],
    },
    {
      pid: 1002, processStartTime: 1_700_000_000_001, appId: 'com.example.other', appName: 'Other',
      windows: [{ nativeWindowId: 'w-2', windowEpoch: 1, title: '另一个窗口', onScreen: true, elements: [] }],
    },
  ];
}
