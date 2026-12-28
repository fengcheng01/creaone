import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkDesktopBrowserTargetAllowed,
  checkWorkBrowserToolAllowed,
  formatTaskBrowserRouteGuidance,
  hasTaskBrowserRouteConstraint,
  matchesDesktopBrowserBrand,
  resolveTaskBrowserRoute,
  SessionBrowserRouteStore,
} from '../src/runtime/browser-route.ts';
import { TurnProgressGuard } from '../src/runtime/progress-guard.ts';
import { mergePaginatedTableRows, pageContentFromSnapshot } from '../electron/browser-cdp.ts';
import { estimateTokens } from '../common/token-estimate.ts';
import { browserReadSchema, browserScreenshotSchema } from '../src/shared/contract.ts';
import { createDesktopRig, userScope } from './fixtures/desktop-helper.mjs';

test('resolveTaskBrowserRoute 准确区分本机 Edge/Chrome、工作浏览器与自动模式，避免误伤技术词', () => {
  const edge = resolveTaskBrowserRoute({ userText: '请在 Microsoft Edge 里打开报表页并核对数据' });
  assert.equal(edge.mode, 'desktop_browser');
  assert.equal(edge.desktopBrowser, 'edge');
  assert.equal(edge.source, 'user_prompt');

  const chrome = resolveTaskBrowserRoute({ userText: '用 Chrome 浏览器查看后台订单' });
  assert.equal(chrome.mode, 'desktop_browser');
  assert.equal(chrome.desktopBrowser, 'chrome');

  const work = resolveTaskBrowserRoute({ userText: '用 CreaOne 工作浏览器打开文档站' });
  assert.equal(work.mode, 'work_browser');
  assert.equal(work.source, 'user_prompt');

  const negated = resolveTaskBrowserRoute({ userText: '不要用工作浏览器，打开本机浏览器核对' });
  assert.equal(negated.mode, 'desktop_browser');
  assert.equal(negated.desktopBrowser, 'any_desktop_browser');

  const auto = resolveTaskBrowserRoute({ userText: '帮我分析一下 edge case 和 border edge 样式，顺便查下资料' });
  assert.equal(auto.mode, 'auto');

  const cdpTech = resolveTaskBrowserRoute({ userText: '检查一下 chrome devtools protocol 报错' });
  assert.equal(cdpTech.mode, 'auto');

  const pref = resolveTaskBrowserRoute({ userText: '查一下最新公告', preferWorkBrowser: true });
  assert.equal(pref.mode, 'work_browser');
  assert.equal(pref.source, 'session_preference');
});

test('P1-1：常用中文表达、否定语境切换与续发任务目标继承', () => {
  // 常用中文表达识别为本机真实浏览器
  for (const prompt of ['打开本地浏览器', '用电脑上的浏览器查下报表', '打开默认浏览器看看', '操作我打开的浏览器']) {
    const r = resolveTaskBrowserRoute({ userText: prompt });
    assert.equal(r.mode, 'desktop_browser', `未识别为 desktop_browser: ${prompt}`);
    assert.equal(r.desktopBrowser, 'any_desktop_browser', `应归为 any_desktop_browser: ${prompt}`);
    assert.equal(r.source, 'user_prompt');
  }

  // 否定语境：被否定的目标不得作为正选
  const negEdgeToWork = resolveTaskBrowserRoute({ userText: '不要用 Edge 浏览器，使用 CreaOne 工作浏览器' });
  assert.equal(negEdgeToWork.mode, 'work_browser');
  assert.equal(negEdgeToWork.source, 'user_prompt');

  const negEdgePivotWork = resolveTaskBrowserRoute({ userText: '不要用 Edge 浏览器改用 CreaOne 工作浏览器' });
  assert.equal(negEdgePivotWork.mode, 'work_browser');
  assert.equal(negEdgePivotWork.source, 'user_prompt');

  const negChromeToEdge = resolveTaskBrowserRoute({ userText: '别用 Chrome，改用 Edge 浏览器' });
  assert.equal(negChromeToEdge.mode, 'desktop_browser');
  assert.equal(negChromeToEdge.desktopBrowser, 'edge');

  const negWorkToLocal = resolveTaskBrowserRoute({ userText: '不要用工作浏览器，打开本地浏览器' });
  assert.equal(negWorkToLocal.mode, 'desktop_browser');
  assert.equal(negWorkToLocal.desktopBrowser, 'any_desktop_browser');

  const negEn = resolveTaskBrowserRoute({ userText: 'Use work browser instead of Edge' });
  assert.equal(negEn.mode, 'work_browser');

  const edgeKeepPositive = resolveTaskBrowserRoute({ userText: '在 Edge 里不要用无痕模式打开报表' });
  assert.equal(edgeKeepPositive.mode, 'desktop_browser');
  assert.equal(edgeKeepPositive.desktopBrowser, 'edge');

  // 品牌与通用词共存时，具体品牌优先
  const localEdge = resolveTaskBrowserRoute({ userText: '打开本地 Edge 浏览器' });
  assert.equal(localEdge.mode, 'desktop_browser');
  assert.equal(localEdge.desktopBrowser, 'edge');

  // 否定工作浏览器且无其他正向目标时，不得重新选回工作浏览器
  const negPref = resolveTaskBrowserRoute({ userText: '不要用工作浏览器', preferWorkBrowser: true });
  assert.equal(negPref.mode, 'auto');
  assert.equal(negPref.excludedWorkBrowser, true);
  assert.equal(hasTaskBrowserRouteConstraint(negPref), true);
  assert.ok(checkWorkBrowserToolAllowed(negPref));

  // 复审边界用例：单独说「不要使用工作浏览器，帮我查下资料」必须遵守排除约束，不得回落优先工作浏览器
  const negOnly = resolveTaskBrowserRoute({ userText: '不要使用工作浏览器，帮我查下资料' });
  assert.equal(negOnly.mode, 'auto');
  assert.equal(negOnly.excludedWorkBrowser, true);
  assert.doesNotMatch(negOnly.targetLabel, /优先.*CreaOne\s*工作浏览器/u);
  assert.equal(hasTaskBrowserRouteConstraint(negOnly), true);
  assert.ok(checkWorkBrowserToolAllowed(negOnly));
  const negOnlyGuidance = formatTaskBrowserRouteGuidance(negOnly, true);
  assert.match(negOnlyGuidance, /禁止调用 CreaOne 工作浏览器/u);
  assert.doesNotMatch(negOnlyGuidance, /优先使用 CreaOne 工作浏览器/u);

  // 对称用例：单独排除本机 Edge 浏览器时禁止绑定 Edge 窗口
  const negEdgeOnly = resolveTaskBrowserRoute({ userText: '不要用 Edge 浏览器，帮我查下资料' });
  assert.equal(negEdgeOnly.mode, 'auto');
  assert.deepEqual(negEdgeOnly.excludedDesktopBrowsers, ['edge']);
  assert.equal(hasTaskBrowserRouteConstraint(negEdgeOnly), true);
  assert.ok(checkDesktopBrowserTargetAllowed(negEdgeOnly, { appId: 'msedge.exe', appName: 'Microsoft Edge' }));
  assert.equal(checkDesktopBrowserTargetAllowed(negEdgeOnly, { appId: 'chrome.exe', appName: 'Google Chrome' }), undefined);

  // 同会话续发任务目标继承与切换
  const store = new SessionBrowserRouteStore();
  const r1 = store.resolveAndUpdate('sess-1', { userText: '在 Edge 里打开报表' });
  assert.equal(r1.mode, 'desktop_browser');
  assert.equal(r1.desktopBrowser, 'edge');
  assert.equal(r1.source, 'user_prompt');

  const r2 = store.resolveAndUpdate('sess-1', { userText: '点下一页并汇总金额' });
  assert.equal(r2.mode, 'desktop_browser');
  assert.equal(r2.desktopBrowser, 'edge');
  assert.equal(r2.source, 'inherited');
  assert.match(formatTaskBrowserRouteGuidance(r2, true), /沿用本会话已锁定的「Microsoft Edge」/u);

  const r3 = store.resolveAndUpdate('sess-1', { userText: '改用工作浏览器读取' });
  assert.equal(r3.mode, 'work_browser');
  assert.equal(r3.source, 'user_prompt');

  const r4 = store.resolveAndUpdate('sess-1', { userText: '读取第 2 页' });
  assert.equal(r4.mode, 'work_browser');
  assert.equal(r4.source, 'inherited');

  const r5 = store.resolveAndUpdate('sess-1', { userText: '不要用工作浏览器' });
  assert.equal(r5.mode, 'auto');
  assert.equal(r5.excludedWorkBrowser, true);
  assert.equal(store.get('sess-1')?.excludedWorkBrowser, true);

  // 集成复审边界用例：排除工作浏览器后下一轮说「继续」，必须继承排除约束（即使偏好工作浏览器也不回落）
  const r6 = store.resolveAndUpdate('sess-1', { userText: '继续', preferWorkBrowser: true });
  assert.equal(r6.mode, 'auto');
  assert.equal(r6.source, 'inherited');
  assert.equal(r6.excludedWorkBrowser, true);
  assert.ok(checkWorkBrowserToolAllowed(r6));
  const r6Guidance = formatTaskBrowserRouteGuidance(r6, true);
  assert.match(r6Guidance, /沿用本会话已设置的排除范围/u);
  assert.doesNotMatch(r6Guidance, /优先使用 CreaOne 工作浏览器/u);

  // 续发叠加新排除项，同时保留已有排除约束
  const r7 = store.resolveAndUpdate('sess-1', { userText: '也不要用 Edge 浏览器' });
  assert.equal(r7.excludedWorkBrowser, true);
  assert.deepEqual(r7.excludedDesktopBrowsers, ['edge']);

  // 显式改用工作浏览器则更新为新锁定
  const r8 = store.resolveAndUpdate('sess-1', { userText: '改用工作浏览器' });
  assert.equal(r8.mode, 'work_browser');
  assert.equal(r8.excludedWorkBrowser, undefined);

  // 显式解除锁定（清除所有锁定与排除约束）
  store.resolveAndUpdate('sess-2', { userText: '不要使用工作浏览器，帮我查下资料' });
  assert.equal(store.resolveAndUpdate('sess-2', { userText: '继续' }).excludedWorkBrowser, true);
  const reset = store.resolveAndUpdate('sess-2', { userText: '恢复自动选择浏览器' });
  assert.equal(reset.mode, 'auto');
  assert.equal(reset.excludedWorkBrowser, undefined);
  assert.equal(store.get('sess-2'), undefined);
});

test('双向硬边界：锁定 Edge 禁止调用工作浏览器或绑 Chrome；锁定工作浏览器禁止绑真实桌面浏览器', () => {
  const edgeRoute = resolveTaskBrowserRoute({ userText: '在 Edge 浏览器里操作' });
  assert.ok(checkWorkBrowserToolAllowed(edgeRoute), '锁定 Edge 时应拦截 browser_*');
  assert.equal(matchesDesktopBrowserBrand('msedge.exe', 'Microsoft Edge', 'edge'), true);
  assert.equal(matchesDesktopBrowserBrand('chrome.exe', 'Google Chrome', 'edge'), false);
  assert.equal(checkDesktopBrowserTargetAllowed(edgeRoute, { appId: 'msedge.exe', appName: 'Microsoft Edge' }), undefined);
  assert.ok(checkDesktopBrowserTargetAllowed(edgeRoute, { appId: 'chrome.exe', appName: 'Google Chrome' }));
  // 非浏览器桌面应用不被拦截
  assert.equal(checkDesktopBrowserTargetAllowed(edgeRoute, { appId: 'com.example.notes', appName: 'Notes' }), undefined);

  const workRoute = resolveTaskBrowserRoute({ userText: '用工作浏览器查资料' });
  assert.equal(checkWorkBrowserToolAllowed(workRoute), undefined);
  assert.ok(checkDesktopBrowserTargetAllowed(workRoute, { appId: 'msedge.exe', appName: 'Microsoft Edge' }));
  assert.match(formatTaskBrowserRouteGuidance(edgeRoute, true), /Microsoft Edge/u);
});

test('DesktopControlManager.bind 强制执行任务级浏览器路由目标一致性', async t => {
  const rig = await createDesktopRig(t, {
    permissionMode: 'full',
    bridge: {
      apps: [
        { pid: 6100, processStartTime: 1000, appId: 'msedge.exe', appName: 'Microsoft Edge', windows: [{ nativeWindowId: 'edge-1', windowEpoch: 1, title: 'Edge', onScreen: true, elements: [] }] },
        { pid: 6200, processStartTime: 1000, appId: 'chrome.exe', appName: 'Google Chrome', windows: [{ nativeWindowId: 'chrome-1', windowEpoch: 1, title: 'Chrome', onScreen: true, elements: [] }] },
      ],
    },
  });
  const baseScope = userScope(rig.session.id);
  const edgeScope = { ...baseScope, browserRoute: resolveTaskBrowserRoute({ userText: '在 Edge 浏览器里查看' }) };
  const chromeRef = (await rig.manager.listTargets(edgeScope, { query: 'Chrome' })).targets[0].windows[0].targetRef;
  await assert.rejects(
    rig.manager.observe(edgeScope, { targetRef: chromeRef, scope: { capabilities: ['read'] } }),
    err => err.desktopCode === 'action_blocked' && /Microsoft Edge/u.test(err.message),
  );
  assert.equal(rig.approvals.length, 0, '路由不一致应在弹审批卡之前直接拦截');

  const workScope = { ...baseScope, browserRoute: resolveTaskBrowserRoute({ userText: '用工作浏览器打开' }) };
  const edgeRef = (await rig.manager.listTargets(workScope, { query: 'Edge' })).targets[0].windows[0].targetRef;
  await assert.rejects(
    rig.manager.observe(workScope, { targetRef: edgeRef, scope: { capabilities: ['read'] } }),
    err => err.desktopCode === 'action_blocked' && /CreaOne 工作浏览器/u.test(err.message),
  );
});

test('TurnProgressGuard 阻止连续失败后在工作浏览器、桌面操作和临时脚本之间盲目切换', () => {
  const guard = new TurnProgressGuard();
  guard.setBrowserRoute(resolveTaskBrowserRoute({ userText: '查看网页数据' }));

  // 工作浏览器连续 2 次不可恢复失败
  guard.record({ toolName: 'browser_open', input: { url: 'https://example.test' }, ok: false, code: 40301, summary: '拒绝访问' });
  guard.record({ toolName: 'browser_open', input: { url: 'https://example.test' }, ok: false, code: 40301, summary: '拒绝访问' });

  const blockDesktop = guard.checkBeforeExecute('desktop_observe', { targetRef: 'abc' });
  assert.ok(blockDesktop && /禁止盲目切换/u.test(blockDesktop));
  const blockScript = guard.checkBeforeExecute('run_shell', { command: 'node -e "fetch(1)"' });
  assert.ok(blockScript && /禁止盲目切换/u.test(blockScript));

  // 同一目标连续读取未变化 3 次提醒、4 次停止
  const guard2 = new TurnProgressGuard();
  const sameRead = { toolName: 'browser_read', input: { offset: 0 }, ok: true, summary: 'ok', output: { text: 'same' } };
  assert.equal(guard2.record(sameRead).action, 'continue');
  assert.equal(guard2.record(sameRead).action, 'continue');
  assert.equal(guard2.record(sameRead).action, 'nudge');
  assert.equal(guard2.record(sameRead).action, 'stop');
});

test('32 行动态表格合并去重、tables_only 上下文 Token 明显低于 full 模式，且截图 schema 独立合规', () => {
  // 1. 仅对相邻重叠切片去重，不误删合法重复业务行
  const merged = mergePaginatedTableRows(
    [['R1', '华东', '100'], ['R2', '华东', '100'], ['R3', '华南', '200']],
    [['R2', '华东', '100'], ['R3', '华南', '200'], ['R4', '华北', '300']],
  );
  assert.equal(merged.deduped, true);
  assert.equal(merged.rows.length, 4);

  // 2. 构造 32 行虚构动态表格快照，比较 full 与 tables_only 的 Token 消耗
  const rows32 = Array.from({ length: 32 }, (_, i) => [
    `ORD-${String(i + 1).padStart(3, '0')}`,
    ['华东', '华南', '华北', '西南'][i % 4],
    ['已完成', '待审核', '运输中', '已完成'][i % 4],
    String((i + 1) * 1000),
  ]);
  const text32 = rows32.map(r => r.join(' | ')).join('\n');
  const snapshot = {
    url: 'https://orders.test/',
    title: '订单汇总看板',
    text: `订单汇总看板\n订单号 | 区域 | 状态 | 金额\n${text32}`,
    viewportText: text32.slice(0, 1800),
    viewportOffset: 0,
    anchors: [],
    capturedAt: new Date().toISOString(),
    includesValues: false,
    redactions: [],
    totalChars: text32.length + 30,
    sourceTruncated: false,
    headings: [{ text: '订单汇总看板', level: 1, offset: 0 }],
    links: [{ text: '下一页', url: 'https://orders.test/?page=2', offset: 10 }],
    tables: [{
      index: 0,
      headers: ['订单号', '区域', '状态', '金额'],
      rows: rows32,
      totalRowsHint: 32,
      pagesRead: 4,
      completeness: 'complete',
    }],
  };
  const fullOut = pageContentFromSnapshot(snapshot, { format: 'full' });
  const tablesOnlyOut = pageContentFromSnapshot(snapshot, { format: 'tables_only' });
  const fullTokens = estimateTokens(JSON.stringify(fullOut));
  const compactTokens = estimateTokens(JSON.stringify(tablesOnlyOut));
  assert.equal(tablesOnlyOut.tables.length, 1);
  assert.equal(tablesOnlyOut.tables[0].rows.length, 32);
  assert.ok(compactTokens < fullTokens * 0.65, `tables_only Token (${compactTokens}) 应明显低于 full (${fullTokens})`);

  // 3. 新 schema 解析验证
  assert.equal(browserReadSchema.safeParse({ paginate: true, maxPages: 4, format: 'tables_only' }).success, true);
  assert.equal(browserScreenshotSchema.safeParse({ fullPage: true, label: '核对 32 行订单表格' }).success, true);
});
