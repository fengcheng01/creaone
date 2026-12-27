import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSystemFonts } from '../scripts/build-system-fonts.mjs';
import { planCi } from '../scripts/ci-plan.mjs';
import { createFontCatalog, enumerateSystemFonts, parseSystemFonts } from '../electron/system-fonts.ts';

test('系统字体只返回家族名、等宽标记和有效字重，空清单不可用于判断缺失', () => {
  assert.deepEqual(parseSystemFonts(JSON.stringify([
    { family: ' Serif ', monospace: false, weights: [400, 600, -1, 'bold'], file: '/private/path' },
    { family: '/tmp/font.ttf', monospace: true, weights: [] },
  ])), [{ family: 'Serif', monospace: false, weights: [400, 600] }]);
  assert.throws(() => parseSystemFonts('[]'));
  assert.throws(() => parseSystemFonts('[{"family":"Inter"}]'));
});

test('字体目录合并并发读取、缓存与刷新，错误不包含本机路径且不缓存失败', async () => {
  let count = 0;
  const list = createFontCatalog(async () => {
    if (++count === 2) throw new Error('/private/path');
    return [{ family: 'Family' + count, monospace: false, weights: [400] }];
  });
  const first = await Promise.all([list(), list(true)]);
  assert.equal(first[0], first[1]);
  assert.equal(await list(), first[0]);
  await assert.rejects(list(true), { message: '无法读取本机字体' });
  assert.equal((await list())[0].family, 'Family3');
});

test('字体清单 IPC 只在主窗口验证后调用，工作浏览器不注册', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /ipcMain\.handle\('creaone:list-system-fonts',[^{]*\{\s*trusted\(event\);\s*return listSystemFonts\(/u);
  assert.match(main, /event\.sender !== window\.webContents \|\| !frame \|\| frame !== window\.webContents\.mainFrame/u);
  assert.doesNotMatch(readFileSync(new URL('../electron/browser-host.ts', import.meta.url), 'utf8'), /list-system-fonts/u);
});

test('平台规则覆盖字体原生程序与宿主入口', () => {
  for (const file of ['native/system-fonts/main.swift', 'native/system-fonts/main.cpp', 'electron/system-fonts.ts',
    'common/appearance.ts', 'test/system-fonts.test.mjs', 'scripts/build-system-fonts.mjs']) {
    const plan = planCi([file]);
    assert.ok(plan.platform && plan.platformTests.includes('test/system-fonts.test.mjs'), file);
  }
});

if (process.platform === 'darwin' || process.platform === 'win32') {
  test('当前平台编译并运行原生字体枚举，能区分正文和等宽家族', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'creaone fonts '));
    t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
    const fonts = await enumerateSystemFonts(buildSystemFonts(dir));
    assert.ok(fonts.some(f => f.monospace && f.weights.includes(400)));
    assert.ok(fonts.some(f => !f.monospace && f.weights.includes(400)));
    assert.equal(new Set(fonts.map(f => f.family.toLowerCase())).size, fonts.length);
    t.diagnostic('读取到 ' + fonts.length + ' 个字体家族');
  });
}
