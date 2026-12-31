import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

/**
 * 计算任意文本或 JSON 对象的短摘要（绝不输出原始正文，供离线前缀稳定性诊断使用）。
 */
export function shortDigest(value) {
  const text = typeof value === 'string' ? value : stableJson(value);
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * 按键名递归排序后序列化 JSON，避免单纯键序差异干扰结构摘要对比。
 */
export function stableJson(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => stableJson(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',') + '}';
}

/**
 * 提取请求的结构化分段指纹（仅含分段名、字节长度、短摘要与工具名列表）。
 */
export function inspectOutboundSegments(protocol, body) {
  const segments = [];
  if (protocol === 'openai-chat-completions') {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    if (Array.isArray(body?.tools)) {
      const serialized = JSON.stringify(body.tools);
      segments.push({
        key: 'tools',
        role: 'tools',
        bytes: Buffer.byteLength(serialized, 'utf8'),
        digest: shortDigest(serialized),
        toolNames: body.tools.map(t => t?.function?.name ?? t?.name ?? '').filter(Boolean),
      });
    }
    messages.forEach((msg, index) => {
      const serialized = JSON.stringify(msg);
      segments.push({
        key: `messages[${index}]`,
        role: String(msg?.role ?? 'unknown'),
        bytes: Buffer.byteLength(serialized, 'utf8'),
        digest: shortDigest(serialized),
        hasSystemReminder: serialized.includes('system-reminder'),
        hasCacheControl: serialized.includes('cache_control'),
      });
    });
    return segments;
  }
  if (protocol === 'anthropic-messages') {
    if (body?.system !== undefined) {
      const serialized = JSON.stringify(body.system);
      const blockCount = Array.isArray(body.system) ? body.system.length : 1;
      segments.push({
        key: 'system',
        role: 'system',
        bytes: Buffer.byteLength(serialized, 'utf8'),
        digest: shortDigest(serialized),
        blockCount,
        hasCacheControl: serialized.includes('cache_control'),
      });
    }
    if (Array.isArray(body?.tools)) {
      const serialized = JSON.stringify(body.tools);
      segments.push({
        key: 'tools',
        role: 'tools',
        bytes: Buffer.byteLength(serialized, 'utf8'),
        digest: shortDigest(serialized),
        toolNames: body.tools.map(t => t?.name ?? '').filter(Boolean),
        hasCacheControl: serialized.includes('cache_control'),
      });
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    messages.forEach((msg, index) => {
      const serialized = JSON.stringify(msg);
      segments.push({
        key: `messages[${index}]`,
        role: String(msg?.role ?? 'unknown'),
        bytes: Buffer.byteLength(serialized, 'utf8'),
        digest: shortDigest(serialized),
        hasSystemReminder: serialized.includes('system-reminder'),
        hasCacheControl: serialized.includes('cache_control'),
      });
    });
    return segments;
  }
  // openai-responses
  if (body?.instructions !== undefined) {
    const serialized = JSON.stringify(body.instructions);
    segments.push({
      key: 'instructions',
      role: 'system',
      bytes: Buffer.byteLength(serialized, 'utf8'),
      digest: shortDigest(serialized),
    });
  }
  if (Array.isArray(body?.tools)) {
    const serialized = JSON.stringify(body.tools);
    segments.push({
      key: 'tools',
      role: 'tools',
      bytes: Buffer.byteLength(serialized, 'utf8'),
      digest: shortDigest(serialized),
      toolNames: body.tools.map(t => t?.name ?? '').filter(Boolean),
    });
  }
  const input = Array.isArray(body?.input) ? body.input : (body?.input ? [{ role: 'user', content: body.input }] : []);
  input.forEach((item, index) => {
    const serialized = JSON.stringify(item);
    segments.push({
      key: `input[${index}]`,
      role: String(item?.role ?? item?.type ?? 'unknown'),
      bytes: Buffer.byteLength(serialized, 'utf8'),
      digest: shortDigest(serialized),
    });
  });
  return segments;
}

/**
 * 对比相邻两次出站请求的分段，计算模拟前缀稳定率与首个变化位置。
 * 注意：这是模拟前缀比对指标，绝不代表真实上游 KV Cache 命中率。
 */
export function compareSimulatedPrefix(previousSegments, currentSegments) {
  const totalBytes = currentSegments.reduce((sum, seg) => sum + seg.bytes, 0);
  if (!previousSegments) {
    return {
      isFirstRequest: true,
      stablePrefixBytes: 0,
      totalBytes,
      simulatedPrefixRatio: null,
      firstDiffSegment: null,
    };
  }
  let stablePrefixBytes = 0;
  let firstDiffSegment = null;
  const minLen = Math.min(previousSegments.length, currentSegments.length);
  for (let i = 0; i < minLen; i++) {
    const prev = previousSegments[i];
    const curr = currentSegments[i];
    if (prev.key === curr.key && prev.role === curr.role && prev.digest === curr.digest) {
      stablePrefixBytes += curr.bytes;
    } else {
      firstDiffSegment = curr.key;
      break;
    }
  }
  if (firstDiffSegment === null && currentSegments.length > previousSegments.length) {
    firstDiffSegment = 'append_only';
  } else if (firstDiffSegment === null && currentSegments.length < previousSegments.length) {
    firstDiffSegment = 'truncated';
  }
  return {
    isFirstRequest: false,
    stablePrefixBytes,
    totalBytes,
    simulatedPrefixRatio: totalBytes > 0 ? Math.round((stablePrefixBytes / totalBytes) * 1000) / 10 : null,
    firstDiffSegment,
  };
}

/**
 * 启动本地回环模拟模型上游，同时支持：
 * - Anthropic Messages (/v1/messages, /v1/messages/count_tokens)
 * - OpenAI Chat Completions (/v1/chat/completions)
 * - OpenAI Responses (/v1/responses)
 *
 * 所有记录的指标均为模拟指标（simulatedPrefixMatch / mockUsage），与真实厂商计费及命中严格区分。
 */
export async function startMockModelUpstream(options = {}) {
  const requests = [];
  const prefixReports = [];
  const lastSegmentsByProtocol = new Map();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid json' } }));
      return;
    }

    const pathname = url.pathname;
    if (pathname.endsWith('/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: Math.max(1, Math.ceil(Buffer.byteLength(rawBody, 'utf8') / 4)) }));
      return;
    }

    const protocol = pathname.endsWith('/chat/completions')
      ? 'openai-chat-completions'
      : pathname.endsWith('/responses')
        ? 'openai-responses'
        : 'anthropic-messages';

    const segments = inspectOutboundSegments(protocol, body);
    const prefix = compareSimulatedPrefix(lastSegmentsByProtocol.get(protocol), segments);
    lastSegmentsByProtocol.set(protocol, segments);

    const record = {
      index: requests.length,
      at: new Date().toISOString(),
      protocol,
      path: pathname,
      headers: { ...req.headers },
      body,
      segments,
      simulatedPrefix: prefix,
    };
    requests.push(record);
    prefixReports.push({
      index: record.index,
      protocol,
      totalBytes: prefix.totalBytes,
      stablePrefixBytes: prefix.stablePrefixBytes,
      simulatedPrefixRatio: prefix.simulatedPrefixRatio,
      firstDiffSegment: prefix.firstDiffSegment,
      hasCacheControlInBody: rawBody.includes('cache_control'),
      systemCount: protocol === 'openai-chat-completions'
        ? (Array.isArray(body?.messages) ? body.messages.filter(m => m?.role === 'system').length : 0)
        : (body?.system !== undefined ? 1 : 0),
    });

    if (options.handler) {
      const handled = await options.handler(record, req, res);
      if (handled !== false) return;
    }

    // 默认回复：返回简洁文本及模拟 usage
    const usage = options.usageFor?.(record) ?? {
      inputTokens: Math.max(10, Math.ceil(Buffer.byteLength(rawBody, 'utf8') / 4)),
      cachedTokens: 0,
      outputTokens: 16,
    };
    const text = options.textFor?.(record) ?? `mock-reply-${record.index}`;

    if (protocol === 'openai-chat-completions') {
      const chatUsage = usage === null ? undefined : {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        total_tokens: usage.inputTokens + usage.outputTokens,
        ...(usage.cachedTokens !== undefined ? {
          prompt_tokens_details: { cached_tokens: usage.cachedTokens },
        } : {}),
      };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ id: `chatcmpl-${record.index}`, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: `chatcmpl-${record.index}`, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(chatUsage ? { usage: chatUsage } : {}) })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: `chatcmpl-${record.index}`,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          ...(chatUsage ? { usage: chatUsage } : {}),
        }));
      }
      return;
    }

    if (protocol === 'anthropic-messages') {
      const uncached = usage === null ? 0 : Math.max(0, usage.inputTokens - (usage.cachedTokens ?? 0) - (usage.cacheCreationTokens ?? 0));
      const anthUsage = usage === null ? undefined : {
        input_tokens: uncached,
        output_tokens: usage.outputTokens,
        ...(usage.cachedTokens !== undefined ? { cache_read_input_tokens: usage.cachedTokens } : {}),
        ...(usage.cacheCreationTokens !== undefined ? { cache_creation_input_tokens: usage.cacheCreationTokens } : {}),
      };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: `msg_${record.index}`, type: 'message', role: 'assistant', model: body.model,
            content: [], stop_reason: null, stop_sequence: null,
            usage: anthUsage ?? { input_tokens: 0, output_tokens: 0 },
          },
        })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          ...(anthUsage ? { usage: { output_tokens: anthUsage.output_tokens } } : {}),
        })}\n\n`);
        res.end(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: `msg_${record.index}`, type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
          ...(anthUsage ? { usage: anthUsage } : {}),
        }));
      }
      return;
    }

    // openai-responses
    const respUsage = usage === null ? undefined : {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      ...(usage.cachedTokens !== undefined ? { input_tokens_details: { cached_tokens: usage.cachedTokens } } : {}),
    };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: {
          id: `resp_${record.index}`, status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
          ...(respUsage ? { usage: respUsage } : {}),
        },
      })}\n\n`);
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `resp_${record.index}`, status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        ...(respUsage ? { usage: respUsage } : {}),
      }));
    }
  });

  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    prefixReports,
    reset() {
      requests.length = 0;
      prefixReports.length = 0;
      lastSegmentsByProtocol.clear();
    },
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
