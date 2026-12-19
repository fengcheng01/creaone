import { basename } from 'node:path';
import { canonicalDirectory } from '../platform/paths.ts';
import type {
  ExternalSessionCapturedMessage, ExternalSessionHarness, ExternalSessionImportResult, ExternalSessionMessage, ExternalSessionPreview,
  ExternalSessionRef, ExternalSessionSummary, Input,
} from '../shared/contract.ts';
import { isClaudeCodeInternalTranscriptMessage } from '../../common/claude-transcript.ts';
import { ApiError } from '../shared/errors.ts';
import type { ExternalSessionMessageRecord, ExternalSessionScan, Store } from '../storage/db.ts';
import type {
  ExternalSessionReadResult,
  HarnessTurnSourceEvidence,
} from './harnesses/types.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';

const importMessageLimit = 2_000;
const importByteLimit = 8 * 1024 * 1024;
const importPageLimit = 100;
// 不恢复旧的 400 页限制；正常长会话可继续增长，同时给异常来源一个资源边界。
const importScanPageLimit = 10_000;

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
  messages: ExternalSessionCapturedMessage[];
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

function normalizedLineEndings(value: string) {
  return value.replace(/\r\n?/gu, '\n');
}

function hasPrefixedPrompt(source: string, local: string) {
  const incoming = normalizedLineEndings(source);
  const visible = normalizedLineEndings(local);
  return Boolean(visible) &&
    incoming.length > visible.length + 2 &&
    incoming.endsWith(`\n\n${visible}`);
}

export class ExternalSessions implements ExternalSessionContinuity {
  private readonly store: Store;
  private readonly registry: HarnessRegistry;
  private readonly signal: AbortSignal;
  private readonly syncing = new Set<string>();
  private readonly importingSources = new Set<string>();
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

  /**
   * 顺序读完来源当前历史。重复游标和超长无止境分页都明确失败，避免同步锁
   * 长期占用；页码上限高于正常大历史所需的数量。
   */
  private async collectSourceHistory(
    read: (cursor?: string) => Promise<ExternalSessionReadResult>,
    first: ExternalSessionReadResult,
  ): Promise<ExternalSessionMessage[]> {
    const collected = new Map<string, ExternalSessionMessage>();
    for (const message of first.messages) collected.set(message.id, message);
    const seenCursors = new Set<string>();
    let cursor = first.nextCursor;
    let pageCount = 1;
    while (cursor) {
      if (seenCursors.has(cursor)) {
        throw new ApiError(40901, '源会话分页游标发生循环，已停止读取并保留当前历史');
      }
      if (pageCount >= importScanPageLimit) {
        throw new ApiError(40901, '源会话分页超过安全读取上限，已停止同步并保留当前历史');
      }
      seenCursors.add(cursor);
      pageCount += 1;
      const page = await read(cursor);
      if (page.sourceRevision !== first.sourceRevision) {
        throw new ApiError(40901, '源会话在导入过程中发生变化，已停止写入，请重新预览后再导入');
      }
      for (const message of page.messages) {
        const previous = collected.get(message.id);
        if (previous && (previous.role !== message.role ||
            previous.content !== message.content)) {
          throw new ApiError(40901, '源会话对同一条消息返回了不同内容，已停止写入');
        }
        collected.set(message.id, message);
      }
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) {
        throw new ApiError(40901, '源会话分页游标发生循环，已停止读取并保留当前历史');
      }
    }
    return [...collected.values()];
  }

  /**
   * 导入只需要核对已登记消息并收集本次额度内的新消息，不要求每批都重读
   * 尚未导入的尾部。只有来源声明版本覆盖完整历史且版本未变时，才复用上次
   * 保存的前缀和游标；其余来源仍会逐页核对全部已登记消息。
   */
  private async collectImportHistory(
    read: (cursor?: string) => Promise<ExternalSessionReadResult>,
    first: ExternalSessionReadResult,
    input: {
      sourceHarness: ExternalSessionHarness;
      knownIds: Set<string>;
      records: Map<string, ExternalSessionMessageRecord>;
      cached?: ExternalSessionScan;
      trustCachedPrefix: boolean;
    },
  ): Promise<{
    messages: ExternalSessionMessage[];
    complete: boolean;
    scanComplete: boolean;
    nextCursor?: string;
    reused: boolean;
  }> {
    const collected = new Map<string, ExternalSessionMessage>();
    const seenCursors = new Set<string>();
    const plannedIds = new Set<string>();
    let plannedCount = 0;
    let plannedBytes = 0;
    let capacityClosed = false;
    let skippedForCapacity = false;
    let scannedPages = 1;
    let sourceEnded = false;

    const addMessage = (message: ExternalSessionMessage) => {
      if (Buffer.byteLength(message.content) > importByteLimit) {
        throw new ApiError(40001, '来源会话包含超过 8 MiB 的单条消息，暂不支持直接导入');
      }
      const previous = collected.get(message.id);
      if (previous) {
        if (previous.role !== message.role || previous.content !== message.content) {
          throw new ApiError(40901, '源会话对同一条消息返回了不同内容，已停止写入');
        }
        return;
      }
      collected.set(message.id, message);
      const internalClaudeEvent = input.sourceHarness === 'claude-code' &&
        isClaudeCodeInternalTranscriptMessage(message.content);
      const needsImport = !internalClaudeEvent && input.records.get(message.id)?.bodySynced !== true;
      if (!needsImport || plannedIds.has(message.id)) return;
      const messageBytes = Buffer.byteLength(message.content);
      if (capacityClosed ||
          plannedCount >= importMessageLimit ||
          plannedBytes + messageBytes > importByteLimit) {
        capacityClosed = true;
        skippedForCapacity = true;
        return;
      }
      plannedIds.add(message.id);
      plannedCount += 1;
      plannedBytes += messageBytes;
      if (plannedCount >= importMessageLimit || plannedBytes >= importByteLimit) capacityClosed = true;
    };
    const allKnownScanned = () =>
      input.knownIds.size === 0 || [...input.knownIds].every(id => collected.has(id));

    let cursor: string | undefined;
    if (input.cached && input.trustCachedPrefix && input.cached.complete !== false) {
      for (const message of input.cached.messages) addMessage(message);
      // 完整且受版本保护的缓存不需要继续追尾；调用方已核对首屏前缀和元数据。
      return {
        messages: [...collected.values()],
        complete: !skippedForCapacity,
        scanComplete: true,
        reused: true,
      };
    }
    if (input.cached && input.trustCachedPrefix && input.cached.nextCursor) {
      for (const message of input.cached.messages) addMessage(message);
      cursor = input.cached.nextCursor;
    } else {
      for (const message of first.messages) addMessage(message);
      cursor = first.nextCursor;
    }
    if (!cursor) sourceEnded = true;

    while (cursor && !(capacityClosed && allKnownScanned())) {
      if (seenCursors.has(cursor)) {
        throw new ApiError(40901, '源会话分页游标发生循环，已停止读取并保留当前历史');
      }
      if (scannedPages >= importScanPageLimit) {
        throw new ApiError(40901, '源会话分页超过安全读取上限，已停止同步并保留当前历史');
      }
      seenCursors.add(cursor);
      scannedPages += 1;
      const page = await read(cursor);
      if (page.sourceRevision !== first.sourceRevision) {
        throw new ApiError(40901, '源会话在导入过程中发生变化，已停止写入，请重新预览后再导入');
      }
      for (const message of page.messages) addMessage(message);
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) {
        throw new ApiError(40901, '源会话分页游标发生循环，已停止读取并保留当前历史');
      }
      if (!cursor) sourceEnded = true;
    }

    const complete = sourceEnded && !skippedForCapacity;
    return {
      messages: [...collected.values()],
      complete,
      scanComplete: sourceEnded,
      ...(!complete && cursor && !skippedForCapacity ? { nextCursor: cursor } : {}),
      reused: false,
    };
  }

  private assertConfirmedHistoryOrder(
    records: Map<string, ExternalSessionMessageRecord>,
    previous: ExternalSessionScan | undefined,
    current: ExternalSessionMessage[],
  ) {
    const confirmedRecords = [...records.values()].filter(record => record.bodySynced);
    if (confirmedRecords.length < 2) return;
    const confirmedIds = new Set(confirmedRecords.map(record => record.id));
    const cachedOrder = previous?.messages
      .filter(message => confirmedIds.has(message.id))
      .map(message => message.id) ?? [];
    let previousOrder: string[];
    if (confirmedRecords.every(record => record.sourcePosition !== undefined)) {
      previousOrder = [...confirmedRecords]
        .sort((left, right) => left.sourcePosition! - right.sourcePosition!)
        .map(record => record.id);
    } else if (cachedOrder.length > 0) {
      // 扫描缓存之后本地捕获的新轮次通常还没有进入旧缓存。保留已核实的
      // 缓存顺序，再按来源位置或对应事件顺序追加，不能退回数据库 rowid。
      const ordered = [...cachedOrder];
      const seen = new Set(ordered);
      const remaining = confirmedRecords
        .filter(record => !seen.has(record.id))
        .sort((left, right) => {
          const leftPosition = left.sourcePosition ?? left.eventSeq ?? Number.POSITIVE_INFINITY;
          const rightPosition = right.sourcePosition ?? right.eventSeq ?? Number.POSITIVE_INFINITY;
          return leftPosition - rightPosition;
        });
      ordered.push(...remaining.map(record => record.id));
      previousOrder = ordered;
    } else {
      previousOrder = [...confirmedRecords]
        .sort((left, right) => {
          const leftPosition = left.sourcePosition ?? left.eventSeq ?? Number.POSITIVE_INFINITY;
          const rightPosition = right.sourcePosition ?? right.eventSeq ?? Number.POSITIVE_INFINITY;
          return leftPosition - rightPosition;
        })
        .map(record => record.id);
    }
    const positions = new Map(current.map((message, position) => [message.id, position]));
    let lastPosition = -1;
    for (const id of previousOrder) {
      const position = positions.get(id);
      if (position === undefined || position < lastPosition) {
        throw new ApiError(40901, '源会话已重排已导入历史，已停止续接；请保留本地历史并改从历史交接');
      }
      lastPosition = position;
    }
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
      messages: ExternalSessionCapturedMessage[];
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

  private async capturePendingTurns(sessionId: string) {
    const pendingCaptures: Array<{
      pending: ReturnType<Store['pendingExternalSessionTurns']>[number];
      local: Parameters<Store['recordExternalSessionTurn']>[2];
      captured: ExternalSessionCompletedTurn;
    }> = [];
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
      if (local.assistantContent?.trim() &&
          !captured.messages.some(message => message.role === 'assistant' && message.content.trim())) {
        throw new ApiError(40901, '上一轮原线程回复尚未完整落盘，请稍后重新同步');
      }
      pendingCaptures.push({ pending, local, captured });
    }
    return pendingCaptures;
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
      messages: ref.harnessId === 'claude-code'
        ? result.messages.filter(message => !isClaudeCodeInternalTranscriptMessage(message.content))
        : result.messages,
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
    const sourceKey = `${input.harnessId}\0${input.profileKey}\0${input.externalId}`;
    if (this.importingSources.has(sourceKey)) {
      throw new ApiError(40901, '该来源会话正在执行另一次导入，请稍后重试');
    }
    this.importingSources.add(sourceKey);
    let syncSessionId: string | undefined;
    let syncingAdded = false;
    try {
      const existing = this.store.externalSessionImportBySource(
        input.harnessId, input.profileKey, input.externalId);
      if (existing?.resumeBound && input.mode !== 'resume') {
        throw new ApiError(40901, '该会话已绑定原 Agent 线程；如需同步原窗口新增历史，请选择「继续原会话」再导入');
      }
      syncSessionId = existing?.sessionId;
      if (syncSessionId) {
        if (this.syncing.has(syncSessionId) || this.resumeChecking.has(syncSessionId) ||
            this.activeTurns.has(syncSessionId)) {
          throw new ApiError(40901, '该会话正在发送或同步原 Agent 历史，请稍后重试');
        }
        this.syncing.add(syncSessionId);
        syncingAdded = true;
      }
      const source = this.source(input.harnessId);
      const combinedSignal = AbortSignal.any([signal, this.signal]);
      const config = this.config(input.harnessId);
      const cached = this.store.externalSessionScan(input.harnessId, input.profileKey, input.externalId);
      let baselineRevision = '';
      const read = (cursor: string | undefined, limit = importPageLimit) => source.read(config, {
        profileKey: input.profileKey,
        externalId: input.externalId,
        ...(cursor ? { cursor } : {}),
        limit,
        ...(cursor && baselineRevision ? { baselineRevision } : {}),
      }, combinedSignal);
      const first = await read(undefined);
      baselineRevision = first.sourceRevision;
      const summary = first.summary;
      if (summary.harnessId !== input.harnessId || summary.externalId !== input.externalId) {
        throw new ApiError(40901, '来源会话标识不一致，请重新选择');
      }
      const initialRecords = existing
        ? this.store.externalSessionMessageRecords(existing.sessionId)
        : new Map<string, ExternalSessionMessageRecord>();
      const cacheMetadataMatches = Boolean(cached && baselineRevision &&
        cached.sourceRevision === baselineRevision &&
        cached.sourceUpdatedAt === summary.updatedAt &&
        canonicalOptional(cached.sourceCwd) === canonicalOptional(summary.cwd));
      const firstMatchesCachedPrefix = Boolean(cached &&
        first.messages.length <= cached.messages.length &&
        first.messages.every((message, index) => {
          const saved = cached.messages[index];
          return saved?.id === message.id && saved.role === message.role && saved.content === message.content;
        }));
      const exactWholeHistory = Boolean(cached && !first.nextCursor &&
        first.messages.length === cached.messages.length && firstMatchesCachedPrefix);
      const revisionCoversHistory = first.sourceRevisionCoversHistory === true ||
        source.sourceRevisionCoversHistory === true;
      const trustCachedPrefix = Boolean(cached && cacheMetadataMatches &&
        firstMatchesCachedPrefix &&
        (exactWholeHistory || revisionCoversHistory));
      const collected = await this.collectImportHistory(read, first, {
        sourceHarness: input.harnessId,
        knownIds: new Set(initialRecords.keys()),
        records: initialRecords,
        cached,
        trustCachedPrefix,
      });
      const {
        messages: scanMessages,
        complete: collectedComplete,
        scanComplete,
        nextCursor: scanNextCursor,
        reused: reusedScan,
      } = collected;
      const baselineScan: ExternalSessionScan = {
        sourceRevision: baselineRevision,
        sourceUpdatedAt: summary.updatedAt,
        ...(canonicalOptional(summary.cwd) ? { sourceCwd: canonicalOptional(summary.cwd) } : {}),
        messages: scanMessages,
        complete: scanComplete,
        ...(scanNextCursor ? { nextCursor: scanNextCursor } : {}),
      };
      const expectedIds = new Set(initialRecords.keys());
      const scannedIds = new Set(scanMessages.map(message => message.id));
      const scanById = new Map(scanMessages.map(message => [message.id, message]));
      if ([...expectedIds].some(id => !scannedIds.has(id))) {
        throw new ApiError(40901, '源会话已删除或截断了已导入历史，已停止续接；请保留本地历史并改从历史交接');
      }
      this.assertConfirmedHistoryOrder(initialRecords, cached, scanMessages);
      const legacyReview = {
        blockedIds: new Set<string>(),
        unverifiableIds: new Set<string>(),
        ambiguous: 0,
      };
      const mergeContent = (value: string) => normalizedLineEndings(value).trim().replace(/\n+/gu, '');
      const validateRecords = () => {
        if (!existing) return;
        const records = this.store.externalSessionMessageRecords(existing.sessionId);
        const legacyImported = this.store.externalSessionImportedMessages(existing.sessionId);
        for (const record of records.values()) {
          const legacy = legacyImported.get(record.id);
          if (!record.content && legacy && legacy.role === record.role) record.content = legacy.content;
          const current = scanById.get(record.id);
          if (!current) {
            throw new ApiError(40901, '源会话已删除或截断了已导入历史，已停止续接；请保留本地历史并改从历史交接');
          }
          if (current.role !== record.role) {
            throw new ApiError(40901, '源会话已改写已导入历史，已停止续接；请保留本地历史并改从历史交接');
          }
          if (!record.content) {
            if (record.bodySynced) legacyReview.unverifiableIds.add(record.id);
            continue;
          }
          const stored = normalizedLineEndings(record.content);
          const incoming = normalizedLineEndings(current.content);
          const same = stored === incoming;
          // 只允许明确的同 ID 前缀补全；把正文换成另一个前缀或无关内容仍是历史改写。
          const completion = !record.bodySynced && incoming.startsWith(stored);
          if (!same && !completion) {
            throw new ApiError(40901, '源会话已改写已导入历史，已停止续接；请保留本地历史并改从历史交接');
          }
        }
      };
      validateRecords();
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

      // 补核待处理轮次、重新校验历史和提交导入必须在同一事务中完成。
      // 任何失败都回滚，来源版本和待核对状态不会只推进一半。
      const pendingCaptures = syncSessionId ? await this.capturePendingTurns(syncSessionId) : [];
      const committed = this.store.transaction(() => {
        for (const { pending, local, captured } of pendingCaptures) {
          if (captured.sourceRevision && captured.sourceRevision !== baselineRevision) {
            throw new ApiError(40901, '源会话在补核期间发生变化，已停止写入，请重新同步');
          }
          const recorded = this.store.recordExternalSessionTurn(syncSessionId!, captured.messages, {
            ...local,
            ...(captured.userMessageId ? { userSourceMessageId: captured.userMessageId } : {}),
          });
          if (local.assistantContent?.trim() && !recorded.assistantComplete) {
            // 前缀正文已经映射到原事件，但版本和待核对状态保持不动，等来源正文补全。
            throw new ApiError(40901, '上一轮原线程回复仍在补全，请稍后重新同步');
          }
          this.store.deletePendingExternalSessionTurn(pending.id);
        }
        validateRecords();
        if (existing) {
          this.assertConfirmedHistoryOrder(
            this.store.externalSessionMessageRecords(existing.sessionId),
            cached,
            scanMessages,
          );
        }

        let records = existing
          ? this.store.externalSessionMessageRecords(existing.sessionId) : new Map<string, ExternalSessionMessageRecord>();
        const legacyImported = existing
          ? this.store.externalSessionImportedMessages(existing.sessionId) : new Map();
        for (const record of records.values()) {
          const legacy = legacyImported.get(record.id);
          if (!record.content && legacy && legacy.role === record.role) {
            record.content = legacy.content;
            // 旧版本迁移只补了“已同步”标记，没有把已核实正文留在消息表。
            // 发送前的最终核验会直接读这张表，因此校验成功后必须在事务内回填。
            this.store.run(`UPDATE external_session_messages SET content=?
              WHERE session_id=? AND source_item_id=? AND content IS NULL AND body_synced=1`,
            legacy.content, existing!.sessionId, record.id);
          }
        }
        if (existing) {
          const localEvents = this.store.externalSessionLocalEvents(existing.sessionId).flatMap(event => {
            try {
              const payload = JSON.parse(event.payloadJson) as { content?: unknown; turnId?: unknown };
              return typeof payload.content === 'string' ? [{
                id: event.id,
                role: event.role,
                content: payload.content,
                ...(typeof payload.turnId === 'string' && payload.turnId
                  ? { turnId: payload.turnId } : {}),
              }] : [];
            } catch {
              return [];
            }
          });
          const mapped = new Set([...records.values()].flatMap(record => record.eventId ? [record.eventId] : []));
          const localEventById = new Map(localEvents.map(event => [event.id, event]));
          const bindLegacy = (
            record: ExternalSessionMessageRecord,
            sourceMessage: ExternalSessionMessage,
            candidate: (typeof localEvents)[number],
            role: 'user' | 'assistant',
          ) => {
            const sourceContent = mergeContent(sourceMessage.content);
            const localContent = mergeContent(candidate.content);
            if (!sourceContent) return false;
            if (localContent.length > sourceContent.length && localContent.startsWith(sourceContent)) {
              // 本地正文比来源当前返回值完整。它可能是来源尚未写完的半段，
              // 不能把现有完整事件截短，也不能凭这份残缺回读推进版本。
              throw new ApiError(40901, '源会话回复尚未完整落盘，已保留本地正文，请稍后重新同步');
            }
            const complete = role === 'user'
              ? normalizedLineEndings(sourceMessage.content) === normalizedLineEndings(candidate.content) ||
                hasPrefixedPrompt(sourceMessage.content, candidate.content)
              : localContent === sourceContent || sourceContent.startsWith(localContent);
            if (!complete) return false;
            this.store.bindLegacyExternalSessionMessage(
              existing.sessionId, record.id, candidate.id, sourceMessage.content, true);
            Object.assign(record, {
              content: sourceMessage.content, bodySynced: true, eventId: candidate.id,
            });
            mapped.add(candidate.id);
            return true;
          };
          const needsLegacyBinding = (record: ExternalSessionMessageRecord) =>
            record.origin === 'local' && !record.bodySynced && !record.eventId && !record.content;
          const compatible = (
            sourceMessage: ExternalSessionMessage,
            localEvent: (typeof localEvents)[number],
          ) => {
            if (sourceMessage.role !== localEvent.role) return false;
            const sourceContent = mergeContent(sourceMessage.content);
            const localContent = mergeContent(localEvent.content);
            return normalizedLineEndings(sourceMessage.content) === normalizedLineEndings(localEvent.content) ||
              (sourceMessage.role === 'user' &&
                hasPrefixedPrompt(sourceMessage.content, localEvent.content)) ||
              (sourceMessage.role === 'assistant' && localContent.length > 0 &&
                (sourceContent.startsWith(localContent) || localContent.startsWith(sourceContent)));
          };

          // 旧库迁移先恢复用户提问与本地事件的关系，再沿该提问的 turnId 匹配回答。
          for (const record of records.values()) {
            if (!needsLegacyBinding(record) || record.role !== 'user') continue;
            const sourceMessage = scanById.get(record.id);
            if (!sourceMessage) continue;
            const candidates = localEvents.filter(event =>
              !mapped.has(event.id) && compatible(sourceMessage, event));
            const exact = candidates.filter(event =>
              normalizedLineEndings(event.content) === normalizedLineEndings(sourceMessage.content));
            const prefixed = candidates.filter(event =>
              hasPrefixedPrompt(sourceMessage.content, event.content));
            const best = exact.length ? exact : prefixed;
            if (best.length > 1) {
              legacyReview.ambiguous += 1;
              legacyReview.blockedIds.add(record.id);
              continue;
            }
            if (best[0]) bindLegacy(record, sourceMessage, best[0], 'user');
          }

          // 用户提问有歧义时，它之后直到下一个用户提问前的回答都属于该轮。
          // 这些回答也必须整体保留为待核对状态，不能绕开未绑定提问继续导入。
          let owningSourceUser: string | undefined;
          for (const message of scanMessages) {
            if (message.role === 'user') {
              owningSourceUser = message.id;
            } else if (owningSourceUser && legacyReview.blockedIds.has(owningSourceUser)) {
              legacyReview.blockedIds.add(message.id);
            }
          }

          const previousSourceUser = new Map<string, string>();
          let sourceUserId: string | undefined;
          for (const message of scanMessages) {
            if (message.role === 'user') {
              sourceUserId = message.id;
            } else if (sourceUserId) {
              previousSourceUser.set(message.id, sourceUserId);
            }
          }
          for (const record of records.values()) {
            if (!needsLegacyBinding(record) || record.role !== 'assistant') continue;
            if (legacyReview.blockedIds.has(record.id)) continue;
            const sourceMessage = scanById.get(record.id);
            if (!sourceMessage) continue;
            const sourceUserRecord = previousSourceUser.has(record.id)
              ? records.get(previousSourceUser.get(record.id)!) : undefined;
            const turnId = sourceUserRecord?.eventId
              ? localEventById.get(sourceUserRecord.eventId)?.turnId : undefined;
            if (!turnId) continue;
            const candidates = localEvents.filter(event =>
              !mapped.has(event.id) && event.turnId === turnId &&
              compatible(sourceMessage, event));
            const sourceContent = mergeContent(sourceMessage.content);
            const exact = candidates.filter(event =>
              mergeContent(event.content) === sourceContent);
            const best = exact.length ? exact : candidates;
            if (best.length > 1) {
              legacyReview.ambiguous += 1;
              legacyReview.blockedIds.add(record.id);
              continue;
            }
            if (best[0]) bindLegacy(record, sourceMessage, best[0], 'assistant');
          }
          records = this.store.externalSessionMessageRecords(existing.sessionId);
        }

        const plannedIds = new Set<string>();
        const messages: ExternalSessionMessage[] = [];
        let collectionClosed = false;
        let limited = false;
        let visibleCount = 0;
        let bytes = 0;
        for (const message of scanMessages) {
          if (legacyReview.blockedIds.has(message.id)) {
            // 多个同文事件都在同一轮时无法可靠判断归属；保留本地历史，等待人工核对。
            continue;
          }
          const record = records.get(message.id);
          if (record?.bodySynced) continue;
          if (record?.eventId && record.content &&
              mergeContent(message.content).length < mergeContent(record.content).length) continue;
          if (plannedIds.has(message.id)) continue;
          const internalClaudeEvent = input.harnessId === 'claude-code' &&
            isClaudeCodeInternalTranscriptMessage(message.content);
          if (!internalClaudeEvent) {
            if (collectionClosed) {
              limited = true;
              continue;
            }
            const messageBytes = Buffer.byteLength(message.content);
            if (visibleCount >= importMessageLimit || bytes + messageBytes > importByteLimit) {
              collectionClosed = true;
              limited = true;
              continue;
            }
            visibleCount++;
            bytes += messageBytes;
          }
          plannedIds.add(message.id);
          messages.push(message);
        }
        const repairGroups = new Map<string, ExternalSessionMessageRecord[]>();
        for (const record of records.values()) {
          if (record.bodySynced || !record.eventId) continue;
          const group = repairGroups.get(record.eventId) ?? [];
          group.push(record);
          repairGroups.set(record.eventId, group);
        }
        const repairEventIds = [...repairGroups].filter(([, group]) =>
          group.every(record => record.content.trim() ||
            Boolean(scanById.get(record.id)?.content.trim())))
          .map(([eventId]) => eventId);
        const complete = collectedComplete && !limited &&
          legacyReview.ambiguous === 0 && legacyReview.unverifiableIds.size === 0;
        if (!reusedScan) {
          this.store.saveExternalSessionScan(input.harnessId, input.profileKey, input.externalId, baselineScan);
        }
        for (const message of messages) {
          if (!records.get(message.id)?.eventId) continue;
          this.store.run(`UPDATE external_session_messages SET content=?,body_synced=0
            WHERE session_id=? AND source_item_id=?`, message.content.trim(), existing!.sessionId, message.id);
        }
        const nextCursor = !complete ? '0' : undefined;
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
          sourcePositions: new Map(scanMessages.map(
            (message, position) => [message.id, position] as const,
          )),
          repairEventIds,
          receiverVersion: this.store.harnessReceiverVersion(input.harnessId),
          routeId: '',
        });
        return { stored, complete, limited, legacyReview };
      });
      const { stored, complete, limited } = committed;
      const workspaceName = newWorkspace?.name;
      const nextCursor = !complete ? '0' : undefined;
      const warnings: string[] = [];
      if (legacyReview.ambiguous > 0) {
        warnings.push('旧版本地消息存在多个同轮候选，无法可靠判断对应关系；已保留原记录并暂停续接，请核对后改从历史交接');
      }
      if (legacyReview.unverifiableIds.size > 0) {
        warnings.push('旧版本地消息缺少可核实的原生正文，已保留原记录并暂停续接，请核对后改从历史交接');
      }
      const reviewPaused = legacyReview.ambiguous > 0 || legacyReview.unverifiableIds.size > 0;
      if (input.mode === 'history') {
        warnings.push('已导入可见文字历史；未继承原 CLI 的工具、权限、附件、MCP 或插件配置。');
      } else if (!complete && !reviewPaused) {
        warnings.push('历史尚未导入完整，暂未绑定原线程；再次导入同一会话完成剩余历史后再继续。');
      } else if (stored.resumeBound && summary.active === null) {
        warnings.push('已绑定原会话；原 CLI 若仍打开，请先关闭它，避免两个应用同时写入。');
      }
      if (limited) warnings.push('本次达到导入上限，可再次导入同一会话继续读取后续历史。');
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
      if (syncingAdded && syncSessionId) this.syncing.delete(syncSessionId);
      this.importingSources.delete(sourceKey);
    }
  }

  async verifyResume(
    sessionId: string,
    harnessId: ExternalSessionHarness,
    externalId: string,
    actualCwd: string,
    signal: AbortSignal = this.signal,
    options: { fullHistory?: boolean } = {},
  ) {
    const imported = this.store.externalSessionImport(sessionId);
    if (!imported || !imported.resumeBound || imported.sourceHarness !== harnessId ||
        imported.sourceExternalId !== externalId) return;
    const source = this.source(harnessId);
    const config = this.config(harnessId);
    let baselineRevision = '';
    const read = (cursor?: string) => source.read(config, {
      profileKey: imported.sourceProfileKey,
      externalId: imported.sourceExternalId,
      ...(cursor ? { cursor } : {}),
      limit: importPageLimit,
      ...(cursor && baselineRevision ? { baselineRevision } : {}),
    }, AbortSignal.any([signal, this.signal]));
    const result = await read();
    baselineRevision = result.sourceRevision;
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
    if (result.sourceRevisionCoversHistory === true || source.sourceRevisionCoversHistory === true || options.fullHistory === false) return;

    // Codex/Claude 的版本号目前主要来自元数据摘要。版本相同也可能隐藏历史
    // 缩短或中段改写，因此直接续接和排队续接前都重新顺序核对完整历史。
    const currentMessages = await this.collectSourceHistory(read, result);
    const recordMap = this.store.externalSessionMessageRecords(sessionId);
    this.assertConfirmedHistoryOrder(
      recordMap,
      this.store.externalSessionScan(imported.sourceHarness, imported.sourceProfileKey, imported.sourceExternalId),
      currentMessages,
    );
    const records = [...recordMap.values()];
    if (records.length !== currentMessages.length) {
      throw new ApiError(40901, '源会话历史与已导入记录不一致或已截断，已停止续接；请重新同步并核对后再继续');
    }
    const recordsById = new Map(records.map(record => [record.id, record]));
    for (const message of currentMessages) {
      const record = recordsById.get(message.id);
      if (!record || !record.bodySynced || record.role !== message.role ||
          normalizedLineEndings(record.content) !== normalizedLineEndings(message.content)) {
        throw new ApiError(40901, '源会话历史与已导入记录不一致，已停止续接；请重新同步并核对后再继续');
      }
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
