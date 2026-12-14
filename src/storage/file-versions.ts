import { Worker } from 'node:worker_threads';
import { join, relative, sep } from 'node:path';
import { applyPatch, formatPatch, structuredPatch } from 'diff';
import { fileInfo, isPortablePathSegment, sessionFileTarget, within, workspacePath } from '../platform/paths.ts';
import type { FileVersion, FileVersions, SheetChanges, VersionDiff } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { readFileState, hash } from './file-state.ts';
import { detectGitRepo, git } from './git-checkpoints.ts';
import { indexCheckpointPaths, indexFileSources, sourcePath } from './file-sources.ts';
import { movedFrom, movesTo } from './file-moves.ts';
import { hasContent, readContent } from './version-content.ts';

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
  const target = sessionFileTarget(root, home, sid, path);
  return { root, target, name: root ? relative(root, target) : target };
}

export function fileVersions(store: Store, home: string, sid: string, path: string, check?: () => void): FileVersions {
  const { root, name } = locate(store, home, sid, path);
  const history = versionsAt(store, home, sid, path, check);
  const move = movedFrom(store, sid, name);
  const label = (value: string) => root ? value : relative(join(home, 'exports', sid), value);
  if (move) {
    history.movedTo = label(move.destination);
    history.items = history.items.filter(item => item.createdAt > move.created);
  }
  const aliases = movesTo(store, sid, name);
  if (!aliases.length) return history;
  history.origins = aliases.map(alias => label(alias.origin));
  for (const alias of aliases) {
    check?.();
    let previous: FileVersions;
    try { previous = versionsAt(store, home, sid, alias.origin, check); }
    catch (error) {
      if (!(error instanceof ApiError) || error.code !== 40301) throw error;
      history.limited = true;
      continue;
    }
    for (const entry of previous.items) {
      if (entry.createdAt > alias.created) continue;
      history.items.push({ ...entry, origin: label(alias.origin), id: alias.id + '/' + entry.id,
        version: entry.version && alias.id + '/' + entry.version });
    }
    history.limited ||= previous.limited;
  }
  history.items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  history.limited ||= history.items.length > 200;
  history.items = history.items.slice(0, 200);
  return history;
}

function versionsAt(store: Store, home: string, sid: string, path: string, check?: () => void): FileVersions {
  const { root, target, name } = locate(store, home, sid, path);
  const items: FileVersion[] = [];
  const max = 200;
  indexFileSources(store, sid, check);
  const limited = !!store.get("SELECT 1 FROM file_sources WHERE session_id=? AND kind='skipped' LIMIT 1", sid);
  const lookup = store.db.prepare('SELECT value FROM file_sources WHERE session_id=? AND kind=? AND ref=? ORDER BY seq DESC LIMIT 1');
  const value = (kind: string, ref: string) => lookup.get(sid, kind, ref)?.value as string | undefined;
  const call = store.db.prepare("SELECT value FROM file_sources WHERE session_id=? AND kind='export' AND ref=? AND path=? LIMIT 1");
  const mentions = new Map<string, FileVersion>();
  const matches = store.db.prepare(`SELECT turn_id,ref,created_at FROM file_sources
    WHERE session_id=? AND path IN (?,?) AND kind='mention' ORDER BY seq DESC LIMIT ?`);
  for (const row of matches.iterate(sid, target, root ? target : sourcePath(null, relative(join(home, 'exports', sid), target)), max + 1)) {
    const turn = String(row.turn_id);
    if (turn && !mentions.has(turn)) mentions.set(turn, {
      id: String(row.ref), source: 'mention', createdAt: String(row.created_at), turnId: turn,
    });
  }
  const rows = store.all<Revision>(`SELECT ` + fields + ` FROM file_snapshots
    WHERE session_id=? AND file_path=? ORDER BY rowid DESC LIMIT ?`, sid, name, max + 1);
  // 写前副本必须与该次写入的结果哈希吻合。外部编辑打断连续性时保留独立的写前版本。
  const copies = new Map<string, string>();
  const writes = new Set(rows.map(row => row.after));
  for (const row of rows) {
    if (!row.before || !row.backup) continue;
    try {
      const expected = join(home, 'snapshots', sid, row.turn, row.id + '.bak');
      if (expected !== row.backup || !fileInfo(workspacePath(home, expected, true))?.isFile()) row.backup = null;
    } catch { row.backup = null; }
    if (row.backup) copies.set(row.before, 'backup:' + row.id);
  }
  for (const row of rows) {
    check?.();
    const source = value('snapshot', row.id);
    const content = row.after && hasContent(home, sid, row.after) ? 'content:' + row.id : undefined;
    const common = { createdAt: row.created, reverted: Boolean(row.reverted) };
    items.push({
      ...common, id: row.id, turnId: row.turn, source: source === 'export' || source === 'restore' || source === 'copy' ? source : 'write', version: content ?? copies.get(row.after) ?? (row.patch && row.after && (!row.before || row.backup) ? 'patch:' + row.id : undefined),
      callId: value('call', row.id) ?? (call.get(sid, row.turn, target)?.value as string | undefined),
    });
    if (row.backup && !writes.has(row.before)) {
      items.push({ ...common, id: 'before:' + row.id, source: 'before', version: 'backup:' + row.id });
      writes.add(row.before);
    }
  }
  if (root) {
    indexCheckpointPaths(store, sid, check);
    const repo = store.get<{ repo: string }>('SELECT repo_root AS repo FROM git_checkpoints WHERE session_id=? ORDER BY rowid DESC LIMIT 1', sid)?.repo;
    if (repo && within(repo, root)) {
      const key = relative(repo, target).split(sep).join('/');
      const changes = store.db.prepare(`SELECT c.id,c.turn_id AS turn,c.created_at AS created,c.reverted,
        f.is_new,f.deleted,f.undone FROM file_checkpoint_paths f JOIN git_checkpoints c ON c.id=f.checkpoint_id
        WHERE f.session_id=? AND c.repo_root=? AND c.after_tree IS NOT NULL AND f.path=? ORDER BY c.rowid DESC LIMIT ?`);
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
    item.task = value('task', item.turnId);
    if (item.task === undefined) delete item.turnId;
  }
  return { path: relative(root ?? join(home, 'exports', sid), target), missing: !fileInfo(target), items: items.slice(0, max), limited: limited || items.length > max };
}

export async function readVersion(store: Store, home: string, sid: string, path: string, version: string): Promise<{ target: string; bytes: Buffer }> {
  const { root, target, name } = locate(store, home, sid, path);
  if (version.includes('/')) {
    const [link, key, invalidKey] = version.split('/');
    const alias = movesTo(store, sid, name).find(item => item.id === link);
    if (!alias || !key || invalidKey !== undefined) throw unavailable();
    const entry = versionsAt(store, home, sid, alias.origin).items.find(item => item.version === key && item.createdAt <= alias.created);
    if (!entry) throw unavailable();
    const saved = await readVersion(store, home, sid, alias.origin, key);
    if (movedFrom(store, sid, alias.origin)?.destination !== name) throw invalid();
    return { target, bytes: saved.bytes };
  }
  const [type, id, extra] = version.split(':');
  if (extra !== undefined || !id || !isPortablePathSegment(id)) throw unavailable();
  if (type === 'backup' || type === 'patch' || type === 'content') {
    const row = store.get<Revision>('SELECT ' + fields + ' FROM file_snapshots WHERE id=? AND session_id=? AND file_path=?', id, sid, name);
    if (!row || !isPortablePathSegment(row.turn)) throw unavailable();
    if (type === 'content') return { target, bytes: readContent(home, sid, row.after) };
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

// 解析不可信的压缩工作簿时隔离堆和执行时间，失败仍可按摘要比较、恢复。
function compareExcel(before: Buffer, after: Buffer, check?: () => void) {
  return new Promise<SheetChanges[] | undefined>((resolve, reject) => {
    const url = new URL(import.meta.url.endsWith('.ts') ? './excel-diff-worker.ts' : './excel-diff-worker.js', import.meta.url);
    const worker = new Worker(url, { workerData: { before, after }, resourceLimits: { maxOldGenerationSizeMb: 224 } });
    const deadline = Date.now() + 12000;
    const timer = setInterval(() => {
      try { check?.(); } catch (error) { reject(error); void worker.terminate(); }
      if (Date.now() >= deadline) void worker.terminate();
    }, 100);
    worker.once('message', result => { resolve(result); void worker.terminate(); });
    worker.once('error', () => resolve(undefined));
    worker.once('exit', () => { clearInterval(timer); resolve(undefined); });
  });
}

export async function compareVersion(store: Store, home: string, sid: string, path: string, version: string, base?: string, check?: () => void): Promise<VersionDiff> {
  const { target, bytes } = await readVersion(store, home, sid, path, version);
  if (locate(store, home, sid, path).target !== target) throw invalid();
  if (base === version) {
    const digest = hash({ bytes, mode: 0 });
    return { currentHash: digest, versionHash: digest, currentBytes: bytes.length, versionBytes: bytes.length };
  }
  const current = base ? { bytes: (await readVersion(store, home, sid, path, base)).bytes, mode: 0 } : readFileState(target, limit);
  if (!current) return { missing: true, currentHash: '', currentBytes: 0, versionHash: hash({ bytes, mode: 0 }), versionBytes: bytes.length };
  const result: VersionDiff = {
    currentHash: hash(current), versionHash: hash({ bytes, mode: 0 }),
    currentBytes: current.bytes.length, versionBytes: bytes.length,
  };
  if (result.currentHash === result.versionHash) return result;
  if (/\.xlsx$/iu.test(target)) {
    if (Math.max(current.bytes.length, bytes.length) <= 8 * 1024 * 1024) {
      result.sheets = await compareExcel(current.bytes, bytes, check);
    }
    if (!result.sheets) result.excelNotice = '工作簿过大、过于复杂或无法解析，仅比较大小和内容摘要。';
    return result;
  }
  if (Math.max(current.bytes.length, bytes.length) > 512 * 1024 ||
      current.bytes.includes(0) || bytes.includes(0)) return result;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let from: string, to: string;
  try { from = decoder.decode(current.bytes); to = decoder.decode(bytes); } catch { return result; }
  const patch = structuredPatch(base ? '基准版本' : '当前文件', '所选版本', from, to, undefined, undefined, { timeout: 350, context: 2 });
  if (!patch) return result;
  const formatted = formatPatch(patch);
  const diff = formatted.slice(formatted.indexOf('@@ '));
  const visible = diff.slice(0, 32000).split('\n').slice(0, 500).join('\n');
  return { ...result, diff: visible, truncated: visible.length < diff.length };
}
