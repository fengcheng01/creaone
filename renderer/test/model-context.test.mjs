/**
 * 前端模型上下文窗口统一解析器、来源文案、覆盖输入校验与 v2 发现缓存单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  DISCOVERED_CTX_TTL_MS,
  FALLBACK_CONTEXT_WINDOW,
  extractDiscoveredContextMap,
  formatContextWindowBadge,
  formatContextWindowTokens,
  formatContextWindowTooltip,
  parseContextWindowOverrideInput,
  parseDiscoveredContextCacheV2,
  resolveContextWindow,
  serializeDiscoveredContextCacheV2
} from "../src/utils/modelContext.ts";
import { resolveModelOptionMeta } from "../src/utils/telemetry.ts";

test("resolveContextWindow 严格遵循 user > builtin > provider > discovered > fallback 优先级", () => {
  // 1. user 最高优先级，覆盖 builtin 与 discovered
  const userWin = resolveContextWindow({
    modelId: "group/workbudy",
    userOverride: 2_000_000,
    providerDefault: 512_000,
    discovered: 128_000
  });
  assert.equal(userWin.tokens, 2_000_000);
  assert.equal(userWin.source, "user");
  assert.equal(userWin.conflict, undefined);

  // 2. builtin 不被 discovered=128000 覆盖，且记录 conflict
  const builtinConflict = resolveContextWindow({
    modelId: "group/workbudy",
    providerDefault: 512_000,
    discovered: 128_000
  });
  assert.equal(builtinConflict.tokens, 1_000_000);
  assert.equal(builtinConflict.source, "builtin");
  assert.deepEqual(builtinConflict.conflict, {
    tokens: 128_000,
    source: "discovered"
  });

  // builtin 与 discovered 一致时无 conflict
  const builtinAligned = resolveContextWindow({
    modelId: "GROUP/trae",
    discovered: 1_000_000
  });
  assert.equal(builtinAligned.tokens, 1_000_000);
  assert.equal(builtinAligned.source, "builtin");
  assert.equal(builtinAligned.conflict, undefined);

  // 其他内置规则
  assert.equal(resolveContextWindow({ modelId: "mimo-v2.6-pro" }).tokens, 256_000);
  assert.equal(resolveContextWindow({ modelId: "glm-5.4" }).tokens, 256_000);
  assert.equal(resolveContextWindow({ modelId: "auto/coding" }).tokens, 256_000);
  assert.equal(resolveContextWindow({ modelId: "claude-sonnet-4-5" }).tokens, 200_000);

  // 3. provider 默认仅对未命中内置规则的未知模型生效
  const providerWin = resolveContextWindow({
    modelId: "custom-model-x",
    providerDefault: 300_000,
    discovered: 64_000
  });
  assert.equal(providerWin.tokens, 300_000);
  assert.equal(providerWin.source, "provider");

  // 4. discovered 对未知模型生效
  const discoveredWin = resolveContextWindow({
    modelId: "custom-model-x",
    discovered: 64_000
  });
  assert.equal(discoveredWin.tokens, 64_000);
  assert.equal(discoveredWin.source, "discovered");

  // 5. fallback 保守估算（必须说明“未知模型保守估算”）
  const fallbackWin = resolveContextWindow({ modelId: "unknown-model" });
  assert.equal(fallbackWin.tokens, FALLBACK_CONTEXT_WINDOW);
  assert.equal(fallbackWin.source, "fallback");
  assert.match(fallbackWin.detail, /未知模型保守估算/);
});

test("resolveContextWindow 防御 0、负数、小数、NaN 与超限值", () => {
  const res = resolveContextWindow({
    modelId: "group/workbudy",
    userOverride: 0,
    providerDefault: -100,
    discovered: 128000.5
  });
  assert.equal(res.tokens, 1_000_000);
  assert.equal(res.source, "builtin");
  assert.equal(res.conflict, undefined);

  const resUnknown = resolveContextWindow({
    modelId: "unknown-x",
    userOverride: Number.NaN,
    providerDefault: Number.POSITIVE_INFINITY,
    discovered: 99_999_999
  });
  assert.equal(resUnknown.tokens, FALLBACK_CONTEXT_WINDOW);
  assert.equal(resUnknown.source, "fallback");
});

test("formatContextWindowTokens / Badge / Tooltip 与覆盖输入校验行为正确", () => {
  assert.equal(formatContextWindowTokens(0), "—");
  assert.equal(formatContextWindowTokens(-1), "—");
  assert.equal(formatContextWindowTokens(1_000_000), "1M");
  assert.equal(formatContextWindowTokens(2_000_000), "2M");
  assert.equal(formatContextWindowTokens(128_000), "128K");

  assert.deepEqual(formatContextWindowBadge("user"), { text: "手动", tone: "user" });
  assert.deepEqual(formatContextWindowBadge("fallback"), { text: "默认", tone: "fallback" });
  assert.equal(formatContextWindowBadge("builtin"), null);

  const tooltip = formatContextWindowTooltip(
    resolveContextWindow({ modelId: "group/workbudy", discovered: 128_000 }),
    { offlineEstimated: true }
  );
  assert.match(tooltip, /上下文窗口：1M（离线估算）/);
  assert.match(tooltip, /来源：内置规则/);
  assert.match(tooltip, /发现值 128K 与规格不一致，已采用 1M/);

  assert.deepEqual(parseContextWindowOverrideInput(""), { ok: true, tokens: 0 });
  assert.deepEqual(parseContextWindowOverrideInput("  "), { ok: true, tokens: 0 });
  assert.deepEqual(parseContextWindowOverrideInput("2000000"), { ok: true, tokens: 2_000_000 });
  assert.equal(parseContextWindowOverrideInput("-100").ok, false);
  assert.equal(parseContextWindowOverrideInput("128000.5").ok, false);
  assert.equal(parseContextWindowOverrideInput("abc").ok, false);
  assert.equal(parseContextWindowOverrideInput("10000001").ok, false);
});

test("v2 发现缓存支持 30 天 TTL 淘汰并忽略损坏数据", () => {
  const now = 1_800_000_000_000;
  const serialized = serializeDiscoveredContextCacheV2(
    {
      "p1::fresh": { tokens: 262_144, at: now - 1000, baseUrl: "http://localhost:3425/v1" },
      "p1::expired": {
        tokens: 128_000,
        at: now - DISCOVERED_CTX_TTL_MS - 1000,
        baseUrl: "http://localhost:3425/v1"
      }
    },
    now
  );
  const parsed = parseDiscoveredContextCacheV2(serialized, now);
  assert.equal("p1::fresh" in parsed, true);
  assert.equal("p1::expired" in parsed, false);
  assert.deepEqual(extractDiscoveredContextMap(parsed), { "p1::fresh": 262_144 });
  assert.deepEqual(parseDiscoveredContextCacheV2("{bad", now), {});
});

test("resolveModelOptionMeta 优先使用服务端解析结果并在无服务端结果时保持内置优先于发现值", () => {
  const provider = {
    id: "magpie-router",
    name: "Magpie 本地路由",
    apiType: "openai-compatible",
    baseUrl: "http://127.0.0.1:3425/v1",
    hasApiKey: false,
    maskedKey: "",
    models: ["group/workbudy"],
    isDefault: true,
    isUtility: false
  };
  const magpieMap = new Map([
    [
      "group/workbudy",
      {
        id: "group/workbudy",
        displayName: "workbudy",
        label: "workbudy",
        ownedBy: "magpie",
        isRoutingGroup: true,
        contextWindow: 128_000
      }
    ]
  ]);

  const offlineMeta = resolveModelOptionMeta(provider, "group/workbudy", magpieMap, undefined, undefined, true);
  assert.equal(offlineMeta.contextWindow, 1_000_000);
  assert.equal(offlineMeta.contextWindowTag, "1M");
  assert.equal(offlineMeta.contextResolution.source, "builtin");
  assert.deepEqual(offlineMeta.contextResolution.conflict, {
    tokens: 128_000,
    source: "discovered"
  });
  assert.equal(offlineMeta.offlineEstimated, true);

  const serverOverrideMeta = resolveModelOptionMeta(
    provider,
    "group/workbudy",
    magpieMap,
    undefined,
    {
      "magpie-router::group/workbudy": {
        providerId: "magpie-router",
        modelId: "group/workbudy",
        tokens: 2_000_000,
        source: "user",
        detail: "用户手动覆盖"
      }
    },
    false
  );
  assert.equal(serverOverrideMeta.contextWindow, 2_000_000);
  assert.equal(serverOverrideMeta.contextWindowTag, "2M");
  assert.equal(serverOverrideMeta.contextResolution.source, "user");
  assert.equal(serverOverrideMeta.offlineEstimated, false);
});
