import assert from 'node:assert/strict';
import test from 'node:test';
import { Document, Packer, Paragraph } from 'docx';
import { extractReadableAttachmentText } from '../src/runtime/agent-loop.ts';

test('按编号读取 Word 附件时提取正文，不再把压缩包当 UTF-8 返回乱码', async () => {
  const bytes = await Packer.toBuffer(new Document({
    sections: [{ children: [new Paragraph('唯一约束：必须使用 Java 8。')] }],
  }));
  const result = await extractReadableAttachmentText({
    bytes, name: '需求.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.match(result.text, /唯一约束：必须使用 Java 8/u);
  assert.doesNotMatch(result.text, /PK\u0003\u0004/u);
  assert.equal(result.extractedTruncated, false);
});

test('附件读取对不支持的二进制格式明确报错，不冒充文本返回', async () => {
  await assert.rejects(
    extractReadableAttachmentText({ bytes: Buffer.from([0, 1, 2, 3]), name: '资料.xlsx', mime: 'application/octet-stream' }),
    { code: 40001, message: /仅支持纯文本、\.docx 和 \.pdf/u },
  );
});
