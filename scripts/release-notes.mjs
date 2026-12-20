import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const typeLabels = new Map([
  ['feat', '新增'],
  ['fix', '修复'],
  ['perf', '优化'],
  ['refactor', '重构'],
  ['docs', '文档'],
  ['test', '测试'],
  ['chore', '维护'],
  ['build', '构建'],
  ['ci', '持续集成'],
  ['revert', '回退'],
]);

const releaseCommit = /^(?:chore\(release\)|release)(?:\([^)]*\))?[!]?:\s*/iu;
const conventionalCommit = /^(feat|fix|perf|refactor|docs|test|chore|build|ci|revert)(?:\(([^)]+)\))?[!]?:\s*(.+)$/iu;
const maxItems = 50;

/** 把提交主题转成一行可读的更新日志；版本升级提交不进入用户日志。 */
export function formatReleaseSubject(subject) {
  const text = String(subject ?? '').trim().replace(/\s+/gu, ' ');
  if (!text || releaseCommit.test(text)) return '';
  const conventional = conventionalCommit.exec(text);
  if (!conventional) return '- ' + text;
  const label = typeLabels.get(conventional[1].toLowerCase()) ?? '';
  const scope = conventional[2]?.trim() ? '（' + conventional[2].trim() + '）' : '';
  return '- ' + label + scope + '：' + conventional[3].trim();
}

/** 生成发布日志正文，按提交时间倒序，去重并限制条目数量。 */
export function buildReleaseNotes(subjects) {
  const items = [];
  const seen = new Set();
  for (const subject of subjects) {
    const line = formatReleaseSubject(subject);
    if (!line || seen.has(line)) continue;
    seen.add(line);
    items.push(line);
  }
  if (!items.length) return '- 常规维护与问题修复';
  if (items.length <= maxItems) return items.join('\n');
  return [...items.slice(0, maxItems), `- 以及其他 ${items.length - maxItems} 项改动`].join('\n');
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function previousReleaseTag(tag) {
  try {
    return git(['describe', '--tags', '--abbrev=0', tag + '^']);
  } catch {
    return '';
  }
}

function main() {
  const tag = process.env.GITHUB_REF_NAME || process.argv[2] || '';
  if (!tag) {
    console.error('需要目标发布标签（GITHUB_REF_NAME 或命令行参数）');
    process.exit(1);
  }
  const previous = previousReleaseTag(tag);
  const range = previous ? previous + '..' + tag : tag;
  const subjects = git(['log', '--no-merges', '--pretty=format:%s', range]).split(/\r?\n/u);
  process.stdout.write(buildReleaseNotes(subjects) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
