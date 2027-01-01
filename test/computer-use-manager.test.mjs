import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopRig, userScope } from './fixtures/desktop-helper.mjs';
import { sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';
import { DESKTOP_RPC_METHODS } from '../src/integrations/computer-use/protocol.ts';
import { desktopReadSchema } from '../src/shared/contract.ts';
import { isDesktopSensitiveApp } from '../common/computer-use.ts';
import { openMacOsPrivacySettings, resolveMacOsPrivacyUrl } from '../electron/macos-permissions.ts';
import { TurnDiagnosticsMeter } from '../src/runtime/telemetry.ts';

const code = error => error.desktopCode ?? error.code;
const notes = 'com.example.notes';

/** 标准模式下每次翻页都要经过 PermissionGate：逐张放行，直到这次读取结束。 */
async function settleWithApprovals(rig, reading) {
  const handled = new Set(rig.approvals.map(item => item.approvalId));
  let settled = false;
  const approver = (async () => {
    while (!settled) {
      await new Promise(resolve => setTimeout(resolve, 5));
      const pending = rig.approvals.find(item => !handled.has(item.approvalId));
      if (pending) {
        handled.add(pending.approvalId);
        rig.gate.resolve(pending.approvalId, 'allow_once');
      }
    }
  })();
  try {
    return await reading;
  } finally {
    settled = true;
    await approver;
  }
}

test('默认关闭：不注册工具、不启动 helper；开启后首次观察必须强确认，拒绝时不读取任何内容', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { enabled: false });
  const scope = userScope(rig.session.id);
  assert.equal(rig.manager.toolsAvailable(), false);
  assert.deepEqual(rig.manager.registeredTools(), []);
  await assert.rejects(rig.manager.observe(scope, { targetRef: 'a'.repeat(32) }), error => code(error) === 'disabled');
  assert.equal((await rig.bridge.status()).running, false, '关闭时不启动 helper');
  assert.equal(rig.sim.requests.length, 0);

  rig.store.patchComputerUseConfig({ enabled: true });
  const targets = await rig.manager.listTargets(scope);
  const targetRef = targets.targets.find(target => target.appId === notes).targetRef;
  assert.equal(targets.targets.some(target => target.windows), false, '不传 appId 时不返回窗口内容信息');

  const observing = rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read', 'act'] } });
  const approval = await rig.nextApproval();
  assert.equal(approval.toolName, 'desktop_observe');
  assert.equal(approval.riskLevel, 'L2');
  assert.equal(approval.allowSession, true, '常规窗口绑定支持仅本次或当前会话允许常规操作');
  assert.equal(approval.sessionGrantLabel, '当前会话允许该窗口常规操作');
  assert.equal(approval.title, '允许真实电脑操作（一次确认本任务授权范围）？');
  assert.match(approval.detail, /目标应用：/u);
  assert.match(approval.detail, /任务目的：/u);
  assert.match(approval.detail, /预期操作范围：/u);
  assert.match(approval.detail, /数据去向：/u);
  assert.match(approval.detail, /不会因切换工具重复询问/u);
  assert.match(approval.detail, /超出范围会集中说明追加/u);
  assert.match(approval.detail, /支付\/发送\/删除等高后果操作仍会单独确认/u);
  assert.match(approval.commandOrPath, /应用：Notes ｜ 窗口：测试文稿 - Notes/u);
  // 会话是完整访问模式，但未授权桌面窗口仍然弹出首次确认：完整访问不自动放行未选择窗口。
  assert.equal(rig.session.permissionMode, 'full');
  rig.gate.resolve(approval.approvalId, 'reject');
  await assert.rejects(observing, error => code(error) === 'approval_denied');
  assert.equal(rig.sim.requests.some(request => request.method === 'window/observe'), false, '拒绝后不读取窗口内容');
  assert.equal(rig.manager.publicState(rig.session.id).binding, null);
});

test('目标级会话授权：同会话同窗口同范围跨多轮免重复审批，撤销/扩权/切换/重启/停止后必须重确认', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    permissionMode: 'standard',
    bridge: { apps: [
      ...sampleDesktop(),
      { pid: 4001, appId: 'com.apple.Safari', appName: 'Safari', windows: [
        { nativeWindowId: 'safari-1', windowEpoch: 1, title: '新闻页', onScreen: true, elements: [] },
      ] },
    ] },
  });
  const turn1 = userScope(rig.session.id);
  const target1 = await rig.listMainTarget(turn1);
  const obs1Promise = rig.manager.observe(turn1, { targetRef: target1, scope: { capabilities: ['read', 'act'] } });
  const approval1 = await rig.nextApproval();
  assert.equal(approval1.riskLevel, 'L2');
  assert.equal(approval1.allowSession, true);
  rig.gate.resolve(approval1.approvalId, 'allow_session');
  const obs1 = await obs1Promise;
  assert.equal(rig.manager.publicState(rig.session.id).binding?.grantScope, 'session');

  // 轮次结束：释放租约但保留常规会话授权，且对外仍可见简洁已授权状态。
  await rig.manager.settleTurn(turn1.sessionId, turn1.turnId);
  assert.equal(rig.manager.publicState(rig.session.id).binding?.grantScope, 'session');

  // 第二轮同窗口同范围连续观察与可逆操作：不再弹审批卡。
  const turn2 = userScope(rig.session.id);
  const obs2 = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
  assert.equal(obs2.windowBindingId, obs1.windowBindingId);
  assert.equal(rig.approvals.length, 1);
  const toggle = obs2.elements.find(element => element.name === '自动保存');
  await rig.manager.act(turn2, {
    windowBindingId: obs2.windowBindingId, observationId: obs2.observationId,
    action: { actionId: 't2-toggle', kind: 'click', elementId: toggle.elementId, purpose: '切换自动保存' },
  });
  assert.equal(rig.approvals.length, 1, '已授权常规范围跨轮可逆操作不得重复审批');

  // 但有后果操作（保存按钮）仍须独立 L3 强确认且不可会话放行。
  const obs2After = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
  const saveBtn = obs2After.elements.find(element => element.name === '保存');
  const savePromise = rig.manager.act(turn2, {
    windowBindingId: obs2After.windowBindingId, observationId: obs2After.observationId,
    action: { actionId: 't2-save', kind: 'click', elementId: saveBtn.elementId, purpose: '保存文稿' },
  });
  const saveApproval = await rig.nextApproval();
  assert.equal(saveApproval.riskLevel, 'L3');
  assert.equal(saveApproval.allowSession, false);
  rig.gate.resolve(saveApproval.approvalId, 'allow_once');
  await savePromise;

  // 撤销授权后状态立即清空，下一轮必须重新审批。
  await rig.manager.revokeSession(rig.session.id);
  assert.equal(rig.manager.publicState(rig.session.id).binding, null);
  const turn3 = userScope(rig.session.id);
  const target3 = await rig.listMainTarget(turn3);
  const obs3Promise = rig.manager.observe(turn3, { targetRef: target3, scope: { capabilities: ['read'] } });
  const approval3 = await rig.nextApproval();
  assert.equal(rig.approvals.length, 3);
  rig.gate.resolve(approval3.approvalId, 'allow_once');
  await obs3Promise;
  await rig.manager.settleTurn(turn3.sessionId, turn3.turnId);

  // 同轮工作浏览器操作被拒后，禁止改用真实桌面浏览器绕过。
  const turn4 = userScope(rig.session.id);
  const listing4 = await rig.manager.listTargets(turn4);
  const safariTarget = listing4.targets.find(item => item.appId === 'com.apple.Safari').targetRef;
  const { operationFingerprint } = await import('../src/runtime/autonomous-collaboration.ts');
  rig.denials.noteDeniedOperation(turn4.sessionId, turn4.turnId, operationFingerprint('browser_denied', 'web'));
  await assert.rejects(rig.manager.observe(turn4, { targetRef: safariTarget }),
    error => code(error) === 'approval_denied');
});

test('批准后签发绑定：同轮同范围复用不再弹窗，新一轮必须重新确认', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation, windowBindingId } = await rig.bind(scope, ['read', 'act']);
  assert.ok(windowBindingId);
  assert.equal(observation.mode, 'full');
  assert.ok(observation.elements.some(element => element.role === 'button' && element.name === '保存'));
  assert.equal(observation.elements.some(element => element.path), false, '对外不暴露路径');
  assert.equal(rig.approvals.length, 1);

  const again = await rig.manager.observe(scope, { windowBindingId });
  assert.equal(again.windowBindingId, windowBindingId);
  assert.notEqual(again.observationId, observation.observationId);
  assert.equal(again.revision, observation.revision + 1);
  assert.equal(rig.approvals.length, 1, '同轮同一许可范围内复用有效租约');
  assert.deepEqual(rig.manager.publicState(rig.session.id).binding.capabilities.sort(), ['act', 'read']);

  // 上一轮的绑定在新一轮失效：必须用 targetRef 重新发起并再次确认。
  const nextTurn = userScope(rig.session.id);
  await assert.rejects(rig.manager.observe(nextTurn, { windowBindingId }), error => code(error) === 'grant_expired');
  const targetRef = await rig.listMainTarget(nextTurn);
  const observing = rig.manager.observe(nextTurn, { targetRef, scope: { capabilities: ['read', 'act'] } });
  const approval = await rig.nextApproval();
  rig.gate.resolve(approval.approvalId, 'allow_once');
  const rebound = await observing;
  assert.notEqual(rebound.windowBindingId, windowBindingId);
  assert.equal(rig.approvals.length, 2);
});

test('全局单一租约：其他会话并行操作被拒绝，轮次结束后释放', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const first = userScope(rig.session.id);
  await rig.bind(first);
  const other = rig.store.createSession({ workspaceId: 'personal', scene: 'office', permissionMode: 'standard', title: '另一个会话' });
  const second = userScope(other.id);
  const targetRef = await rig.listMainTarget(second);
  await assert.rejects(rig.manager.observe(second, { targetRef }), error => code(error) === 'lease_busy');
  assert.equal(rig.approvals.length, 1, '租约被占用时不去打扰另一个会话的用户');
  assert.equal(rig.manager.publicState(other.id).leaseBusy, true);

  await rig.manager.settleTurn(first.sessionId, first.turnId);
  assert.equal(rig.sim.stops() >= 1, true, '轮次结束经过 helper 确认后释放租约');
  assert.equal(rig.manager.publicState(first.sessionId).binding, null);
  const observing = rig.manager.observe(second, { targetRef });
  const approval = await rig.nextApproval();
  rig.gate.resolve(approval.approvalId, 'allow_once');
  assert.ok((await observing).windowBindingId);
});

test('Worker、非活跃轮次不能操作桌面，敏感应用不出现在目标里', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { bridge: { apps: [
    ...sampleDesktop(),
    { pid: 2001, appId: 'com.apple.SecurityAgent', appName: 'SecurityAgent', windows: [] },
  ] } });
  const scope = userScope(rig.session.id);
  await assert.rejects(rig.manager.observe({ ...scope, applicant: 'worker' }, { targetRef: 'a'.repeat(32) }),
    error => code(error) === 'worker_forbidden');
  const inactive = userScope(rig.session.id);
  inactive.deactivate();
  await assert.rejects(rig.manager.observe(inactive, { targetRef: 'a'.repeat(32) }), error => code(error) === 'not_authorized');
  const targets = await rig.manager.listTargets(scope);
  assert.equal(targets.targets.some(target => target.appId === 'com.apple.SecurityAgent'), false);
  assert.equal(rig.manager.toolsAvailable(), true);
  assert.deepEqual(rig.manager.registeredTools().filter(name => name.startsWith('desktop_screenshot') || name === 'desktop_locate'), []);
});

test('观察内的唯一语义匹配：歧义只返回候选，不猜测目标', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  await rig.bind(scope);
  const unique = await rig.manager.find(scope, { name: '保存' });
  assert.equal(unique.matched, true);
  assert.equal(unique.ambiguous, false);
  assert.equal(unique.element.role, 'button');
  const ambiguous = await rig.manager.find(scope, { role: 'button' });
  assert.equal(ambiguous.matched, true);
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.element, undefined);
  assert.ok(ambiguous.candidates.length >= 2);
  const none = await rig.manager.find(scope, { name: '不存在的控件' });
  assert.equal(none.matched, false);
});

test('语义动作：过期观察不派发，可逆动作核实后返回回执与新的观察', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const save = observation.elements.find(element => element.name === '保存');
  const toggle = observation.elements.find(element => element.name === '自动保存');

  await assert.rejects(rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: 'stale', retry: true,
    action: { actionId: 'a1', kind: 'click', elementId: toggle.elementId, purpose: '打开自动保存' },
  }), error => code(error) === 'stale_observation');
  assert.equal(rig.sim.requests.filter(request => request.method === 'window/act').length, 0);

  const result = await rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    action: { actionId: 'a1', kind: 'click', elementId: toggle.elementId, purpose: '打开自动保存' },
    observeAfter: true,
  });
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0].state, 'verified');
  assert.equal(result.receipts[0].risk, 'reversible');
  assert.equal(result.receipts[0].targetName, '自动保存');
  assert.ok(result.observation, 'observeAfter 附带最新观察');
  assert.equal(result.observation.elements.find(element => element.name === '自动保存').checked, 'checked');
  assert.equal(rig.approvals.length, 1, '可逆动作在已授权范围内不再弹窗');
  void save;
});

test('有后果的动作逐项强确认：拒绝则不派发；审批后重新核对窗口与观察', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { permissionMode: 'standard' });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const save = observation.elements.find(element => element.name === '保存');
  const acting = rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    action: { actionId: 'save', kind: 'click', elementId: save.elementId, purpose: '保存当前文稿' },
  });
  const approval = await rig.nextApproval();
  assert.equal(approval.toolName, 'desktop_act');
  assert.equal(approval.title, '允许执行该电脑操作？');
  assert.equal(approval.allowSession, false);
  assert.match(approval.detail, /保存当前文稿/u);
  assert.equal(rig.sim.requests.some(request => request.method === 'window/act'), false, '审批前不派发');
  rig.gate.resolve(approval.approvalId, 'reject');
  await assert.rejects(acting, error => code(error) === 'approval_denied');
  assert.equal(rig.sim.requests.some(request => request.method === 'window/act'), false);

  // 同轮再次申请同一个有后果动作：用户已拒绝，直接拒绝不再弹窗。
  const again = rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    action: { actionId: 'save', kind: 'click', elementId: save.elementId, purpose: '保存当前文稿' },
  });
  await assert.rejects(again, error => code(error) === 'approval_denied');
  assert.equal(rig.approvals.length, 2);
});

test('结果未知的动作不自动重放：重新观察后才能显式重试，仍无法确认则提示人工', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { bridge: { act: () => ({ state: 'unknown' }) } });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const toggle = observation.elements.find(element => element.name === '自动保存');
  const input = {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    action: { actionId: 'a1', kind: 'click', elementId: toggle.elementId, purpose: '打开自动保存' },
  };
  const first = await rig.manager.act(scope, input);
  assert.equal(first.receipts[0].state, 'unknown');
  assert.match(first.next, /不要重复该动作/u);
  assert.equal(rig.sim.requests.filter(request => request.method === 'window/act').length, 1);

  const fresh = await rig.manager.observe(scope, { windowBindingId: observation.windowBindingId });
  await assert.rejects(rig.manager.act(scope, { ...input, observationId: fresh.observationId }),
    error => code(error) === 'replay_blocked');
  assert.equal(rig.sim.requests.filter(request => request.method === 'window/act').length, 1, 'unknown 之后同一动作不再发出');

  const retry = await rig.manager.act(scope, { ...input, observationId: fresh.observationId, retry: true });
  assert.equal(retry.receipts[0].state, 'unknown');
  assert.equal(rig.sim.requests.filter(request => request.method === 'window/act').length, 2, '重新观察后显式重试才允许再次发出');
});

test('只读授权不能执行动作；扩大范围要再次强确认；敏感控件不可读也不可操作', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const readOnly = await rig.bind(scope, ['read']);
  const toggle = readOnly.observation.elements.find(element => element.name === '自动保存');
  await assert.rejects(rig.manager.act(scope, {
    windowBindingId: readOnly.windowBindingId, observationId: readOnly.observationId,
    action: { actionId: 'a1', kind: 'click', elementId: toggle.elementId, purpose: '打开自动保存' },
  }), error => code(error) === 'action_blocked');

  const expanding = rig.manager.observe(scope, {
    windowBindingId: readOnly.windowBindingId, scope: { capabilities: ['read', 'act'] },
  });
  const approval = await rig.nextApproval();
  assert.match(approval.title, /扩大/u);
  assert.equal(approval.riskLevel, 'L2');
  assert.equal(approval.allowSession, true);
  assert.equal(approval.sessionGrantLabel, '当前会话允许该窗口常规操作');
  rig.gate.resolve(approval.approvalId, 'allow_once');
  const bound = await expanding;
  const secret = bound.elements.find(element => element.role === 'secure_text_field');
  assert.equal(secret.value, undefined);
  assert.equal(secret.redacted, 'secure_value');
  await assert.rejects(rig.manager.act(scope, {
    windowBindingId: bound.windowBindingId, observationId: bound.observationId,
    action: { actionId: 's', kind: 'set_value', elementId: secret.elementId, value: 'x', purpose: '填写密码' },
  }), error => code(error) === 'sensitive_target');
  assert.equal(rig.sim.requests.some(request => request.method === 'window/act'), false);
});

test('结构化直读：保留原始显示值，只读授权即可读取，敏感字段不进入结果', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope, ['read']);
  const table = observation.elements.find(element => element.role === 'table');
  const read = await rig.manager.read(scope, { windowBindingId: observation.windowBindingId, mode: 'table', elementId: table.elementId });
  assert.equal(read.sourceType, 'semantic');
  assert.deepEqual(read.headers, ['编号', '金额', '备注']);
  assert.deepEqual(read.rows[0], ['007', '12.50', '']);
  assert.equal(read.completeness, 'complete');
  assert.equal(read.nextCursor, null);
  assert.equal(read.rowsRead, 4);
  assert.equal(read.dataVersion, null, '应用未提供数据版本时明确为 null');

  const text = await rig.manager.read(scope, {
    windowBindingId: observation.windowBindingId, mode: 'text', elementId: observation.elements.find(element => element.name === '正文').elementId,
  });
  assert.equal(text.text, '第一段正文。\n第二段正文。');
  assert.equal(text.completeness, 'complete');

  await assert.rejects(rig.manager.read(scope, {
    windowBindingId: observation.windowBindingId, mode: 'table', allowPaginate: true,
  }), error => code(error) === 'pagination_not_allowed');
});

test('受控分页：授权后才可翻页，每页经过审批，重复页或预算用尽时如实标注范围', { timeout: 30000 }, async t => {
  const rig = await createDesktopRig(t, {
    config: { stage: 'm2' }, permissionMode: 'standard',
    bridge: {
      apps: [{
        pid: 3001, appId: 'com.example.notes', appName: 'Sheet',
        windows: [{
          nativeWindowId: 'w-9', windowEpoch: 1, title: '明细', onScreen: true,
          elements: [{ path: [0], role: 'table', name: '明细', enabled: true, actions: [] }],
          tables: {
            '0': {
              headers: ['列'], expectedTotal: 6, endReached: false, pageSize: 2,
              rows: [
                { id: 'a', index: 0, values: ['1'] }, { id: 'b', index: 1, values: ['1'] },
                { id: 'c', index: 2, values: ['1'] }, { id: 'd', index: 3, values: ['1'] },
                { id: 'e', index: 4, values: ['1'] }, { id: 'f', index: 5, values: ['1'] },
              ],
            },
          },
        }],
      }],
    },
  });
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  const reading = rig.manager.read(scope, { targetRef, mode: 'table', allowPaginate: true, scope: { capabilities: ['read', 'paginate'] } });
  const approval = await rig.nextApproval();
  assert.match(approval.detail, /受控滚动翻页/u);
  const handled = new Set([approval.approvalId]);
  rig.gate.resolve(approval.approvalId, 'allow_once');
  // 标准模式下每次翻页都要经过 PermissionGate；这里逐张放行。
  let settled = false;
  const approver = (async () => {
    while (!settled) {
      await new Promise(resolve => setTimeout(resolve, 5));
      const pending = rig.approvals.find(item => !handled.has(item.approvalId));
      if (pending) {
        handled.add(pending.approvalId);
        rig.gate.resolve(pending.approvalId, 'allow_once');
      }
    }
  })();
  let result;
  try { result = await reading; } finally { settled = true; }
  await approver;
  assert.equal(result.pagesRead, 3);
  assert.equal(result.rowsTotal, 6, '值相同的六条合法记录全部保留，不按值合并');
  assert.equal(result.rows[0][0], '1');
  assert.equal(result.completeness, 'complete');
  assert.equal(handled.size - 1, 2, '两次翻页各经过一次审批');
});

/** 拿不到总量、行也没有可靠身份的列表：辅助功能只暴露当前可访问条目时的真实形状。 */
function virtualList(values, extra = {}) {
  return [{
    pid: 3002, appId: notes, appName: 'Mail',
    windows: [{
      nativeWindowId: 'w-10', windowEpoch: 1, title: '收件箱', onScreen: true,
      elements: [{ path: [0], role: 'list', name: '邮件', enabled: true, actions: ['scroll'] }],
      tables: {
        '0': {
          headers: null, expectedTotal: null, endReached: null,
          rows: values.map(value => ({ id: null, index: null, values: [value] })), ...extra,
        },
      },
    }],
  }];
}

test('虚拟化列表拿不到总量：只读时是未知；授权后逐页滚动并保留全部原始分页面记录，读到底仍是未知而不是全量', { timeout: 30000 }, async t => {
  const rig = await createDesktopRig(t, {
    config: { stage: 'm2' }, permissionMode: 'standard',
    bridge: { apps: virtualList(['一', '二', '三', '四', '五'], { pageSize: 2, overlap: 1 }) },
  });
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read', 'paginate']);
  const visible = await rig.manager.read(scope, { windowBindingId, mode: 'list' });
  assert.deepEqual(visible.rows, [['一'], ['二']]);
  assert.equal(visible.completeness, 'unknown', '当前可访问的两条不是全部数据，不能说成全量');
  assert.equal(visible.expectedTotal, null);
  assert.equal(visible.endReached, null);
  assert.equal(rig.sim.requests.filter(request => request.method === DESKTOP_RPC_METHODS.scroll).length, 0, '没有授权翻页时不滚动');

  const result = await settleWithApprovals(rig,
    rig.manager.read(scope, { windowBindingId, mode: 'list', allowPaginate: true }));
  assert.deepEqual(result.rows, [['一'], ['二'], ['二'], ['三'], ['三'], ['四'], ['四'], ['五']],
    '没有可靠行身份时保留原始分页面记录，不按显示值删除合法重复行');
  assert.equal(result.rowsTotal, 8);
  assert.equal(result.pagesRead, 4);
  assert.equal(result.deduped, false);
  assert.equal(result.ambiguousIdentity, true);
  assert.equal(result.endReached, true, '翻不动之后 helper 确认末尾');
  assert.equal(result.expectedTotal, null, '始终拿不到总量');
  assert.equal(result.completeness, 'unknown');
  assert.equal(result.truncatedReason, 'ambiguous_identity');
  assert.equal(result.nextCursor, null);
  assert.equal(rig.sim.requests.filter(request => request.method === DESKTOP_RPC_METHODS.scroll).length, 4,
    '三次翻页加一次翻不动的收尾');
});

test('拿不到总量又无法受控翻页时如实标注：读取停在当前可见范围，不猜测后面的内容', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    config: { stage: 'm2' }, permissionMode: 'standard',
    bridge: {
      apps: virtualList(['一', '二', '三'], { pageSize: 2 }),
      respond: method => method === DESKTOP_RPC_METHODS.scroll
        ? { state: 'not_dispatched', reason: 'unsupported_action', pageKey: null, endReached: null }
        : undefined,
    },
  });
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read', 'paginate']);
  const result = await settleWithApprovals(rig,
    rig.manager.read(scope, { windowBindingId, mode: 'list', allowPaginate: true }));
  assert.deepEqual(result.rows, [['一'], ['二']]);
  assert.equal(result.pagesRead, 1);
  assert.equal(result.completeness, 'partial');
  assert.equal(result.truncatedReason, 'pagination_unavailable');
  assert.equal(result.endReached, null);
  assert.equal(result.nextCursor, null);
});

test('正文关键词查找每批 20 个，nextMatchOffset 作为 matchOffset 续读；偏移按原文字符计算', { timeout: 20000 }, async t => {
  const hits = Array.from({ length: 25 }, (_, index) => `第${index + 1}条命中`).join('\n');
  const rig = await createDesktopRig(t, {
    bridge: {
      apps: [{
        pid: 3003, appId: notes, appName: 'Log',
        windows: [{
          nativeWindowId: 'w-11', windowEpoch: 1, title: '日志', onScreen: true,
          elements: [
            { path: [0], role: 'textarea', name: '正文', enabled: true, actions: ['focus', 'set_value'] },
            { path: [1], role: 'textarea', name: '城市', enabled: true, actions: ['focus', 'set_value'] },
          ],
          texts: { '0': hits, '1': 'İstanbul 命中 命中' },
        }],
      }],
    },
  });
  const scope = userScope(rig.session.id);
  const { observation, windowBindingId } = await rig.bind(scope, ['read']);
  const body = observation.elements.find(element => element.name === '正文').elementId;
  const first = await rig.manager.read(scope, { windowBindingId, mode: 'text', elementId: body, query: '命中' });
  assert.equal(first.matchCount, 25);
  assert.equal(first.matches.length, 20);
  assert.deepEqual(first.matches.slice(0, 2).map(match => match.offset), [3, 9]);
  assert.equal(first.nextMatchOffset, 20);
  const rest = await rig.manager.read(scope, {
    windowBindingId, mode: 'text', snapshotId: first.snapshotId, query: '命中', matchOffset: first.nextMatchOffset,
  });
  assert.equal(rest.matchCount, 25);
  assert.equal(rest.matches.length, 5);
  // 第 21 行开头在正文里的位置再加「第21条」四个字符。
  const lineStart = Array.from(hits.split('\n').slice(0, 20).join('\n')).length + 1;
  assert.equal(rest.matches[0].offset, lineStart + 4, '接着第 20 个匹配之后继续');
  assert.equal(rest.nextMatchOffset, null);

  // 原文里的小写化会改变长度的字符（İ）不能让后面的偏移错位。
  const city = observation.elements.find(element => element.name === '城市').elementId;
  const unicode = await rig.manager.read(scope, { windowBindingId, mode: 'text', elementId: city, query: '命中' });
  assert.deepEqual(unicode.matches.map(match => match.offset), [9, 12], '匹配偏移与正文一致');

  const without = desktopReadSchema.safeParse({ mode: 'text', matchOffset: 5 });
  assert.equal(without.success, false);
  assert.match(without.error.issues.map(issue => issue.message).join('|'), /matchOffset 仅用于/u);
  assert.equal(desktopReadSchema.safeParse({ mode: 'text', query: '命中', matchOffset: 5 }).success, true);
});

test('正文由子文本收集、无法确认是否全部暴露时声明未知，不给出字符总量', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    bridge: {
      apps: [{
        pid: 3004, appId: notes, appName: 'Web',
        windows: [{
          nativeWindowId: 'w-12', windowEpoch: 1, title: '页面', onScreen: true,
          elements: [{ path: [0], role: 'group', name: '内容', enabled: true, actions: [] }],
          texts: { '0': { text: '屏幕内可见的文本', textTotalChars: null } },
        }],
      }],
    },
  });
  const scope = userScope(rig.session.id);
  const { observation, windowBindingId } = await rig.bind(scope, ['read']);
  const result = await rig.manager.read(scope, {
    windowBindingId, mode: 'text', elementId: observation.elements.find(element => element.name === '内容').elementId,
  });
  assert.equal(result.text, '屏幕内可见的文本');
  assert.equal(result.textTotalChars, null);
  assert.equal(result.completeness, 'unknown');
  assert.equal(result.truncatedReason, undefined);
});

test('前置条件不成立时本步不派发；显式 legacy m1 回退不开放微批', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { config: { stagePolicy: 'legacy', stage: 'm1' } });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const title = observation.elements.find(element => element.name === '标题');
  const blocked = await rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    action: {
      actionId: 'set', kind: 'set_value', elementId: title.elementId, value: '新标题', purpose: '修改标题',
      expect: { enabled: false },
    },
  });
  assert.equal(blocked.receipts[0].state, 'not_dispatched');
  assert.equal(blocked.receipts[0].failureReason, 'precondition_failed');
  assert.equal(rig.sim.requests.some(request => request.method === 'window/act'), false);
  assert.ok((await rig.manager.find(scope, { name: '标题' })).matched, '未派发时原观察仍然有效');

  const toggle = observation.elements.find(element => element.name === '自动保存');
  await assert.rejects(rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    steps: [
      { actionId: 's1', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
      { actionId: 's2', kind: 'set_value', elementId: title.elementId, value: 'x', purpose: '填写' },
    ],
  }), error => code(error) === 'capability_insufficient');
});

test('低风险微批逐步核实：有后果的动作不能混入批次，中途失效则剩余步骤不派发', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'standard' });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const toggle = observation.elements.find(element => element.name === '自动保存');
  const title = observation.elements.find(element => element.name === '标题');
  const save = observation.elements.find(element => element.name === '保存');

  await assert.rejects(rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    steps: [
      { actionId: 's1', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
      { actionId: 's2', kind: 'click', elementId: save.elementId, purpose: '保存' },
    ],
  }), error => code(error) === 'action_blocked');
  assert.equal(rig.sim.requests.some(request => request.method === 'window/act'), false, '整批预检不通过时一步都不派发');

  const batch = await rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    steps: [
      { actionId: 's1', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
      { actionId: 's2', kind: 'set_value', elementId: title.elementId, value: '新标题', purpose: '填写' },
    ],
  });
  assert.deepEqual(batch.receipts.map(receipt => [receipt.actionId, receipt.state, receipt.index]), [
    ['s1', 'verified', 0], ['s2', 'verified', 1],
  ]);
  assert.equal(rig.approvals.length, 1);

  // 第二步执行前目标消失：第二步不派发，第一步保持已核实。
  const again = await rig.manager.observe(scope, { windowBindingId: observation.windowBindingId });
  rig.sim.apps[0].windows[0].elements = rig.sim.apps[0].windows[0].elements.filter(element => element.path.join('/') !== '0');
  const stale = await rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: again.observationId,
    steps: [
      { actionId: 's3', kind: 'set_value', elementId: title.elementId, value: 'x', purpose: '填写' },
      { actionId: 's2b', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
    ],
  });
  assert.deepEqual(stale.receipts.map(receipt => receipt.state), ['not_dispatched', 'not_dispatched']);
  assert.match(stale.next, /没有派发|没有发出/u);
});

test('act 的 waitFor 已核实后复用同一份观察，保留新值并支持后续动作', async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation, windowBindingId } = await rig.bind(scope);
  const title = observation.elements.find(item => item.name === '标题');
  const result = await rig.manager.act(scope, {
    windowBindingId, observationId: observation.observationId, observeAfter: true,
    action: { actionId: 'a1', kind: 'set_value', elementId: title.elementId, value: '007', purpose: '改标题' },
    waitFor: { elementId: title.elementId, valueEquals: '007', timeoutMs: 300 },
  });
  assert.equal(result.wait.matched, true);
  assert.equal(result.wait.observationId, result.observation.observationId);
  assert.equal(result.observation.elements.find(item => item.name === '标题').value, '007');
  const afterWait = rig.sim.requests.slice(rig.sim.requests.findIndex(r => r.method === 'window/wait') + 1);
  assert.equal(afterWait.filter(r => r.method === 'window/observe').length, 1);
  const toggle = result.observation.elements.find(item => item.name === '自动保存');
  const next = await rig.manager.act(scope, {
    windowBindingId, observationId: result.wait.observationId,
    action: { actionId: 'a2', kind: 'click', elementId: toggle.elementId, purpose: '勾选' },
  });
  assert.equal(next.receipts[0].state, 'verified');
  assert.match(next.next, /无需重复观察/u);
});

test('act 的后置条件接口异常保留已派发回执，明确未核实且不自动重做动作', async t => {
  const rig = await createDesktopRig(t, {
    bridge: {
      respond(method) {
        if (method === 'window/wait') throw new Error('postcondition unavailable');
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const { observation, windowBindingId } = await rig.bind(scope);
  const title = observation.elements.find(item => item.name === '标题');
  const result = await rig.manager.act(scope, {
    windowBindingId, observationId: observation.observationId,
    action: { actionId: 'postcondition-error', kind: 'set_value', elementId: title.elementId, value: '007', purpose: '改标题' },
    waitFor: { elementId: title.elementId, valueEquals: '007', timeoutMs: 200 },
  });
  assert.equal(result.receipts[0].state, 'verified', '动作自身的派发回执保持真实结果');
  assert.deepEqual(result.postcondition, { status: 'unverified', reason: 'verification_error' });
  assert.match(result.next, /重新 desktop_observe/u);
  assert.match(result.next, /不要重复动作/u);
  assert.equal(rig.sim.requests.filter(request => request.method === 'window/act').length, 1,
    '后置验证异常不得触发动作重放');
});

test('wait 断言：命中返回新观察，超时让旧观察失效并让测试失败', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const toggle = observation.elements.find(element => element.name === '自动保存');
  const matched = await rig.manager.wait(scope, {
    windowBindingId: observation.windowBindingId, condition: { elementId: toggle.elementId, checked: false, timeoutMs: 300 },
  });
  assert.equal(matched.matched, true);
  assert.equal(matched.timedOut, false);
  assert.ok(matched.observationId);
  assert.equal(matched.evidence.name, '自动保存');

  const timedOut = await rig.manager.wait(scope, {
    windowBindingId: observation.windowBindingId, condition: { elementId: toggle.elementId, checked: true, timeoutMs: 150 },
  });
  assert.equal(timedOut.matched, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.observationId, null, '超时不能被当作断言通过');
  await assert.rejects(rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    action: { actionId: 'x', kind: 'click', elementId: toggle.elementId, purpose: '点击' },
  }), error => code(error) === 'stale_observation');
});

test('停机屏障：停止后释放租约；helper 无法确认时进入隔离，用户确认后才能继续', { timeout: 30000 }, async t => {
  const rig = await createDesktopRig(t, { bridge: { stopResult: { released: false, inFlight: 1 } } });
  const scope = userScope(rig.session.id);
  await rig.bind(scope);
  const state = await rig.manager.stop(scope, '测试停止');
  assert.equal(state.binding, null);
  assert.equal(rig.manager.publicState(rig.session.id).actionPhase, 'quarantined');
  assert.equal((await rig.manager.view()).quarantined, true);
  const other = userScope(rig.store.createSession({ workspaceId: 'personal', scene: 'office', permissionMode: 'standard', title: '被隔离' }).id);
  await assert.rejects(rig.manager.observe(other, { targetRef: await rig.listMainTarget(other) }),
    error => code(error) === 'lease_quarantined');
  assert.equal(rig.manager.acknowledgeQuarantine(), true);
  const observing = rig.manager.observe(other, { targetRef: await rig.listMainTarget(other) });
  const approval = await rig.nextApproval();
  rig.gate.resolve(approval.approvalId, 'allow_once');
  assert.ok((await observing).windowBindingId);
});

test('helper 在动作途中崩溃：回执为 unknown、租约隔离、不伪造释放', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { bridge: { crashOn: ['window/act'] } });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const toggle = observation.elements.find(element => element.name === '自动保存');
  const result = await rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    action: { actionId: 'a', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
  });
  assert.equal(result.receipts[0].state, 'unknown');
  assert.equal(result.receipts[0].failureReason, 'driver_unavailable');
  assert.equal(rig.manager.publicState(rig.session.id).actionPhase, 'quarantined', '在途动作崩溃后保持隔离');
});

test('人工交接：停止派发并等待用户交还，取消则本轮动作不再继续', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation, windowBindingId } = await rig.bind(scope);
  const pending = rig.manager.requestHandoff(scope, { windowBindingId, reason: '请手动登录' });
  for (let i = 0; i < 200 && !rig.published.some(event => event.type === 'desktop_handoff_required'); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(rig.published.some(event => event.type === 'desktop_handoff_required' && event.data.reason === '请手动登录'));
  assert.equal(rig.manager.publicState(rig.session.id).handoffRequired, true);
  const toggle = observation.elements.find(element => element.name === '自动保存');
  await assert.rejects(rig.manager.act(scope, {
    windowBindingId, observationId: observation.observationId,
    action: { actionId: 'a', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
  }), error => code(error) === 'handoff_pending');
  rig.manager.resolveHandoff(rig.session.id, 'resume');
  const state = await pending;
  assert.equal(state.handoffRequired, false);
  await assert.rejects(rig.manager.act(scope, {
    windowBindingId, observationId: observation.observationId,
    action: { actionId: 'a', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
  }), error => code(error) === 'stale_observation', '交还后旧观察失效，必须重新观察');
});

test('语义模式零捕获：观察、直读与动作都不会触发窗口捕获', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  await rig.manager.observe(scope, { windowBindingId: observation.windowBindingId });
  await rig.manager.read(scope, {
    windowBindingId: observation.windowBindingId, mode: 'text',
    elementId: observation.elements.find(element => element.name === '正文').elementId,
  });
  const latest = await rig.manager.observe(scope, { windowBindingId: observation.windowBindingId });
  const toggle = latest.elements.find(element => element.name === '自动保存');
  await rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: latest.observationId,
    action: { actionId: 'a', kind: 'click', elementId: toggle.elementId, purpose: '切换' },
  });
  assert.equal(rig.sim.captures.count, 0);
  assert.equal(rig.sim.requests.some(request => request.method === 'window/capture'), false);
});

test('标准审批模式下跨页仍强制人工确认且不允许会话放行', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    config: { stage: 'm2' },
    permissionMode: 'standard',
    bridge: { apps: virtualList(['甲', '乙', '丙'], { pageSize: 2, overlap: 1 }) },
  });
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read', 'paginate']);
  const before = rig.approvals.length;
  const reading = rig.manager.read(scope, { windowBindingId, mode: 'list', allowPaginate: true });
  // 等待翻页强确认卡片弹出。
  let approval;
  for (let i = 0; i < 60 && !approval; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    approval = rig.approvals.slice(before)[0];
  }
  assert.ok(approval, '标准审批模式下翻页仍必须弹出审批卡');
  assert.equal(approval.allowSession, false, '桌面翻页审批禁止会话级放行');
  assert.throws(() => rig.gate.resolve(approval.approvalId, 'allow_session'));
  rig.gate.resolve(approval.approvalId, 'reject');
  await assert.rejects(reading, error => code(error) === 'approval_denied');
});

test('驱动重启后旧绑定失效，不得静默改写 driverGeneration', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  // 模拟底层 helper 重启且未先清空绑定：driverGeneration 递增后，旧绑定必须被 lease_lost 拒绝。
  const origStatus = rig.bridge.status.bind(rig.bridge);
  const origStart = rig.bridge.start.bind(rig.bridge);
  let restarted = false;
  rig.bridge.status = async () => {
    const s = await origStatus();
    return restarted ? s : { ...s, running: false };
  };
  rig.bridge.start = async signal => {
    restarted = true;
    const info = await origStart(signal);
    return { ...info, driverGeneration: info.driverGeneration + 1 };
  };
  await assert.rejects(
    rig.manager.observe(scope, { windowBindingId: observation.windowBindingId }),
    error => code(error) === 'lease_lost' || code(error) === 'not_bound' || code(error) === 'grant_expired',
  );
});

test('微批包含 dispatched 步骤时可继续执行后续步骤，遇 not_dispatched 立刻熔断', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { config: { stage: 'm2' } });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope);
  const title = observation.elements.find(element => element.name === '标题');
  const toggle = observation.elements.find(element => element.name === '自动保存');
  const batch = await rig.manager.act(scope, {
    windowBindingId: observation.windowBindingId, observationId: observation.observationId,
    steps: [
      { actionId: 'b1', kind: 'scroll', elementId: title.elementId, purpose: '滚动到标题' },
      { actionId: 'b2', kind: 'click', elementId: toggle.elementId, purpose: '切换自动保存' },
    ],
  });
  assert.equal(batch.receipts.length, 2);
  assert.equal(batch.receipts[0].state, 'dispatched');
  assert.equal(batch.receipts[1].state, 'verified');
});

test('敏感应用黑名单覆盖 Windows 凭据/密码管理器与 macOS 钥匙串/系统设置', () => {
  assert.equal(isDesktopSensitiveApp('C:\\Program Files\\1Password\\1Password.exe'), true);
  assert.equal(isDesktopSensitiveApp('C:\\Windows\\System32\\CredentialUIBroker.exe'), true);
  assert.equal(isDesktopSensitiveApp('KeePassXC.exe'), true);
  assert.equal(isDesktopSensitiveApp('com.apple.keychainaccess'), true);
  assert.equal(isDesktopSensitiveApp('com.apple.systemsettings'), true);
  assert.equal(isDesktopSensitiveApp('ch.protonpass.mac'), true);
  assert.equal(isDesktopSensitiveApp('com.example.notes'), false);
  assert.equal(isDesktopSensitiveApp('C:\\Program Files\\Notepad++\\notepad++.exe'), false);
});

test('等待首次绑定审批期间请求 stop / stopSession 立即取消审批卡且不死锁', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  const observing = rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read', 'act'] } });
  const approval = await rig.nextApproval();
  assert.ok(rig.gate.hasPendingTurn(rig.session.id, scope.turnId));

  // 请求停止必须立刻中断等待中的审批，绝不卡在 context.queue 里死锁。
  const stoppedState = await rig.manager.stopSession(rig.session.id, '用户取消');
  assert.equal(rig.gate.hasPendingTurn(rig.session.id, scope.turnId), false, '待审批卡必须被立即取消');
  assert.equal(stoppedState.binding, null);
  await assert.rejects(observing, error => code(error) === 'cancelled');

  // 被停止后不得放松权限：同一轮次不能重启电脑操作，新一轮必须重新弹出授权卡。
  await assert.rejects(rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read'] } }),
    error => code(error) === 'cancelled');
  const nextScope = userScope(rig.session.id);
  const retryTarget = await rig.listMainTarget(nextScope);
  const retryObserve = rig.manager.observe(nextScope, { targetRef: retryTarget, scope: { capabilities: ['read'] } });
  const retryApproval = await rig.nextApproval();
  assert.notEqual(retryApproval.approvalId, approval.approvalId);
  assert.equal(retryApproval.allowSession, true);
  rig.gate.resolve(retryApproval.approvalId, 'allow_once');
  const observed = await retryObserve;
  assert.ok(observed.windowBindingId);
});

test('正文直读超过 256KiB 中文 UTF-8 字节预算时按字符边界截断并标为 partial/byte_budget', { timeout: 20000 }, async t => {
  // 100,000 个中文字符 = 300,000 UTF-8 字节（> 256KiB = 262,144 字节）。
  const longText = '中'.repeat(100_000);
  const rig = await createDesktopRig(t, {
    bridge: {
      apps: [{
        pid: 3099, appId: notes, appName: 'BigText',
        windows: [{
          nativeWindowId: 'w-big', windowEpoch: 1, title: '大正文', onScreen: true,
          elements: [{ path: [0], role: 'textarea', name: '正文', enabled: true, actions: ['focus'] }],
          texts: { '0': longText },
        }],
      }],
    },
  });
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read']);
  const result = await rig.manager.read(scope, { windowBindingId, mode: 'text', maxChars: 200_000 });
  assert.equal(result.completeness, 'partial');
  assert.equal(result.truncatedReason, 'byte_budget');
  assert.ok(Buffer.byteLength(result.text, 'utf8') <= 256 * 1024);
  assert.ok(result.text.length < longText.length);
});

test('act 已发出后 observeAfter 失败仍保留真实已派发回执并回到 idle', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { windowBindingId, observation } = await rig.bind(scope, ['read', 'act']);
  const title = observation.elements.find(element => element.name === '标题');
  const origRequest = rig.bridge.request.bind(rig.bridge);
  let actSent = false;
  rig.bridge.request = async (method, params, options) => {
    const res = await origRequest(method, params, options);
    if (method === 'window/act') actSent = true;
    return res;
  };
  const origObserve = rig.manager['observeWindow'].bind(rig.manager);
  rig.manager['observeWindow'] = async (...args) => {
    if (actSent) throw new Error('窗口已关闭');
    return origObserve(...args);
  };
  const result = await rig.manager.act(scope, {
    windowBindingId, observationId: observation.observationId, observeAfter: true,
    action: { actionId: 'a-close', kind: 'set_value', elementId: title.elementId, value: '新标题', purpose: '修改后关闭' },
  });
  assert.notEqual(result.receipts[0].state, 'not_dispatched');
  assert.match(result.next, /动作已发出/u);
  assert.equal(rig.manager.publicState(rig.session.id).actionPhase, 'idle');
});

test('requestHandoff 取消时不得覆盖 user_took_over 或 quarantined 状态', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read']);
  const pending = rig.manager.requestHandoff(scope, { windowBindingId, reason: '等待人工处理' });
  for (let i = 0; i < 50 && rig.manager.publicState(rig.session.id).actionPhase !== 'handoff'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  rig.sim.emit({ type: 'emergency_stop' });
  await assert.rejects(pending, error => code(error) === 'cancelled');
  assert.equal(rig.manager.publicState(rig.session.id).blockingReason, 'user_took_over');
});

test('patchConfig 仅在权限从开启收紧为关闭时撤销授权，且 view 对已删除会话容错', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { config: { enabled: true, stage: 'm3', sessionImageProjection: false, externalImageProjection: false } });
  const scope = userScope(rig.session.id);
  await rig.bind(scope, ['read']);
  assert.ok(rig.manager.publicState(rig.session.id).binding);

  // 开启 sessionImageProjection（其余开关仍为 false）不属于收紧，不应误杀现有绑定。
  await rig.manager.patchConfig({ sessionImageProjection: true });
  assert.ok(rig.manager.publicState(rig.session.id).binding, '放宽开关不得误触发 revokeAll');

  // 将已开启的开关关回 false 属于收紧，必须撤销全部授权。
  await rig.manager.patchConfig({ sessionImageProjection: false });
  assert.equal(rig.manager.publicState(rig.session.id).binding, null, '收紧开关必须撤销绑定');

  // view() 引用已删除会话时不得抛 404。
  await rig.bind(userScope(rig.session.id), ['read']);
  const origSession = rig.store.session.bind(rig.store);
  rig.store.session = id => {
    if (id === rig.session.id) throw new Error('session not found');
    return origSession(id);
  };
  const view = await rig.manager.view();
  assert.equal(view.lease?.sessionTitle, '');
});

test('observe 失败时动作阶段必须复位为 idle，不得卡死在 observing', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read']);
  const origObserve = rig.manager['observeWindow'].bind(rig.manager);
  rig.manager['observeWindow'] = async () => { throw new Error('模拟观察失败'); };
  await assert.rejects(rig.manager.observe(scope, { windowBindingId }), /模拟观察失败/u);
  assert.equal(rig.manager.publicState(rig.session.id).actionPhase, 'idle');
  rig.manager['observeWindow'] = origObserve;
});

test('三种权限模式对比：真实桌面窗口始终需人工确认，工作浏览器在 full 自动放行而 standard 可会话放行', { timeout: 20000 }, async t => {
  for (const mode of ['standard', 'workspace', 'full']) {
    const rig = await createDesktopRig(t, { permissionMode: mode });
    const scope = userScope(rig.session.id);
    const targetRef = await rig.listMainTarget(scope);
    const observing = rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read'] } });
    const approval = await rig.nextApproval();
    assert.equal(approval.toolName, 'desktop_observe', `${mode} 模式下未授权真实桌面窗口仍必须人工确认`);
    assert.equal(approval.riskLevel, 'L2');
    assert.equal(approval.allowSession, true);
    rig.gate.resolve(approval.approvalId, 'allow_once');
    await observing;

    const browserReq = {
      sessionId: rig.session.id, turnId: scope.turnId, workspaceId: rig.session.workspaceId,
      callId: `browser-${mode}`, toolName: 'browser_open', riskLevel: 'L2',
      commandOrPath: 'https://example.com/news', permissionMode: mode,
    };
    const beforeBrowser = rig.approvals.length;
    const browserWait = rig.gate.wait(browserReq, new AbortController().signal, { rejectOnTimeout: true });
    if (mode === 'full') {
      assert.equal(await browserWait, true, '完整访问模式下工作浏览器自动放行');
    } else if (mode === 'standard') {
      while (rig.approvals.length === beforeBrowser) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const browserApproval = rig.approvals.at(-1);
      assert.equal(browserApproval.toolName, 'browser_open');
      assert.equal(browserApproval.sessionGrantLabel, '本会话放行打开网页');
      rig.gate.resolve(browserApproval.approvalId, 'allow_session');
      assert.equal(await browserWait, true);
    } else {
      // 工作区自动模式下 L2 非越界自动放行。
      assert.equal(await browserWait, true);
    }
    await rig.manager.settleTurn(scope.sessionId, scope.turnId);
  }
});

test('会话授权完整失效矩阵：切换窗口、扩大范围、窗口关闭、驱动重启、急停与人类接管', { timeout: 25000 }, async t => {
  const makeMultiRig = () => createDesktopRig(t, {
    bridge: { apps: [
      ...sampleDesktop(),
      { pid: 5001, appId: 'com.example.other', appName: 'Other', windows: [
        { nativeWindowId: 'other-1', windowEpoch: 1, title: '另一窗口', onScreen: true, elements: [
          { path: [0], role: 'static_text', name: '内容', enabled: true, actions: [] },
        ] },
      ] },
    ] },
  });
  const grantSession = async (rig, capabilities = ['read']) => {
    const scope = userScope(rig.session.id);
    const targetRef = await rig.listMainTarget(scope);
    const p = rig.manager.observe(scope, { targetRef, scope: { capabilities } });
    const a = await rig.nextApproval();
    rig.gate.resolve(a.approvalId, 'allow_session');
    const obs = await p;
    return { scope, obs };
  };

  // 1. 切换目标窗口与扩大范围均必须重新确认
  {
    const rig = await makeMultiRig();
    const { scope, obs } = await grantSession(rig, ['read']);
    const list = await rig.manager.listTargets(scope);
    const otherRef = list.targets.find(item => item.appId === 'com.example.other').targetRef;
    const expandP = rig.manager.observe(scope, { windowBindingId: obs.windowBindingId, scope: { capabilities: ['read', 'act'] } });
    const expandA = await rig.nextApproval();
    assert.match(expandA.title, /扩大/u);
    rig.gate.resolve(expandA.approvalId, 'allow_once');
    await expandP;

    const switchP = rig.manager.observe(scope, { targetRef: otherRef, scope: { capabilities: ['read'] } });
    const switchA = await rig.nextApproval();
    assert.match(switchA.commandOrPath, /Other/u);
    rig.gate.resolve(switchA.approvalId, 'allow_once');
    await switchP;
    assert.equal(rig.approvals.length, 3);
  }

  // 2. 窗口关闭与驱动崩溃重连（driverGeneration 递增）必须清除 sessionGrant
  {
    const rig = await makeMultiRig();
    const { scope, obs } = await grantSession(rig, ['read']);
    await rig.manager.settleTurn(scope.sessionId, scope.turnId);
    rig.sim.emit({ type: 'window_closed', window: { pid: obs.target.pid, nativeWindowId: obs.target.nativeWindowId } });
    await new Promise(resolve => setTimeout(resolve, 20));
    rig.sim.crash();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(rig.manager.publicState(rig.session.id).binding, null);
    const next = userScope(rig.session.id);
    await assert.rejects(rig.manager.observe(next, { windowBindingId: obs.windowBindingId }),
      error => ['not_bound', 'grant_expired', 'lease_lost'].includes(code(error)));
  }

  // 3. emergency_stop 急停清除 sessionGrant 且同轮锁定；人工接管交还后旧观察失效、取消后抛 cancelled
  {
    const rig = await makeMultiRig();
    const { scope, obs } = await grantSession(rig, ['read']);
    const handoffP = rig.manager.requestHandoff(scope, { windowBindingId: obs.windowBindingId, reason: '请手动登录' });
    for (let i = 0; i < 50 && !rig.manager.publicState(rig.session.id).handoffRequired; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    rig.manager.resolveHandoff(rig.session.id, 'resume');
    await handoffP;
    await assert.rejects(rig.manager.find(scope, { observationId: obs.observationId, name: '保存' }),
      error => code(error) === 'stale_observation');

    const freshObs = await rig.manager.observe(scope, { windowBindingId: obs.windowBindingId });
    const cancelP = rig.manager.requestHandoff(scope, { windowBindingId: freshObs.windowBindingId, reason: '再接管' });
    for (let i = 0; i < 50 && !rig.manager.publicState(rig.session.id).handoffRequired; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    rig.manager.resolveHandoff(rig.session.id, 'cancel');
    await assert.rejects(cancelP, error => code(error) === 'cancelled');

    rig.sim.emit({ type: 'emergency_stop' });
    for (let i = 0; i < 50 && rig.manager.publicState(rig.session.id).binding; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(rig.manager.publicState(rig.session.id).binding, null);
    await assert.rejects(rig.manager.observe(scope, { windowBindingId: freshObs.windowBindingId }),
      error => ['cancelled', 'not_bound', 'lease_lost'].includes(code(error)));
  }
});

test('macOS 系统设置跳转严格限制固定枚举，非 darwin 或非法 URL 一律拒绝', async () => {
  assert.equal(
    resolveMacOsPrivacyUrl('accessibility', 'darwin'),
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  );
  assert.equal(
    resolveMacOsPrivacyUrl('screenRecording', 'darwin'),
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  );
  assert.equal(
    resolveMacOsPrivacyUrl('inputObservation', 'darwin'),
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
  );
  for (const invalid of ['https://evil.example', 'file:///etc/passwd', 'x-apple.systempreferences:other', '', null, undefined, 123]) {
    assert.equal(resolveMacOsPrivacyUrl(invalid, 'darwin'), null);
  }
  assert.equal(resolveMacOsPrivacyUrl('accessibility', 'win32'), null);
  assert.equal(resolveMacOsPrivacyUrl('accessibility', 'linux'), null);

  const opened = [];
  assert.deepEqual(await openMacOsPrivacySettings('accessibility', async url => { opened.push(url); }, 'darwin'), { opened: true });
  assert.equal(opened.length, 1);
  assert.deepEqual(await openMacOsPrivacySettings('accessibility', async url => { opened.push(url); }, 'win32'),
    { opened: false, reason: 'unsupported_platform' });
  assert.deepEqual(await openMacOsPrivacySettings('http://example.com', async url => { opened.push(url); }, 'darwin'),
    { opened: false, reason: 'invalid_pane' });
  assert.equal(opened.length, 1, '非法枚举与非 macOS 均不得调用 opener');
  assert.deepEqual(await openMacOsPrivacySettings('screenRecording', async () => { throw new Error('boom'); }, 'darwin'),
    { opened: false, reason: 'open_failed' });
});

test('refreshPermissions：活跃租约期间拒绝重启 helper，空闲且授权恢复后清除 missingPermission', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    manager: { platform: 'darwin' },
    bridge: { permissions: { accessibility: false, screenRecording: false, inputObservation: false } },
  });
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  await assert.rejects(
    rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read'] } }),
    error => code(error) === 'permission_missing',
  );
  const blocked = rig.manager.publicState(rig.session.id);
  assert.equal(blocked.missingPermission, 'accessibility');
  assert.equal(blocked.blockingReason, 'permission_missing');
  assert.match(rig.manager.promptGuidance(rig.session.id), /缺少系统「辅助功能」权限/u);

  // 语义模式下辅助功能已授权时，屏幕录制与输入监控未授权不应误报需要重启 helper。
  const rigOk = await createDesktopRig(t, {
    manager: { platform: 'darwin' },
    bridge: { permissions: { accessibility: true, screenRecording: false, inputObservation: false } },
  });
  const refreshed = await rigOk.manager.refreshPermissions({ restartHelper: false, sessionId: rigOk.session.id });
  assert.equal(refreshed.permissions.accessibility, true);
  assert.equal(refreshed.probeStatus, 'ok');
  assert.equal(refreshed.restartNeeded, false);
  assert.equal(refreshed.restartTarget, null);
  const afterSecond = await rigOk.manager.refreshPermissions({ restartHelper: false, sessionId: rigOk.session.id });
  assert.equal(afterSecond.restartNeeded, false, '语义模式下辅助功能已授权时不应因可选权限误报需重启');

  // M3 开启会话视觉投影后，屏幕录制变为必需权限；patchConfig 收紧阶段会先停 helper，因此重新启动后再测一次。
  await rigOk.manager.patchConfig({ stage: 'm3', sessionImageProjection: true });
  await rigOk.manager.refreshPermissions({ restartHelper: false, sessionId: rigOk.session.id });
  const m3Running = await rigOk.manager.refreshPermissions({ restartHelper: false, sessionId: rigOk.session.id });
  assert.equal(m3Running.restartNeeded, true);
  assert.equal(m3Running.restartTarget, 'helper');
  const m3Restarted = await rigOk.manager.refreshPermissions({ restartHelper: true, sessionId: rigOk.session.id });
  assert.equal(m3Restarted.restarted, true);
  assert.equal(m3Restarted.restartNeeded, true);
  assert.equal(m3Restarted.restartTarget, 'app');

  // 活跃租约期间禁止重启 helper，避免中断正在进行的窗口操作。
  const activeScope = userScope(rigOk.session.id);
  await rigOk.bind(activeScope, ['read']);
  const duringLease = await rigOk.manager.refreshPermissions({ restartHelper: true, sessionId: rigOk.session.id });
  assert.equal(duringLease.restarted, false);
  assert.equal(duringLease.restartBlockedReason, 'lease_active');
});

test('refreshPermissions：探测失败时返回 probeStatus=failed 并清空旧权限快照', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    manager: { platform: 'darwin' },
    bridge: { permissions: { accessibility: true, screenRecording: true, inputObservation: true } },
  });
  const ok = await rig.manager.refreshPermissions({ restartHelper: false, sessionId: rig.session.id });
  assert.equal(ok.probeStatus, 'ok');
  assert.equal(ok.permissions.accessibility, true);

  rig.bridge.request = async (method, params, opts) => {
    if (method === 'permissions/get') throw new Error('模拟权限查询超时');
    return await Object.getPrototypeOf(rig.bridge).request.call(rig.bridge, method, params, opts);
  };
  const failed = await rig.manager.refreshPermissions({ restartHelper: false, sessionId: rig.session.id });
  assert.equal(failed.probeStatus, 'failed');
  assert.match(failed.probeError ?? '', /模拟权限查询超时/u);
  assert.deepEqual(failed.permissions, { accessibility: null, screenRecording: null, inputObservation: null });
  assert.equal(failed.restartNeeded, false);
  assert.equal(failed.restartTarget, null);
});

test('refreshPermissions：Windows 与 Linux 不套用 macOS helper 重启提示，显式重启仍可用', { timeout: 20000 }, async t => {
  for (const platform of ['win32', 'linux']) {
    const rig = await createDesktopRig(t, {
      manager: { platform },
      bridge: { permissions: { accessibility: true, screenRecording: false, inputObservation: false } },
    });

    const first = await rig.manager.refreshPermissions({ restartHelper: false, sessionId: rig.session.id });
    assert.equal(first.permissions.screenRecording, false, `${platform} 应保留未授权项作为测试前提`);
    assert.equal(first.restartNeeded, false, `${platform} 首次刷新不应要求重启 helper`);
    const running = await rig.manager.refreshPermissions({ restartHelper: false, sessionId: rig.session.id });
    assert.equal(running.restartNeeded, false, `${platform} helper 运行中也不得套用 macOS 重启提示`);
    const restarted = await rig.manager.refreshPermissions({ restartHelper: true, sessionId: rig.session.id });
    assert.equal(restarted.restarted, true, `${platform} 显式重启请求仍应执行`);
    assert.equal(restarted.restartNeeded, false);
  }
});

test('全局授权统计与撤销：空闲会话授权计入 activeBindingCount，revokeAll 后清零且不可复用', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  const observing = rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read'] } });
  const approval = await rig.nextApproval();
  assert.equal(approval.allowSession, true);
  rig.gate.resolve(approval.approvalId, 'allow_session');
  const obs = await observing;

  // 轮次结束释放活跃租约，但仍保留空闲态会话授权。
  await rig.manager.settleTurn(scope.sessionId, scope.turnId);
  assert.equal(rig.manager.publicState(rig.session.id).binding?.grantScope, 'session');
  assert.equal((await rig.manager.view()).activeBindingCount, 1, '空闲有效会话授权必须计入可清除数量');

  await rig.manager.revokeAll();
  assert.equal((await rig.manager.view()).activeBindingCount, 0, 'revokeAll 后可清除数量必须清零');
  assert.equal(rig.manager.publicState(rig.session.id).binding, null);

  const nextScope = userScope(rig.session.id);
  await assert.rejects(
    rig.manager.observe(nextScope, { windowBindingId: obs.windowBindingId }),
    error => ['not_bound', 'grant_expired', 'lease_lost'].includes(code(error)),
  );
});

test('listTargets 返回窗口标题并支持 query 一次命中；正式环境所有按钮均保留强确认，M2 微批仅覆盖可信语义控件',
  { timeout: 25000 }, async t => {
    const navApps = sampleDesktop();
    // 1) 普通应用 com.example.notes：包含可信语义 tab「详情页」与普通按钮「切换页面」。
    navApps[0].windows[0].elements.push(
      { path: [9], role: 'tab', name: '详情页', enabled: true, actions: ['press', 'click'] },
      { path: [10], role: 'button', name: '切换页面', enabled: true, actions: ['press', 'click'] },
      { path: [11], role: 'static_text', name: '状态', value: '已保存 0 次', enabled: true, actions: [] },
    );
    // 2) 即使名为隔离测试应用（macOS DesktopTest / Windows DesktopTest），正式环境同样不得存在按钮免审例外。
    navApps.push(
      {
        pid: 2001, processStartTime: 1_700_000_000_002, appId: 'com.creaone.desktoptest', appName: 'DesktopTest',
        windows: [{
          nativeWindowId: 'mac-dt-1', windowEpoch: 1, title: '测试文稿 - DesktopTest', onScreen: true,
          elements: [
            { path: [12], role: 'button', name: '切换页面', enabled: true, actions: ['press', 'click'] },
          ],
        }],
      },
      {
        pid: 2003, processStartTime: 1_700_000_000_004, appId: 'powershell.exe', appName: 'PowerShell',
        windows: [{
          nativeWindowId: 'win-dt-1', windowEpoch: 1, title: 'DesktopTest', onScreen: true,
          elements: [
            { path: [13], role: 'button', name: '切换页面', enabled: true, actions: ['press', 'click'] },
          ],
        }],
      },
    );
    const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'standard', bridge: { apps: navApps } });
    const scope = userScope(rig.session.id);

    const all = await rig.manager.listTargets(scope, {});
    const notesApp = all.targets.find(item => item.appId === 'com.example.notes');
    assert.equal(notesApp.windowTitle, '测试文稿 - Notes');
    assert.equal(notesApp.windowCount, 1);

    const hit = await rig.manager.listTargets(scope, { query: '测试文稿 - Notes' });
    assert.equal(hit.targets.length, 1);
    assert.equal(hit.targets[0].windows[0].title, '测试文稿 - Notes');

    const observing = rig.manager.observe(scope, {
      targetRef: hit.targets[0].windows[0].targetRef,
      scope: { capabilities: ['read', 'act'] },
    });
    const bindApproval = await rig.nextApproval();
    rig.gate.resolve(bindApproval.approvalId, 'allow_session');
    const obs = await observing;
    const beforeApprovals = rig.approvals.length;

    const autoSave = obs.elements.find(el => el.name === '自动保存');
    const titleField = obs.elements.find(el => el.name === '标题');
    const detailTab = obs.elements.find(el => el.role === 'tab' && el.name === '详情页');
    const switchPageBtn = obs.elements.find(el => el.role === 'button' && el.name === '切换页面');
    const saveBtn = obs.elements.find(el => el.name === '保存');

    // M2 微批（可信语义控件）：[勾选, 改标题, 切换标签页] 不弹强确认且 observeAfter 自动带回最新输入框值。
    const batch = await rig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: obs.observationId,
      observeAfter: true,
      steps: [
        { actionId: 's1', kind: 'click', elementId: autoSave.elementId, purpose: '勾选自动保存' },
        { actionId: 's2', kind: 'set_value', elementId: titleField.elementId, value: '界面联调', purpose: '修改标题' },
        { actionId: 's3', kind: 'click', elementId: detailTab.elementId, purpose: '切换详情页' },
      ],
    });
    assert.equal(batch.receipts.length, 3);
    assert.equal(rig.approvals.length, beforeApprovals, '可信语义控件微批不应弹出额外强确认');
    assert.equal(batch.observation.elements.find(el => el.name === '标题').value, '界面联调', '含 set_value 的 observeAfter 自动返回最新值');

    // 混入任何 button（「切换页面」或「保存」）都必须拒绝整批。
    for (const [actionId, btn, purpose] of [
      ['m1', switchPageBtn, '切换页面'],
      ['m2', saveBtn, '点击保存'],
    ]) {
      await assert.rejects(
        rig.manager.act(scope, {
          windowBindingId: obs.windowBindingId,
          observationId: batch.observation.observationId,
          steps: [
            { actionId: actionId + '-a', kind: 'click', elementId: detailTab.elementId, purpose: '切换详情页' },
            { actionId: actionId + '-b', kind: 'click', elementId: btn.elementId, purpose },
          ],
        }),
        error => code(error) === 'action_blocked',
      );
    }

    // 单独执行「保存」必须弹出 L3 强确认。
    const saving = rig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: batch.observation.observationId,
      action: { actionId: 'save-1', kind: 'click', elementId: saveBtn.elementId, purpose: '点击保存' },
    });
    const saveApproval = await rig.nextApproval();
    assert.equal(saveApproval.toolName, 'desktop_act');
    assert.match(saveApproval.commandOrPath, /点击保存/u);
    rig.gate.resolve(saveApproval.approvalId, 'allow_once');
    await saving;

    // 逐个验证：com.creaone.desktoptest 与 powershell.exe DesktopTest 的「切换页面」按钮同样必须 L3 独立审批。
    for (const [query, appId, actionId] of [
      ['测试文稿 - DesktopTest', 'com.creaone.desktoptest', 'mac-dt-btn'],
      ['DesktopTest', 'powershell.exe', 'win-dt-btn'],
    ]) {
      const targetHit = await rig.manager.listTargets(scope, { query });
      const targetRef = targetHit.targets.find(item => item.appId === appId).windows[0].targetRef;
      const obsP = rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read', 'act'] } });
      const bindA = await rig.nextApproval();
      rig.gate.resolve(bindA.approvalId, 'allow_once');
      const curObs = await obsP;
      const clickP = rig.manager.act(scope, {
        windowBindingId: curObs.windowBindingId,
        observationId: curObs.observationId,
        action: { actionId, kind: 'click', elementId: curObs.elements[0].elementId, purpose: '切换页面' },
      });
      const btnApproval = await rig.nextApproval();
      assert.equal(btnApproval.toolName, 'desktop_act', `${appId} 的按钮在正式环境中必须保留独立审批`);
      rig.gate.resolve(btnApproval.approvalId, 'allow_once');
      await clickP;
    }
  });

test('desktop_read(text) 对无 TextPattern 的静态非敏感标签安全回退显示文本', { timeout: 20000 }, async t => {
  const apps = sampleDesktop();
  apps[0].windows[0].elements.push(
    { path: [9], role: 'static_text', name: '状态', value: '已保存 2 次', enabled: true, actions: [] },
  );
  const rig = await createDesktopRig(t, {
    bridge: {
      apps,
      respond: (method, params) => {
        if (method === DESKTOP_RPC_METHODS.read && params?.mode === 'text' && params?.container?.path?.[0] === 9) {
          throw Object.assign(new Error('no_pattern'), { rpcCode: 4004 });
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  const p = rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read'] } });
  const a = await rig.nextApproval();
  rig.gate.resolve(a.approvalId, 'allow_once');
  const obs = await p;
  const label = obs.elements.find(el => el.role === 'static_text' && el.name === '状态');
  assert.ok(label);
  const res = await rig.manager.read(scope, { windowBindingId: obs.windowBindingId, mode: 'text', elementId: label.elementId });
  assert.equal(res.text, '已保存 2 次');
  assert.equal(res.completeness, 'complete');
});

test('完整访问模式任务级一次授权：正常低风险任务全程只弹 1 次授权，超范围/高后果/链接/真实键鼠/敏感控件/撤销均强拦截',
  { timeout: 30000 }, async t => {
    const apps = sampleDesktop();
    apps[0].windows[0].elements.push(
      { path: [9], role: 'button', name: '切换页面', enabled: true, actions: ['press', 'click'] },
      { path: [10], role: 'button', name: '下一步', enabled: true, actions: ['press', 'click'] },
      { path: [11], role: 'button', name: '确认筛选', enabled: true, actions: ['press', 'click'] },
      { path: [12], role: 'button', name: '删除', enabled: true, actions: ['press', 'click'] },
      { path: [13], role: 'button', name: '立即支付', enabled: true, actions: ['press', 'click'] },
      { path: [14], role: 'button', name: '发送消息', enabled: true, actions: ['press', 'click'] },
      { path: [15], role: 'list', name: '分页记录', enabled: true, actions: ['scroll'] },
    );
    apps[0].windows[0].tables = {
      ...(apps[0].windows[0].tables ?? {}),
      '15': {
        headers: null, expectedTotal: null, endReached: null, pageSize: 2, overlap: 1,
        rows: ['一', '二', '三', '四'].map(value => ({ id: null, index: null, values: [value] })),
      },
    };
    const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'full', bridge: { apps } });

    // 1. 首次绑定未授权窗口仍必须人工确认，一次性申请本任务范围 ['read', 'act', 'paginate']。
    const turn1 = userScope(rig.session.id);
    const target1 = await rig.listMainTarget(turn1);
    const bindP = rig.manager.observe(turn1, { targetRef: target1, scope: { capabilities: ['read', 'act', 'paginate'] } });
    const firstApproval = await rig.nextApproval();
    assert.equal(firstApproval.title, '允许真实电脑操作（一次确认本任务授权范围）？');
    assert.equal(firstApproval.sessionGrantLabel, '当前会话允许该窗口常规操作');
    assert.match(firstApproval.detail, /支付\/发送\/删除等高后果操作仍会单独确认/u);
    rig.gate.resolve(firstApproval.approvalId, 'allow_session');
    const obs1 = await bindP;

    // 2. 跨页读取虚拟列表 + 正文读取：0 次额外弹窗。
    const listEl = obs1.elements.find(el => el.role === 'list' && el.name === '分页记录');
    const paged = await rig.manager.read(turn1, {
      windowBindingId: obs1.windowBindingId, mode: 'list', elementId: listEl.elementId, allowPaginate: true,
    });
    assert.ok(paged.pagesRead >= 2, '应实际执行受控翻页读取多页');
    assert.equal(rig.approvals.length, 1, '完整访问一次授权含 paginate 后，翻页不应再逐页弹窗');
    const textRead = await rig.manager.read(turn1, { windowBindingId: obs1.windowBindingId, mode: 'text' });
    assert.equal(textRead.mode, 'text');
    assert.equal(rig.approvals.length, 1);

    // 3. 本轮内连续勾选、修改标题、点击多个常规按钮（切换页面/下一步/确认筛选/保存）：全程仍为 1 次授权。
    const obsForAct = await rig.manager.observe(turn1, { windowBindingId: obs1.windowBindingId });
    const batch = await rig.manager.act(turn1, {
      windowBindingId: obsForAct.windowBindingId,
      observationId: obsForAct.observationId,
      observeAfter: true,
      steps: [
        { actionId: 'f1', kind: 'click', elementId: obsForAct.elements.find(el => el.name === '自动保存').elementId, purpose: '勾选自动保存' },
        { actionId: 'f2', kind: 'set_value', elementId: obsForAct.elements.find(el => el.name === '标题').elementId, value: '界面联调', purpose: '修改标题' },
        { actionId: 'f3', kind: 'click', elementId: obsForAct.elements.find(el => el.name === '切换页面').elementId, purpose: '切换页面' },
        { actionId: 'f4', kind: 'click', elementId: obsForAct.elements.find(el => el.name === '保存').elementId, purpose: '保存测试数据' },
      ],
    });
    assert.equal(batch.receipts.length, 4);
    assert.equal(rig.approvals.length, 1, '完整访问任务级一次授权后，本轮常规点击、切页与保存不应再弹窗');

    // 继续点击其他普通业务按钮（下一步、确认筛选），仍为 1 次授权。
    const nextBtn = batch.observation.elements.find(el => el.name === '下一步');
    const afterNext = await rig.manager.act(turn1, {
      windowBindingId: obs1.windowBindingId,
      observationId: batch.observation.observationId,
      observeAfter: true,
      action: { actionId: 'f5', kind: 'click', elementId: nextBtn.elementId, purpose: '点击下一步' },
    });
    const filterBtn = afterNext.observation.elements.find(el => el.name === '确认筛选');
    await rig.manager.act(turn1, {
      windowBindingId: obs1.windowBindingId,
      observationId: afterNext.observation.observationId,
      action: { actionId: 'f6', kind: 'click', elementId: filterBtn.elementId, purpose: '应用筛选条件' },
    });
    assert.equal(rig.approvals.length, 1, '正常低风险任务全程只弹 1 次授权');

    // 4. 跨轮复用：第 2 轮继续观察并执行常规动作，仍为 1 次授权。
    await rig.manager.settleTurn(turn1.sessionId, turn1.turnId);
    const turn2 = userScope(rig.session.id);
    const obs2 = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
    await rig.manager.act(turn2, {
      windowBindingId: obs2.windowBindingId,
      observationId: obs2.observationId,
      observeAfter: true,
      action: { actionId: 'r2-title', kind: 'set_value', elementId: obs2.elements.find(el => el.name === '标题').elementId, value: '二轮复核', purpose: '更新标题' },
    });
    assert.equal(rig.approvals.length, 1, '跨轮复用目标窗口授权不应再弹窗');

    // 5. 超出原任务能力范围（扩大到 vision）必须重新确认。
    const expandRig = await createDesktopRig(t, { config: { stage: 'm3' }, permissionMode: 'full', bridge: { apps } });
    const expandTurn = userScope(expandRig.session.id);
    const expandTarget = await expandRig.listMainTarget(expandTurn);
    const expandBindP = expandRig.manager.observe(expandTurn, { targetRef: expandTarget, scope: { capabilities: ['read', 'act'] } });
    const expandBindA = await expandRig.nextApproval();
    expandRig.gate.resolve(expandBindA.approvalId, 'allow_session');
    const expandObs = await expandBindP;
    const widenP = expandRig.manager.observe(expandTurn, { windowBindingId: expandObs.windowBindingId, scope: { capabilities: ['read', 'act', 'vision'] } });
    const widenA = await expandRig.nextApproval();
    assert.equal(widenA.title, '允许扩大该窗口授权范围（一次确认本任务授权）？');
    expandRig.gate.resolve(widenA.approvalId, 'reject');
    await assert.rejects(widenP, error => code(error) === 'approval_denied');

    // 6. 明确高后果动作（导出/删除/支付/发送）、链接（帮助）、显式 risk=impactful 仍强制 L3 单独确认且禁入微批。
    const obs3 = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
    const exportBtn = obs3.elements.find(el => el.name === '导出');
    const delBtn = obs3.elements.find(el => el.name === '删除');
    const payBtn = obs3.elements.find(el => el.name === '立即支付');
    const sendBtn = obs3.elements.find(el => el.name === '发送消息');
    const helpLink = obs3.elements.find(el => el.name === '帮助');
    const saveBtn = obs3.elements.find(el => el.name === '保存');

    await assert.rejects(
      rig.manager.act(turn2, {
        windowBindingId: obs3.windowBindingId,
        observationId: obs3.observationId,
        steps: [
          { actionId: 'mix-1', kind: 'click', elementId: saveBtn.elementId, purpose: '保存' },
          { actionId: 'mix-2', kind: 'click', elementId: exportBtn.elementId, purpose: '导出数据' },
        ],
      }),
      error => code(error) === 'action_blocked',
    );
    for (const [id, el, purpose] of [
      ['hi-del', delBtn, '删除记录'],
      ['hi-pay', payBtn, '提交付款'],
      ['hi-send', sendBtn, '发送给外部客户'],
      ['hi-link', helpLink, '打开帮助链接'],
      ['hi-decl', saveBtn, '高后果标记保存'],
    ]) {
      const fresh = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
      const target = fresh.elements.find(item => item.name === el.name);
      const actP = rig.manager.act(turn2, {
        windowBindingId: fresh.windowBindingId,
        observationId: fresh.observationId,
        ...(id === 'hi-decl' ? { retry: true } : {}),
        action: {
          actionId: id, kind: 'click', elementId: target.elementId, purpose,
          ...(id === 'hi-decl' ? { risk: 'impactful' } : {}),
        },
      });
      const hiApproval = await rig.nextApproval();
      assert.equal(hiApproval.riskLevel, 'L3', `${purpose} 必须独立 L3 强确认`);
      assert.equal(hiApproval.allowSession, false);
      rig.gate.resolve(hiApproval.approvalId, 'allow_once');
      await actP;
    }

    // 7. 密码框写入依然硬拒绝 sensitive_target。
    const obsSec = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
    const pwd = obsSec.elements.find(el => el.name === '密码');
    await assert.rejects(
      rig.manager.act(turn2, {
        windowBindingId: obsSec.windowBindingId,
        observationId: obsSec.observationId,
        action: { actionId: 'sec-1', kind: 'set_value', elementId: pwd.elementId, value: '123', purpose: '写入密码' },
      }),
      error => code(error) === 'sensitive_target',
    );

    // 8. 切换未授权窗口（Other）必须重新弹出绑定确认卡。
    const otherList = await rig.manager.listTargets(turn2, { query: 'Other' });
    const otherRef = otherList.targets[0].windows[0].targetRef;
    const otherP = rig.manager.observe(turn2, { targetRef: otherRef, scope: { capabilities: ['read'] } });
    const otherApproval = await rig.nextApproval();
    assert.match(otherApproval.commandOrPath, /Other/u);
    rig.gate.resolve(otherApproval.approvalId, 'reject');
    await assert.rejects(otherP, error => code(error) === 'approval_denied');

    // 9. 撤销授权后状态立即清空，下一轮必须重新确认。
    await rig.manager.revokeSession(rig.session.id);
    assert.equal(rig.manager.publicState(rig.session.id).binding, null);
    const turn3 = userScope(rig.session.id);
    const target3 = await rig.listMainTarget(turn3);
    const rebindP = rig.manager.observe(turn3, { targetRef: target3, scope: { capabilities: ['read'] } });
    const rebindApproval = await rig.nextApproval();
    assert.equal(rebindApproval.toolName, 'desktop_observe');
    rig.gate.resolve(rebindApproval.approvalId, 'reject');
    await assert.rejects(rebindP, error => code(error) === 'approval_denied');

    // 10. M3 下升级到真实键鼠（drive）仍必须弹出 L3 单次强确认。
    const driveRig = await createDesktopRig(t, { config: { stage: 'm3' }, permissionMode: 'full', bridge: { apps } });
    const driveScope = userScope(driveRig.session.id);
    const driveTarget = await driveRig.listMainTarget(driveScope);
    const driveP = driveRig.manager.observe(driveScope, {
      targetRef: driveTarget, scope: { capabilities: ['read', 'act', 'coordinate'], mode: 'drive' },
    });
    const driveApproval = await driveRig.nextApproval();
    assert.equal(driveApproval.riskLevel, 'L3');
    assert.equal(driveApproval.allowSession, false);
    driveRig.gate.resolve(driveApproval.approvalId, 'reject');
    await assert.rejects(driveP, error => code(error) === 'approval_denied');
  });

test('权限模式切换与实际授权隔离：standard→full 不静默提权（含翻页），full→standard 立即收紧且会话授权失效',
  { timeout: 30000 }, async t => {
    const apps = sampleDesktop();
    apps[0].windows[0].elements.push(
      { path: [9], role: 'button', name: '切换页面', enabled: true, actions: ['press', 'click'] },
      { path: [10], role: 'button', name: '立即办理', enabled: true, actions: ['press', 'click'] },
      { path: [11], role: 'button', name: '确定', enabled: true, actions: ['press', 'click'] },
      { path: [12], role: 'menu_item', name: '刷新', enabled: true, actions: ['press', 'click'] },
      { path: [13], role: 'button', name: '立即支付', enabled: true, actions: ['press', 'click'] },
      { path: [14], role: 'button', name: '发送消息', enabled: true, actions: ['press', 'click'] },
      { path: [15], role: 'button', name: '删除项目', enabled: true, actions: ['press', 'click'] },
      { path: [16], role: 'list', name: '分页列表', enabled: true, actions: ['scroll'] },
    );
    apps[0].windows[0].tables = {
      ...(apps[0].windows[0].tables ?? {}),
      '16': {
        headers: null, expectedTotal: null, endReached: null, pageSize: 2, overlap: 1,
        rows: ['甲', '乙', '丙'].map(value => ({ id: null, index: null, values: [value] })),
      },
    };

    // 1. standard → full：旧 strict 授权绝不因会话切到 full 而静默提权（按钮与翻页均仍须强确认）。
    {
      const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'standard', bridge: { apps } });
      const turn1 = userScope(rig.session.id);
      const targetRef = await rig.listMainTarget(turn1);
      const bindP = rig.manager.observe(turn1, { targetRef, scope: { capabilities: ['read', 'act', 'paginate'] } });
      const bindA = await rig.nextApproval();
      assert.equal(bindA.sessionGrantLabel, '当前会话允许常规操作');
      rig.gate.resolve(bindA.approvalId, 'allow_session');
      const obs1 = await bindP;

      // 将会话切换到完整访问，本轮及跨轮复用旧授权仍必须按 strict 执行。
      rig.store.updateSession(rig.session.id, { permissionMode: 'full' });
      const clickTurn1P = rig.manager.act(turn1, {
        windowBindingId: obs1.windowBindingId,
        observationId: obs1.observationId,
        action: { actionId: 'std-nav-1', kind: 'click', elementId: obs1.elements.find(el => el.name === '切换页面').elementId, purpose: '切换页面' },
      });
      const a1 = await rig.nextApproval();
      assert.equal(a1.riskLevel, 'L3', 'standard 签发的 strict 授权切到 full 后本轮仍须独立确认');
      rig.gate.resolve(a1.approvalId, 'allow_once');
      await clickTurn1P;

      await rig.manager.settleTurn(turn1.sessionId, turn1.turnId);
      const turn2 = userScope(rig.session.id);
      const obs2 = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
      const clickTurn2P = rig.manager.act(turn2, {
        windowBindingId: obs2.windowBindingId,
        observationId: obs2.observationId,
        action: { actionId: 'std-save-2', kind: 'click', elementId: obs2.elements.find(el => el.name === '保存').elementId, purpose: '保存' },
      });
      const a2 = await rig.nextApproval();
      assert.equal(a2.riskLevel, 'L3', '跨轮复用旧 strict 授权绝不得静默提权');
      rig.gate.resolve(a2.approvalId, 'allow_once');
      await clickTurn2P;

      // 翻页也必须继续弹强确认，绝不得因模式切到 full 静默跳过。
      const obsPage = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
      const listEl = obsPage.elements.find(el => el.role === 'list' && el.name === '分页列表');
      const readP = rig.manager.read(turn2, {
        windowBindingId: obsPage.windowBindingId, mode: 'list', elementId: listEl.elementId, allowPaginate: true,
      });
      const pageA = await rig.nextApproval();
      assert.equal(pageA.riskLevel, 'L3', 'standard 签发的 strict 授权切到 full 后翻页仍须独立强确认');
      assert.equal(pageA.allowSession, false);
      rig.gate.resolve(pageA.approvalId, 'reject');
      await assert.rejects(readP, error => code(error) === 'approval_denied');
    }

    // 2. full → standard：立即收紧并使原 window_once 会话授权失效；full 下常规点击免重复弹窗，高后果动作强拦截。
    {
      const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'full', bridge: { apps } });
      const turn1 = userScope(rig.session.id);
      const targetRef = await rig.listMainTarget(turn1);
      const bindP = rig.manager.observe(turn1, { targetRef, scope: { capabilities: ['read', 'act', 'paginate'] } });
      const bindA = await rig.nextApproval();
      assert.equal(bindA.title, '允许真实电脑操作（一次确认本任务授权范围）？');
      rig.gate.resolve(bindA.approvalId, 'allow_session');
      const obs1 = await bindP;

      // full 授权下，非高后果常规点击（立即办理、确定、菜单刷新）不重复弹窗。
      const routineBatch = await rig.manager.act(turn1, {
        windowBindingId: obs1.windowBindingId,
        observationId: obs1.observationId,
        observeAfter: true,
        steps: [
          { actionId: 'r-biz', kind: 'click', elementId: obs1.elements.find(el => el.name === '立即办理').elementId, purpose: '办理常规流程' },
          { actionId: 'r-confirm', kind: 'click', elementId: obs1.elements.find(el => el.name === '确定').elementId, purpose: '确认当前选项' },
          { actionId: 'r-menu', kind: 'click', elementId: obs1.elements.find(el => el.role === 'menu_item').elementId, purpose: '菜单刷新' },
        ],
      });
      assert.equal(routineBatch.receipts.length, 3);
      assert.equal(rig.approvals.length, 1, 'full 一次授权下非高后果常规点击不应逐项弹窗');

      // 明确高后果动作仍必须禁入微批并逐项 L3 强确认。
      const saveBtn = routineBatch.observation.elements.find(el => el.name === '保存');
      const payBtn = routineBatch.observation.elements.find(el => el.name === '立即支付');
      await assert.rejects(
        rig.manager.act(turn1, {
          windowBindingId: obs1.windowBindingId,
          observationId: routineBatch.observation.observationId,
          steps: [
            { actionId: 'u-mix-1', kind: 'click', elementId: saveBtn.elementId, purpose: '保存' },
            { actionId: 'u-mix-2', kind: 'click', elementId: payBtn.elementId, purpose: '立即支付' },
          ],
        }),
        error => code(error) === 'action_blocked',
      );
      for (const [id, match, purpose] of [
        ['hi-pay', el => el.name === '立即支付', '立即支付'],
        ['hi-send', el => el.name === '发送消息', '发送消息'],
        ['hi-export', el => el.name === '导出', '导出报表'],
        ['hi-del', el => el.name === '删除项目', '删除项目'],
        ['hi-link', el => el.role === 'link', '打开外部链接'],
      ]) {
        const fresh = await rig.manager.observe(turn1, { windowBindingId: obs1.windowBindingId });
        const target = fresh.elements.find(match);
        const p = rig.manager.act(turn1, {
          windowBindingId: fresh.windowBindingId,
          observationId: fresh.observationId,
          action: { actionId: id, kind: 'click', elementId: target.elementId, purpose },
        });
        const appr = await rig.nextApproval();
        assert.equal(appr.riskLevel, 'L3', `${purpose} 必须独立 L3 强确认`);
        rig.gate.resolve(appr.approvalId, 'allow_once');
        await p;
      }

      // 将会话收紧回 standard：本轮内立即回落 strict，切换页面按钮和翻页都必须弹 L3 强确认。
      const beforeTighten = await rig.manager.observe(turn1, { windowBindingId: obs1.windowBindingId });
      rig.store.updateSession(rig.session.id, { permissionMode: 'standard' });
      const tightenedP = rig.manager.act(turn1, {
        windowBindingId: beforeTighten.windowBindingId,
        observationId: beforeTighten.observationId,
        action: { actionId: 'tight-nav', kind: 'click', elementId: beforeTighten.elements.find(el => el.name === '切换页面').elementId, purpose: '切换页面' },
      });
      const tightA = await rig.nextApproval();
      assert.equal(tightA.riskLevel, 'L3', '从 full 切回 standard 后本轮按钮应立即收紧');
      rig.gate.resolve(tightA.approvalId, 'allow_once');
      await tightenedP;

      const obsTightPage = await rig.manager.observe(turn1, { windowBindingId: obs1.windowBindingId });
      const listEl = obsTightPage.elements.find(el => el.role === 'list' && el.name === '分页列表');
      const tightReadP = rig.manager.read(turn1, {
        windowBindingId: obsTightPage.windowBindingId, mode: 'list', elementId: listEl.elementId, allowPaginate: true,
      });
      const tightPageA = await rig.nextApproval();
      assert.equal(tightPageA.riskLevel, 'L3', '从 full 切回 standard 后本轮翻页应立即收紧');
      rig.gate.resolve(tightPageA.approvalId, 'reject');
      await assert.rejects(tightReadP, error => code(error) === 'approval_denied');

      // 轮次结束后原 window_once 会话授权必须已失效，不得残留。
      await rig.manager.settleTurn(turn1.sessionId, turn1.turnId);
      assert.equal(rig.manager.publicState(rig.session.id).binding, null);
      assert.equal((await rig.manager.view()).activeBindingCount, 0);
    }
  });

test('任务范围实际绑定与超范围集中追加确认：按已批准动作范围约束执行，缺口集中确认一次而非逐按钮弹窗',
  { timeout: 30000 }, async t => {
    const apps = sampleDesktop();
    apps[0].windows[0].elements.push(
      { path: [9], role: 'button', name: '切换页面', enabled: true, actions: ['press', 'click'] },
      { path: [10], role: 'button', name: '下一步', enabled: true, actions: ['press', 'click'] },
      { path: [11], role: 'button', name: '删除项目', enabled: true, actions: ['press', 'click'] },
      { path: [12], role: 'list', name: '分页列表', enabled: true, actions: ['scroll'] },
    );
    apps[0].windows[0].tables = {
      ...(apps[0].windows[0].tables ?? {}),
      '12': {
        headers: null, expectedTotal: null, endReached: null, pageSize: 2, overlap: 1,
        rows: ['一', '二', '三', '四'].map(value => ({ id: null, index: null, values: [value] })),
      },
    };

    // 1. 首次明确限定窄任务范围：['read', 'form_edit']；审批卡必须准确展示，且跨轮复用保持冻结。
    const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'full', bridge: { apps } });
    const turn1 = userScope(rig.session.id);
    const targetRef = await rig.listMainTarget(turn1);
    const bindP = rig.manager.observe(turn1, {
      targetRef,
      scope: {
        capabilities: ['read', 'act', 'paginate'],
        taskSummary: '仅修改标题并勾选自动保存',
        allowedActions: ['read', 'form_edit'],
      },
    });
    const firstApproval = await rig.nextApproval();
    assert.match(firstApproval.detail, /任务目标：仅修改标题并勾选自动保存/u);
    assert.match(firstApproval.detail, /允许动作范围：读取界面与文本表格；填写表单与切换选项。/u);
    assert.equal(firstApproval.detail.includes('本地保存当前内容'), false);
    assert.equal(firstApproval.detail.includes('常规点击与界面导航'), false);
    rig.gate.resolve(firstApproval.approvalId, 'allow_session');
    const obs1 = await bindP;
    assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.taskScope, {
      summary: '仅修改标题并勾选自动保存',
      allowedActions: ['read', 'form_edit'],
    });

    // 已批准范围内的 form_edit 动作：0 次额外弹窗。
    const formBatch = await rig.manager.act(turn1, {
      windowBindingId: obs1.windowBindingId,
      observationId: obs1.observationId,
      observeAfter: true,
      steps: [
        { actionId: 'fe-1', kind: 'click', elementId: obs1.elements.find(el => el.name === '自动保存').elementId, purpose: '勾选自动保存' },
        { actionId: 'fe-2', kind: 'set_value', elementId: obs1.elements.find(el => el.name === '标题').elementId, value: '窄范围标题', purpose: '修改标题' },
      ],
    });
    assert.equal(formBatch.receipts.length, 2);
    assert.equal(rig.approvals.length, 1);

    // 跨轮复用且不传新 scope：taskScope 必须保持冻结，不得静默扩权。
    await rig.manager.settleTurn(turn1.sessionId, turn1.turnId);
    const turn2 = userScope(rig.session.id);
    const obs2 = await rig.manager.observe(turn2, { windowBindingId: obs1.windowBindingId });
    assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.taskScope?.allowedActions, ['read', 'form_edit']);
    assert.equal(rig.approvals.length, 1);

    // 2. 微批同时触发 navigate 与 save 两个未批准类别：只弹 1 张集中追加确认卡！
    const expandBatchP = rig.manager.act(turn2, {
      windowBindingId: obs2.windowBindingId,
      observationId: obs2.observationId,
      observeAfter: true,
      steps: [
        { actionId: 'ex-nav', kind: 'click', elementId: obs2.elements.find(el => el.name === '切换页面').elementId, purpose: '切换页面' },
        { actionId: 'ex-save', kind: 'click', elementId: obs2.elements.find(el => el.name === '保存').elementId, purpose: '保存结果' },
      ],
    });
    const expandApproval = await rig.nextApproval();
    assert.equal(expandApproval.title, '允许追加本任务窗口的动作范围？');
    assert.equal(expandApproval.riskLevel, 'L2');
    assert.equal(expandApproval.allowSession, false);
    assert.match(expandApproval.detail, /常规点击与界面导航；本地保存当前内容/u);
    rig.gate.resolve(expandApproval.approvalId, 'allow_once');
    const afterExpand = await expandBatchP;
    assert.equal(afterExpand.receipts.length, 2);
    assert.equal(rig.approvals.length, 2, '同时缺失两个类别应只集中弹 1 次追加确认');
    assert.deepEqual(
      rig.manager.publicState(rig.session.id).binding?.taskScope?.allowedActions,
      ['read', 'form_edit', 'navigate', 'save'],
    );

    // 追加批准后，后续同类别常规按钮（「下一步」与再次「保存」）：0 次额外弹窗。
    const nextBtn = afterExpand.observation.elements.find(el => el.name === '下一步');
    const afterNext = await rig.manager.act(turn2, {
      windowBindingId: obs2.windowBindingId,
      observationId: afterExpand.observation.observationId,
      observeAfter: true,
      action: { actionId: 'after-ex-next', kind: 'click', elementId: nextBtn.elementId, purpose: '进入下一步' },
    });
    const saveAgain = afterNext.observation.elements.find(el => el.name === '保存');
    await rig.manager.act(turn2, {
      windowBindingId: obs2.windowBindingId,
      observationId: afterNext.observation.observationId,
      retry: true,
      action: { actionId: 'after-ex-save', kind: 'click', elementId: saveAgain.elementId, purpose: '再次保存' },
    });
    assert.equal(rig.approvals.length, 2, '已并入任务范围的常规动作后续不再逐按钮弹窗');

    // 未在 allowedActions 内的 paginate 首次翻页：集中追加 1 次 paginate，随后多页不再逐页弹窗。
    const obsPage = await rig.manager.observe(turn2, { windowBindingId: obs2.windowBindingId });
    const listEl = obsPage.elements.find(el => el.role === 'list' && el.name === '分页列表');
    const pageP = rig.manager.read(turn2, {
      windowBindingId: obsPage.windowBindingId, mode: 'list', elementId: listEl.elementId, allowPaginate: true,
    });
    const pageExpandA = await rig.nextApproval();
    assert.equal(pageExpandA.title, '允许追加本任务窗口的动作范围？');
    assert.match(pageExpandA.detail, /受控翻页读取/u);
    rig.gate.resolve(pageExpandA.approvalId, 'allow_once');
    const paged = await pageP;
    assert.ok(paged.pagesRead >= 2);
    assert.equal(rig.approvals.length, 3, '翻页仅集中追加 1 次确认，多页滚动不逐页弹窗');
    assert.deepEqual(
      rig.manager.publicState(rig.session.id).binding?.taskScope?.allowedActions,
      ['read', 'paginate', 'form_edit', 'navigate', 'save'],
    );

    // 高后果动作仍永不进入 taskScope，始终独立 L3 强确认且禁入微批。
    const obsHi = await rig.manager.observe(turn2, { windowBindingId: obs2.windowBindingId });
    const delBtn = obsHi.elements.find(el => el.name === '删除项目');
    const hiP = rig.manager.act(turn2, {
      windowBindingId: obsHi.windowBindingId,
      observationId: obsHi.observationId,
      action: { actionId: 'hi-del-task', kind: 'click', elementId: delBtn.elementId, purpose: '删除项目' },
    });
    const hiA = await rig.nextApproval();
    assert.equal(hiA.riskLevel, 'L3');
    assert.equal(hiA.title, '允许执行该电脑操作？');
    rig.gate.resolve(hiA.approvalId, 'allow_once');
    await hiP;
    assert.equal(
      rig.manager.publicState(rig.session.id).binding?.taskScope?.allowedActions.includes('high_impact'),
      false,
    );

    // 3. 拒绝集中追加确认：不派发动作且 taskScope 保持不变。
    const rejRig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'full', bridge: { apps } });
    const rejTurn = userScope(rejRig.session.id);
    const rejRef = await rejRig.listMainTarget(rejTurn);
    const rejBindP = rejRig.manager.observe(rejTurn, {
      targetRef: rejRef,
      scope: { capabilities: ['read', 'act'], taskSummary: '仅填表不保存', allowedActions: ['read', 'form_edit'] },
    });
    const rejBindA = await rejRig.nextApproval();
    rejRig.gate.resolve(rejBindA.approvalId, 'allow_once');
    const rejObs = await rejBindP;
    const rejSaveP = rejRig.manager.act(rejTurn, {
      windowBindingId: rejObs.windowBindingId,
      observationId: rejObs.observationId,
      action: { actionId: 'rej-save', kind: 'click', elementId: rejObs.elements.find(el => el.name === '保存').elementId, purpose: '尝试保存' },
    });
    const rejExpandA = await rejRig.nextApproval();
    assert.equal(rejExpandA.title, '允许追加本任务窗口的动作范围？');
    rejRig.gate.resolve(rejExpandA.approvalId, 'reject');
    await assert.rejects(rejSaveP, error => code(error) === 'approval_denied');
    assert.equal(rejRig.sim.requests.some(request => request.method === 'window/act'), false, '拒绝追加不得派发任何动作');
    assert.equal(rejRig.manager.publicState(rejRig.session.id).binding, null, '拒绝追加授权后当前窗口交互必须立即停止');
    await assert.rejects(
      rejRig.manager.observe(rejTurn, { windowBindingId: rejObs.windowBindingId }),
      error => code(error) === 'not_bound',
      '拒绝追加后不能通过重新观察继续使用旧绑定',
    );
  });

test('授权有效期收口：仅本次追加不延续到后续任务，换任务正确区分本轮授权与会话授权',
  { timeout: 30000 }, async t => {
    const apps = sampleDesktop();
    apps[0].windows[0].elements.push(
      { path: [9], role: 'list', name: '分页列表', enabled: true, actions: ['scroll'] },
    );
    apps[0].windows[0].tables = {
      ...(apps[0].windows[0].tables ?? {}),
      '9': {
        headers: null, expectedTotal: null, endReached: null, pageSize: 2, overlap: 1,
        rows: ['一', '二', '三'].map(value => ({ id: null, index: null, values: [value] })),
      },
    };

    // 场景 A：会话授权 + 仅本次集中追加 → 轮次结束后基线不污染，后续任务仍须重新确认追加。
    {
      const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'full', bridge: { apps } });
      const turn1 = userScope(rig.session.id);
      const ref1 = await rig.listMainTarget(turn1);
      const bindP = rig.manager.observe(turn1, {
        targetRef: ref1,
        scope: { capabilities: ['read', 'act'], taskSummary: '任务一：仅改标题', allowedActions: ['read', 'form_edit'] },
      });
      const a1 = await rig.nextApproval();
      rig.gate.resolve(a1.approvalId, 'allow_session');
      const obs1 = await bindP;

      const save1P = rig.manager.act(turn1, {
        windowBindingId: obs1.windowBindingId,
        observationId: obs1.observationId,
        observeAfter: true,
        action: { actionId: 't1-save-1', kind: 'click', elementId: obs1.elements.find(el => el.name === '保存').elementId, purpose: '临时保存一次' },
      });
      const expandA = await rig.nextApproval();
      assert.equal(expandA.title, '允许追加本任务窗口的动作范围？');
      assert.match(expandA.detail, /不自动延续到后续新任务/u);
      rig.gate.resolve(expandA.approvalId, 'allow_once');
      const afterSave1 = await save1P;

      // 同任务同轮再次保存：0 新增弹窗。
      await rig.manager.act(turn1, {
        windowBindingId: obs1.windowBindingId,
        observationId: afterSave1.observation.observationId,
        retry: true,
        action: { actionId: 't1-save-2', kind: 'click', elementId: afterSave1.observation.elements.find(el => el.name === '保存').elementId, purpose: '同任务再保存' },
      });
      assert.equal(rig.approvals.length, 2);

      // 轮次结束：会话基线不得包含仅本次追加的 save。
      await rig.manager.settleTurn(turn1.sessionId, turn1.turnId);
      assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.taskScope?.allowedActions, ['read', 'form_edit']);

      // 第 2 轮换新任务但仍在会话基线内：0 新增弹窗，且任务目标更新为任务二、allowedActions 保持基线。
      const turn2 = userScope(rig.session.id);
      const obs2 = await rig.manager.observe(turn2, {
        windowBindingId: obs1.windowBindingId,
        scope: { capabilities: ['read', 'act'], taskSummary: '任务二：修改并保存', allowedActions: ['read', 'form_edit'] },
      });
      assert.equal(rig.approvals.length, 2);
      assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.taskScope, {
        summary: '任务二：修改并保存',
        allowedActions: ['read', 'form_edit'],
      });
      const save2P = rig.manager.act(turn2, {
        windowBindingId: obs2.windowBindingId,
        observationId: obs2.observationId,
        retry: true,
        action: { actionId: 't2-save', kind: 'click', elementId: obs2.elements.find(el => el.name === '保存').elementId, purpose: '任务二保存' },
      });
      const expand2A = await rig.nextApproval();
      assert.equal(expand2A.title, '允许追加本任务窗口的动作范围？');
      assert.match(expand2A.detail, /本地保存当前内容/u);
      rig.gate.resolve(expand2A.approvalId, 'reject');
      await assert.rejects(save2P, error => code(error) === 'approval_denied');
    }

    // 场景 B：同轮内会话授权 + 仅本次集中追加 → 同轮换新任务自动剥离临时追加。
    {
      const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'full', bridge: { apps } });
      const turn = userScope(rig.session.id);
      const ref = await rig.listMainTarget(turn);
      const bindP = rig.manager.observe(turn, {
        targetRef: ref,
        scope: { capabilities: ['read', 'act'], taskSummary: '同轮第一个任务', allowedActions: ['read', 'form_edit'] },
      });
      const a1 = await rig.nextApproval();
      rig.gate.resolve(a1.approvalId, 'allow_session');
      const obs1 = await bindP;

      const saveP = rig.manager.act(turn, {
        windowBindingId: obs1.windowBindingId,
        observationId: obs1.observationId,
        action: { actionId: 'same-turn-save-1', kind: 'click', elementId: obs1.elements.find(el => el.name === '保存').elementId, purpose: '第一任务保存' },
      });
      const expandA = await rig.nextApproval();
      rig.gate.resolve(expandA.approvalId, 'allow_once');
      await saveP;

      // 同轮内仅模型改写任务描述（范围未变）：0 新增弹窗；宿主任务目的与已批准的临时追加均不被覆盖或降权。
      const obsNextTask = await rig.manager.observe(turn, {
        windowBindingId: obs1.windowBindingId,
        scope: { capabilities: ['read', 'act'], taskSummary: '同轮第二个任务', allowedActions: ['read', 'form_edit'] },
      });
      assert.equal(rig.approvals.length, 2, '同轮描述变化未超出已批准范围，不应增加弹窗');
      assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.taskScope, {
        summary: '同轮第一个任务',
        allowedActions: ['read', 'form_edit', 'save'],
      });
      const saveNext = await rig.manager.act(turn, {
        windowBindingId: obsNextTask.windowBindingId,
        observationId: obsNextTask.observationId,
        retry: true,
        action: { actionId: 'same-turn-save-2', kind: 'click', elementId: obsNextTask.elements.find(el => el.name === '保存').elementId, purpose: '第二任务保存' },
      });
      assert.equal(saveNext.receipts.length, 1);
      assert.equal(rig.approvals.length, 2, '已批准的临时追加在同轮继续有效，不因描述文案变化丢失或重新审批');
    }

    // 场景 C：仅本轮授权（allow_once）→ 同轮仅描述变化仍复用宿主稳定任务授权，不降权、不重复审批。
    {
      const rig = await createDesktopRig(t, { config: { stage: 'm3' }, permissionMode: 'full', bridge: { apps } });
      const turn = userScope(rig.session.id);
      const ref = await rig.listMainTarget(turn);
      const bindP = rig.manager.observe(turn, {
        targetRef: ref,
        scope: { capabilities: ['read', 'act'], taskSummary: '仅本次任务A', allowedActions: ['read', 'form_edit'] },
      });
      const a1 = await rig.nextApproval();
      rig.gate.resolve(a1.approvalId, 'allow_once');
      const obsA = await bindP;
      const taskIdBefore = rig.manager.publicState(rig.session.id).binding?.taskId;
      assert.ok(taskIdBefore);

      // 同任务内修改标题与勾选：0 额外弹窗。
      await rig.manager.act(turn, {
        windowBindingId: obsA.windowBindingId,
        observationId: obsA.observationId,
        steps: [
          { actionId: 'ta-1', kind: 'click', elementId: obsA.elements.find(el => el.name === '自动保存').elementId, purpose: '勾选自动保存' },
          { actionId: 'ta-2', kind: 'set_value', elementId: obsA.elements.find(el => el.name === '标题').elementId, value: '任务A标题', purpose: '修改标题' },
        ],
      });
      assert.equal(rig.approvals.length, 1);

      // 同轮仅描述文案变为任务B：范围未变化 → 复用同一宿主任务授权与 taskId，不覆盖已批准任务目的。
      const obsB = await rig.manager.observe(turn, {
        windowBindingId: obsA.windowBindingId,
        scope: { capabilities: ['read', 'act'], taskSummary: '仅本次任务B', allowedActions: ['read', 'form_edit'] },
      });
      assert.equal(obsB.windowBindingId, obsA.windowBindingId);
      assert.equal(rig.approvals.length, 1, '同轮描述变化未超出已批准范围，不应重新弹授权');
      const stateAfter = rig.manager.publicState(rig.session.id).binding;
      assert.equal(stateAfter?.taskId, taskIdBefore, '宿主任务标识必须稳定，不随模型描述文案变化');
      assert.equal(stateAfter?.taskScope?.summary, '仅本次任务A', '已批准任务目的不得被后续描述覆盖');
      assert.deepEqual(stateAfter?.capabilities.sort(), ['act', 'read'], '临时只读/描述变化不得降级已批准读写权限');

      // 同轮真正申请新能力（vision）仍必须重新确认，且审批卡必须明确说明是在现有范围上扩大。
      const widenP = rig.manager.observe(turn, {
        windowBindingId: obsA.windowBindingId,
        scope: { capabilities: ['read', 'act', 'vision'] },
      });
      const widenA = await rig.nextApproval();
      assert.equal(widenA.title, '允许扩大该窗口授权范围（一次确认本任务授权）？');
      assert.match(widenA.detail, /当前已批准范围：/u);
      assert.match(widenA.detail, /本次新增能力：/u);
      rig.gate.resolve(widenA.approvalId, 'allow_once');
      const widened = await widenP;
      assert.equal(widened.windowBindingId, obsA.windowBindingId);
      assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.capabilities.sort(), ['act', 'read', 'vision']);
      assert.equal(rig.approvals.length, 2);
    }

    // 场景 D：会话授权 + 扩权卡选 allow_once → 轮次结束后保留原会话基线、不延续临时扩权。
    {
      const rig = await createDesktopRig(t, { config: { stage: 'm2' }, permissionMode: 'full', bridge: { apps } });
      const turn1 = userScope(rig.session.id);
      const ref1 = await rig.listMainTarget(turn1);
      const bind1P = rig.manager.observe(turn1, {
        targetRef: ref1,
        scope: { capabilities: ['read', 'act'], taskSummary: '基础表单任务', allowedActions: ['read', 'form_edit'] },
      });
      const a1 = await rig.nextApproval();
      rig.gate.resolve(a1.approvalId, 'allow_session');
      const obs1 = await bind1P;
      await rig.manager.settleTurn(turn1.sessionId, turn1.turnId);

      // 第 2 轮申请扩大到 paginate，用户选 allow_once（仅本轮有效）。
      const turn2 = userScope(rig.session.id);
      const widenP = rig.manager.observe(turn2, {
        windowBindingId: obs1.windowBindingId,
        scope: { capabilities: ['read', 'act', 'paginate'], taskSummary: '临时翻页任务', allowedActions: ['paginate'] },
      });
      const a2 = await rig.nextApproval();
      assert.equal(a2.title, '允许扩大该窗口授权范围（一次确认本任务授权）？');
      rig.gate.resolve(a2.approvalId, 'allow_once');
      const obs2 = await widenP;
      assert.equal(obs2.windowBindingId, obs1.windowBindingId);
      assert.equal(rig.manager.publicState(rig.session.id).binding?.capabilities.includes('paginate'), true);

      // 第 2 轮结束：临时扩权不延续，原始会话基线仍保留可用。
      await rig.manager.settleTurn(turn2.sessionId, turn2.turnId);
      assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.capabilities, ['read', 'act']);
      assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.taskScope?.allowedActions, ['read', 'form_edit']);

      const turn3 = userScope(rig.session.id);
      const obs3 = await rig.manager.observe(turn3, {
        windowBindingId: obs1.windowBindingId,
        scope: { capabilities: ['read', 'act'], taskSummary: '回到基线任务', allowedActions: ['read', 'form_edit'] },
      });
      assert.equal(rig.approvals.length, 2, '第 3 轮回到原始会话基线不应再弹窗');
      const listEl = obs3.elements.find(el => el.role === 'list' && el.name === '分页列表');
      await assert.rejects(
        rig.manager.read(turn3, { windowBindingId: obs3.windowBindingId, mode: 'list', elementId: listEl.elementId, allowPaginate: true }),
        error => code(error) === 'pagination_not_allowed',
      );
    }
  });

test('macOS 枚举被拒时指出辅助功能，保留权限错误类型，不要求录屏或换词重试', async t => {
  const rig = await createDesktopRig(t, { bridge: { respond(method) {
    if (method === DESKTOP_RPC_METHODS.listTargets) throw Object.assign(new Error(), { rpcCode: 4003 });
  } } });
  const start = rig.bridge.start.bind(rig.bridge);
  rig.bridge.start = async signal => ({ ...await start(signal), platform: 'darwin' });
  await assert.rejects(rig.manager.listTargets(userScope(rig.session.id)), {
    desktopCode: 'permission_missing', message: /辅助功能.*无需录屏.*不要换关键词/u,
  });
});

test('人工接管等待与工具执行分开计量，取消交还也正确结算', async t => {
  const rig = await createDesktopRig(t);
  const setupScope = userScope(rig.session.id);
  const { observation } = await rig.bind(setupScope);
  let now = 1_000;
  const meter = new TurnDiagnosticsMeter('standard', undefined, now, () => now);
  const tool = meter.beginTool('desktop_request_handoff');
  let handoffStarted = false;
  const startHandoffWait = tool.onHandoff;
  tool.onHandoff = () => {
    handoffStarted = true;
    return startHandoffWait();
  };
  const scope = { ...setupScope, timing: tool };
  const pending = rig.manager.requestHandoff(scope, { windowBindingId: observation.windowBindingId, reason: '请人工检查' });
  for (let i = 0; i < 100 && (!rig.manager.publicState(rig.session.id).handoffRequired || !handoffStarted); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(rig.manager.publicState(rig.session.id).handoffRequired, true);
  assert.equal(handoffStarted, true);
  now += 120;
  rig.manager.resolveHandoff(rig.session.id, 'cancel');
  await assert.rejects(pending, error => code(error) === 'cancelled');
  now += 15;
  tool.finish(false);
  const summary = meter.snapshot({ progressInterventions: 0, lastContextTokens: 0 });
  assert.equal(summary.toolCalls, 1);
  assert.equal(summary.toolFailures, 1);
  assert.equal(summary.approvals, 0);
  assert.equal(summary.handoffMs, 120, '人工接管等待应单独累计');
  assert.equal(summary.toolDurationMs, 15, '工具执行耗时不能包含人工接管等待');
  assert.equal(summary.totalElapsedMs, 135);
});

test('统一自适应调度：默认支持 delta/分页/8 步微批与自动附带最新观察，重传 targetRef 不重复弹窗', { timeout: 30000 }, async t => {
  const apps = sampleDesktop();
  apps[0].windows[0].elements.push(
    { path: [9], role: 'text_field', name: '字段A', value: '', enabled: true, actions: ['set_value'] },
    { path: [10], role: 'text_field', name: '字段B', value: '', enabled: true, actions: ['set_value'] },
    { path: [11], role: 'text_field', name: '字段C', value: '', enabled: true, actions: ['set_value'] },
    { path: [12], role: 'text_field', name: '字段D', value: '', enabled: true, actions: ['set_value'] },
    { path: [13], role: 'text_field', name: '字段E', value: '', enabled: true, actions: ['set_value'] },
    { path: [14], role: 'text_field', name: '字段F', value: '', enabled: true, actions: ['set_value'] },
  );
  const rig = await createDesktopRig(t, { permissionMode: 'full', bridge: { apps } });
  assert.equal(rig.manager.isAdaptive(), true);
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  const bindP = rig.manager.observe(scope, {
    targetRef,
    scope: { capabilities: ['read', 'act', 'paginate'], taskSummary: '批量填写 6 个表单字段' },
  });
  const approval = await rig.nextApproval();
  assert.match(approval.detail, /目标应用：/u);
  assert.match(approval.detail, /任务目的：/u);
  assert.match(approval.detail, /预期操作范围：/u);
  assert.match(approval.detail, /数据去向：/u);
  rig.gate.resolve(approval.approvalId, 'allow_once');
  const obs1 = await bindP;

  // 同轮重复传相同 targetRef 应直接复用授权，不弹第二张确认卡。
  const obsAgain = await rig.manager.observe(scope, { targetRef, mode: 'delta', baseObservationId: obs1.observationId });
  assert.equal(rig.approvals.length, 1);
  assert.equal(obsAgain.windowBindingId, obs1.windowBindingId);

  // 单轮微批填写 6 个字段（> 原上限 4），且不传 observeAfter 也默认附带最新观察。
  const batch = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: obsAgain.observationId,
    steps: ['字段A', '字段B', '字段C', '字段D', '字段E', '字段F'].map((name, idx) => ({
      actionId: `fill-${idx}`,
      kind: 'set_value',
      elementId: obs1.elements.find(el => el.name === name).elementId,
      value: `值${idx}`,
      purpose: `填写${name}`,
    })),
  });
  assert.equal(batch.receipts.length, 6);
  assert.equal(batch.receipts.every(r => r.state === 'verified'), true);
  assert.ok(batch.observation, '自适应模式下 act 默认附带最新观察');

  // observeAfter: false 可显式关闭附带观察。
  const titleEl = batch.observation.elements.find(el => el.name === '标题');
  const noObs = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: batch.observation.observationId,
    observeAfter: false,
    action: { actionId: 'no-obs', kind: 'set_value', elementId: titleEl.elementId, value: '无自动观察', purpose: '改标题' },
  });
  assert.equal(noObs.observation, undefined);

  // wait 命中时直接附带 observation，避免 wait -> observe 往返。
  const freshObs = await rig.manager.observe(scope, { windowBindingId: obs1.windowBindingId, includeValues: true });
  const waited = await rig.manager.wait(scope, {
    windowBindingId: freshObs.windowBindingId,
    observationId: freshObs.observationId,
    condition: { elementId: freshObs.elements.find(el => el.name === '标题').elementId, valueEquals: '无自动观察', timeoutMs: 1000 },
  });
  assert.equal(waited.matched, true);
  assert.ok(waited.observation?.observationId, 'desktop_wait 命中应直接附带最新 observation');
});

test('缺权限本轮只提醒一次，权限恢复后自动清除限制', { timeout: 20000 }, async t => {
  let accGranted = false;
  const rig = await createDesktopRig(t, {
    bridge: {
      permissions: { accessibility: false },
      respond(method) {
        if (method === DESKTOP_RPC_METHODS.permissions) {
          return { accessibility: accGranted, screenRecording: false, inputObservation: false };
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  await assert.rejects(
    rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read'] } }),
    error => code(error) === 'permission_missing' && !/已在本轮提醒过一次/u.test(error.message),
  );
  const updatesAfterFirst = rig.published.filter(item => item.type === 'desktop_state_updated' && item.data.blockingReason === 'permission_missing').length;
  assert.equal(updatesAfterFirst, 1);

  // 同轮第二次再调用：不再刷屏发状态事件，只提示已提醒等待决定。
  await assert.rejects(
    rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read'] } }),
    error => code(error) === 'permission_missing' && /已在本轮提醒过一次/u.test(error.message),
  );
  const updatesAfterSecond = rig.published.filter(item => item.type === 'desktop_state_updated' && item.data.blockingReason === 'permission_missing').length;
  assert.equal(updatesAfterSecond, 1, '同轮缺权限只提醒一次');

  // 恢复权限并刷新。
  accGranted = true;
  await rig.manager.refreshPermissions({ sessionId: rig.session.id });
  assert.equal(rig.manager.publicState(rig.session.id).missingPermission, null);
});

test('防盲点坐标硬门禁：语义能力充足且命中可用语义控件时拒绝 click_point', { timeout: 20000 }, async t => {
  const apps = sampleDesktop();
  apps[0].windows[0].elements[0].box = { x: 10, y: 10, width: 80, height: 30 };
  const rig = await createDesktopRig(t, {
    config: { sessionImageProjection: true },
    bridge: {
      apps,
      capabilities: { inputGuard: true, modes: ['background', 'drive'], vision: true },
      permissions: { accessibility: true, screenRecording: true, inputObservation: true },
    },
  });
  const scope = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(scope);
  const bindP = rig.manager.observe(scope, {
    targetRef,
    scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate'] },
  });
  const approval = await rig.nextApproval();
  rig.gate.resolve(approval.approvalId, 'allow_once');
  const obs = await bindP;

  // 落在非敏感语义控件框内 -> 拒绝盲点坐标。
  await assert.rejects(
    rig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: obs.observationId,
      action: { actionId: 'blind-on-semantic', kind: 'click_point', point: { x: 20, y: 20 }, purpose: '尝试盲点' },
    }),
    error => code(error) === 'action_blocked',
  );
  // 语义能力充足且无语义不足依据 -> 拒绝盲点空白坐标。
  await assert.rejects(
    rig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: obs.observationId,
      action: { actionId: 'blind-normal', kind: 'click_point', point: { x: 200, y: 200 }, purpose: '盲点空白处' },
    }),
    error => code(error) === 'action_blocked' && /语义能力充足/u.test(error.message),
  );
});

test('截图目的地未经授权时独立确认：拒绝后不发图且仍可继续语义操作', { timeout: 20000 }, async t => {
  const pngBytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const rig = await createDesktopRig(t, {
    config: { sessionImageProjection: false, externalImageProjection: false, visionServiceAllowed: false },
    bridge: {
      capabilities: { inputGuard: false, modes: ['background'], vision: true },
      permissions: { accessibility: true, screenRecording: true, inputObservation: false },
      respond(method) {
        if (method === 'window/capture') {
          return {
            mimeType: 'image/png', width: 100, height: 60, bytes: pngBytes, frameRevision: 1,
            windowWidth: 100, windowHeight: 60, scale: 1, roi: { x: 0, y: 0, width: 100, height: 60 },
          };
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope, ['read', 'act', 'vision']);
  const shotP = rig.manager.screenshot(scope, { windowBindingId: observation.windowBindingId });
  const destApproval = await rig.nextApproval();
  assert.equal(destApproval.title, '允许将窗口截图发送到以下服务？');
  assert.equal(destApproval.allowSession, false);
  rig.gate.resolve(destApproval.approvalId, 'reject');
  await assert.rejects(shotP, error => code(error) === 'vision_unavailable' && /已拒绝/u.test(error.message));
  assert.equal(rig.sim.captures.count, 0, '拒绝目的地后不应触发截图采集');
  assert.equal(rig.store.computerUseConfig().sessionImageProjection, false, '不修改全局隐私设置');

  // 仍可继续不依赖视觉的语义观察。
  const obs2 = await rig.manager.observe(scope, { windowBindingId: observation.windowBindingId });
  assert.ok(obs2.observationId);
});

test('跨页读取遇到 window/scroll 返回 RPC 4004（scroll_unavailable）时保留已读行并标注 pagination_unavailable', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    bridge: {
      respond(method) {
        if (method === 'window/read') {
          return {
            capturedAt: new Date().toISOString(),
            dataVersion: null,
            headers: ['编号', '金额'],
            rows: [
              { id: 'row-1', index: 0, values: ['001', '10.00'] },
              { id: 'row-2', index: 1, values: ['002', '20.00'] },
            ],
            visibleRange: null,
            expectedTotal: 10,
            endReached: null,
            pageKey: 'p1',
            completeness: 'unknown',
            truncatedReason: null,
            redactions: [],
          };
        }
        if (method === 'window/scroll') {
          throw Object.assign(new Error('scroll_unavailable'), { rpcCode: 4004, written: true });
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read', 'paginate']);
  const result = await rig.manager.read(scope, { windowBindingId, mode: 'table', allowPaginate: true });
  assert.equal(result.rowsTotal, 2, '应保留首屏已读行');
  assert.deepEqual(result.rows, [['001', '10.00'], ['002', '20.00']]);
  assert.equal(result.completeness, 'partial');
  assert.equal(result.truncatedReason, 'pagination_unavailable');
});

test('视觉授权边界：更换覆盖模型自动重置授权，辅助模型与新服务绝不继承旧授权', { timeout: 20000 }, async t => {
  const pngBytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  let activeSource = 'utility';
  let activeProviderId = 'prov-utility';
  let activeProviderName = '辅助厂商';
  let activeModelId = 'utility-vision';
  const fakeModel = {
    specificationVersion: 'v2',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: '[]' }],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      warnings: [],
    }),
    doStream: async () => { throw new Error('unused'); },
  };
  const rig = await createDesktopRig(t, {
    config: { sessionImageProjection: false, externalImageProjection: false, visionServiceAllowed: false },
    manager: {
      vision: () => ({
        model: fakeModel,
        providerId: activeProviderId,
        providerName: activeProviderName,
        modelId: activeModelId,
        source: activeSource,
      }),
      visionStatus: () => ({
        available: true,
        source: activeSource,
        support: 'supported',
        locateModel: { providerId: activeProviderId, providerName: activeProviderName, modelId: activeModelId },
        sessionModel: null,
        utilityModel: null,
        requiresDestinationConfirm: activeSource === 'utility',
        summary: `${activeModelId} · ${activeProviderName}`,
      }),
    },
    bridge: {
      capabilities: { inputGuard: false, modes: ['background'], vision: true },
      permissions: { accessibility: true, screenRecording: true, inputObservation: false },
      respond(method) {
        if (method === 'window/capture') {
          return {
            mimeType: 'image/png', width: 100, height: 60, bytes: pngBytes, frameRevision: 1,
            windowWidth: 100, windowHeight: 60, scale: 1, roi: { x: 0, y: 0, width: 100, height: 60 },
          };
        }
        return undefined;
      },
    },
  });

  // 1) 在 store 中创建两个供应商模型，验证更换或清空覆盖模型时 visionServiceAllowed 自动重置为 false。
  const cipher = { encrypt: value => value, decrypt: value => value };
  const pA = rig.store.saveProvider({ name: '服务A', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', models: ['vision-a'] }, cipher);
  const pB = rig.store.saveProvider({ name: '服务B', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', models: ['vision-b'] }, cipher);
  const grantedA = rig.store.patchComputerUseConfig({
    visionModel: { providerId: pA.id, modelId: 'vision-a' },
    visionServiceAllowed: true,
  });
  assert.equal(grantedA.visionServiceAllowed, true);
  const switchedB = rig.store.patchComputerUseConfig({
    visionModel: { providerId: pB.id, modelId: 'vision-b' },
  });
  assert.equal(switchedB.visionServiceAllowed, false, '更换覆盖模型必须重置视觉定位服务授权');
  rig.store.patchComputerUseConfig({ visionServiceAllowed: true });
  const cleared = rig.store.patchComputerUseConfig({ visionModel: null });
  assert.equal(cleared.visionServiceAllowed, false, '清空为自动模式必须重置视觉定位服务授权');

  // 2) 即使覆盖服务 A 已预授权，当实际解析到辅助模型服务 B 时也绝不继承旧授权，必须弹出强确认。
  rig.store.patchComputerUseConfig({ visionModel: { providerId: pA.id, modelId: 'vision-a' }, visionServiceAllowed: true });
  activeSource = 'utility';
  activeProviderId = pB.id;
  activeProviderName = '服务B';
  activeModelId = 'vision-b';
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope, ['read', 'act', 'vision']);
  const shotP = rig.manager.screenshot(scope, { windowBindingId: observation.windowBindingId });
  const shotApproval = await rig.nextApproval();
  assert.match(shotApproval.commandOrPath, /当前会话模型/u);
  rig.gate.resolve(shotApproval.approvalId, 'allow_once');
  const shot = await shotP;

  assert.equal(rig.manager.canProjectFrame(scope, shot.screenshotId, 'vision'), false, '辅助模型绝不能继承对覆盖服务 A 的授权');
  const locateUtilityP = rig.manager.locate(scope, { windowBindingId: observation.windowBindingId, screenshotId: shot.screenshotId, description: '按钮' });
  const utilApproval = await rig.nextApproval();
  assert.match(utilApproval.commandOrPath, /辅助视觉模型（vision-b · 服务B）/u, '授权卡片必须展示实际接收服务且模型名在前');
  assert.equal(utilApproval.allowSession, false);
  rig.gate.resolve(utilApproval.approvalId, 'reject');
  await assert.rejects(locateUtilityP, error => code(error) === 'vision_unavailable');

  // 3) 新一轮明确批准服务 B 后，切换实际服务为服务 C 仍必须重新确认，不能复用旧批准。
  await rig.manager.settleTurn(scope.sessionId, scope.turnId);
  const scope2 = userScope(rig.session.id);
  const { observation: obs2 } = await rig.bind(scope2, ['read', 'act', 'vision']);
  const shot2P = rig.manager.screenshot(scope2, { windowBindingId: obs2.windowBindingId });
  const shot2Approval = await rig.nextApproval();
  rig.gate.resolve(shot2Approval.approvalId, 'allow_once');
  const shot2 = await shot2P;

  const locateUtilityAllowP = rig.manager.locate(scope2, { windowBindingId: obs2.windowBindingId, screenshotId: shot2.screenshotId, description: '另一控件' });
  const utilApproval2 = await rig.nextApproval();
  assert.match(utilApproval2.commandOrPath, /vision-b · 服务B/u);
  rig.gate.resolve(utilApproval2.approvalId, 'allow_once');
  await locateUtilityAllowP;
  assert.equal(rig.manager.canProjectFrame(scope2, shot2.screenshotId, 'vision'), true);

  activeProviderId = 'prov-c';
  activeProviderName = '服务C';
  activeModelId = 'vision-c';
  assert.equal(rig.manager.canProjectFrame(scope2, shot2.screenshotId, 'vision'), false, '切换到未批准的服务 C 必须立即拒绝投影');
  const locateCP = rig.manager.locate(scope2, { windowBindingId: obs2.windowBindingId, screenshotId: shot2.screenshotId, description: '控件C' });
  const approvalC = await rig.nextApproval();
  assert.match(approvalC.commandOrPath, /vision-c · 服务C/u);
  rig.gate.resolve(approvalC.approvalId, 'reject');
  await assert.rejects(locateCP, error => code(error) === 'vision_unavailable');
});

test('会话模型临时授权绑定精确模型：切换会话模型后必须重新确认', { timeout: 20000 }, async t => {
  const pngBytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  let currentSessionModel = { providerId: 'prov-1', providerName: '厂商一', modelId: 'model-a', support: 'supported' };
  const rig = await createDesktopRig(t, {
    config: { sessionImageProjection: false, externalImageProjection: false, visionServiceAllowed: false },
    manager: {
      visionStatus: () => ({
        available: true,
        source: 'session',
        support: 'supported',
        locateModel: { providerId: currentSessionModel.providerId, providerName: currentSessionModel.providerName, modelId: currentSessionModel.modelId },
        sessionModel: currentSessionModel,
        utilityModel: null,
        requiresDestinationConfirm: true,
        summary: `${currentSessionModel.modelId} · ${currentSessionModel.providerName}`,
      }),
    },
    bridge: {
      capabilities: { inputGuard: false, modes: ['background'], vision: true },
      permissions: { accessibility: true, screenRecording: true, inputObservation: false },
      respond(method) {
        if (method === 'window/capture') {
          return {
            mimeType: 'image/png', width: 100, height: 60, bytes: pngBytes, frameRevision: 1,
            windowWidth: 100, windowHeight: 60, scale: 1, roi: { x: 0, y: 0, width: 100, height: 60 },
          };
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const { observation } = await rig.bind(scope, ['read', 'act', 'vision']);
  const shot1P = rig.manager.screenshot(scope, { windowBindingId: observation.windowBindingId });
  const app1 = await rig.nextApproval();
  assert.match(app1.commandOrPath, /model-a · 厂商一/u);
  rig.gate.resolve(app1.approvalId, 'allow_once');
  const shot1 = await shot1P;
  assert.equal(rig.manager.canProjectFrame(scope, shot1.screenshotId, 'session'), true);

  currentSessionModel = { providerId: 'prov-2', providerName: '厂商二', modelId: 'model-b', support: 'supported' };
  assert.equal(rig.manager.canProjectFrame(scope, shot1.screenshotId, 'session'), false, '切换会话模型后不得沿用旧模型临时授权');
  const shot2P = rig.manager.screenshot(scope, { windowBindingId: observation.windowBindingId });
  const app2 = await rig.nextApproval();
  assert.match(app2.commandOrPath, /model-b · 厂商二/u);
  rig.gate.resolve(app2.approvalId, 'reject');
  await assert.rejects(shot2P, error => code(error) === 'vision_unavailable');
});

test('已授权浏览器窗口：地址栏语义 submit 导航与常规链接免切 drive/免 L3，高后果与下载链接仍强制 L3', { timeout: 20000 }, async t => {
  let title = 'Edge 首页 - Microsoft Edge';
  const apps = [{
    pid: 5100,
    processStartTime: 1000,
    appId: 'msedge.exe',
    appName: 'Microsoft Edge',
    windows: [{
      nativeWindowId: 'edge-1',
      windowEpoch: 1,
      title,
      onScreen: true,
      elements: [
        { path: [1], role: 'combobox', name: '地址和搜索栏', value: 'https://home.test/', enabled: true, actions: ['set_value', 'focus'] },
        { path: [2], role: 'link', name: '季度销售报表', enabled: true, actions: ['click'] },
        { path: [3], role: 'link', name: '下载导出表格', enabled: true, actions: ['click'] },
        { path: [4], role: 'button', name: '删除记录', enabled: true, actions: ['click'] },
      ],
    }],
  }];
  let receivedSubmit = false;
  const rig = await createDesktopRig(t, {
    config: { stage: 'm3' },
    permissionMode: 'full',
    bridge: {
      apps,
      respond(method, params) {
        if (method === DESKTOP_RPC_METHODS.verifyWindow) {
          return {
            ok: true,
            window: {
              pid: 5100, processStartTime: 1000, appId: 'msedge.exe',
              nativeWindowId: 'edge-1', windowEpoch: 1, title, appName: 'Microsoft Edge',
            },
          };
        }
        if (method === DESKTOP_RPC_METHODS.act && params?.action?.kind === 'set_value' && params?.action?.submit === true) {
          receivedSubmit = true;
          title = '报表中心 - Microsoft Edge';
          return { state: 'verified' };
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const targetRef = (await rig.manager.listTargets(scope, { query: 'Edge' })).targets[0].windows[0].targetRef;
  const bindP = rig.manager.observe(scope, {
    targetRef,
    scope: { capabilities: ['read', 'act'], taskSummary: '在 Edge 导航查看报表', allowedActions: ['read', 'form_edit', 'navigate'] },
  });
  const bindA = await rig.nextApproval();
  rig.gate.resolve(bindA.approvalId, 'allow_session');
  const obs1 = await bindP;

  // 1. 地址栏 set_value + submit: true 在 background 模式下直接免 L3 完成并同步新窗口标题
  const addrBar = obs1.elements.find(el => el.name === '地址和搜索栏');
  const navRes = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: obs1.observationId,
    observeAfter: true,
    action: { actionId: 'addr-nav', kind: 'set_value', elementId: addrBar.elementId, value: 'https://reports.test/', submit: true, purpose: '输入地址并导航' },
  });
  assert.equal(receivedSubmit, true, '必须向 helper 透传 submit: true');
  assert.equal(navRes.receipts[0].state, 'verified');
  assert.equal(navRes.title, '报表中心 - Microsoft Edge', '应同步页面跳转后的窗口标题');
  assert.equal(rig.approvals.length, 1, '已授权浏览器地址栏语义导航不应弹额外 L3 确认');

  // 2. 常规站内链接免 L3
  const normalLink = navRes.observation.elements.find(el => el.name === '季度销售报表');
  const linkRes = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: navRes.observation.observationId,
    observeAfter: true,
    action: { actionId: 'open-report', kind: 'click', elementId: normalLink.elementId, purpose: '打开季度销售报表' },
  });
  assert.equal(linkRes.receipts[0].state, 'dispatched');
  assert.equal(rig.approvals.length, 1, '已授权浏览器窗口常规链接不应弹额外 L3 确认');

  // 3. 下载类链接与删除按钮仍强制 L3 并明确说明原因
  const dlLink = linkRes.observation.elements.find(el => el.name === '下载导出表格');
  const dlP = rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: linkRes.observation.observationId,
    action: { actionId: 'dl-link', kind: 'click', elementId: dlLink.elementId, purpose: '下载导出表格' },
  });
  const dlApproval = await rig.nextApproval();
  assert.equal(dlApproval.riskLevel, 'L3');
  assert.match(dlApproval.detail, /需要确认的原因：/u);
  assert.match(dlApproval.guardrailReason, /下载|高后果/u);
  rig.gate.resolve(dlApproval.approvalId, 'reject');
  await assert.rejects(dlP, error => code(error) === 'approval_denied');

  const freshBeforeDel = await rig.manager.observe(scope, { windowBindingId: obs1.windowBindingId });
  const delBtn = freshBeforeDel.elements.find(el => el.name === '删除记录');
  const delP = rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: freshBeforeDel.observationId,
    action: { actionId: 'del-btn', kind: 'click', elementId: delBtn.elementId, purpose: '删除记录' },
  });
  const delApproval = await rig.nextApproval();
  assert.equal(delApproval.riskLevel, 'L3');
  assert.match(delApproval.detail, /需要确认的原因：/u);
  rig.gate.resolve(delApproval.approvalId, 'reject');
  await assert.rejects(delP, error => code(error) === 'approval_denied');
});

test('页面重绘控件路径偏移：同窗口安全重定位免报 target_changed；无法唯一重定位归一化为 stale_observation', { timeout: 20000 }, async t => {
  let shifted = false;
  let duplicate = false;
  const baseElements = () => {
    if (!shifted) {
      return [
        { path: [1], role: 'button', name: '筛选华东区', enabled: true, actions: ['click'] },
      ];
    }
    if (duplicate) {
      return [
        { path: [1], role: 'static_text', name: '提示', enabled: true, actions: [] },
        { path: [2], role: 'button', name: '筛选华东区', enabled: true, actions: ['click'] },
        { path: [3], role: 'button', name: '筛选华东区', enabled: true, actions: ['click'] },
      ];
    }
    return [
      { path: [1], role: 'static_text', name: '提示', enabled: true, actions: [] },
      { path: [2], role: 'button', name: '筛选华东区', enabled: true, actions: ['click'] },
    ];
  };
  const apps = [{
    pid: 5200,
    processStartTime: 1000,
    appId: 'msedge.exe',
    appName: 'Microsoft Edge',
    windows: [{ nativeWindowId: 'edge-2', windowEpoch: 1, title: '看板 - Edge', onScreen: true, elements: baseElements() }],
  }];
  let sentPath = null;
  const rig = await createDesktopRig(t, {
    config: { stage: 'm3' },
    permissionMode: 'full',
    bridge: {
      apps,
      respond(method, params) {
        if (method === DESKTOP_RPC_METHODS.observe) {
          const focus = params?.focus;
          const all = baseElements();
          const elements = focus
            ? all.filter(item => item.path.join('/') === focus.path.join('/'))
            : all;
          return {
            capturedAt: new Date().toISOString(),
            dataVersion: null,
            completeness: 'complete',
            truncatedReason: null,
            redactions: [],
            elements,
            window: {
              pid: 5200, processStartTime: 1000, appId: 'msedge.exe',
              nativeWindowId: 'edge-2', windowEpoch: 1, title: '看板 - Edge', appName: 'Microsoft Edge',
            },
          };
        }
        if (method === DESKTOP_RPC_METHODS.act) {
          sentPath = params?.element?.path;
          return { state: 'verified' };
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const ref = (await rig.manager.listTargets(scope, { query: 'Edge' })).targets[0].windows[0].targetRef;
  const bindP = rig.manager.observe(scope, { targetRef: ref, scope: { capabilities: ['read', 'act'] } });
  rig.gate.resolve((await rig.nextApproval()).approvalId, 'allow_session');
  const obs1 = await bindP;

  // 1. 控件从 [1] 移至 [2]（唯一匹配）：自动重定位并成功派发到 [2]
  shifted = true;
  const btn = obs1.elements.find(el => el.name === '筛选华东区');
  const res1 = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: obs1.observationId,
    observeAfter: true,
    action: { actionId: 'filter-1', kind: 'click', elementId: btn.elementId, purpose: '筛选华东区' },
  });
  assert.equal(res1.receipts[0].state, 'verified');
  assert.deepEqual(sentPath, [2], '应自动重定位至新路径 [2]');

  // 2. 控件出现多个同名歧义且旧路径不再匹配：不猜测、不误报 target_changed，返回 stale_observation 且保留绑定
  shifted = false;
  const obs2 = await rig.manager.observe(scope, { windowBindingId: obs1.windowBindingId });
  const btn2 = obs2.elements.find(el => el.name === '筛选华东区');
  shifted = true;
  duplicate = true;
  const res2 = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: obs2.observationId,
    action: { actionId: 'filter-2', kind: 'click', elementId: btn2.elementId, purpose: '筛选华东区' },
  });
  assert.equal(res2.receipts[0].state, 'not_dispatched');
  assert.equal(res2.receipts[0].failureReason, 'stale_observation');
  assert.ok(rig.manager.publicState(rig.session.id).binding, '窗口本身未变时应保留 windowBindingId');
});

test('前置条件修复：重定位后复用最新路径、空值归一化、expect 误用脱敏提示及失败原因细化', async t => {
  let shifted = false;
  let fieldValue;
  const elementsNow = () => [
    ...(shifted ? [{ path: [0], role: 'static_text', name: '占位', enabled: true, actions: [] }] : []),
    {
      path: shifted ? [1] : [0],
      role: 'text_field',
      name: '地址栏',
      ...(fieldValue !== undefined ? { value: fieldValue } : {}),
      enabled: true,
      actions: ['set_value', 'focus'],
    },
  ];
  const rig = await createDesktopRig(t, {
    config: { stage: 'm3' },
    permissionMode: 'full',
    bridge: {
      respond(method, params) {
        const edgeWin = {
          pid: 5300, processStartTime: 2000, appId: 'msedge.exe',
          nativeWindowId: 'edge-expect', windowEpoch: 1, title: '新标签页 - Edge', appName: 'Microsoft Edge',
        };
        if (method === DESKTOP_RPC_METHODS.listTargets) {
          return {
            targets: [{
              appName: edgeWin.appName, appId: edgeWin.appId, pid: edgeWin.pid, processStartTime: edgeWin.processStartTime,
              windows: [{ nativeWindowId: edgeWin.nativeWindowId, windowEpoch: edgeWin.windowEpoch, title: edgeWin.title, onScreen: true, minimized: false }],
            }],
            truncated: false,
          };
        }
        if (method === DESKTOP_RPC_METHODS.verifyWindow) {
          return { ok: true, window: edgeWin };
        }
        if (method === DESKTOP_RPC_METHODS.observe) {
          const all = elementsNow();
          const focus = params?.focus;
          const elements = focus ? all.filter(item => item.path.join('/') === focus.path.join('/')) : all;
          return {
            capturedAt: new Date().toISOString(), dataVersion: null, completeness: 'complete',
            truncatedReason: null, redactions: [], elements,
            window: edgeWin,
          };
        }
        if (method === DESKTOP_RPC_METHODS.act) {
          fieldValue = params?.action?.value;
          return { state: 'verified' };
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const ref = (await rig.manager.listTargets(scope, { query: 'Edge' })).targets[0].windows[0].targetRef;
  const bindP = rig.manager.observe(scope, { targetRef: ref, scope: { capabilities: ['read', 'act'] } });
  rig.gate.resolve((await rig.nextApproval()).approvalId, 'allow_session');
  const obs1 = await bindP;

  // 校验 publicState 准确暴露 targetKind 与 actionGrant。
  const bindingView = rig.manager.publicState(rig.session.id).binding;
  assert.equal(bindingView?.targetKind, 'desktop_browser');
  assert.equal(bindingView?.actionGrant, 'window_once');

  // 1. 控件偏移后仍应以最新路径核验 valueEquals: ""（helper 省略 value 字段时归一化为空串）。
  shifted = true;
  const addrEl = obs1.elements.find(el => el.name === '地址栏');
  const okRes = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: obs1.observationId,
    observeAfter: true,
    action: {
      actionId: 'nav-1',
      kind: 'set_value',
      elementId: addrEl.elementId,
      value: 'https://example.com',
      submit: true,
      purpose: '导航到测试页面',
      expect: { valueEquals: '' },
    },
  });
  assert.equal(okRes.receipts[0].state, 'verified');

  // 2. 模型误把 action.expect 写成动作后的目标值：返回脱敏诊断并提示改用顶层 waitFor（不泄漏输入原文）。
  const obs2 = okRes.observation;
  const addrEl2 = obs2.elements.find(el => el.name === '地址栏');
  const badExpect = await rig.manager.act(scope, {
    windowBindingId: obs1.windowBindingId,
    observationId: obs2.observationId,
    action: {
      actionId: 'nav-bad-expect',
      kind: 'set_value',
      elementId: addrEl2.elementId,
      value: 'https://private-token.example/secret-123',
      purpose: '测试错误 expect',
      expect: { valueEquals: 'https://private-token.example/secret-123' },
    },
  });
  assert.equal(badExpect.receipts[0].state, 'not_dispatched');
  assert.equal(badExpect.receipts[0].failureReason, 'precondition_failed');
  assert.match(badExpect.next, /waitFor/u);
  assert.doesNotMatch(badExpect.next, /secret-123/u, '诊断反馈禁止泄漏用户输入原文');

  // 3. telemetry 导出脱敏失败原因计数，且只读绑定执行 desktop_act 返回 scope_mismatch。
  const rigRo = await createDesktopRig(t, { config: { stage: 'm3' }, permissionMode: 'full' });
  const roScope = userScope(rigRo.session.id);
  const roRef = await rigRo.listMainTarget(roScope);
  const roBindP = rigRo.manager.observe(roScope, { targetRef: roRef, scope: { capabilities: ['read'] } });
  rigRo.gate.resolve((await rigRo.nextApproval()).approvalId, 'allow_once');
  const roObs = await roBindP;
  await assert.rejects(
    rigRo.manager.act(roScope, {
      windowBindingId: roObs.windowBindingId,
      observationId: roObs.observationId,
      action: { actionId: 'ro-act', kind: 'click', elementId: roObs.elements[0].elementId, purpose: '测试只读' },
    }),
    error => error.explicitFailureReason === 'scope_mismatch',
  );
  const failSummary = rigRo.manager.telemetryFailureSummary();
  assert.ok((failSummary.semantic?.action_blocked ?? 0) >= 1);
});

test('授权透明度：先标准模式会话授权后切到完整访问，仍如实暴露 strict 策略而非暗中升权', async t => {
  const rig = await createDesktopRig(t, { config: { stage: 'm3' }, permissionMode: 'standard' });
  const scope = userScope(rig.session.id);
  const ref = await rig.listMainTarget(scope);
  const bindP = rig.manager.observe(scope, { targetRef: ref, scope: { capabilities: ['read', 'act'] } });
  rig.gate.resolve((await rig.nextApproval()).approvalId, 'allow_session');
  await bindP;
  assert.equal(rig.manager.publicState(rig.session.id).binding?.actionGrant, 'strict');
  rig.store.updateSession(rig.session.id, { permissionMode: 'full' });
  assert.equal(rig.manager.publicState(rig.session.id).binding?.actionGrant, 'strict', '切到完整访问不得暗中将旧绑定升权');
});

test('高后果关键词精准匹配：导航到「公开测试页」不误触发二次审批，「公开发布/设为公开」仍强制独立确认', async () => {
  const { classifyDesktopActionForGrant } = await import('../common/computer-use.ts');
  assert.equal(
    classifyDesktopActionForGrant('window_once', {
      kind: 'set_value', role: 'text_field', name: '地址和搜索栏',
      purpose: '导航到本地合成公开测试页', appId: 'msedge.exe', submit: true,
    }),
    'reversible',
  );
  assert.equal(
    classifyDesktopActionForGrant('window_once', {
      kind: 'click', role: 'button', name: '设为公开', purpose: '把文档设为公开',
    }),
    'impactful',
  );
  assert.equal(
    classifyDesktopActionForGrant('window_once', {
      kind: 'click', role: 'button', name: '公开发布', purpose: '公开发布内容',
    }),
    'impactful',
  );
});

test('中止会话会立即中止在途调用、拦住已排队操作，新轮可继续执行', { timeout: 10000 }, async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const original = rig.bridge.request.bind(rig.bridge);
  const started = Promise.withResolvers();
  let count = 0;
  rig.bridge.request = (method, params, options) => {
    if (method !== 'targets/list') return original(method, params, options);
    count++;
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      started.resolve();
    });
  };
  const running = rig.manager.listTargets(scope);
  await started.promise;
  const queued = rig.manager.listTargets(scope);
  const done = Promise.allSettled([running, queued]);
  rig.manager.abortSession(scope.sessionId);
  for (const entry of await done) assert.equal(code(entry.reason), 'cancelled');
  assert.equal(count, 1);
  rig.bridge.request = original;
  assert.ok((await rig.manager.listTargets(userScope(scope.sessionId))).targets.length);
});

test('正文分页保留 helper 的未知总量与节点/深度截断原因，尾页也不宣称完整', async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read']);
  const original = rig.bridge.request.bind(rig.bridge);
  for (const reason of ['node_limit', 'depth_limit', 'byte_limit', null]) {
    rig.bridge.request = async (method, params, options) => method === 'window/read' ? {
      capturedAt: new Date().toISOString(), dataVersion: null, headers: null, rows: [], visibleRange: null,
      text: 'a'.repeat(32768), textTotalChars: null, expectedTotal: null, endReached: null, pageKey: null,
      completeness: reason ? 'partial' : 'unknown', truncatedReason: reason, redactions: [],
    } : original(method, params, options);
    const first = await rig.manager.read(scope, { windowBindingId, mode: 'text' });
    const tail = await rig.manager.read(scope, { windowBindingId, mode: 'text', snapshotId: first.snapshotId, offset: 32760 });
    for (const page of [first, tail]) {
      assert.equal(page.completeness, reason ? 'partial' : 'unknown');
      assert.equal(page.textTotalChars, null);
      assert.equal(page.truncatedReason, reason === 'byte_limit' ? 'byte_budget' : reason ?? undefined);
    }
    assert.equal(tail.nextCursor, null);
  }
});

test('增量观察按上次实际返回的筛选结果比较，切换筛选条件返回完整基准', async t => {
  const rig = await createDesktopRig(t);
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read']);
  const elements = rig.sim.apps[0].windows[0].elements;
  for (let i = 0; i < 8; i++) {
    elements.push({ path: [100 + i], role: 'button', name: '备选' + i, enabled: true, actions: ['click'] });
  }
  const input = { windowBindingId, mode: 'delta', query: '备选' };
  const base = await rig.manager.observe(scope, input);
  assert.equal(base.fullRequired, true);
  assert.equal(base.elements.length, 8);
  elements.at(-1).name = '其他';
  const removed = await rig.manager.observe(scope, input);
  assert.deepEqual(removed.delta.removed, [base.elements.at(-1).elementId]);
  assert.deepEqual(removed.delta.changed, []);
  elements.at(-1).name = '备选新';
  const added = await rig.manager.observe(scope, input);
  assert.deepEqual(added.delta.added.map(item => item.name), ['备选新']);
  const changed = await rig.manager.observe(scope, { ...input, query: '备选新' });
  assert.equal(changed.fullRequired, true);
  assert.equal(changed.elements.length, 1);
});

test('任务级授权独立回归：读写与截图交替、只读请求与描述变化不降权、真实扩权保留原能力、诊断脱敏', { timeout: 30000 }, async t => {
  const pngBytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const rig = await createDesktopRig(t, {
    config: { stage: 'm3', sessionImageProjection: true },
    permissionMode: 'full',
    bridge: {
      capabilities: { inputGuard: false, modes: ['background'], vision: true },
      permissions: { accessibility: true, screenRecording: true, inputObservation: false },
      respond(method) {
        if (method === 'window/capture') {
          return {
            mimeType: 'image/png', width: 100, height: 60, bytes: pngBytes, frameRevision: 1,
            windowWidth: 100, windowHeight: 60, scale: 1, roi: { x: 0, y: 0, width: 100, height: 60 },
          };
        }
        return undefined;
      },
    },
  });
  const turn = userScope(rig.session.id);
  const targetRef = await rig.listMainTarget(turn);
  const bindP = rig.manager.observe(turn, {
    targetRef,
    scope: {
      capabilities: ['read', 'act', 'vision'],
      taskSummary: '填写并核对当前表单',
      allowedActions: ['read', 'form_edit', 'navigate', 'save'],
    },
  });
  const firstApproval = await rig.nextApproval();
  assert.equal(firstApproval.title, '允许真实电脑操作（一次确认本任务授权范围）？');
  rig.gate.resolve(firstApproval.approvalId, 'allow_once');
  const obs0 = await bindP;
  const taskId = rig.manager.publicState(rig.session.id).binding?.taskId;
  assert.ok(taskId);
  assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.capabilities.sort(), ['act', 'read', 'vision']);
  assert.equal(rig.approvals.length, 1);

  // 临时只读请求 + 新的任务描述：已被现有授权覆盖，不能降权、不能重复审批、不能覆盖已冻结任务目的。
  const readOnlyObs = await rig.manager.observe(turn, {
    windowBindingId: obs0.windowBindingId,
    scope: { capabilities: ['read'], taskSummary: '只读复查页面标题' },
  });
  assert.equal(readOnlyObs.windowBindingId, obs0.windowBindingId);
  assert.equal(rig.approvals.length, 1, '临时只读请求不得触发重新授权或降级');
  assert.deepEqual(rig.manager.publicState(rig.session.id).binding?.capabilities.sort(), ['act', 'read', 'vision']);
  assert.equal(rig.manager.publicState(rig.session.id).binding?.taskScope?.summary, '填写并核对当前表单');
  assert.equal(rig.manager.publicState(rig.session.id).binding?.taskId, taskId);

  // 连续读写、重新观察与截图交替：全程复用同一授权。
  const textRead = await rig.manager.read(turn, { windowBindingId: obs0.windowBindingId, mode: 'text' });
  assert.equal(textRead.mode, 'text');
  const formBatch = await rig.manager.act(turn, {
    windowBindingId: obs0.windowBindingId,
    observationId: readOnlyObs.observationId,
    observeAfter: true,
    steps: [
      { actionId: 'auth-fe-1', kind: 'click', elementId: readOnlyObs.elements.find(el => el.name === '自动保存').elementId, purpose: '勾选自动保存' },
      { actionId: 'auth-fe-2', kind: 'set_value', elementId: readOnlyObs.elements.find(el => el.name === '标题').elementId, value: '授权回归标题', purpose: '修改标题' },
    ],
  });
  assert.equal(formBatch.receipts.length, 2);
  const shot = await rig.manager.screenshot(turn, { windowBindingId: obs0.windowBindingId });
  assert.ok(shot.screenshotId);
  const afterShotObs = await rig.manager.observe(turn, {
    windowBindingId: obs0.windowBindingId,
    scope: { capabilities: ['read', 'act'], taskSummary: '截图后继续核对' },
  });
  const saveP = rig.manager.act(turn, {
    windowBindingId: afterShotObs.windowBindingId,
    observationId: afterShotObs.observationId,
    retry: true,
    action: { actionId: 'auth-save', kind: 'click', elementId: afterShotObs.elements.find(el => el.name === '保存').elementId, purpose: '保存修改' },
  });
  const saveResult = await saveP;
  assert.equal(saveResult.receipts.length, 1);
  assert.equal(rig.approvals.length, 1, '读写、重新观察与截图交替不得反复确认');
  assert.equal(rig.manager.publicState(rig.session.id).binding?.taskId, taskId);

  // 真正新增能力（paginate）必须集中确认一次，且扩大后保留原 act/vision 能力与 taskId。
  const widenP = rig.manager.observe(turn, {
    windowBindingId: obs0.windowBindingId,
    scope: { capabilities: ['read', 'paginate'] },
  });
  const widenApproval = await rig.nextApproval();
  assert.equal(widenApproval.title, '允许扩大该窗口授权范围（一次确认本任务授权）？');
  assert.match(widenApproval.detail, /当前已批准范围：/u);
  assert.match(widenApproval.detail, /本次新增能力：/u);
  rig.gate.resolve(widenApproval.approvalId, 'allow_once');
  const widenedObs = await widenP;
  assert.equal(rig.approvals.length, 2);
  assert.equal(rig.manager.publicState(rig.session.id).binding?.taskId, taskId, '扩权应沿用同一宿主任务标识');
  assert.deepEqual(
    rig.manager.publicState(rig.session.id).binding?.capabilities.sort(),
    ['act', 'paginate', 'read', 'vision'],
  );
  // 扩权后原有动作能力仍在，无需再次确认。
  const actAfterWiden = await rig.manager.act(turn, {
    windowBindingId: widenedObs.windowBindingId,
    observationId: widenedObs.observationId,
    action: { actionId: 'auth-nav', kind: 'click', elementId: widenedObs.elements.find(el => el.name === '自动保存').elementId, purpose: '勾选自动保存' },
  });
  assert.equal(actAfterWiden.receipts.length, 1);
  assert.equal(rig.approvals.length, 2, '扩权不得丢失原有已批准能力');

  // 脱敏诊断记录：覆盖触发原因、任务标识、目标身份、有效范围、请求范围与变化原因；不含窗口标题/输入内容/截图。
  const diagnostics = (await rig.manager.view()).authorizationDiagnostics ?? [];
  assert.ok(diagnostics.length > 0);
  const events = new Set(diagnostics.map(item => item.event));
  for (const expected of ['approval_requested', 'approval_decided', 'grant_issued', 'grant_reused', 'grant_expanded']) {
    assert.ok(events.has(expected), `诊断应包含 ${expected}`);
  }
  assert.ok(diagnostics.every(item => item.taskId === taskId || item.taskId === '-'));
  const expansion = diagnostics.find(item => item.event === 'grant_expanded');
  assert.ok(expansion);
  assert.ok(expansion.requested?.capabilities.includes('paginate'));
  assert.ok(expansion.changeReason?.includes('新增能力'));
  const serialized = JSON.stringify(diagnostics);
  assert.equal(serialized.includes('测试文稿'), false, '诊断不得记录窗口标题');
  assert.equal(serialized.includes('授权回归标题'), false, '诊断不得记录输入内容');
  assert.equal(serialized.includes('data:image'), false, '诊断不得记录截图数据');

  // 撤销后立即停止；同轮拒绝新绑定后不能通过重新调用其他工具绕过。
  await rig.manager.revokeSession(rig.session.id);
  assert.equal(rig.manager.publicState(rig.session.id).binding, null);
  const turn2 = userScope(rig.session.id);
  const rejectP = rig.manager.observe(turn2, { targetRef, scope: { capabilities: ['read'] } });
  const rejectApproval = await rig.nextApproval();
  rig.gate.resolve(rejectApproval.approvalId, 'reject');
  await assert.rejects(rejectP, error => code(error) === 'approval_denied');
  await assert.rejects(
    rig.manager.read(turn2, { targetRef, mode: 'text' }),
    error => code(error) === 'approval_denied',
  );
  assert.equal(rig.manager.publicState(rig.session.id).binding, null);
});
