import {
  AlignmentType, Document, ExternalHyperlink, Footer, Header, HeadingLevel, ImageRun,
  Packer, PageBreak, Paragraph, Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx';
import ExcelJS from 'exceljs';
import { deflateSync } from 'node:zlib';
import { crc32 } from 'node:zlib';
import { exportPptxBytes } from '../../src/tools/pptx-tools.ts';

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** 生成纯合成无敏感数据的 RGB PNG 图片（指定宽高与颜色），供 DOCX 图片保真测试使用。 */
export function makeSyntheticPng(width, height, r, g, b) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = width * 3 + 1;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      raw[px] = (r + x * 3) % 256;
      raw[px + 1] = (g + y * 5) % 256;
      raw[px + 2] = b;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 构造脱敏合成中文测试 DOCX：
 * 覆盖多级标题、正文、7 张不同尺寸合成 PNG 图片（含超宽图）、2 个数据表、图题/表题题注、
 * 分页符、页眉页脚与超链接；支持 short / long 两种文档规模。
 */
export async function buildSyntheticDocx({ scale = 'normal' } = {}) {
  const imageSpecs = [
    { w: 680, h: 320, dispW: 720, dispH: 339, rgb: [40, 88, 140], caption: '图 1 季度处理趋势示意图' },
    { w: 400, h: 240, dispW: 400, dispH: 240, rgb: [52, 120, 96], caption: '图 2 模块分布占比图' },
    { w: 800, h: 300, dispW: 760, dispH: 285, rgb: [160, 90, 50], caption: '图 3 跨区域吞吐对照图' },
    { w: 320, h: 240, dispW: 320, dispH: 240, rgb: [90, 70, 150], caption: '图 4 样本结构分布图' },
    { w: 640, h: 260, dispW: 690, dispH: 280, rgb: [120, 120, 45], caption: '图 5 周期耗时分布图' },
    { w: 480, h: 280, dispW: 480, dispH: 280, rgb: [45, 110, 130], caption: '图 6 资源利用率折线图' },
    { w: 560, h: 220, dispW: 700, dispH: 275, rgb: [130, 60, 90], caption: '图 7 验收结果汇总图' },
  ];

  const makeTable = (rows) => new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: rows.map((cells) => new TableRow({
      children: cells.map(text => new TableCell({
        children: [new Paragraph({ children: [new TextRun(String(text))] })],
      })),
    })),
  });

  const extraParagraphs = scale === 'long'
    ? Array.from({ length: 40 }, (_, i) => new Paragraph({
      text: `补充说明段落 ${i + 1}：本段为脱敏合成测试数据，用于验证长文档分页、结构摘要与批量样式修订性能。所有数字（如 ${100 + i}、${(i * 1.5).toFixed(1)}%）均应保持原文零改动。`,
    }))
    : [];

  const children = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.LEFT,
      children: [new TextRun('年度运行情况合成测试报告')],
    }),
    new Paragraph({
      children: [
        new TextRun('文档参考链接：'),
        new ExternalHyperlink({
          link: 'https://example.org/spec',
          children: [new TextRun({ text: '技术规范示例页', style: 'Hyperlink' })],
        }),
      ],
    }),
    new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('一、概述与核心指标')] }),
    new Paragraph({ text: '本报告为不含任何敏感信息的合成测试文档，用于验证 Word 文档保真排版工具对中文多级标题、正文、表格、题注、分页符、页眉页脚、超链接及 7 张图片的完整保留能力。' }),
    new Paragraph({ text: '' }),
    new Paragraph({ text: '' }),
    new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun('表 1 核心合成指标汇总表')] }),
    makeTable([
      ['指标名称', '一季度', '二季度', '同比变化'],
      ['处理总量', '1,240', '1,580', '27.4%'],
      ['一次通过率', '94.2%', '97.8%', '3.6%'],
      ['平均耗时（秒）', '18.5', '12.3', '-33.5%'],
    ]),
    new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun('1.1 分阶段观察')] }),
    ...extraParagraphs,
    new Paragraph({ children: [new PageBreak()] }),
    new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('二、图表展示与说明')] }),
  ];

  for (let i = 0; i < imageSpecs.length; i++) {
    const spec = imageSpecs[i];
    const png = makeSyntheticPng(spec.w, spec.h, spec.rgb[0], spec.rgb[1], spec.rgb[2]);
    if (i === 3) {
      children.push(new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun('2.1 中期对比附图')] }));
    }
    children.push(new Paragraph({
      children: [
        new ImageRun({
          type: 'png',
          data: png,
          transformation: { width: spec.dispW, height: spec.dispH },
        }),
      ],
    }));
    children.push(new Paragraph({ children: [new TextRun(spec.caption)] }));
  }

  children.push(new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('三、明细数据与结论')] }));
  children.push(new Paragraph({ children: [new TextRun('表 2 区域明细合成数据')] }));
  children.push(makeTable([
    ['区域', '样本数', '达标数', '备注'],
    ['华东', 320, 312, '正常'],
    ['华南', 280, 270, '待复核'],
    ['华北', 210, 205, '正常'],
  ]));
  children.push(new Paragraph({ heading: HeadingLevel.HEADING_3, children: [new TextRun('3.1 结论摘要')] }));
  children.push(new Paragraph({ text: '以上所有文字、数值、图片内容及对应关系均为测试基线，仅允许调整版式与尺寸，不允许改写。' }));

  const doc = new Document({
    title: '年度运行情况合成测试报告',
    sections: [{
      headers: {
        default: new Header({
          children: [new Paragraph({ children: [new TextRun('CreaOne 脱敏测试页眉')] })],
        }),
      },
      footers: {
        default: new Footer({
          children: [new Paragraph({ children: [new TextRun('内部合成测试文档 · 不含真实数据')] })],
        }),
      },
      children,
    }],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}

/** 构造合成测试 PPTX（封面、目录、正文、表格、结论共 5 页）。 */
export async function buildSyntheticPptx() {
  return exportPptxBytes({
    title: '季度复盘合成演示稿',
    author: 'CreaOne 测试',
    slides: [
      { kind: 'cover', title: '季度复盘合成演示稿', subtitle: '2026 Q4 · 脱敏测试材料' },
      { kind: 'agenda', title: '目录', bullets: ['核心指标概览', '重点工作对比', '明细汇总表', '下一步计划'] },
      { kind: 'two_column', title: '重点工作对比', leftTitle: '已完成项', leftBullets: ['流程规范落地', '自动化验收完善'], rightTitle: '待推进项', rightBullets: ['跨平台实机测试', '模板库扩充'] },
      { kind: 'table', title: '明细汇总表', table: { columns: ['模块', '基线', '当前', '状态'], rows: [['模块 A', 10, 14, '正常'], ['模块 B', 8, 9, '关注']] } },
      { kind: 'conclusion', title: '结论与建议', bullets: ['保持最小改动与可验证交付', '按真实渲染能力诚实标记验收状态'] },
    ],
  });
}

/** 构造含公式、合并单元格、数据校验与条件格式的合成测试 XLSX。 */
export async function buildSyntheticXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('销售汇总');
  ws.mergeCells('A1:C1');
  ws.getCell('A1').value = '合成季度汇总表';
  ws.getRow(2).values = ['项目', '数量', '金额'];
  ws.getRow(3).values = ['甲', 10, 120.5];
  ws.getRow(4).values = ['乙', 20, 240.0];
  ws.getRow(5).values = ['合计', { formula: 'SUM(B3:B4)', result: 30 }, { formula: 'SUM(C3:C4)', result: 360.5 }];
  ws.getCell('C3').numFmt = '#,##0.00';
  ws.getCell('C4').numFmt = '#,##0.00';
  ws.getCell('C5').numFmt = '#,##0.00';
  ws.dataValidations.add('B3:B4', { type: 'whole', operator: 'greaterThanOrEqual', formulae: [0] });
  ws.addConditionalFormatting({
    ref: 'C3:C4',
    rules: [{ type: 'cellIs', operator: 'greaterThan', formulae: [200], style: { font: { bold: true } } }],
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
