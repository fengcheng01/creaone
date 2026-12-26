import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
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
  assert.equal(sheet.getCell('B5').value.result, 35, '依赖公式应重算为 15+20=35');
  assert.equal(sheet.getCell('C5').value.result, 360.5);
  assert.equal(updated.integrity.formulaRecalculation.status, 'recalculated');
  assert.equal(updated.integrity.formulaRecalculation.fullCalcOnLoad, true);
  assert.ok(wb.getWorksheet('分析说明'));
});

test('P1-4 Excel 修改数据后重算 SUM、清除不支持公式过期缓存并拦截复杂图表/透视表静默丢失', async t => {
  const { home, project } = sandbox(t);
  const store = new Store(home);
  t.after(() => store.close());
  const ws = store.createWorkspace({ name: '公式与复杂表项目', kind: 'coding', rootPath: project });
  const session = store.createSession({ workspaceId: ws.id, scene: 'office' });
  const snapshots = new Snapshots(store, home);
  const context = { sessionId: session.id, turnId: 'xlsx-p1-4', snapshots };

  // 1) 审查复现用例：B3 从 10 改为 100，B5 (=SUM(B3:B4)) 必须为 120；C5 (=IF(B3>50,"高","低")) 旧缓存 "低" 必须被清除
  const wb = new ExcelJS.Workbook();
  const s = wb.addWorksheet('明细');
  s.getRow(2).values = ['项', '数量', '评级'];
  s.getRow(3).values = ['甲', 10, null];
  s.getRow(4).values = ['乙', 20, null];
  s.getRow(5).values = ['合计', { formula: 'SUM(B3:B4)', result: 30 }, { formula: 'IF(B3>50,"高","低")', result: '低' }];
  const srcPath = join(project, '公式测试.xlsx');
  const srcBuf = Buffer.from(await wb.xlsx.writeBuffer());
  writeFileSync(srcPath, srcBuf);

  const res = await updateSpreadsheet(project, {
    sourcePath: '公式测试.xlsx',
    outputPath: '公式测试-新.xlsx',
    plan: { cellUpdates: [{ sheet: '明细', cell: 'B3', value: 100 }] },
  }, context);
  assert.equal(res.integrity.formulaRecalculation.status, 'needs_recalc');
  assert.equal(res.integrity.formulaRecalculation.recalculatedCount, 1);
  assert.equal(res.integrity.formulaRecalculation.staleClearedCount, 1);
  assert.equal(res.integrity.formulaRecalculation.fullCalcOnLoad, true);
  assert.equal(res.integrity.formulaRecalculation.pendingRecalcCells[0].address, 'C5');

  const outWb = new ExcelJS.Workbook();
  await outWb.xlsx.readFile(res.filePath);
  const os = outWb.getWorksheet('明细');
  assert.equal(os.getCell('B5').value.result, 120, 'B5 合计应重算为 120，不能停留在旧缓存 30');
  assert.equal(os.getCell('C5').value.result, undefined, '不支持的 IF 公式必须清除过期缓存 result');
  const outZip = await JSZip.loadAsync(readFileSync(res.filePath));
  const outWbXml = await outZip.file('xl/workbook.xml').async('string');
  assert.match(outWbXml, /<calcPr\b[^>]*fullCalcOnLoad="1"/u, 'xl/workbook.xml 必须写入 fullCalcOnLoad="1"');

  // 2) 复杂工作簿包含图表/透视表：检查应准确识别，且写入引擎会丢失这些部件时必须中止落盘
  const complexZip = await JSZip.loadAsync(srcBuf);
  complexZip.file('xl/charts/chart1.xml', '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>');
  complexZip.file('xl/pivotTables/pivotTable1.xml', '<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>');
  const complexBuf = await complexZip.generateAsync({ type: 'nodebuffer' });
  writeFileSync(join(project, '复杂图表.xlsx'), complexBuf);

  const info = await inspectSpreadsheet(project, home, { path: '复杂图表.xlsx' });
  assert.deepEqual(info.complexObjects.charts, ['xl/charts/chart1.xml']);
  assert.deepEqual(info.complexObjects.pivotTables, ['xl/pivotTables/pivotTable1.xml']);
  assert.ok(info.limitations.length >= 2);

  await assert.rejects(
    updateSpreadsheet(project, {
      sourcePath: '复杂图表.xlsx',
      outputPath: '复杂图表-更新.xlsx',
      plan: { cellUpdates: [{ sheet: '明细', cell: 'B3', value: 100 }] },
    }, context),
    { code: 40901 },
  );
  assert.equal(existsSync(join(project, '复杂图表-更新.xlsx')), false, '检测到复杂部件会丢失时不得写入文件');
});
