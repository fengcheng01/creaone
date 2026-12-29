import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { listenLoopback } from '../../src/platform/loopback.ts';

export const fakeMagpieModels = [
  { id: 'group/test', magpie_label: '测试路由 Routing Group', owned_by: 'magpie', context_window: 524288 },
  { id: 'auto/test', display_name: '自动路由', context_length: 256000 },
  { id: 'channel/model', display_name: '渠道模型', owned_by: 'channel' },
  { id: 'custom-routing', magpie_label: 'Custom Routing Group' },
];

export const fakeSummary = '已完成任务：验证项目写入。\n关键代码与文件：demo.txt。\n待办与约束：修改前需审批。';

export async function startFakeModel({ summarize = () => fakeSummary, respond } = {}) {
  const contexts = [];
  let emptyReplies = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      if (req.headers.authorization === 'Bearer magpie') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: fakeMagpieModels }));
      } else if (req.headers.authorization === 'Bearer smoke-secret') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'primary', display_name: '主模型', owned_by: 'local', max_input_tokens: 96000 },
          { id: 'utility' }] }));
      } else res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/anthropic/models')) {
      if (req.headers['x-api-key'] !== 'anthropic-secret' || req.headers['anthropic-version'] !== '2023-06-01') {
        res.writeHead(401).end();
        return;
      }
      const next = req.url.includes('after_id=claude-one');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: next ? 'claude-two' : 'claude-one', display_name: '测试模型' }],
        has_more: !next, last_id: next ? 'claude-two' : 'claude-one' }));
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(404).end();
      return;
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(401).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const expected = body.model.startsWith('group/') ? 'Bearer magpie' : 'Bearer smoke-secret';
    if (req.headers.authorization !== expected) {
      res.writeHead(401).end();
      return;
    }
    contexts.push(body);
    const base = { id: 'fake-completion', created: 1, model: body.model };
    if (!body.stream) {
      const compact = body.messages.some(message => message.role === 'system' && message.content.includes('结构化摘要'));
      const content = compact ? await summarize(body) : body.model === 'utility' ? '工作区冒烟验证' : 'pong';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ...base, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const write = (delta, finish_reason = null, usage) => res.write('data: ' + JSON.stringify({
      ...base, object: 'chat.completion.chunk', choices: delta ? [{ index: 0, delta, finish_reason }] : [], usage,
    }) + '\n\n');
    write({ role: 'assistant' });
    const task = body.messages.filter(message => message.role === 'user' &&
      !(typeof message.content === 'string' && (
        message.content.startsWith('上一轮模型未返回可见内容') ||
        message.content.startsWith('[执行效率提示]')
      ))).at(-1)?.content;
    const toolCount = body.messages.filter(message => message.role === 'tool').length;
    const handled = await respond?.({ body, task, toolCount, write, res });
    if (handled === 'hold' || res.destroyed) return;
    if (typeof task === 'string' && task.includes('主动停止')) return;
    if (handled) {
      // 自定义用例已输出文本或工具调用，继续发送用量与结束帧。
    } else if (body.tools?.length === 1 && body.tools[0].function.name === 'creaone_ping') {
      // 模型验真的固定请求：先回一次 creaone_ping 调用，收到工具结果后回 pong。
      if (toolCount) write({ content: 'pong' }, 'stop');
      else writeToolCalls(write, ['creaone_ping', { ok: true }]);
    } else if (typeof task === 'string' && task.includes('发布办公预览')) {
      if (toolCount) write({ content: '办公预览已发布' }, 'stop');
      else {
        writeToolCalls(write,
          ['emit_table_preview', { title: '支出汇总', columns: ['类别', '金额'], rows: [{ 类别: '差旅', 金额: 300 }],
            chart: { type: 'bar', labelKey: '类别', valueKey: '金额' } }],
          ['emit_review_checklist', { title: '报销复核', summary: '需要核对票据', items: [{ id: 'test', level: '测试', text: '核对金额', done: false }] }],
        );
      }
    } else if (typeof task === 'string' && task.includes('调用模拟 MCP')) {
      if (!toolCount) {
        const name = body.tools?.find(tool => tool.function.name.startsWith('mcp__'))?.function.name;
        if (!name) {
          write({ content: '没有可用的模拟工具' }, 'stop');
        } else {
          write({ tool_calls: [{ index: 0, id: 'call-mcp', type: 'function',
            function: { name, arguments: JSON.stringify({ text: task }) } }] });
          write({}, 'tool_calls');
        }
      } else write({ content: '已处理 MCP 结果' }, 'stop');
    } else if (typeof task === 'string' && task.includes('鉴别技能')) {
      write({ content: '已检查技能上下文' }, 'stop');
    } else if (typeof task === 'string' && task.includes('空响应')) {
      if (++emptyReplies === 3) write({ content: '空响应重试成功' });
      write({}, 'stop');
    } else if (toolCount < 2) {
      const [name, args] = toolCount === 0
        ? ['write_file', { path: 'demo.txt', content: '冒烟检索标记\n' }]
        : ['run_shell', { command: `node -e "process.stdout.write(require('node:fs').readFileSync('demo.txt', 'utf8'))"` }];
      write({ tool_calls: [{ index: 0, id: 'call-' + toolCount, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] });
      write({}, 'tool_calls');
    } else {
      write({ content: '已验证项目写入与审批。' });
      await setTimeout(320);
      write({ content: '结果已记录。' });
      write({}, 'stop');
    }
    const usage = { prompt_tokens: 1280, completion_tokens: 24, total_tokens: 1304 };
    if (typeof task === 'string' && task.includes('鉴别技能')) usage.prompt_cache_hit_tokens = 960;
    else usage.prompt_tokens_details = { cached_tokens: 960 };
    write(null, null, usage);
    res.end('data: [DONE]\n\n');
  });
  await listenLoopback(server);
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    contexts,
    async close() {
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}

export function writeToolCalls(write, ...inputs) {
  write({ tool_calls: inputs.map(([name, args], index) => ({
    index, id: 'fake-tool-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) });
  write({}, 'tool_calls');
}
