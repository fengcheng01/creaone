import type { BotProfile, BotUsageSummary } from '../shared/project-control.ts';

export function botUsageDay(date: Date, timeZone: string) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function summarizeBotUsage(
  bot: Pick<BotProfile, 'id' | 'timezone' | 'dailyTokenBudget' | 'dailyCallBudget' |
    'dailyDurationMsBudget' | 'dailyCostBudgetUsd' | 'budgetExceededAction'>,
  records: Array<Record<string, unknown>>,
  date = new Date(),
): BotUsageSummary {
  const day = botUsageDay(date, bot.timezone);
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let durationMs = 0;
  let knownCost = 0;
  let costUnknown = 0;
  for (const record of records) {
    const number = (key: string) => typeof record[key] === 'number' && Number.isFinite(record[key])
      ? record[key] as number : 0;
    calls += number('calls');
    inputTokens += number('inputTokens');
    outputTokens += number('outputTokens');
    durationMs += number('elapsedMs');
    if (typeof record.costUsd === 'number' && Number.isFinite(record.costUsd)) knownCost += record.costUsd;
    else costUnknown += 1;
  }
  const tokens = inputTokens + outputTokens;
  const tokensExceeded = bot.dailyTokenBudget !== undefined && tokens >= bot.dailyTokenBudget;
  const callsExceeded = bot.dailyCallBudget !== undefined && calls >= bot.dailyCallBudget;
  const durationExceeded = bot.dailyDurationMsBudget !== undefined && durationMs >= bot.dailyDurationMsBudget;
  const costExceeded = bot.dailyCostBudgetUsd === undefined
    ? false : costUnknown > 0 ? null : knownCost >= bot.dailyCostBudgetUsd;
  const costBudgetUnverifiable = bot.dailyCostBudgetUsd !== undefined && costUnknown > 0;
  return {
    botId: bot.id, day, timezone: bot.timezone, calls, inputTokens, outputTokens, durationMs,
    cost: {
      amountUsd: costUnknown > 0 ? null : Math.round(knownCost * 100_000_000) / 100_000_000,
      status: costUnknown > 0 ? 'unknown' : 'known',
      unknownRecords: costUnknown,
    },
    budgets: {
      tokens: { used: tokens, limit: bot.dailyTokenBudget ?? null, exceeded: tokensExceeded },
      calls: { used: calls, limit: bot.dailyCallBudget ?? null, exceeded: callsExceeded },
      durationMs: { used: durationMs, limit: bot.dailyDurationMsBudget ?? null, exceeded: durationExceeded },
      costUsd: {
        used: costUnknown > 0 ? null : knownCost,
        limit: bot.dailyCostBudgetUsd ?? null,
        exceeded: costExceeded,
      },
    },
    exceeded: tokensExceeded || callsExceeded || durationExceeded || costExceeded === true || costBudgetUnverifiable,
    action: bot.budgetExceededAction,
  };
}
