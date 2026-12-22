import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const configured = process.env.CREAONE_DOC_PATHS_JSON
  ? JSON.parse(process.env.CREAONE_DOC_PATHS_JSON)
  : process.argv.slice(2);
const paths = configured.filter(path => /\.(?:md|markdown)$/iu.test(path));
if (!paths.length) {
  console.log('没有需要校验的文档文件');
  process.exit(0);
}
for (const path of paths) {
  if (!existsSync(path)) throw new Error(`文档不存在：${path}`);
  const text = readFileSync(path, 'utf8');
  if (/^(?:<{7}|={7}|>{7})(?: |$)/mu.test(text)) throw new Error(`文档包含未解决的合并冲突：${path}`);
  if ((text.match(/^```/gmu) || []).length % 2 !== 0) throw new Error(`文档代码围栏未闭合：${path}`);
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/gu)) {
    const target = match[1];
    if (/^(?:https?:|mailto:|#)/iu.test(target)) continue;
    const local = resolve(dirname(path), decodeURIComponent(target.split('#')[0]));
    if (!existsSync(local)) throw new Error(`文档本地链接不存在：${path} -> ${target}`);
  }
}
console.log(`文档基础校验通过：${paths.length} 个文件`);
