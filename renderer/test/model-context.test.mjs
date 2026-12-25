/**
 * 前端模型上下文窗口统一解析器、来源文案、覆盖输入校验与 v2 发现缓存单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  serializeDiscoveredContextCacheV2,
  withReportedModelContextWindow
} from "../src/utils/modelContext.ts";
import { resolveModelOptionMeta } from "../src/utils/telemetry.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("resolveContextWindow 严格遵循 user > discovered > provider > builtin > fallback 优先级且不再强制 group/* 为 1M", () => {
  // 1. user 最高优先级，覆盖 discovered、provider 与 builtin
  const userWin = resolveContextWindow({
    modelId: "group/workbudy",
    userOverride: 2_000_000,
    providerDefault: 512_000,
    discovered: 128_000
  });
  assert.equal(userWin.tokens, 2_000_000);
  assert.equal(userWin.source, "user");
  assert.equal(userWin.detail, "用户手动覆盖");
  assert.equal(userWin.conflict, undefined);

  // 2. discovered 优先于 provider 与 builtin（包括 group/* 与固定规格型号）
  const discoveredGroupWin = resolveContextWindow({
    modelId: "group/workbudy",
    providerDefault: 512_000,
    discovered: 128_000
  });
  assert.equal(discoveredGroupWin.tokens, 128_000);
  assert.equal(discoveredGroupWin.source, "discovered");
  assert.match(discoveredGroupWin.detail, /接口上报/);

  const discoveredBuiltinWin = resolveContextWindow({
    modelId: "mimo-v2.6-pro",
    providerDefault: 512_000,
    discovered: 131_072
  });
  assert.equal(discoveredBuiltinWin.tokens, 131_072);
  assert.equal(discoveredBuiltinWin.source, "discovered");

  // 3. provider 默认优先于 builtin 与 fallback
  const providerWin = resolveContextWindow({
    modelId: "custom-model-x",
    providerDefault: 300_000
  });
  assert.equal(providerWin.tokens, 300_000);
  assert.equal(providerWin.source, "provider");

  // 4. 无 user/discovered/provider 时仅命中精确官方型号规格（不做版本族模糊推断）
  assert.equal(resolveContextWindow({ modelId: "mimo-v2.6-pro" }).tokens, 1_048_576);
  assert.equal(resolveContextWindow({ modelId: "mimo-v2.6-pro" }).source, "official");
  assert.equal(resolveContextWindow({ modelId: "glm-5" }).tokens, 204_800);
  assert.equal(resolveContextWindow({ modelId: "glm-5.4" }).tokens, FALLBACK_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow({ modelId: "auto/coding" }).tokens, FALLBACK_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow({ modelId: "claude-sonnet-4-5" }).tokens, 200_000);
  assert.equal(resolveContextWindow({ modelId: "claude-sonnet-4-5" }).source, "official");

  // group/* 未上报上下文时落入默认估算 128K，而不是误显 1M
  const groupFallback = resolveContextWindow({ modelId: "group/workbudy" });
  assert.equal(groupFallback.tokens, FALLBACK_CONTEXT_WINDOW);
  assert.equal(groupFallback.source, "fallback");

  // 5. fallback 必须明确标记为规格未知的临时保守预算
  const fallbackWin = resolveContextWindow({ modelId: "unknown-model" });
  assert.equal(fallbackWin.tokens, FALLBACK_CONTEXT_WINDOW);
  assert.equal(fallbackWin.source, "fallback");
  assert.match(fallbackWin.detail, /规格未知 · 临时预算/);
});

test("引擎上报的模型窗口写回模型清单，并支持探测清单里未列出的路由模型", () => {
  const models = [
    { id: "gpt-5-codex", label: "GPT-5 Codex" },
    { id: "claude-main", label: "Claude", contextWindow: 200_000 },
  ];
  const updated = withReportedModelContextWindow(models, "gpt-5-codex", 1_000_000);
  assert.equal(updated.find(model => model.id === "gpt-5-codex")?.contextWindow, 1_000_000);
  assert.equal(updated.find(model => model.id === "claude-main")?.contextWindow, 200_000);
  assert.equal(models[0].contextWindow, undefined, "不得原地修改模型清单");

  const withRoute = withReportedModelContextWindow(updated, "group/routed", 1_000_000);
  assert.deepEqual(withRoute.at(-1), {
    id: "group/routed",
    label: "group/routed",
    contextWindow: 1_000_000,
  });
  assert.equal(withReportedModelContextWindow(updated, "gpt-5-codex", 0), updated);
});

test("外部引擎未上报窗口时保持未知，不用 128K 兜底值计算占用比例", () => {
  const workbench = read("../src/stores/workbench.tsx");
  const chat = read("../src/components/ChatStage.tsx");
  assert.match(workbench, /withReportedModelContextWindow\(/);
  assert.match(workbench, /return matched\?\.contextWindow[\s\S]{0,120}: null;/);
  assert.match(workbench, /activeHarness === "creaone-native" && raw\.contextWindow > 0/);
  assert.match(chat, /上下文窗口：等待引擎上报/);
});

test("resolveContextWindow 防御 0、负数、小数、NaN 与超限值", () => {
  const res = resolveContextWindow({
    modelId: "mimo-v2.6-pro",
    userOverride: 0,
    providerDefault: -100,
    discovered: 128000.5
  });
  assert.equal(res.tokens, 1_048_576);
  assert.equal(res.source, "official");
  assert.equal(res.conflict, undefined);

  const resUnknown = resolveContextWindow({
    modelId: "group/trae",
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
  assert.deepEqual(formatContextWindowBadge("discovered"), { text: "接口", tone: "discovered" });
  assert.deepEqual(formatContextWindowBadge("provider"), { text: "配置", tone: "provider" });
  assert.deepEqual(formatContextWindowBadge("official"), { text: "官方", tone: "official" });
  assert.deepEqual(formatContextWindowBadge("fallback"), { text: "估算", tone: "fallback" });

  const tooltip = formatContextWindowTooltip(
    resolveContextWindow({ modelId: "group/workbudy", discovered: 200_000 }),
    { offlineEstimated: true }
  );
  assert.match(tooltip, /上下文窗口：200K（离线估算）/);
  assert.match(tooltip, /来源：接口上报（\/models）/);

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

test("resolveModelOptionMeta 优先使用服务端解析结果并在无服务端结果时采信接口发现值（group/* 不强制 1M）", () => {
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
  assert.equal(offlineMeta.contextWindow, 128_000);
  assert.equal(offlineMeta.contextWindowTag, "128K");
  assert.equal(offlineMeta.contextResolution.source, "discovered");
  assert.equal(offlineMeta.contextResolution.conflict, undefined);
  assert.equal(offlineMeta.offlineEstimated, true);

  // 未携带接口发现值时，group/* 回退到 128K fallback，不再误显 1M
  const emptyMagpieMap = new Map([
    [
      "group/workbudy",
      {
        id: "group/workbudy",
        displayName: "workbudy",
        label: "workbudy",
        ownedBy: "magpie",
        isRoutingGroup: true
      }
    ]
  ]);
  const fallbackMeta = resolveModelOptionMeta(provider, "group/workbudy", emptyMagpieMap, undefined, undefined, true);
  assert.equal(fallbackMeta.contextWindow, 128_000);
  assert.equal(fallbackMeta.contextWindowTag, "128K");
  assert.equal(fallbackMeta.contextResolution.source, "fallback");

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
