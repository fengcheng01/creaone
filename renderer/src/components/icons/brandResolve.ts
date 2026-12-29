/**
 * 厂商、连接、模型品牌与 Agent 引擎图标解析纯逻辑（零 React/DOM 依赖）。
 *
 * 设计约束：
 * - 仅用于视觉识别，绝不作为路由、认证、计费或能力判断依据；
 * - 严禁仅凭 API 协议（如 openai-compatible）推断 OpenAI 品牌；
 * - 聚合路由组别名（group/*, auto/*）与未知自定义模型不猜测底层真实模型。
 */

import type { BrandIconId } from "./brandSvgData";

export interface ProviderBrandInput {
  id?: string;
  name?: string;
  baseUrl?: string;
  apiType?: string;
  isMagpie?: boolean;
  brandHint?: BrandIconId;
}

const KNOWN_BRAND_IDS = new Set<string>([
  "creaone", "openai", "anthropic", "claude", "google", "gemini",
  "deepseek", "minimax", "mimo", "qwen", "bailian", "zhipu", "zai",
  "kimi", "doubao", "volcengine", "siliconflow", "hunyuan", "baiducloud",
  "spark", "xai", "grok", "mistral", "groq", "openrouter", "together",
  "fireworks", "ollama", "lmstudio", "azure", "bedrock", "magpie",
  "gateway", "generic", "eng-creaone", "eng-claude", "eng-codex",
  "eng-opencode", "eng-pi", "eng-generic"
]);

/** 根据供应商/连接元信息解析连接品牌图标（不以 openai-compatible 推断 openai）。 */
export function resolveProviderBrand(input?: ProviderBrandInput | null): BrandIconId {
  if (!input) return "gateway";
  if (input.brandHint && KNOWN_BRAND_IDS.has(input.brandHint)) return input.brandHint;
  if (input.isMagpie) return "magpie";

  const haystack = `${input.id ?? ""} ${input.name ?? ""} ${input.baseUrl ?? ""}`.toLowerCase();
  if (haystack.includes("magpie") || haystack.includes("127.0.0.1:3425") || haystack.includes("localhost:3425")) {
    return "magpie";
  }
  if (haystack.includes("ollama") || haystack.includes(":11434")) return "ollama";
  if (haystack.includes("lmstudio") || haystack.includes("lm studio") || haystack.includes(":1234")) return "lmstudio";
  if (haystack.includes("openrouter")) return "openrouter";
  if (haystack.includes("api.openai.com")) return "openai";
  if (haystack.includes("openai.azure.com") || haystack.includes("azure")) return "azure";
  if (haystack.includes("bedrock")) return "bedrock";
  if (haystack.includes("anthropic.com")) return "anthropic";
  if (haystack.includes("deepseek")) return "deepseek";
  if (haystack.includes("minimax")) return "minimax";
  if (haystack.includes("xiaomimimo") || haystack.includes("mimo")) return "mimo";
  if (haystack.includes("dashscope") || haystack.includes("bailian")) return "bailian";
  if (haystack.includes("qwen")) return "qwen";
  if (haystack.includes("api.z.ai") || haystack.includes("z.ai")) return "zai";
  if (haystack.includes("bigmodel") || haystack.includes("zhipu")) return "zhipu";
  if (haystack.includes("moonshot") || haystack.includes("kimi")) return "kimi";
  if (haystack.includes("volces.com") || haystack.includes("volcengine") || haystack.includes("byteplus") || haystack.includes("ark.")) {
    return "volcengine";
  }
  if (haystack.includes("siliconflow")) return "siliconflow";
  if (haystack.includes("hunyuan") || haystack.includes("tencent")) return "hunyuan";
  if (haystack.includes("qianfan") || haystack.includes("baidubce") || haystack.includes("baiducloud")) return "baiducloud";
  if (haystack.includes("xf-yun") || haystack.includes("spark")) return "spark";
  if (haystack.includes("api.x.ai") || /\bxai\b/.test(haystack)) return "xai";
  if (haystack.includes("mistral")) return "mistral";
  if (haystack.includes("groq")) return "groq";
  if (haystack.includes("together")) return "together";
  if (haystack.includes("fireworks")) return "fireworks";
  if (haystack.includes("generativelanguage.googleapis")) return "google";
  return "gateway";
}

/**
 * 根据模型 ID 解析模型家族品牌图标。
 * - 空值、group/*、auto/* 路由组别名一律回退 fallbackBrand（如连接品牌），不猜测底层模型；
 * - 未知自定义模型名一律回退 generic，不依据协议反推。
 */
export function resolveModelBrand(modelId?: string, fallbackBrand: BrandIconId = "generic"): BrandIconId {
  const id = (modelId ?? "").trim().toLowerCase();
  if (!id || id === "default" || id.startsWith("group/") || id.startsWith("auto/")) {
    return fallbackBrand;
  }
  if (/(^|[/:._-])(gpt-|o1\b|o1-|o3\b|o3-|o4-mini|codex-)/.test(id)) return "openai";
  if (id.includes("claude")) return "claude";
  if (id.includes("gemini")) return "gemini";
  if (id.includes("deepseek")) return "deepseek";
  if (id.includes("minimax")) return "minimax";
  if (id.includes("mimo")) return "mimo";
  if (id.includes("qwen")) return "qwen";
  if (id.includes("glm-") || id.includes("chatglm")) return "zhipu";
  if (id.includes("moonshot") || id.includes("kimi")) return "kimi";
  if (id.includes("doubao")) return "doubao";
  if (id.includes("grok")) return "grok";
  if (id.includes("mistral") || id.includes("mixtral") || id.includes("codestral")) return "mistral";
  if (id.includes("hunyuan")) return "hunyuan";
  if (id.includes("ernie")) return "baiducloud";
  if (id.includes("spark") || id.includes("generalv")) return "spark";
  return "generic";
}

/** 根据 Agent 引擎 ID 返回独立的执行引擎图标（与底层模型品牌严格分离）。 */
export function resolveEngineBrand(harnessId?: string): BrandIconId {
  switch ((harnessId ?? "").trim().toLowerCase()) {
    case "creaone-native":
      return "eng-creaone";
    case "claude-code":
      return "eng-claude";
    case "codex":
      return "eng-codex";
    case "opencode":
      return "eng-opencode";
    case "pi":
    case "omp":
      return "eng-pi";
    case "mimo-code":
      return "mimo";
    default:
      // 未识别的外部引擎统一回退通用 Agent 图标，避免误标为 CreaOne 内置引擎
      return "eng-generic";
  }
}

/**
 * 为 SVG 内部的 bi_* 渐变 / 路径 ID 添加实例唯一后缀，
 * 避免隐藏弹窗与可见控件共用相同 <linearGradient id> 导致图标渲染为空白。
 */
export function scopeSvgIds(svg: string, rawUid: string): string {
  if (!svg.includes('id="bi_')) return svg;
  const safeUid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "u";
  return svg.replace(/\bbi_[a-z0-9_]+/gi, (match) => `${match}_${safeUid}`);
}
