import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('顶部工作区导航始终纯图标，保留中文悬停提示和无障碍标签', () => {
  const source = read('../src/components/TitleBar.tsx');
  const nav = source.slice(source.indexOf('<nav ref={viewSwitcherRef}'), source.indexOf('</nav>', source.indexOf('<nav ref={viewSwitcherRef}')));
  const tabs = [...nav.matchAll(/<button\b([\s\S]*?)>([\s\S]*?)<\/button>/g)];
  assert.equal(tabs.length, 3);
  for (const [i, label] of ['对话', '编排', '自由流程'].entries()) {
    assert.ok(tabs[i][1].includes(`aria-label="${label}"`));
    assert.match(tabs[i][1], /\bdata-tooltip=/);
    assert.match(tabs[i][2], /<(?:MessageSquare|Workflow|GitBranch)\s/);
    assert.doesNotMatch(tabs[i][2], /[\u4e00-\u9fff]/u);
  }
  const css = read('../src/styles/workbench-slim.css');
  assert.doesNotMatch(css, /\.view-caption\b/);
  assert.match(css, /\.titlebar \.titlebar-view-tab\s*\{[^}]*width:\s*32px/);
});
