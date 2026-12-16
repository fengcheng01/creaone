import assert from 'node:assert/strict';
import test from 'node:test';
import { Document, Packer, Paragraph } from 'docx';
import { extractReadableAttachmentText } from '../src/runtime/agent-loop.ts';
import {
  sliceWorkflowAttachmentText,
  WorkflowAttachmentTextCache,
} from '../src/runtime/workflow-attachment-cache.ts';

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

test('编排附件缓存按摘要复用解析结果，并按 Unicode 字符稳定分页', async () => {
  let parsed = 0;
  const cache = new WorkflowAttachmentTextCache(2, 64);
  const load = async text => {
    parsed++;
    return { text, extractedTruncated: false };
  };
  const key = 'sha256-a\0' + Buffer.byteLength('A😀正文') + '\0需求.docx';
  const first = await cache.get(key, () => load('A😀正文'));
  const second = await cache.get(key, () => load('不应再次解析'));
  assert.equal(parsed, 1);
  assert.equal(second, first);
  assert.equal(first.totalLength, 4);
  assert.deepEqual(sliceWorkflowAttachmentText(first.text, 1, 2), { text: '😀正', end: 3 });

  await cache.get('sha256-b', () => load('B'));
  await cache.get('sha256-c', () => load('C'));
  await cache.get(key, () => load('重新解析'));
  assert.equal(parsed, 4, '条目达到上限后应淘汰最久未使用的解析结果');
});

test('编排附件缓存遵守字符上限并合并同一摘要的并发解析', async () => {
  const cache = new WorkflowAttachmentTextCache(4, 5);
  const release = Promise.withResolvers();
  let parsed = 0;
  const load = async text => {
    parsed++;
    await release.promise;
    return { text, extractedTruncated: false };
  };
  const same = [cache.get('sha256-a', () => load('123')), cache.get('sha256-a', () => load('123'))];
  release.resolve();
  await Promise.all(same);
  assert.equal(parsed, 1);
  await cache.get('sha256-b', () => load('456'));
  await cache.get('sha256-a', () => load('123'));
  assert.equal(parsed, 3, '总字符数超过上限时应淘汰旧条目');
});
