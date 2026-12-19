/**
 * 生产构建内容安全策略的单测：页面由 file:// 加载，策略既要拦住不该加载的东西，也不能误伤日常功能。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { contentSecurityPolicy, contentSecurityPolicyPlugin } from "../vite.config.ts";

function directives() {
  const map = new Map();
  for (const part of contentSecurityPolicy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/u);
    map.set(name, sources);
  }
  return map;
}

test("脚本只从自身加载，不允许内联脚本与 eval", () => {
  assert.deepEqual(directives().get("script-src"), ["'self'"]);
  assert.equal(directives().get("object-src").join(" "), "'none'");
  assert.equal(directives().get("base-uri").join(" "), "'self'");
  assert.equal(directives().get("form-action").join(" "), "'self'");
  assert.equal(directives().get("frame-src").join(" "), "'none'");
});

test("数据与图片附件经回环地址上的运行时加载，两个指令都要放行运行时", () => {
  for (const name of ["connect-src", "img-src"]) {
    assert.ok(directives().get(name).includes("http://127.0.0.1:*"), `${name} 应放行运行时地址`);
  }
  // 仅允许本地回环地址、附件预览与截图，阻断任意第三方 https: 外图防提示词注入静默外泄。
  assert.deepEqual(directives().get("img-src").filter(source => source !== "http://127.0.0.1:*"),
    ["'self'", "data:", "blob:"]);
});

test("视频产物只允许从自身、blob 与回环地址运行时加载", () => {
  assert.deepEqual(directives().get("media-src"),
    ["'self'", "blob:", "http://127.0.0.1:*"]);
});

test("页面脚本不能用 fetch 读取本地文件：connect-src 不含 'self' 与 file:", () => {
  const connect = directives().get("connect-src");
  assert.equal(connect.includes("'self'"), false);
  assert.equal(connect.some(source => source.startsWith("file:")), false);
  assert.equal(connect.some(source => source === "*" || source === "https:"), false);
});

test("策略只在生产构建注入，且位于页面最前面", () => {
  const plugin = contentSecurityPolicyPlugin();
  assert.equal(plugin.apply, "build");
  const html = plugin.transformIndexHtml("<!DOCTYPE html>\n  <head>\n    <title>CreaOne</title>\n  </head>\n  <body></body>\n</html>\n");
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/u);
  assert.ok(meta, "应注入策略 meta 标签");
  assert.equal(meta[1], contentSecurityPolicy);
  assert.ok(html.indexOf('<meta http-equiv="Content-Security-Policy"') < html.indexOf("<title>"), "策略应先于页面内容生效");
});
