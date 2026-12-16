import assert from "node:assert/strict";
import test from "node:test";
import { SseFrameParser } from "../src/utils/sseParser.ts";

test("SSE 增量解析支持跨网络块、多行 data、CRLF、注释与空 id", () => {
  const parser = new SseFrameParser();
  assert.deepEqual(parser.push(": keepalive\r\nevent: text_delta\r\nid: 7\r\n"), []);
  assert.deepEqual(parser.push("data: {\"delta\":\r\ndata: \"甲\"}\r\n\r\n"), [{
    event: "text_delta",
    id: "7",
    data: "{\"delta\":\n\"甲\"}"
  }]);
  assert.deepEqual(parser.push("event: heartbeat\nid:\ndata: {}\n\n"), [{
    event: "heartbeat",
    id: "",
    data: "{}"
  }]);
});

test("SSE 注释、空事件块和未结束帧不会提前派发", () => {
  const parser = new SseFrameParser();
  assert.deepEqual(parser.push(": comment\n\ndata: one\n"), []);
  assert.deepEqual(parser.push("\ndata: two"), [{
    event: "message",
    data: "one"
  }]);
  assert.deepEqual(parser.push("\n\n"), [{
    event: "message",
    data: "two"
  }]);
});
