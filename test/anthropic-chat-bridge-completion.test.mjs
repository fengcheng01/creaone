import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  anthropicSseFromChatResponse,
  chatCompletionToAnthropic,
} from '../src/runtime/anthropic-chat-bridge.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';

function chatStream(...payloads) {
  const body = payloads.map(payload => typeof payload === 'string'
    ? `data: ${payload}`
    : `data: ${JSON.stringify(payload)}`).join('\n\n') + '\n\n';
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

async function translatedFrames(response) {
  const frames = [];
  for await (const frame of anthropicSseFromChatResponse(
    response,
    'bridge-model',
    new AbortController().signal,
    64 * 1024,
  )) {
    frames.push(frame);
  }
  return frames.join('');
}

test('Chat 协议桥接拒绝没有正文或完整工具调用的完成响应', async () => {
  for (const message of [
    { role: 'assistant', content: '   ' },
    { role: 'assistant', reasoning_content: '只有思考内容' },
  ]) {
    assert.throws(() => chatCompletionToAnthropic({
      choices: [{ message, finish_reason: 'stop' }],
    }, 'bridge-model'), /空回复/u);
  }

  const frames = [];
  await assert.rejects(async () => {
    for await (const frame of anthropicSseFromChatResponse(
      chatStream('[DONE]'),
      'bridge-model',
      new AbortController().signal,
      64 * 1024,
    )) {
      frames.push(frame);
    }
  }, /空回复/u);
  assert.equal(frames.some(frame => frame.includes('event: message_stop')), false);

  assert.match(await translatedFrames(chatStream(
    { choices: [{ delta: { content: '正常回复' }, finish_reason: 'stop' }] },
    '[DONE]',
  )), /"stop_reason":"end_turn"/u);
  assert.match(await translatedFrames(chatStream(
    { choices: [{ delta: { content: '达到长度上限的正文' }, finish_reason: 'length' }] },
    '[DONE]',
  )), /"stop_reason":"max_tokens"/u);
});

test('Chat 协议桥接把 content_filter 作为失败，不发布半截正文的成功结束帧', async () => {
  assert.throws(() => chatCompletionToAnthropic({
    choices: [{
      message: { role: 'assistant', content: '半截正文' },
      finish_reason: 'content_filter',
    }],
  }, 'bridge-model'), /内容过滤/u);

  const frames = [];
  await assert.rejects(async () => {
    for await (const frame of anthropicSseFromChatResponse(
      chatStream(
        { choices: [{ delta: { content: '半截正文' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'content_filter' }] },
        '[DONE]',
      ),
      'bridge-model',
      new AbortController().signal,
      64 * 1024,
    )) {
      frames.push(frame);
    }
  }, /内容过滤/u);
  assert.equal(frames.some(frame => frame.includes('半截正文')), true);
  assert.equal(frames.some(frame => frame.includes('event: message_stop')), false);
});

test('Chat 协议桥接只有在工具参数完整时才结束工具调用', async () => {
  const complete = await translatedFrames(chatStream(
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":' },
          }],
        },
        finish_reason: null,
      }],
    },
    {
      choices: [{
        delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] },
        finish_reason: 'tool_calls',
      }],
    },
    '[DONE]',
  ));
  assert.match(complete, /"stop_reason":"tool_use"/u);
  assert.match(complete, /event: message_stop/u);

  await assert.rejects(translatedFrames(chatStream(
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call-2',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    },
    '[DONE]',
  )), /工具参数不是合法 JSON 对象/u);
});

test('Chat 协议桥接拒绝声称工具调用却没有工具块的响应，并转换旧式 function_call', async () => {
  assert.throws(() => chatCompletionToAnthropic({
    choices: [{
      message: { role: 'assistant', content: '准备读取' },
      finish_reason: 'tool_calls',
    }],
  }, 'bridge-model'), /未返回完整工具调用/u);

  const frames = [];
  await assert.rejects(async () => {
    for await (const frame of anthropicSseFromChatResponse(
      chatStream(
        { choices: [{ delta: { content: '准备读取' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        '[DONE]',
      ),
      'bridge-model',
      new AbortController().signal,
      64 * 1024,
    )) {
      frames.push(frame);
    }
  }, /未返回完整工具调用/u);
  assert.equal(frames.some(frame => frame.includes('event: message_stop')), false);

  const nonStreaming = chatCompletionToAnthropic({
    choices: [{
      message: {
        role: 'assistant',
        content: '准备读取',
        function_call: { name: 'read_file', arguments: '{"path":"README.md"}' },
      },
      finish_reason: 'function_call',
    }],
  }, 'bridge-model');
  assert.equal(nonStreaming.stop_reason, 'tool_use');
  assert.deepEqual(
    nonStreaming.content.filter(block => block.type === 'tool_use').map(block => ({
      name: block.name,
      input: block.input,
    })),
    [{ name: 'read_file', input: { path: 'README.md' } }],
  );

  const streaming = await translatedFrames(chatStream(
    { choices: [{ delta: { function_call: { name: 'read_file' } }, finish_reason: null }] },
    { choices: [{ delta: { function_call: { arguments: '{"path":"README.md"}' } }, finish_reason: 'function_call' }] },
    '[DONE]',
  ));
  assert.match(streaming, /"type":"tool_use","id":"toolu_/u);
  assert.match(streaming, /"partial_json":"\{\\"path\\":\\"README.md\\"\}"/u);
  assert.match(streaming, /"stop_reason":"tool_use"/u);
  assert.match(streaming, /event: message_stop/u);
});

test('Chat 流式桥接显式拒绝非法工具参数类型，保留空对象和分片参数', async () => {
  for (const invalid of [42, false, []]) {
    for (const mode of ['tool_calls', 'function_call']) {
      const frames = [];
      const chunk = mode === 'tool_calls'
        ? {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call-invalid',
                  type: 'function',
                  function: { name: 'read_file', arguments: invalid },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          }
        : {
            choices: [{
              delta: {
                function_call: { name: 'read_file', arguments: invalid },
              },
              finish_reason: 'function_call',
            }],
          };
      await assert.rejects(async () => {
        for await (const frame of anthropicSseFromChatResponse(
          chatStream(chunk, '[DONE]'),
          'bridge-model',
          new AbortController().signal,
          64 * 1024,
        )) {
          frames.push(frame);
        }
      }, /工具参数格式无效/u);
      assert.equal(frames.some(frame => frame.includes('event: message_stop')), false);
    }
  }

  const emptyObject = await translatedFrames(chatStream(
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call-empty',
            type: 'function',
            function: { name: 'list_files', arguments: {} },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    },
    '[DONE]',
  ));
  assert.match(emptyObject, /"partial_json":"\{\}"/u);
  assert.match(emptyObject, /"stop_reason":"tool_use"/u);
  assert.match(emptyObject, /event: message_stop/u);
});

test('本机模型转发把空完成和内容过滤作为流式错误交给 Claude Code', async t => {
  const upstreamBodies = [
    'data: [DONE]\n\n',
    [
      `data: ${JSON.stringify({
        choices: [{ delta: { content: '半截正文' }, finish_reason: null }],
      })}`,
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'content_filter' }],
      })}`,
      'data: [DONE]',
      '',
    ].join('\n\n'),
  ];
  let requestIndex = 0;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(upstreamBodies[requestIndex++]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await new Promise(resolve => server.close(resolve));
  });
  const lease = relay.issue({
    connectionId: 'completion-check',
    revision: 'r1',
    protocol: 'anthropic-messages',
    upstreamProtocol: 'openai-chat-completions',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'secret',
    authMode: 'bearer',
    modelId: 'bridge-model',
  });
  const send = async () => {
    const response = await fetch(lease.baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'bridge-model',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: '继续' }],
      }),
    });
    assert.equal(response.status, 200);
    return response.text();
  };

  const empty = await send();
  assert.match(empty, /event: error/u);
  assert.match(empty, /空回复/u);
  assert.doesNotMatch(empty, /event: message_stop/u);

  const filtered = await send();
  assert.match(filtered, /event: error/u);
  assert.match(filtered, /内容过滤/u);
  assert.doesNotMatch(filtered, /event: message_stop/u);
});
