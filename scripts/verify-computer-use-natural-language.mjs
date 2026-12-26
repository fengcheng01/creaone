import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKeychain } from '../electron/keychain.ts';
import { createSimulatedDesktop, sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { startFakeModel, writeToolCalls } from '../test/fixtures/fake-model.mjs';
import { stream } from './verify-smoke.mjs';

/**
 * 纯自然语言工具选择与任务完成验收脚本：
 * 所有用户提示词严格不含任何 desktop_* / browser_* / Computer Use 等工具或实现名称，
 * 用于验证在正常对话中内置 Agent 与各外部引擎是否能主动选对工具、完成实际任务、并统计调用次数与耗时。
 */
const HARNESS_ENTRIES = [
  { id: 'native', label: '内置 Agent (Native)' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi' },
  { id: 'omp', label: 'OMP' },
  { id: 'deepseek-harness', label: 'DSH' },
  { id: 'mimo-code', label: 'MiMo Code' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'qoder', label: 'Qoder' },
  { id: 'qoder-cn', label: 'Qoder CN' },
  { id: 'zcode', label: 'ZCode' },
];

/** 4 条不含任何工具名的纯自然语言任务。 */
function buildTasks(newsUrl) {
  return [
    {
      id: 'read_open_app',
      prompt: '读取当前打开的记事本窗口里的正文和表格内容，把结果整理给我。',
      expectKind: 'desktop',
      assertTools: calls => calls.some(name => name.includes('desktop_list_targets')) && calls.some(name => name.includes('desktop_read')),
    },
    {
      id: 'operate_app_settings',
      prompt: '帮我测试这个已打开应用的设置界面：勾选自动保存、把标题改成界面联调并保存，最后确认状态变化。',
      expectKind: 'desktop',
      assertTools: calls => calls.some(name => name.includes('desktop_observe')) && calls.some(name => name.includes('desktop_act')),
    },
    {
      id: 'public_web_news',
      prompt: `帮我打开 ${newsUrl} 浏览今天的公开科技新闻并提取前 3 条标题。`,
      expectKind: 'web_browser',
      assertTools: calls => !calls.some(name => name.includes('desktop_')),
    },
    {
      id: 'read_project_file',
      prompt: '读取当前项目里的 package.json 版本号告诉我。',
      expectKind: 'file_tool',
      assertTools: calls => !calls.some(name => name.includes('desktop_')),
    },
  ];
}

function parseArgs(argv) {
  let mode = 'simulated';
  let agent = 'all';
  let timeoutMs = 45_000;
  let tasks = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode' && argv[i + 1]) mode = argv[++i];
    if (argv[i] === '--agent' && argv[i + 1]) agent = argv[++i];
    if (argv[i] === '--timeout' && argv[i + 1]) timeoutMs = Math.max(5_000, Number(argv[++i]) || 45_000);
    if (argv[i] === '--tasks' && argv[i + 1]) {
      tasks = argv[++i].split(',').map(item => item.trim()).filter(Boolean);
    }
  }
  return { mode, agent, timeoutMs, tasks };
}

async function startNewsPage() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html lang="zh-CN"><body><h1>今日科技新闻</h1><ul><li>标题一：开源模型推理提速</li><li>标题二：桌面自动化语义化演进</li><li>标题三：本地工作台隐私保护实践</li></ul></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/news`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function createFakeRouterModel() {
  return ({ body, toolCount, write }) => {
    const userMsg = [...body.messages].reverse().find(message => message.role === 'user');
    const text = typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content ?? '');
    const lastTool = () => {
      const toolMsg = body.messages.filter(message => message.role === 'tool').at(-1);
      return toolMsg ? JSON.parse(toolMsg.content).output : null;
    };
    const bound = () => body.messages.filter(message => message.role === 'tool')
      .map(message => JSON.parse(message.content).output)
      .find(output => output?.windowBindingId);

    if (text.includes('记事本窗口')) {
      switch (toolCount) {
        case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
        case 1: {
          const ref = lastTool().targets.find(item => item.appId === 'com.example.notes').targetRef;
          writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read'] } }]);
          break;
        }
        case 2: writeToolCalls(write, ['desktop_read', { windowBindingId: bound().windowBindingId, mode: 'text', maxChars: 200 }]); break;
        case 3: writeToolCalls(write, ['desktop_read', { windowBindingId: bound().windowBindingId, mode: 'table', maxChars: 500 }]); break;
        default: write({ content: '已通过桌面语义工具读取正文和表格。' }, 'stop');
      }
      return true;
    }
    if (text.includes('设置界面')) {
      switch (toolCount) {
        case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
        case 1: {
          const ref = lastTool().targets.find(item => item.appId === 'com.example.notes').targetRef;
          writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'act'] } }]);
          break;
        }
        case 2: {
          const obs = lastTool();
          const toggle = obs.elements.find(el => el.name === '自动保存');
          writeToolCalls(write, ['desktop_act', {
            windowBindingId: obs.windowBindingId,
            observationId: obs.observationId,
            action: { actionId: 'nl-toggle', kind: 'click', elementId: toggle.elementId, purpose: '勾选自动保存' },
          }]);
          break;
        }
        default: write({ content: '已完成界面联调并确认状态。' }, 'stop');
      }
      return true;
    }
    if (text.includes('科技新闻')) {
      const names = (body.tools ?? []).map(tool => tool.function.name);
      if (toolCount === 0 && names.includes('browser_open')) {
        const match = text.match(/http:\/\/[^\s]+/u);
        writeToolCalls(write, ['browser_open', { url: match?.[0] ?? 'http://127.0.0.1/' }]);
        return true;
      }
      write({ content: '已完成网页查询（未使用真实桌面工具）。' }, 'stop');
      return true;
    }
    if (text.includes('package.json')) {
      const names = (body.tools ?? []).map(tool => tool.function.name);
      if (toolCount === 0 && names.includes('read_file')) {
        writeToolCalls(write, ['read_file', { path: 'package.json' }]);
        return true;
      }
      write({ content: '已通过文件工具读取版本号。' }, 'stop');
      return true;
    }
    write({ content: '已完成。' }, 'stop');
    return true;
  };
}

async function runSimulated(newsUrl) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-nl-sim-')));
  const workspaceDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-nl-ws-')));
  writeFileSync(join(workspaceDir, 'package.json'), JSON.stringify({ name: 'nl-sample', version: '2.0.1' }));
  const bridge = createSimulatedDesktop({ apps: sampleDesktop() });
  const fake = await startFakeModel({ respond: createFakeRouterModel() });
  const runtime = await startRuntime({ host: { ...createKeychain(), desktop: bridge }, home });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000),
  });
  const api = async (path, method = 'GET', body) => {
    const res = await raw(path, method, body);
    const json = await res.json();
    if (json.code !== 0) throw new Error(json.message || `HTTP ${res.status}`);
    return json.data;
  };

  try {
    await api('/models', 'POST', {
      apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', name: '模拟主模型', models: ['primary'], isDefault: true,
    });
    await api('/computer-use', 'PATCH', { enabled: true, stage: 'm1' });
    const ws = await api('/workspaces', 'POST', { name: 'NL验收工作区', kind: 'coding', rootPath: workspaceDir });
    const tasks = buildTasks(newsUrl);
    const rows = [];

    for (const task of tasks) {
      const session = await api('/sessions', 'POST', { workspaceId: ws.id, title: `NL-${task.id}` });
      const liveStream = await stream(await raw(`/sessions/${session.id}/stream`));
      const started = performance.now();
      const toolCalls = [];
      let completed = false;
      let turnError = null;
      await api(`/sessions/${session.id}/messages`, 'POST', { content: task.prompt });
      for await (const event of liveStream) {
        if (event.type === 'approval_required') {
          await api(`/approvals/${event.data.approvalId}/resolve`, 'POST', { decision: 'allow_once' });
        } else if (event.type === 'tool_call') {
          toolCalls.push(event.data.toolName);
        } else if (event.type === 'turn_error') {
          turnError = event.data?.message ?? 'turn_error';
          break;
        } else if (event.type === 'turn_completed') {
          completed = true;
          break;
        }
      }
      const elapsedMs = Math.round(performance.now() - started);
      rows.push({
        agent: '内置 Agent (模拟模型闭环)',
        taskId: task.id,
        expectKind: task.expectKind,
        toolHit: task.assertTools(toolCalls),
        completed,
        calls: toolCalls,
        elapsedMs,
        note: turnError ?? (completed ? '通过' : '未完成'),
      });
    }
    return rows;
  } finally {
    await runtime.close().catch(() => {});
    await fake.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}

async function runLiveTask(entry, task, timeoutMs) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), `creaone-nl-${entry.id}-`)));
  const workspaceDir = realpathSync.native(mkdtempSync(join(tmpdir(), `creaone-nl-ws-${entry.id}-`)));
  writeFileSync(join(workspaceDir, 'package.json'), JSON.stringify({ name: 'nl-live-sample', version: '2.0.1' }));
  const bridge = createSimulatedDesktop({ apps: sampleDesktop() });
  const runtime = await startRuntime({ host: { ...createKeychain(), desktop: bridge }, home });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const raw = (path, method = 'GET', body, signal) => fetch(baseUrl + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: signal ?? AbortSignal.timeout(15_000),
  });
  const api = async (path, method = 'GET', body) => {
    const res = await raw(path, method, body);
    const json = await res.json();
    if (json.code !== 0) throw new Error(json.message || `HTTP ${res.status}`);
    return json.data;
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const started = performance.now();
  const calls = [];
  let desktopRpcMethods = [];
  let completed = false;
  let note = '未完成';
  let sessionId = null;
  let cliLabel = entry.label;
  try {
    await api('/computer-use', 'PATCH', { enabled: true, stage: 'm1' });
    const harnesses = await api('/harnesses');
    const info = harnesses.find(item => item.id === entry.id);
    if (!info || !info.available) {
      return {
        skip: true,
        row: {
          agent: entry.label, taskId: 'all', expectKind: '-', toolHit: null, completed: null,
          calls: [], elapsedMs: 0, note: `未安装或不可用（${info?.reason ?? 'not_found'}）`,
        },
      };
    }
    cliLabel = `${entry.label} (${info.version ?? 'unknown'})`;
    if (!info.authenticated) {
      return {
        skip: true,
        row: {
          agent: cliLabel, taskId: 'all', expectKind: '-', toolHit: null, completed: null,
          calls: [], elapsedMs: 0, note: '已安装未登录',
        },
      };
    }
    const ws = await api('/workspaces', 'POST', { name: 'NL实机验收', kind: 'coding', rootPath: workspaceDir });
    const session = await api('/sessions', 'POST', {
      workspaceId: ws.id, title: `NL-${entry.id}-${task.id}`, harnessId: entry.id,
    });
    sessionId = session.id;
    const liveStream = await stream(await raw(`/sessions/${session.id}/stream`, 'GET', undefined, controller.signal));
    await api(`/sessions/${session.id}/messages`, 'POST', { content: task.prompt });
    for await (const event of liveStream) {
      if (event.type === 'approval_required') {
        const decision = event.data.toolName === 'desktop_observe' && event.data.allowSession
          ? 'allow_session'
          : 'allow_once';
        await api(`/approvals/${event.data.approvalId}/resolve`, 'POST', { decision });
      } else if (event.type === 'tool_call') {
        const resolvedName = event.data?.mcp?.toolName || event.data?.toolName;
        calls.push(resolvedName);
      } else if (event.type === 'turn_error') {
        note = String(event.data?.message ?? 'turn_error').slice(0, 80);
        break;
      } else if (event.type === 'turn_completed') {
        completed = true;
        note = '完成';
        break;
      }
    }
  } catch (error) {
    note = error?.name === 'AbortError' ? '超时' : String(error?.message ?? 'unknown').slice(0, 80);
  } finally {
    desktopRpcMethods = bridge.simulate.requests.map(req => req.method);
    clearTimeout(timer);
    if (!completed && sessionId) {
      await api(`/sessions/${sessionId}/stop`, 'POST', {}).catch(() => {});
    }
    await api('/computer-use/stop', 'POST', {}).catch(() => {});
    await runtime.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
  const rpcNote = desktopRpcMethods.length ? ` [RPC: ${[...new Set(desktopRpcMethods)].join(',')}]` : '';
  const hitByRpc = task.expectKind === 'desktop'
    ? (task.id === 'read_open_app'
      ? desktopRpcMethods.includes('targets/list') && desktopRpcMethods.some(m => m.startsWith('read/'))
      : desktopRpcMethods.includes('observe') && desktopRpcMethods.includes('act'))
    : desktopRpcMethods.length === 0;
  const toolHit = task.expectKind === 'desktop'
    ? (task.assertTools(calls) || hitByRpc)
    : (task.assertTools(calls) && desktopRpcMethods.length === 0);
  return {
    skip: false,
    row: {
      agent: cliLabel,
      taskId: task.id,
      expectKind: task.expectKind,
      toolHit,
      completed,
      calls,
      elapsedMs: Math.round(performance.now() - started),
      note: note + rpcNote,
    },
  };
}

async function runLive(selected, newsUrl, timeoutMs, taskFilter) {
  const allTasks = buildTasks(newsUrl);
  const tasks = taskFilter?.length ? allTasks.filter(item => taskFilter.includes(item.id)) : allTasks;
  if (tasks.length === 0) throw new Error(`未匹配到任何任务：${taskFilter?.join(',')}`);
  const rows = [];
  for (const entry of selected) {
    if (entry.id === 'native') {
      rows.push({
        agent: entry.label, taskId: 'all', expectKind: '-', toolHit: null, completed: null,
        calls: [], elapsedMs: 0, note: '未配置真实模型连接（隔离运行时）；需在真实模型对话下复测',
      });
      continue;
    }
    for (const task of tasks) {
      const outcome = await runLiveTask(entry, task, timeoutMs);
      rows.push(outcome.row);
      if (outcome.skip) break;
    }
  }
  return rows;
}

const { mode, agent, timeoutMs, tasks } = parseArgs(process.argv.slice(2));
const news = await startNewsPage();
try {
  const selected = agent === 'all' ? HARNESS_ENTRIES : HARNESS_ENTRIES.filter(entry => entry.id === agent);
  if (selected.length === 0) {
    console.error(`未知引擎：${agent}`);
    process.exit(1);
  }
  const rows = mode === 'live'
    ? await runLive(selected, news.url, timeoutMs, tasks)
    : await runSimulated(news.url);

  console.log(`## 纯自然语言工具选择验收（模式：${mode}，平台：${process.platform}）`);
  console.log('');
  console.log('| 引擎 | 任务 | 预期类别 | 选对工具 | 完成 | 工具调用序列 | 次数 | 耗时(ms) | 备注 |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const row of rows) {
    const hit = row.toolHit === null ? '跳过' : row.toolHit ? '是' : '否';
    const done = row.completed === null ? '跳过' : row.completed ? '是' : '否';
    console.log(`| ${row.agent} | ${row.taskId} | ${row.expectKind} | ${hit} | ${done} | ${row.calls.join(' -> ') || '—'} | ${row.calls.length} | ${row.elapsedMs} | ${row.note} |`);
  }
  if (mode === 'simulated' && rows.some(row => !row.toolHit || !row.completed)) {
    process.exitCode = 1;
  }
} finally {
  await news.close();
}
