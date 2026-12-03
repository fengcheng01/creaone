import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from '../src/runtime/server.ts';
import { FileTools, fsInputs } from '../src/tools/fs-tools.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const query = '订单状态不允许重复关闭';
const javaPath = join('module-b', 'src', 'main', 'java', 'OrderService.java');
const javaLines = ['class OrderService {', '  void close() {',
  '    throw new IllegalStateException("' + query + '");', '  }', '}'];
const mib = 1024 * 1024;

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function fixture(t, protectedSubdir = false) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-search-text-')));
  const root = join(home, 'project');
  const data = protectedSubdir ? join(root, '.creaone') : join(home, 'data');
  mkdirSync(root);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const files = new FileTools(root, { home: data }, '测试会话', '测试轮次', () => {});
  const full = new FileTools(root, { home: data }, '测试会话', '测试轮次', () => {}, true);
  return { home, root, data, files, full };
}

function writeJava(root) {
  write(join(root, javaPath), javaLines.join('\r\n') + '\r\n');
  write(join(root, 'module-a', 'src', 'main', 'java', 'OtherService.java'), 'class OtherService {}');
  write(join(root, 'module-a', 'target', 'OrderService.java'), javaLines.join('\n'));
}

function assertStatus(result, reason, noMatch) {
  assert.equal(result.truncatedReason, reason);
  assert.equal(result.truncated, reason !== 'none');
  assert.equal(result.noMatch, noMatch);
}

test('正文搜索参数遵循契约边界', () => {
  const schema = fsInputs.search_text;
  assert.deepEqual(schema.parse({ query }), { query });
  assert.ok(schema.safeParse({ query: 'x'.repeat(256), path: '.', limit: 100, contextLines: 5, caseSensitive: false }).success);
  for (const input of [{ query: '' }, { query: 'x'.repeat(257) }, { limit: 0 }, { limit: 101 },
    { limit: 1.5 }, { contextLines: -1 }, { contextLines: 6 }, { contextLines: 1.5 }, { caseSensitive: 'false' }]) {
    assert.equal(schema.safeParse({ query, ...input }).success, false);
  }
});

test('在多模块 Java 源码中定位中文异常及上下文，并隔离生成目录', async t => {
  const { root, files } = fixture(t);
  writeJava(root);
  const skipped = ['.git', 'target', 'node_modules', 'build', 'dist', 'out', '.idea', '.mvn', '.gradle'];
  for (const name of skipped) {
    const path = join('module-a', name, 'nested', 'copy.txt');
    write(join(root, path), query);
    for (const skippedPath of [dirname(dirname(path)), dirname(path), path]) {
      const result = await files.searchText({ query, path: skippedPath });
      assertStatus(result, 'none', true);
      assert.equal(result.scannedFiles, 0);
    }
  }
  const result = await files.searchText({ query });
  assertStatus(result, 'none', false);
  assert.equal(result.query, query);
  assert.equal(result.scannedFiles, 2);
  assert.deepEqual(result.matches, [{
    path: javaPath, line: 3, lineText: javaLines[2], before: javaLines.slice(0, 2), after: javaLines.slice(3),
  }]);
  assert.deepEqual(files.search({ query }), { paths: [], truncated: false });
});

test('工作空间根目录及其上级命中跳过名单时仍可搜索正文', async t => {
  const { home, data } = fixture(t);
  const root = join(home, 'build', 'dist', 'out');
  const source = join(root, javaPath);
  write(source, javaLines.join('\n'));
  const files = new FileTools(root, { home: data }, '测试会话', '测试轮次', () => {});

  for (const path of [undefined, dirname(source), source]) {
    const result = await files.searchText({ query, path });
    assertStatus(result, 'none', false);
    assert.equal(result.scannedFiles, 1);
    assert.deepEqual(result.matches.map(match => match.path), [javaPath]);
  }
});

test('逐行匹配字面量，区分大小写并安全截断命中行和上下文', async t => {
  const { root, files } = fixture(t);
  const path = 'sample.txt';
  const literal = '[A*]';
  const context = '文'.repeat(398) + '😀尾';
  const hit = '[a*]'.repeat(101);
  write(join(root, path), [context, hit, context, literal, '普通 AA 文本'].join('\r') + '\r');
  const exact = await files.searchText({ query: literal, path });
  assert.deepEqual(exact.matches.map(match => match.line), [4]);
  const result = await files.searchText({ query: literal, path, caseSensitive: false, contextLines: 1 });
  assert.deepEqual(result.matches.map(match => match.line), [2, 4]);
  assert.deepEqual(result.matches[0], {
    path, line: 2, lineText: hit.slice(0, 399) + '…',
    before: ['文'.repeat(398) + '…'], after: ['文'.repeat(398) + '…'],
  });
  assert.equal(result.scannedBytes, Buffer.byteLength([context, hit, context, literal, '普通 AA 文本'].join('\r') + '\r'));
  const limited = await files.searchText({ query: literal, path, caseSensitive: false, contextLines: 0, limit: 1 });
  assertStatus(limited, 'match_limit', false);
  assert.deepEqual(limited.matches[0].before, []);
  assert.deepEqual(limited.matches[0].after, []);
  assertStatus(await files.searchText({ query: '不存在', path }), 'none', true);
});

test('跳过二进制、大文件、联接点及运行时数据，仅在全权限下读取外部普通文件', async t => {
  const { home, root, data, files, full } = fixture(t, true);
  const outside = join(home, 'outside', 'message.txt');
  write(outside, query);
  write(join(data, 'private.txt'), query);
  write(join(root, 'early-nul.txt'), Buffer.concat([Buffer.from([0]), Buffer.from(query)]));
  write(join(root, 'late-nul.txt'), Buffer.concat([Buffer.alloc(8192, 65), Buffer.from(query), Buffer.from([0])]));
  write(join(root, 'invalid.class'), Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe]), Buffer.from(query)]));
  write(join(root, 'large.txt'), Buffer.concat([Buffer.alloc(mib, 65), Buffer.from(query)]));
  symlinkSync(dirname(outside), join(root, 'alias'), 'junction');
  if (process.platform !== 'win32') symlinkSync(outside, join(root, 'alias.txt'), 'file');
  const result = await full.searchText({ query });
  assertStatus(result, 'none', true);
  assert.equal(result.scannedFiles, 0);
  assert.equal(result.scannedBytes, 0);
  for (const path of ['alias', join('alias', 'message.txt'), data]) {
    await assert.rejects(full.searchText({ query, path }), { code: 40301 });
  }
  await assert.rejects(files.searchText({ query, path: outside }), { code: 40301 });
  assert.equal((await full.searchText({ query, path: outside })).matches[0].path, outside);
});

test('达到文件预算时可区分扫描未完成与完整无命中', async t => {
  const { root, files } = fixture(t);
  for (let index = 0; index < 5001; index++) writeFileSync(join(root, index + '.txt'), 'a');
  const result = await files.searchText({ query });
  assertStatus(result, 'file_limit', true);
  assert.equal(result.scannedFiles, 5000);
  assert.equal(result.scannedBytes, 5000);
});

test('总字节预算限制扫描且接受恰好 1 MiB 的文本', async t => {
  const { root, files } = fixture(t);
  const content = Buffer.alloc(mib, 65);
  for (let index = 0; index < 65; index++) writeFileSync(join(root, index + '.txt'), content);
  const result = await files.searchText({ query });
  assertStatus(result, 'byte_limit', true);
  assert.equal(result.scannedFiles, 64);
  assert.equal(result.scannedBytes, 64 * mib);
});

test('已取消和扫描中的 AbortSignal 均返回取消状态并保留已收集结果', async t => {
  const { root, files } = fixture(t);
  for (let index = 0; index < 128; index++) writeFileSync(join(root, index + '.txt'), query);
  const aborted = await files.searchText({ query, path: '不存在' }, AbortSignal.abort());
  assertStatus(aborted, 'aborted', true);
  assert.equal(aborted.scannedFiles, 0);
  const controller = new AbortController();
  const pending = files.searchText({ query, limit: 100 }, controller.signal);
  setImmediate(() => controller.abort());
  const partial = await pending;
  assertStatus(partial, 'aborted', false);
  assert.ok(partial.matches.length > 0 && partial.matches.length < 100);
  assert.equal(partial.scannedFiles, partial.matches.length);
});

test('运行时通过 L1 工具调用搜索正文，并把结果返回给模型', { timeout: 12_000 }, async t => {
  let fake;
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await fake?.close();
  });
  const { root, data } = fixture(t);
  writeJava(root);
  fake = await startFakeModel({ respond({ toolCount, write }) {
    if (!toolCount) writeToolCalls(write, ['search_text', { query, contextLines: 1 }]);
    else write({ content: '已定位业务异常' }, 'stop');
    return true;
  } });
  runtime = await startRuntime({ host: createKeychain(), home: data });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const request = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  async function api(...args) {
    const response = await request(...args);
    const result = await response.json();
    assert.equal(result.code, 0, result.message);
    return result.data;
  }
  await api('/models', 'POST', { name: '正文搜索模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', models: ['primary'], isDefault: true });
  const { id: workspaceId } = await api('/workspaces', 'POST', { name: '多模块 Java 项目', kind: 'coding', rootPath: root });
  const { id } = await api('/sessions', 'POST', { workspaceId, title: '正文搜索' });
  const route = '/sessions/' + id;
  const live = stream(await request(route + '/stream'));
  const { turnId } = await api(route + '/messages', 'POST', { content: '定位业务异常 ' + query });
  const events = [];
  for await (const event of live) {
    if (event.data.turnId !== turnId) continue;
    events.push(event);
    if (event.type === 'turn_error' || event.type === 'approval_required') assert.fail(JSON.stringify(event));
    if (event.type === 'turn_completed') break;
  }
  assert.equal(events.at(-1)?.type, 'turn_completed');
  const call = events.find(event => event.type === 'tool_call')?.data;
  assert.equal(call?.toolName, 'search_text');
  assert.equal(call.riskLevel, 'L1');
  const result = events.find(event => event.type === 'tool_result')?.data;
  assert.equal(result?.ok, true, result?.summary);
  assert.deepEqual(result.output.matches, [{
    path: javaPath, line: 3, lineText: javaLines[2], before: [javaLines[1]], after: [javaLines[3]],
  }]);
  const modelResult = fake.contexts.at(-1).messages.find(message => message.role === 'tool');
  assert.deepEqual(JSON.parse(modelResult.content).output, result.output);
});
