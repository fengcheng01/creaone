import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { formatDocxBytes, inspectDocxBytes, verifyDocxBytes } from '../src/tools/docx-editor.ts';
import { formatDocx, inspectDocx, verifyDocx } from '../src/tools/office-tools.ts';
import { buildSyntheticDocx } from './fixtures/office-fixture.mjs';

function sandbox() {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-docx-')));
  const home = join(temp, 'data');
  const project = join(temp, '中文 项目 目录');
  mkdirSync(project, { recursive: true });
  return { temp, home, project };
}

test('7 图 + 表格 + 题注 + 页眉页脚 + 分页 + 超链接 DOCX 原地保真排版与校验', async t => {
  const orig = await buildSyntheticDocx({ scale: 'normal' });
  const inspection = await inspectDocxBytes(orig);
  assert.equal(inspection.stats.images, 7);
  assert.equal(inspection.stats.tables, 2);
  assert.equal(inspection.stats.headers, 1);
  assert.equal(inspection.stats.footers, 1);
  assert.ok(inspection.stats.hyperlinks >= 1);
  assert.ok(inspection.stats.pageBreaks >= 1);
  assert.ok(inspection.issues.some(i => i.code === 'oversized_image'));
  assert.ok(inspection.issues.some(i => i.code === 'missing_table_header'));

  const formatted = await formatDocxBytes(orig, {
    marginsCm: { top: 2.3, bottom: 2.3, left: 2.4, right: 2.4 },
    title: { eastAsia: 'Microsoft YaHei', ascii: 'Calibri', sizePt: 20, bold: true, alignment: 'center', spaceAfterPt: 12 },
    headings: {
      h1: { eastAsia: 'Microsoft YaHei', ascii: 'Calibri', sizePt: 15, bold: true, spaceBeforePt: 14, spaceAfterPt: 6, keepNext: true, keepLines: true },
      h2: { eastAsia: 'Microsoft YaHei', ascii: 'Calibri', sizePt: 13, bold: true, spaceBeforePt: 10, spaceAfterPt: 4, keepNext: true, keepLines: true },
      h3: { eastAsia: 'Microsoft YaHei', ascii: 'Calibri', sizePt: 11.5, bold: true, spaceBeforePt: 8, spaceAfterPt: 3, keepNext: true },
    },
    body: { eastAsia: 'Microsoft YaHei', ascii: 'Calibri', sizePt: 10.5, lineSpacing: 1.3, spaceAfterPt: 5, widowControl: true },
    caption: { eastAsia: 'Microsoft YaHei', ascii: 'Calibri', sizePt: 9.5, alignment: 'center', spaceBeforePt: 3, spaceAfterPt: 6 },
    images: { fitToContentWidth: true, center: true, spaceBeforePt: 4, spaceAfterPt: 4 },
    tables: {
      fitToContentWidth: true, repeatHeader: true, preventRowSplit: true,
      headerFill: 'E7EEF6', headerBold: true, headerAlign: 'center', borderColor: 'CBD5E1',
      cellPaddingPt: 4, fontSizePt: 9.5, eastAsiaFont: 'Microsoft YaHei', asciiFont: 'Calibri', numericRightAlign: true,
    },
  });

  assert.equal(formatted.changes.marginsUpdated, true);
  assert.ok(formatted.changes.imagesScaled >= 3, '超宽图片应被等比例缩放');
  assert.equal(formatted.changes.tablesFormatted, 2);

  const fidelity = await verifyDocxBytes(orig, formatted.bytes, { renderPreview: false });
  assert.equal(fidelity.passed, true, JSON.stringify(fidelity));
  assert.equal(fidelity.openable, true);
  assert.equal(fidelity.xmlValid, true);
  assert.equal(fidelity.mammothReadable, true);
  assert.equal(fidelity.textIdentical, true);
  assert.equal(fidelity.tablesIdentical, true);
  assert.equal(fidelity.mediaIdentical, true);
  assert.equal(fidelity.mediaCountBefore, 7);
  assert.equal(fidelity.mediaCountAfter, 7);
  assert.equal(fidelity.mediaRefOrderIdentical, true);
  assert.equal(fidelity.partsIdentical, true);
  assert.equal(fidelity.visualStatus, 'not_rendered');
  assert.match(fidelity.visualMessage, /视觉排版尚未验收/u);

  // 检查缩放后所有图片保持原始宽高比且未超出正文可用宽度
  const afterInfo = await inspectDocxBytes(formatted.bytes);
  assert.equal(afterInfo.images.length, 7);
  for (let i = 0; i < 7; i++) {
    assert.equal(afterInfo.images[i].exceedsContentWidth, false, `第 ${i + 1} 张图不应超宽`);
    const diff = Math.abs(afterInfo.images[i].aspectRatio - inspection.images[i].aspectRatio);
    assert.ok(diff <= 0.02, `第 ${i + 1} 张图宽高比应保持不变（偏差 ${diff}）`);
  }
  assert.ok(afterInfo.tables.every(tbl => tbl.hasTblHeader && tbl.hasCantSplit));
});

test('DOCX 工具链：中文含空格路径、默认禁止覆盖原件、写前快照与路径越界拦截', async t => {
  const { temp, home, project } = sandbox();
  const store = new Store(home);
  t.after(() => {
    try {
      store.close();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
  const workspace = store.createWorkspace({ name: '中文办公项目', kind: 'coding', rootPath: project });
  const session = store.createSession({ workspaceId: workspace.id, scene: 'office' });
  const snapshots = new Snapshots(store, home);
  const context = { sessionId: session.id, turnId: 'docx-turn', snapshots };

  const sourceName = '季度报告 测试版 2026.docx';
  const outName = '季度报告 测试版 2026-排版版.docx';
  const origBytes = await buildSyntheticDocx({ scale: 'long' });
  writeFileSync(join(project, sourceName), origBytes);

  const info = await inspectDocx(project, home, { path: sourceName, maxSampleParagraphs: 20 });
  assert.equal(info.truncated, true);
  assert.equal(info.paragraphsSample.length, 20);
  assert.equal(info.stats.images, 7);

  // 默认禁止覆盖原件
  await assert.rejects(
    formatDocx(project, {
      sourcePath: sourceName,
      outputPath: sourceName,
      plan: { body: { lineSpacing: 1.3 } },
    }, context),
    { code: 40901 },
  );

  // 禁止路径越界
  await assert.rejects(
    formatDocx(project, {
      sourcePath: sourceName,
      outputPath: '../escape.docx',
      plan: { body: { lineSpacing: 1.3 } },
    }, context),
    { code: 40301 },
  );

  const result = await formatDocx(project, {
    sourcePath: sourceName,
    outputPath: outName,
    plan: {
      body: { lineSpacing: 1.3, widowControl: true },
      images: { fitToContentWidth: true, center: true },
      tables: { fitToContentWidth: true, repeatHeader: true, preventRowSplit: true },
    },
  }, context);

  assert.equal(result.fidelity.passed, true);
  assert.ok(existsSync(join(project, outName)));
  assert.deepEqual(readFileSync(join(project, sourceName)), origBytes, '原文件字节必须完全不变');
  assert.equal(snapshots.list(session.id).length, 1);

  const verified = await verifyDocx(project, home, { originalPath: sourceName, modifiedPath: outName, renderPreview: false });
  assert.equal(verified.passed, true);
  assert.equal(verified.visualStatus, 'not_rendered');
});

test('verifyDocxBytes 识别损坏文档并诚实拒绝通过', async () => {
  const orig = await buildSyntheticDocx({ scale: 'normal' });
  const broken = Buffer.from('not-a-valid-docx');
  const report = await verifyDocxBytes(orig, broken, { renderPreview: false });
  assert.equal(report.passed, false);
  assert.equal(report.openable, false);
  assert.equal(report.xmlValid, false);
});

test('P1-3 交换 .rels 中两张图片的实际指向、篡改超链接目标或调换块顺序均必须判定保真失败', async () => {
  const orig = await buildSyntheticDocx({ scale: 'normal' });

  // 1) 交换 word/_rels/document.xml.rels 中两张图片的 Target（审查复现用例）
  const swappedZip = await JSZip.loadAsync(orig);
  const relsXml = await swappedZip.file('word/_rels/document.xml.rels').async('string');
  const imageTargets = [...relsXml.matchAll(/<Relationship\b[^>]*?Type="[^"]*\/image"[^>]*?Target="([^"]+)"[^>]*\/>/gu)]
    .map(m => m[1]);
  assert.ok(imageTargets.length >= 2, '测试夹具至少包含 2 张图片关系');
  const [imgA, imgB] = imageTargets;
  const swappedRels = relsXml
    .replace(`Target="${imgA}"`, 'Target="__SWAP_TMP__"')
    .replace(`Target="${imgB}"`, `Target="${imgA}"`)
    .replace('Target="__SWAP_TMP__"', `Target="${imgB}"`);
  swappedZip.file('word/_rels/document.xml.rels', swappedRels);
  const swappedBytes = await swappedZip.generateAsync({ type: 'nodebuffer' });

  const swapReport = await verifyDocxBytes(orig, swappedBytes, { renderPreview: false });
  assert.equal(swapReport.mediaIdentical, true, '媒体文件集合本身未变');
  assert.equal(swapReport.mediaRefOrderIdentical, false, '实际图片引用映射交换必须被检出');
  assert.ok(swapReport.mediaBindingDiffSamples.length >= 2);
  assert.equal(swapReport.passed, false, '交换图片引用关系绝不能返回 passed=true');

  // 2) 篡改超链接目标 URL
  const linkZip = await JSZip.loadAsync(orig);
  const origRels = await linkZip.file('word/_rels/document.xml.rels').async('string');
  linkZip.file('word/_rels/document.xml.rels', origRels.replace('https://example.org/spec', 'https://tampered.invalid/x'));
  const linkBytes = await linkZip.generateAsync({ type: 'nodebuffer' });
  const linkReport = await verifyDocxBytes(orig, linkBytes, { renderPreview: false });
  assert.equal(linkReport.hyperlinkBindingsIdentical, false);
  assert.equal(linkReport.passed, false);

  // 3) 交换段落与表格交错顺序（文本序列本身各自没变但块顺序变化）
  const orderZip = await JSZip.loadAsync(orig);
  const docXml = await orderZip.file('word/document.xml').async('string');
  const tblStart = docXml.indexOf('<w:tbl');
  const tblEnd = docXml.indexOf('</w:tbl>', tblStart) + '</w:tbl>'.length;
  const tblXml = docXml.slice(tblStart, tblEnd);
  const afterTbl = docXml.slice(tblEnd);
  const nextPStart = afterTbl.indexOf('<w:p');
  const nextPEnd = afterTbl.indexOf('</w:p>', nextPStart) + '</w:p>'.length;
  const nextPXml = afterTbl.slice(nextPStart, nextPEnd);
  const reorderedDoc = docXml.slice(0, tblStart) + nextPXml + tblXml + afterTbl.slice(nextPEnd);
  orderZip.file('word/document.xml', reorderedDoc);
  const orderBytes = await orderZip.generateAsync({ type: 'nodebuffer' });
  const orderReport = await verifyDocxBytes(orig, orderBytes, { renderPreview: false });
  assert.equal(orderReport.structureIdentical, false, '调换段落与表格顺序必须被检出');
  assert.equal(orderReport.passed, false);
});
