import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { realHostPath } from '../platform/paths.ts';
import { redactSensitiveText } from '../shared/redaction.ts';

const providers = new Map([
  ['creaone-native', 'creaone'], ['codex', 'codex'], ['antigravity', 'antigravity'], ['deepseek-harness', 'dsh'],
  ['dsh', 'dsh'], ['claude-code', 'claudeCode'], ['opencode', 'opencode'], ['zcode', 'zcode'],
  ['mimo-code', 'mimo'], ['mimo', 'mimo'],
]);
const heartbeatMs = 8_000;
const retentionMs = 300_000;
const flushDelayMs = 200;
const turnKey = (id: string) => 'turn-' + id;
const gateKey = (id: string) => 'gate-' + id;
const clean = (text: string, limit: number) => redactSensitiveText(text)
  .replace(/\b[A-Z_][A-Z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gu, '[已隐藏]')
  .replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, limit);
let sequence = 0;

type Terminal = 'completed' | 'failed' | 'cancelled';
type Phase = 'running' | 'waiting' | 'completed' | 'failed';
type Agent = {
  id: string; provider: string; task: string; phase: Phase;
  summary: string; cwd?: string; startedAt: number; updatedAt: number;
};
export type IslandPendingApproval = { turnId: string; taskId?: string };

function bridgePath(path?: string | null) {
  if (path === null) return;
  const fallback = process.env.APPDATA && resolve(process.env.APPDATA, 'com.epoint.SplitMergeTool', 'island', 'external-agents.json');
  const override = path ?? process.env.CREAONE_ISLAND_BRIDGE_PATH;
  if (process.env.NODE_TEST_CONTEXT === undefined && process.env.NODE_ENV !== 'test') {
    return override ? resolve(override) : fallback || undefined;
  }
  if (!override) return;
  const canonical = (value: string) => {
    let path = resolve(value);
    try { path = realHostPath(path); }
    catch { /* 自定义测试目录可能尚未创建。 */ }
    return process.platform === 'win32' ? path.toLowerCase() : path;
  };
  if (!fallback || canonical(override) !== canonical(fallback)) return resolve(override);
}

export class IslandBridge {
  private readonly path?: string;
  private readonly agents = new Map<string, Agent>();
  private pending = new Set<string>();
  private writeTimer?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  private closed = false;

  constructor(path?: string | null) {
    this.path = bridgePath(path);
  }

  upsertTurn(id: string, harness: string, task: string, cwd?: string, preset?: string) {
    this.upsert(turnKey(id), harness, task, 'running', '正在处理对话', cwd, preset);
  }

  updateTurnSummary(id: string, summary: string) {
    this.updateTaskSummary(turnKey(id), summary);
  }

  finishTurn(id: string, status: Terminal) {
    this.finish(turnKey(id), status, '对话');
  }

  upsertTask(id: string, harness: string, task: string, cwd?: string, preset?: string) {
    this.upsert(id, harness, task, 'running', '正在准备任务', cwd, preset);
  }

  updateTaskSummary(id: string, summary: string) {
    const agent = this.agents.get(id);
    if (agent?.phase !== 'running') return;
    const next = clean(summary, 120);
    if (!next || agent.summary === next) return;
    agent.summary = next;
    agent.updatedAt = Date.now();
    this.writeTimer ??= setTimeout(() => this.flush(), flushDelayMs).unref();
  }

  finishTask(id: string, status: Terminal) {
    this.finish(id, status, '任务');
  }

  setWorkflowGate(id: string, cwd?: string) {
    this.upsert(gateKey(id), 'creaone-native', '编排方案审批', 'waiting', '正在等待人工审批方案', cwd);
  }

  clearWorkflowGate(id: string) {
    if (this.agents.delete(gateKey(id))) this.changed();
  }

  syncPendingApprovals(approvals: IslandPendingApproval[]) {
    if (!this.path || this.closed) return;
    const pending = new Set(approvals.map(({ taskId, turnId }) => taskId ?? turnKey(turnId)));
    const now = Date.now();
    let changed = false;
    for (const agent of this.agents.values()) {
      if (agent.phase !== 'running' || pending.has(agent.id) === this.pending.has(agent.id)) continue;
      agent.updatedAt = now;
      changed = true;
    }
    this.pending = pending;
    if (changed) this.flush();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.heartbeat);
    clearTimeout(this.expiry);
    this.pending.clear();
    for (const [id, agent] of this.agents) {
      if (agent.phase === 'running' || agent.phase === 'waiting') this.agents.delete(id);
    }
    this.flush();
  }

  private upsert(id: string, harness: string, task: string, phase: 'running' | 'waiting', summary: string, cwd?: string, preset?: string) {
    if (!this.path || this.closed) return;
    const now = Date.now();
    this.agents.set(id, {
      id, provider: clean(providers.get(preset ?? '') ?? providers.get(harness) ?? harness, 120),
      task: clean(task, 48), phase, summary,
      cwd: cwd && redactSensitiveText(cwd) === cwd ? cwd : undefined,
      startedAt: this.agents.get(id)?.startedAt ?? now, updatedAt: now,
    });
    this.changed();
  }

  private finish(id: string, status: Terminal, label: string) {
    const agent = this.agents.get(id);
    if (agent?.phase !== 'running') return;
    agent.phase = status === 'completed' ? 'completed' : 'failed';
    agent.updatedAt = Date.now();
    agent.summary = label + (status === 'completed' ? '已完成' : status === 'cancelled' ? '已中止' : '执行失败');
    this.changed();
  }

  private changed() {
    this.flush();
    if ([...this.agents.values()].some(agent => agent.phase === 'running' || agent.phase === 'waiting')) {
      this.heartbeat ??= setTimeout(() => {
        this.heartbeat = undefined;
        const now = Date.now();
        for (const agent of this.agents.values()) {
          if (agent.phase === 'running' || agent.phase === 'waiting') agent.updatedAt = now;
        }
        this.changed();
      }, heartbeatMs).unref();
    } else {
      clearTimeout(this.heartbeat);
      this.heartbeat = undefined;
    }
    clearTimeout(this.expiry);
    this.expiry = undefined;
    const deadline = Math.min(Infinity, ...[...this.agents.values()].filter(agent =>
      agent.phase === 'completed' || agent.phase === 'failed').map(agent => agent.updatedAt + retentionMs));
    if (Number.isFinite(deadline)) {
      this.expiry = setTimeout(() => this.changed(), Math.max(1, deadline - Date.now())).unref();
    }
  }

  private flush() {
    clearTimeout(this.writeTimer);
    this.writeTimer = undefined;
    if (!this.path) return;
    const now = Date.now();
    for (const [id, agent] of this.agents) {
      if ((agent.phase === 'completed' || agent.phase === 'failed') && now - agent.updatedAt >= retentionMs) this.agents.delete(id);
    }
    const agents = [...this.agents.values()].map(agent => {
      const blocked = agent.phase === 'running' && this.pending.has(agent.id);
      return { ...agent, phase: blocked ? 'waiting' : agent.phase,
        needsApproval: blocked || agent.phase === 'waiting', summary: blocked ? '正在等待工具审批' : agent.summary };
    });
    const temp = this.path + '.' + process.pid + '.' + ++sequence + '.tmp';
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(temp, JSON.stringify({ source: 'creaone', updatedAt: now, agents }), { encoding: 'utf8', mode: 0o600 });
      renameSync(temp, this.path);
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* 状态桥写入失败不影响运行时。 */ }
    }
  }
}
