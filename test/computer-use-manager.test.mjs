import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopRig, userScope } from './fixtures/desktop-helper.mjs';
import { sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';

const code = error => error.desktopCode ?? error.code;
const notes = 'com.example.notes';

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
  assert.equal(approval.riskLevel, 'L3');
  assert.equal(approval.allowSession, false, '首次绑定只能本次放行，不提供会话级放行');
  assert.equal(approval.title, '允许 Agent 操作该应用窗口？');
  assert.match(approval.detail, /可逆的界面操作/u);
  assert.match(approval.commandOrPath, /Notes · 测试文稿 - Notes/u);
  assert.throws(() => rig.gate.resolve(approval.approvalId, 'allow_session'), error => error.code === 40001,
    '高风险强确认不接受会话放行');
  // 会话是完整访问模式，但桌面授权仍然弹出：完整访问不覆盖桌面独立授权。
  assert.equal(rig.session.permissionMode, 'full');
  rig.gate.resolve(approval.approvalId, 'reject');
  await assert.rejects(observing, error => code(error) === 'approval_denied');
  assert.equal(rig.sim.requests.some(request => request.method === 'window/observe'), false, '拒绝后不读取窗口内容');
  assert.equal(rig.manager.publicState(rig.session.id).binding, null);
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
  const rig = await createDesktopRig(t);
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
  assert.match(approval.detail, /扩大/u);
  assert.equal(approval.allowSession, false);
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

test('前置条件不成立时本步不派发；微批在 m1 不开放', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t);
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
  const rig = await createDesktopRig(t, { config: { stage: 'm2' } });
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
