import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createTaskOutputWriter,
  readTaskOutput,
  readTaskOutputSlice,
  removeSessionTaskOutputs,
} from '../src/storage/task-output-store.ts';
import { ApiError } from '../src/shared/errors.ts';

const sha256 = buf => createHash('sha256').update(buf).digest('hex');

test('第六轮 P2-1：转落盘前、跨 64,000 阈值与转落盘后三处拆分 emoji 代理对均逐字节完整无损', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-task-output-surrogate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionId = 'session-surrogate';
  const rocket = '🚀';
  const high = rocket[0];
  const low = rocket[1];
  assert.equal(rocket.length, 2);

  const cases = [
    {
      name: '转落盘前',
      taskId: 'before-threshold',
      parts: ['前'.repeat(100), high, low, '中', 'A'.repeat(65_000), '尾'],
    },
    {
      name: '跨 64,000 阈值',
      taskId: 'across-threshold',
      parts: ['A'.repeat(64_000), high, low, '尾'],
    },
    {
      name: '转落盘后',
      taskId: 'after-threshold',
      parts: ['B'.repeat(70_000), high, low, '端🎉'],
    },
  ];

  for (const item of cases) {
    const expectedText = item.parts.join('');
    const expectedBytes = Buffer.from(expectedText, 'utf8');
    const expectedDigest = sha256(expectedBytes);

    const writer = createTaskOutputWriter(home, sessionId, item.taskId);
    for (const part of item.parts) writer.append(part);
    const finalized = writer.finalize();

    assert.equal(finalized.persisted, true, `${item.name} 应落盘`);
    assert.equal(finalized.outputRef.totalChars, expectedText.length, `${item.name} totalChars 必须一致`);
    assert.equal(finalized.outputRef.totalBytes, expectedBytes.length, `${item.name} totalBytes 必须一致`);
    assert.equal(finalized.outputRef.digest, expectedDigest, `${item.name} digest 必须一致`);

    const diskBytes = readFileSync(finalized.outputRef.path);
    assert.equal(Buffer.compare(diskBytes, expectedBytes), 0, `${item.name} 落盘原始字节必须与一次性编码完全一致`);

    const readBack = readTaskOutput(home, sessionId, item.taskId, '预览', finalized.outputRef);
    assert.equal(readBack, expectedText, `${item.name} 回读文本必须完整一致`);
    assert.ok(!readBack.includes('\uFFFD'), `${item.name} 不得包含 U+FFFD 替换字符`);

    // 验证跨阈值用例的精确字节数（64,000 ASCII + 4 字节 🚀 + 3 字节「尾」= 64,007）。
    if (item.taskId === 'across-threshold') {
      assert.equal(finalized.outputRef.totalBytes, 64_007);
    }
  }
});

test('第六轮 P2-2：内联与落盘分片偏移语义统一，连续拼接一致且覆盖空/末尾/越界/中文/emoji/跨块', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-task-output-slice-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionId = 'session-slice';

  // 1) 内联结果：hello offset=1 length=3 -> ell，以及边界值
  assert.equal(readTaskOutputSlice(home, sessionId, 'inline-1', 1, 3, 'hello'), 'ell');
  assert.equal(readTaskOutputSlice(home, sessionId, 'inline-1', -2, 2.9, 'hello'), 'he');
  assert.equal(readTaskOutputSlice(home, sessionId, 'inline-1', 5, 10, 'hello'), '');
  assert.equal(readTaskOutputSlice(home, sessionId, 'inline-1', 100, 5, 'hello'), '');
  assert.equal(readTaskOutputSlice(home, sessionId, 'inline-1', 0, 0, 'hello'), '');
  assert.equal(readTaskOutputSlice(home, sessionId, 'inline-empty', 0, 10, ''), '');

  // 2) 落盘结果：混排 ASCII、中文与跨块边界 emoji
  const taskId = 'chunked-mixed';
  const writer = createTaskOutputWriter(home, sessionId, taskId, {
    inlineLimitChars: 32,
    chunkTargetChars: 17,
  });
  const source = '开头ABC🚀中文测试🎉' + '甲🚀乙丙丁戊己庚辛'.repeat(8) + '结尾🌟';
  for (let i = 0; i < source.length; i += 5) {
    writer.append(source.slice(i, i + 5));
  }
  const finalized = writer.finalize();
  assert.equal(finalized.persisted, true);

  // 顺序分页拼接必须与完整正文逐 UTF-16 码元完全一致
  const pageSize = 11;
  const stitched = [];
  for (let offset = 0; offset < source.length; offset += pageSize) {
    stitched.push(readTaskOutputSlice(home, sessionId, taskId, offset, pageSize, '预览', finalized.outputRef));
  }
  assert.equal(stitched.join(''), source);

  // 边界值校验
  assert.equal(readTaskOutputSlice(home, sessionId, taskId, source.length - 2, 10, '预览', finalized.outputRef), '🌟');
  assert.equal(readTaskOutputSlice(home, sessionId, taskId, source.length, 5, '预览', finalized.outputRef), '');
  assert.equal(readTaskOutputSlice(home, sessionId, taskId, source.length + 99, 5, '预览', finalized.outputRef), '');
  assert.equal(readTaskOutputSlice(home, sessionId, taskId, 0, 0, '预览', finalized.outputRef), '');
});

test('第六轮 P2-2：1MB 文件连续 10 页短分片读取不触发全文 readFileSync 且事件循环及时响应', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-task-output-paged-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionId = 'session-paged';
  const taskId = 'one-mb';

  const writer = createTaskOutputWriter(home, sessionId, taskId);
  const chunk = '0123456789'.repeat(1_000);
  for (let i = 0; i < 100; i++) writer.append(chunk);
  const finalized = writer.finalize();
  assert.equal(finalized.persisted, true);
  assert.equal(finalized.outputRef.totalBytes, 1_000_000);

  const metaPath = join(home, 'task-outputs', sessionId, `${taskId}.meta.json`);
  const probeScript = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const home = process.env.PROBE_HOME;
    const sessionId = process.env.PROBE_SESSION;
    const taskId = process.env.PROBE_TASK;
    const txtPath = process.env.PROBE_TXT;
    const ref = JSON.parse(process.env.PROBE_REF);
    const origReadFileSync = fs.readFileSync.bind(fs);
    const origReadSync = fs.readSync.bind(fs);
    let txtReadFileSyncCalls = 0;
    let txtReadFileSyncBytes = 0;
    let totalReadSyncBytes = 0;
    fs.readFileSync = function (p, ...args) {
      const res = origReadFileSync(p, ...args);
      if (String(p) === txtPath) {
        txtReadFileSyncCalls += 1;
        txtReadFileSyncBytes += Buffer.isBuffer(res) ? res.length : Buffer.byteLength(res, 'utf8');
      }
      return res;
    };
    fs.readSync = function (...args) {
      const n = origReadSync(...args);
      totalReadSyncBytes += n;
      return n;
    };
    syncBuiltinESMExports();
    const { readTaskOutputSlice } = await import('./src/storage/task-output-store.ts');
    const pages = [];
    let timersFired = 0;
    for (let i = 0; i < 10; i++) {
      pages.push(readTaskOutputSlice(home, sessionId, taskId, i * 100_000, 100, '预览', ref));
      await new Promise(resolve => setTimeout(() => { timersFired += 1; resolve(); }, 0));
    }
    console.log(JSON.stringify({
      txtReadFileSyncCalls,
      txtReadFileSyncBytes,
      totalReadSyncBytes,
      returnedChars: pages.join('').length,
      timersFired,
      metaExists: fs.existsSync(${JSON.stringify(metaPath)}),
    }));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PROBE_HOME: home,
      PROBE_SESSION: sessionId,
      PROBE_TASK: taskId,
      PROBE_TXT: finalized.outputRef.path,
      PROBE_REF: JSON.stringify(finalized.outputRef),
    },
    encoding: 'utf8',
  });
  const stats = JSON.parse(stdout.trim());
  assert.equal(stats.returnedChars, 1_000);
  assert.equal(stats.timersFired, 10);
  assert.equal(stats.txtReadFileSyncCalls, 0, '短分片读取严禁调用 readFileSync 加载正文全文');
  assert.equal(stats.txtReadFileSyncBytes, 0);
  assert.ok(stats.totalReadSyncBytes > 0 && stats.totalReadSyncBytes < 350_000,
    `10 页短分片读取字节应远小于 10,000,000，实际为 ${stats.totalReadSyncBytes}`);
});

test('第六轮 P1-2：携带持久 outputRef 时元数据缺失、无效 JSON 或正文损坏均严禁回退预览', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-task-output-strict-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionId = 'session-strict';
  const taskId = 'persisted-task';
  const writer = createTaskOutputWriter(home, sessionId, taskId);
  writer.append('A'.repeat(65_000) + '核心标记');
  const finalized = writer.finalize();
  assert.equal(finalized.persisted, true);

  const metaPath = join(home, 'task-outputs', sessionId, `${taskId}.meta.json`);
  const validMeta = readFileSync(metaPath, 'utf8');
  const validTxt = readFileSync(finalized.outputRef.path);

  // 1) 正文单字节损坏
  const brokenTxt = Buffer.from(validTxt);
  brokenTxt[10] = brokenTxt[10] ^ 0x01;
  writeFileSync(finalized.outputRef.path, brokenTxt);
  assert.throws(() => readTaskOutput(home, sessionId, taskId, '8KB预览', finalized.outputRef), ApiError);
  assert.throws(() => readTaskOutputSlice(home, sessionId, taskId, 0, 100, '8KB预览', finalized.outputRef), ApiError);
  writeFileSync(finalized.outputRef.path, validTxt);

  // 2) 元数据无效 JSON
  writeFileSync(metaPath, '{broken-json', 'utf8');
  assert.throws(() => readTaskOutput(home, sessionId, taskId, '8KB预览', finalized.outputRef), /元数据已损坏/u);
  assert.throws(() => readTaskOutputSlice(home, sessionId, taskId, 0, 100, '8KB预览', finalized.outputRef), /元数据已损坏/u);

  // 3) 元数据缺失
  unlinkSync(metaPath);
  assert.throws(() => readTaskOutput(home, sessionId, taskId, '8KB预览', finalized.outputRef), /元数据已缺失/u);
  assert.throws(() => readTaskOutputSlice(home, sessionId, taskId, 0, 100, '8KB预览', finalized.outputRef), /元数据已缺失/u);

  // 4) 即使 expectedRef 为空，只要元数据文件存在但损坏也必须报错
  writeFileSync(metaPath, '{broken-json', 'utf8');
  assert.throws(() => readTaskOutput(home, sessionId, taskId, '8KB预览', null), /元数据已损坏/u);

  // 5) 真实内联任务（无 expectedRef 且无元数据文件）仍正常读取
  unlinkSync(metaPath);
  assert.equal(readTaskOutput(home, sessionId, taskId, '旧版内联正文', null), '旧版内联正文');
  assert.equal(readTaskOutputSlice(home, sessionId, taskId, 2, 2, '旧版内联正文', null), '内联');

  // 6) 恢复后可重新完整读取与清理
  writeFileSync(metaPath, validMeta, 'utf8');
  assert.equal(readTaskOutput(home, sessionId, taskId, '8KB预览', finalized.outputRef).endsWith('核心标记'), true);
  const cleanup = removeSessionTaskOutputs(home, sessionId);
  assert.equal(cleanup.removed, true);
  assert.equal(existsSync(metaPath), false);
});
