import { createHash, randomUUID } from 'node:crypto';
import { opendirSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { fileInfo, isPortablePathSegment, workspacePath } from '../platform/paths.ts';
import type {
  Input, VersionCleanupRecord, VersionReminderChannel, VersionReminderHistoryEntry,
  VersionScheduleHistoryEntry, VersionScheduleRun, VersionStorage, VersionStorageFile,
  VersionStorageReminder, VersionStorageSchedule, VersionStorageSession,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';

type Candidate = {
  sessionId: string;
  path: string;
  bytes: number;
  identity: string;
  files: string[];
};
type Bucket = Omit<VersionStorageFile, 'sessionId' | 'sessionTitle'>;
type SessionScan = {
  id: string;
  title: string;
  keep: number;
  days: number;
  backups: number;
  contents: number;
  protectedBytes: number;
  count: number;
  candidates: Candidate[];
  files: Map<string, Bucket>;
  incomplete: boolean;
};

const stale = () => new ApiError(40901, '版本或清理范围已变化，请刷新后重新确认');
const selectedKey = (sessionId: string, path: string) => sessionId + '\u0000' + path;
const hour = 60 * 60 * 1000;
const minute = 60 * 1000;
export const versionScheduleMaxRetries = 3;
const retryDelays = [minute, 5 * minute, 15 * minute] as const;
const timeFormatCache = new Map<string, Intl.DateTimeFormat>();

type ScheduleRow = {
  enabled: number;
  mode: string;
  intervalHours: number;
  dailyTime: string;
  timeZone: string;
  quotaOnly: number;
  notify: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastResultJson: string | null;
  retryCount: number;
  retryScheduledFor: string | null;
};

export function versionScheduleRetryDelay(attempt: number): number {
  return retryDelays[Math.min(retryDelays.length, Math.max(1, Math.trunc(attempt))) - 1];
}

function isValidTimeZone(value: string) {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function localTimeZone() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isValidTimeZone(zone) ? zone : 'UTC';
}

function effectiveTimeZone(value: string | undefined) {
  const zone = value?.trim() ?? '';
  return isValidTimeZone(zone) ? zone : localTimeZone();
}

function zonedParts(timestamp: number, timeZone: string) {
  let format = timeFormatCache.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    timeFormatCache.set(timeZone, format);
  }
  const values: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(timestamp))) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return {
    year: values.year, month: values.month, day: values.day,
    hour: values.hour === 24 ? 0 : values.hour, minute: values.minute, second: values.second,
  };
}

function offsetAt(timestamp: number, timeZone: string) {
  const value = zonedParts(timestamp, timeZone);
  const localAsUtc = Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute, value.second);
  return localAsUtc - Math.floor(timestamp / 1000) * 1000;
}

function wallTimeCandidates(year: number, month: number, day: number, targetHour: number,
  targetMinute: number, timeZone: string) {
  const nominal = Date.UTC(year, month - 1, day, targetHour, targetMinute);
  const offsets = new Set([-86400000, 0, 86400000].map(delta => offsetAt(nominal + delta, timeZone)));
  const matches = new Set<number>();
  for (const offset of offsets) {
    const timestamp = nominal - offset;
    const actual = zonedParts(timestamp, timeZone);
    if (actual.year === year && actual.month === month && actual.day === day &&
        actual.hour === targetHour && actual.minute === targetMinute) matches.add(timestamp);
  }
  if (matches.size) return [...matches].sort((a, b) => a - b);
  // 夏令时跳过目标时刻时，顺延至当天跳变后的首个有效时刻。
  const midnight = Date.UTC(year, month - 1, day);
  const dayStarts = [...offsets].map(offset => midnight - offset).filter(timestamp => {
    const actual = zonedParts(timestamp, timeZone);
    return actual.year === year && actual.month === month && actual.day === day;
  });
  if (!dayStarts.length) return [];
  const start = Math.min(...dayStarts);
  for (let minute = 0; minute <= 26 * 60; minute++) {
    const timestamp = start + minute * 60000;
    const actual = zonedParts(timestamp, timeZone);
    if (actual.year === year && actual.month === month && actual.day === day &&
        (actual.hour > targetHour || (actual.hour === targetHour && actual.minute >= targetMinute))) {
      return [timestamp];
    }
  }
  return [];
}

function shiftCalendarDay(year: number, month: number, day: number, delta: number) {
  const value = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() };
}

export function nextVersionScheduleRun(
  schedule: Pick<VersionStorageSchedule, 'enabled' | 'mode' | 'intervalHours' | 'dailyTime' | 'timeZone'>,
  now = Date.now(),
): string | null {
  if (!schedule.enabled) return null;
  if (schedule.mode !== 'daily') {
    return new Date(now + Math.max(1, schedule.intervalHours) * hour).toISOString();
  }
  const timeZone = effectiveTimeZone(schedule.timeZone);
  const match = /^(?:([01]\d|2[0-3])):([0-5]\d)$/u.exec(schedule.dailyTime);
  if (!match) return null;
  const targetHour = Number(match[1]);
  const targetMinute = Number(match[2]);
  const today = zonedParts(now, timeZone);
  for (let delta = 0; delta <= 3; delta++) {
    const date = shiftCalendarDay(today.year, today.month, today.day, delta);
    for (const timestamp of wallTimeCandidates(date.year, date.month, date.day, targetHour, targetMinute, timeZone)) {
      if (timestamp > now) return new Date(timestamp).toISOString();
    }
  }
  return null;
}

export function missedVersionScheduleCount(
  schedule: Pick<VersionStorageSchedule, 'enabled' | 'mode' | 'intervalHours' | 'dailyTime' | 'timeZone'>,
  due: number,
  now = Date.now(),
): number {
  if (!schedule.enabled || !Number.isFinite(due) || due > now) return 0;
  if (schedule.mode !== 'daily') {
    const interval = Math.max(1, schedule.intervalHours) * hour;
    return Math.min(100, Math.floor((now - due) / interval) + 1);
  }
  let count = 1;
  let cursor = due;
  while (count < 100) {
    const next = nextVersionScheduleRun(schedule, cursor);
    if (!next) break;
    const timestamp = Date.parse(next);
    if (!Number.isFinite(timestamp) || timestamp > now) break;
    count++;
    cursor = timestamp;
  }
  return count;
}

export function versionScheduleTiming(
  schedule: Pick<VersionStorageSchedule, 'enabled' | 'mode' | 'intervalHours' | 'dailyTime' | 'timeZone'>,
  scheduledFor: string | null | undefined,
  now = Date.now(),
): Pick<VersionScheduleRun, 'scheduledFor' | 'catchUp' | 'missedCount'> {
  const due = scheduledFor ? Date.parse(scheduledFor) : Number.NaN;
  if (!Number.isFinite(due)) return { scheduledFor: null, catchUp: false, missedCount: 0 };
  return {
    scheduledFor: new Date(due).toISOString(),
    catchUp: now - due > 60_000,
    missedCount: missedVersionScheduleCount(schedule, due, now),
  };
}

export function versionScheduleAttemptTiming(
  schedule: Pick<VersionStorageSchedule, 'enabled' | 'mode' | 'intervalHours' | 'dailyTime' | 'timeZone'>,
  scheduledFor: string | null | undefined,
  retryAttempt = 0,
  now = Date.now(),
): Pick<VersionScheduleRun, 'scheduledFor' | 'catchUp' | 'missedCount' | 'retryAttempt'> {
  const timing = versionScheduleTiming(schedule, scheduledFor, now);
  const attempt = Math.max(0, Math.min(versionScheduleMaxRetries, Math.trunc(retryAttempt)));
  return attempt
    ? { ...timing, catchUp: false, missedCount: 0, retryAttempt: attempt }
    : { ...timing, retryAttempt: 0 };
}

function readScheduleResult(value: string | null): VersionScheduleRun | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<VersionScheduleRun>;
    if (typeof parsed.at !== 'string' || !['manual', 'schedule', 'retry'].includes(parsed.trigger ?? '') ||
        !['cleaned', 'empty', 'within-quota', 'failed'].includes(parsed.status ?? '') ||
        !Number.isFinite(parsed.removed) || !Number.isFinite(parsed.released) || typeof parsed.message !== 'string') return null;
    const scheduledFor = typeof parsed.scheduledFor === 'string' && Number.isFinite(Date.parse(parsed.scheduledFor))
      ? parsed.scheduledFor : null;
    const catchUp = parsed.catchUp === true;
    const missedCount = Number.isFinite(parsed.missedCount) ? Math.max(0, Math.trunc(Number(parsed.missedCount))) : 0;
    const retryAttempt = Number.isFinite(parsed.retryAttempt)
      ? Math.min(versionScheduleMaxRetries, Math.max(0, Math.trunc(Number(parsed.retryAttempt)))) : 0;
    const nextRetryAt = typeof parsed.nextRetryAt === 'string' && Number.isFinite(Date.parse(parsed.nextRetryAt))
      ? parsed.nextRetryAt : null;
    return {
      at: parsed.at, trigger: parsed.trigger as VersionScheduleRun['trigger'],
      status: parsed.status as VersionScheduleRun['status'],
      removed: Number(parsed.removed), released: Number(parsed.released), message: parsed.message,
      scheduledFor, catchUp, missedCount, retryAttempt, nextRetryAt,
    };
  } catch {
    return null;
  }
}

function readScheduleHistory(store: Store): VersionScheduleHistoryEntry[] {
  return store.all<Record<string, unknown>>(`SELECT id,scheduled_for AS scheduledFor,
    started_at AS startedAt,trigger,status,removed,released,message,catch_up AS catchUp,
    missed_count AS missedCount,retry_attempt AS retryAttempt,next_retry_at AS nextRetryAt
    FROM version_schedule_history ORDER BY started_at DESC,rowid DESC LIMIT 40`).map(row => ({
    id: String(row.id), scheduledFor: row.scheduledFor === null ? null : String(row.scheduledFor),
    startedAt: String(row.startedAt),
    trigger: row.trigger === 'manual' ? 'manual' : row.trigger === 'retry' ? 'retry' : 'schedule',
    status: ['cleaned', 'empty', 'within-quota', 'failed'].includes(String(row.status))
      ? row.status as VersionScheduleRun['status'] : 'failed',
    removed: Number(row.removed) || 0, released: Number(row.released) || 0,
    message: String(row.message ?? ''), catchUp: Boolean(row.catchUp),
    missedCount: Math.max(0, Number(row.missedCount) || 0),
    retryAttempt: Math.max(0, Math.min(versionScheduleMaxRetries, Number(row.retryAttempt) || 0)),
    nextRetryAt: row.nextRetryAt === null || row.nextRetryAt === undefined ? null : String(row.nextRetryAt),
  }));
}

function readReminderHistory(store: Store): VersionReminderHistoryEntry[] {
  return store.all<Record<string, unknown>>(`SELECT id,created_at AS createdAt,signature,kind,message,channel
    FROM version_reminder_history ORDER BY created_at DESC,rowid DESC LIMIT 40`).map(row => ({
    id: String(row.id), createdAt: String(row.createdAt), signature: String(row.signature),
    kind: row.kind === 'quota' ? 'quota' : row.kind === 'eligible' ? 'eligible'
      : row.kind === 'schedule-failed' ? 'schedule-failed'
        : row.kind === 'retention-failed' ? 'retention-failed'
          : row.kind === 'retention-blocked' ? 'retention-blocked' : null,
    message: String(row.message ?? ''),
    channel: row.channel === 'system' ? 'system' : 'in-app',
  }));
}

export function versionSchedule(store: Store): VersionStorageSchedule {
  const row = store.get<ScheduleRow>(`SELECT enabled, interval_hours AS intervalHours,
    mode, daily_time AS dailyTime, time_zone AS timeZone,
    quota_only AS quotaOnly, notify, last_run_at AS lastRunAt, next_run_at AS nextRunAt,
    last_result_json AS lastResultJson,retry_count AS retryCount,
    retry_scheduled_for AS retryScheduledFor FROM version_schedule WHERE id=1`);
  const mode = row?.mode === 'daily' ? 'daily' : 'interval';
  const dailyTime = row?.dailyTime && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(row.dailyTime) ? row.dailyTime : '03:00';
  return {
    enabled: Boolean(row?.enabled),
    mode,
    intervalHours: Math.min(720, Math.max(1, Number(row?.intervalHours) || 24)),
    dailyTime,
    timeZone: effectiveTimeZone(row?.timeZone),
    quotaOnly: Boolean(row?.quotaOnly),
    notify: row?.notify === undefined ? true : Boolean(row.notify),
    retryCount: Math.max(0, Math.min(versionScheduleMaxRetries, Number(row?.retryCount) || 0)),
    retryScheduledFor: row?.retryScheduledFor ?? null,
    maxRetries: versionScheduleMaxRetries,
    lastRunAt: row?.lastRunAt ?? null,
    nextRunAt: row?.nextRunAt ?? null,
    lastResult: readScheduleResult(row?.lastResultJson ?? null),
    history: readScheduleHistory(store),
  };
}

function recordScheduleRun(store: Store, schedule: VersionStorageSchedule,
  run: VersionScheduleRun, now = Date.now()) {
  const normalNext = nextVersionScheduleRun(schedule, now);
  const failedSchedule = (run.trigger === 'schedule' || run.trigger === 'retry') && run.status === 'failed';
  const currentAttempt = Math.max(0, Math.min(versionScheduleMaxRetries, Math.trunc(run.retryAttempt ?? 0)));
  let nextRunAt = normalNext;
  let retryCount = 0;
  let retryScheduledFor: string | null = null;
  let nextRetryAt: string | null = null;
  if (failedSchedule && currentAttempt < versionScheduleMaxRetries) {
    const nextAttempt = currentAttempt + 1;
    const retryTime = new Date(now + versionScheduleRetryDelay(nextAttempt));
    if (!normalNext || retryTime.getTime() < Date.parse(normalNext)) {
      nextRunAt = retryTime.toISOString();
      nextRetryAt = nextRunAt;
      retryCount = nextAttempt;
      retryScheduledFor = run.scheduledFor ?? schedule.retryScheduledFor ?? schedule.nextRunAt;
    }
  }
  const storedRun: VersionScheduleRun = { ...run, retryAttempt: currentAttempt, nextRetryAt };
  store.run(`UPDATE version_schedule SET last_run_at=?,next_run_at=?,last_result_json=?,
    retry_count=?,retry_scheduled_for=? WHERE id=1`,
  storedRun.at, nextRunAt, JSON.stringify(storedRun), retryCount, retryScheduledFor);
  store.run(`INSERT INTO version_schedule_history(id,scheduled_for,started_at,trigger,status,removed,released,
    message,catch_up,missed_count,retry_attempt,next_retry_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  randomUUID(), storedRun.scheduledFor ?? null, storedRun.at, storedRun.trigger, storedRun.status, storedRun.removed,
  storedRun.released, storedRun.message, storedRun.catchUp ? 1 : 0, storedRun.missedCount ?? 0,
  currentAttempt, nextRetryAt);
  store.run(`DELETE FROM version_schedule_history WHERE id NOT IN (
    SELECT id FROM version_schedule_history ORDER BY started_at DESC,rowid DESC LIMIT 40)`);
  return nextRunAt;
}

export function recordVersionScheduleOutcome(store: Store, trigger: VersionScheduleRun['trigger'],
  status: VersionScheduleRun['status'], message: string, now = Date.now(),
  timing?: Pick<VersionScheduleRun, 'scheduledFor' | 'catchUp' | 'missedCount' | 'retryAttempt'>) {
  const schedule = versionSchedule(store);
  const retryAttempt = trigger === 'schedule' && schedule.retryScheduledFor && schedule.retryCount > 0
    ? schedule.retryCount : 0;
  return recordScheduleRun(store, schedule, {
    at: new Date(now).toISOString(), trigger, status, removed: 0, released: 0, message,
    retryAttempt, ...timing,
  }, now);
}

function buildReminder(scope: 'session' | 'all', totalBytes: number, reclaimable: number,
  candidates: number, quotaBytes: number, schedule: VersionStorageSchedule, incomplete: boolean): VersionStorageReminder {
  const excess = quotaBytes && totalBytes > quotaBytes ? totalBytes - quotaBytes : 0;
  const kind: VersionStorageReminder['kind'] = excess ? 'quota'
    : candidates > 0 && !schedule.enabled ? 'eligible' : null;
  if (!kind) {
    return {
      needed: false, kind: null, message: '',
      signature: createHash('sha256').update(JSON.stringify([scope, 0, 0, 0, incomplete])).digest('hex'),
    };
  }
  const message = kind === 'quota'
    ? (reclaimable ? `历史副本超出配额，可清理 ${candidates} 份副本` : '历史副本超出配额')
    : `有 ${candidates} 份历史副本可按保留策略清理`;
  return {
    needed: true, kind, message,
    signature: createHash('sha256').update(JSON.stringify([
      scope, kind, excess, candidates, reclaimable, incomplete,
    ])).digest('hex'),
  };
}

function scheduleFailedReminder(schedule: VersionStorageSchedule): VersionStorageReminder | null {
  const last = schedule.lastResult;
  if (!schedule.enabled || !last || last.status !== 'failed' ||
      (last.trigger !== 'schedule' && last.trigger !== 'retry')) return null;
  const pendingRetry = schedule.retryCount > 0 && schedule.retryScheduledFor;
  const message = pendingRetry
    ? `定时清理失败：${last.message}；已安排第 ${schedule.retryCount}/${schedule.maxRetries} 次自动重试`
    : `定时清理失败：${last.message}；自动重试已结束，请立即重试`;
  return {
    needed: true,
    kind: 'schedule-failed',
    message,
    signature: createHash('sha256').update(JSON.stringify([
      'schedule-failed', last.at, last.trigger, last.scheduledFor, last.message, last.retryAttempt,
      schedule.retryCount, schedule.retryScheduledFor, schedule.nextRunAt,
    ])).digest('hex'),
  };
}

function addBucket(files: Map<string, Bucket>, path: string, bytes: number, protectedBytes: number,
  eligible: number, reclaimable: number) {
  const bucket = files.get(path) ?? { path, copies: 0, bytes: 0, protectedBytes: 0, eligible: 0, reclaimable: 0 };
  bucket.copies++;
  bucket.bytes += bytes;
  bucket.protectedBytes += protectedBytes;
  bucket.eligible += eligible;
  bucket.reclaimable += reclaimable;
  files.set(path, bucket);
}

// 仅统计运行时维护的两类副本。数据库补丁、Git 对象、工作空间和用户导出的文件均不在清理范围。
function collectSession(store: Store, home: string, sid: string, title: string, keep: number, days: number,
  check?: () => void): SessionScan {
  const root = store.workspace(store.session(sid).workspaceId).rootPath;
  if (!isPortablePathSegment(sid)) throw stale();
  const cutoff = Date.now() - days * 86400000;
  const scan: SessionScan = {
    id: sid, title, keep, days, backups: 0, contents: 0, protectedBytes: 0, count: 0,
    candidates: [], files: new Map(), incomplete: false,
  };
  const references = new Map<string, Set<string>>();
  const protectedKeys = new Set<string>();
  const reference = (key: string, needed: boolean, path: string) => {
    const name = root && !isAbsolute(path) ? path : basename(path);
    const paths = references.get(key) ?? new Set<string>();
    paths.add(name);
    references.set(key, paths);
    if (needed) protectedKeys.add(key);
  };
  const snapshots = store.db.prepare(`SELECT s.id, s.turn_id, s.after_hash, s.before_hash, s.reverted, s.created_at,
    coalesce(m.destination,s.file_path) AS path,
    row_number() OVER (PARTITION BY coalesce(m.destination,s.file_path) ORDER BY s.rowid DESC) AS position
    FROM file_snapshots s LEFT JOIN file_moves m ON m.session_id=s.session_id AND m.origin=s.file_path
    AND s.created_at<=m.created_at WHERE s.session_id=?`);
  for (const row of snapshots.iterate(sid)) {
    check?.();
    const recent = !keep || Number(row.position) <= keep || !(Date.parse(String(row.created_at)) < cutoff);
    if (row.after_hash) reference(String(row.after_hash) + '.bin', recent, String(row.path));
    // 写前备份还用于整轮撤销和文本补丁重建，未撤销的永不回收。
    if (row.before_hash) reference(join(String(row.turn_id), row.id + '.bak'), recent || !row.reverted, String(row.path));
  }
  for (const row of store.db.prepare(`SELECT id,turn_id,after_hash FROM file_writes WHERE session_id=?
      AND (needs_review=1 OR status='prepared' OR snapshot_json IS NOT NULL)`).iterate(sid)) {
    protectedKeys.add(join(String(row.turn_id), row.id + '.bak'));
    protectedKeys.add(row.after_hash + '.bin');
  }

  function inspect(path: string) {
    if (workspacePath(home, path) !== path) throw stale();
    const stat = fileInfo(path);
    if (!stat?.isFile() || stat.nlink !== 1) throw stale();
    return { path, bytes: stat.size, identity: [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(':') };
  }
  function scanDirectory(kind: 'backups' | 'contents', folder: string, turn?: string) {
    check?.();
    let dir: ReturnType<typeof opendirSync>;
    try {
      if (!fileInfo(workspacePath(home, folder, true))) return;
      dir = opendirSync(folder);
    } catch {
      scan.incomplete = true;
      return;
    }
    try {
      for (;;) {
        check?.();
        let entry;
        try {
          entry = dir.readSync();
        } catch {
          scan.incomplete = true;
          return;
        }
        if (!entry) break;
        const { name } = entry;
        if (!isPortablePathSegment(name) || entry.isSymbolicLink()) { scan.incomplete = true; continue; }
        const path = join(folder, name);
        if (kind === 'backups' && !turn && entry.isDirectory()) { scanDirectory(kind, path, name); continue; }
        if (!entry.isFile() || !(kind === 'contents' ? /^[a-f0-9]{64}\.bin$/u : /\.bak$/u).test(name)) continue;
        const key = turn ? join(turn, name) : name;
        let file: { path: string; bytes: number; identity: string };
        try { file = inspect(path); } catch { scan.incomplete = true; continue; }
        scan[kind] += file.bytes;
        const paths = references.get(key);
        const eligible = !!paths?.size && !protectedKeys.has(key);
        const owner = eligible ? [...paths!].sort()[0] : undefined;
        for (const filePath of paths ?? []) {
          addBucket(scan.files, filePath, file.bytes, eligible ? 0 : file.bytes, eligible ? 1 : 0,
            eligible && filePath === owner ? file.bytes : 0);
        }
        scan.count++;
        if (eligible) scan.candidates.push({
          sessionId: sid, path: file.path, bytes: file.bytes, identity: file.identity, files: [...paths!],
        });
        else scan.protectedBytes += file.bytes;
      }
    } finally {
      try {
        dir.closeSync();
      } catch {
        scan.incomplete = true;
      }
    }
  }
  scanDirectory('backups', join(home, 'snapshots', sid));
  scanDirectory('contents', join(home, 'version-content', sid));
  return scan;
}

function cleanupHistory(store: Store, scope: 'session' | 'all', sid: string): VersionCleanupRecord[] {
  const fields = `id,session_id,session_title,scope,files_json,copies,released,keep_count,days,quota_bytes,created_at,trigger`;
  const rows = scope === 'all'
    ? store.all<Record<string, unknown>>(`SELECT ${fields} FROM version_cleanup ORDER BY created_at DESC,id DESC LIMIT 20`)
    : store.all<Record<string, unknown>>(`SELECT ${fields} FROM version_cleanup
        WHERE scope='session' AND session_id=? ORDER BY created_at DESC,id DESC LIMIT 20`, sid);
  return rows.map(row => ({
    id: String(row.id), sessionId: String(row.session_id), sessionTitle: String(row.session_title),
    scope: row.scope === 'all' ? 'all' : 'session', files: JSON.parse(String(row.files_json)) as string[],
    copies: Number(row.copies), released: Number(row.released), keep: Number(row.keep_count), days: Number(row.days),
    quotaBytes: Number(row.quota_bytes), createdAt: String(row.created_at),
    trigger: row.trigger === 'system' ? 'system' : 'manual',
  }));
}

export function versionStorage(store: Store, home: string, sid: string, input: Input<'versionStorage'>,
  check?: () => void): VersionStorage {
  const scope = input.scope ?? 'session';
  if (input.action === 'schedule') {
    if (!input.schedule) throw new ApiError(40001, '缺少定时清理策略');
    const current = versionSchedule(store);
    const next: VersionStorageSchedule = {
      ...current,
      ...input.schedule,
      mode: input.schedule.mode ?? current.mode,
      dailyTime: input.schedule.dailyTime ?? current.dailyTime,
      timeZone: input.schedule.timeZone ?? current.timeZone,
    };
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(next.dailyTime)) throw new ApiError(40001, '无效的每日清理时刻');
    if (!isValidTimeZone(next.timeZone)) throw new ApiError(40001, '无效的定时清理时区');
    const changed = current.enabled !== next.enabled || current.mode !== next.mode ||
      current.intervalHours !== next.intervalHours || current.dailyTime !== next.dailyTime ||
      current.timeZone !== next.timeZone;
    const now = Date.now();
    const resetRetry = !next.enabled || changed;
    const retryCount = resetRetry ? 0 : current.retryCount;
    const retryScheduledFor = resetRetry ? null : current.retryScheduledFor;
    const nextRunAt = next.enabled
      ? (resetRetry || !current.nextRunAt
        ? nextVersionScheduleRun(next, now) : current.nextRunAt)
      : null;
    store.run(`UPDATE version_schedule SET enabled=?,mode=?,interval_hours=?,daily_time=?,time_zone=?,
      quota_only=?,notify=?,next_run_at=?,retry_count=?,retry_scheduled_for=? WHERE id=1`,
    next.enabled ? 1 : 0, next.mode, next.intervalHours, next.dailyTime, next.timeZone,
    next.quotaOnly ? 1 : 0, next.notify ? 1 : 0, nextRunAt, retryCount, retryScheduledFor);
    return versionStorage(store, home, sid, {
      action: 'preview', scope, ...(scope === 'session' ? {
        keep: input.keep ?? store.get<{ keep: number }>('SELECT keep_count AS keep FROM version_retention WHERE session_id=?', sid)?.keep ?? 0,
        days: input.days ?? store.get<{ days: number }>('SELECT days FROM version_retention WHERE session_id=?', sid)?.days ?? 0,
      } : {}),
    }, check);
  }
  const current = store.session(sid);
  const schedule = versionSchedule(store);
  const runStartedAt = Date.now();
  const saved = store.get<{ keep: number; days: number }>(
    'SELECT keep_count AS keep, days FROM version_retention WHERE session_id=?', sid);
  const savedQuota = store.get<{ quota: number }>('SELECT quota_bytes AS quota FROM version_space WHERE id=1')?.quota ?? 0;
  const keep = scope === 'session' ? input.keep ?? saved?.keep ?? 0 : 0;
  const days = scope === 'session' ? input.days ?? saved?.days ?? 0 : 0;
  const quotaBytes = input.quotaBytes ?? savedQuota;
  const targets = scope === 'all' ? store.sessions().map(session => ({ id: session.id, title: session.title }))
    : [{ id: sid, title: current.title }];
  const scans = targets.map(target => {
    const policy = target.id === sid && scope === 'session'
      ? { keep, days }
      : store.get<{ keep: number; days: number }>(
        'SELECT keep_count AS keep, days FROM version_retention WHERE session_id=?', target.id) ?? { keep: 0, days: 0 };
    return collectSession(store, home, target.id, target.title, policy.keep, policy.days, check);
  });
  const selection = input.action === 'run' ? [] : input.selection ?? [];
  const selected = new Set(selection.map(item => selectedKey(item.sessionId, item.path)));
  const allCandidates = scans.flatMap(scan => scan.candidates);
  const candidates = input.action !== 'run' && input.selection
    ? allCandidates.filter(candidate => candidate.files.every(file => selected.has(selectedKey(candidate.sessionId, file))))
    : allCandidates;
  const affected = new Set(candidates.flatMap(candidate => candidate.files.map(file => selectedKey(candidate.sessionId, file))));
  const stats: VersionStorage = {
    scope, keep, days, quotaBytes, plan: '', backups: 0, contents: 0, protectedBytes: 0,
    affected: [], affectedCount: affected.size, count: 0, eligible: 0, reclaimable: 0, removed: 0, released: 0,
    incomplete: scans.some(scan => scan.incomplete), files: [], sessions: [], cleanup: cleanupHistory(store, scope, sid),
    selection, filesLimited: false,
    schedule,
    reminder: { needed: false, kind: null, message: '', signature: '' },
    reminderHistory: readReminderHistory(store),
  };
  const allFiles: VersionStorageFile[] = [];
  for (const scan of scans) {
    stats.backups += scan.backups;
    stats.contents += scan.contents;
    stats.protectedBytes += scan.protectedBytes;
    stats.count += scan.count;
    const eligible = scan.candidates.reduce((sum, item) => sum + item.bytes, 0);
    const session: VersionStorageSession = {
      id: scan.id, title: scan.title, copies: scan.count, bytes: scan.backups + scan.contents,
      protectedBytes: scan.protectedBytes, eligible: scan.candidates.length, reclaimable: eligible,
    };
    stats.sessions.push(session);
    for (const bucket of scan.files.values()) allFiles.push({ ...bucket, sessionId: scan.id, sessionTitle: scan.title });
  }
  allFiles.sort((a, b) => b.reclaimable - a.reclaimable || a.sessionTitle.localeCompare(b.sessionTitle) ||
    a.path.localeCompare(b.path));
  stats.files = allFiles.slice(0, 200);
  stats.filesLimited = allFiles.length > stats.files.length;
  stats.eligible = candidates.length;
  stats.reclaimable = candidates.reduce((sum, item) => sum + item.bytes, 0);
  const allReclaimable = allCandidates.reduce((sum, item) => sum + item.bytes, 0);
  stats.reminder = scheduleFailedReminder(schedule) ?? buildReminder(scope, stats.backups + stats.contents,
    allReclaimable, allCandidates.length, quotaBytes, schedule, stats.incomplete);
  const affectedLabels = [...affected].map(key => {
    const cut = key.indexOf('\u0000');
    const path = key.slice(cut + 1);
    if (scope === 'session') return path;
    const scan = scans.find(item => item.id === key.slice(0, cut));
    return (scan?.title ?? '会话') + ' / ' + path;
  }).sort();
  stats.affected = affectedLabels.slice(0, 8);
  stats.affectedCount = affectedLabels.length;
  const plan = {
    scope, quotaBytes, selection,
    policies: scans.map(scan => [scan.id, scan.keep, scan.days]),
    candidates: candidates.map(item => [item.sessionId, item.path, item.identity, item.bytes])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))),
    files: affectedLabels,
  };
  stats.plan = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  check?.();
  if (input.action === 'run') {
    if (scope !== 'all') throw new ApiError(40001, '定时清理仅支持全部会话');
    const trigger = input.runTrigger ?? 'manual';
    if ((trigger === 'schedule' || trigger === 'retry') && !schedule.enabled) throw stale();
    if (trigger === 'retry' && (!schedule.lastResult || schedule.lastResult.status !== 'failed' ||
        schedule.lastResult.trigger === 'manual')) throw stale();
    // 补跑判断取任务开始时刻，避免大目录扫描耗时较长时被误记为错过计划。
    const now = runStartedAt;
    const requestedSchedule = input.scheduledFor && Number.isFinite(Date.parse(input.scheduledFor))
      ? new Date(Date.parse(input.scheduledFor)).toISOString() : null;
    const retryFallback = schedule.retryScheduledFor ?? schedule.lastResult?.scheduledFor ?? schedule.lastResult?.at;
    const scheduledFor = trigger === 'schedule'
      ? requestedSchedule ?? schedule.nextRunAt
      : trigger === 'retry'
        ? requestedSchedule ?? (retryFallback && Number.isFinite(Date.parse(retryFallback))
          ? new Date(Date.parse(retryFallback)).toISOString() : null)
        : null;
    const retryAttempt = trigger === 'schedule' && schedule.retryScheduledFor && schedule.retryCount > 0 &&
        schedule.retryScheduledFor === scheduledFor
      ? schedule.retryCount : trigger === 'retry' ? schedule.retryCount : 0;
    const timing = trigger === 'schedule'
      ? versionScheduleAttemptTiming(schedule, scheduledFor, retryAttempt, now)
      : trigger === 'retry'
        ? { scheduledFor, catchUp: false, missedCount: 0, retryAttempt }
        : { scheduledFor: null, catchUp: false, missedCount: 0, retryAttempt: 0 };
    const startedAt = new Date(now).toISOString();
    const record = (status: VersionScheduleRun['status'], message: string, removed = 0, released = 0) => {
      recordScheduleRun(store, schedule, {
        at: startedAt, trigger, status, removed, released, message, ...timing,
      }, now);
      const next = versionStorage(store, home, sid, { action: 'preview', scope: 'all' }, check);
      return { ...next, removed, released };
    };
    const totalBytes = stats.backups + stats.contents;
    if (schedule.quotaOnly) {
      if (!quotaBytes) return record('within-quota', '未设置空间配额，本次未自动清理');
      if (totalBytes <= quotaBytes) return record('within-quota', '历史副本未超出配额，本次无需清理');
    }
    if (stats.incomplete) {
      recordScheduleRun(store, schedule, {
        at: new Date(now).toISOString(), trigger, status: 'failed', removed: 0, released: 0,
        message: '部分路径无法安全核对，已暂停清理', ...timing,
      }, now);
      throw stale();
    }
    if (!allCandidates.length) return record('empty', '没有符合当前保留策略的历史副本');
    for (const candidate of allCandidates) {
      if (inspectCandidate(home, candidate).identity !== candidate.identity) throw stale();
    }
    for (const candidate of allCandidates) {
      unlinkSync(candidate.path);
      stats.removed++;
      stats.released += candidate.bytes;
    }
    const fileLabels = [...new Set(allCandidates.flatMap(candidate =>
      candidate.files.map(path => {
        const scan = scans.find(item => item.id === candidate.sessionId);
        return (scan?.title ?? '会话') + ' / ' + path;
      })))].sort();
    store.run(`INSERT INTO version_cleanup(id,session_id,session_title,scope,files_json,copies,released,
      keep_count,days,quota_bytes,created_at,trigger) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    randomUUID(), trigger === 'manual' ? sid : '', '全部会话', 'all',
    JSON.stringify(fileLabels.slice(0, 200)), stats.removed, stats.released, 0, 0, quotaBytes,
    new Date(now).toISOString(), trigger === 'manual' ? 'manual' : 'system');
    return record('cleaned', `已清理 ${stats.removed} 份历史副本`, stats.removed, stats.released);
  }
  if (input.action === 'clean') {
    if (stats.incomplete || (scope === 'session' && !keep) || stats.plan !== input.plan) throw stale();
    for (const candidate of candidates) {
      if (inspectCandidate(home, candidate).identity !== candidate.identity) throw stale();
    }
    for (const candidate of candidates) {
      unlinkSync(candidate.path);
      stats.removed++;
      stats.released += candidate.bytes;
    }
  }
  if (input.action === 'clean' || input.action === 'save') {
    if (scope === 'session') store.run('INSERT OR REPLACE INTO version_retention VALUES(?,?,?)', sid, keep, days);
    else store.run('UPDATE version_space SET quota_bytes=?,updated_at=? WHERE id=1', quotaBytes, new Date().toISOString());
    if (input.action === 'clean' && stats.removed) {
      store.run(`INSERT INTO version_cleanup(id,session_id,session_title,scope,files_json,copies,released,
        keep_count,days,quota_bytes,created_at,trigger) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(), sid, current.title, scope, JSON.stringify(affectedLabels.slice(0, 200)), stats.removed, stats.released,
      keep, days, quotaBytes, new Date().toISOString(), 'manual');
    }
    const next = versionStorage(store, home, sid, {
      action: 'preview', scope, keep: scope === 'session' ? keep : undefined,
      days: scope === 'session' ? days : undefined, quotaBytes,
      ...(input.action === 'save' && input.selection ? { selection: input.selection } : {}),
    }, check);
    return { ...next, removed: stats.removed, released: stats.released };
  }
  return stats;
}

export function versionStorageReminder(store: Store, home: string, check?: () => void) {
  const schedule = versionSchedule(store);
  const scheduleFailure = scheduleFailedReminder(schedule);
  const sessions = store.sessions();
  if (!sessions.length) {
    if (scheduleFailure) return { ...scheduleFailure, notify: schedule.notify };
    return {
      needed: false, kind: null, message: '', signature: '', notify: true,
    } satisfies VersionStorageReminder & { notify: boolean };
  }
  const stats = versionStorage(store, home, sessions[0].id, { action: 'preview', scope: 'all' }, check);
  return { ...(scheduleFailure ?? stats.reminder), notify: stats.schedule.notify };
}

export function recordVersionReminder(
  store: Store,
  home: string,
  input: { signature: string; channel: VersionReminderChannel },
  check?: () => void,
) {
  const current = versionStorageReminder(store, home, check);
  if (!current.needed || !current.kind || current.signature !== input.signature) throw stale();
  const now = new Date().toISOString();
  store.run(`INSERT INTO version_reminder_history(id,signature,kind,message,channel,created_at)
    VALUES(?,?,?,?,?,?)`, randomUUID(), current.signature, current.kind, current.message, input.channel, now);
  store.run(`DELETE FROM version_reminder_history WHERE id NOT IN (
    SELECT id FROM version_reminder_history ORDER BY created_at DESC,rowid DESC LIMIT 40)`);
  return readReminderHistory(store)[0];
}

function inspectCandidate(home: string, candidate: Candidate) {
  if (workspacePath(home, candidate.path) !== candidate.path) throw stale();
  const stat = fileInfo(candidate.path);
  if (!stat?.isFile() || stat.nlink !== 1) throw stale();
  return { identity: [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(':') };
}
