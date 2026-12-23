import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { realHostPath, within } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';
import type {
  AutonomousTurnSnapshot, CollaborationMode, HarnessCapabilities, HarnessInfo, OrchestratorAgentOption,
} from '../shared/contract.ts';

/**
 * 会话级 Worker 硬上限：固定编排与自由 DAG 沿用这一上限。
 * 普通聊天的 maxConcurrency 只会在这一上限之内进一步收紧 Worker 与内置子代理。
 */
export const SESSION_WORKER_LIMIT = 4;

/**
 * 被拒操作指纹的统一口径：主 Agent、内置 Worker 与外部 Worker 的审批路径按同一规则计算，
 * 同一轮次内的等价操作得到相同指纹，与由哪个引擎、哪个工具名提出无关。只保存摘要，不保存命令正文或路径原文。
 * - 终端命令只看规范化后的命令正文（各引擎的 Shell 工具在审批请求里都已归一为 run_shell）；
 * - 其他工具只看规范化后的目标（commandOrPath 按行拆分，与 writePaths 合并），与工具名无关：
 *   read_file / Read / write_file / Edit / apply_patch 读写同一个文件是同一操作；
 * - 既没有目标也没有路径的工具才按工具名区分，不区分大小写。
 * canonicalize 把目标换成跨引擎一致的键（文件路径用 treePathKey），缺省时只规范分隔符与大小写。
 */
export function operationFingerprint(
  toolName: string, commandOrPath?: string, writePaths?: readonly string[], canonicalize?: (target: string) => string,
): string {
  const lines = (value: string | undefined) => (value ?? '').split(/\r?\n/u).map(line => line.trim().replace(/\s+/gu, ' ')).filter(Boolean);
  const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  if (toolName === 'run_shell') return digest(['shell', lines(commandOrPath)]);
  const targets = [...new Set([...lines(commandOrPath), ...(writePaths ?? [])]
    .map(target => canonicalize ? canonicalize(target) : pathKey(target)))].sort();
  return targets.length ? digest(['target', targets]) : digest(['tool', toolName.trim().toLowerCase()]);
}

/** 比较用的路径键：统一为正斜杠；Windows 与 macOS 默认文件系统不区分大小写，按小写比较。 */
export function pathKey(path: string): string {
  const normalized = path.split(/[\\/]/u).filter(Boolean).join('/');
  return process.platform === 'win32' || process.platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

/**
 * 指纹里的文件目标键：真实绝对路径落在当前工作树内时按树内相对路径记录，
 * 主工作区与隔离 Worktree 里的同一个仓库路径因此是同一操作；工作树之外的路径保留绝对路径。
 */
export function treePathKey(absolute: string, treeRoot: string | undefined): string {
  const root = treeRoot ? safeRealPath(treeRoot) : undefined;
  return root && within(root, absolute) ? pathKey(relative(root, absolute)) : pathKey(absolute);
}

function safeRealPath(path: string): string {
  try {
    return realHostPath(path);
  } catch {
    return path;
  }
}

/** 既能承担写入型 Worker，又不绕过 CreaOne 审批。 */
export function canWriteWorker(capabilities: HarnessCapabilities | undefined): boolean {
  return capabilities?.writesBypassApproval !== true && capabilities?.supportsWriteWorker !== false;
}

/** 冻结快照中的引擎策略是否允许向该引擎自主派单；手动列表为空时一律拒绝。 */
export function poolAllows(snapshot: Pick<AutonomousTurnSnapshot, 'harnessPolicy' | 'enabledHarnesses'>, harnessId: string): boolean {
  return snapshot.harnessPolicy === 'auto_all' || snapshot.enabledHarnesses.includes(harnessId);
}

/**
 * 按冻结快照过滤可用引擎池：只看调用方传入的已缓存探测状态，不触发任何探测。
 * 手动策略严格按列表过滤；列表为空即没有任何可派单引擎。
 */
export function autonomousPool(
  snapshot: Pick<AutonomousTurnSnapshot, 'harnessPolicy' | 'enabledHarnesses'>, agents: readonly HarnessInfo[],
): OrchestratorAgentOption[] {
  return agents
    .filter(agent => poolAllows(snapshot, agent.id) && agent.available && agent.authenticated)
    .map(agent => ({
      id: agent.id, name: agent.name, available: agent.available, authenticated: agent.authenticated,
      defaultModel: agent.defaultModel, capabilities: agent.capabilities,
      enabledForAutonomous: true, canWriteWorker: canWriteWorker(agent.capabilities),
    }));
}

/**
 * 本轮实际生效的模式：用户选了单 Agent，或者手动引擎池里没有任何可用引擎时，都按单 Agent 语义执行。
 * 手动列表为空是确定性的降级，不依赖缓存；手动列表非空但按缓存全部未就绪时同样降级
 * （`probed` 为 false 表示本地没有任何缓存探测记录，此时不做未就绪判断）。
 * 自动策略不以可能过期的缓存为由降级：认证状态可能在上次探测后已变化，误降级会让派单整体不可用，
 * 是否有可用引擎交由主 Agent 用 list_agents 实时核对。
 */
export function effectiveCollaborationMode(
  snapshot: Pick<AutonomousTurnSnapshot, 'mode' | 'harnessPolicy' | 'enabledHarnesses'>, pool: readonly unknown[], probed = true,
): CollaborationMode {
  if (snapshot.mode === 'single') return 'single';
  if (snapshot.harnessPolicy !== 'manual') return snapshot.mode;
  const manualEmpty = !snapshot.enabledHarnesses.length;
  return !pool.length && (probed || manualEmpty) ? 'single' : snapshot.mode;
}

export interface AutonomousTurnPlan {
  /** 运行期使用的快照：mode 为经引擎池解析后的实际模式，其余字段与受理时冻结的一致。 */
  snapshot: AutonomousTurnSnapshot;
  mode: CollaborationMode;
  pool: OrchestratorAgentOption[];
  /** 主 Agent 首轮 systemAppend 中的指引文本。 */
  guidance: string;
}

/** 把冻结快照与已缓存的引擎探测状态合成本轮的协同计划；不触发任何探测。 */
export function planAutonomousTurn(snapshot: AutonomousTurnSnapshot, agents: readonly HarnessInfo[], depth = 0): AutonomousTurnPlan {
  const pool = autonomousPool(snapshot, agents);
  const probed = agents.length > 0;
  const mode = effectiveCollaborationMode(snapshot, pool, probed);
  return { snapshot: { ...snapshot, mode }, mode, pool, guidance: buildAutonomousGuidance(snapshot, pool, depth, probed, mode) };
}

function poolLine(pool: readonly OrchestratorAgentOption[], maxConcurrency: number): string {
  return '可派单引擎 ' + pool.length + ' 个（本轮并发上限 ' + Math.min(maxConcurrency, SESSION_WORKER_LIMIT) + '）：' +
    pool.map(agent => agent.id + (agent.canWriteWorker ? '（可写+审批）' : '（仅只读）')).join('、');
}

const sharedDiscipline = '纪律：给 Worker 的 taskPrompt 只含子任务目标、契约与验收标准，不复制会话历史；写入任务必须传 fileScope，' +
  '并发写范围不得重叠，有依赖的任务串行或传 dependsOnTaskIds；派单后必须 wait_tasks 等终态并用 get_task_output 核对，' +
  '派单成功不等于完成；仅 429 额度不足、引擎离线等技术故障可改派或自行接管，用户明确拒绝过的操作严禁改派或自行执行等价命令。';

/** 主 Agent 首轮 systemAppend 中的自主协同指引；按冻结快照一次性组装，运行期不回读新设置。 */
export function buildAutonomousGuidance(
  snapshot: AutonomousTurnSnapshot, pool: readonly OrchestratorAgentOption[], depth = 0, probed = true,
  resolvedMode?: CollaborationMode,
): string {
  if (depth !== 0) return '';
  // 指引里的降级原因按用户原本选择的模式说明，不把“引擎池为空”说成“用户选了单 Agent”。
  const mode = resolvedMode ?? effectiveCollaborationMode(snapshot, pool, probed);
  if (mode === 'single') {
    const reason = snapshot.mode === 'single' ? '用户已选择单 Agent。'
      : snapshot.harnessPolicy === 'manual' && !snapshot.enabledHarnesses.length ? '没有选择任何可用的派单引擎。'
        : '手动选择的引擎当前都未就绪。';
    return '本轮为单 Agent 模式：' + reason + '不派出 Worker 或子代理，全部任务由你直接完成。';
  }
  const poolText = poolLine(pool, snapshot.maxConcurrency);
  const strategy = mode === 'parallel'
    ? '本轮优先并行：只要任务能拆出相互独立的子目标，就并发派出 2-' + Math.min(snapshot.maxConcurrency, SESSION_WORKER_LIMIT)
      + ' 个 Worker，并按引擎能力互补分工（写入与契约清晰的模块交给可写引擎，风险与测试分析交给只读引擎）。'
    : '本轮由你自主决定是否派单：简单问答、解释代码、单文件或紧耦合改动直接完成，不派单；'
      + '仅在存在 2 个及以上边界清晰、写入不重叠的独立子模块时才并行派单；有先后依赖的任务串行推进。';
  return [strategy, poolText, '通过 creaone-orchestrator 的 list_agents / dispatch_task / wait_tasks / get_task_output / cancel_task 派单。', sharedDiscipline]
    .join('\n');
}

/**
 * 把声明的 fileScope 规范化为仓库相对路径：展开 `..`、统一分隔符、解析符号链接真实路径。
 * 相对路径以工作区根为基准，绝对路径必须落在仓库内；任何条目都不得逃出工作区。
 */
export function normalizeFileScope(entries: readonly string[], roots: { workspaceRoot: string; repoRoot: string }): string[] {
  const repoReal = safeRealPath(roots.repoRoot);
  const workspaceReal = safeRealPath(roots.workspaceRoot);
  const normalized = new Set<string>();
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry || entry.includes('\0')) throw new ApiError(40001, 'fileScope 含有空路径或非法字符');
    const absolute = isAbsolute(entry) ? resolve(entry) : resolve(roots.workspaceRoot, entry);
    const real = safeRealPath(absolute);
    if (!within(roots.workspaceRoot, absolute) && !within(workspaceReal, real)) {
      throw new ApiError(40301, `fileScope「${entry}」超出工作区范围`);
    }
    const realInRepo = within(repoReal, real);
    const literalInRepo = within(roots.repoRoot, absolute);
    if (!realInRepo && !literalInRepo) throw new ApiError(40301, `fileScope「${entry}」超出仓库范围`);
    const realKey = realInRepo ? relative(repoReal, real) : '';
    const literalKey = literalInRepo ? relative(roots.repoRoot, absolute) : '';
    // 符号链接指向仓库外时真实路径不可表达；此时按字面路径保留（链接本身是仓库内的一个条目）。
    // 空字符串表示仓库（或工作区）根本身。
    normalized.add((realKey || literalKey).split(/[\\/]/u).filter(Boolean).join('/'));
  }
  return [...normalized];
}

/** 空字符串表示整个仓库（或工作区）根。 */
function scopeCovers(scope: string, path: string): boolean {
  const key = pathKey(path);
  const prefix = pathKey(scope);
  return prefix === '' || key === prefix || key.startsWith(prefix + '/');
}

/** 真实 Diff 路径中没有被声明范围覆盖的文件；未声明范围时不过滤。 */
export function findOutOfScopeFiles(paths: Iterable<string>, scope: readonly string[] | undefined): string[] {
  if (!scope?.length) return [];
  return [...paths].filter(path => !scope.some(entry => scopeCovers(entry, path)));
}

/**
 * 两组规范化范围是否存在目录或文件前缀重叠。
 * 空字符串是仓库（或工作区）根本身：与任何范围都重叠，两个方向都成立。
 */
export function scopeOverlaps(left: readonly string[], right: readonly string[]): { left: string; right: string } | undefined {
  const covers = (a: string, b: string) => a === '' || b === '' || a === b || b.startsWith(a + '/') || a.startsWith(b + '/');
  for (const a of left) {
    for (const b of right) {
      if (covers(pathKey(a), pathKey(b))) return { left: a, right: b };
    }
  }
  return undefined;
}

type Waiter = {
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort: () => void;
};

/**
 * 同一轮次内 Worker 与内置子代理共用的并发名额。固定编排与自由 DAG 的 Worker 不占这里的名额。
 * 名额按 FIFO 移交：先排队的内置子代理先拿到刚释放的名额；没有等待的子代理时名额真正空出，
 * 由 onRelease 通知编排器重新调度排队中的 Worker（Worker 不在这里排队，它们在编排器的任务队列里）。
 */
export class AutonomousSlots {
  private readonly turns = new Map<string, { held: number; waiters: Waiter[] }>();
  private readonly ceiling: number;
  private readonly onRelease?: (sessionId: string, turnId: string) => void;

  constructor(ceiling = SESSION_WORKER_LIMIT, onRelease?: (sessionId: string, turnId: string) => void) {
    this.ceiling = ceiling;
    this.onRelease = onRelease;
  }

  limit(snapshot: Pick<AutonomousTurnSnapshot, 'maxConcurrency'>): number {
    return Math.min(snapshot.maxConcurrency, this.ceiling);
  }

  private state(sessionId: string, turnId: string, create = false) {
    const key = sessionId + '/' + turnId;
    let state = this.turns.get(key);
    if (!state && create) {
      state = { held: 0, waiters: [] };
      this.turns.set(key, state);
    }
    return state;
  }

  held(sessionId: string, turnId: string): number {
    return this.state(sessionId, turnId)?.held ?? 0;
  }

  waiting(sessionId: string, turnId: string): number {
    return this.state(sessionId, turnId)?.waiters.length ?? 0;
  }

  /** 有空闲名额时立即占用；不等待。 */
  tryAcquire(sessionId: string, turnId: string, limit: number): boolean {
    const state = this.state(sessionId, turnId, true)!;
    if (state.held >= limit) return false;
    state.held++;
    return true;
  }

  /** 归还一个名额；notify 为 false 时不触发 onRelease（调用方随后会自行调度）。 */
  release(sessionId: string, turnId: string, notify = true): void {
    const key = sessionId + '/' + turnId;
    const state = this.turns.get(key);
    if (!state) return;
    const waiter = state.waiters.shift();
    if (waiter) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(this.releaser(sessionId, turnId));
      return;
    }
    state.held--;
    if (state.held <= 0 && !state.waiters.length) this.turns.delete(key);
    if (notify) this.onRelease?.(sessionId, turnId);
  }

  private releaser(sessionId: string, turnId: string) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(sessionId, turnId);
    };
  }

  /** 等待空闲名额；中止时以中止原因拒绝。 */
  acquire(sessionId: string, turnId: string, limit: number, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.tryAcquire(sessionId, turnId, limit)) return Promise.resolve(this.releaser(sessionId, turnId));
    const state = this.state(sessionId, turnId, true)!;
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve, reject, signal,
        onAbort: () => {
          const index = state.waiters.indexOf(waiter);
          if (index >= 0) state.waiters.splice(index, 1);
          reject(signal.reason);
        },
      };
      state.waiters.push(waiter);
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    });
  }

  /** 会话收尾：拒绝仍在等待的子代理并清空计数。 */
  forget(sessionId: string): void {
    for (const key of [...this.turns.keys()]) {
      if (!key.startsWith(sessionId + '/')) continue;
      const state = this.turns.get(key)!;
      this.turns.delete(key);
      for (const waiter of state.waiters.splice(0)) {
        waiter.signal?.removeEventListener('abort', waiter.onAbort);
        waiter.reject(new ApiError(40301, '会话任务已结束，子代理不再启动'));
      }
    }
  }
}
