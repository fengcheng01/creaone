/**
 * 轻量、默认脱敏的运行时结构化诊断存储：
 * - 单文件 2MB 自动轮转，仅保留 1 份历史文件（总上限 4MB）；
 * - 14 天保留期限，读取/导出时自动过滤过期记录；
 * - 严格脱敏，绝不写入 API Key、Authorization、用户正文、文件内容或工具敏感参数。
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  HarnessUpdateDiagnosticRecord, RuntimeDiagnosticsReport, TurnDiagnosticRecord,
} from '../shared/contract.ts';
import { VERSION } from '../shared/contract.ts';
import { redactSensitiveText } from '../shared/redaction.ts';

const MAX_DIAGNOSTIC_FILE_BYTES = 2 * 1024 * 1024;
const RETENTION_DAYS = 14;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_SUMMARY_LENGTH = 240;
const MAX_MEMORY_RECORDS = 400;

type StoredDiagnosticEntry =
  | { kind: 'turn'; record: TurnDiagnosticRecord }
  | { kind: 'harness_update'; record: HarnessUpdateDiagnosticRecord };

/** 将本机路径中的用户主目录替换为 ~，避免诊断报告泄露账户名或绝对路径。 */
export function redactDiagnosticPath(value?: string | null, home = homedir()): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const normalizedHome = home.replace(/[\\/]+$/u, '');
  if (normalizedHome && trimmed.toLowerCase().startsWith(normalizedHome.toLowerCase())) {
    return '~' + trimmed.slice(normalizedHome.length);
  }
  return redactSensitiveText(trimmed).slice(0, 320);
}

/** 脱敏并截断错误摘要，保证不带凭据或长文本。 */
export function sanitizeDiagnosticSummary(value?: string | null): string | undefined {
  if (!value) return undefined;
  const cleaned = redactSensitiveText(String(value)).replace(/\s+/gu, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_SUMMARY_LENGTH ? cleaned.slice(0, MAX_SUMMARY_LENGTH) + '…' : cleaned;
}

export class RuntimeDiagnosticsStore {
  private readonly dir?: string;
  private readonly file?: string;
  private readonly prevFile?: string;
  private readonly maxBytes: number;
  private readonly retentionMs: number;
  private readonly memoryEntries: StoredDiagnosticEntry[] = [];

  constructor(options: { dataDir?: string; maxBytes?: number; retentionMs?: number } = {}) {
    if (options.dataDir) {
      this.dir = join(options.dataDir, 'diagnostics');
      this.file = join(this.dir, 'runtime-diagnostics.jsonl');
      this.prevFile = join(this.dir, 'runtime-diagnostics.prev.jsonl');
    }
    this.maxBytes = options.maxBytes ?? MAX_DIAGNOSTIC_FILE_BYTES;
    this.retentionMs = options.retentionMs ?? RETENTION_MS;
  }

  private appendEntry(entry: StoredDiagnosticEntry) {
    this.memoryEntries.push(entry);
    if (this.memoryEntries.length > MAX_MEMORY_RECORDS) {
      this.memoryEntries.splice(0, this.memoryEntries.length - MAX_MEMORY_RECORDS);
    }
    if (!this.dir || !this.file || !this.prevFile) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      let size = 0;
      try {
        size = statSync(this.file).size;
      } catch {
        // 尚无日志文件。
      }
      if (size >= this.maxBytes) {
        try {
          renameSync(this.file, this.prevFile);
        } catch {
          // 轮转失败时继续追加，不阻塞主业务。
        }
      }
      appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch {
      // 诊断写入失败不影响正常运行。
    }
  }

  recordTurn(input: Omit<TurnDiagnosticRecord, 'diagnosticId' | 'recordedAt'> & { diagnosticId?: string }): TurnDiagnosticRecord {
    const record: TurnDiagnosticRecord = {
      ...input,
      diagnosticId: input.diagnosticId ?? randomUUID(),
      recordedAt: new Date().toISOString(),
      ...(input.errorSummary ? { errorSummary: sanitizeDiagnosticSummary(input.errorSummary) } : {}),
    };
    this.appendEntry({ kind: 'turn', record });
    return record;
  }

  recordHarnessUpdate(
    input: Omit<HarnessUpdateDiagnosticRecord, 'diagnosticId' | 'recordedAt'> & { diagnosticId?: string },
  ): HarnessUpdateDiagnosticRecord {
    const record: HarnessUpdateDiagnosticRecord = {
      ...input,
      diagnosticId: input.diagnosticId ?? randomUUID(),
      recordedAt: new Date().toISOString(),
      ...(input.detectedPath ? { detectedPath: redactDiagnosticPath(input.detectedPath) } : {}),
      ...(input.realPath ? { realPath: redactDiagnosticPath(input.realPath) } : {}),
      ...(input.npmPrefix ? { npmPrefix: redactDiagnosticPath(input.npmPrefix) } : {}),
      ...(input.conflictPaths?.length
        ? { conflictPaths: input.conflictPaths.map(item => redactDiagnosticPath(item) ?? '').filter(Boolean) }
        : {}),
      ...(input.errorSummary ? { errorSummary: sanitizeDiagnosticSummary(input.errorSummary) } : {}),
    };
    this.appendEntry({ kind: 'harness_update', record });
    return record;
  }

  private readAllEntries(nowMs = Date.now()): StoredDiagnosticEntry[] {
    const cutoff = nowMs - this.retentionMs;
    const byId = new Map<string, StoredDiagnosticEntry>();
    const loadFile = (path?: string) => {
      if (!path || !existsSync(path)) return;
      try {
        const text = readFileSync(path, 'utf8');
        for (const line of text.split(/\r?\n/u)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as StoredDiagnosticEntry;
            const recordedMs = Date.parse(parsed?.record?.recordedAt ?? '');
            if (!Number.isFinite(recordedMs) || recordedMs < cutoff) continue;
            if (!parsed.record.diagnosticId) continue;
            byId.set(`${parsed.kind}:${parsed.record.diagnosticId}`, parsed);
          } catch {
            // 忽略单行损坏数据。
          }
        }
      } catch {
        // 文件不可读时回退内存缓存。
      }
    };
    loadFile(this.prevFile);
    loadFile(this.file);
    for (const entry of this.memoryEntries) {
      const recordedMs = Date.parse(entry.record.recordedAt);
      if (!Number.isFinite(recordedMs) || recordedMs < cutoff) continue;
      byId.set(`${entry.kind}:${entry.record.diagnosticId}`, entry);
    }
    return [...byId.values()].sort((a, b) => a.record.recordedAt.localeCompare(b.record.recordedAt));
  }

  exportReport(meta: { appVersion?: string; nowMs?: number } = {}): RuntimeDiagnosticsReport {
    const entries = this.readAllEntries(meta.nowMs);
    const turns: TurnDiagnosticRecord[] = [];
    const harnessUpdates: HarnessUpdateDiagnosticRecord[] = [];
    for (const entry of entries) {
      if (entry.kind === 'turn') turns.push(entry.record);
      else if (entry.kind === 'harness_update') harnessUpdates.push(entry.record);
    }
    return {
      generatedAt: new Date(meta.nowMs ?? Date.now()).toISOString(),
      appVersion: meta.appVersion ?? VERSION,
      platform: process.platform,
      arch: process.arch,
      retentionDays: RETENTION_DAYS,
      turns,
      harnessUpdates,
    };
  }
}
