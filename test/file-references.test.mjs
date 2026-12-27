import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { deliverableKind, deliverablePath, findDeliverableReferences } from '../common/deliverable.ts';
import { extractMarkdownFileRefs } from '../common/markdown-file-refs.ts';
import { describeDeliverable, inspectDeliverable, resolveDeliverable } from '../src/runtime/deliverables.ts';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-refs-')));
  const home = join(root, '.runtime');
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { id: workspaceId } = store.createWorkspace({ name: '引用', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId });
  return { root, home, store, id: session.id };
}

test('统一识别正文、列表、表格、行内代码和链接中的固件、目录与多平台路径', () => {
  const markdown = [
    '产物目录 build/metalio_s31_wifi_v14/firmware/ 与文件 metalio_s31_wifi_v14.bin 已生成。',
    '- 列表：`build/meta/app.elf`、app.hex 与 资料/测试报告.pdf',
    '- Windows：C:\\Users\\Test User\\fw\\demo.bin',
    '',
    'build/my fw dir/boot.img',
    '正文中的 build/my fw dir/update.hex 已生成。',
    '',
    '| 文件 | 说明 |',
    '| --- | --- |',
    '| build/out/update.uf2 | 固件 |',
    '| 相对/路径/升级.img | 镜像 |',
    '| A & B/table-cell.map | 映射 |',
    '| build/a.bin 和 build/b.bin | 两个文件 |',
    '',
    '[发布说明](docs/发布%20说明.md)',
    '[固件目录](build/metalio_s31_wifi_v14/firmware/)',
    '普通文本 boot.map 与 build/meta/app.exe。',
    '冲突：one/shared.txt 与 two/shared.txt，短名 shared.txt。',
    '',
    '```',
    'build/ignored/secret.bin',
    '[忽略](build/ignored/link.elf)',
    '```',
    'Array.map、arr.map()、`Array.map`、`items.map`、node.js、window.location、v1.2.3、0x0800FC00、',
    'SHA256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08。',
    '命令 `git diff -- demo.bin`、`npm run build -- output.bin`，外链 https://example.com/fw.bin 与 file:///tmp/fw.bin。',
    'abbr ...-incremental.bin 与 …-incremental.bin 不应猜测成完整文件名。',
  ].join('\n');
  const refs = [...extractMarkdownFileRefs(markdown)];
  const expected = [
    'build/metalio_s31_wifi_v14/firmware/',
    'metalio_s31_wifi_v14.bin',
    'build/meta/app.elf',
    'app.hex',
    '资料/测试报告.pdf',
    'C:\\Users\\Test User\\fw\\demo.bin',
    'build/my fw dir/boot.img',
    'build/my fw dir/update.hex',
    'build/out/update.uf2',
    '相对/路径/升级.img',
    'A & B/table-cell.map',
    'build/a.bin',
    'build/b.bin',
    'docs/发布 说明.md',
    'boot.map',
    'build/meta/app.exe',
    'one/shared.txt',
    'two/shared.txt',
    'shared.txt',
  ];
  for (const item of expected) assert.ok(refs.includes(item), `缺少识别结果：${item}`);
  assert.ok(!refs.some(item => item.includes('与')), '多个路径及其连接词被合并成一个引用');
  assert.ok(!refs.includes('dir/update.hex'), '带空格路径被截成目录后缀');
  assert.ok(!refs.includes('build/a.bin 和 build/b.bin'), '表格内多个路径被合并成一个引用');
  assert.ok(!refs.some(item => item.includes('incremental.bin')), '省略号缩写的后缀不应生成链接');
  for (const ignored of ['secret.bin', 'link.elf', 'Array.map', 'arr.map', 'items.map', 'v1.2.3', '0x0800FC00', 'demo.bin', 'output.bin', 'fw.bin', 'incremental.bin']) {
    assert.ok(!refs.includes(ignored), `误识别：${ignored}`);
  }
  assert.ok(!refs.some(item => item.includes('example.com') || item.startsWith('file:')));
  assert.equal(deliverableKind('build/metalio_s31_wifi_v14/firmware/'), 'directory');
  assert.equal(deliverableKind('build/out/update.uf2'), 'file');
  assert.equal(deliverablePath('...-incremental.bin'), undefined);
  assert.equal(deliverablePath('Array.map'), undefined);
  assert.equal(deliverablePath('firmware.map'), 'firmware.map');

  const spans = findDeliverableReferences('产物目录 build/fw/，固件 fw.bin，版本 v1.2.3。');
  assert.deepEqual(spans.map(item => [item.path, item.kind]), [
    ['build/fw/', 'directory'],
    ['fw.bin', 'file'],
  ]);
});

test('目录引用按真实目录解析，二进制与固件只返回元数据而不读取内容', async t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'build', 'metalio', 'firmware'), { recursive: true });
  const binaryPath = join(root, 'build', 'metalio', 'firmware', 'metalio_s31.bin');
  writeFileSync(binaryPath, Buffer.alloc(2 * 1024 * 1024, 0x7f));
  writeFileSync(join(root, 'build', 'metalio', 'firmware', 'boot.elf'), 'ELF');

  const directory = resolveDeliverable(store, home, id, 'build/metalio/firmware/');
  assert.equal(directory.kind, 'directory');
  assert.equal(directory.target, join(root, 'build', 'metalio', 'firmware'));
  assert.equal(directory.referencePath, 'build/metalio/firmware');
  const directoryInfo = describeDeliverable(directory);
  assert.equal(directoryInfo.kind, 'directory');
  assert.equal(directoryInfo.bytes, 0);
  assert.equal(directoryInfo.path, directory.target);
  assert.equal(directoryInfo.text, undefined);

  const binary = resolveDeliverable(store, home, id, 'build/metalio/firmware/metalio_s31.bin');
  const info = await inspectDeliverable(binary);
  assert.equal(info.kind, 'file');
  assert.equal(info.bytes, 2 * 1024 * 1024);
  assert.ok(info.modified > 0);
  assert.equal(info.path, binaryPath);
  assert.equal(info.text, undefined);
  assert.equal(info.image, undefined);
  assert.equal(info.video, undefined);
  assert.equal(info.pdf, undefined);
  assert.equal(info.table, undefined);

  const elf = await inspectDeliverable(resolveDeliverable(store, home, id, 'build/metalio/firmware/boot.elf'));
  assert.equal(elf.kind, 'file');
  assert.equal(elf.text, undefined);
});

test('裸文件名优先使用同一回复与同一轮的目录上下文，组合后校验真实文件', t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'build', 'metalio', 'firmware'), { recursive: true });
  const firmware = join(root, 'build', 'metalio', 'firmware', 'metalio_s31.bin');
  writeFileSync(firmware, 'fw');
  writeFileSync(join(root, 'build', 'metalio', 'firmware', 'fw-incremental.bin'), 'inc');
  writeFileSync(join(root, 'build', 'metalio', 'firmware', 'other.bin'), 'other');

  const directoryMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-dir',
    content: '产物目录：build/metalio/firmware/\n固件文件：metalio_s31.bin',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'metalio_s31.bin', { messageId: directoryMessage.id, turnId: 'turn-dir' }).target,
    firmware,
  );

  store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-cross',
    content: '本轮产物目录 build/metalio/firmware/',
  });
  const turnFile = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-cross',
    content: '已导出 metalio_s31.bin，供下载。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'metalio_s31.bin', { messageId: turnFile.id, turnId: 'turn-cross' }).target,
    firmware,
  );

  const fullPathMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-parent-dir',
    content: '产物目录 `build/metalio/firmware/`，另附 `metalio_s31.bin`。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'metalio_s31.bin', { messageId: fullPathMessage.id, turnId: 'turn-parent-dir' }).target,
    firmware,
  );

  assert.throws(
    () => resolveDeliverable(store, home, id, 'incremental.bin', { messageId: directoryMessage.id, turnId: 'turn-dir' }),
    error => error?.code === 40401 && error.deliverableReason === 'unresolved',
  );
  assert.throws(() => resolveDeliverable(store, home, id, '../secret.bin/'), error => error?.code === 40301);

  mkdirSync(join(root, 'first', 'out'), { recursive: true });
  mkdirSync(join(root, 'second', 'out'), { recursive: true });
  writeFileSync(join(root, 'first', 'out', 'same.bin'), 'first');
  writeFileSync(join(root, 'second', 'out', 'same.bin'), 'second');
  const ambiguousMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-ambiguous',
    content: '目录 first/out/ 与 second/out/ 都存在 same.bin',
  });
  assert.throws(
    () => resolveDeliverable(store, home, id, 'same.bin', { messageId: ambiguousMessage.id, turnId: 'turn-ambiguous' }),
    error => error?.code === 40901 && error.deliverableReason === 'ambiguous'
      && error.candidates?.includes(join(root, 'first', 'out', 'same.bin'))
      && error.candidates?.includes(join(root, 'second', 'out', 'same.bin')),
  );
});

test('回复明确的目录上下文优先于根目录同名文件，多个目录候选必须让用户选择', t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'build', 'out'), { recursive: true });
  mkdirSync(join(root, 'other', 'out'), { recursive: true });
  writeFileSync(join(root, 'firmware.bin'), 'stale');
  const fresh = join(root, 'build', 'out', 'firmware.bin');
  const other = join(root, 'other', 'out', 'firmware.bin');
  writeFileSync(fresh, 'fresh');
  writeFileSync(other, 'other');

  const message = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-priority',
    content: '产物目录 build/out/，固件 firmware.bin 已生成。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'firmware.bin', { messageId: message.id, turnId: 'turn-priority' }).target,
    fresh,
  );

  const ambiguousMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-priority-ambiguous',
    content: '目录 build/out/ 与 other/out/ 都存在 firmware.bin',
  });
  assert.throws(
    () => resolveDeliverable(store, home, id, 'firmware.bin', {
      messageId: ambiguousMessage.id,
      turnId: 'turn-priority-ambiguous',
    }),
    error => error?.code === 40901 && error.deliverableReason === 'ambiguous'
      && error.candidates?.includes(fresh) && error.candidates?.includes(other),
  );

  writeFileSync(join(root, 'root-only.bin'), 'root');
  // 历史消息提到过根目录同名文件（会进入产物清单），也不能借此绕过本轮明确的目录上下文。
  store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-priority-old',
    content: '旧文件 root-only.bin 位于根目录。',
  });
  const deletedMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-priority-deleted',
    content: '产物目录 build/new-out/，固件 root-only.bin 已生成。',
  });
  assert.throws(
    () => resolveDeliverable(store, home, id, 'root-only.bin', {
      messageId: deletedMessage.id,
      turnId: 'turn-priority-deleted',
    }),
    error => error?.code === 40401 && error.deliverableReason === 'unresolved' && error.canSelectFile === true,
  );
});

test('根目录文件不会被同一回复中的无关子目录干扰，明确子目录同名文件不会被根目录副本替代', t => {
  const { root, home, store, id } = fixture(t);
  const reportName = '报告（最终）.docx';
  const rootFile = join(root, reportName);
  writeFileSync(rootFile, 'root');
  mkdirSync(join(root, 'logs'), { recursive: true });
  mkdirSync(join(root, 'archive', '2026'), { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  writeFileSync(join(root, 'logs', 'run.log'), 'log');
  writeFileSync(join(root, 'archive', 'old.pdf'), 'pdf');
  writeFileSync(join(root, 'tmp', 'config.json'), '{}');

  const mixed = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-root-mixed',
    content: [
      `根目录已生成 \`${reportName}\`。`,
      '其他产物：`logs/run.log`、`archive/old.pdf`、`tmp/config.json`。',
    ].join('\n'),
  });
  assert.equal(
    resolveDeliverable(store, home, id, reportName, { messageId: mixed.id, turnId: 'turn-root-mixed' }).target,
    rootFile,
  );

  const implicitRoot = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-root-implicit',
    content: [
      `已生成 \`${reportName}\`。`,
      '其他产物：`logs/run.log`、`archive/old.pdf`、`tmp/config.json`。',
    ].join('\n'),
  });
  assert.equal(
    resolveDeliverable(store, home, id, reportName, {
      messageId: implicitRoot.id,
      turnId: 'turn-root-implicit',
    }).target,
    rootFile,
  );

  const unrelatedDirectory = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-root-unrelated-directory',
    content: `已生成 ${reportName}，日志目录 logs/ 有 run.log。`,
  });
  assert.equal(
    resolveDeliverable(store, home, id, reportName, {
      messageId: unrelatedDirectory.id,
      turnId: 'turn-root-unrelated-directory',
    }).target,
    rootFile,
  );

  const nested = join(root, 'archive', '2026', reportName);
  writeFileSync(nested, 'nested');
  const explicitNested = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-explicit-nested',
    content: `更新版位于 \`archive/2026/${reportName}\`，简称 \`${reportName}\`。`,
  });
  assert.equal(
    resolveDeliverable(store, home, id, reportName, {
      messageId: explicitNested.id,
      turnId: 'turn-explicit-nested',
    }).target,
    nested,
  );

  const directoryNested = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-directory-nested',
    content: `归档目录 archive/2026/\n文件：${reportName}`,
  });
  assert.equal(
    resolveDeliverable(store, home, id, reportName, {
      messageId: directoryNested.id,
      turnId: 'turn-directory-nested',
    }).target,
    nested,
  );

  const unqualified = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-root-conflict',
    content: `已生成 \`${reportName}\`。`,
  });
  assert.throws(
    () => resolveDeliverable(store, home, id, reportName, {
      messageId: unqualified.id,
      turnId: 'turn-root-conflict',
    }),
    error => error?.code === 40901 && error.deliverableReason === 'ambiguous'
      && error.candidates?.includes(rootFile) && error.candidates?.includes(nested),
  );
});

test('已删除的指定目标不静默打开同名副本，唯一有效候选可打开，冲突和边界错误分别提示', t => {
  const { root, home, store, id } = fixture(t);
  const retained = join(root, '保留.docx');
  writeFileSync(retained, 'root-copy');
  store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-retained-history',
    content: '旧产物位于根目录：保留.docx',
  });
  mkdirSync(join(root, 'archive', 'deleted'), { recursive: true });
  const deletedMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-deleted-context',
    content: '产物目录 archive/deleted/\n文件：保留.docx',
  });
  assert.throws(
    () => resolveDeliverable(store, home, id, '保留.docx', {
      messageId: deletedMessage.id,
      turnId: 'turn-deleted-context',
    }),
    error => error?.code === 40401 && error.deliverableReason === 'unresolved'
      && /指定的目录/u.test(error.message) && error.candidates === undefined,
  );
  assert.throws(
    () => resolveDeliverable(store, home, id, 'archive/deleted/保留.docx'),
    error => error?.code === 40401 && error.deliverableReason === 'missing'
      && error.resolvedPath === 'archive/deleted/保留.docx',
  );

  mkdirSync(join(root, 'archive', 'out'), { recursive: true });
  const unique = join(root, 'archive', 'out', '唯一.docx');
  writeFileSync(unique, 'unique');
  const uniqueMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-unique-context',
    content: '可能位于 missing/out/ 或 archive/out/，文件 唯一.docx。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, '唯一.docx', {
      messageId: uniqueMessage.id,
      turnId: 'turn-unique-context',
    }).target,
    unique,
  );

  mkdirSync(join(root, 'tmp', 'out'), { recursive: true });
  const first = join(root, 'archive', 'out', '冲突.docx');
  const second = join(root, 'tmp', 'out', '冲突.docx');
  writeFileSync(first, 'first');
  writeFileSync(second, 'second');
  const conflictMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-conflict-context',
    content: '产物目录 archive/out/ 与 tmp/out/，文件 冲突.docx。',
  });
  assert.throws(
    () => resolveDeliverable(store, home, id, '冲突.docx', {
      messageId: conflictMessage.id,
      turnId: 'turn-conflict-context',
    }),
    error => error?.code === 40901 && error.deliverableReason === 'ambiguous'
      && error.candidates?.includes(first) && error.candidates?.includes(second),
  );
});

test('历史回复和同轮前序消息仍按各自相邻语境绑定，不随后续引用漂移', t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'archive', 'history'), { recursive: true });
  const historical = join(root, 'archive', 'history', '历史.docx');
  const rootCopy = join(root, '历史.docx');
  writeFileSync(historical, 'historical');
  writeFileSync(rootCopy, 'root');
  const oldMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-history',
    content: '产物目录 archive/history/\n文件：历史.docx',
  });
  store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-later',
    content: '新的根目录文件：历史.docx',
  });
  store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-later',
    content: '另见 archive/elsewhere/历史.docx。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, '历史.docx', {
      messageId: oldMessage.id,
      turnId: 'turn-history',
    }).target,
    historical,
  );

  store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-cross-history',
    content: '本轮产物目录 archive/history/',
  });
  const second = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-cross-history',
    content: '已导出 历史.docx，供查看。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, '历史.docx', {
      messageId: second.id,
      turnId: 'turn-cross-history',
    }).target,
    historical,
  );
});

test('省略路径、文件名范围、通配符与进程名不伪装成可点击文件引用', () => {
  const markdown = [
    '运行 node.exe 与 PowerShell.EXE，查阅 2025-12-27会议纪要.docx。',
    '省略路径 archive/…/报告.docx 与 .../报告.docx。',
    '整段省略：docs/...（草稿）.docx、docs/…report.docx 与 docs/报告…docx。',
    '通配符 reports/*.docx、reports/report-[1-3].docx、{name}.docx。',
    '范围 report1-5.pdf 与 report_1~3.xlsx。',
    '路径中的范围：docs/figures/fig1~fig6.png、docs/figures/fig1～fig6.png 与 docs/figures/fig1 - fig6.png。',
    '范围示意后仍有真实文件 docs/report.docx。',
    '明确路径 tools/node.exe 与 C:\\Program Files\\App\\tool.exe。',
    '跨平台路径 /Users/demo/报告.docx 与 D:\\资料\\汇总.docx。',
    '显式链接：[可执行文件](logs/node.exe)、[范围报告](reports/report1-5.pdf)，行内代码 `node.exe` 与 `report-[1-3].docx`。',
  ].join('\n');
  const refs = [...extractMarkdownFileRefs(markdown)];
  for (const expected of [
    '2025-12-27会议纪要.docx', 'tools/node.exe', 'C:\\Program Files\\App\\tool.exe',
    '/Users/demo/报告.docx', 'D:\\资料\\汇总.docx', 'logs/node.exe', 'reports/report1-5.pdf',
    'docs/report.docx',
  ]) {
    assert.ok(refs.includes(expected), `缺少真实或显式引用：${expected}`);
  }
  for (const ignored of [
    'node.exe', 'PowerShell.EXE', 'archive/…/报告.docx', '.../报告.docx',
    'docs/...（草稿）.docx', 'docs/…report.docx', 'docs/报告…docx',
    'reports/*.docx', 'reports/report-[1-3].docx', '{name}.docx', 'report1-5.pdf', 'report_1~3.xlsx',
    'docs/figures/fig1~fig6.png', 'docs/figures/fig1～fig6.png', 'docs/figures/fig1 - fig6.png',
    'docs/', 'fig6.png',
  ]) {
    assert.ok(!refs.includes(ignored), `伪引用不应生成链接：${ignored}`);
  }
  assert.deepEqual(findDeliverableReferences('docs/...（草稿）.docx'), []);
  assert.deepEqual(findDeliverableReferences('docs/figures/fig1~fig6.png'), []);
  assert.deepEqual(findDeliverableReferences('docs/figures/fig1 - fig6.png'), []);
  assert.equal(deliverablePath('node.exe'), undefined);
  assert.equal(deliverablePath('report1-5.pdf'), undefined);
  assert.equal(deliverablePath('docs/...（草稿）.docx'), undefined);
  assert.equal(deliverablePath('docs/figures/fig1~fig6.png'), undefined);
  assert.equal(deliverablePath('docs/figures/fig1~fig6.png', true), 'docs/figures/fig1~fig6.png');
  assert.equal(deliverablePath('docs/2025-12-27会议纪要.docx'), 'docs/2025-12-27会议纪要.docx');
  assert.equal(deliverablePath('node.exe', true), 'node.exe');
  assert.equal(deliverablePath('report1-5.pdf', true), 'report1-5.pdf');
});

test('大量引用扫描保持线性去重且结果完整', () => {
  const count = 20_000;
  const text = Array.from({ length: count }, (_, index) => `build/f${index}.bin`).join(' ');
  const started = performance.now();
  const refs = findDeliverableReferences(text);
  const elapsed = performance.now() - started;
  assert.equal(refs.length, count);
  assert.equal(refs[0].path, 'build/f0.bin');
  assert.equal(refs.at(-1).path, `build/f${count - 1}.bin`);
  assert.ok(elapsed < 1500, `扫描耗时过长：${elapsed.toFixed(0)}ms`);
});

test('大量 Windows 绝对路径按路径边界扫描而不是逐个扫描剩余全文', () => {
  const count = 10_000;
  const text = Array.from({ length: count }, (_, index) => `C:\\build\\out\\fw${index}.bin`).join(' ');
  const started = performance.now();
  const refs = findDeliverableReferences(text);
  const elapsed = performance.now() - started;
  assert.equal(refs.length, count);
  assert.equal(refs[0].path, 'C:\\build\\out\\fw0.bin');
  assert.equal(refs.at(-1).path, `C:\\build\\out\\fw${count - 1}.bin`);
  assert.ok(elapsed < 1500, `Windows 路径扫描耗时过长：${elapsed.toFixed(0)}ms`);
});

test('受管工作树按任务上下文解析，项目根与工作树同名时仅按上下文优先且链接仍被拒绝', t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'build'), { recursive: true });
  const rootFile = join(root, 'build', 'firmware.bin');
  writeFileSync(rootFile, 'root');
  const worktree = join(home, 'worktrees', id, 'task-1');
  mkdirSync(join(worktree, 'build'), { recursive: true });
  const worktreeFile = join(worktree, 'build', 'firmware.bin');
  writeFileSync(worktreeFile, 'worktree');
  store.createAgentTask({
    id: 'task-1',
    sessionId: id,
    parentTurnId: 'turn-worktree',
    masterHarness: 'codex',
    workerHarness: 'codex',
    role: 'worker',
    taskPrompt: '构建固件',
    mode: 'workspace_write',
    modelId: '',
  });
  store.updateAgentTask('task-1', { worktreePath: worktree, worktreeBranch: 'creaone/wt/test', status: 'completed' });

  const message = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-worktree',
    content: '构建产物：`build/firmware.bin`',
  });
  const contextual = resolveDeliverable(store, home, id, 'build/firmware.bin', {
    messageId: message.id,
    turnId: 'turn-worktree',
  });
  assert.equal(contextual.target, worktreeFile);
  assert.equal(contextual.referencePath, 'build/firmware.bin');
  assert.equal(contextual.kind, 'file');

  assert.equal(resolveDeliverable(store, home, id, worktreeFile).target, worktreeFile);
  assert.throws(
    () => resolveDeliverable(store, home, id, 'build/firmware.bin'),
    error => error?.code === 40901 && error.deliverableReason === 'ambiguous'
      && error.candidates?.includes(rootFile) && error.candidates?.includes(worktreeFile),
  );

  symlinkSync(rootFile, join(worktree, 'build', 'escape.bin'));
  assert.throws(
    () => resolveDeliverable(store, home, id, 'build/escape.bin', { messageId: message.id, turnId: 'turn-worktree' }),
    error => error?.code === 40301,
  );

  rmSync(worktree, { recursive: true, force: true });
  assert.equal(
    resolveDeliverable(store, home, id, 'build/firmware.bin', { messageId: message.id, turnId: 'turn-worktree' }).target,
    rootFile,
  );
});
