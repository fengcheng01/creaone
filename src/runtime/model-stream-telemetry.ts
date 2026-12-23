import type { AgentModelProtocol } from '../shared/contract.ts';
import { validTokens, type ModelMetricEvent } from './telemetry.ts';

type Emit = (event: ModelMetricEvent) => void;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function numeric(value: unknown): number | undefined {
  return validTokens(value) ? value : undefined;
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function outputDelta(protocol: AgentModelProtocol, frame: Record<string, unknown>): string {
  if (protocol === 'anthropic-messages') {
    if (frame.type !== 'content_block_delta') return '';
    const delta = object(frame.delta);
    if (delta.type === 'text_delta') return string(delta.text);
    if (delta.type === 'thinking_delta') return string(delta.thinking);
    if (delta.type === 'input_json_delta') return string(delta.partial_json);
    return '';
  }
  if (protocol === 'openai-chat-completions') {
    let output = '';
    const choices = Array.isArray(frame.choices) ? frame.choices : [];
    for (const value of choices) {
      const delta = object(object(value).delta);
      // 部分供应商会同时给出 reasoning_content 与 reasoning 两个别名；它们是同一段推理。
      output += string(delta.content) + (string(delta.reasoning_content) || string(delta.reasoning));
      const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      for (const call of toolCalls) output += string(object(object(call).function).arguments);
      output += string(object(delta.function_call).arguments);
    }
    return output;
  }
  if (frame.type === 'response.output_text.delta' ||
      frame.type === 'response.reasoning_summary_text.delta' ||
      frame.type === 'response.reasoning_text.delta' ||
      frame.type === 'response.reasoning.delta' ||
      frame.type === 'response.function_call_arguments.delta' ||
      frame.type === 'response.output_json.delta') {
    return string(frame.delta);
  }
  return '';
}

function usageOutputTokens(protocol: AgentModelProtocol, frame: Record<string, unknown>): number | undefined {
  if (protocol === 'anthropic-messages') {
    if (frame.type === 'message_delta') return numeric(object(frame.usage).output_tokens);
    if (frame.type === 'message_start') {
      return numeric(object(object(frame.message).usage).output_tokens);
    }
    return numeric(object(frame.usage).output_tokens);
  }
  if (protocol === 'openai-chat-completions') {
    const usage = object(frame.usage);
    return numeric(usage.completion_tokens) ?? numeric(usage.output_tokens);
  }
  const response = object(frame.response);
  const usage = object(response.usage ?? frame.usage);
  return numeric(usage.output_tokens) ?? numeric(usage.completion_tokens);
}

/**
 * 仅观察模型响应中的有效输出增量和最终用量。SSE 按块增量解析，
 * 不保留整段响应；同一响应中的角色标记、空包和心跳不会产生输出事件。
 */
export class ModelStreamTelemetry {
  private readonly decoder = new TextDecoder();
  private readonly requestId: string;
  private readonly protocol: AgentModelProtocol;
  private readonly emit: Emit;
  private buffer = '';
  private usage?: number;
  private sawSse = false;
  private finished = false;
  private failed = false;

  constructor(requestId: string, protocol: AgentModelProtocol, emit: Emit) {
    this.requestId = requestId;
    this.protocol = protocol;
    this.emit = emit;
  }

  private output(delta: string) {
    if (!delta) return;
    this.emit({ type: 'output', requestId: this.requestId, delta });
  }

  private observe(payload: Record<string, unknown>) {
    if (payload.type === 'error' || payload.type === 'response.failed') this.failed = true;
    const delta = outputDelta(this.protocol, payload);
    if (delta) this.output(delta);
    const usage = usageOutputTokens(this.protocol, payload);
    if (usage !== undefined) this.usage = usage;
  }

  private consume(frame: string) {
    const data = frame.split(/\r?\n/u)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') return;
    try {
      this.observe(object(JSON.parse(data)));
    } catch {
      // 非 JSON 的 SSE 注释或供应商私有帧不影响透明转发，也不能产生虚假统计。
    }
  }

  feed(chunk: Uint8Array | string) {
    if (this.finished) return;
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    if (!text) return;
    this.buffer += text;
    if (!this.sawSse && /(?:^|\r?\n)data:/u.test(this.buffer)) this.sawSse = true;
    let boundary = this.buffer.search(/\r?\n\r?\n/u);
    while (boundary >= 0) {
      const frame = this.buffer.slice(0, boundary);
      const separator = this.buffer.slice(boundary).match(/^\r?\n\r?\n/u)![0];
      this.buffer = this.buffer.slice(boundary + separator.length);
      this.consume(frame);
      boundary = this.buffer.search(/\r?\n\r?\n/u);
    }
  }

  end(outcome: 'complete' | 'cancelled' | 'error' = 'complete') {
    if (this.finished) return;
    this.finished = true;
    const tail = this.buffer + this.decoder.decode();
    this.buffer = '';
    if (tail.trim()) {
      if (this.sawSse || /(?:^|\r?\n)data:/u.test(tail)) this.consume(tail);
      else {
        try {
          const parsed = object(JSON.parse(tail));
          const usage = usageOutputTokens(this.protocol, parsed);
          if (usage !== undefined) this.usage = usage;
        } catch {
          // 非流式响应没有可用的数据帧时，不猜测 Token 或时间。
        }
      }
    }
    if (this.usage !== undefined) {
      this.emit({ type: 'usage', requestId: this.requestId, outputTokens: this.usage });
    }
    this.emit({ type: 'finish', requestId: this.requestId, outcome: this.failed && outcome === 'complete' ? 'error' : outcome });
  }
}
