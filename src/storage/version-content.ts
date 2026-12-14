import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileInfo, isPortablePathSegment, workspacePath } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';
import { hash, readFileState } from './file-state.ts';

// 无完整补丁的写入按会话和内容摘要保存，随会话快照一起清理。
function contentPath(home: string, sid: string, digest: string) {
  if (!isPortablePathSegment(sid) || !/^[0-9a-f]{64}$/u.test(digest)) throw new ApiError(40301, '无效的历史版本');
  return workspacePath(home, join('version-content', sid, digest + '.bin'), true);
}

export function hasContent(home: string, sid: string, digest: string) {
  return !!digest && !!fileInfo(contentPath(home, sid, digest))?.isFile();
}

export function readContent(home: string, sid: string, digest: string) {
  const saved = readFileState(contentPath(home, sid, digest), 20 * 1024 * 1024);
  if (!saved || hash(saved) !== digest) throw new ApiError(40901, '历史副本不可用或已损坏');
  return saved.bytes;
}

export function retainContent(home: string, sid: string, digest: string, bytes: Buffer) {
  const target = contentPath(home, sid, digest);
  if (fileInfo(target)) {
    readContent(home, sid, digest);
    return;
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(contentPath(home, sid, digest), bytes, { flag: 'wx', mode: 0o600, flush: true });
}
