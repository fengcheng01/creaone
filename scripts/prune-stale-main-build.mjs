import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'electron', 'dist');
const removed = [];

function prune(directory) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      prune(path);
      continue;
    }
    const relativeOutput = relative(output, path).replaceAll('\\', '/');
    const match = /^(.*)\.(?:js|cjs)(?:\.map)?$/u.exec(relativeOutput);
    if (!match || existsSync(join(root, match[1] + '.ts')) || existsSync(join(root, match[1] + '.cts'))) continue;
    rmSync(path, { force: true });
    removed.push(relativeOutput);
  }
}

// TypeScript 不会删除已从源码移除的文件。打包包含整个 electron/dist，
// 因此每次 transpile 后都要清掉无对应源码的旧 JS，避免移除的功能继续被带进安装包。
prune(output);
if (removed.length) console.log('已清理无源码对应的旧编译产物：' + removed.join('、'));
