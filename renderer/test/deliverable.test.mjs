import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileCategory, fileTypeLabel, uniqueMoves } from '../src/utils/fileCatalog.ts';
import { deliverablePath, deliverableVideoMime, resumeVideoTime } from '../../common/deliverable.ts';
import { deliverableSelectionKey, nextDeliverableSelection } from '../src/utils/deliverableState.ts';

test('将完整的文件名、路径和编码后的 Markdown 目标识别为产物', () => {
  for (const file of ['installer\\BS工具集_10.0.11-dev_x64-setup.exe', './报告.pdf', 'C:\\项目\\发布 1.zip', '/tmp/demo/example.bin', 'README.md']) {
    assert.equal(deliverablePath(file), file);
  }
  assert.equal(deliverablePath('reports/%E8%A1%A8%201.xlsx', true), 'reports/表 1.xlsx');
  for (const text of [
    'https://example.com/a.zip', '//example.com/a.txt', 'v2.0.1', 'git diff -- file.ts',
    'window.location', 'a\nb.txt', 'a/../x.txt', 'file:///tmp/a.pdf', 'value = a.json',
    'node.exe', 'python.exe', 'report1-5.pdf', 'archive/…/report.docx',
    'reports/report-[1-3].docx', '{name}.docx',
  ]) {
    assert.equal(deliverablePath(text), undefined);
  }
  assert.equal(deliverablePath('%2e%2e/test.png', true), undefined);
  assert.equal(deliverablePath('node.exe', true), 'node.exe');
  assert.equal(deliverablePath('report1-5.pdf', true), 'report1-5.pdf');
});

test('会话文件分类兼容中文、混合大小写和多重扩展名', () => {
  assert.equal(fileCategory('打包/应用.TAR.GZ'), '安装包与压缩包');
  assert.equal(fileCategory('src/main.tsx'), '代码');
  assert.equal(fileCategory('成果.PDF'), '文档');
  assert.equal(fileCategory('报告.xlsx'), '表格');
  assert.equal(fileCategory('icon.PNG'), '图片');
  assert.equal(fileCategory('介绍.MP4'), '视频');
  assert.equal(fileCategory('LICENSE'), '其他');
});

test('批量选择跳过多候选、共享目标、已有历史和未匹配的文件', () => {
  const row = (path, ...names) => ({ path, choices: names.map(destination => ({ destination, plan: 'ok' })) });
  const choices = uniqueMoves([
    row('a', 'one'), row('b', 'two', 'three'), row('c', 'two'), row('d'),
    { path: 'e', choices: [{ destination: 'four', conflict: '已关联' }] },
    row('f', 'shared'), row('g', 'shared'),
  ]);
  assert.deepEqual([...choices], [['a', 'one']]);
});

test('再次点击同一条代码引用也会生成新的预览标识，重置版本页签并重新定位', () => {
  const location = { startLine: 42, endLine: 67 };
  const first = nextDeliverableSelection('session-1', 'src/OrderService.java', location, 1);
  const second = nextDeliverableSelection('session-1', 'src/OrderService.java', location, 2);
  assert.notEqual(deliverableSelectionKey(first), deliverableSelectionKey(second));
  assert.deepEqual(second, {
    sessionId: 'session-1',
    path: 'src/OrderService.java',
    location,
    openId: 2,
  });
});

test('视频产物识别常见内嵌格式，不构造携带通用令牌的媒体 URL', () => {
  assert.equal(deliverableVideoMime('D:\\项目\\演示 1&2.MP4'), 'video/mp4');
  assert.equal(deliverableVideoMime('exports/clip.m4v'), 'video/mp4');
  assert.equal(deliverableVideoMime('clip.webm'), 'video/webm');
  assert.equal(deliverableVideoMime('clip.mov'), 'video/quicktime');
  assert.equal(deliverableVideoMime('clip.mkv'), undefined);
  assert.equal(deliverableVideoMime('clip.mp3'), undefined);
  const common = readFileSync(new URL('../../common/deliverable.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(common, /deliverableContentUrl|query\.set\(["']token/u);
});

test('视频重试先清掉旧地址并重新请求文件预览信息', () => {
  const source = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  const retryAt = source.indexOf('重试播放');
  const retryBlock = source.slice(Math.max(0, retryAt - 400), retryAt + 300);
  assert.match(retryBlock, /setInfo\(undefined\)/u);
  assert.match(retryBlock, /setRetry\(value => value \+ 1\)/u);
  assert.match(source, /useDeliverablePreviewUrl/u);
  assert.doesNotMatch(source, /deliverableUrl\(/u);
  assert.match(source, /key=\{`\$\{info\.path\}:\$\{info\.revision\}:\$\{videoAttempt\}`\}/u);
});

test('视频重试保留位置并适配新版本时长', () => {
  assert.equal(resumeVideoTime(42.5, 100), 42.5);
  assert.equal(resumeVideoTime(12, 8), 7.9);
  assert.equal(resumeVideoTime(12, 0), 0);
  assert.equal(resumeVideoTime(-1, 100), 0);
  assert.equal(resumeVideoTime(12, Number.POSITIVE_INFINITY), 0);

  const source = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  assert.match(source, /resumeVideoTime\(videoPosition\.current, event\.currentTarget\.duration\)/u);
  assert.match(source, /onTimeUpdate=\{event => \{ videoPosition\.current = event\.currentTarget\.currentTime; \}\}/u);
  assert.match(source, /videoPosition\.current = 0; \}, \[file\.sessionId, file\.path, sheet\]/u);
});

test('消息引用透传上下文，失败状态不再无条件挂载版本面板', () => {
  const md = readFileSync(new URL('../src/components/MarkdownRenderer.tsx', import.meta.url), 'utf8');
  const cards = readFileSync(new URL('../src/components/chat/ChatMessageCards.tsx', import.meta.url), 'utf8');
  const deliverable = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  const versions = readFileSync(new URL('../src/components/FileVersionPanel.tsx', import.meta.url), 'utf8');

  assert.match(md, /fileContext\?: DeliverableContext/u);
  assert.match(md, /<FileLink path=\{path\} kind=\{deliverableKind\(path\)\} context=\{fileContext\}/u);
  assert.match(cards, /const fileContext = useMemo.*messageId: entry\.messageEventId, turnId: entry\.turnId/u);
  assert.match(cards, /<AnswerProse .*fileContext=\{fileContext\}/u);
  assert.match(deliverable, /failure\?\.reason === "missing" && failure\.hasHistoryHint/u);
  assert.match(deliverable, /item\.message \|\| "未能确定文件位置。"/u);
  assert.match(deliverable, /info\?\.referencePath \?\? failure\?\.resolvedPath \?\? file\.path/u);
  assert.doesNotMatch(deliverable, /\(history && info\) \|\| error/u);
  assert.match(versions, /仅在回复中提及，未保存可恢复的历史版本。/u);
});

test('外部只读文件接入选择授权、外部视频票据与移除授权', () => {
  const source = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  const tickets = readFileSync(new URL('../src/hooks/usePreviewTickets.ts', import.meta.url), 'utf8');
  assert.match(source, /selectExternalDeliverable/u);
  assert.match(source, /revokeExternalDeliverable/u);
  assert.match(source, /移除授权/u);
  assert.match(source, /!info\.externalReadOnly/u);
  assert.match(tickets, /external_deliverable/u);
});

test('前后台 Markdown 链接解析一致（含中文、空格、括号、换行目标、HTML 实体、引用式与代码内嵌链接）', async () => {
  const { unified } = await import('unified');
  const { default: remarkParse } = await import('remark-parse');
  const { default: remarkGfm } = await import('remark-gfm');
  const { gfmOptions } = await import('../../common/markdown-gfm.ts');
  const { extractMarkdownFileRefs } = await import('../../common/markdown-file-refs.ts');

  const markdown = [
    '[查看](<个人文件 (归档)/demo.mp4>)',
    '[查看](个人文件%20(归档)/demo.mp4)',
    '[查看](个人文件(归档)/demo.mp4)',
    '[查看](\n个人文件/multiline.mp4\n)',
    '[查看](\n<个人文件 (归档)/multiline-space.mp4>\n)',
    '[查看](<A &amp; B/demo.mp4>)',
    '[查看](A&amp;B/demo.mp4)',
    '[查看](\n<E:\\A &amp; B\\demo.mp4>\n)',
    '[查看](<E:\\个人文件 (归档)\\demo.mp4> "预览")',
    '[查看](<dir/100% real/demo.mp4>)',
    '[`nested-ignored.mp4`](<个人文件 (归档)/outer.mp4>)',
    '[demo.mp4][ref]',
    '[跨行引用][ref-ml]',
    '',
    '[ref]: <个人文件 (归档)/ref-demo.mp4>',
    '[ref-ml]:',
    '  <A &amp; B/ref-multiline.mp4>',
    '',
    '| [表格链接](<个人文件 (归档)/table.mp4>) | `cell-code.mp4` |',
    '| --- | --- |',
    '| A &amp; B/table-cell.mp4 | plain.mp4 |',
    '',
    '```md',
    '[忽略代码块](<个人文件 (归档)/ignored.mp4>)',
    '```',
  ].join('\n');

  const processor = unified().use(remarkParse).use(remarkGfm, gfmOptions);
  const tree = processor.parse(markdown);
  const definitions = new Map();
  const collectDefs = node => {
    if (node.type === 'definition' && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if (node.children) node.children.forEach(collectDefs);
  };
  collectDefs(tree);

  const frontendUrls = [];
  const normalizeUrl = url => url.replace(/%(?![0-9A-Fa-f]{2})/gu, '%25');
  const walk = node => {
    if (node.type === 'code' || node.type === 'definition') return;
    if (node.type === 'link') {
      const parsed = deliverablePath(normalizeUrl(node.url), true);
      if (parsed) frontendUrls.push(parsed);
      return;
    }
    if (node.type === 'linkReference') {
      const url = definitions.get(node.identifier);
      if (url !== undefined) {
        const parsed = deliverablePath(normalizeUrl(url), true);
        if (parsed) frontendUrls.push(parsed);
        return;
      }
    }
    if (node.children) node.children.forEach(walk);
  };
  walk(tree);

  const backendRefs = [...extractMarkdownFileRefs(markdown)];
  for (const url of frontendUrls) {
    assert.ok(backendRefs.includes(url), `后台提取结果缺少前端解析出的完整路径: ${url}`);
  }
  assert.ok(backendRefs.includes('个人文件/multiline.mp4'), '换行无尖括号链接目标应完整提取');
  assert.ok(backendRefs.includes('个人文件 (归档)/multiline-space.mp4'), '换行尖括号链接目标应完整提取');
  assert.ok(backendRefs.includes('A & B/demo.mp4'), '尖括号内 &amp; 应解码为 &');
  assert.ok(backendRefs.includes('A&B/demo.mp4'), '普通链接内 &amp; 应解码为 &');
  assert.ok(backendRefs.includes('A & B/ref-multiline.mp4'), '跨行引用定义内 &amp; 应解码为 &');
  assert.ok(backendRefs.includes('A & B/table-cell.mp4'), '表格纯文本单元格内 &amp; 应解码为 &');
  assert.ok(backendRefs.includes('dir/100% real/demo.mp4'), '含孤立 % 的路径应保留且完整提取');
  assert.ok(backendRefs.includes('E:\\A & B\\demo.mp4'), 'Windows 换行尖括号路径及 &amp; 应准确提取');
  assert.ok(backendRefs.includes('E:\\个人文件 (归档)\\demo.mp4'), 'Windows 反斜线路径应完整保留');
  assert.ok(!backendRefs.includes('nested-ignored.mp4'), '已解析链接标签内的行内代码不应独立提取');
  assert.ok(!backendRefs.some(item => item.includes('ignored.mp4')), '围栏代码块内链接不应被提取');
  assert.ok(!backendRefs.some(item => item.endsWith('(归档')), '路径不应在第一个右括号处截断');
});

test('普通文本、列表、表格与行内代码共用识别规则，过滤版本号、代码符号和外链', async () => {
  const { unified } = await import('unified');
  const { default: remarkParse } = await import('remark-parse');
  const { default: remarkGfm } = await import('remark-gfm');
  const { gfmOptions } = await import('../../common/markdown-gfm.ts');
  const { applyFileRefs } = await import('../src/utils/remarkFileRefs.ts');
  const { extractMarkdownFileRefs } = await import('../../common/markdown-file-refs.ts');
  const { findDeliverableReferences, deliverableKind, deliverablePath } = await import('../../common/deliverable.ts');

  const markdown = [
    '产物目录 build/metalio_s31_wifi_v14/firmware/ 与文件 metalio_s31_wifi_v14.bin 已生成。',
    '- 列表：`build/meta/app.elf`、app.hex 与 资料/测试报告.pdf',
    '- Windows：C:\\Users\\Test User\\fw\\demo.bin',
    '',
    'build/my fw dir/boot.img',
    '',
    '| 文件 | 说明 |',
    '| --- | --- |',
    '| A & B/table-cell.map | 映射 |',
    '| build/out/update.uf2 | 固件 |',
    '',
    '[发布说明](docs/发布%20说明.md)',
    '[固件目录](build/meta/)',
    '整段省略 docs/...（草稿）.docx 与 docs/figures/fig1~fig6.png 不生成局部链接。',
    '真实文件 docs/report.docx 仍应识别。',
    '普通文本 boot.map 与 build/meta/app.exe。',
    'Array.map、arr.map()、`Array.map`、node.js、window.location、v1.2.3、0x0800FC00。',
    '命令 `git diff -- demo.bin` 与 https://example.com/fw.bin、file:///tmp/fw.bin。',
    '```',
    'build/ignored/secret.bin',
    '```',
  ].join('\n');

  const tree = unified().use(remarkParse).use(remarkGfm, gfmOptions).parse(markdown);
  applyFileRefs(tree);
  const frontendRefs = [];
  const walk = node => {
    if (node.type === 'code' || node.type === 'definition') return;
    if (node.type === 'link') {
      const parsed = deliverablePath(node.url.replace(/%(?![0-9A-Fa-f]{2})/gu, '%25'), true);
      if (parsed) frontendRefs.push(parsed);
      return;
    }
    if (node.type === 'inlineCode') {
      const parsed = deliverablePath(node.value);
      if (parsed) frontendRefs.push(parsed);
      return;
    }
    if (node.type === 'text') {
      const ref = node.data?.hProperties?.['data-file-ref'];
      if (typeof ref === 'string') frontendRefs.push(ref);
      return;
    }
    node.children?.forEach(walk);
  };
  walk(tree);

  const backendRefs = [...extractMarkdownFileRefs(markdown)];
  assert.deepEqual(frontendRefs, backendRefs);
  for (const expected of [
    'build/metalio_s31_wifi_v14/firmware/',
    'metalio_s31_wifi_v14.bin',
    'build/meta/app.elf',
    'app.hex',
    '资料/测试报告.pdf',
    'C:\\Users\\Test User\\fw\\demo.bin',
    'build/my fw dir/boot.img',
    'A & B/table-cell.map',
    'build/out/update.uf2',
    'docs/发布 说明.md',
    'docs/report.docx',
    'build/meta/',
    'boot.map',
    'build/meta/app.exe',
  ]) assert.ok(backendRefs.includes(expected), `缺少 ${expected}`);
  for (const ignored of [
    'Array.map', 'arr.map', 'v1.2.3', '0x0800FC00', 'demo.bin', 'secret.bin', 'node.js', 'window.location',
    'docs/', 'fig6.png', 'docs/figures/fig1~fig6.png', 'docs/...（草稿）.docx',
  ]) {
    assert.ok(!backendRefs.includes(ignored), `误识别 ${ignored}`);
  }
  assert.ok(!backendRefs.some(item => item.includes('example.com') || item.startsWith('file:')));
  assert.equal(deliverableKind('build/metalio_s31_wifi_v14/firmware/'), 'directory');
  assert.equal(deliverablePath('Array.map'), undefined);
  assert.equal(deliverablePath('firmware.map'), 'firmware.map');
  assert.deepEqual(
    findDeliverableReferences('产物目录 build/fw/，固件 fw.bin。').map(item => [item.path, item.kind]),
    [['build/fw/', 'directory'], ['fw.bin', 'file']],
  );
  assert.equal(fileCategory('build/meta/app.elf'), '固件与二进制');
  assert.equal(fileTypeLabel('metalio_s31.bin'), 'BIN 二进制文件');
  assert.equal(fileTypeLabel('boot.elf'), 'ELF 固件');
});

test('流式输出不生成文件链接，目录与文件菜单、复制路径和二进制元数据接入宿主接口', () => {
  const md = readFileSync(new URL('../src/components/MarkdownRenderer.tsx', import.meta.url), 'utf8');
  const deliverable = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8');
  const contract = readFileSync(new URL('../../src/shared/contract.ts', import.meta.url), 'utf8');

  assert.match(md, /const interactive = Boolean\(files\) && !streaming;/u);
  assert.match(md, /const plugins = interactive \? fileRefPlugins : remarkPlugins;/u);
  assert.match(md, /remarkFileRefs/u);
  assert.match(md, /data-file-ref/u);
  assert.match(md, /<FileLink path=\{ref\} kind=\{kind\} context=\{fileContext\}/u);

  assert.match(deliverable, /actions\.openDirectory\(path, context\)/u);
  assert.match(deliverable, /requestFile\(target, "inspect"\)/u);
  assert.match(deliverable, /label: "打开目录"/u);
  assert.match(deliverable, /label: "复制完整路径"/u);
  assert.match(deliverable, /fileTypeLabel\(name\)/u);
  assert.match(deliverable, /run\(file, "copyPath", info\.externalGrantId\)/u);
  assert.match(deliverable, /run\(file, "openDirectory", info\.externalGrantId\)/u);
  assert.match(deliverable, /info && binary && <div className="file-status"/u);

  assert.match(contract, /export type DeliverableKind = 'file' \| 'directory';/u);
  assert.match(contract, /'preview' \| 'reveal' \| 'openWith' \| 'inspect' \| 'openDirectory' \| 'copyPath'/u);
  assert.match(main, /action === 'inspect'/u);
  assert.match(main, /action === 'copyPath'\) clipboard\.writeText\(file\.target\)/u);
  assert.match(main, /action === 'openDirectory'/u);
  assert.match(main, /if \(file\.kind !== 'directory'\)/u);
  assert.match(main, /shell\.openPath\(file\.target\)/u);

  const catalog = readFileSync(new URL('../src/components/FileCatalog.tsx', import.meta.url), 'utf8');
  assert.match(catalog, /<FileLink path=\{path\} context=\{\{ source: "catalog" \}\} row>/u);
  assert.match(main, /record\.source === 'catalog' \? 'catalog' as const : undefined/u);
});
