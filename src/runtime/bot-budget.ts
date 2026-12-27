import type { BotProfile, BotUsageSummary } from '../shared/project-control.ts';
import type { TaskUsage } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { Store } from '../storage/db.ts';
import { ProjectControlRepository } from '../storage/project-control-repository.ts';
import { botUsageDay, summarizeBotUsage } from './bot-usage.ts';
import type { TaskUsageTracker } from './task-usage.ts';

type Reservation = {
  id: string;
  botId: string;
  key: string;
  sessionId?: string;
  turnId?: string;
  startedAt: number;
};

type ObservedUsage = {
  botId: string;
  usageDay: string;
  revision: number;
  usage: Record<string, unknown>;
};

export type BotBudgetReservation = Pick<Reservation, 'id' | 'botId' | 'sessionId' | 'turnId'>;

/** 所有 Bot 执行入口共用一份实时预算口径；内存预占只覆盖异步落库窗口，不替代持久化用量。 */
export class BotBudgetController {
  private readonly store: Store;
  private readonly writer?: DatabaseWriter;
  private readonly taskUsage?: TaskUsageTracker;
  private readonly repository: ProjectControlRepository;
  private readonly reservations = new Map<string, Reservation>();
  private readonly observed = new Map<string, ObservedUsage>();

  constructor(options: { store: Store; writer?: DatabaseWriter; taskUsage?: TaskUsageTracker }) {
    this.store = options.store;
    this.writer = options.writer;
    this.taskUsage = options.taskUsage;
    this.repository = new ProjectControlRepository(options.store);
  }

  private activeSnapshots(botId: string): TaskUsage[] {
    if (!this.taskUsage) return [];
    const sessions = new Set(this.store.all<{ sessionId: string }>(
      'SELECT session_id AS sessionId FROM bot_sessions WHERE bot_id=?', botId,
    ).map(row => row.sessionId));
    return this.taskUsage.activeForSessions(sessions);
  }

  usage(botId: string, date = new Date()): BotUsageSummary {
    const bot = this.repository.bot(botId);
    return this.usageFor(bot, date);
  }

  private usageFor(bot: BotProfile, date: Date): BotUsageSummary {
    const day = botUsageDay(date, bot.timezone);
    const records = new Map<string, Record<string, unknown>>();
    const stored = this.store.all<{
      sessionId: string; turnId: string; usageJson: string;
    }>(
      `SELECT session_id AS sessionId, turn_id AS turnId, usage_json AS usageJson
       FROM bot_usage_turns WHERE bot_id=? AND usage_day=?`,
      bot.id, day,
    );
    for (const row of stored) {
      try {
        records.set(`turn:${row.sessionId}:${row.turnId}`,
          JSON.parse(row.usageJson) as Record<string, unknown>);
      } catch {
        records.set(`turn:${row.sessionId}:${row.turnId}`, {});
      }
    }
    for (const active of this.activeSnapshots(bot.id)) {
      records.set(`turn:${active.sessionId}:${active.turnId}`, {
        calls: active.calls,
        inputTokens: active.inputTokens,
        outputTokens: active.outputTokens,
        elapsedMs: active.elapsedMs,
      });
    }

    const from = new Date(date.getTime() - 2 * 24 * 60 * 60_000).toISOString();
    const to = new Date(date.getTime() + 2 * 24 * 60 * 60_000).toISOString();
    const consultations = this.store.all<{
      id: string; inputTokens: number | null; outputTokens: number | null;
      durationMs: number; createdAt: string;
    }>(
      `SELECT id, input_tokens AS inputTokens, output_tokens AS outputTokens,
        duration_ms AS durationMs, created_at AS createdAt
       FROM bot_consultations WHERE bot_id=? AND created_at>=? AND created_at<=?`,
      bot.id, from, to,
    );
    for (const item of consultations) {
      if (botUsageDay(new Date(item.createdAt), bot.timezone) !== day) continue;
      records.set(`consult:${item.id}`, {
        calls: 1,
        inputTokens: item.inputTokens ?? 0,
        outputTokens: item.outputTokens ?? 0,
        elapsedMs: item.durationMs,
      });
    }
    for (const [key, item] of this.observed) {
      if (item.botId !== bot.id || item.usageDay !== day) continue;
      records.set(key, item.usage);
    }
    for (const reservation of this.reservations.values()) {
      if (reservation.botId !== bot.id) continue;
      if (botUsageDay(new Date(reservation.startedAt), bot.timezone) !== day) continue;
      const current = records.get(reservation.key);
      records.set(reservation.key, {
        ...(current ?? {}),
        calls: Math.max(typeof current?.calls === 'number' ? current.calls : 0, 1),
        elapsedMs: Math.max(
          typeof current?.elapsedMs === 'number' ? current.elapsedMs : 0,
          Math.max(0, Date.now() - reservation.startedAt),
        ),
      });
    }
    return summarizeBotUsage(bot, [...records.values()], date);
  }

  reserve(botId: string, input: {
    sessionId?: string; turnId?: string; consultationId?: string;
  }): BotBudgetReservation {
    const bot = this.repository.bot(botId);
    if (!bot.enabled) throw new ApiError(40301, '该 Bot 已停用');
    if (this.usageFor(bot, new Date()).exceeded) {
      throw new ApiError(42901, `Bot 今日用量已超过预算或费用无法确认（${botUsageDay(new Date(), bot.timezone)}，${bot.timezone}），已阻止新执行`);
    }
    const key = input.consultationId
      ? `consult:${input.consultationId}`
      : `turn:${input.sessionId}:${input.turnId}`;
    const existing = [...this.reservations.values()].find(item => item.botId === botId && item.key === key);
    if (existing) return { id: existing.id, botId, sessionId: existing.sessionId, turnId: existing.turnId };
    const reservation: Reservation = {
      id: input.consultationId ?? `${input.sessionId}:${input.turnId}`,
      botId, key, startedAt: Date.now(),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
    };
    this.reservations.set(`${botId}:${key}`, reservation);
    return { id: reservation.id, botId, sessionId: reservation.sessionId, turnId: reservation.turnId };
  }

  release(reservation: BotBudgetReservation | undefined) {
    if (!reservation) return;
    for (const [key, current] of this.reservations) {
      if (current.botId === reservation.botId && current.id === reservation.id) {
        this.reservations.delete(key);
      }
    }
  }

  /** 对普通轮次在校验失败、空闲释放或终态后回收预占；有 TaskUsage 时先缓存最终快照，消除落库窗口。 */
  settle(reservation: BotBudgetReservation | undefined) {
    if (!reservation?.sessionId || !reservation.turnId) {
      this.release(reservation);
      return;
    }
    const usage = this.taskUsage?.list(reservation.sessionId, [reservation.turnId])
      .find(item => item.turnId === reservation.turnId);
    if (usage) {
      this.cacheObserved({
        botId: reservation.botId,
        sessionId: reservation.sessionId,
        turnId: reservation.turnId,
        usage: {
          calls: usage.calls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          elapsedMs: usage.elapsedMs,
        },
        revision: usage.revision,
      });
    }
    this.release(reservation);
  }

  noteTaskUsage(input: {
    botId: string;
    sessionId: string;
    turnId: string;
    usage: Record<string, unknown>;
    revision: number;
  }): Promise<void> {
    const bot = this.repository.bot(input.botId);
    const usageDay = botUsageDay(new Date(), bot.timezone);
    this.cacheObserved({ ...input, usageDay });
    const operation = {
      type: 'recordBotUsage' as const,
      botId: input.botId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      usageDay,
      timezone: bot.timezone,
      usage: input.usage,
      revision: input.revision,
      updatedAt: new Date().toISOString(),
    };
    const persisted = this.writer
      ? this.writer.run(operation)
      : Promise.resolve(this.repository.recordBotUsage(operation));
    return persisted.then(() => {
      const key = `turn:${input.sessionId}:${input.turnId}`;
      const current = this.observed.get(key);
      if (current?.revision === input.revision) this.observed.delete(key);
    }).catch(() => {
      // 内存观察值保留到下一次成功写入；预算判断不能因日志落库失败退回旧值。
    });
  }

  private cacheObserved(input: {
    botId: string; sessionId: string; turnId: string;
    usageDay?: string; usage: Record<string, unknown>; revision: number;
  }) {
    const usageDay = input.usageDay ?? botUsageDay(new Date(), this.repository.bot(input.botId).timezone);
    const key = `turn:${input.sessionId}:${input.turnId}`;
    const current = this.observed.get(key);
    if (current && current.revision > input.revision) return;
    this.observed.set(key, {
      botId: input.botId, usageDay, revision: input.revision, usage: input.usage,
    });
    if (this.observed.size <= 4_096) return;
    const oldest = this.observed.keys().next().value;
    if (oldest !== undefined) this.observed.delete(oldest);
  }
}
