import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { editPptx, exportPptx, inspectPptx, inspectSpreadsheet, updateSpreadsheet } from '../src/tools/office-tools.ts';
import { buildSyntheticPptx, buildSyntheticXlsx } from './fixtures/office-fixture.mjs';

function sandbox(t) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pptx-xlsx-')));
  const home = join(temp, 'data');
  const project = join(temp, 'office space');
  mkdirSync(project, { recursive: true });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { home, project };
}

test('PPTX 导出、结构检查与原地保真修订（默认不覆盖原件）', async t => {
  const { home, project } = sandbox(t);
  const store = new Store(home);
  t.after(() => store.close());
  const ws = store.createWorkspace({ name: '演示项目', kind: 'coding', rootPath: project });
  const session = store.createSession({ workspaceId: ws.id, scene: 'office' });
  const snapshots = new Snapshots(store, home);
  const context = { sessionId: session.id, turnId: 'pptx-turn', snapshots };

  const sourceBytes = await buildSyntheticPptx();
  writeFileSync(join(project, '复盘原稿.pptx'), sourceBytes);

  const info = await inspectPptx(project, home, { path: '复盘原稿.pptx' });
  assert.equal(info.size.aspectRatio, '16:9');
  assert.equal(info.slideCount, 5);
  assert.equal(info.masterCount, 1);
  assert.equal(info.layoutCount, 1);
  assert.equal(info.slides[3].tableCount, 1);

  await assert.rejects(
    editPptx(project, {
      sourcePath: '复盘原稿.pptx', outputPath: '复盘原稿.pptx',
      plan: { textReplacements: [{ find: '模块 A', replace: '核心模块 A' }] },
    }, context),
    { code: 40901 },
  );

  const edited = await editPptx(project, {
    sourcePath: '复盘原稿.pptx',
    outputPath: '复盘修订版.pptx',
    plan: {
      textReplacements: [{ find: '模块 A', replace: '核心模块 A' }],
      typography: { fontFamily: 'Microsoft YaHei', minFontSizePt: 11 },
    },
  }, context);
  assert.equal(edited.changes.xmlValid, true);
  assert.equal(edited.changes.replacementsApplied, 1);
  assert.equal(edited.visualStatus, 'not_rendered');
  assert.deepEqual(readFileSync(join(project, '复盘原稿.pptx')), sourceBytes);

  const exported = await exportPptx(project, {
    path: '新建演示.pptx',
    title: '新建可编辑演示',
    slides: [
      { kind: 'cover', title: '新建可编辑演示', subtitle: '原生文本与表格' },
      { kind: 'conclusion', title: '总结', bullets: ['保持克制留白', '可编辑对象优先'] },
    ],
  }, context);
  assert.ok(existsSync(exported.filePath));
  const exportedInfo = await inspectPptx(project, home, { path: '新建演示.pptx' });
  assert.equal(exportedInfo.slideCount, 2);
});

test('Excel 结构检查与保留公式/合并单元格/数据校验/条件格式的增量更新', async t => {
  const { home, project } = sandbox(t);
  const store = new Store(home);
  t.after(() => store.close());
  const ws = store.createWorkspace({ name: '表格项目', kind: 'coding', rootPath: project });
  const session = store.createSession({ workspaceId: ws.id, scene: 'office' });
  const snapshots = new Snapshots(store, home);
  const context = { sessionId: session.id, turnId: 'xlsx-turn', snapshots };

  const sourceBytes = await buildSyntheticXlsx();
  writeFileSync(join(project, '汇总原表.xlsx'), sourceBytes);

  const info = await inspectSpreadsheet(project, home, { path: '汇总原表.xlsx' });
  assert.equal(info.totalFormulas, 2);
  assert.equal(info.totalMergedRanges, 1);
  assert.equal(info.sheets[0].dataValidationCount, 2, 'B3:B4 数据校验按单元格展开为 2 条');
  assert.equal(info.sheets[0].conditionalFormattingCount, 1);
  assert.deepEqual(info.sheets[0].mergedCells, ['A1:C1']);

  await assert.rejects(
    updateSpreadsheet(project, {
      sourcePath: '汇总原表.xlsx', outputPath: '汇总原表.xlsx',
      plan: { cellUpdates: [{ sheet: '销售汇总', cell: 'B3', value: 15 }] },
    }, context),
    { code: 40901 },
  );

  const updated = await updateSpreadsheet(project, {
    sourcePath: '汇总原表.xlsx',
    outputPath: '汇总更新版.xlsx',
    plan: {
      cellUpdates: [{ sheet: '销售汇总', cell: 'B3', value: 15 }],
      addSheets: [{ name: '分析说明', columns: ['项', '说明'], rows: [['口径', '公式保留未改动']] }],
      formatSheets: [{ sheet: '销售汇总', freezeHeaderRow: true, headerFill: '28445E', headerBold: true, columnWidths: { C: 18 } }],
    },
  }, context);

  assert.equal(updated.changes.cellsUpdated, 1);
  assert.equal(updated.changes.sheetsAdded, 1);
  assert.equal(updated.integrity.preservedExistingSheets, true);
  assert.equal(updated.integrity.originalFormulas, 2);
  assert.equal(updated.integrity.remainingFormulas, 2);
  assert.equal(updated.integrity.originalMerges, 1);
  assert.equal(updated.integrity.remainingMerges, 1);
  assert.deepEqual(readFileSync(join(project, '汇总原表.xlsx')), sourceBytes);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(updated.filePath);
  const sheet = wb.getWorksheet('销售汇总');
  assert.equal(sheet.getCell('B3').value, 15);
  assert.equal(sheet.getCell('B5').value.formula, 'SUM(B3:B4)');
  assert.ok(wb.getWorksheet('分析说明'));
});
