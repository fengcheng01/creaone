import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopControlManager } from '../../src/integrations/computer-use/manager.ts';
import { createSimulatedDesktop, sampleDesktop } from '../../src/integrations/computer-use/simulated-driver.ts';
import { PermissionGate } from '../../src/runtime/permission-gate.ts';
import { Store } from '../../src/storage/db.ts';

const turnCounter = { value: 0 };

/** 主动用户轮次的调用范围：身份由测试（可信宿主）派生。 */
export function userScope(sessionId, options = {}) {
  const controller = new AbortController();
  let active = true;
  const turnId = options.turnId ?? `turn-${++turnCounter.value}`;
  return {
    sessionId,
    turnId,
    signal: controller.signal,
    applicant: 'user_turn',
    active: () => active,
    abort: () => controller.abort(),
    deactivate: () => { active = false; },
  };
}

/**
 * 电脑操作测试台：真实 Store 与 PermissionGate，模拟 helper 桥接。
 * 会话用完整访问模式创建，用来验证桌面授权不受完整访问放行影响。
 */
export async function createDesktopRig(t, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-computer-use-')));
  const store = new Store(home);
  const approvals = [];
  const published = [];
  const gate = new PermissionGate((type, data) => {
    if (type === 'approval_required') approvals.push(data);
    published.push({ type, data });
  }, 0);
  const bridge = createSimulatedDesktop({ apps: sampleDesktop(), ...options.bridge });
  // 与主 Agent、Worker 共用同一份同轮拒绝事实（这里用内存实现）。
  const denied = new Set();
  const denials = {
    wasDeniedInTurn: (sessionId, turnId, fingerprint) => denied.has(sessionId + '/' + turnId + '/' + fingerprint),
    noteDeniedOperation: (sessionId, turnId, fingerprint) => { denied.add(sessionId + '/' + turnId + '/' + fingerprint); },
  };
  const manager = new DesktopControlManager({
    store, gate, publish: (type, data) => published.push({ type, data }), bridge, denials,
    ...(options.manager ?? {}),
  });
  const session = store.createSession({
    workspaceId: 'personal', scene: 'office', permissionMode: options.permissionMode ?? 'full', title: '电脑操作测试',
  });
  if (options.enabled !== false) store.patchComputerUseConfig({ enabled: true, ...(options.config ?? {}) });
  t.after(async () => {
    await manager.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  /** 等待下一张审批卡出现并处理；不传 decision 时只等待。 */
  const nextApproval = async (decision, waitMs = 4000) => {
    const seen = approvals.length;
    const deadline = Date.now() + waitMs;
    while (approvals.length === seen) {
      if (Date.now() > deadline) throw new Error('等待审批超时');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const pending = approvals[approvals.length - 1];
    if (decision) gate.resolve(pending.approvalId, decision);
    return pending;
  };

  const listMainTarget = async scope => {
    const targets = await manager.listTargets(scope);
    return targets.targets.find(target => target.appId === 'com.example.notes').targetRef;
  };

  /** 首次绑定：列出目标、发起观察、批准强确认卡。 */
  const bind = async (scope, capabilities = ['read', 'act'], patch = {}) => {
    const targetRef = await listMainTarget(scope);
    const observing = manager.observe(scope, { targetRef, scope: { capabilities }, ...patch });
    const approval = await nextApproval();
    gate.resolve(approval.approvalId, 'allow_once');
    const observation = await observing;
    return { observation, approval, windowBindingId: observation.windowBindingId };
  };

  return { home, store, gate, bridge, manager, session, approvals, published, denials, nextApproval, bind, listMainTarget, sim: bridge.simulate };
}
