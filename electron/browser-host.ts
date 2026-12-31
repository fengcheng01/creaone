import { randomUUID } from 'node:crypto';
import { app, BrowserWindow, session } from 'electron';
import type { Session } from 'electron';
import { classifyHostTarget, inspectBrowserUrlTarget } from '../src/platform/loopback.ts';
import { browserActSchema, emptyBrowserState, isHttpUrl } from '../src/shared/contract.ts';
import type {
  BrowserActionReceipt, BrowserHostBridge, BrowserMode, BrowserSessionState, BrowserWaitCondition,
} from '../src/shared/contract.ts';
import { ApiError, staleObservation } from '../src/shared/errors.ts';
import {
  captureScreenshot, collectPageSnapshot, collectPaginatedTables, collectTargets, detectChallenge, dispatchBrowserAction,
  markDispatch, pageContentFromSnapshot, pageMatchesWaitCondition, scrollSnapshotIntoView, urlChallenge, waitForPageStable,
} from './browser-cdp.ts';
import type { BrowserDispatchReceipt, BrowserTarget, CollectedPageSnapshot, SendCommand } from './browser-cdp.ts';
import {
  DEFAULT_HIDDEN_WINDOW_IDLE_MS, DEFAULT_MAX_HIDDEN_MEMORY_MB, DEFAULT_MAX_HIDDEN_WINDOWS,
  clearBlockedWindow, consumeBlockedWindow, markBlockedWindow,
  selectHiddenWindowsToEvict, shouldReclaimHiddenWindow, shouldThrottleHiddenWindow,
} from './browser-host-lifecycle.ts';

type BrowserEntry = {
  id: string;
  mode: BrowserMode;
  partition: Session;
  window: BrowserWindow;
  revision: number;
  observation?: { id: string; targets: Map<string, BrowserTarget>; screenshotDataUrl: string };
  readSnapshot?: { id: string; createdAt: number; value: CollectedPageSnapshot };
  reason: string | null;
  error: string | null;
  /** 最近一次动作是否真的发给了页面；保留到下一次动作，供上层判断能否重放。 */
  lastAction?: BrowserActionReceipt;
  interaction: number;
  windowBlocked: boolean;
  handoffPending: boolean;
  lastActiveAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** 隐藏窗口打开或动作后的短暂免节流宽限期截止时间戳，保证异步表格与虚拟列表完成渲染。 */
  unthrottledUntil?: number;
  throttleTimer?: ReturnType<typeof setTimeout>;
  /** 本次会话中经显式 browser_open 授权访问的非公网 origin 集合（防公网页重定向越权探测内网）。 */
  allowedLocalOrigins?: Set<string>;
};

const blockedWindowMessage = '新窗口已拦截，请改用当前窗口链接，或复制目标地址后调用 browser_open。';
const blockedPrivateRedirectMessage = '已拦截跳转到未授权的本机、内网或云元数据地址。';
const readSnapshotTtlMs = 10 * 60_000;
const defaultHiddenWindowIdleMs = DEFAULT_HIDDEN_WINDOW_IDLE_MS;

function isMetadataUrl(raw: string): boolean {
  try {
    return classifyHostTarget(new URL(raw).hostname) === 'metadata';
  } catch {
    return false;
  }
}

function isNonPublicUrl(raw: string): boolean {
  try {
    return classifyHostTarget(new URL(raw).hostname) !== 'public';
  } catch {
    return false;
  }
}

function isAllowedTargetForEntry(entry: BrowserEntry, rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const kind = classifyHostTarget(parsed.hostname);
    if (kind === 'metadata') return false;
    if (kind === 'public') return true;
    return Boolean(entry.allowedLocalOrigins?.has(parsed.origin));
  } catch {
    return false;
  }
}

function configurePartition(partition: Session, entryLookup?: () => BrowserEntry | undefined) {
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  partition.on('will-download', event => event.preventDefault());
  partition.webRequest.onBeforeRequest(({ url, resourceType }, callback) => {
    const frame = resourceType === 'mainFrame' || resourceType === 'subFrame';
    if ((frame && !isHttpUrl(url)) || isMetadataUrl(url)) {
      callback({ cancel: true });
      return;
    }
    // 公网页发起的对未授权内网/回环子资源请求静默拦截，绝不逐资源弹窗。
    if (!frame && isNonPublicUrl(url)) {
      const owner = entryLookup?.();
      if (!owner || !isAllowedTargetForEntry(owner, url)) {
        callback({ cancel: true });
        return;
      }
    }
    callback({ cancel: false });
  });
}

async function clearPartition(partition: Session) {
  await partition.closeAllConnections();
  await partition.clearData();
  await Promise.all([partition.clearCache(), partition.clearAuthCache(), partition.clearHostResolverCache()]);
}

function pageUrl(entry: BrowserEntry) {
  const value = entry.window.webContents.getURL();
  return isHttpUrl(value) ? value : '';
}

function invalidate(entry: BrowserEntry) {
  entry.revision += 1;
  entry.observation = undefined;
}

function clearReadSnapshot(entry: BrowserEntry) {
  entry.readSnapshot = undefined;
}

function command(entry: BrowserEntry, revision?: number): SendCommand {
  const debuggerApi = entry.window.webContents.debugger;
  if (!debuggerApi.isAttached()) debuggerApi.attach('1.3');
  return async <T>(method: string, params?: object) => {
    // 发出前就被拒绝：页面没有收到这条命令。
    if (entry.window.isDestroyed() || (revision !== undefined && entry.revision !== revision)) {
      throw markDispatch(staleObservation(), 'not_dispatched');
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          try {
            return await debuggerApi.sendCommand(method, params) as T;
          } catch (error) {
            // 命令已经交给 Chromium 才失败（调试连接断开、页面被关闭）：无法确认页面是否处理。
            throw markDispatch(error, 'unknown');
          }
        })(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(markDispatch(new ApiError(50001, '工作浏览器页面响应超时'), 'unknown')), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
}

export function createBrowserHost(options: {
  hiddenWindowIdleMs?: number;
  maxHiddenWindows?: number;
  maxHiddenMemoryMb?: number;
} = {}): BrowserHostBridge & { close(): Promise<void> } {
  const work = session.fromPartition('persist:creaone-work');
  configurePartition(work);
  const windows = new Map<string, Map<BrowserMode, BrowserEntry>>();
  const listeners = new Set<(state: BrowserSessionState) => void>();
  const scrubbing = new Set<Promise<void>>();
  const hiddenWindowIdleMs = Math.max(1, Math.trunc(options.hiddenWindowIdleMs ?? defaultHiddenWindowIdleMs));
  const maxHiddenWindows = Math.max(0, Math.trunc(options.maxHiddenWindows ?? DEFAULT_MAX_HIDDEN_WINDOWS));
  const maxHiddenMemoryMb = Math.max(0, options.maxHiddenMemoryMb ?? DEFAULT_MAX_HIDDEN_MEMORY_MB);
  let clearing: Promise<void> | undefined;

  function state(id: string, mode: BrowserMode, entry?: BrowserEntry): BrowserSessionState {
    const blank = emptyBrowserState(id, mode);
    if (!entry || entry.window.isDestroyed()) return blank;
    const url = pageUrl(entry);
    return {
      ...blank, isOpen: Boolean(url), isVisible: entry.window.isVisible(), url, title: url ? entry.window.webContents.getTitle().slice(0, 1024) : '',
      handoffReason: entry.reason, lastObservationId: entry.observation?.id ?? null,
      screenshotDataUrl: entry.observation?.screenshotDataUrl ?? null,
      elements: entry.observation ? [...entry.observation.targets.values()].map(target => target.element) : [],
      error: entry.error,
      ...(entry.lastAction ? { lastAction: entry.lastAction } : {}),
    };
  }

  function emit(entry: BrowserEntry, open = true) {
    const value = state(entry.id, entry.mode, open ? entry : undefined);
    for (const listener of listeners) listener(value);
  }

  function cleanup(partition: Session) {
    const task = clearPartition(partition);
    scrubbing.add(task);
    void task.finally(() => scrubbing.delete(task)).catch(() => {});
    return task;
  }

  function cancelIdleReclaim(entry: BrowserEntry) {
    if (entry.idleTimer === undefined) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  function canReclaimIdleWindow(entry: BrowserEntry) {
    if (entry.window.isDestroyed()) return false;
    return shouldReclaimHiddenWindow({
      destroyed: false,
      visible: entry.window.isVisible(),
      interaction: entry.interaction,
      handoffPending: entry.handoffPending,
    });
  }

  function syncBackgroundThrottling(entry: BrowserEntry) {
    if (entry.window.isDestroyed()) return;
    const contents = entry.window.webContents;
    if (contents.isDestroyed()) return;
    const inGraceWindow = typeof entry.unthrottledUntil === 'number' && Date.now() < entry.unthrottledUntil;
    const throttle = !inGraceWindow && shouldThrottleHiddenWindow({
      destroyed: false,
      visible: entry.window.isVisible(),
      interaction: entry.interaction,
      handoffPending: entry.handoffPending,
    });
    contents.setBackgroundThrottling(throttle);
    if (throttle && entry.observation?.screenshotDataUrl) {
      // 隐藏空闲窗口释放主进程截图缓存，下次主动 observe 时重新采集。
      entry.observation = { ...entry.observation, screenshotDataUrl: '' };
    }
  }

  function extendUnthrottledGrace(entry: BrowserEntry, durationMs = 3_000) {
    if (entry.throttleTimer !== undefined) {
      clearTimeout(entry.throttleTimer);
      entry.throttleTimer = undefined;
    }
    entry.unthrottledUntil = Math.max(entry.unthrottledUntil ?? 0, Date.now() + durationMs);
    syncBackgroundThrottling(entry);
    entry.throttleTimer = setTimeout(() => {
      entry.throttleTimer = undefined;
      syncBackgroundThrottling(entry);
    }, durationMs + 50);
    entry.throttleTimer.unref?.();
  }

  function processMemoryByPid(): Map<number, number> {
    const map = new Map<number, number>();
    try {
      for (const metric of app.getAppMetrics()) {
        if (typeof metric.pid === 'number' && metric.memory?.workingSetSize > 0) {
          map.set(metric.pid, metric.memory.workingSetSize / 1024);
        }
      }
    } catch {
      // 无法采集进程内存时仍按隐藏窗口数量预算执行 LRU 回收。
    }
    return map;
  }

  function enforceHiddenWindowBudget(exclude?: BrowserEntry) {
    const memoryByPid = processMemoryByPid();
    const candidates = [];
    for (const contexts of windows.values()) {
      for (const entry of contexts.values()) {
        if (entry === exclude || entry.window.isDestroyed()) continue;
        const pid = entry.window.webContents.getOSProcessId();
        candidates.push({
          item: entry,
          destroyed: false,
          visible: entry.window.isVisible(),
          interaction: entry.interaction,
          handoffPending: entry.handoffPending,
          lastActiveAt: entry.lastActiveAt,
          memoryMb: memoryByPid.get(pid) ?? 0,
        });
      }
    }
    for (const evicted of selectHiddenWindowsToEvict(candidates, { maxHiddenWindows, maxHiddenMemoryMb })) {
      void destroy(evicted)?.catch(() => {});
    }
  }

  function scheduleIdleReclaim(entry: BrowserEntry) {
    syncBackgroundThrottling(entry);
    cancelIdleReclaim(entry);
    if (!canReclaimIdleWindow(entry)) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (canReclaimIdleWindow(entry)) destroy(entry);
    }, hiddenWindowIdleMs);
    entry.idleTimer.unref?.();
  }

  function destroy(entry: BrowserEntry, notify = true) {
    cancelIdleReclaim(entry);
    if (entry.throttleTimer !== undefined) {
      clearTimeout(entry.throttleTimer);
      entry.throttleTimer = undefined;
    }
    const contexts = windows.get(entry.id);
    if (contexts?.get(entry.mode) !== entry) return;
    contexts.delete(entry.mode);
    if (!contexts.size) windows.delete(entry.id);
    invalidate(entry);
    clearReadSnapshot(entry);
    if (!entry.window.isDestroyed()) entry.window.destroy();
    if (notify) emit(entry, false);
    if (entry.mode === 'ephemeral') return cleanup(entry.partition);
    work.flushStorageData();
    void work.cookies.flushStore().catch(() => {});
  }

  function entryFor(id: string, mode: BrowserMode) {
    const contexts = windows.get(id) ?? new Map<BrowserMode, BrowserEntry>();
    const existing = contexts.get(mode);
    if (existing) {
      existing.lastActiveAt = Date.now();
      return existing;
    }
    const partition = mode === 'work' ? work : session.fromPartition('ephemeral:creaone-' + id + '-' + randomUUID(), { cache: false });
    let createdEntry: BrowserEntry | undefined;
    if (mode === 'ephemeral') configurePartition(partition, () => createdEntry);
    const window = new BrowserWindow({
      width: 1100, height: 800, minWidth: 420, minHeight: 320, title: 'CreaOne 工作浏览器', show: false, autoHideMenuBar: true,
      webPreferences: { session: partition, contextIsolation: true, sandbox: true, nodeIntegration: false,
        webSecurity: true, webviewTag: false, devTools: false, backgroundThrottling: true },
    });
    const entry: BrowserEntry = {
      id, mode, partition, window, revision: 0, reason: null, error: null, interaction: 0, windowBlocked: false,
      handoffPending: false, lastActiveAt: Date.now(), allowedLocalOrigins: new Set(),
    };
    createdEntry = entry;
    const contents = window.webContents;
    contexts.set(mode, entry);
    windows.set(id, contexts);
    contents.setWindowOpenHandler(() => {
      markBlockedWindow(entry);
      entry.error = blockedWindowMessage;
      if (!entry.interaction) emit(entry);
      return { action: 'deny' };
    });
    const guardNavigation = (event: { url: string; preventDefault: () => void }) => {
      if (!isHttpUrl(event.url)) {
        event.preventDefault();
        return;
      }
      if (!isAllowedTargetForEntry(entry, event.url)) {
        event.preventDefault();
        entry.error = blockedPrivateRedirectMessage;
        if (!entry.interaction) emit(entry);
      }
    };
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('will-navigate', guardNavigation);
    contents.on('will-frame-navigate', guardNavigation);
    contents.on('will-redirect', guardNavigation);
    contents.on('did-start-navigation', event => {
      invalidate(entry);
      clearReadSnapshot(entry);
      if (event.isMainFrame) {
        entry.reason = isHttpUrl(event.url) ? urlChallenge(event.url) : null;
        entry.error = null;
      }
      if (!entry.interaction) emit(entry);
    });
    const navigated = () => {
      invalidate(entry);
      clearReadSnapshot(entry);
      entry.reason = urlChallenge(pageUrl(entry));
      if (!entry.interaction) emit(entry);
    };
    contents.on('did-navigate', navigated);
    contents.on('did-navigate-in-page', navigated);
    contents.on('page-title-updated', () => { if (!entry.interaction) emit(entry); });
    contents.on('render-process-gone', () => {
      invalidate(entry);
      clearReadSnapshot(entry);
      entry.error = '工作浏览器页面进程已退出';
      if (!entry.interaction) emit(entry);
    });
    window.on('close', event => {
      event.preventDefault();
      if (mode === 'work') {
        window.hide();
        scheduleIdleReclaim(entry);
      }
      else void destroy(entry)?.catch(() => {});
    });
    window.on('show', () => {
      entry.lastActiveAt = Date.now();
      scheduleIdleReclaim(entry);
      if (!entry.interaction) emit(entry);
    });
    window.on('hide', () => {
      scheduleIdleReclaim(entry);
      enforceHiddenWindowBudget();
      if (!entry.interaction) emit(entry);
    });
    window.on('resize', () => {
      if (!entry.observation) return;
      invalidate(entry);
      if (!entry.interaction) emit(entry);
    });
    enforceHiddenWindowBudget(entry);
    return entry;
  }

  function switchMode(id: string, mode: BrowserMode) {
    const previous = windows.get(id)?.get(mode === 'work' ? 'ephemeral' : 'work');
    if (previous) {
      invalidate(previous);
      previous.interaction += 1;
      try { previous.window.hide(); } finally { previous.interaction -= 1; }
    }
  }

  async function operate<T>(entry: BrowserEntry, operation: () => Promise<T>) {
    cancelIdleReclaim(entry);
    entry.lastActiveAt = Date.now();
    entry.interaction += 1;
    syncBackgroundThrottling(entry);
    try {
      return await operation();
    } finally {
      entry.interaction -= 1;
      entry.lastActiveAt = Date.now();
      scheduleIdleReclaim(entry);
      enforceHiddenWindowBudget();
    }
  }

  function takeBlockedWindow(entry: BrowserEntry) {
    if (!consumeBlockedWindow(entry)) return undefined;
    entry.error = null;
    return new ApiError(40001, blockedWindowMessage);
  }

  async function challenge(entry: BrowserEntry, send: SendCommand) {
    const url = pageUrl(entry);
    const revision = entry.revision;
    const reason = url ? await detectChallenge(send, url) : null;
    if (revision === entry.revision) entry.reason = reason;
  }

  async function screenshot(entry: BrowserEntry, send: SendCommand, options: { fullPage?: boolean } = {}) {
    const { window } = entry;
    if (window.isVisible() || !['win32', 'darwin'].includes(process.platform)) return captureScreenshot(send, options);
    // Chromium 在 Windows 隐藏窗口上可能没有用于 CDP 截图的绘制表面。
    window.setOpacity(0);
    window.setSkipTaskbar(true);
    window.setIgnoreMouseEvents(true);
    try {
      window.showInactive();
      return await captureScreenshot(send, options);
    } finally {
      if (!window.isDestroyed()) {
        window.hide();
        window.setIgnoreMouseEvents(false);
        window.setSkipTaskbar(false);
        window.setOpacity(1);
      }
    }
  }

  async function collectFreshObservation(
    entry: BrowserEntry,
    options: {
      includeScreenshot?: boolean;
      frameId?: string;
      query?: string;
      roles?: string[];
      interactiveOnly?: boolean;
      maxElements?: number;
    } = {},
  ) {
    invalidate(entry);
    entry.error = null;
    const revision = entry.revision;
    const send = command(entry, revision);
    await challenge(entry, send);
    if (entry.reason) return false;
    const observationId = randomUUID();
    const wantScreenshot = options.includeScreenshot === true;
    const [rawTargets, screenshotDataUrl] = await Promise.all([
      collectTargets(send, observationId, options.frameId ? { frameId: options.frameId } : undefined),
      wantScreenshot ? screenshot(entry, send) : Promise.resolve(''),
    ]);
    if (entry.revision !== revision) throw staleObservation();
    const lateBlocked = takeBlockedWindow(entry);
    if (lateBlocked) throw lateBlocked;
    const interactiveOnly = options.interactiveOnly !== false;
    const queryLower = options.query?.trim().toLowerCase();
    const roleSet = options.roles?.length ? new Set(options.roles) : undefined;
    const maxElements = Math.min(150, Math.max(1, options.maxElements ?? 80));
    const filteredTargets = new Map<string, BrowserTarget>();
    for (const [id, target] of rawTargets) {
      if (filteredTargets.size >= maxElements) break;
      const el = target.element;
      if (interactiveOnly && ['row', 'gridcell', 'columnheader'].includes(el.role)) continue;
      if (roleSet && !roleSet.has(el.role)) continue;
      if (queryLower && !el.name.toLowerCase().includes(queryLower) && !el.role.toLowerCase().includes(queryLower)) continue;
      filteredTargets.set(id, target);
    }
    entry.observation = { id: observationId, targets: filteredTargets, screenshotDataUrl };
    return true;
  }

  async function waitForCondition(
    entry: BrowserEntry,
    condition: BrowserWaitCondition,
    initialUrl: string,
  ): Promise<{ matched: boolean; elapsedMs: number }> {
    const timeoutMs = Math.min(15_000, Math.max(100, condition.timeoutMs ?? 3_000));
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    for (;;) {
      if (entry.window.isDestroyed() || entry.reason) {
        return { matched: false, elapsedMs: Date.now() - startedAt };
      }
      if (takeBlockedWindow(entry)) {
        entry.error = blockedWindowMessage;
        return { matched: false, elapsedMs: Date.now() - startedAt };
      }
      const currentUrl = pageUrl(entry);
      const urlChallengeReason = urlChallenge(currentUrl);
      if (urlChallengeReason) {
        entry.reason = urlChallengeReason;
        return { matched: false, elapsedMs: Date.now() - startedAt };
      }
      const urlChangedOk = !condition.urlChanged || (Boolean(currentUrl) && currentUrl !== initialUrl);
      const urlContainsOk = !condition.urlContains || currentUrl.includes(condition.urlContains);
      let domOk = !condition.text && !condition.textGone && !condition.selector;
      if (urlChangedOk && urlContainsOk && (condition.text || condition.textGone || condition.selector)) {
        const res = await pageMatchesWaitCondition(command(entry), condition).catch(() => ({
          textOk: false, textGoneOk: false, selectorOk: false, loading: false,
        }));
        domOk = res.textOk && res.textGoneOk && res.selectorOk;
      }
      if (urlChangedOk && urlContainsOk && domOk) {
        if (condition.stableMs && condition.stableMs > 0) {
          const remainingStable = Math.max(50, deadline - Date.now());
          const stable = await waitForPageStable(command(entry), {
            timeoutMs: remainingStable,
            stableMs: condition.stableMs,
          }).catch(() => ({ settled: true }));
          if (stable.settled) return { matched: true, elapsedMs: Date.now() - startedAt };
        } else {
          return { matched: true, elapsedMs: Date.now() - startedAt };
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { matched: false, elapsedMs: Date.now() - startedAt };
      }
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(80, remaining)));
    }
  }

  const bridge: BrowserHostBridge & { close(): Promise<void> } = {
    async open(id, mode, url, openOptions) {
      if (!isHttpUrl(url)) throw new ApiError(40001, '工作浏览器仅允许 HTTP 或 HTTPS 地址');
      const inspected = await inspectBrowserUrlTarget(url);
      if (inspected.classification === 'metadata') {
        throw new ApiError(40301, '禁止通过工作浏览器访问云元数据地址');
      }
      if (mode === 'work' && clearing) await clearing;
      switchMode(id, mode);
      const entry = entryFor(id, mode);
      if (inspected.classification !== 'public') {
        entry.allowedLocalOrigins ??= new Set();
        entry.allowedLocalOrigins.add(inspected.origin);
      }
      return operate(entry, async () => {
        invalidate(entry);
        clearReadSnapshot(entry);
        clearBlockedWindow(entry);
        entry.error = null;
        entry.reason = null;
        entry.lastAction = undefined;
        extendUnthrottledGrace(entry, 3_000);
        const contents = entry.window.webContents;
        const timeout = setTimeout(() => { if (!contents.isDestroyed()) contents.stop(); }, 15_000);
        try {
          await contents.loadURL(new URL(url).href);
          const landed = pageUrl(entry);
          if (landed && !isAllowedTargetForEntry(entry, landed)) {
            entry.error = blockedPrivateRedirectMessage;
            return state(id, mode, entry);
          }
          if (openOptions?.waitFor) {
            await waitForCondition(entry, openOptions.waitFor, '');
          } else {
            const waitMs = openOptions?.waitMs ?? 2_000;
            if (waitMs > 0) {
              await waitForPageStable(command(entry), { timeoutMs: waitMs }).catch(() => {});
            }
          }
          await challenge(entry, command(entry));
        } catch {
          if (!entry.window.isDestroyed()) entry.error = '无法打开工作浏览器页面，请检查地址或网络';
        } finally {
          clearTimeout(timeout);
        }
        return state(id, mode, entry);
      });
    },
    async observe(id, mode, observeOptions) {
      if (mode === 'work' && clearing) await clearing;
      switchMode(id, mode);
      const entry = windows.get(id)?.get(mode);
      if (!entry || !pageUrl(entry)) return state(id, mode, entry);
      return operate(entry, async () => {
        const blocked = takeBlockedWindow(entry);
        if (blocked) throw blocked;
        try {
          await collectFreshObservation(entry, observeOptions);
          return state(id, mode, entry);
        } catch (error) {
          emit(entry);
          throw error;
        }
      });
    },
    async read(id, mode, options) {
      const entry = windows.get(id)?.get(mode);
      const url = entry ? pageUrl(entry) : '';
      if (!entry || !url) throw new ApiError(40001, '请先打开工作浏览器网页');
      return operate(entry, async () => {
        const blocked = takeBlockedWindow(entry);
        if (blocked) throw blocked;
        if (options?.snapshotId) {
          const cached = entry.readSnapshot;
          const expired = cached && Date.now() - cached.createdAt > readSnapshotTtlMs;
          if (cached?.id === options.snapshotId && !expired) {
            if ((options.includeValues === true) !== cached.value.includesValues) {
              throw new ApiError(40001, '该快照的表单值采集范围不同，请从 offset 0 重新读取');
            }
            return pageContentFromSnapshot(cached.value, options, cached.id);
          }
          if (cached?.id === options.snapshotId) clearReadSnapshot(entry);
          throw new ApiError(40901, '页面正文快照已失效，请从 offset 0 重新读取');
        }
        if ((options?.offset ?? 0) > 0) {
          throw new ApiError(40001, '继续读取正文需要提供第一次读取返回的 snapshotId');
        }
        const revision = entry.revision;
        const send = command(entry);
        if (options?.waitFor) {
          await waitForCondition(entry, options.waitFor, '');
        } else if (options?.waitUntilStable !== false && !options?.snapshotId) {
          await waitForPageStable(send, { timeoutMs: options?.waitUntilStable ? 3_000 : 1_200 }).catch(() => {});
        }
        await challenge(entry, send);
        if (entry.reason) throw new ApiError(40302, entry.reason);
        const pageMeta = { url, title: entry.window.webContents.getTitle().slice(0, 1024) };
        const snapshot = options?.paginate
          ? await collectPaginatedTables(send, pageMeta, {
              maxPages: options.maxPages,
              tableIndex: options.tableIndex,
              includeValues: options.includeValues === true,
              frameId: options.frameId,
            })
          : await collectPageSnapshot(send, pageMeta, {
              includeValues: options?.includeValues === true,
              frameId: options?.frameId,
            });
        if (entry.revision !== revision) throw new ApiError(40901, '页面已变化，请从 offset 0 重新读取');
        const lateBlocked = takeBlockedWindow(entry);
        if (lateBlocked) throw lateBlocked;
        const snapshotId = randomUUID();
        entry.readSnapshot = { id: snapshotId, createdAt: Date.now(), value: snapshot };
        return pageContentFromSnapshot(snapshot, options, snapshotId);
      });
    },
    async screenshot(id, mode, options) {
      const entry = windows.get(id)?.get(mode);
      const url = entry ? pageUrl(entry) : '';
      if (!entry || !url) throw new ApiError(40001, '请先打开工作浏览器网页');
      return operate(entry, async () => {
        const blocked = takeBlockedWindow(entry);
        if (blocked) throw blocked;
        const send = command(entry);
        await challenge(entry, send);
        if (entry.reason) throw new ApiError(40302, entry.reason);
        const fullPage = options?.fullPage === true;
        const dataUrl = await screenshot(entry, send, { fullPage });
        if (entry.observation) {
          entry.observation = { ...entry.observation, screenshotDataUrl: dataUrl };
        }
        const metrics = await send<{ cssVisualViewport?: { clientWidth?: number; clientHeight?: number }; cssContentSize?: { width?: number; height?: number } }>('Page.getLayoutMetrics').catch(() => undefined);
        const width = fullPage ? (metrics?.cssContentSize?.width ?? metrics?.cssVisualViewport?.clientWidth ?? null) : (metrics?.cssVisualViewport?.clientWidth ?? null);
        const height = fullPage ? (metrics?.cssContentSize?.height ?? metrics?.cssVisualViewport?.clientHeight ?? null) : (metrics?.cssVisualViewport?.clientHeight ?? null);
        const base64Len = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1).length : dataUrl.length;
        const bytes = Math.floor(base64Len * 0.75);
        emit(entry);
        return {
          url,
          title: entry.window.webContents.getTitle().slice(0, 1024),
          fullPage,
          width: typeof width === 'number' ? Math.round(width) : null,
          height: typeof height === 'number' ? Math.round(height) : null,
          mimeType: 'image/jpeg' as const,
          bytes,
          capturedAt: new Date().toISOString(),
          targetVerified: true,
        };
      });
    },
    async scrollTo(id, mode, options) {
      const entry = windows.get(id)?.get(mode);
      if (!entry || !pageUrl(entry)) throw new ApiError(40001, '请先打开工作浏览器网页');
      return operate(entry, async () => {
        const blocked = takeBlockedWindow(entry);
        if (blocked) throw blocked;
        const cached = entry.readSnapshot;
        const expired = cached && Date.now() - cached.createdAt > readSnapshotTtlMs;
        if (!cached || cached.id !== options.snapshotId || expired) {
          if (cached?.id === options.snapshotId) clearReadSnapshot(entry);
          throw new ApiError(40901, '页面正文快照已失效，请从 offset 0 重新读取');
        }
        const revision = entry.revision;
        const send = command(entry, revision);
        await challenge(entry, send);
        if (entry.reason) throw new ApiError(40302, entry.reason);
        try {
          await scrollSnapshotIntoView(send, cached.value, options.offset);
        } catch (error) {
          if (error instanceof ApiError) throw error;
          clearReadSnapshot(entry);
          entry.observation = undefined;
          throw new ApiError(40001, '原正文位置已变化，请重新读取网页');
        }
        if (entry.revision !== revision) throw new ApiError(40901, '页面已变化，请重新读取网页');
        const lateBlocked = takeBlockedWindow(entry);
        if (lateBlocked) throw lateBlocked;
        entry.observation = undefined;
        return state(id, mode, entry);
      });
    },
    async act(id, mode, input, signal) {
      const entry = windows.get(id)?.get(mode);
      if (!entry || entry.observation?.id !== input.observationId) throw staleObservation();
      const action = browserActSchema.safeParse(input);
      if (!action.success) throw new ApiError(40001, '工作浏览器动作参数无效');
      const observationTargets = entry.observation.targets;
      const target = input.targetId ? observationTargets.get(input.targetId) : undefined;
      const initialUrl = pageUrl(entry);
      invalidate(entry);
      const actRevision = entry.revision;
      return operate(entry, async () => {
        const priorBlocked = takeBlockedWindow(entry);
        if (priorBlocked) throw priorBlocked;
        const send = command(entry, actRevision);
        clearBlockedWindow(entry);
        const checkContinue = () => {
          if (signal?.aborted) return '操作已取消，已停止后续字段';
          if (entry.window.isDestroyed()) return '工作浏览器窗口已关闭，已停止后续字段';
          if (entry.revision !== actRevision) return '页面在批量填表途中跳转或变化，已停止后续字段';
          if (takeBlockedWindow(entry)) {
            entry.error = blockedWindowMessage;
            return blockedWindowMessage;
          }
          const nextReason = urlChallenge(pageUrl(entry));
          if (nextReason) {
            entry.reason = nextReason;
            return nextReason;
          }
          return undefined;
        };
        let receipt: BrowserDispatchReceipt;
        try {
          await challenge(entry, send);
          if (entry.reason) receipt = { state: 'not_dispatched', error: '页面需要人工处理后才能操作' };
          else {
            if (action.data.action !== 'scroll') clearReadSnapshot(entry);
            receipt = await dispatchBrowserAction(
              entry.window.webContents,
              send,
              action.data,
              target,
              observationTargets,
              checkContinue,
            );
          }
        } catch (error) {
          // 输入事件开始发出之前就失败：页面没有收到任何输入，照原样报错，由上层记为「未发出」。
          emit(entry);
          if (error instanceof ApiError) throw error;
          throw new ApiError(40001, '工作浏览器无法对当前页面执行该动作');
        }
        // 输入事件已经开始发出：之后无论页面跳转、超时还是断线，都只记在回执里，不再当作动作失败。
        entry.lastAction = {
          ...receipt, action: action.data.action,
          ...(target?.element.name ? { targetName: target.element.name } : {}),
          at: new Date().toISOString(),
        };
        if (receipt.state !== 'not_dispatched') {
          extendUnthrottledGrace(entry, 2_500);
          await new Promise<void>(resolve => setImmediate(resolve));
          // 点击打开的新窗口被拦截：动作已经发出，只附带提示，不回滚成失败。
          if (takeBlockedWindow(entry)) entry.error = blockedWindowMessage;
        }
        if (receipt.state === 'dispatched' && !entry.error && !entry.reason) {
          let waitMatched: boolean | undefined;
          if (action.data.waitFor) {
            const waitResult = await waitForCondition(entry, action.data.waitFor, initialUrl);
            waitMatched = waitResult.matched;
            entry.lastAction = {
              ...entry.lastAction,
              waitMatched: waitResult.matched,
              waitElapsedMs: waitResult.elapsedMs,
            };
          }
          const finalUrl = pageUrl(entry);
          const urlChanged = Boolean(finalUrl && initialUrl && finalUrl !== initialUrl);
          entry.lastAction = {
            ...entry.lastAction,
            urlChanged,
            navigationVerified: urlChanged || waitMatched === true,
          };
          if (action.data.observeAfter === true && !entry.error && !entry.reason) {
            try {
              await collectFreshObservation(entry, { includeScreenshot: false });
            } catch (error) {
              if (error instanceof ApiError && error.message === blockedWindowMessage) {
                entry.error = blockedWindowMessage;
              }
              // 后置观察遇到瞬时导航或失败时不破坏已发出的动作回执。
            }
          }
        }
        return state(id, mode, entry);
      });
    },
    async setVisibility(id, mode, visible) {
      const entry = windows.get(id)?.get(mode);
      if (!entry) return state(id, mode);
      return operate(entry, async () => {
        if (visible) entry.window.show();
        else entry.window.hide();
        return state(id, mode, entry);
      });
    },
    async requestHumanHandoff(id, mode) {
      const entry = windows.get(id)?.get(mode);
      if (!entry || !pageUrl(entry)) throw new ApiError(40001, '请先在工作浏览器打开网页');
      return operate(entry, async () => {
        invalidate(entry);
        entry.handoffPending = true;
        entry.window.setAlwaysOnTop(true, 'floating');
        if (entry.window.isMinimized()) entry.window.restore();
        entry.window.show();
        entry.window.focus();
        return state(id, mode, entry);
      });
    },
    async resolveHandoff(id, mode) {
      const entry = windows.get(id)?.get(mode);
      if (entry) {
        return operate(entry, async () => {
          invalidate(entry);
          clearReadSnapshot(entry);
          entry.handoffPending = false;
          entry.reason = urlChallenge(pageUrl(entry));
          entry.window.setAlwaysOnTop(false);
          return state(id, mode, entry);
        });
      }
      return state(id, mode, entry);
    },
    async closePage(id, mode) {
      const entry = windows.get(id)?.get(mode);
      if (!entry) return state(id, mode);
      await destroy(entry, false);
      return state(id, mode);
    },
    clearWorkStorage() {
      clearing ??= Promise.resolve().then(async () => {
        for (const contexts of windows.values()) {
          const entry = contexts.get('work');
          if (entry) destroy(entry);
        }
        await clearPartition(work);
        work.flushStorageData();
        await work.cookies.flushStore();
      }).finally(() => { clearing = undefined; });
      return clearing;
    },
    async closeSession(id) {
      await Promise.all([...(windows.get(id)?.values() ?? [])].map(entry => destroy(entry)));
      work.flushStorageData();
      await work.cookies.flushStore();
    },
    onStateChanged(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async close() {
      await Promise.allSettled([...windows.keys()].map(id => bridge.closeSession(id)));
      await Promise.allSettled([...scrubbing, clearing]);
    },
  };
  return bridge;
}
