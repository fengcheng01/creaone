import { randomUUID } from 'node:crypto';
import { opendirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileInfo, sessionFileTarget, within } from '../platform/paths.ts';
import type { Input, MoveResult } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { hash, readFileState } from './file-state.ts';

export type Move = { id: string; origin: string; destination: string; created: string };

export function movesTo(store: Store, sid: string, name: string) {
  return store.all<Move>(`SELECT id,origin,destination,created_at AS created FROM file_moves
    WHERE session_id=? AND destination=? ORDER BY rowid DESC`, sid, name);
}

export function movedFrom(store: Store, sid: string, name: string) {
  return store.get<Move>(`SELECT id,origin,destination,created_at AS created FROM file_moves
    WHERE session_id=? AND origin=?`, sid, name);
}

const limit = 20 * 1024 * 1024;
const conflict = () => new ApiError(40901, '路径或内容已变化，请重新检查关联');

// 只在用户要求时查找相同内容。绝不按文件名或时间自动合并两份历史。
export async function versionMove(store: Store, home: string, sid: string, input: Input<'versionMove'>,
  check?: () => void): Promise<MoveResult> {
  const root = store.workspace(store.session(sid).workspaceId).rootPath;
  const base = root ?? join(home, 'exports', sid);
  const name = (target: string) => root ? relative(root, target) : target;
  const resolve = (path: string) => {
    const file = sessionFileTarget(root, home, sid, path);
    if (relative(base, file).split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) throw conflict();
    return file;
  };
  const source = resolve(input.path);
  const origin = name(source);
  const old = movedFrom(store, sid, origin);
  if (input.action === 'unlink') {
    if (!old || !input.destination || old.destination !== name(resolve(input.destination))) throw conflict();
    store.run('DELETE FROM file_moves WHERE id=? AND session_id=?', old.id, sid);
    return { candidates: [] };
  }
  if (fileInfo(source) || old) throw conflict();
  const { fileVersions, readVersion } = await import('./file-versions.ts');
  const history = fileVersions(store, home, sid, input.path, check);
  const latest = history.items.find(item => item.version);
  if (!latest?.version) throw new ApiError(40401, '没有可验证的历史版本');
  const bytes = (await readVersion(store, home, sid, input.path, latest.version)).bytes;
  const expected = hash({ bytes, mode: 0 });
  const ext = extname(source).toLowerCase();
  check?.();
  const candidates: string[] = [];
  if (input.action === 'search') {
    let scanned = 0, budget = 64 * 1024 * 1024;
    const queue = [base];
    let limited = false;
    outer: while (queue.length && !limited) {
      const folder = queue.shift()!;
      let dir;
      try { dir = opendirSync(resolve(folder)); } catch { continue; }
      try {
        for (let entry; (entry = dir.readSync());) {
          check?.();
          if (++scanned > 5000 || candidates.length >= 12) { limited = true; break outer; }
          if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
          const path = join(folder, entry.name);
          if (entry.isDirectory()) {
            if (root && !within(home, path) && entry.name !== 'node_modules') queue.push(path);
            continue;
          }
          if (!entry.isFile() || extname(path).toLowerCase() !== ext) continue;
          try {
            const target = resolve(path);
            if (fileInfo(target)?.size !== bytes.length) continue;
            if ((budget -= bytes.length) < 0) { limited = true; break outer; }
            if (hash(readFileState(target, limit)) === expected) candidates.push(relative(base, target));
          } catch { /* 跳过不可访问的路径或查找过程中变化的文件 */ }
        }
      } finally { dir.closeSync(); }
    }
    return { candidates, limited };
  }
  if (!input.destination) throw conflict();
  const target = resolve(input.destination);
  const destination = name(target);
  if (extname(target).toLowerCase() !== ext || target === source) throw new ApiError(40001, '请选择相同扩展名的文件');
  const digest = hash(readFileState(target, limit));
  if (!digest) throw new ApiError(40401, '新位置没有找到文件');
  const path = relative(base, target);
  if (input.action === 'check') return { path, candidates, matched: expected === digest, digest };
  if (digest !== input.digest || fileInfo(source)) throw conflict();
  store.transaction(() => {
    if (movedFrom(store, sid, origin) || movedFrom(store, sid, destination) || movesTo(store, sid, destination).length) {
      throw new ApiError(40901, '此路径已有其他关联，请先解除关联');
    }
    if (movesTo(store, sid, origin).length >= 20) throw new ApiError(40901, '关联的历史路径过多');
    store.run('UPDATE file_moves SET destination=? WHERE session_id=? AND destination=?', destination, sid, origin);
    store.run('INSERT INTO file_moves VALUES(?,?,?,?,?)', randomUUID(), sid, origin, destination, new Date().toISOString());
  });
  return { candidates, path };
}
