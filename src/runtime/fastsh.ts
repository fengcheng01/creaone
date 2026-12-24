import { ApiError } from '../shared/errors.ts';
import type { FastshAccelerationStatus, Risk } from '../shared/contract.ts';
import type { McpManager } from '../tools/mcp-manager.ts';
import {
  countFastshCommands, fastshKillConfirmed, fastshReportedDurationMs, isWindowsPathWithin, normalizeFastshInput,
  normalizeWindowsPath, parseFastshRunResult, parseFastshToolCall, resolveFastshCwd, type FastshRootConfiguration,
} from '../tools/fastsh-protocol.ts';
import {
  assessShellCommand, fastshReadOnlyEligibility, usesReadOnlyGit, verifyGitRepositoryMetadata,
} from '../tools/shell-tool.ts';
import type { Store } from '../storage/db.ts';
import { realHostPath } from '../platform/paths.ts';

export type FastshStatus = FastshAccelerationStatus;

export type FastshScope = {
  /** 当前实际执行目录；Worker 下是映射后的 Worktree，而不是主工作区。 */
  cwd: string;
  /** 明确的编码工作区根；个人空间的用户 HOME 必须传 null，不能被当作项目自动授权。 */
  workspaceRoot: string | null;
  worktreeRoot?: string;
  /** 隔离 Worktree 对应的主仓库根，用于校验 gitdir/commondir；主工作区为空。 */
  repoRoot?: string;
  protectedHome: string;
  sessionId?: string;
  turnId?: string;
};

export type FastshExecutionMetadata = {
  backend: 'fastsh' | 'native';
  durationMs?: number;
  commandCount?: number;
  fallbackReason?: string;
  failedCount?: number;
  skippedCount?: number;
};

export type FastshToolAssessment = {
  riskLevel: Risk;
  commandOrPath: string;
  guardrail?: 'hard_deny' | 'force_confirm';
  guardrailReason?: string;
  allowSession?: boolean;
  outsideWorkspace?: boolean;
  blockedReason?: string;
  commandCount?: number;
  normalizedInput?: Record<string, unknown>;
};

const fastshGuidanceText = [
  '当前 Windows 环境已启用 fastsh MCP 终端加速。',
  '适合的只读搜索、文本/日志/JSON 分析、Git 状态查询优先交给 fastsh：单条用 run，多个独立查询用 run_batch，只有确实需要保持进程状态时才用 session，并在结束时 kill。',
  'PowerShell 专用语法、写入命令和未确认兼容的命令继续使用原生终端；执行状态不明确时不要重试可能写入的命令。',
].join(' ');

function posixSingleQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function fastshReadOnlyCommand(command: string, cwd: string, projectRoot = cwd) {
  const match = /^(\s*)git(?=\s|$)([\s\S]*)$/u.exec(command);
  if (!match) return command;
  const normalized = normalizeWindowsPath(projectRoot, undefined);
  if (!normalized.ok || !normalized.path) return command;
  const path = normalized.path;
  const separator = path.lastIndexOf('\\');
  const parent = separator > 2 ? path.slice(0, separator) : path.slice(0, 3);
  const noExternalDiff = /^\s+(?:diff|show)(?=\s|$)/u.test(match[2]) ? ' --no-ext-diff --no-textconv' : '';
  return `${match[1]}GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=NUL GIT_ATTR_NOSYSTEM=1 `
    + `GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_PAGER=cat GIT_TERMINAL_PROMPT=0 `
    + `GIT_CEILING_DIRECTORIES=${posixSingleQuote(parent)} git --no-pager `
    + `-c core.fsmonitor=false -c core.untrackedCache=false -c core.pager=cat${noExternalDiff}${match[2]}`;
}

/** Windows 上对齐真实目录，防止工作区内的 junction/symlink 指向外部；其他平台保持纯词法结果。 */
function canonicalWindowsPath(path: string): string | undefined {
  if (process.platform !== 'win32') return path;
  try {
    const normalized = normalizeWindowsPath(realHostPath(path), undefined);
    return normalized.ok ? normalized.path : undefined;
  } catch {
    return undefined;
  }
}

function configuredRootAllows(root: FastshRootConfiguration, path: string) {
  if (root.kind === 'none') return true;
  if (root.kind === 'invalid') return false;
  const configured = canonicalWindowsPath(root.root);
  const target = canonicalWindowsPath(path);
  return Boolean(configured && target && isWindowsPathWithin(configured, target));
}

function rootReason(root: FastshRootConfiguration) {
  return root.kind === 'invalid' ? root.reason : 'fastsh 配置的 --root 或 FASTSH_ROOT 不覆盖当前工作目录';
}

function normalizedScope(scope: FastshScope) {
  const roots = [scope.cwd, ...(scope.worktreeRoot ? [scope.worktreeRoot] : []),
    ...(scope.workspaceRoot ? [scope.workspaceRoot] : [])];
  const normalized: string[] = [];
  for (const root of roots) {
    const parsed = normalizeWindowsPath(root, undefined);
    if (!parsed.ok || !parsed.path) return undefined;
    const canonical = canonicalWindowsPath(parsed.path);
    if (!canonical) return undefined;
    normalized.push(canonical);
  }
  return {
    cwd: normalized[0],
    ...(scope.worktreeRoot ? { worktreeRoot: normalized[1] } : {}),
    ...(scope.workspaceRoot ? { workspaceRoot: normalized[scope.worktreeRoot ? 2 : 1] } : {}),
  };
}

function cwdWithinScope(path: string, scope: FastshScope) {
  const roots = normalizedScope(scope);
  const canonical = canonicalWindowsPath(path);
  if (!roots || !canonical || !isWindowsPathWithin(roots.cwd, canonical)) return false;
  if (roots.worktreeRoot && !isWindowsPathWithin(roots.worktreeRoot, canonical)) return false;
  if (roots.workspaceRoot && !isWindowsPathWithin(roots.workspaceRoot, canonical)) return false;
  return true;
}

export class FastshRuntime {
  private readonly mcp: McpManager;
  private readonly store: Store;
  private readonly platform: NodeJS.Platform;

  constructor(options: { mcp: McpManager; store: Store; platform?: NodeJS.Platform }) {
    this.mcp = options.mcp;
    this.store = options.store;
    this.platform = options.platform ?? process.platform;
  }

  private preferenceEnabled() {
    return this.store.agentConfig().fastshAccelerationEnabled === true;
  }

  private providersForScope(scope: FastshScope) {
    if (this.platform !== 'win32') return [];
    const normalized = normalizedScope(scope);
    if (!normalized) return [];
    if (normalized.workspaceRoot && !isWindowsPathWithin(normalized.workspaceRoot, normalized.cwd)) return [];
    if (normalized.worktreeRoot && !isWindowsPathWithin(normalized.worktreeRoot, normalized.cwd)) return [];
    const providers = this.mcp.fastshProviders();
    return providers.filter(provider => {
      const root = provider.root;
      if (root.kind === 'invalid') return false;
      if (root.kind === 'absolute' && !configuredRootAllows(root, normalized.cwd)) return false;
      return normalized.worktreeRoot === undefined || isWindowsPathWithin(normalized.worktreeRoot, normalized.cwd);
    });
  }

  status(): FastshStatus {
    if (this.platform !== 'win32') return { supported: false, enabled: false, state: 'unsupported' };
    const enabled = this.preferenceEnabled();
    const providers = this.mcp.fastshProviders();
    const usable = providers.filter(provider => provider.root.kind !== 'invalid');
    if (!enabled && (providers.length || this.mcp.fastshConnectionErrors().length)) {
      return {
        supported: true, enabled: false, state: 'disabled',
        ...(usable[0] ? { serverName: usable[0].serverName, tools: usable[0].tools.map(tool => tool.name) } : {}),
        reason: '用户已关闭 fastsh 终端加速',
      };
    }
    if (usable.length) {
      return {
        supported: true, enabled, state: enabled ? 'available' : 'disabled',
        serverName: usable[0].serverName, tools: usable[0].tools.map(tool => tool.name),
      };
    }
    const invalidRoot = providers.find(provider => provider.root.kind === 'invalid');
    if (invalidRoot?.root.kind === 'invalid') {
      return {
        supported: true, enabled, state: 'error', serverName: invalidRoot.serverName,
        reason: invalidRoot.root.reason,
      };
    }
    const errors = this.mcp.fastshConnectionErrors();
    if (errors.length) {
      return { supported: true, enabled, state: 'error', serverName: errors[0].serverName, reason: errors[0].message };
    }
    return {
      supported: true, enabled, state: 'unconfigured',
      reason: '未发现已连接且工具定义符合 fastsh 官方协议的 MCP 服务',
    };
  }

  guidance(scope: FastshScope) {
    if (this.platform !== 'win32' || !this.preferenceEnabled() || !scope.workspaceRoot) return '';
    return this.providersForScope(scope).length ? fastshGuidanceText : '';
  }

  private providerForCall(scope: FastshScope, cwds: string[]):
    ReturnType<McpManager['fastshProviders']>[number] | undefined {
    if (this.platform !== 'win32' || !normalizedScope(scope)) return undefined;
    const providers = this.mcp.fastshProviders();
    for (const provider of providers) {
      if (cwds.every(cwd => configuredRootAllows(provider.root, cwd))) return provider;
    }
    return providers[0];
  }

  assessToolCall(toolName: string, input: unknown, scope: FastshScope): FastshToolAssessment {
    const effective = normalizeFastshInput(toolName, input, scope.cwd);
    if (this.platform !== 'win32' || !this.preferenceEnabled()) {
      return {
        riskLevel: 'L3', commandOrPath: `fastsh ${toolName}（当前已禁用）`,
        guardrail: 'force_confirm', allowSession: false, commandCount: 0,
        blockedReason: 'fastsh 加速仅在已开启的 Windows 环境可用',
        normalizedInput: effective,
      };
    }
    const parsed = parseFastshToolCall(toolName, effective);
    if (!parsed.ok) {
      return {
        riskLevel: 'L3', commandOrPath: `${toolName}（fastsh 参数无法验证）`,
        allowSession: false, blockedReason: `fastsh 参数与官方协议不匹配，调用已拒绝：${parsed.reason}`,
        commandCount: 0, normalizedInput: effective,
      };
    }
    const call = parsed.call;
    const commandCount = countFastshCommands(call);
    if (call.kind === 'session' && call.action !== 'start') {
      if (call.action === 'list') {
        return {
          riskLevel: 'L1', commandOrPath: `fastsh session list · ${call.action}`,
          commandCount: 0, normalizedInput: effective,
        };
      }
      return {
        riskLevel: 'L3', commandOrPath: `fastsh session ${call.action} ${call.id ?? ''}`,
        guardrail: 'force_confirm', allowSession: false, commandCount: 0, normalizedInput: effective,
        guardrailReason: 'fastsh session 状态操作须逐次确认，并校验会话归属当前工作目录',
      };
    }

    type Unit = { command: string; cwd?: string; label: string; cwdKey: number };
    const units: Unit[] = call.kind === 'run'
      ? [{ command: call.command, cwd: call.cwd, label: 'run', cwdKey: -1 }]
      : call.kind === 'run_batch'
        ? call.jobs.map(job => ({
          command: job.command, cwd: job.cwd ?? call.cwd,
          label: job.id ? `job:${job.id}` : `#${job.index + 1}`, cwdKey: job.index + 1,
        }))
        : [{ command: call.command!, cwd: call.cwd, label: 'session start', cwdKey: -1 }];
    const normalized = normalizedScope(scope);
    let risk: Risk = 'L1';
    let guardrail: FastshToolAssessment['guardrail'];
    let guardrailReason: string | undefined;
    let blockedReason: string | undefined;
    let outsideWorkspace = false;
    let gitCheckRequired = false;
    const descriptions: string[] = [];
    const resolvedCwds = new Map<number, string>();
    if (call.kind === 'run_batch') {
      const topCwd = resolveFastshCwd(call.cwd, scope.cwd);
      if (!topCwd.ok || !topCwd.path) {
        blockedReason = `fastsh run_batch 的 cwd 无法验证：${topCwd.ok ? '缺少路径' : topCwd.reason}`;
      } else if (!normalized || !cwdWithinScope(topCwd.path, scope)) {
        blockedReason = 'fastsh run_batch 的 cwd 超出当前实际工作目录';
      } else {
        const canonicalCwd = canonicalWindowsPath(topCwd.path);
        const provider = canonicalCwd ? this.providerForCall(scope, [canonicalCwd]) : undefined;
        if (!provider) blockedReason = '没有覆盖当前工作目录的已验证 fastsh 服务';
        else if (!canonicalCwd || !configuredRootAllows(provider.root, canonicalCwd)) blockedReason = rootReason(provider.root);
        else resolvedCwds.set(0, canonicalCwd);
      }
    }
    for (const unit of units) {
      if (blockedReason) break;
      const cwd = resolveFastshCwd(unit.cwd, scope.cwd);
      if (!cwd.ok) {
        blockedReason = `fastsh ${unit.label} 的 cwd 无法验证：${cwd.reason}`;
        break;
      }
      if (!cwd.path) {
        blockedReason = `fastsh ${unit.label} 的 cwd 无法验证`;
        break;
      }
      if (!normalized || !cwdWithinScope(cwd.path, scope)) {
        blockedReason = `fastsh ${unit.label} 的 cwd 超出当前实际工作目录`;
        break;
      }
      const canonicalCwd = canonicalWindowsPath(cwd.path);
      if (!canonicalCwd) {
        blockedReason = `fastsh ${unit.label} 的 cwd 无法解析真实路径`;
        break;
      }
      resolvedCwds.set(unit.cwdKey, canonicalCwd);
      const provider = this.providerForCall(scope, [canonicalCwd]);
      if (!provider || !configuredRootAllows(provider.root, canonicalCwd)) {
        blockedReason = provider
          ? rootReason(provider.root)
          : '没有覆盖当前工作目录的已验证 fastsh 服务';
        break;
      }
      const shell = assessShellCommand(unit.command, canonicalCwd, scope.protectedHome, scope.worktreeRoot);
      if (shell.guardrail === 'none' && shell.riskLevel === 'L1' && usesReadOnlyGit(unit.command)) gitCheckRequired = true;
      descriptions.push(`${unit.label} @ ${canonicalCwd}: ${unit.command}`);
      outsideWorkspace ||= shell.outsideWorkspace;
      const rank: Record<Risk, number> = { L1: 1, L2: 2, L3: 3 };
      if (rank[shell.riskLevel] > rank[risk]) risk = shell.riskLevel;
      if (shell.guardrail === 'hard_deny') {
        guardrail = 'hard_deny';
        guardrailReason = shell.guardrailReason;
      } else if (shell.guardrail === 'force_confirm' && guardrail !== 'hard_deny') {
        guardrail = 'force_confirm';
        guardrailReason = shell.guardrailReason;
      }
    }
    if (!blockedReason) {
      // 用户 HOME 不是项目根：个人空间即使命令静态只读，也不能仅凭“只读”自动免审。
      if (!scope.workspaceRoot && risk === 'L1') risk = 'L2';
      if (call.kind === 'session' && risk === 'L1') risk = 'L2';
    }
    if (!blockedReason && gitCheckRequired) {
      // 与原生只读 Git 查询共用仓库元数据检查；不通过时拒绝调用，而不是降级为审批。
      const gitCwd = normalized?.cwd ?? canonicalWindowsPath(scope.cwd);
      const worktreeRoot = scope.worktreeRoot ? canonicalWindowsPath(scope.worktreeRoot) : undefined;
      const repoRoot = scope.repoRoot ? canonicalWindowsPath(scope.repoRoot) : undefined;
      if (!gitCwd) blockedReason = 'Git 仓库根目录无法验证';
      else {
        try {
          verifyGitRepositoryMetadata(gitCwd, scope.protectedHome,
            worktreeRoot && repoRoot ? { worktreeRoot, repoRoot } : undefined);
        } catch (error) {
          blockedReason = error instanceof ApiError ? error.message : 'Git 仓库元数据未通过安全检查';
        }
      }
    }
    let normalizedInput = effective;
    const normalizesCwd = call.kind !== 'session' || call.action === 'start';
    if (!blockedReason && normalizesCwd) {
      const topLevelCwd = resolvedCwds.get(call.kind === 'run_batch' ? 0 : -1);
      if (topLevelCwd && effective && typeof effective === 'object' && !Array.isArray(effective)) {
        const next: Record<string, unknown> = { ...effective, cwd: topLevelCwd };
        if (call.kind === 'run_batch' && Array.isArray(effective.jobs)) {
          const cmdsOffset = Array.isArray(effective.cmds) ? effective.cmds.length : 0;
          next.jobs = effective.jobs.map((value, index) => {
            const job = value && typeof value === 'object' && !Array.isArray(value)
              ? value as Record<string, unknown> : value;
            const resolved = resolvedCwds.get(cmdsOffset + index + 1);
            return job && typeof job === 'object' && !Array.isArray(job) && Object.hasOwn(job, 'cwd') && resolved
              ? { ...job, cwd: resolved }
              : job;
          });
        }
        normalizedInput = next;
      }
    }
    return {
      riskLevel: blockedReason ? 'L3' : risk,
      commandOrPath: descriptions.length ? `fastsh ${descriptions.join(' ; ')}` : `fastsh ${toolName}`,
      ...(guardrail ? { guardrail } : {}),
      ...(guardrailReason ? { guardrailReason } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      outsideWorkspace,
      allowSession: false,
      commandCount,
      normalizedInput,
    };
  }

  private async executeRun(command: string, cwd: string, timeoutMs: number, scope: FastshScope, signal: AbortSignal) {
    if (this.platform !== 'win32' || !this.preferenceEnabled() || !scope.workspaceRoot) {
      return { attempted: false as const, fallbackReason: 'fastsh 未启用或当前不是可自动授权的 Windows 项目工作区' };
    }
    const canonicalCwd = canonicalWindowsPath(cwd);
    if (!canonicalCwd) return { attempted: false as const, fallbackReason: '当前工作目录无法解析真实路径' };
    const canonicalWorktree = scope.worktreeRoot ? canonicalWindowsPath(scope.worktreeRoot) : undefined;
    if (scope.worktreeRoot && !canonicalWorktree) {
      return { attempted: false as const, fallbackReason: '当前 Worktree 无法解析真实路径' };
    }
    const canonicalWorkspace = canonicalWindowsPath(scope.workspaceRoot);
    if (!canonicalWorkspace) {
      return { attempted: false as const, fallbackReason: '当前项目工作区无法解析真实路径' };
    }
    const projectRoot = canonicalWorktree ?? canonicalWorkspace;
    const compatibility = fastshReadOnlyEligibility(command, canonicalCwd, scope.protectedHome, canonicalWorktree);
    if (!compatibility.eligible) return { attempted: false as const, fallbackReason: compatibility.reason };
    if (usesReadOnlyGit(command)) {
      // 原生 L1 只读 Git 的元数据检查必须在自动路由前执行；未通过时交回原生终端（同样会拒绝）。
      const canonicalRepo = scope.repoRoot ? canonicalWindowsPath(scope.repoRoot) : undefined;
      try {
        verifyGitRepositoryMetadata(projectRoot, scope.protectedHome,
          canonicalWorktree && canonicalRepo ? { worktreeRoot: canonicalWorktree, repoRoot: canonicalRepo } : undefined);
      } catch {
        return { attempted: false as const, fallbackReason: 'Git 仓库元数据未通过安全检查，交回原生终端' };
      }
    }
    const providers = this.providersForScope({ ...scope, cwd: canonicalCwd })
      .filter(item => configuredRootAllows(item.root, canonicalCwd));
    const provider = providers.find(item => item.riskLevel === 'L1');
    if (!provider) {
      if (providers.length) {
        return { attempted: false as const, fallbackReason: 'fastsh 服务风险等级不是 L1，交回原生终端执行' };
      }
      const root = this.mcp.fastshProviders()[0]?.root;
      return { attempted: false as const, fallbackReason: root ? rootReason(root) : 'fastsh 当前不可用' };
    }
    const started = Date.now();
    let result: unknown;
    try {
      result = await this.mcp.callFastsh(provider.serverId, 'run', {
        cmd: fastshReadOnlyCommand(command, canonicalCwd, projectRoot), cwd: canonicalCwd,
        timeout_ms: Math.min(110_000, Math.max(100, timeoutMs)),
      }, signal, {
        sessionId: scope.sessionId, turnId: scope.turnId, workspaceRoot: scope.workspaceRoot,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      const code = error instanceof ApiError ? error.code : 0;
      if (code === 40401 || code === 40901 || code === 40301) {
        return { attempted: false as const, fallbackReason: 'fastsh 在调用前已不可用' };
      }
      throw error;
    }
    const isError = (result as { isError?: boolean } | null)?.isError === true;
    const parsed = parseFastshRunResult(result);
    const text = parsed.text;
    if (isError && /(?:^|\n)shell parse error:/iu.test(text)) {
      return { attempted: true as const, fallback: true as const, fallbackReason: 'fastsh 明确返回 shell parse error，命令未开始' };
    }
    const durationMs = fastshReportedDurationMs(result) ?? Date.now() - started;
    let cleanupFailed = false;
    if (parsed.sessionId) {
      // 自动路由只接受可立即结束的短查询；若 fastsh 已把手尾转成会话，立即终止并等待清理回执。
      try {
        const killed = await this.mcp.callFastsh(provider.serverId, 'session', { action: 'kill', id: parsed.sessionId },
          AbortSignal.timeout(5_000), { sessionId: scope.sessionId, turnId: scope.turnId, workspaceRoot: scope.workspaceRoot });
        cleanupFailed = !fastshKillConfirmed(killed, parsed.sessionId);
      } catch {
        cleanupFailed = true;
      }
    }
    return {
      attempted: true as const, fallback: false as const,
      output: {
        stdout: cleanupFailed && parsed.sessionId
          ? `${text}\n[creaone: fastsh session ${parsed.sessionId} 未确认终止，请在 fastsh 中检查]`
          : text,
        stderr: '', exitCode: parsed.exitCode, signal: null,
        timedOut: parsed.timedOut, truncated: parsed.truncated,
      },
      execution: { backend: 'fastsh' as const, durationMs, commandCount: 1 },
    };
  }

  async executeReadOnlyShell(command: string, timeoutMs: number, scope: FastshScope, signal: AbortSignal):
    Promise<
      | { attempted: false; fallbackReason: string }
      | { attempted: true; fallback: false; output: Record<string, unknown>; execution: FastshExecutionMetadata }
      | { attempted: true; fallback: true; fallbackReason: string }
    > {
    try {
      return await this.executeRun(command, scope.cwd, timeoutMs, scope, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }
}
