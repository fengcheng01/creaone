import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../electron/dist/src/storage/db.js';
import { artifactPage } from '../electron/dist/src/storage/artifact-blocks.js';
import { largeEvent } from '../electron/dist/src/storage/artifact-bytes.js';
import { indexLogs } from '../electron/dist/src/storage/log-search.js';
import { formatToolText } from '../electron/dist/common/tool-text.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-reader-'));
const primary = new Store(home);
let db;
try {
  db = new Store(home, true);
  assert.equal(db.incrementalReader, process.platform === 'darwin' || process.platform === 'win32');
  assert.throws(() => db.db.loadExtension(join(home, 'no-extension')), /disabled|allow|authorized/i);
  const create = () => primary.createSession({ workspaceId: 'personal' }).id;
  const session = create();
  const n = 512 * 1024;
  const text = 'a'.repeat(n - Buffer.byteLength('{"output":{"stdout":"') - 2) + '🌱\n' +
    'x'.repeat(n - 6) + '"\\\u0001' + '表格🧭\r\n'.repeat(120000);
  const output = { stdout: text, meta: { tail: '完成' } };
  const event = primary.append(session, 'tool', 'tool_result', { output });
  const raw = JSON.stringify({ output });
  const reader = largeEvent(db, session, event, 'tool_result', 0);
  try {
    assert.equal(reader.data.toString('utf8', n - 2, n + 2), '🌱');
    assert.ok(reader.data.toString() === raw);
    assert.equal(reader.data.toString('utf8', 0, 4), raw.slice(0, 4));
    assert.equal(reader.data.toString('utf8', n - 2, n + 2), '🌱');
  } finally { reader.close(); }
  const page = (i, check) => artifactPage(db, session, 'output', event, new URLSearchParams({ page: String(i) }), check);
  let checks = 0;
  assert.throws(() => page(0, () => {
    if (++checks === 5) throw new Error('cancel');
  }), /cancel/);
  assert.equal(db.get('SELECT count(*) n FROM artifact_blocks').n, 0);
  primary.db.exec('VACUUM');
  const snippets = [];
  const last = artifactPage(db, session, 'output', event, new URLSearchParams('page=last'), undefined,
    part => snippets.push(part.text));
  assert.equal(snippets.length, 1);
  assert.ok(formatToolText(output).endsWith(snippets[0]));
  assert.equal(db.get('SELECT count(*) n FROM artifact_blocks').n, 0);
  const first = page(0);
  assert.deepEqual(last, page(first.pages - 1));
  const parts = Array.from({ length: first.pages }, (_, i) => page(i).text);
  assert.ok(parts.join('') === formatToolText(output));
  if (db.incrementalReader) {
    const read = db.db.prepare('SELECT creaone_chunk(0,rowid,?,?) AS part FROM events WHERE id=?');
    const prefix = Buffer.from(raw);
    for (const offset of [0, n - 2, n, prefix.length - 7]) {
      const part = read.get(offset, 64, event).part;
      assert.deepEqual(Buffer.from(part), prefix.subarray(offset, offset + 64));
    }
    assert.equal(db.get("SELECT creaone_find('xyzabc',4,3,'abc') AS pos").pos, 1);
    assert.equal(db.get("SELECT creaone_find('xyzabc',4,3,'xyz') AS pos").pos, 0);
    assert.throws(() => db.get('SELECT creaone_chunk(0,1,0,?)', n + 1), /Invalid artifact range/);
  }

  // 位图全部置为命中，强制核对偏移变化、正文外同词及大小写回退。
  const ids = [];
  for (const [i, pos] of [900, 901, 95000, 4000, 8000, 14000, 70000].entries()) {
    const id = create();
    const token = i === 1 ? 'different' : i === 5 ? 'PrObE🌱' : 'probe🌱';
    const body = ('序' + i + 'a'.repeat(pos) + token).padEnd(120000, String(i));
    primary.append(id, 'tool', 'tool_result', { debug: 'probe🌱', output: body });
    if (i !== 1) ids.push(id);
  }
  while (indexLogs(db)) { /* 完成旧库回填 */ }
  const { size } = db.get('SELECT length(signature) size FROM log_search LIMIT 1');
  db.run('UPDATE log_search SET signature=?', Buffer.alloc(size, 255));
  assert.deepEqual(db.sessions('personal', 'PROBE🌱').map(item => item.id).sort(), ids.sort());
  assert.deepEqual(db.sessions('personal', 'different').length, 1);
  console.log('分块读取和日志检索验证通过', process.platform, process.arch);
} finally {
  db?.close();
  primary.close();
  rmSync(home, { recursive: true, force: true });
}
