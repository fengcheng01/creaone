import { join, relative, resolve, sep } from 'node:path';
import { applyPatch, formatPatch, structuredPatch } from 'diff';
import { isPortablePathSegment, resolveSessionFile, within, workspacePath } from '../platform/paths.ts';
import type { FileVersion, FileVersions, VersionDiff } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { readFileState, hash } from './file-state.ts';
import { detectGitRepo, git } from './git-checkpoints.ts';
import { mentionedFiles } from './session-files.ts';

const limit = 20 * 1024 * 1024;
const unavailable = () => new ApiError(40401, '此版本没有可用的文件副本');
const invalid = () => new ApiError(40901, '文件或历史副本已变化，请重新比较');
type Revision = {
  id: string; turn: string; patch: number; before: string; after: string;
  backup: string | null; created: string; reverted: number;
};
const fields = `id,turn_id AS turn,substr(diff_text,1,4)='====' AS patch,before_hash AS before,
  after_hash AS after,snapshot_path AS backup,created_at AS created,reverted`;

function locate(store: Store, home: string, sid: string, path: string) {
  const root = store.workspace(store.session(sid).workspaceId).rootPath;
  const { target } = resolveSessionFile(root, home, sid, path);
  return { root, target, name: root ? relative(root, target) : target };
}

export function fileVersions(store: Store, home: string, sid: string, path: string, check?: () => void): FileVersions {
  const { root, target, name } = locate(store, home, sid, path);
  const items: FileVersion[] = [];
  const tasks = new Map<string, string>();
  const calls = new Map<string, string>();
  const sources = new Map<string, 'export' | 'restore'>();
  const mentions = new Map<string, FileVersion>();
  const max = 200;
  let limited = false;
  // 只在切换到版本页时读取历史来源，跳过工具正文与大段差异。
  for (const row of store.db.prepare(`SELECT e.type,e.created_at AS created,e.id,
      CASE WHEN octet_length(s.summary)<=1048576 THEN s.summary
        WHEN octet_length(e.payload_json)<=CASE WHEN e.type='tool_result' THEN 16384 ELSE 1048576 END THEN e.payload_json END AS body
    FROM events e LEFT JOIN event_summaries s ON s.event_id=e.id
    WHERE e.session_id=? AND e.type IN ('user_message','assistant_message','snapshot_created','tool_result') ORDER BY e.seq DESC`).iterate(sid)) {
    check?.();
    if (typeof row.body !== 'string') {
      if (row.type === 'assistant_message') limited = true;
      continue;
    }
    const data = JSON.parse(row.body);
    if (row.type === 'tool_result' && data?.ok && typeof data.callId === 'string') {
      if (typeof data.output?.snapshotId === 'string') calls.set(data.output.snapshotId, data.callId);
      if (typeof data.output?.filePath === 'string' && relative(target, data.output.filePath) === '') {
        calls.set('export:' + data.turnId, data.callId);
      }
    }
    if (row.type === 'snapshot_created' && (data?.source === 'export' || data?.source === 'restore')) {
      sources.set(data.snapshot?.id, data.source);
    }
    if (typeof data?.turnId !== 'string' || typeof data.content !== 'string') continue;
    if (row.type === 'user_message') tasks.set(data.turnId, data.content.trim().slice(0, 100));
    if (row.type !== 'assistant_message' || mentions.has(data.turnId)) continue;
    for (const input of mentionedFiles(data.content)) {
      if (relative(target, resolve(root ?? join(home, 'exports', sid), input.replaceAll('\\', '/'))) !== '') continue;
      if (mentions.size < max) mentions.set(data.turnId, {
        id: String(row.id), source: 'mention', createdAt: String(row.created), turnId: data.turnId,
      });
      else limited = true;
      break;
    }
  }
  const rows = store.all<Revision>(`SELECT ` + fields + ` FROM file_snapshots
    WHERE session_id=? AND file_path=? ORDER BY rowid DESC LIMIT ?`, sid, name, max + 1);
  // 写前副本必须与该次写入的结果哈希吻合。外部编辑打断连续性时保留独立的写前版本。
  const copies = new Map<string, string>();
  const writes = new Set(rows.map(row => row.after));
  for (const row of rows) if (row.backup && row.before) copies.set(row.before, 'backup:' + row.id);
  for (const row of rows) {
    check?.();
    const common = { createdAt: row.created, reverted: Boolean(row.reverted) };
    items.push({
      ...common, id: row.id, turnId: row.turn, source: sources.get(row.id) ?? 'write', version: copies.get(row.after) ?? (row.patch && row.after ? 'patch:' + row.id : undefined),
      callId: calls.get(row.id) ?? calls.get('export:' + row.turn),
    });
    if (row.backup && !writes.has(row.before)) {
      items.push({ ...common, id: 'before:' + row.id, source: 'before', version: 'backup:' + row.id });
      writes.add(row.before);
    }
  }
  if (root) {
    const repo = store.get<{ repo: string }>('SELECT repo_root AS repo FROM git_checkpoints WHERE session_id=? ORDER BY rowid DESC LIMIT 1', sid)?.repo;
    if (repo && within(repo, root)) {
      const key = relative(repo, target).split(sep).join('/');
      const changes = store.db.prepare(`SELECT c.id,c.turn_id AS turn,c.created_at AS created,c.reverted,
        f.value ->> 'isNew' AS is_new,f.value ->> 'isDeleted' AS deleted,f.value ->> 'reverted' AS undone
        FROM git_checkpoints c,json_each(c.files_json) f WHERE c.session_id=? AND c.repo_root=?
        AND c.after_tree IS NOT NULL AND f.value ->> 'filePath'=? ORDER BY c.rowid DESC LIMIT ?`);
      for (const row of changes.iterate(sid, repo, key, max + 1)) {
        check?.();
        const common = { createdAt: String(row.created), reverted: Boolean(row.reverted || row.undone) };
        if (!row.deleted) items.push({ ...common, id: String(row.id), source: 'git', turnId: String(row.turn), version: 'after:' + row.id });
        if (!row.is_new) items.push({ ...common, id: 'before:' + row.id, source: 'before', version: 'before:' + row.id });
      }
    }
  }
  for (const item of items) if (item.turnId) mentions.delete(item.turnId);
  items.push(...mentions.values());
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const item of items) {
    if (!item.turnId) continue;
    item.task = tasks.get(item.turnId);
    if (item.task === undefined) delete item.turnId;
  }
  return { items: items.slice(0, max), limited: limited || items.length > max };
}

export async function readVersion(store: Store, home: string, sid: string, path: string, version: string) {
  const { root, target, name } = locate(store, home, sid, path);
  const [type, id, extra] = version.split(':');
  if (extra !== undefined || !id || !isPortablePathSegment(id)) throw unavailable();
  if (type === 'backup' || type === 'patch') {
    const row = store.get<Revision>('SELECT ' + fields + ' FROM file_snapshots WHERE id=? AND session_id=? AND file_path=?', id, sid, name);
    if (!row || !isPortablePathSegment(row.turn)) throw unavailable();
    let before: Buffer = Buffer.alloc(0);
    if (row.before) {
      if (!row.backup) throw unavailable();
      const backup = workspacePath(home, join('snapshots', sid, row.turn, id + '.bak'));
      if (row.backup !== backup) throw invalid();
      const file = readFileState(backup, limit);
      if (!file || hash(file) !== row.before) throw invalid();
      before = file.bytes;
    }
    if (type === 'backup') {
      if (!row.before) throw unavailable();
      return { target, bytes: before };
    }
    // 最新写入没有下一份写前备份，尝试按完整文本补丁重建。截断或变动的补丁不能用于恢复。
    if (!row.patch || !row.after) throw unavailable();
    const patch = store.get<{ diff: string }>('SELECT diff_text AS diff FROM file_snapshots WHERE id=? AND octet_length(diff_text)<=?', id, 8 * 1024 * 1024);
    if (!patch) throw unavailable();
    let restored: string | false;
    try { restored = applyPatch(before.toString('utf8'), patch.diff); } catch { throw unavailable(); }
    if (restored === false) throw unavailable();
    const bytes = Buffer.from(restored);
    if (bytes.length > limit || hash({ bytes, mode: 0 }) !== row.after) throw invalid();
    return { target, bytes };
  }
  if (!root || (type !== 'before' && type !== 'after')) throw unavailable();
  const record = store.checkpoint(id);
  if (!record?.afterTree || record.sessionId !== sid || detectGitRepo(root) !== record.repoRoot) throw unavailable();
  const key = relative(record.repoRoot, target).split(sep).join('/');
  const entry = record.files.find(file => file.filePath === key);
  if (!entry || (type === 'before' ? entry.isNew : entry.isDeleted)) throw unavailable();
  const tree = type === 'before' ? record.beforeTree : record.afterTree;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree)) throw unavailable();
  const meta = (await git(record.repoRoot, ['ls-tree', '-lz', tree, '--', key])).toString('utf8');
  const match = /^100(?:644|755) blob ([0-9a-f]+)\s+(\d+)\t/u.exec(meta);
  if (!match || Number(match[2]) > limit) throw unavailable();
  const bytes = await git(record.repoRoot, ['cat-file', 'blob', match[1]]);
  if (bytes.length !== Number(match[2])) throw invalid();
  return { target, bytes };
}

export async function compareVersion(store: Store, home: string, sid: string, path: string, version: string): Promise<VersionDiff> {
  const { target, bytes } = await readVersion(store, home, sid, path, version);
  if (locate(store, home, sid, path).target !== target) throw invalid();
  const current = readFileState(target, limit);
  if (!current) throw invalid();
  const result: VersionDiff = {
    currentHash: hash(current), versionHash: hash({ bytes, mode: 0 }),
    currentBytes: current.bytes.length, versionBytes: bytes.length,
  };
  if (result.currentHash === result.versionHash || Math.max(current.bytes.length, bytes.length) > 512 * 1024 ||
      current.bytes.includes(0) || bytes.includes(0)) return result;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let from: string, to: string;
  try { from = decoder.decode(current.bytes); to = decoder.decode(bytes); } catch { return result; }
  const patch = structuredPatch('当前文件', '所选版本', from, to, undefined, undefined, { timeout: 350, context: 2 });
  if (!patch) return result;
  const formatted = formatPatch(patch);
  const diff = formatted.slice(formatted.indexOf('@@ '));
  const visible = diff.slice(0, 32000).split('\n').slice(0, 500).join('\n');
  return { ...result, diff: visible, truncated: visible.length < diff.length };
}
