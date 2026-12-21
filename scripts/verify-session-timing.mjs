import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-timing-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

const sleep = ms => new Promise(done => setTimeout(done, ms));

function seed() {
  const db = new Store(home);
  try {
    const workspaceId = db.workspaces()[0].id;
    const sessionB = db.createSession({ workspaceId, title: '审批失败接管回归' });
    db.append(sessionB.id, 'user', 'user_message', { turnId: 'b-base', content: '审批基准提问 B' });
    db.append(sessionB.id, 'system', 'turn_started', { turnId: 'b-base', scene: 'coding', harnessId: 'creaone-native', modelId: 'test-model' });
    db.append(sessionB.id, 'assistant', 'assistant_message', { turnId: 'b-base', content: '审批基准回答 B' });
    db.append(sessionB.id, 'system', 'turn_completed', { turnId: 'b-base', finishReason: 'stop' });

    const sessionA = db.createSession({ workspaceId, title: '旧历史晚到回归' });
    db.append(sessionA.id, 'user', 'user_message', { turnId: 'a-base', content: '旧提问 A' });
    db.append(sessionA.id, 'system', 'turn_started', { turnId: 'a-base', scene: 'coding', harnessId: 'creaone-native', modelId: 'test-model' });
    db.append(sessionA.id, 'assistant', 'assistant_message', { turnId: 'a-base', content: '旧回答 A' });
    db.append(sessionA.id, 'system', 'turn_completed', { turnId: 'a-base', finishReason: 'stop' });

    db.patchUpdateConfig({ autoCheckOnStartup: false });
    return { sessionAId: sessionA.id, sessionBId: sessionB.id };
  } finally {
    db.close();
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function createTimingProxy(upstreamBaseUrl) {
  const upstream = new URL(upstreamBaseUrl);
  const basePath = upstream.pathname.replace(/\/$/, '');
  const sseClients = new Map();
  let nextSseId = 10000;

  let historyHold = null;
  let sendHold = null;
  let approvalPolicy = null;

  const stripBase = pathname => (basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname);

  const pushSse = (sessionId, eventName, data) => {
    const set = sseClients.get(sessionId);
    assert.ok(set && set.size > 0, `未找到会话 ${sessionId} 的活跃 SSE 连接`);
    const id = String(++nextSseId);
    const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of set) {
      res.write(frame);
    }
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const relPath = stripBase(reqUrl.pathname);

    // 统一提供合成可用模型，避免测试依赖真实 API Key。
    if (req.method === 'GET' && relPath === '/models') {
      sendJson(res, 200, {
        code: 0,
        message: 'ok',
        data: [{
          id: 'mock-provider',
          name: '合成测试供应商',
          protocol: 'openai_compatible',
          baseUrl: 'http://127.0.0.1:9/v1',
          models: ['test-model'],
          isDefault: true,
          isUtility: false,
          keyConfigured: true,
          keyHint: 'mock',
        }],
      });
      return;
    }

    // 拦截并挂起指定会话的 SSE 连接，便于在精准时序点注入实时事件。
    const streamMatch = req.method === 'GET' ? relPath.match(/^\/sessions\/([^/]+)\/stream$/) : null;
    if (streamMatch) {
      const sessionId = decodeURIComponent(streamMatch[1]);
      const proxyReq = http.request({
        hostname: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: upstream.host },
      }, proxyRes => {
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
        let set = sseClients.get(sessionId);
        if (!set) {
          set = new Set();
          sseClients.set(sessionId, set);
        }
        set.add(res);
        proxyRes.pipe(res);
        const cleanup = () => {
          set.delete(res);
          if (set.size === 0) sseClients.delete(sessionId);
        };
        res.on('close', cleanup);
        proxyRes.on('end', cleanup);
      });
      proxyReq.on('error', err => {
        if (!res.headersSent) sendJson(res, 502, { code: 50001, message: err.message });
      });
      req.on('close', () => proxyReq.destroy());
      proxyReq.end();
      return;
    }

    // 拦截历史响应并挂起，等实时轮次完成后再放回旧快照，并跟踪请求是否被客户端提前 abort。
    const historyMatch = req.method === 'GET' ? relPath.match(/^\/sessions\/([^/]+)\/history$/) : null;
    if (historyMatch && historyHold && decodeURIComponent(historyMatch[1]) === historyHold.sessionId) {
      const activeHold = historyHold;
      historyHold = null;
      let released = false;
      res.on('close', () => {
        if (!released) activeHold.markAborted();
      });
      const proxyReq = http.request({
        hostname: upstream.hostname,
        port: upstream.port,
        method: 'GET',
        path: req.url,
        headers: { ...req.headers, host: upstream.host },
      }, proxyRes => {
        const chunks = [];
        proxyRes.on('data', chunk => chunks.push(chunk));
        proxyRes.on('end', () => {
          const body = Buffer.concat(chunks);
          activeHold.markCaptured(() => {
            released = true;
            if (!res.destroyed) {
              res.writeHead(proxyRes.statusCode || 200, {
                'Content-Type': proxyRes.headers['content-type'] || 'application/json; charset=utf-8',
                'Content-Length': body.length,
              });
              res.end(body);
            }
          });
        });
      });
      proxyReq.on('error', err => {
        if (!res.headersSent) sendJson(res, 502, { code: 50001, message: err.message });
      });
      proxyReq.end();
      return;
    }

    // 拦截消息发送回执，用于验证发送 HTTP 回执晚于 turn_completed 时不会复活运行态。
    const sendMatch = req.method === 'POST' ? relPath.match(/^\/sessions\/([^/]+)\/messages$/) : null;
    if (sendMatch && sendHold && decodeURIComponent(sendMatch[1]) === sendHold.sessionId) {
      const activeHold = sendHold;
      sendHold = null;
      req.resume();
      req.on('end', () => {
        activeHold.markCaptured(() => {
          if (!res.destroyed) {
            sendJson(res, 200, {
              code: 0,
              message: 'ok',
              data: { turnId: activeHold.turnId },
            });
          }
        });
      });
      return;
    }

    // 拦截审批查询，模拟连续短暂失败与第 2 次查询途中触发焦点回调。
    const approvalsMatch = req.method === 'GET' ? relPath.match(/^\/sessions\/([^/]+)\/approvals$/) : null;
    if (approvalsMatch && approvalPolicy && decodeURIComponent(approvalsMatch[1]) === approvalPolicy.sessionId) {
      const policy = approvalPolicy;
      if (policy.mode === 'fail') {
        policy.count += 1;
        const current = policy.count;
        if (policy.holdAt === current) {
          policy.holdAt = null;
          policy.markHeld(() => {
            if (!res.destroyed) {
              sendJson(res, 500, { code: 50001, message: `模拟审批查询失败 #${current}` });
            }
          });
          return;
        }
        sendJson(res, 500, { code: 50001, message: `模拟审批查询失败 #${current}` });
        return;
      }
      if (policy.mode === 'ok') {
        policy.count += 1;
        sendJson(res, 200, { code: 0, message: 'ok', data: [] });
        return;
      }
    }

    // 其余请求原样透传到真实 runtime。
    const proxyReq = http.request({
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: upstream.host },
    }, proxyRes => {
      res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', err => {
      if (!res.headersSent) sendJson(res, 502, { code: 50001, message: err.message });
    });
    req.pipe(proxyReq);
  });

  return {
    async start() {
      await new Promise(done => server.listen(0, '127.0.0.1', done));
      const { port } = server.address();
      return `http://127.0.0.1:${port}${basePath}`;
    },
    async close() {
      for (const set of sseClients.values()) {
        for (const res of set) res.destroy();
      }
      sseClients.clear();
      await new Promise(done => server.close(() => done()));
    },
    hasSse(sessionId) {
      return (sseClients.get(sessionId)?.size || 0) > 0;
    },
    pushSse,
    holdNextHistory(sessionId) {
      let release;
      let markCaptured;
      let aborted = false;
      const captured = new Promise(done => { markCaptured = done; });
      historyHold = {
        sessionId,
        markAborted: () => { aborted = true; },
        markCaptured: releaseFn => {
          release = releaseFn;
          markCaptured();
        },
      };
      return {
        captured,
        release: () => release?.(),
        wasAborted: () => aborted,
      };
    },
    holdNextSend(sessionId, turnId) {
      let release;
      let markCaptured;
      const captured = new Promise(done => { markCaptured = done; });
      sendHold = {
        sessionId,
        turnId,
        markCaptured: releaseFn => {
          release = releaseFn;
          markCaptured();
        },
      };
      return { captured, release: () => release?.() };
    },
    setApprovalPolicy(sessionId, mode, holdAt = null) {
      let releaseHeld;
      let markHeld;
      const held = new Promise(done => { markHeld = done; });
      const policy = {
        sessionId,
        mode,
        holdAt,
        count: 0,
        markHeld: releaseFn => {
          releaseHeld = releaseFn;
          markHeld();
        },
      };
      approvalPolicy = policy;
      return {
        held,
        releaseHeld: () => releaseHeld?.(),
        getCount: () => policy.count,
      };
    },
    clearApprovalPolicy() {
      approvalPolicy = null;
    },
  };
}

async function waitUntil(check, message, timeoutMs = 6000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleep(40);
  }
  throw new Error(message);
}

let runtime;
let proxy;
let win;

void app.whenReady().then(async () => {
  const { sessionAId, sessionBId } = seed();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  proxy = createTimingProxy(runtime.config.baseUrl);
  const proxyBaseUrl = await proxy.start();

  ipcMain.handle('creaone:runtime', () => ({ ...runtime.config, baseUrl: proxyBaseUrl }));
  ipcMain.handle('creaone:window-theme', () => undefined);
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-state', () => null);
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  for (const key of ['approval-notifications', 'task-notifications', 'notification-status']) {
    ipcMain.handle('creaone:' + key, () => ({ enabled: false }));
  }

  win = new BrowserWindow({
    show: false,
    width: 1120,
    height: 760,
    useContentSize: true,
    webPreferences: {
      preload: resolve('electron/dist/electron/preload.cjs'),
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  const evalPage = code => win.webContents.executeJavaScript(code);
  const setComposer = value => evalPage(`(() => {
    const el = document.querySelector('.composer-input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  await win.loadFile(resolve('renderer/dist/index.html'));
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.error('[RENDERER]', message);
  });

  // 先停在已就绪的 sessionB，再切回 sessionA 以触发未被 abort 的初始旧历史请求（preserveHistory: false）。
  await waitUntil(async () => evalPage(`Boolean(document.querySelector('.session-item'))`), '会话列表未加载');
  await evalPage(`(() => {
    const target = Array.from(document.querySelectorAll('.session-item')).find(el => el.textContent.includes('审批失败接管回归'));
    target?.click();
  })()`);
  await waitUntil(async () => proxy.hasSse(sessionBId) && await evalPage(`document.body.innerText.includes('审批基准回答 B') && !document.querySelector('.approval-sync-state')`), 'sessionB 未就绪');

  // 场景 1a：preserveHistory: false 初始旧历史晚到且未被 abort，靠 isTurnAfterSnapshot 保留刚完成的轮次。
  const heldInitial = proxy.holdNextHistory(sessionAId);
  await evalPage(`(() => {
    const target = Array.from(document.querySelectorAll('.session-item')).find(el => el.textContent.includes('旧历史晚到回归'));
    target?.click();
  })()`);
  await heldInitial.captured;
  await waitUntil(() => proxy.hasSse(sessionAId), 'sessionA SSE 未建连');

  proxy.pushSse(sessionAId, 'user_message', { sessionId: sessionAId, turnId: 't-late-done', content: '桌面时序新提问' });
  proxy.pushSse(sessionAId, 'turn_started', { sessionId: sessionAId, turnId: 't-late-done', scene: 'coding', harnessId: 'creaone-native', modelId: 'test-model' });
  proxy.pushSse(sessionAId, 'text_delta', { sessionId: sessionAId, turnId: 't-late-done', delta: '桌面时序完整回答' });
  await waitUntil(
    () => evalPage(`document.body.innerText.includes('桌面时序完整回答')`),
    '实时流式回答未先行渲染'
  );
  proxy.pushSse(sessionAId, 'turn_completed', { sessionId: sessionAId, turnId: 't-late-done', finishReason: 'stop' });

  await waitUntil(
    () => evalPage(`document.body.innerText.includes('桌面时序新提问') && document.body.innerText.includes('桌面时序完整回答') && !document.querySelector('.stop-btn')`),
    '实时完成轮次未先于旧历史显示'
  ).catch(async err => {
    console.error('页面正文:', await evalPage(`document.body.innerText.slice(0, 800)`));
    console.error('停止按钮:', await evalPage(`Boolean(document.querySelector('.stop-btn'))`));
    throw err;
  });

  assert.equal(heldInitial.wasAborted(), false, '初始旧历史请求被提前中止，未命中真实晚到路径');
  heldInitial.release();
  await sleep(450);
  const scenario1aOk = await evalPage(`document.body.innerText.includes('桌面时序新提问') && document.body.innerText.includes('桌面时序完整回答') && !document.querySelector('.stop-btn')`);
  assert.equal(scenario1aOk, true, '初始旧历史晚到后，刚完成的一轮消息消失或误恢复停止按钮');
  console.log('场景 1a 通过：初始旧历史晚到（preserveHistory=false 且未 abort）未抹除刚完成的新轮次');

  // 场景 1b：heartbeat replayGap 触发 preserveHistory=true 实时补拉返回滞后快照，仍保留本进程已追踪轮次。
  const heldReplay = proxy.holdNextHistory(sessionAId);
  proxy.pushSse(sessionAId, 'heartbeat', { replayGap: true });
  await heldReplay.captured;

  proxy.pushSse(sessionAId, 'user_message', { sessionId: sessionAId, turnId: 't-replay-done', content: '补拉时序提问' });
  proxy.pushSse(sessionAId, 'turn_started', { sessionId: sessionAId, turnId: 't-replay-done', scene: 'coding', harnessId: 'creaone-native', modelId: 'test-model' });
  proxy.pushSse(sessionAId, 'text_delta', { sessionId: sessionAId, turnId: 't-replay-done', delta: '补拉时序回答' });
  proxy.pushSse(sessionAId, 'turn_completed', { sessionId: sessionAId, turnId: 't-replay-done', finishReason: 'stop' });

  await waitUntil(
    () => evalPage(`document.body.innerText.includes('补拉时序提问') && document.body.innerText.includes('补拉时序回答') && !document.querySelector('.stop-btn')`),
    'replayGap 期间实时完成轮次未显示'
  );
  heldReplay.release();
  await sleep(450);
  const scenario1bOk = await evalPage(`document.body.innerText.includes('补拉时序提问') && document.body.innerText.includes('补拉时序回答') && document.body.innerText.includes('桌面时序完整回答') && !document.querySelector('.stop-btn')`);
  assert.equal(scenario1bOk, true, 'replayGap 实时补拉滞后快照抹除了近期已追踪轮次');
  console.log('场景 1b 通过：replayGap 滞后快照（preserveHistory=true）未抹除近期已追踪轮次');

  // 场景 2：HTTP 发送回执晚于 turn_completed 到达，不能把已结束轮次重新标回运行中或产生重复提问。
  const heldSend = proxy.holdNextSend(sessionAId, 't-fast-ack');
  await waitUntil(() => evalPage(`Boolean(document.querySelector('.composer-input'))`), '缺少输入框');
  await setComposer('快速完成回执测试');
  await waitUntil(() => evalPage(`Boolean(document.querySelector('.send-btn:enabled'))`), '发送按钮未启用');
  await evalPage(`document.querySelector('.send-btn').click()`);
  await heldSend.captured;

  proxy.pushSse(sessionAId, 'user_message', { sessionId: sessionAId, turnId: 't-fast-ack', content: '快速完成回执测试' });
  proxy.pushSse(sessionAId, 'turn_started', { sessionId: sessionAId, turnId: 't-fast-ack', scene: 'coding', harnessId: 'creaone-native', modelId: 'test-model' });
  proxy.pushSse(sessionAId, 'text_delta', { sessionId: sessionAId, turnId: 't-fast-ack', delta: '极速回答完成' });
  proxy.pushSse(sessionAId, 'turn_completed', { sessionId: sessionAId, turnId: 't-fast-ack', finishReason: 'stop' });

  await waitUntil(
    () => evalPage(`document.body.innerText.includes('极速回答完成') && !document.querySelector('.stop-btn')`),
    '快速完成轮次未显示或仍在运行'
  );

  heldSend.release();
  await sleep(350);
  const scenario2 = await evalPage(`(() => ({
    hasAnswer: document.body.innerText.includes('极速回答完成'),
    hasStop: Boolean(document.querySelector('.stop-btn')),
    userCount: Array.from(document.querySelectorAll('.msg-user-text, .msg-user, .user-bubble')).filter(el => el.textContent?.includes('快速完成回执测试')).length,
    bodyMatches: (document.body.innerText.match(/快速完成回执测试/g) || []).length
  }))()`);
  assert.equal(scenario2.hasAnswer, true, '发送回执晚到后回答丢失');
  assert.equal(scenario2.hasStop, false, '发送回执晚到后把已结束轮次重新标回运行中');
  assert.equal(scenario2.bodyMatches, 1, `快速完成回执测试提问出现重复: ${JSON.stringify(scenario2)}`);
  console.log('场景 2 通过：发送回执晚于结束事件未复活运行态且未重复提问');

  // 场景 3：审批接口短暂连续失败且第 2 次途中触发窗口焦点回调，最新代次接管有界重试并在 5s 内收敛为 error / 重新检查，保留草稿且不放行。
  const firstFail = proxy.setApprovalPolicy(sessionBId, 'fail');
  await evalPage(`(() => {
    const target = Array.from(document.querySelectorAll('.session-item')).find(el => el.textContent.includes('审批失败接管回归'));
    target?.click();
  })()`);
  await waitUntil(
    () => evalPage(`document.body.innerText.includes('审批基准回答 B') && Boolean(document.querySelector('.approval-sync-retry'))`),
    'sessionB 未进入可重新检查的审批错误态'
  );
  assert.ok(firstFail.getCount() >= 1);

  // 点击「重新检查」进入 loading，然后在第 2 次查询途中触发窗口焦点回调后再放行失败。
  const recheckFail = proxy.setApprovalPolicy(sessionBId, 'fail', 2);
  await evalPage(`document.querySelector('.approval-sync-retry').click()`);
  await recheckFail.held;

  const loadingBanner = await evalPage(`document.querySelector('.approval-sync-state')?.textContent || ''`);
  assert.match(loadingBanner, /正在核对待审批操作/u, `预期处于核对中状态，实际为: ${loadingBanner}`);

  await setComposer('审批失败期间的草稿');
  await evalPage(`window.dispatchEvent(new Event('focus'))`);
  await sleep(120);
  recheckFail.releaseHeld();

  await waitUntil(
    () => evalPage(`Boolean(document.querySelector('.approval-sync-retry'))`),
    '5 秒内未从核对中收敛到错误态并显示「重新检查」',
    5000
  );
  const scenario3 = await evalPage(`(() => ({
    retryText: document.querySelector('.approval-sync-retry')?.textContent?.trim(),
    banner: document.querySelector('.approval-sync-state')?.textContent || '',
    sendDisabled: Boolean(document.querySelector('.send-btn')?.disabled),
    draft: document.querySelector('.composer-input')?.value || ''
  }))()`);
  assert.ok(recheckFail.getCount() >= 3, `最新代次未接管后续有界重试，仅请求了 ${recheckFail.getCount()} 次`);
  assert.equal(scenario3.retryText, '重新检查');
  assert.equal(scenario3.sendDisabled, true, '审批未确认时不得放行发送按钮');
  assert.equal(scenario3.draft, '审批失败期间的草稿', '审批失败后草稿丢失');
  console.log(`场景 3a 通过：并发焦点后由最新代次完成 ${recheckFail.getCount()} 次有界尝试并收敛至重新检查`);

  // 恢复审批接口后手动点击「重新检查」，确认恢复发送能力且草稿保留。
  proxy.setApprovalPolicy(sessionBId, 'ok');
  await evalPage(`document.querySelector('.approval-sync-retry').click()`);
  await waitUntil(
    () => evalPage(`!document.querySelector('.approval-sync-state') && Boolean(document.querySelector('.send-btn:enabled'))`),
    '恢复审批接口后点击「重新检查」未放行发送'
  );
  const draftAfterRecover = await evalPage(`document.querySelector('.composer-input')?.value || ''`);
  assert.equal(draftAfterRecover, '审批失败期间的草稿', '恢复审批状态后草稿丢失');
  proxy.clearApprovalPolicy();
  console.log('场景 3b 通过：恢复后点击重新检查立即恢复发送且草稿保留');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  win?.destroy();
  await proxy?.close();
  await runtime?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(process.exitCode ?? 0);
});
