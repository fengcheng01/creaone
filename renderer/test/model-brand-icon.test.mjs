/**
 * 统一厂商、连接、模型品牌与 Agent 引擎图标映射纯逻辑单元测试。
 * 覆盖：
 * 1. 严禁仅凭 openai-compatible 协议推断为 OpenAI 品牌；
 * 2. 模型品牌与实际服务连接解耦（例如 Magpie 调用 DeepSeek）；
 * 3. 聚合路由组别名（group/*, auto/*）与未知自定义模型不瞎猜底层模型；
 * 4. Agent 引擎图标与模型品牌严格分离；
 * 5. SVG 渐变 ID 隔离（防隐藏弹层导致 MiniMax / Gemini / Codex 空白）。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { BRAND_SVG_MAP } from "../src/components/icons/brandSvgData.ts";
import {
  resolveEngineBrand,
  resolveModelBrand,
  resolveProviderBrand,
  scopeSvgIds,
} from "../src/components/icons/brandResolve.ts";
import { MODEL_PROVIDER_PRESETS } from "../src/data/modelPresets.ts";

test("resolveProviderBrand: 准确识别主流厂商、本地网关与 Magpie，不按 openai-compatible 误判", () => {
  assert.equal(resolveProviderBrand({ baseUrl: "http://127.0.0.1:3425/v1" }), "magpie");
  assert.equal(resolveProviderBrand({ id: "p-1", name: "workbuddy", isMagpie: true }), "magpie");
  assert.equal(resolveProviderBrand({ baseUrl: "http://127.0.0.1:11434/v1" }), "ollama");
  assert.equal(resolveProviderBrand({ baseUrl: "http://127.0.0.1:1234/v1" }), "lmstudio");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.openai.com/v1" }), "openai");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.anthropic.com/v1" }), "anthropic");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.deepseek.com/v1" }), "deepseek");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.minimaxi.com/anthropic/v1" }), "minimax");
  assert.equal(resolveProviderBrand({ baseUrl: "https://token-plan-cn.xiaomimimo.com/v1" }), "mimo");
  assert.equal(resolveProviderBrand({ baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }), "bailian");
  assert.equal(resolveProviderBrand({ baseUrl: "https://open.bigmodel.cn/api/paas/v4" }), "zhipu");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.z.ai/api/paas/v4" }), "zai");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.moonshot.cn/v1" }), "kimi");
  assert.equal(resolveProviderBrand({ baseUrl: "https://ark.cn-beijing.volces.com/api/v3" }), "volcengine");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.siliconflow.cn/v1" }), "siliconflow");
  assert.equal(resolveProviderBrand({ baseUrl: "https://openrouter.ai/api/v1" }), "openrouter");
  assert.equal(resolveProviderBrand({ baseUrl: "https://api.x.ai/v1" }), "xai");

  // 关键防误判：未知代理即使协议为 openai-compatible 也绝不映射为 openai
  assert.equal(
    resolveProviderBrand({
      id: "corp-relay",
      name: "内网中转站",
      baseUrl: "https://relay.internal.example/v1",
      apiType: "openai-compatible",
    }),
    "gateway"
  );
});

test("resolveModelBrand: 品牌与连接解耦，路由组和未知模型合理回退", () => {
  // 通过 Magpie 调用 DeepSeek：连接是 magpie，模型是 deepseek
  const magpieConn = resolveProviderBrand({ id: "magpie-workbuddy", isMagpie: true });
  assert.equal(magpieConn, "magpie");
  assert.equal(resolveModelBrand("deepseek-reasoner", magpieConn), "deepseek");
  assert.equal(resolveModelBrand("MiniMax-M2.1", magpieConn), "minimax");

  // 路由组别名不强行猜测底层模型，回退为连接图标
  assert.equal(resolveModelBrand("group/workbuddy", magpieConn), "magpie");
  assert.equal(resolveModelBrand("auto/smart-split", magpieConn), "magpie");

  // 供应商与模型品牌区分（Anthropic vs Claude，Google vs Gemini）
  assert.equal(resolveModelBrand("claude-sonnet-4-5", "anthropic"), "claude");
  assert.equal(resolveModelBrand("gemini-2.5-pro", "google"), "gemini");
  assert.equal(resolveModelBrand("gpt-5.1-pro", "gateway"), "openai");
  assert.equal(resolveModelBrand("o3", "gateway"), "openai");
  assert.equal(resolveModelBrand("qwen3-coder-plus", "bailian"), "qwen");
  assert.equal(resolveModelBrand("glm-4-plus", "zhipu"), "zhipu");
  assert.equal(resolveModelBrand("grok-3", "xai"), "grok");

  // 未知自定义模型回退 generic，不误判
  assert.equal(resolveModelBrand("internal-coder-v3", "gateway"), "generic");
  assert.equal(resolveModelBrand("my-finetune-7b", "openai"), "generic");
});

test("resolveEngineBrand: Agent 引擎图标与模型品牌严格分离，未知外部引擎回退通用 Agent 图标", () => {
  assert.equal(resolveEngineBrand("creaone-native"), "eng-creaone");
  assert.equal(resolveEngineBrand("claude-code"), "eng-claude");
  assert.equal(resolveEngineBrand("codex"), "eng-codex");
  assert.equal(resolveEngineBrand("opencode"), "eng-opencode");
  assert.equal(resolveEngineBrand("pi"), "eng-pi");
  assert.equal(resolveEngineBrand("antigravity"), "eng-generic");
  assert.equal(resolveEngineBrand("qoder"), "eng-generic");
  assert.equal(resolveEngineBrand("custom-acp"), "eng-generic");
  assert.equal(resolveEngineBrand(""), "eng-generic");
  assert.notEqual(resolveEngineBrand("antigravity"), "eng-creaone");
});

test("scopeSvgIds: 含渐变的图标每次渲染生成独立唯一 id 且同步重写 url(#...)", () => {
  for (const key of ["minimax", "gemini", "eng-codex", "azure", "bedrock", "creaone"]) {
    const raw = BRAND_SVG_MAP[key];
    const a = scopeSvgIds(raw, ":r1:");
    const b = scopeSvgIds(raw, ":r2:");
    const idA = a.match(/id="([^"]+)"/)?.[1];
    const idB = b.match(/id="([^"]+)"/)?.[1];
    const urlA = a.match(/url\(#([^)]+)\)/)?.[1];
    const urlB = b.match(/url\(#([^)]+)\)/)?.[1];
    assert.ok(idA && idB, `${key} 应包含渐变 id`);
    assert.notEqual(idA, idB, `${key} 不同实例的 id 必须隔离`);
    assert.equal(idA, urlA, `${key} 实例 A url(#...) 须匹配 id`);
    assert.equal(idB, urlB, `${key} 实例 B url(#...) 须匹配 id`);
  }
});

test("modelPresets: 覆盖 30 个预设且全部绑定有效本地品牌图标与分类", () => {
  assert.ok(MODEL_PROVIDER_PRESETS.length >= 30);
  for (const preset of MODEL_PROVIDER_PRESETS) {
    assert.ok(preset.brand in BRAND_SVG_MAP, `${preset.id} 绑定了未知图标 ${preset.brand}`);
    assert.ok(["local", "cn", "global", "custom"].includes(preset.category), `${preset.id} 分类非法`);
    assert.doesNotMatch(BRAND_SVG_MAP[preset.brand], /https?:\/\//i, `${preset.brand} 不得含远程请求`);
  }
});
