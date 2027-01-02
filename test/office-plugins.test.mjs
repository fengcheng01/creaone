import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { stream } from '../scripts/verify-smoke.mjs';
import { listenLoopback } from '../src/platform/loopback.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { exportSpreadsheet, exportWord, readDocument, readSpreadsheet } from '../src/tools/office-tools.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const host = {
  encrypt: value => Buffer.from(value).toString('base64'),
  decrypt: value => Buffer.from(value, 'base64').toString(),
};

function sandbox(t) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-phase2-')));
  const home = join(temp, 'data');
  const project = join(temp, 'project');
  const appPath = join(temp, 'application');
  mkdirSync(project);
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  return { home, project, appPath, async start() {
    runtime = await startRuntime({ host, home, appPath });
    const { baseUrl, token } = runtime.config;
    const request = async (route, method = 'GET', body) => (await fetch(baseUrl + route, {
      method, signal: AbortSignal.timeout(5000), headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })).json();
    const api = async (route, method, body) => {
      const result = await request(route, method, body);
      assert.equal(result.code, 0, JSON.stringify(result));
      return result.data;
    };
    return { api, request, runtime, async connect(id) {
      return stream(await fetch(baseUrl + '/sessions/' + id + '/stream', {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000),
      }));
    } };
  } };
}

test('个人会话通过接口导出报告，拒绝越界文件名', async t => {
  const { start, home } = sandbox(t);
  const { api, request } = await start();
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const sheet = { title: '采购汇总', columns: ['数量'], rows: [{ 数量: 3 }] };
  const excel = await api('/sessions/' + session.id + '/export/excel', 'POST', sheet);
  assert.equal(excel.filePath, join(home, 'exports', session.id, '采购汇总.xlsx'));
  assert.equal(readFileSync(excel.filePath).length, excel.bytes);
  const word = await api('/sessions/' + session.id + '/export/word', 'POST', {
    title: '检查报告', summary: '已复核', items: [{ level: '测试', text: '检查导出', done: true }],
  });
  assert.equal(readFileSync(word.filePath).length, word.bytes);
  const { files } = await api('/sessions/' + session.id + '/files');
  assert.deepEqual(files.map(f => f.path).sort(), ['检查报告.docx', '采购汇总.xlsx']);
  assert.ok(files.every(f => f.source === 'export'));
  const rejected = await request('/sessions/' + session.id + '/export/excel', 'POST', { ...sheet, fileName: '../outside.xlsx' });
  assert.equal(rejected.code, 40301);
});

test('个人导出改名后关联版本，清理需要有效的预览计划，保留历史比较与恢复', async t => {
  const { start, home } = sandbox(t);
  const { api, request } = await start();
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const route = '/sessions/' + session.id;
  const sheet = { title: '汇总', columns: ['数量'], rows: [{ 数量: 3 }] };
  const { filePath } = await api(route + '/export/excel', 'POST', sheet);
  const original = readFileSync(filePath);
  await api(route + '/export/excel', 'POST', { ...sheet, rows: [{ 数量: 5 }] });
  const destination = '改名.xlsx';
  const target = join(home, 'exports', session.id, destination);
  renameSync(filePath, target);
  const versions = route + '/versions';
  const input = { path: '汇总.xlsx', destination };
  const { digest } = await api(versions + '/move', 'POST', { ...input, action: 'check' });
  await api(versions + '/move', 'POST', { ...input, action: 'link', digest });
  const storage = versions + '/storage';
  const draft = await api(storage, 'POST', { action: 'save', keep: 1 });
  assert.equal(draft.eligible, 1);
  assert.deepEqual(draft.affected, [destination]);
  assert.equal((await request(storage, 'POST', { action: 'clean' })).code, 40901);
  assert.equal((await request(storage, 'POST', { action: 'clean', plan: draft.plan, keep: -1 })).code, 40001);
  const cleaned = await api(storage, 'POST', { action: 'clean', plan: draft.plan });
  assert.equal(cleaned.released, original.length);
  const { items } = await api(versions + '?path=' + encodeURIComponent(destination));
  assert.equal(items[1].origin, input.path);
  const pick = { path: destination, version: items[1].version };
  const { currentHash, versionHash, sheets } = await api(versions + '/compare', 'POST', pick);
  assert.deepEqual(sheets[0].cells, [{ address: 'A2', before: '5', after: '3' }]);
  await api(versions + '/restore', 'POST', { ...pick, currentHash, versionHash });
  assert.deepEqual(readFileSync(target), original);
  assert.equal(existsSync(filePath), false);
});

test('个人导出批量关联仅扫描本会话，校验数量与计划并返回相对路径时间线', async t => {
  const { start, home } = sandbox(t);
  const { api, request } = await start();
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const other = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const route = '/sessions/' + session.id;
  const versions = route + '/versions';
  const { filePath } = await api(route + '/export/excel', 'POST', { title: '原表', columns: ['数量'], rows: [{ 数量: 1 }] });
  const path = '原表.xlsx', destination = '移交表.xlsx';
  const target = join(home, 'exports', session.id, destination);
  renameSync(filePath, target);
  mkdirSync(join(home, 'exports', other.id), { recursive: true });
  writeFileSync(join(home, 'exports', other.id, '其他会话.xlsx'), readFileSync(target));
  const move = versions + '/move';
  for (const paths of [[], Array(21).fill(path)]) {
    assert.equal((await request(move, 'POST', { action: 'scan', paths })).code, 40001);
  }
  const { preview: [row] } = await api(move, 'POST', { action: 'scan', paths: [path] });
  assert.deepEqual(row.choices.map(choice => choice.destination), [destination]);
  const link = { path, ...row.choices[0] };
  const batch = { action: 'linkBatch', links: [link] };
  assert.equal((await request(move, 'POST', { ...batch, links: [{ ...link, plan: 'invalid' }] })).code, 40001);
  assert.equal((await api(move, 'POST', batch)).linked, 1);
  const { moves: [record] } = await api(versions + '?path=' + encodeURIComponent(destination));
  assert.equal(record.origin, path);
  assert.equal(record.linkedTo, destination);
  assert.ok(Date.parse(record.createdAt));
  assert.equal((await api(route + '/files')).deleted.length, 0);
});

test('项目导出接口保存二进制快照并可还原覆盖前的字节', async t => {
  const { start, project } = sandbox(t);
  const { api } = await start();
  const workspace = await api('/workspaces', 'POST', { name: '导出项目', kind: 'coding', rootPath: project });
  const { id } = await api('/sessions', 'POST', { workspaceId: workspace.id });
  const route = '/sessions/' + id;
  const payload = { title: '核算', columns: ['金额'], rows: [{ 金额: 10 }] };
  const { filePath } = await api(route + '/export/excel', 'POST', payload);
  assert.equal(filePath, join(project, '核算.xlsx'));
  const original = readFileSync(filePath);
  await api(route + '/export/excel', 'POST', { ...payload, rows: [{ 金额: 100 }] });
  assert.notDeepEqual(readFileSync(filePath), original);
  const [overwrite, creation] = await api(route + '/snapshots');
  assert.equal(overwrite.filePath, '核算.xlsx');
  assert.equal(overwrite.isNew, false);
  await api('/snapshots/' + overwrite.id + '/revert', 'POST', {});
  assert.deepEqual(readFileSync(filePath), original);
  assert.deepEqual((await api(route + '/files')).files.map(f => [f.path, f.source]), [['核算.xlsx', 'export']]);
  await api('/snapshots/' + creation.id + '/revert', 'POST', {});
  assert.equal(existsSync(filePath), false);
  assert.deepEqual((await api(route + '/files')).files, []);
});

function pdfSample() {
  const stream = phrase => {
    const text = 'BT /F1 12 Tf 20 100 Td (' + phrase + ') Tj ET\n';
    return '<< /Length ' + text.length + ' >>\nstream\n' + text + 'endstream';
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    stream('Office PDF first page'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    stream('Second page totals'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const startxref = pdf.length;
  return pdf + 'xref\n0 8\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + startxref + '\n%%EOF\n';
}

test('纯 Node 真实读写 Excel、CSV、Word 和分页 PDF', async t => {
  const { home, project } = sandbox(t);
  const store = new Store(home);
  try {
    const workspace = store.createWorkspace({ name: '办公项目', kind: 'coding', rootPath: project });
    const { id } = store.createSession({ workspaceId: workspace.id });
    const snapshots = new Snapshots(store, home);
    const context = { sessionId: id, turnId: 'office', snapshots };
    const sheet = { name: '费用', columns: ['类别', '金额'], rows: [{ 类别: '交通', 金额: 10 }, { 类别: '住宿', 金额: 30 }] };
    const excel = await exportSpreadsheet(workspace.rootPath, { path: 'read.xlsx', sheets: [sheet, { ...sheet, name: '备用', rows: [] }] }, context);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(excel.filePath);
    assert.equal(workbook.getWorksheet('费用').getRow(1).font.bold, true);
    const parsed = await readSpreadsheet(project, home, { path: 'read.xlsx', sheet: '费用', maxRows: 1 });
    assert.deepEqual(parsed, {
      sheets: ['费用', '备用'], sheet: '费用', columns: sheet.columns, totalRows: 2, rows: [sheet.rows[0]],
      numericSummary: { 金额: { sum: 40, min: 10, max: 30, avg: 20 } },
    });
    await assert.rejects(readSpreadsheet(project, home, { path: 'read.xlsx', sheet: '不存在' }), { code: 40401 });
    await assert.rejects(exportSpreadsheet(project, { path: '../out.xlsx', sheets: [sheet] }, context), { code: 40301 });

    writeFileSync(join(project, 'input.csv'), '\uFEFF名称;数量;编号\r\n"苹果;青";3;0003\r\n梨;9;0009\r\n');
    const csv = await readSpreadsheet(project, home, { path: 'input.csv', maxRows: 1 });
    assert.equal(csv.totalRows, 2);
    assert.deepEqual(csv.rows, [{ 名称: '苹果;青', 数量: 3, 编号: '0003' }]);
    assert.deepEqual(csv.numericSummary, { 数量: { sum: 12, avg: 6, min: 3, max: 9 } });

    await exportWord(project, {
      path: 'input.docx', title: '模拟报告', sections: [
        { heading: '核对记录', paragraphs: ['包含两项费用'], table: { columns: ['类别', '金额'], rows: [['差旅', 12]] } },
      ],
    }, context);
    const word = await readDocument(project, home, { path: 'input.docx' });
    for (const value of ['模拟报告', '核对记录', '包含两项费用', '差旅', '12']) assert.ok(word.text.includes(value));
    assert.equal(word.truncated, false);
    assert.equal((await readDocument(project, home, { path: 'input.docx', maxChars: 3 })).text, '模拟报');
    assert.equal(snapshots.list(id).length, 2);

    writeFileSync(join(project, 'manual.pdf'), pdfSample());
    const pdf = await readDocument(project, home, { path: 'manual.pdf' });
    assert.equal(pdf.totalPages, 2);
    assert.deepEqual(pdf.pages, [{ page: 1, text: 'Office PDF first page' }, { page: 2, text: 'Second page totals' }]);
    const short = await readDocument(project, home, { path: 'manual.pdf', maxChars: 8 });
    assert.equal(short.totalPages, 2);
    assert.equal(short.text, 'Office P');
    assert.equal(short.truncated, true);
  } finally { store.close(); }
});

test('主代理读取办公文件，并在用户批准后导出文件和快照', { timeout: 12_000 }, async t => {
  const { start, home, project } = sandbox(t);
  const { api, connect } = await start();
  writeFileSync(join(project, 'input.csv'), '名称,金额\n办公用品,30\n');
  const fake = await startFakeModel({
    respond({ toolCount, write }) {
      if (toolCount === 0) writeToolCalls(write, ['office_read_spreadsheet', { path: 'input.csv' }]);
      else if (toolCount === 1) writeToolCalls(write, ['office_export_word', {
        path: 'report.docx', title: '办公支出', sections: [{ paragraphs: ['办公用品合计 30 元'] }],
      }]);
      else write({ content: '报告已生成' }, 'stop');
      return true;
    },
  });
  t.after(() => fake.close());
  await api('/models', 'POST', {
    name: '本地模拟模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', models: ['primary'],
  });
  const workspace = await api('/workspaces', 'POST', { name: '办公项目', kind: 'coding', rootPath: project });
  const { id } = await api('/sessions', 'POST', { workspaceId: workspace.id, scene: 'office', title: '验证办公工具' });
  const live = await connect(id);
  await api('/sessions/' + id + '/messages', 'POST', { content: '从 input.csv 读取支出并生成 Word' });
  const events = [];
  for await (const event of live) {
    events.push(event);
    const { type, data } = event;
    if (type === 'turn_error') assert.fail(data.message);
    if (type === 'approval_required') {
      assert.equal(data.toolName, 'office_export_word');
      assert.equal(data.riskLevel, 'L2');
      assert.equal(existsSync(join(project, 'report.docx')), false);
      await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
    }
    if (type === 'turn_completed') break;
  }
  assert.equal(events.at(-1).data.finishReason, 'stop');
  const outputs = events.filter(event => event.type === 'tool_result').map(event => event.data);
  assert.equal(outputs[0].output.numericSummary.金额.sum, 30);
  assert.equal(outputs[1].ok, true);
  assert.equal(events.find(event => event.type === 'snapshot_created').data.snapshot.filePath, 'report.docx');
  assert.match((await readDocument(project, home, { path: 'report.docx' })).text, /办公用品合计 30 元/u);
});

test('个人空间主代理无需工作区也可直接导出 Word 和 Excel', { timeout: 12_000 }, async t => {
  const { start, home } = sandbox(t);
  const { api } = await start();
  const fake = await startFakeModel({
    respond({ toolCount, write }) {
      if (toolCount === 0) writeToolCalls(write, ['office_export_word', {
        path: '个人报告.docx', title: '个人报告', sections: [{ paragraphs: ['来自个人办公空间'] }],
      }]);
      else if (toolCount === 1) writeToolCalls(write, ['office_export_spreadsheet', {
        path: '个人清单.xlsx', sheets: [{ name: '清单', columns: ['事项'], rows: [{ 事项: '导出完成' }] }],
      }]);
      else write({ content: '个人空间报告已生成' }, 'stop');
      return true;
    },
  });
  t.after(() => fake.close());
  await api('/models', 'POST', {
    name: '个人空间模拟模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', models: ['primary'],
  });
  const session = await api('/sessions', 'POST', {
    workspaceId: 'personal', scene: 'office', permissionMode: 'full', title: '个人空间办公导出',
  });
  const route = '/sessions/' + session.id;
  const started = await api(route + '/messages', 'POST', { content: '生成个人报告和清单' });
  let terminal;
  for (let attempt = 0; attempt < 100; attempt++) {
    const events = await api(route + '/events');
    terminal = events.find(event => event.payload.turnId === started.turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminal?.type, 'turn_completed', JSON.stringify(terminal));
  assert.ok(existsSync(join(home, 'exports', session.id, '个人报告.docx')));
  assert.ok(existsSync(join(home, 'exports', session.id, '个人清单.xlsx')));
  const { files } = await api(route + '/files');
  assert.deepEqual(files.map(file => file.path).sort(), ['个人报告.docx', '个人清单.xlsx'].sort());
  const events = await api(route + '/events');
  assert.equal(events.filter(event => event.type === 'snapshot_created' &&
    event.payload.turnId === started.turnId).length, 2);
});

function saveManifest(path, manifest) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(manifest));
}

test('启动和重载扫描插件目录，隔离损坏插件并保留健康插件', async t => {
  const { start, home, appPath, project } = sandbox(t);
  const overrides = process.env.CREAONE_PLUGIN_DIRS;
  process.env.CREAONE_PLUGIN_DIRS = [join(project, 'missing'), project].join(delimiter);
  t.after(() => {
    if (overrides === undefined) delete process.env.CREAONE_PLUGIN_DIRS;
    else process.env.CREAONE_PLUGIN_DIRS = overrides;
  });
  const brokenPath = join(project, 'broken', 'plugin.json');
  saveManifest(join(home, 'plugins', 'ignored', 'plugin.json'), { id: 'ignored', name: '应被目录覆盖', version: '1' });
  saveManifest(brokenPath, { id: 'broken', name: 123, version: '1.0' });
  saveManifest(join(appPath, 'assets', 'builtin', 'plugins', 'asset', 'plugin.json'), { id: 'asset', name: '内置插件', version: '1' });
  saveManifest(join(home, 'team-extensions', 'team', 'plugin.json'), { id: 'team', name: '团队磁盘插件', version: '1' });
  saveManifest(join(project, 'override', 'plugin.json'), { id: 'override', name: '外部目录插件', version: '1' });
  const { api, request } = await start();
  assert.equal((await api('/health')).status, 'ok');
  const { plugins } = await api('/extensions');
  const byId = new Map(plugins.map(plugin => [plugin.id, plugin]));
  assert.equal(byId.get('asset').source, 'builtin');
  assert.equal(byId.get('team').source, 'team');
  assert.equal(byId.get('override').source, 'local');
  assert.equal(byId.has('ignored'), false);
  assert.equal(byId.get('broken').status, 'error');
  assert.match(byId.get('broken').lastError, /plugin.json 校验失败.*name/u);
  assert.equal((await api('/extensions/plugins/broken', 'PATCH', { enabled: false })).status, 'error');
  saveManifest(brokenPath, { id: 'broken', name: '已修复插件', version: '2' });
  const reloaded = await api('/extensions/plugins/reload', 'POST');
  assert.equal(reloaded.plugins.find(plugin => plugin.id === 'broken').status, 'disabled');
  assert.equal((await api('/extensions/plugins/broken', 'PATCH', { enabled: true })).status, 'ready');
  assert.equal((await request('/extensions/plugins/asset', 'DELETE')).code, 40301);
  assert.equal((await api('/extensions/plugins/team', 'DELETE')).deleted, true);
  assert.equal(existsSync(join(home, 'team-extensions', 'team')), false);
});

function pluginZip(version = '1') {
  const zip = new JSZip();
  zip.file('plugin.json', JSON.stringify({
    id: 'test-plugin', name: '测试插件', version,
    skills: [{ id: 'check', name: '测试技能', scene: 'review', path: 'skills/评审.md' }],
    mcpServers: [{ id: 'demo', name: '本地 MCP 模板', transport: 'stdio', command: process.execPath, env: { TEMPLATE_SECRET: 'testing' } }],
  }));
  zip.file('skills/评审.md', '插件内容 ' + version);
  return zip;
}

test('插件 ZIP 热安装、替换、加载声明的技能与 MCP 模板并卸载', async t => {
  const { start, home } = sandbox(t);
  const { api } = await start();
  const install = async zip => api('/extensions/plugins/install', 'POST', {
    fileName: 'plugin.zip', base64Data: await zip.generateAsync({ type: 'base64' }),
  });
  // 超过旧通用请求上限的合法安装包仍应成功。
  const first = await install(pluginZip().file('content.bin', Buffer.alloc(4 * 1024 * 1024)));
  assert.equal(first.plugin.status, 'ready');
  assert.equal(first.plugin.source, 'local');
  assert.equal(first.skillsAdded, 1);
  assert.ok(existsSync(join(home, 'plugins', 'test-plugin', 'skills', '评审.md')));
  const override = process.env.CREAONE_PLUGIN_DIRS;
  process.env.CREAONE_PLUGIN_DIRS = join(home, 'another-plugin-directory');
  t.after(() => {
    if (override === undefined) delete process.env.CREAONE_PLUGIN_DIRS;
    else process.env.CREAONE_PLUGIN_DIRS = override;
  });
  const reload = await api('/extensions/plugins/reload', 'POST');
  const skill = reload.skills.find(skill => skill.pluginId === first.plugin.id);
  assert.equal(skill.contentMd, '插件内容 1');
  const [template] = await api('/mcp');
  assert.equal(template.name, '本地 MCP 模板');
  assert.equal(template.enabled, false);
  assert.ok(!JSON.stringify(template).includes('testing'));
  await api('/extensions/skills/' + skill.id, 'PATCH', { enabled: false });
  const replaced = await install(pluginZip('2'));
  assert.equal(replaced.skillsAdded, 0);
  assert.equal(replaced.plugin.version, '2');
  const updated = (await api('/extensions')).skills.find(item => item.id === skill.id);
  assert.equal(updated.contentMd, '插件内容 2');
  assert.equal(updated.enabled, false);
  await api('/extensions/plugins/test-plugin', 'DELETE');
  assert.equal(existsSync(join(home, 'plugins', 'test-plugin')), false);
  assert.equal((await api('/mcp')).length, 0);
  assert.ok(!(await api('/extensions/plugins/reload', 'POST')).skills.some(skill => skill.pluginId === 'test-plugin'));
});

test('拒绝越界 ZIP 文件名、越界目录条目和超限解压包', async t => {
  const { start, home } = sandbox(t);
  const { api, request } = await start();
  const install = async (zip, compression = 'STORE') => request('/extensions/plugins/install', 'POST', {
    fileName: 'plugin.zip', base64Data: await zip.generateAsync({ type: 'base64', compression }),
  });
  for (const name of ['../escape.txt', '/absolute.txt', 'nested/..\\escape.txt', 'C:/drive.txt', 'CON.txt']) {
    const result = await install(pluginZip().file(name, '禁止写入'));
    assert.ok([40001, 40301].includes(result.code), name + ' ' + JSON.stringify(result));
  }
  const directory = pluginZip();
  directory.folder('safe/../outside');
  assert.equal((await install(directory)).code, 40301);
  const large = pluginZip().file('large', Buffer.alloc(20 * 1024 * 1024));
  const rejected = await install(large, 'DEFLATE');
  assert.equal(rejected.code, 40001);
  assert.match(rejected.message, /解压后超过/u);
  assert.equal(existsSync(join(home, 'plugins')), false);
  assert.ok(!(await api('/extensions')).plugins.some(plugin => plugin.id === 'test-plugin'));
});

test('团队包通过 JSON 与本机 HTTP 增量同步，保留已有供应商加密 Key', async t => {
  const { start, home } = sandbox(t);
  const { api, request } = await start();
  const config = '/extensions/team-bundle';
  const sync = config + '/sync';
  assert.deepEqual(await api(config), { subscriptionUrl: '', lastSyncedAt: null, teamName: null });
  const preset = { name: '团队大模型', apiType: 'openai-compatible', baseUrl: 'http://localhost:45000/v1' };
  const { id } = await api('/models', 'POST', { ...preset, apiKey: 'private-local-key', models: ['local'] });
  const bundle = {
    teamName: '评审团队',
    modelPresets: [{ ...preset, baseUrl: preset.baseUrl + '/', apiKey: 'bad-secret', keyCipher: 'ignored', models: ['team'] }],
    plugins: [{ id: 'team-meta', name: '团队插件元数据', version: '1' }],
    skills: [{ id: 'check', pluginId: 'team-meta', name: '评审技能', scene: 'review', contentMd: '团队共享说明' }],
    mcpTemplates: [{ id: 'http', name: '团队 MCP', transport: 'streamable-http', url: 'http://localhost:45000/mcp' }],
  };
  const imported = await api(sync, 'POST', { bundleJson: JSON.stringify(bundle) });
  assert.deepEqual([imported.modelsMerged, imported.pluginsMerged, imported.skillsMerged, imported.mcpsMerged], [1, 1, 1, 1]);
  assert.equal((await request(sync, 'POST', { url: 'http://user:password@localhost/bundle' })).code, 40001);
  const rejected = { ...bundle, modelPresets: [{ ...preset, models: ['rollback'] }], skills: [{ ...bundle.skills[0], pluginId: 'missing' }] };
  assert.equal((await request(sync, 'POST', { bundleJson: JSON.stringify(rejected) })).code, 40001);
  assert.deepEqual((await api('/models'))[0].models, ['local', 'team']);
  const server = createServer((req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/bundle' }).end();
    res.end(JSON.stringify({ ...bundle, modelPresets: [{ ...preset, models: ['remote'] },
      { ...preset, baseUrl: 'http://localhost:46000/v1', apiKey: 'remote-key', models: ['isolated'] }] }));
  });
  await listenLoopback(server);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/redirect';
  const pulled = await api(sync, 'POST', { url });
  assert.deepEqual([pulled.modelsMerged, pulled.pluginsMerged, pulled.skillsMerged, pulled.mcpsMerged], [2, 0, 0, 0]);
  assert.deepEqual(await api(config), { subscriptionUrl: url, lastSyncedAt: pulled.syncedAt, teamName: '评审团队' });
  assert.equal((await api(sync, 'POST', {})).modelsMerged, 0);
  const db = new Store(home);
  try {
    assert.equal(db.provider(id).keyCipher, host.encrypt('private-local-key'));
    assert.deepEqual(db.provider(id).models, ['local', 'team', 'remote']);
    assert.equal(db.providers().find(provider => provider.baseUrl === 'http://localhost:46000/v1').keyCipher, null);
    assert.equal(db.teamBundleConfig().subscriptionUrl, url);
  } finally { db.close(); }
  await api('/extensions/plugins/reload', 'POST');
  const extensions = await api('/extensions');
  assert.equal(extensions.plugins.find(plugin => plugin.id === 'team-meta').source, 'team');
  assert.equal(extensions.skills.find(skill => skill.pluginId === 'team-meta').source, 'team');
  assert.equal((await api('/mcp'))[0].enabled, false);
});

test('流式 Excel 保留样式、类型和特殊文本，取消时不写入文件', async t => {
  const { home, project } = sandbox(t);
  const store = new Store(home);
  try {
    const workspace = store.createWorkspace({ name: '导出项目', kind: 'coding', rootPath: project });
    const { id } = store.createSession({ workspaceId: workspace.id });
    const context = { sessionId: id, turnId: 'export', snapshots: new Snapshots(store, home) };
    const sheet = { name: '汇总', columns: ['标题', '标记', '金额'], rows: [{ 标题: '=A1 & <🌱>', 标记: false, 金额: 12.5 }] };
    const result = await exportSpreadsheet(project, { path: 'stream.xlsx', sheets: [sheet, sheet] }, context);
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(result.filePath);
    const page = book.getWorksheet('汇总 2');
    assert.equal(page.views[0].ySplit, 1);
    assert.equal(page.autoFilter, 'A1:C1');
    assert.equal(page.getRow(1).font.bold, true);
    assert.deepEqual(page.getRow(2).values.slice(1), ['=A1 & <🌱>', false, 12.5]);
    const controller = new AbortController();
    const rows = Array(500).fill({ 标题: '长文本'.repeat(3000) });
    setImmediate(() => controller.abort());
    await assert.rejects(exportSpreadsheet(project, { path: 'cancel.xlsx', sheets: [{ ...sheet, rows }] },
      { ...context, signal: controller.signal }), { name: 'AbortError' });
    assert.ok(!existsSync(join(project, 'cancel.xlsx')));
  } finally { store.close(); }
});

test('个人文件比较与恢复使用双哈希校验，保留恢复前的版本，拒绝跨会话恢复', async t => {
  const { api, request } = await sandbox(t).start();
  const create = () => api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const { id } = await create();
  const other = await create();
  const route = '/sessions/' + id;
  const path = 'report.xlsx';
  const save = (sessionId, value) => api('/sessions/' + sessionId + '/export/excel', 'POST',
    { title: 'report', columns: ['数量'], rows: [{ 数量: value }] });
  const { filePath } = await save(id, 1);
  const original = readFileSync(filePath);
  await save(id, 2);
  const second = readFileSync(filePath);
  const history = () => api(route + '/versions?path=' + path);
  const { items } = await history();
  const version = items.at(-1).version;
  const comparison = await api(route + '/versions/compare', 'POST', { path, version });
  const { currentHash, versionHash } = comparison;
  assert.equal(comparison.diff, undefined);
  const body = { path, version, currentHash, versionHash };
  const restore = input => request(route + '/versions/restore', 'POST', input);
  await save(other.id, 3);
  assert.equal((await request('/sessions/' + other.id + '/versions/restore', 'POST', body)).code, 40401);
  assert.equal((await restore({ ...body, versionHash: '0'.repeat(64) })).code, 40901);
  writeFileSync(filePath, 'outside change');
  assert.equal((await restore(body)).code, 40901);
  assert.equal(readFileSync(filePath, 'utf8'), 'outside change');
  writeFileSync(filePath, second);
  assert.equal((await restore(body)).code, 0);
  assert.deepEqual(readFileSync(filePath), original);
  const restored = (await history()).items.find(item => item.source === 'restore');
  assert.ok(restored);
  await api('/snapshots/' + restored.id + '/revert', 'POST', {});
  assert.deepEqual(readFileSync(filePath), second);
});

test('HTTP 比较可分段读取工作簿差异并由宿主另存 CSV', async t => {
  const { start, project } = sandbox(t);
  const { api, request, runtime } = await start();
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const route = '/sessions/' + session.id;
  const save = value => api(route + '/export/excel', 'POST', {
    title: '分页核算',
    columns: ['序号', '金额'],
    rows: Array.from({ length: 130 }, (_, i) => ({ 序号: i + 1, 金额: value + i })),
  });
  await save(1);
  await save(2);
  const { items } = await api(route + '/versions?path=' + encodeURIComponent('分页核算.xlsx'));
  const [after, before] = items;
  const base = { path: '分页核算.xlsx', version: after.version, base: before.version };
  const comparison = await api(route + '/versions/compare', 'POST', { ...base, page: 1, pageSize: 25 });
  assert.equal(comparison.workbook.page, 1);
  assert.equal(comparison.workbook.pages, 6);
  assert.equal(comparison.workbook.cells.length, 25);
  const destination = join(project, '分页核算-差异.csv');
  const saved = await runtime.saveDiffAs(session.id, base.path, after.version, comparison.versionHash,
    comparison.currentHash, destination, before.version);
  assert.equal(saved.truncated, false);
  const csv = readFileSync(destination, 'utf8');
  assert.ok(csv.startsWith('\uFEFF工作表,单元格,原值,新值\r\n'));
  assert.equal((csv.match(/\r\n/gu) ?? []).length, 131);
  const sheetName = comparison.sheets[0].name;
  const filteredDestination = join(project, '分页核算-B131.csv');
  const filtered = await runtime.saveDiffAs(session.id, base.path, after.version, comparison.versionHash,
    comparison.currentHash, filteredDestination, before.version, sheetName, 'B131', ['address']);
  assert.equal(filtered.truncated, false);
  assert.equal(filtered.rows, 1);
  const filteredCsv = readFileSync(filteredDestination, 'utf8');
  assert.equal((filteredCsv.match(/\r\n/gu) ?? []).length, 2);
  assert.match(filteredCsv, /"B131"/);
  const kindDestination = join(project, '分页核算-改值.csv');
  const kindFiltered = await runtime.saveDiffAs(session.id, base.path, after.version, comparison.versionHash,
    comparison.currentHash, kindDestination, before.version, sheetName, 'B131', ['address'], ['changed']);
  assert.equal(kindFiltered.rows, 1);
  assert.match(readFileSync(kindDestination, 'utf8'), /"B131"/);
  const removedDestination = join(project, '分页核算-仅移除.csv');
  const removed = await runtime.saveDiffAs(session.id, base.path, after.version, comparison.versionHash,
    comparison.currentHash, removedDestination, before.version, sheetName, undefined, undefined, ['removed']);
  assert.equal(removed.rows, 0);
  const copyInput = {
    path: base.path, version: after.version, base: before.version,
    currentHash: comparison.currentHash, versionHash: comparison.versionHash,
    sheet: sheetName, query: 'B131', fields: ['address'], kinds: ['changed'],
  };
  const copied = await api(route + '/versions/copy-diff', 'POST', copyInput);
  assert.equal(copied.rows, 1);
  assert.equal(copied.truncated, false);
  assert.ok(!copied.text.startsWith('\uFEFF'));
  assert.equal((copied.text.match(/\r\n/gu) ?? []).length, 2);
  assert.match(copied.text, /"B131"/);
  const noAdded = await api(route + '/versions/copy-diff', 'POST', {
    ...copyInput, query: undefined, fields: undefined, kinds: ['added'],
  });
  assert.equal(noAdded.rows, 0);
  assert.equal(noAdded.text, '工作表,单元格,原值,新值\r\n');
  assert.equal((await request(route + '/versions/copy-diff', 'POST', {
    ...copyInput, kinds: ['unknown'],
  })).code, 40001);
  await assert.rejects(runtime.saveDiffAs(session.id, base.path, after.version, comparison.versionHash,
    comparison.currentHash, destination, before.version), { code: 40901 });
  await assert.rejects(runtime.saveDiffAs(session.id, base.path, after.version, '0'.repeat(64),
    comparison.currentHash, join(project, 'stale.csv'), before.version), { code: 40901 });
  assert.equal(existsSync(join(project, 'stale.csv')), false);
});

test('筛选预设可安全导出导入、覆盖旧包并拒绝损坏或超限文件', async t => {
  const { start, project } = sandbox(t);
  const { runtime } = await start();
  const presets = [{
    name: '仅新增金额', range: 'all', field: 'after', query: ' 金额 ', kinds: ['added'],
  }];
  const destination = join(project, '销售-筛选预设.json');
  const saved = await runtime.saveWorkbookFilters(destination, presets);
  assert.equal(saved.count, 1);
  const raw = readFileSync(destination, 'utf8');
  assert.match(raw, /"format": "creaone-workbook-filter-presets"/);
  assert.match(raw, /"version": 1/);
  assert.deepEqual(await runtime.readWorkbookFilters(destination), [{
    name: '仅新增金额', range: 'all', field: 'after', query: '金额', kinds: ['added'],
  }]);
  const replacement = [{ name: '仅移除', range: 'current', field: 'before', query: '旧值', kinds: ['removed'] }];
  assert.equal((await runtime.saveWorkbookFilters(destination, replacement)).count, 1);
  assert.deepEqual((await runtime.readWorkbookFilters(destination))[0].kinds, ['removed']);
  await assert.rejects(runtime.saveWorkbookFilters(join(project, '预设.txt'), replacement), { code: 40301 });
  await assert.rejects(runtime.saveWorkbookFilters(destination, [{ ...replacement[0], kinds: [] }]), { code: 40001 });
  assert.equal((await runtime.readWorkbookFilters(destination))[0].name, '仅移除');
  const damaged = join(project, '损坏.json');
  writeFileSync(damaged, '{"format":"unknown"}');
  await assert.rejects(runtime.readWorkbookFilters(damaged), { code: 40001 });
  const oversized = join(project, '过大.json');
  writeFileSync(oversized, Buffer.alloc(65 * 1024, 32));
  await assert.rejects(runtime.readWorkbookFilters(oversized), { code: 40301 });
  await assert.rejects(runtime.readWorkbookFilters(join(project, 'missing.json')), { code: 40401 });
});

test('已删除的单次 Office 导出可找回、另存并去重，禁止覆盖和会话越界', async t => {
  const { start, project, home } = sandbox(t);
  const { api, request, runtime } = await start();
  const { id } = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const route = '/sessions/' + id;
  const path = 'out.xlsx';
  const { filePath } = await api(route + '/export/excel', 'POST', { title: 'out', columns: ['数量'], rows: [{ 数量: 1 }] });
  const original = readFileSync(filePath);
  rmSync(filePath);
  const catalog = await api(route + '/files');
  assert.deepEqual(catalog.deleted.map(f => f.path), [path]);
  const { items } = await api(route + '/versions?path=' + path);
  const version = items[0].version;
  const { versionHash } = await api(route + '/versions/compare', 'POST', { path, version });
  const make = (destination, digest = versionHash) => request(route + '/versions/create', 'POST', { path, version, versionHash: digest, destination });
  assert.equal((await make('../escape.xlsx')).code, 40301);
  assert.equal((await make('wrong.docx')).code, 40301);
  assert.equal((await make('copy.xlsx', '0'.repeat(64))).code, 40901);
  assert.equal((await make('copy.xlsx')).code, 0);
  assert.deepEqual(readFileSync(join(home, 'exports', id, 'copy.xlsx')), original);
  assert.equal((await make('copy.xlsx')).code, 40901);
  assert.equal(existsSync(filePath), false);
  rmSync(dirname(filePath), { recursive: true });
  assert.ok((await api(route + '/files')).deleted.some(file => file.path === path));
  assert.equal((await make()).code, 0);
  assert.deepEqual(readFileSync(filePath), original);
  assert.equal((await make()).code, 40901);
  const outside = join(project, '另存.xlsx');
  await runtime.saveVersionAs(id, path, version, versionHash, outside);
  assert.deepEqual(readFileSync(outside), original);
  await assert.rejects(runtime.saveVersionAs(id, path, version, versionHash, outside), { code: 40901 });
  await assert.rejects(runtime.saveVersionAs(id, path, version, versionHash, join(home, 'x.xlsx')), { code: 40301 });
  const copies = join(home, 'version-content', id);
  assert.equal(readdirSync(copies).length, 1);
  await api(route, 'DELETE');
  assert.equal(existsSync(copies), false);
  assert.deepEqual(readFileSync(outside), original);
});

test('Agent 读取保留第 1 行留空、表头缺列与空工作表语义', async (t) => {
  const { home, project } = sandbox(t);
  const build = async (name, setup) => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Sheet1');
    setup(sheet);
    await book.xlsx.writeFile(join(project, name));
  };
  await build('blank-first.xlsx', (sheet) => {
    sheet.getCell('A2').value = 'Alice';
    sheet.getCell('B2').value = 30;
    sheet.getCell('A3').value = 'Bob';
    sheet.getCell('B3').value = 25;
  });
  await build('partial-header.xlsx', (sheet) => {
    sheet.getCell('A1').value = '姓名';
    sheet.getCell('A2').value = '张三';
    sheet.getCell('B2').value = 123;
  });
  await build('empty-sheet.xlsx', () => {});

  const blank = await readSpreadsheet(project, home, { path: 'blank-first.xlsx' });
  assert.equal(blank.totalRows, 2);
  assert.deepEqual(blank.columns, ['列 1', '列 2']);
  assert.deepEqual(blank.rows.map((row) => row['列 1']), ['Alice', 'Bob']);

  const partial = await readSpreadsheet(project, home, { path: 'partial-header.xlsx' });
  assert.deepEqual(partial.columns, ['姓名', '列 2']);
  assert.equal(partial.totalRows, 1);
  assert.equal(partial.rows[0]['姓名'], '张三');
  assert.equal(partial.rows[0]['列 2'], 123);
  assert.equal(partial.numericSummary['列 2']?.sum, 123);

  const empty = await readSpreadsheet(project, home, { path: 'empty-sheet.xlsx' });
  assert.equal(empty.totalRows, 0);
  assert.deepEqual(empty.columns, []);
  assert.deepEqual(empty.rows, []);
});
