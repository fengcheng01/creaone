import { randomUUID } from 'node:crypto';
import type { ModelMessage } from 'ai';
import { ApiError } from '../shared/errors.ts';
import { redactSensitiveLogText } from '../shared/redaction.ts';

type ShellOutput = { stdout: string; stderr: string; exitCode: number; timedOut: false; truncated: false };
type Entry = { lines: string[]; callId: string; exitCode: number; excerpt: string; brief: string; archive: string };
const runners = /^(?:node --test|npm (?:test|run (?:test|build))|pnpm (?:test|build)|pytest|cargo test|go test)(?: [\w./=-]+)*$/u;
// 只省略可辨认的成功/进度记录。错误、堆栈和未识别的行一律保留。
const progress = /^(?:ok \d+ - |✔ |✓ |PASS |# Subtest: |\s*(?:duration_ms: \d|type: ['"]?test|---$|\.\.\.$)|\[\d+\/\d+\] )/u;
const problem = /(?:error|fail|exception|warning|panic|assert|timeout|not ok|错误|失败|警告|超时|✖|✗)/iu;
const maxPage = 80;
const maxBytes = 2 * 1024 * 1024;

function isComplete(value: unknown): value is ShellOutput {
  if (!value || typeof value !== 'object') return false;
  const out = value as Partial<ShellOutput>;
  return typeof out.stdout === 'string' && typeof out.stderr === 'string' && Number.isSafeInteger(out.exitCode)
    && out.timedOut === false && out.truncated === false;
}

/** 仅在一个内置主轮次内持有脱敏行。原始事件仍由原路径保管，不另存文件或更改工具 schema。 */
export class TurnCommandLogs {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;

  fold(callId: string, command: unknown, output: unknown): unknown {
    if (!isComplete(output) || typeof command !== 'string' || !runners.test(command.trim())
      || output.stdout.length < 4000 || output.stdout.includes('\u0000') || output.stdout.includes('\uFFFD')
      || output.stdout.includes('\r') && /\r(?!\n)/u.test(output.stdout)) return output;
    const bytes = Buffer.byteLength(output.stdout);
    if (bytes + this.bytes > maxBytes || bytes > 65536) return output;
    const original = output.stdout.split(/\r?\n/u);
    if (original.some(line => line.length > 2000 || /^\s*(?:[\[{]|diff --git |@@ )/u.test(line))
      || output.stderr.split(/\r?\n/u).some(line => line.length > 2000)
      || original.filter(line => progress.test(line)).length < original.length / 2) return output;
    const lines = redactSensitiveLogText(output.stdout).split(/\r?\n/u);
    if (lines.length !== original.length) return output;
    const kept: string[] = [];
    const errors: string[] = [];
    const handle = 'creaone-log:' + randomUUID();
    const hint = '本轮脱敏日志 ' + lines.length + ' 行，回查用 read_session_history 的 query="' + handle + ':起行-止行"（最多80行）';
    for (const [index, line] of lines.entries()) {
      const record = '#' + (index + 1) + ' ' + line;
      if (problem.test(line)) errors.push(record);
      else if (index >= 3 && index < lines.length - 8 && (!line.trim() || progress.test(line))) continue;
      kept.push(record);
    }
    const excerpt = [hint, ...kept].join('\n');
    if (excerpt.length > 4000 || excerpt.length * 2 >= output.stdout.length) return output;
    const status = '退出码 ' + output.exitCode;
    const brief = [hint, status, ...errors, ...kept.slice(-2)].join('\n');
    // 仅允许归档不含错误、标准错误或未知记录的成功调用，引用仍可回查。
    const archive = output.exitCode === 0 && !output.stderr && !errors.length &&
      lines.every(line => !line.trim() || progress.test(line)) ? status + '，' + hint : '';
    this.entries.set(handle, { lines, callId, exitCode: output.exitCode, excerpt,
      brief: brief.length < excerpt.length ? brief : excerpt, archive });
    this.bytes += bytes;
    return { ...output, stdout: excerpt, stderr: redactSensitiveLogText(output.stderr) };
  }

  read(query: string) {
    const match = /^(creaone-log:[a-f0-9-]{36}):(\d{1,6})-(\d{1,6})$/u.exec(query);
    const entry = match && this.entries.get(match[1]);
    if (!entry || !match) throw new ApiError(40401, '日志引用无效或已过期，仅支持本轮命令');
    const from = Number(match[2]);
    const to = Number(match[3]);
    if (!from || to < from || to - from >= maxPage || from > entry.lines.length) {
      throw new ApiError(40001, '请指定有效的行范围，每次最多读取 80 行');
    }
    const lines = [];
    let chars = 0;
    for (let i = from; i <= Math.min(to, entry.lines.length); i++) {
      const text = entry.lines[i - 1];
      if (chars + text.length > 4000) break;
      lines.push({ line: i, text });
      chars += text.length;
    }
    return { lines, exitCode: entry.exitCode, totalLines: entry.lines.length,
      nextLine: from + lines.length <= entry.lines.length ? from + lines.length : null };
  }

  lookup(callId: string, output: unknown) {
    const typed = output as { type?: unknown; value?: unknown } | undefined;
    // 同时兼容 JSON 输出与已归档的文本输出，确保重复执行 relieve 保持严格幂等。
    const text = typed?.type === 'text' && typeof typed.value === 'string'
      ? typed.value
      : (typed?.value as { output?: ShellOutput } | undefined)?.output?.stdout;
    if (typeof text !== 'string') return;
    const key = text.match(/creaone-log:[a-f0-9-]{36}/u)?.[0];
    const entry = key && this.entries.get(key);
    if (!entry || entry.callId !== callId) return;
    const archivedText = entry.archive ? '[早期命令已归档] ' + entry.archive : '';
    if (text === entry.excerpt || text === entry.brief || (archivedText && text === archivedText)) return entry;
  }

  /** 常规裁剪已用尽且真实容量不足时，才处理更早的已完成调用。 */
  relieve(messages: ModelMessage[], fits: () => boolean) {
    if (fits()) return;
    for (let i = 1; i < messages.length - 4; i++) {
      const msg = messages[i];
      if (msg.role !== 'tool') continue;
      let changed = false;
      const content = msg.content.map(part => {
        if (part.type !== 'tool-result' || part.toolName !== 'run_shell' || part.output.type !== 'json') return part;
        const entry = this.lookup(part.toolCallId, part.output);
        if (!entry || entry.brief === entry.excerpt) return part;
        const value = part.output.value as { output: { stdout: string } };
        if (value.output.stdout === entry.brief) return part;
        changed = true;
        return { ...part, output: { ...part.output, value: { ...value, output: { ...value.output, stdout: entry.brief } } } };
      });
      if (changed) {
        messages[i] = { ...msg, content };
        if (fits()) return;
      }
    }
    for (let i = 2; i < messages.length - 4; i++) {
      const call = messages[i - 1];
      const result = messages[i];
      if (call.role !== 'assistant' || !Array.isArray(call.content) || call.content.length !== 1 ||
        result.role !== 'tool' || result.content.length !== 1) continue;
      const a = call.content[0], b = result.content[0];
      if (a.type !== 'tool-call' || b.type !== 'tool-result' || a.toolName !== 'run_shell' ||
        b.toolName !== a.toolName || a.toolCallId !== b.toolCallId || a.providerExecuted) continue;
      const entry = this.lookup(b.toolCallId, b.output);
      if (!entry?.archive) continue;
      const archivedText = '[早期命令已归档] ' + entry.archive;
      // 保留 tool-call / tool-result 配对结构，只替换结果输出，避免产生连续 assistant 消息。
      if (b.output.type === 'text' && b.output.value === archivedText) continue;
      messages[i] = {
        ...result,
        content: [{ ...b, output: { type: 'text', value: archivedText } }],
      };
      if (fits()) return;
    }
  }

  clear() { this.entries.clear(); this.bytes = 0; }
}
