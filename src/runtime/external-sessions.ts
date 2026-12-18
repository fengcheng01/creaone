import { basename } from 'node:path';
import { canonicalDirectory } from '../platform/paths.ts';
import type {
  ExternalSessionHarness, ExternalSessionImportResult, ExternalSessionMessage, ExternalSessionPreview,
  ExternalSessionRef, ExternalSessionSummary, Input,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { ExternalSessionMessageRecord, Store } from '../storage/db.ts';
import type { HarnessTurnSourceEvidence } from './harnesses/types.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';

const importMessageLimit = 2_000;
const importByteLimit = 8 * 1024 * 1024;
const importPageLimit = 100;
const importPageCap = 400;

export interface ExternalSessionContinuity {
  beginTurn(sessionId: string): () => void;
  verifyResume(
    sessionId: string,
    harnessId: ExternalSessionHarness,
    externalId: string,
    actualCwd: string,
    signal: AbortSignal,
  ): Promise<void>;
  captureCompletedTurn(
    sessionId: string,
    harnessId: ExternalSessionHarness,
    externalId: string,
    evidence: HarnessTurnSourceEvidence,
  ): Promise<ExternalSessionCompletedTurn | undefined>;
}

export interface ExternalSessionCompletedTurn {
  messages: ExternalSessionMessage[];
  userMessageId?: string;
  sourceRevision?: string;
  sourceCwd?: string;
}

function canonicalOptional(path: string | undefined) {
  if (!path) return undefined;
  try {
    return canonicalDirectory(path);
  } catch {
    return undefined;
  }
}

function normalizeLimit(value: number | undefined, fallback: number) {
  return Math.max(1, Math.min(100, value ?? fallback));
}

export class ExternalSessions implements ExternalSessionContinuity {
  private readonly store: Store;
  private readonly registry: HarnessRegistry;
  private readonly signal: AbortSignal;
  private readonly syncing = new Set<string>();
  private readonly resumeChecking = new Set<string>();
  private readonly activeTurns = new Set<string>();

  constructor(options: { store: Store; registry: HarnessRegistry; signal: AbortSignal }) {
    this.store = options.store;
    this.registry = options.registry;
    this.signal = options.signal;
  }

  private source(harnessId: ExternalSessionHarness) {
    const adapter = this.registry.get(harnessId);
    if (!adapter.externalSessions || adapter.externalSessions.harnessId !== harnessId) {
      throw new ApiError(40001, '当前引擎不支持只读导入本机会话');
    }
    return adapter.externalSessions;
  }

  private config(harnessId: ExternalSessionHarness) {
    return this.store.harnessConfig(harnessId) ?? {};
  }

  beginTurn(sessionId: string) {
    if (this.syncing.has(sessionId) || this.resumeChecking.has(sessionId) || this.activeTurns.has(sessionId)) {
      throw new ApiError(40901, '该会话正在同步原 Agent 历史，请稍后发送');
    }
    this.activeTurns.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeTurns.delete(sessionId);
    };
  }

  async withResumeCheck<T>(sessionId: string, work: () => Promise<T>) {
    if (this.syncing.has(sessionId) || this.resumeChecking.has(sessionId) || this.activeTurns.has(sessionId)) {
      throw new ApiError(40901, '该会话正在同步原 Agent 历史，请稍后发送');
    }
    this.resumeChecking.add(sessionId);
    try {
      return await work();
    } finally {
      this.resumeChecking.delete(sessionId);
    }
  }

  private async captureTurn(
    imported: NonNullable<ReturnType<Store['externalSessionImport']>>,
    evidence: HarnessTurnSourceEvidence,
  ): Promise<ExternalSessionCompletedTurn | undefined> {
    if (evidence.externalSessionId !== imported.sourceExternalId) return undefined;
    const source = this.source(imported.sourceHarness);
    if (!source.captureTurn) return undefined;
    const captured = await source.captureTurn(this.config(imported.sourceHarness), {
      profileKey: imported.sourceProfileKey,
      externalId: imported.sourceExternalId,
      knownMessageIds: [...this.store.externalSessionMessageIds(imported.sessionId)],
      evidence,
    }, this.signal);
    if (captured.summary.harnessId !== imported.sourceHarness ||
        captured.summary.externalId !== imported.sourceExternalId) {
      throw new ApiError(40901, '来源会话标识不一致，已停止登记本次续聊');
    }
    return this.completedTurn(imported, captured);
  }

  private completedTurn(
    imported: NonNullable<ReturnType<Store['externalSessionImport']>>,
    captured: {
      summary: ExternalSessionSummary;
      messages: ExternalSessionMessage[];
      userMessageId?: string;
      sourceRevision?: string;
    },
  ): ExternalSessionCompletedTurn | undefined {
    if (!captured.messages.length) return undefined;
    const userMessageId = captured.userMessageId &&
      captured.messages.some(message => message.role === 'user' && message.id === captured.userMessageId)
      ? captured.userMessageId : undefined;
    const sourceCwd = canonicalOptional(captured.summary.cwd) ?? imported.sourceCwd;
    return {
      messages: captured.messages,
      ...(userMessageId ? { userMessageId } : {}),
      ...(captured.sourceRevision ? { sourceRevision: captured.sourceRevision } : {}),
      ...(sourceCwd ? { sourceCwd } : {}),
    };
  }

  private async flushPending(sessionId: string) {
    for (const pending of this.store.pendingExternalSessionTurns(sessionId)) {
      const imported = this.store.externalSessionImport(sessionId);
      if (!imported || imported.sourceHarness !== pending.sourceHarness ||
          imported.sourceExternalId !== pending.sourceExternalId) continue;
      let evidence: HarnessTurnSourceEvidence;
      let local: Parameters<Store['recordExternalSessionTurn']>[2];
      try {
        evidence = JSON.parse(pending.evidenceJson) as HarnessTurnSourceEvidence;
        local = JSON.parse(pending.localJson) as Parameters<Store['recordExternalSessionTurn']>[2];
      } catch {
        this.store.deletePendingExternalSessionTurn(pending.id);
        throw new ApiError(40901, '待核对的外部会话记录已损坏，请保留本地历史并改从历史交接');
      }
      let captured: ExternalSessionCompletedTurn | undefined;
      try {
        captured = await this.captureTurn(imported, evidence);
      } catch {
        throw new ApiError(40901, '上一轮原线程消息暂时无法核对，请稍后重新同步；本地历史已保留');
      }
      if (!captured?.messages.length) {
        throw new ApiError(40901, '上一轮原线程消息尚未完整落盘，请稍后重新同步');
      }
      this.store.recordExternalSessionTurn(sessionId, captured.messages, {
        ...local,
        ...(captured.userMessageId ? { userSourceMessageId: captured.userMessageId } : {}),
      },
        captured.sourceRevision, captured.sourceCwd);
      this.store.deletePendingExternalSessionTurn(pending.id);
    }
  }

  private matchedWorkspace(cwd: string | undefined) {
    const target = canonicalOptional(cwd);
    if (!target) return undefined;
    for (const workspace of this.store.workspaces()) {
      if (workspace.kind !== 'coding' || !workspace.rootPath) continue;
      if (canonicalOptional(workspace.rootPath) === target) return workspace;
    }
    return undefined;
  }

  private withImported(session: ExternalSessionSummary): ExternalSessionSummary {
    const imported = this.store.externalSessionImportBySource(
      session.harnessId, session.profileKey, session.externalId);
    return imported ? { ...session, importedSessionId: imported.sessionId } : session;
  }

  async list(
    harnessId: ExternalSessionHarness,
    input: { query?: string; cursor?: string; limit?: number },
    signal: AbortSignal = this.signal,
  ) {
    const source = this.source(harnessId);
    const result = await source.list(this.config(harnessId), {
      ...(input.query?.trim() ? { query: input.query.trim() } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: normalizeLimit(input.limit, 30),
    }, AbortSignal.any([signal, this.signal]));
    return {
      sessions: result.sessions.map(session => this.withImported(session)),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async preview(
    ref: ExternalSessionRef,
    input: { cursor?: string; limit?: number } = {},
    signal: AbortSignal = this.signal,
  ): Promise<ExternalSessionPreview> {
    const source = this.source(ref.harnessId);
    const result = await source.read(this.config(ref.harnessId), {
      profileKey: ref.profileKey,
      externalId: ref.externalId,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: normalizeLimit(input.limit, 30),
    }, AbortSignal.any([signal, this.signal]));
    if (result.summary.harnessId !== ref.harnessId || result.summary.externalId !== ref.externalId) {
      throw new ApiError(40901, '来源会话标识不一致，请重新选择');
    }
    const matched = this.matchedWorkspace(result.summary.cwd);
    const warnings: string[] = [];
    let canResume = true;
    let resumeReason: string | undefined;
    if (result.summary.active === true) {
      canResume = false;
      resumeReason = '原会话仍在运行，请先关闭原窗口后再继续';
    } else if (!result.summary.cwdAvailable) {
      canResume = false;
      resumeReason = '原工作目录已不可用，只能导入历史或改从历史交接';
    } else if (result.summary.active === null) {
      warnings.push('无法确认原 CLI 是否已经关闭。继续原会话前请关闭原窗口；CreaOne 不提供跨应用运行锁。');
    }
    if (!matched && result.summary.cwdAvailable) {
      warnings.push('原目录尚未登记为工作区；导入时可确认登记，不会创建目录、复制仓库或检出分支。');
    }
    warnings.push('导入只包含可见文字历史，不包含工具活动、附件、原 CLI 权限、审批、MCP 或插件配置。');
    const imported = this.withImported(result.summary);
    return {
      ...imported,
      profileLabel: result.profileLabel,
      sourceRevision: result.sourceRevision,
      messages: result.messages,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      canResume,
      ...(resumeReason ? { resumeReason } : {}),
      ...(matched ? { matchedWorkspaceId: matched.id } : {}),
      warnings,
    };
  }

  async import(
    input: Input<'externalSessionImport'>,
    signal: AbortSignal = this.signal,
  ): Promise<ExternalSessionImportResult> {
    const existing = this.store.externalSessionImportBySource(
      input.harnessId, input.profileKey, input.externalId);
    if (existing?.resumeBound && input.mode !== 'resume') {
      throw new ApiError(40901, '该会话已绑定原 Agent 线程；如需同步原窗口新增历史，请选择「继续原会话」再导入');
    }
    const syncSessionId = existing?.sessionId;
    if (syncSessionId) {
      if (this.syncing.has(syncSessionId) || this.resumeChecking.has(syncSessionId) ||
          this.activeTurns.has(syncSessionId)) {
        throw new ApiError(40901, '该会话正在发送或同步原 Agent 历史，请稍后重试');
      }
      this.syncing.add(syncSessionId);
    }
    try {
      if (syncSessionId) await this.flushPending(syncSessionId);
      const source = this.source(input.harnessId);
      const combinedSignal = AbortSignal.any([signal, this.signal]);
      const records = existing
        ? this.store.externalSessionMessageRecords(existing.sessionId) : new Map();
      const legacyImported = existing
        ? this.store.externalSessionImportedMessages(existing.sessionId) : new Map();
      for (const record of records.values()) {
        const legacy = legacyImported.get(record.id);
        if (!record.content && legacy) record.content = legacy.content;
      }
      const expectedIds = new Set(records.keys());
      const scannedIds = new Set<string>();
      const plannedIds = new Set<string>();
      const messages: ExternalSessionMessage[] = [];
      let cursor = undefined as string | undefined;
      let first: Awaited<ReturnType<typeof source.read>> | undefined;
      let baselineRevision = '';
      let fullScan = false;
      let collectionClosed = false;
      let limited = false;
      let bytes = 0;
      let pages = 0;
      while (pages < importPageCap) {
        const page = await source.read(this.config(input.harnessId), {
          profileKey: input.profileKey,
          externalId: input.externalId,
          ...(cursor ? { cursor } : {}),
          limit: importPageLimit,
        }, combinedSignal);
        if (!first) {
          first = page;
          baselineRevision = page.sourceRevision;
        } else if (page.sourceRevision !== baselineRevision) {
          throw new ApiError(40901, '源会话在导入过程中发生变化，已停止写入，请重新预览后再导入');
        }
        for (const message of page.messages) {
          scannedIds.add(message.id);
          const record = records.get(message.id);
          if (record) {
            if (record.role !== message.role ||
                (record.content && record.content.trim() !== message.content.trim())) {
              throw new ApiError(40901, '源会话已改写已导入历史，已停止续接；请保留本地历史并改从历史交接');
            }
            if (record.bodySynced) continue;
            // 有本地事件映射的缺正文记录由 repairEventIds 一次补齐，不再新增第二条消息。
            if (record.eventId && record.content) continue;
          }
          if (plannedIds.has(message.id)) continue;
          if (collectionClosed) {
            limited = true;
            continue;
          }
          const messageBytes = Buffer.byteLength(message.content);
          if (messageBytes > importByteLimit) {
            throw new ApiError(40001, '来源会话包含超过 8 MiB 的单条消息，暂不支持直接导入');
          }
          if (messages.length >= importMessageLimit || bytes + messageBytes > importByteLimit) {
            collectionClosed = true;
            limited = true;
            continue;
          }
          plannedIds.add(message.id);
          messages.push(message);
          bytes += messageBytes;
        }
        pages++;
        if (!page.nextCursor) {
          fullScan = true;
          break;
        }
        cursor = page.nextCursor;
      }
      if (!first) throw new ApiError(40401, '来源会话没有可读取的内容');
      if (!fullScan) {
        throw new ApiError(40901, '来源会话超过一次可完整核对的 4 万条上限，请从历史交接避免漏掉旧消息');
      }
      if ([...expectedIds].some(id => !scannedIds.has(id))) {
        throw new ApiError(40901, '源会话已删除或截断了已导入历史，已停止续接；请保留本地历史并改从历史交接');
      }
      const repairGroups = new Map<string, ExternalSessionMessageRecord[]>();
      for (const record of records.values()) {
        if (record.bodySynced || !record.eventId) continue;
        const group = repairGroups.get(record.eventId) ?? [];
        group.push(record);
        repairGroups.set(record.eventId, group);
      }
      const repairEventIds = [...repairGroups].filter(([, group]) =>
        group.every(record => record.content.trim())).map(([eventId]) => eventId);
      const complete = !limited;
      const summary = first.summary;
      if (summary.harnessId !== input.harnessId || summary.externalId !== input.externalId) {
        throw new ApiError(40901, '来源会话标识不一致，请重新选择');
      }
      const canonicalCwd = canonicalOptional(summary.cwd);
      const matched = this.matchedWorkspace(summary.cwd);
      let workspace = existing ? this.store.workspace(this.store.session(existing.sessionId).workspaceId)
        : input.workspaceId ? this.store.workspace(input.workspaceId) : matched;
      let newWorkspace: { name: string; rootPath: string } | undefined;
      if (!workspace) {
        if (!input.createWorkspace || !summary.cwdAvailable || !canonicalCwd) {
          throw new ApiError(40901, '未找到匹配的工作区，请确认复用现有工作区或登记原目录');
        }
        newWorkspace = { name: basename(canonicalCwd) || '导入的工作区', rootPath: canonicalCwd };
      }
      if (input.mode === 'resume') {
        if (!summary.cwdAvailable || !canonicalCwd) {
          throw new ApiError(40901, '原工作目录已不可用，不能继续原会话，只能导入历史或从历史交接');
        }
        if (summary.active === true) {
          throw new ApiError(40901, '原会话仍在运行，请先关闭原窗口后再继续');
        }
        const workspaceRoot = workspace?.kind === 'coding' && workspace.rootPath
          ? canonicalOptional(workspace.rootPath)
          : newWorkspace ? canonicalOptional(newWorkspace.rootPath) : undefined;
        if (!workspaceRoot || workspaceRoot !== canonicalCwd) {
          throw new ApiError(40901, '原会话工作目录与所选工作区不一致，不能继续原线程');
        }
      }
      const workspaceName = newWorkspace?.name;
      const nextCursor = limited ? '0' : undefined;
      const stored = this.store.importExternalSession({
        sourceHarness: input.harnessId,
        profileKey: input.profileKey,
        externalId: input.externalId,
        ...(canonicalCwd ? { sourceCwd: canonicalCwd } : {}),
        sourceRevision: baselineRevision,
        ...(nextCursor ? { importedThrough: nextCursor } : {}),
        complete,
        mode: input.mode,
        title: summary.title,
        permissionMode: this.store.agentConfig().defaultPermissionMode,
        ...(summary.model ? { model: summary.model } : {}),
        sourceUpdatedAt: summary.updatedAt,
        ...(workspace ? { workspaceId: workspace.id } : {}),
        ...(newWorkspace ? { newWorkspace } : {}),
        messages,
        repairEventIds,
        receiverVersion: this.store.harnessReceiverVersion(input.harnessId),
        routeId: '',
      });
      const warnings: string[] = [];
      if (input.mode === 'history') {
        warnings.push('已导入可见文字历史；未继承原 CLI 的工具、权限、附件、MCP 或插件配置。');
      } else if (!complete) {
        warnings.push('历史尚未导入完整，暂未绑定原线程；再次导入同一会话完成剩余历史后再继续。');
      } else if (summary.active === null) {
        warnings.push('已绑定原会话；原 CLI 若仍打开，请先关闭它，避免两个应用同时写入。');
      }
      if (!complete) warnings.push('本次达到导入上限，可再次导入同一会话继续读取后续历史。');
      if (workspaceName && stored.createdWorkspace) {
        warnings.push(`已登记工作区「${workspaceName}」，未创建目录、复制仓库或检出分支。`);
      }
      return {
        session: this.store.session(stored.sessionId),
        workspace: this.store.workspace(stored.workspaceId),
        importedMessages: stored.importedMessages,
        totalImported: stored.totalImported,
        truncated: !complete,
        ...(nextCursor ? { nextCursor } : {}),
        resumeBound: stored.resumeBound,
        createdSession: stored.createdSession,
        createdWorkspace: stored.createdWorkspace,
        warnings,
      };
    } finally {
      if (syncSessionId) this.syncing.delete(syncSessionId);
    }
  }

  async verifyResume(
    sessionId: string,
    harnessId: ExternalSessionHarness,
    externalId: string,
    actualCwd: string,
    signal: AbortSignal = this.signal,
  ) {
    const imported = this.store.externalSessionImport(sessionId);
    if (!imported || !imported.resumeBound || imported.sourceHarness !== harnessId ||
        imported.sourceExternalId !== externalId) return;
    const source = this.source(harnessId);
    const result = await source.read(this.config(harnessId), {
      profileKey: imported.sourceProfileKey,
      externalId: imported.sourceExternalId,
      limit: 1,
    }, AbortSignal.any([signal, this.signal]));
    if (result.summary.active === true) {
      throw new ApiError(40901, '原 Agent 会话正在运行，请先关闭原窗口后再继续');
    }
    if (!result.summary.cwdAvailable) {
      throw new ApiError(40901, '原 Agent 会话的工作目录已不可用，无法静默续接；请改从历史交接');
    }
    const cwd = canonicalOptional(result.summary.cwd);
    const importedCwd = canonicalOptional(imported.sourceCwd);
    if (!cwd || !importedCwd || cwd !== importedCwd) {
      throw new ApiError(40901, '原 Agent 会话的工作目录已变化，无法静默续接；请重新导入或改从历史交接');
    }
    const sentCwd = canonicalOptional(actualCwd);
    if (!sentCwd || sentCwd !== cwd) {
      throw new ApiError(40901, '当前会话工作区与原 Agent 会话目录不一致，已停止续接；请在原目录的编码工作区打开该会话');
    }
    if (result.sourceRevision !== imported.sourceRevision) {
      throw new ApiError(40901, '源会话在导入后已有变化，已停止续接；请重新导入同一会话并选择「继续原会话」同步新增历史，若历史已被改写或截断则改从历史交接');
    }
  }

  async captureCompletedTurn(
    sessionId: string,
    harnessId: ExternalSessionHarness,
    externalId: string,
    evidence: HarnessTurnSourceEvidence,
  ): Promise<ExternalSessionCompletedTurn | undefined> {
    const imported = this.store.externalSessionImport(sessionId);
    if (!imported || !imported.resumeBound || imported.sourceHarness !== harnessId ||
        imported.sourceExternalId !== externalId ||
        evidence.externalSessionId !== externalId) return undefined;
    if (!evidence.nativeTurnId && !evidence.messages?.length) return undefined;
    const source = this.source(harnessId);
    if (!source.captureTurn) return undefined;
    const captured = await source.captureTurn(this.config(harnessId), {
      profileKey: imported.sourceProfileKey,
      externalId: imported.sourceExternalId,
      knownMessageIds: [...this.store.externalSessionMessageIds(sessionId)],
      evidence,
    }, this.signal);
    if (captured.summary.harnessId !== harnessId || captured.summary.externalId !== externalId) {
      throw new ApiError(40901, '来源会话标识不一致，已停止登记本次续聊');
    }
    return this.completedTurn(imported, captured);
  }
}
