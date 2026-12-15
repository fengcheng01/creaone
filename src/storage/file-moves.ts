import { createHash, randomUUID } from 'node:crypto';
import { opendirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileInfo, sessionFileTarget, within } from '../platform/paths.ts';
import type { Input, MovePreview, MoveResult } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { hash, readFileState } from './file-state.ts';

export type Move = { id: string; origin: string; destination: string; linkedTo: string | null; created: string };

export function movesTo(store: Store, sid: string, name: string) {
  return store.all<Move>(`SELECT id,origin,destination,linked_to AS linkedTo,created_at AS created FROM file_moves
    WHERE session_id=? AND destination=? ORDER BY rowid DESC`, sid, name);
}

export function movedFrom(store: Store, sid: string, name: string) {
  return store.get<Move>(`SELECT id,origin,destination,linked_to AS linkedTo,created_at AS created FROM file_moves
    WHERE session_id=? AND origin=?`, sid, name);
}

const limit = 20 * 1024 * 1024;
const conflict = () => new ApiError(40901, '路径或内容已变化，请重新检查关联');

function movePaths(store: Store, home: string, sid: string) {
  const root = store.workspace(store.session(sid).workspaceId).rootPath;
  const base = root ?? join(home, 'exports', sid);
  const name = (target: string) => root ? relative(root, target) : target;
  const resolve = (path: string) => {
    const file = sessionFileTarget(root, home, sid, path);
    if (relative(base, file).split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) throw conflict();
    return file;
  };
  return { root, base, name, resolve };
}

type Paths = ReturnType<typeof movePaths>;
type Source = { origin: string; ext: string; size: number; digest: string; version: string };

async function readSource(store: Store, home: string, sid: string, paths: Paths, path: string, check?: () => void): Promise<Source> {
  const source = paths.resolve(path);
  const origin = paths.name(source);
  if (fileInfo(source) || movedFrom(store, sid, origin)) throw conflict();
  const { fileVersions, readVersion } = await import('./file-versions.ts');
  const history = fileVersions(store, home, sid, path, check);
  const version = history.items.find(item => item.version)?.version;
  if (!version) throw new ApiError(40401, '没有可验证的历史版本');
  const { bytes } = await readVersion(store, home, sid, path, version);
  check?.();
  return { origin, ext: extname(source).toLowerCase(), size: bytes.length, digest: hash({ bytes, mode: 0 }), version };
}

// 批量查找只遍历一次目录。相同内容的多个原路径共享候选，不能据此自动判断归属。
function search(paths: Paths, home: string, sources: Source[], check?: () => void) {
  const { base, root, resolve } = paths;
  const hits = new Map<string, string[]>();
  const sizes = new Set<string>();
  const extensions = new Set<string>();
  for (const { ext, size, digest } of sources) {
    extensions.add(ext);
    sizes.add(ext + ':' + size);
    hits.set(ext + ':' + digest, []);
  }
  let scanned = 0, budget = 64 * 1024 * 1024;
  const queue = [base];
  let limited = false;
  outer: while (queue.length && hits.size) {
    const folder = queue.shift()!;
    let dir;
    try { dir = opendirSync(resolve(folder)); } catch { continue; }
    try {
      for (let entry; (entry = dir.readSync());) {
        check?.();
        if (++scanned > 5000) { limited = true; break outer; }
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
          if (root && !within(home, path) && entry.name !== 'node_modules') queue.push(path);
          continue;
        }
        const ext = extname(path).toLowerCase();
        if (!entry.isFile() || !extensions.has(ext)) continue;
        try {
          const target = resolve(path);
          const size = fileInfo(target)?.size;
          if (size === undefined || !sizes.has(ext + ':' + size)) continue;
          if ((budget -= size) < 0) { limited = true; break outer; }
          const matches = hits.get(ext + ':' + hash(readFileState(target, size)));
          if (matches && matches.length < 12) matches.push(relative(base, target));
          else if (matches) limited = true;
        } catch { /* 跳过不可访问的路径或查找过程中变化的文件 */ }
      }
    } finally { dir.closeSync(); }
  }
  return { limited, candidates: (source: Source) => hits.get(source.ext + ':' + source.digest)! };
}

function linkIssue(store: Store, sid: string, origin: string, destination: string) {
  if (movedFrom(store, sid, origin) || movedFrom(store, sid, destination) || movesTo(store, sid, destination).length) {
    return '此路径已有其他关联，请先解除关联';
  }
  if (movesTo(store, sid, origin).length >= 20) return '关联的历史路径过多';
}

function saveLink(store: Store, sid: string, origin: string, destination: string) {
  const issue = linkIssue(store, sid, origin, destination);
  if (issue) throw new ApiError(40901, issue);
  store.run('UPDATE file_moves SET destination=? WHERE session_id=? AND destination=?', destination, sid, origin);
  store.run('INSERT INTO file_moves(id,session_id,origin,destination,created_at,linked_to) VALUES(?,?,?,?,?,?)',
    randomUUID(), sid, origin, destination, new Date().toISOString(), destination);
}

function planFor(store: Store, sid: string, source: Source, destination: string) {
  return createHash('sha256').update(JSON.stringify([sid, source, movesTo(store, sid, source.origin), destination])).digest('hex');
}

async function batchMove(store: Store, home: string, sid: string, paths: Paths,
  input: Extract<Input<'versionMove'>, { action: 'scan' | 'linkBatch' }>, check?: () => void): Promise<MoveResult> {
  // readSource 会先更新检查点索引。直接核对索引，避免目标的旧写入被 200 条较新的回复提及挤出展示列表。
  const snapshot = store.db.prepare('SELECT 1 FROM file_snapshots WHERE session_id=? AND file_path=? LIMIT 1');
  const checkpoint = store.db.prepare(`SELECT 1 FROM file_checkpoint_paths f JOIN git_checkpoints c ON c.id=f.checkpoint_id
    WHERE f.session_id=? AND f.path=? AND c.repo_root=? AND c.after_tree IS NOT NULL LIMIT 1`);
  const { root } = paths;
  const repos = root ? store.all<{ repo: string }>(
    'SELECT DISTINCT repo_root AS repo FROM git_checkpoints WHERE session_id=? AND after_tree IS NOT NULL', sid,
  ).filter(({ repo }) => within(repo, root)) : [];
  const issueFor = (source: Source, destination: string) => {
    const issue = linkIssue(store, sid, source.origin, destination);
    if (issue) return issue;
    if (snapshot.get(sid, destination) || (root && repos.some(({ repo }) =>
      checkpoint.get(sid, relative(repo, join(root, destination)).split(sep).join('/'), repo)))) {
      return '新位置已有独立历史，请单独核对';
    }
  };
  if (input.action === 'scan') {
    const preview: MovePreview[] = [];
    const sources = new Map<MovePreview, Source>();
    for (const path of input.paths) {
      check?.();
      const row: MovePreview = { path, choices: [] };
      preview.push(row);
      try {
        sources.set(row, await readSource(store, home, sid, paths, path, check));
      } catch (error) {
        check?.();
        if (!(error instanceof ApiError)) throw error;
        row.issue = error.message;
      }
    }
    const found = search(paths, home, [...sources.values()], check);
    for (const [row, source] of sources) {
      for (const destination of found.candidates(source)) {
        check?.();
        const target = paths.name(paths.resolve(destination));
        const issue = issueFor(source, target);
        row.choices.push(issue ? { destination, conflict: issue } : { destination, plan: planFor(store, sid, source, target) });
      }
    }
    return { candidates: [], preview, limited: found.limited };
  }

  // Git 版本读取可能等待子进程，放在事务外。写入前同步重验内容、路径和关联链。
  const prepared: { source: Source; destination: string; link: typeof input.links[number] }[] = [];
  const used = new Set<string>();
  for (const link of input.links) {
    check?.();
    const source = await readSource(store, home, sid, paths, link.path, check);
    const target = paths.resolve(link.destination);
    const destination = paths.name(target);
    for (const name of [source.origin, destination]) {
      const key = process.platform === 'win32' ? name.toLowerCase() : name;
      if (used.has(key)) throw new ApiError(40901, '同一路径只能关联一次，请重新选择');
      used.add(key);
    }
    if (source.ext !== extname(target).toLowerCase() || planFor(store, sid, source, destination) !== link.plan) throw conflict();
    prepared.push({ source, destination, link });
  }
  store.transaction(() => {
    for (const { source, destination, link } of prepared) {
      check?.();
      const issue = issueFor(source, destination);
      if (issue) throw new ApiError(40901, issue);
      if (fileInfo(paths.resolve(source.origin)) || planFor(store, sid, source, destination) !== link.plan ||
          hash(readFileState(paths.resolve(destination), limit)) !== source.digest) throw conflict();
      saveLink(store, sid, source.origin, destination);
    }
    check?.();
  });
  return { candidates: [], linked: prepared.length };
}

export async function versionMove(store: Store, home: string, sid: string, input: Input<'versionMove'>,
  check?: () => void): Promise<MoveResult> {
  const paths = movePaths(store, home, sid);
  if (input.action === 'scan' || input.action === 'linkBatch') return batchMove(store, home, sid, paths, input, check);
  const { resolve, name, base } = paths;
  if (input.action === 'unlink') {
    const old = movedFrom(store, sid, name(resolve(input.path)));
    if (!old || !input.destination || old.destination !== name(resolve(input.destination))) throw conflict();
    store.run('DELETE FROM file_moves WHERE id=? AND session_id=?', old.id, sid);
    return { candidates: [] };
  }
  const source = await readSource(store, home, sid, paths, input.path, check);
  if (input.action === 'search') {
    const found = search(paths, home, [source], check);
    return { candidates: found.candidates(source), limited: found.limited };
  }
  if (!input.destination) throw conflict();
  const target = resolve(input.destination);
  const destination = name(target);
  if (extname(target).toLowerCase() !== source.ext || destination === source.origin) throw new ApiError(40001, '请选择相同扩展名的文件');
  const digest = hash(readFileState(target, limit));
  if (!digest) throw new ApiError(40401, '新位置没有找到文件');
  const path = relative(base, target);
  if (input.action === 'check') {
    const issue = linkIssue(store, sid, source.origin, destination);
    if (issue) throw new ApiError(40901, issue);
    return { path, candidates: [], matched: source.digest === digest, digest };
  }
  if (digest !== input.digest || fileInfo(resolve(input.path))) throw conflict();
  store.transaction(() => saveLink(store, sid, source.origin, destination));
  return { candidates: [], path };
}
