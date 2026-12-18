import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { inflateRawSync, deflateRawSync } from 'node:zlib';
import { artifactPage, cachedTableExport } from '../src/storage/artifact-blocks.ts';
import { SeekIndex } from '../src/storage/artifact-seek.ts';
import { indexLogs } from '../src/storage/log-search.ts';
import { largeText } from '../src/storage/artifact-text.ts';
import { formatToolText, toolPageOffsets } from '../common/tool-text.ts';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-blocks-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const workspaceId = store.workspaces()[0].id;
  const id = store.createSession({ workspaceId }).id;
  const other = store.createSession({ workspaceId }).id;
  const read = (kind, owner, page, params = {}, session = id) =>
    artifactPage(store, session, kind, owner, new URLSearchParams({ ...params, page: String(page) }));
  const count = () => store.get('SELECT count(*) AS n FROM artifact_blocks').n;
  return { store, home, id, other, read, count };
}

test('工具分块支持跳至末页，跨页保留换行和代理对，已建索引的正文不再整份读取', t => {
  const { store, id, other, read, count } = fixture(t);
  const content = '🧭'.repeat(50000) + '\r\n' + '逐行输出\n'.repeat(20000);
  const args = { path: 'a', content };
  const output = { stdout: content + '最后一行', exitCode: 0 };
  const call = store.append(id, 'tool', 'tool_call', { args });
  const result = store.append(id, 'tool', 'tool_result', { output });
  assert.equal(count(), 0, '写入时不压缩未打开的正文');
  read('args', call, 0);
  read('output', result, 0);
  assert.ok(count() > 10);
  const payloads = store.historyPage(id, undefined, true).events.map(event => event.payload);
  assert.equal(payloads[0].argsRef, call);
  assert.equal(payloads[1].outputRef, result);
  const probe = t.mock.method(store.db, 'prepare');
  for (const [kind, owner, value] of [['args', call, args], ['output', result, output]]) {
    const { pages } = read(kind, owner, 0);
    assert.ok(read(kind, owner, pages - 1).text.length > 0);
    const parts = Array.from({ length: pages }, (_, i) => read(kind, owner, i).text);
    assert.ok(parts.every(part => part.length <= 8192 && part.isWellFormed()));
    assert.equal(parts.join(''), formatToolText(value));
    for (const bad of [-1, '2.1', '1e2', '01', pages]) assert.throws(() => read(kind, owner, bad), { code: 40001 });
  }
  assert.ok(probe.mock.calls.every(call => !call.arguments[0].includes('payload_json')));
  assert.throws(() => read('output', result, 0, {}, other), { code: 40401 });
  assert.throws(() => read('args', result, 0), { code: 40401 });
  assert.throws(() => read('diff', result, 0, { source: 'output', path: '' }), { code: 40001 });
  store.deleteSession(id);
  assert.equal(count(), 0);
  assert.equal(store.get('SELECT count(*) AS n FROM event_summaries').n, 0);
});

test('旧快照首次展开生成索引，长单行、CRLF 与多字节文本可以完整拼回，工作树变更使旧块失效', t => {
  const { store, id, other, read, count } = fixture(t);
  const path = 'src/项目 + 新.ts';
  const diff = '+a\r\n'.repeat(320) + '-' + 'x'.repeat(16382) + '🌱'.repeat(12000) + '\r\n+完毕';
  store.run("INSERT INTO file_snapshots VALUES('snap',?,'t',?,1,'','hash',NULL,NULL,1,0,?,0,?,NULL)", id, path, diff, new Date().toISOString());
  const params = { source: 'file_snapshot', path };
  assert.equal(count(), 0);
  const { pages } = read('diff', 'snap', 0, params);
  assert.equal(count(), pages + 1);
  const chunks = Array.from({ length: pages }, (_, i) => read('diff', 'snap', i, params).text);
  assert.equal(chunks[0], '+a\r\n'.repeat(160));
  assert.ok(chunks.every(text => text.isWellFormed() && text.length <= 16385));
  assert.equal(chunks.join(''), diff);
  assert.throws(() => read('diff', 'snap', 0, { ...params, path: 'other' }), { code: 40401 });
  assert.throws(() => read('diff', 'snap', 0, params, other), { code: 40401 });
  store.createAgentTask({ id: 'worker', sessionId: id, parentTurnId: 't', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: 'frontend', taskPrompt: '检查', mode: 'workspace_write', modelId: 'demo' });
  for (const diffText of ['+旧', '+新']) {
    store.updateAgentTask('worker', { files: [{ filePath: path, diffText }] });
    assert.equal(read('diff', 'worker', 0, { source: 'worktree_task', path }).text, diffText);
  }
});

test('表格按字节和行数分块，搜索排序跨页且图表维持原始顺序', t => {
  const { store, id, read, other } = fixture(t);
  const rows = Array.from({ length: 100 }, (_, i) => ({ n: i, label: 'row-' + i, text: 'x'.repeat(10000) }));
  const event = store.append(id, 'tool', 'artifact_preview', { kind: 'table', payload: { title: '样本', columns: ['n', 'label', 'text'], rows } });
  const compact = store.historyPage(id, undefined, true).events[0].payload.payload;
  assert.equal(compact.rowCount, 100);
  assert.deepEqual(compact.rows, []);
  const part = read('table', event, 0);
  assert.ok(part.rows.length < 30);
  const all = Array.from({ length: part.pages }, (_, i) => read('table', event, i).rows).flat();
  assert.deepEqual(all, rows);
  const filter = read('table', event, 0, { q: 'ROW-9', column: 'n', dir: 'desc' });
  assert.deepEqual(filter.indices, [99, 98, 97, 96, 95, 94, 93, 92, 91, 90, 9]);
  assert.equal(filter.rows[0].n, 99);
  assert.equal(filter.chartRows[0].n, 0);
  assert.ok(!Object.hasOwn(filter.chartRows[0], 'text'));
  assert.deepEqual(read('table', event, 0, { q: '不存在' }).rows, []);
  assert.throws(() => read('table', event, 0, {}, other), { code: 40401 });
  assert.throws(() => read('table', event, 0, { column: 'missing', dir: 'asc' }), { code: 40001 });
});

test('侧栏选择图表字段时读取完整样本，默认缓存和旧索引仍保持兼容', t => {
  const { store, id, read } = fixture(t);
  const rows = Array.from({ length: 45 }, (_, i) => ({
    day: `第 ${i + 1} 天`,
    module: `模块-${i}`,
    duration: i * 7,
    lateNumber: i < 30 ? '暂无' : i,
    note: '不进入图表'
  }));
  const event = store.append(id, 'tool', 'artifact_preview', {
    kind: 'table', title: '构建耗时', columns: ['day', 'module', 'duration', 'lateNumber', 'note'],
    rows, chart: { type: 'donut', labelKey: 'module', valueKey: 'duration', unit: '秒' }
  });
  const initial = read('table', event, 0);
  assert.equal(initial.chartRows.length, 12);
  assert.deepEqual(initial.numericColumns, ['duration', 'lateNumber']);
  const selected = read('table', event, 0, { chartLabel: 'module', chartValue: 'duration' });
  assert.equal(selected.rows.length, initial.rows.length);
  assert.deepEqual(selected.chart, { type: 'donut', labelKey: 'module', valueKey: 'duration', unit: '秒' });
  assert.equal(selected.chartRows.length, 45);
  assert.deepEqual(selected.chartRows[44], { module: '模块-44', duration: 308 });
  assert.ok(selected.chartRows.every(row => Object.keys(row).sort().join(',') === 'duration,module'));
  const chartFields = { chartLabel: 'module', chartValue: 'duration' };
  const filtered = read('table', event, 0, { ...chartFields, chartRange: 'filtered', q: '第 3 天' });
  assert.equal(filtered.chartRange, 'filtered');
  assert.deepEqual(filtered.rows.map(row => row.day), ['第 3 天']);
  assert.deepEqual(filtered.chartRows, [{ module: '模块-2', duration: 14 }]);
  const empty = read('table', event, 0, { ...chartFields, chartRange: 'filtered', q: '没有这一行' });
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.chartRows.length, 0);
  assert.equal(read('table', event, 0, { ...chartFields, chartRange: 'all', q: '第 3 天' }).chartRows.length, 45);
  assert.equal(read('table', event, 0, { ...chartFields, q: '第 3 天' }).chartRows.length, 45);
  for (const params of [
    { chartLabel: 'module' },
    { chartValue: 'duration' },
    { chartLabel: 'missing', chartValue: 'duration' },
    { chartLabel: 'module', chartValue: 'missing' },
    { chartLabel: 'module', chartValue: 'module' },
    { ...chartFields, chartRange: 'recent' },
    { chartRange: 'all' }
  ]) assert.throws(() => read('table', event, 0, params), { code: 40001 });

  // 模拟升级前只保存 12 条图表样本、没有数值列清单的旧索引。
  const header = JSON.parse(inflateRawSync(store.get('SELECT body FROM artifact_blocks WHERE part=-1').body).toString());
  delete header.numericColumns;
  store.run('UPDATE artifact_blocks SET body=? WHERE part=-1', deflateRawSync(JSON.stringify(header)));
  const legacyDefault = read('table', event, 0);
  assert.equal(legacyDefault.chartRows.length, 12);
  assert.deepEqual(legacyDefault.numericColumns, ['duration', 'lateNumber']);
  const legacy = read('table', event, 0, { chartLabel: 'module', chartValue: 'lateNumber' });
  assert.deepEqual(legacy.numericColumns, ['duration', 'lateNumber']);
  assert.equal(legacy.chartRows.length, 15);
  assert.deepEqual(legacy.chartRows[0], { module: '模块-30', lateNumber: 30 });
});

test('大工具流式解码保留跨 128 KiB 边界的 UTF-8、反斜杠、引号和 Unicode 转义，逐页与全文一致', t => {
  const { store, id, read } = fixture(t);
  const chunk = 128 * 1024;
  const escaped = ['🌱', '汉', '\n', '"', '\\', '\u0001', '\u001a', '\u0000', '\t', '\r\n', '\\u0001', '连续\\\\\\"'];
  const body = '起始\n' + 'x'.repeat(chunk - 9) + '🌱' +
    escaped.map((value, i) => 'y'.repeat(chunk - (i % 5) - 4) + value).join('') +
    '日志🌱\r\n'.repeat(90000) + 'END';
  for (const [kind, data] of [['args', { path: '输入', text: body, count: 2 }], ['output', body]]) {
    const owner = store.append(id, 'tool', kind === 'args' ? 'tool_call' : 'tool_result', { [kind]: data });
    const chunks = largeText(store, id, kind, owner, '');
    assert.ok(chunks);
    const expected = formatToolText(data);
    const offsets = toolPageOffsets(expected);
    assert.equal(read(kind, owner, 0).pages, offsets.length);
    for (const [n, start] of offsets.entries()) {
      assert.equal(read(kind, owner, n).text, expected.slice(start, offsets[n + 1]));
    }
  }
});

test('大文件差异可拼回原文，复杂 JSON 及多长字段保留标准格式，取消时不留下分块', t => {
  const { store, id, other, read, count } = fixture(t);
  const text = '+a\r\n'.repeat(32767) + '+b🌱' + 'x'.repeat(20000) + '\r\n+新行🌱\n'.repeat(180000) + '+结束';
  store.run("INSERT INTO file_snapshots VALUES('big',?,'t','file.ts',1,'','hash',NULL,NULL,1,0,?,0,?,NULL)",
    id, text, new Date().toISOString());
  const params = { source: 'file_snapshot', path: 'file.ts' };
  assert.ok(largeText(store, id, params.source, 'big', params.path));
  assert.equal(largeText(store, other, params.source, 'big', params.path), undefined);
  assert.equal(largeText(store, id, params.source, 'big', 'other.ts'), undefined);
  let calls = 0;
  assert.throws(() => artifactPage(store, id, 'diff', 'big', new URLSearchParams({ page: '0', ...params }), () => {
    if (++calls === 100) throw new Error('abort');
  }), /abort/);
  assert.equal(count(), 0);
  const { pages } = read('diff', 'big', 0, params);
  const parts = Array.from({ length: pages }, (_, n) => read('diff', 'big', n, params).text);
  assert.ok(parts.every(s => s.isWellFormed() && s.length <= 16385 && !s.endsWith('\r')));
  assert.ok(parts.join('') === text);
  for (const output of [{ nested: { text } }, { a: text, b: 'b'.repeat(80000) }, { a: 'x'.repeat(2100000) }]) {
    const owner = store.append(id, 'tool', 'tool_result', { output });
    assert.ok(largeText(store, id, 'output', owner, ''));
    const expected = formatToolText(output);
    const offsets = toolPageOffsets(expected);
    assert.equal(read('output', owner, offsets.length - 1).text, expected.slice(offsets.at(-1)));
  }
});

test('嵌套数组与多行日志混合时分段排版与标准格式一致，支持跨组的大元素', t => {
  const { store, id, read } = fixture(t);
  const items = Array.from({ length: 2500 }, (_, i) => ({
    i, '键"\\': [null, false, {}, [], { detail: '}],\\"🌱\n'.repeat(85) }],
  }));
  items[750].extra = '开始' + 'x'.repeat(131069) + '🌱\u0000\n' + '后'.repeat(50000);
  const args = { text: '前缀\\n'.repeat(40000) + '\n末尾', result: { nested: [items] }, err: 'a\nb' };
  for (const [kind, input] of [['args', args], ['output', items]]) {
    const owner = store.append(id, 'tool', kind === 'args' ? 'tool_call' : 'tool_result', { [kind]: input });
    const expected = formatToolText(input);
    const parts = Array.from(largeText(store, id, kind, owner, ''));
    assert.ok(parts.length > 10 && parts.join('') === expected);
    const offsets = toolPageOffsets(expected);
    for (const n of [0, Math.floor(offsets.length / 2), offsets.length - 1]) {
      const page = read(kind, owner, n);
      assert.equal(page.pages, offsets.length);
      assert.ok(page.text === expected.slice(offsets[n], offsets[n + 1]));
    }
  }
});

test('大表逐行校验，首列后出现数字时重选图表，错误或中断不留下缓存', t => {
  const { store, id, read, count } = fixture(t);
  const rows = Array.from({ length: 90 }, (_, i) => ({
    name: i < 85 ? 'row-' + i : String(i), score: i, text: '表格🌱\\"]},'.repeat(700),
  }));
  const data = { title: '记录', columns: ['name', 'score', 'text'], rows };
  const append = payload => store.append(id, 'tool', 'artifact_preview', { kind: 'table', payload });
  const bad = append({ ...data, rows: [...rows, { score: {} }] });
  const overflow = append({ ...data, rows: [...rows, ...Array(911).fill({})] });
  const owner = append(data);
  const chart = { type: 'line', labelKey: 'name', valueKey: 'score' };
  const flat = store.append(id, 'tool', 'artifact_preview', { kind: 'table', ...data, chart });
  const probe = t.mock.method(store.db, 'prepare');
  for (const invalid of [bad, overflow]) assert.throws(() => read('table', invalid, 0), { code: 40001 });
  let calls = 0;
  assert.throws(() => artifactPage(store, id, 'table', owner, new URLSearchParams('page=0'), () => {
    if (++calls === 50) throw new Error('cancel');
  }), /cancel/);
  assert.equal(count(), 0);
  const page = read('table', owner, 0);
  assert.equal(page.chart.valueKey, 'name');
  assert.deepEqual(page.chartRows, rows.slice(85).map(({ name, score }) => ({ name, score })));
  assert.deepEqual(read('table', flat, 0).chart, chart);
  assert.ok(probe.mock.calls.every(call => !call.arguments[0].includes('SELECT payload_json AS json')));
});

test('导出按指定顺序惰性读取缓存行，兼容旧表头，缓存失效时中断', t => {
  const { store, id, read, other } = fixture(t);
  const rows = Array.from({ length: 100 }, (_, i) => ({ i, text: '表格🌱'.repeat(1000) + i }));
  const owner = store.append(id, 'tool', 'artifact_preview', { kind: 'table', title: '导出', columns: ['i', 'text'], rows });
  const get = (session, indices) => cachedTableExport(store, session, owner, indices);
  assert.equal(get(id, [1]), undefined);
  read('table', owner, 0);
  assert.equal(get(other, [1]), undefined);
  assert.throws(() => get(id, [100]), { code: 40001 });
  const probe = t.mock.method(store.db, 'prepare');
  assert.deepEqual(Array.from(get(id, [99, 15, 3]).rows), [rows[99], rows[15], rows[3]]);
  assert.ok(probe.mock.calls.every(c => !c.arguments[0].includes('payload_json')));
  const header = JSON.parse(inflateRawSync(store.get('SELECT body FROM artifact_blocks WHERE part=-1').body));
  delete header.title;
  store.run('UPDATE artifact_blocks SET body=? WHERE part=-1', deflateRawSync(JSON.stringify(header)));
  const result = get(id, [2, 1]);
  assert.equal(result.title, '导出');
  assert.deepEqual(result.rows.next().value, rows[2]);
  store.run('DELETE FROM artifact_blocks');
  assert.throws(() => result.rows.next(), { code: 40901 });
});

test('深层 JSON 冷跳中间页提前返回指定内容，边界与完整排版一致，越界不发送预览', t => {
  const { store, id, read } = fixture(t);
  const items = Array.from({ length: 900 }, (_, i) => ({
    i, body: '构建结果🌱\\\n'.repeat(200), meta: [null, { key: '值' + i }],
  }));
  const output = Array.from({ length: 24 }).reduce(value => ({ child: value }), { items, done: true });
  const owner = store.append(id, 'tool', 'tool_result', { output });
  const text = formatToolText(output);
  const offsets = toolPageOffsets(text);
  const n = Math.floor(offsets.length / 2);
  const preview = [];
  const get = page => artifactPage(store, id, 'output', owner, new URLSearchParams({ page: String(page) }),
    undefined, value => {
      assert.equal(store.get('SELECT count(*) n FROM artifact_cache').n, 0);
      preview.push(value.text);
    });
  assert.equal(get(n).text, text.slice(offsets[n], offsets[n + 1]));
  assert.deepEqual(preview, [text.slice(offsets[n], offsets[n + 1])]);
  for (const page of [offsets.length - 1, 0, n - 1, n + 1, n]) {
    assert.equal(read('output', owner, page).text, text.slice(offsets[page], offsets[page + 1]));
  }
  store.run('DELETE FROM artifact_blocks');
  assert.throws(() => get(offsets.length), { code: 40001 });
  assert.equal(preview.length, 1);
});

test('无缓存直达末页保留转义、代理对和命令尾注，精确结果与常规分页一致', t => {
  const { store, id, other, count, read } = fixture(t);
  const text = '开头\n' + '构建🌱\r\n'.repeat(360000) +
    'x'.repeat(32) + '\u0001\\\n🧭'.repeat(5000) + '"END"';
  for (const [kind, data] of [
    ['output', text],
    ['output', { stdout: text, stderr: '提示\n已结束', exitCode: 0, meta: { ok: true } }],
    ['args', { stdout: text, child: { value: '附录' } }],
    ['output', { nested: [{ text }] }],
  ]) {
    const event = store.append(id, 'tool', kind === 'args' ? 'tool_call' : 'tool_result', { [kind]: data });
    const expected = formatToolText(data);
    const offsets = toolPageOffsets(expected);
    const frames = [];
    const last = artifactPage(store, id, kind, event, new URLSearchParams('page=last'),
      undefined, value => frames.push(value.text));
    assert.deepEqual(last, { pages: offsets.length, text: expected.slice(offsets.at(-1)) });
    assert.equal(frames.length, 1);
    assert.ok(frames[0].isWellFormed() && frames[0].length <= 4096);
    assert.ok(expected.endsWith(frames[0]));
    assert.equal(count(), 0);
    assert.throws(() => read(kind, event, 'last', {}, other), { code: 40401 });
    assert.deepEqual(read(kind, event, offsets.length - 1), last);
    const middle = Math.floor(offsets.length / 2);
    for (const n of [middle, 0, 1, 14, middle + 1]) {
      assert.equal(read(kind, event, n).text, expected.slice(offsets[n], offsets[n + 1]));
    }
    // 超长字符串需要重新转义，超过字面量预算时回退到常规压缩缓存。
    if (data.nested) assert.ok(count() > 0);
    else assert.equal(count(), 0);
    assert.deepEqual(artifactPage(store, id, kind, event, new URLSearchParams('page=last'),
      undefined, () => assert.fail('已缓存的末页无需发送临时片段')), last);
    store.run('DELETE FROM artifact_blocks');
  }
  assert.throws(() => read('table', 'missing', 'last'), { code: 40001 });
});

test('大差异末尾片段按行截取，取消后释放游标，末页定位不写缓存', t => {
  const { store, id, read, count } = fixture(t);
  const diff = '+日志🌱\r\n'.repeat(260000) + '-END\r\n';
  store.run("INSERT INTO file_snapshots VALUES('tail',?,'t','file.ts',1,'','hash',NULL,NULL,1,0,?,0,?,NULL)", id, diff, new Date().toISOString());
  const params = { source: 'file_snapshot', path: 'file.ts' };
  const get = show => artifactPage(store, id, 'diff', 'tail', new URLSearchParams({ ...params, page: 'last' }), undefined, show);
  assert.throws(() => get(() => { throw new Error('abort'); }), /abort/);
  store.db.exec('VACUUM');
  const seen = [];
  const last = get(frame => seen.push(frame.text));
  assert.deepEqual(seen, ['+日志🌱\r\n'.repeat(159) + '-END\r\n']);
  assert.equal(count(), 0);
  assert.equal(last.text, '-END\r\n');
  assert.deepEqual(read('diff', 'tail', last.pages - 1, params), last);
  assert.throws(() => read('diff', 'tail', 'last', { ...params, path: 'other' }), { code: 40401 });
});

test('深层 JSON 的末尾片段和跨窗口跳页逐字匹配完整排版，不写入分块', t => {
  const { store, id, other, count, read } = fixture(t);
  const items = Array.from({ length: 3000 }, (_, i) => ({
    i, '键,\\"': [null, false, {}, { value: '},]"\\🌱\n'.repeat(100) + i }],
  }));
  const args = Array.from({ length: 24 }).reduce(child => ({ child }), { items, end: '最后一项' });
  const owner = store.append(id, 'tool', 'tool_call', { args });
  const expected = formatToolText(args);
  const offsets = toolPageOffsets(expected);
  const frames = [];
  const last = artifactPage(store, id, 'args', owner, new URLSearchParams('page=last'), undefined, p => frames.push(p.text));
  assert.equal(frames.length, 1);
  assert.ok(frames[0].length > 3000 && frames[0].isWellFormed() && expected.endsWith(frames[0]));
  assert.equal(last.pages, offsets.length);
  assert.throws(() => read('args', owner, 'last', {}, other), { code: 40401 });
  const probe = t.mock.method(store.db, 'prepare');
  for (let i = offsets.length - 1; i >= offsets.length - 256; i--) {
    assert.equal(read('args', owner, i).text, expected.slice(offsets[i], offsets[i + 1]));
  }
  assert.equal(count(), 0);
  assert.ok(probe.mock.calls.every(c => !c.arguments[0].includes('payload_json')));
  for (let page = offsets.length - 257; page >= 0; page -= 7) {
    assert.equal(read('args', owner, page).text, expected.slice(offsets[page], offsets[page + 1]));
  }
  assert.throws(() => read('args', owner, offsets.length), { code: 40001 });
  assert.equal(count(), 0);
});

test('其他连接删除产物或本连接改写内容后，回翻不返回失效的末页窗口', t => {
  const { store, home, id, read } = fixture(t);
  const owner = store.append(id, 'tool', 'tool_call', { args: { content: 'x'.repeat(2200000) + 'original' } });
  assert.match(read('args', owner, 'last').text, /original/);
  store.run("UPDATE events SET payload_json=replace(payload_json,'original','modified') WHERE id=?", owner);
  assert.match(read('args', owner, 'last').text, /modified/);
  const writer = new Store(home, true);
  try { writer.run('DELETE FROM events WHERE id=?', owner); }
  finally { writer.close(); }
  assert.throws(() => read('args', owner, 'last'), { code: 40401 });
});

test('后台索引提交和新消息不影响末页回翻，替换同名快照后丢弃旧页', t => {
  const { store, home, id, read, count } = fixture(t);
  const owner = store.append(id, 'tool', 'tool_result', { output: '构建通过🌱\n'.repeat(150000) });
  const { pages } = read('output', owner, 'last');
  const writer = new Store(home, true);
  try {
    assert.ok(indexLogs(writer));
    writer.append(id, 'assistant', 'assistant_message', { content: '消息' });
    assert.ok(read('output', owner, pages - 2).text.includes('构建通过'));
    assert.equal(count(), 0);
    const replace = end => writer.run("INSERT OR REPLACE INTO file_snapshots VALUES('big',?,'t','file.ts',1,'','hash',NULL,NULL,1,0,?,0,?,NULL)",
      id, '+line\n'.repeat(400000) + end, new Date().toISOString());
    const params = { source: 'file_snapshot', path: 'file.ts' };
    replace('before');
    assert.match(read('diff', 'big', 'last', params).text, /before$/);
    replace('after');
    assert.match(read('diff', 'big', 'last', params).text, /after$/);
    assert.equal(count(), 0);
  } finally { writer.close(); }
});

test('长行差异回翻跨过环形缓冲区边界，已覆盖的页按字节定位', t => {
  const { store, id, read, count } = fixture(t);
  // 第 129 页跨越 4 MiB 边界，代理对的两半恰好落在缓冲区末尾和开头。
  const capacity = 2 * 1024 * 1024;
  const short = '+\n'.repeat(160);
  const text = short + 'x'.repeat(capacity - short.length - 1) + '🌱' + 'z'.repeat(50 * 16384);
  store.run("INSERT INTO file_snapshots VALUES('wrap',?,'t','file.ts',1,'','hash',NULL,NULL,1,0,?,0,?,NULL)", id, text, new Date().toISOString());
  const params = { source: 'file_snapshot', path: 'file.ts' };
  const last = read('diff', 'wrap', 'last', params);
  assert.ok(last.pages < 256);
  for (let i = last.pages - 1; i > 0; i--) {
    const start = short.length + (i - 1) * 16384;
    const expected = text.slice(start, start + 16384);
    const part = read('diff', 'wrap', i, params);
    assert.ok(part.text === expected && part.text.isWellFormed(), '回翻页 ' + i);
    assert.equal(count(), 0);
  }
  assert.equal(read('diff', 'wrap', 0, params).text, short);
  assert.equal(count(), 0);
});

test('远页重放使用有界 LRU 缓存，重复回看不重新打开读取游标', t => {
  const { store, id, read } = fixture(t);
  const lines = Array.from({ length: 120000 }, (_, i) =>
    `+page cache line ${String(i).padStart(6, '0')} abcdefghijklmnopqrstuvwxyz\n`);
  store.run("INSERT INTO file_snapshots VALUES('cache',?,'t','cache.ts',1,'','hash',NULL,NULL,1,0,?,0,?,NULL)",
    id, lines.join(''), new Date().toISOString());
  const params = { source: 'file_snapshot', path: 'cache.ts' };
  const { pages } = read('diff', 'cache', 'last', params);
  assert.ok(pages > 400);

  const replay = t.mock.method(SeekIndex.prototype, 'read');
  const first = read('diff', 'cache', 10, params);
  const second = read('diff', 'cache', 20, params);
  assert.deepEqual(read('diff', 'cache', 10, params), first);
  assert.deepEqual(read('diff', 'cache', 20, params), second);
  assert.equal(replay.mock.calls.length, 2);

  // 再次访问 10 后会把它移到最新位置；写入 15 个新页后，20 成为最旧项并被淘汰。
  read('diff', 'cache', 10, params);
  for (let page = 30; page < 45; page++) read('diff', 'cache', page, params);
  assert.deepEqual(read('diff', 'cache', 20, params), second);
  assert.equal(replay.mock.calls.length, 18);
});
