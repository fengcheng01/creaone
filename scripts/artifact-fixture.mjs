// 复用长会话基准的隔离运行时和 Electron 窗口，避免触碰用户数据。
export function seedArtifacts(db, workspaceId) {
  const { id } = db.createSession({ workspaceId, title: '大型产物' });
  const turnId = 'artifact-turn';
  db.append(id, 'user', 'user_message', { turnId, content: '核对批量任务结果' });
  db.append(id, 'system', 'turn_started', { turnId, scene: 'coding', harnessId: 'creaone-native' });
  const diffText = Array.from({ length: 6000 }, (_, i) => '+export const item' + i + ' = "history";').join('\n');
  for (let i = 0; i < 30; i++) {
    const snapshot = { id: 'snap-' + i, filePath: 'batch-' + i + '.ts', additions: 6000, deletions: 0, isNew: true, diffText };
    db.run("INSERT INTO file_snapshots VALUES(?,?,?,?,1,'','test',NULL,NULL,6000,0,?,0,?,NULL)",
      snapshot.id, id, turnId, snapshot.filePath, diffText, new Date().toISOString());
    db.append(id, 'tool', 'snapshot_created', { turnId, snapshot });
  }
  for (let i = 0; i < 12; i++) {
    const scope = { turnId, callId: 'check-' + i, toolName: 'run_shell' };
    db.append(id, 'tool', 'tool_call', { ...scope, args: { command: 'npm test' }, riskLevel: 'L2' });
    db.append(id, 'tool', 'tool_result', { ...scope, ok: true, summary: '验证通过', output: {
      stdout: 'line completed\n'.repeat(9000) + 'end-of-log-' + i,
    } });
  }
  const columns = Array.from({ length: 36 }, (_, i) => '列' + i);
  const rows = Array.from({ length: 1000 }, (_, i) =>
    Object.fromEntries(columns.map((col, j) => [col, j === 0 ? i : 'cell-' + i + '-' + j])));
  const payload = { kind: 'table', title: '批量核对', columns, rows };
  db.append(id, 'tool', 'tool_call', { turnId, callId: 'preview', toolName: 'emit_table_preview', args: payload, riskLevel: 'L1' });
  db.append(id, 'tool', 'artifact_preview', { turnId, kind: 'table', payload });
  db.append(id, 'tool', 'tool_result', { turnId, callId: 'preview', toolName: 'emit_table_preview', ok: true,
    summary: '表格已生成', output: { kind: 'table', title: payload.title } });
  db.append(id, 'assistant', 'assistant_message', { turnId, content: '批量核对完毕' });
  db.append(id, 'system', 'turn_completed', { turnId, finishReason: 'stop' });
  db.createSession({ workspaceId, title: '对照会话' });
  return id;
}

export async function measureArtifacts() {
  const frame = () => new Promise(done => requestAnimationFrame(done));
  const wait = async test => {
    const start = performance.now();
    while (!test()) {
      if (performance.now() - start > 15000) throw new Error('找不到目标元素 ' + document.body.innerText.slice(0, 200));
      await frame();
    }
  };
  const click = async (el, test) => {
    const start = performance.now();
    el.click();
    await wait(test);
    await frame();
    await frame();
    return Math.round(performance.now() - start);
  };
  const title = () => [...document.querySelectorAll('.session-title')].find(el => el.textContent === '大型产物');
  const find = selector => document.querySelector(selector);
  await wait(() => title() && find('.session-item.active')?.textContent.includes('对照会话'));
  performance.clearResourceTimings();
  const openMs = await click(title(), () => find('.chat-scroll')?.textContent.includes('批量核对完毕'));
  const calls = performance.getEntriesByType('resource').map(r => new URL(r.name));
  for (const route of ['history', 'snapshots', 'tasks', 'checkpoints']) {
    if (!calls.some(url => url.pathname.endsWith('/' + route) && url.searchParams.get('view') === 'compact')) {
      throw new Error('工作台未使用紧凑接口 ' + route);
    }
  }
  find('[aria-label="切换工作面板"]').click();
  await wait(() => find('.diff-file-row'));
  const diffMs = await click(find('.diff-file-row'), () => find('.diff-line'));
  const lines = document.querySelectorAll('.diff-line').length;
  const table = [...document.querySelectorAll('.right-tabs button')].find(el => el.textContent.includes('表格'));
  const tableMs = await click(table, () => find('.data-table tbody td'));
  const cells = document.querySelectorAll('.data-table tbody td').length;
  return { openMs, diffMs, lines, tableMs, cells };
}

// 计时与回收后的堆测量结束后再操作，避免翻页影响基准。
export async function verifyArtifacts() {
  const find = selector => document.querySelector(selector);
  const wait = async test => {
    const start = performance.now();
    while (!test()) {
      if (performance.now() - start > 5000) throw new Error('产物内容验证失败 ' + test);
      await new Promise(done => requestAnimationFrame(done));
    }
  };
  const last = async () => {
    // 表格预览先显示首批单元格，页数计算完成后才有末页按钮。
    const target = '.artifact-pages [aria-label="末页"]:not(:disabled)';
    await wait(() => find(target));
    find(target).click();
  };
  await last();
  await wait(() => find('.data-table tbody')?.textContent.includes('cell-999-35'));
  find('.right-tabs button').click();
  await wait(() => find('.diff-line'));
  await last();
  await wait(() => find('.diff-code')?.textContent.includes('item5999'));
  find('[aria-label="切换工作面板"]').click();
  find('.trace-summary').click();
  await wait(() => find('.trace-step .trace-args-toggle'));
  const buttons = [...document.querySelectorAll('.trace-step .trace-args-toggle')];
  buttons.find(el => el.textContent.includes('输出')).click();
  await wait(() => find('.tool-detail .artifact-pages'));
  await last();
  await wait(() => find('.tool-detail .trace-args')?.textContent.includes('end-of-log-0'));
  const args = buttons.filter(el => el.textContent.includes('参数')).at(-1);
  args.click();
  await wait(() => args.closest('.trace-step-wrap')?.querySelector('.tool-detail .artifact-pages'));
  await last();
  await wait(() => find('.tool-detail .trace-args')?.textContent.includes('cell-999-35'));
}
