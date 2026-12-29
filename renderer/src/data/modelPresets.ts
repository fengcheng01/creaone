/**
 * 内置常用模型供应商预设清单（30 个主流厂商、本地路由与云端聚合端点）
 * 注：均为公开官方兼容端点，用户选中后仍可按需微调 Base URL 与模型 ID
 */

import type { BrandIconId } from "../components/icons/brandSvgData";
import type { ApiType } from "../types/contract";

export type ProviderPresetCategory = "local" | "cn" | "global" | "custom";

export interface ModelProviderPreset {
  id: string;
  label: string;
  name: string;
  apiType: ApiType;
  baseUrl: string;
  models: string[];
  tag: string;
  category: ProviderPresetCategory;
  brand: BrandIconId;
  hint?: string;
}

export const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  // ---------------- 本地与路由 ----------------
  {
    id: "magpie-router",
    label: "Magpie 本地路由",
    name: "Magpie 本地路由",
    apiType: "openai-compatible",
    baseUrl: "http://127.0.0.1:3425/v1",
    models: ["group/workbudy", "group/smart-split"],
    tag: "本机",
    category: "local",
    brand: "magpie",
    hint: "对接本机 Magpie 模型路由网关（http://127.0.0.1:3425），API Key 可留空（默认使用占位密钥 magpie）；建议点击「↻ 拉取模型列表」或 Magpie 面板一键同步路由组与模型"
  },
  {
    id: "ollama",
    label: "Ollama 本地",
    name: "Ollama 本地",
    apiType: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: ["qwen2.5-coder:14b", "llama3.3"],
    tag: "本机",
    category: "local",
    brand: "ollama",
    hint: "对接本机 Ollama 服务（11434 端口），API Key 可留空"
  },
  {
    id: "lmstudio",
    label: "LM Studio 本地",
    name: "LM Studio 本地",
    apiType: "openai-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    models: ["local-model"],
    tag: "本机",
    category: "local",
    brand: "lmstudio",
    hint: "对接本机 LM Studio Local Server（1234 端口），API Key 可留空"
  },

  // ---------------- 国内主流 ----------------
  {
    id: "xiaomi-mimo",
    label: "小米 MiMo",
    name: "小米 MiMo",
    apiType: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    models: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
    tag: "国内",
    category: "cn",
    brand: "mimo",
    hint: "小米 MiMo 按量计费接口；若使用 Token Plan 订阅套餐，可选右侧 Token Plan 预设或将域名替换为 token-plan-cn.xiaomimimo.com/v1"
  },
  {
    id: "xiaomi-mimo-plan",
    label: "小米 MiMo (Token Plan)",
    name: "小米 MiMo (Token Plan)",
    apiType: "openai-compatible",
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
    models: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
    tag: "国内",
    category: "cn",
    brand: "mimo",
    hint: "适用于小米 MiMo 订阅套餐（Key 通常以 tp- 开头）"
  },
  {
    id: "zhipu-bigmodel",
    label: "智谱 BigModel",
    name: "智谱 AI (BigModel)",
    apiType: "openai-compatible",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: ["glm-4-plus", "glm-4-flash", "glm-4-long"],
    tag: "国内",
    category: "cn",
    brand: "zhipu",
    hint: "智谱开放平台通用 API 地址；可在「模型服务」顶部为全局辅助模型选择具体型号"
  },
  {
    id: "zhipu-coding",
    label: "智谱 (Coding 套餐)",
    name: "智谱 AI (Coding)",
    apiType: "openai-compatible",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    models: ["glm-4-plus", "glm-4-air"],
    tag: "国内",
    category: "cn",
    brand: "zhipu",
    hint: "适用于购买了智谱 GLM Coding 编程套餐的专属端点"
  },
  {
    id: "zai",
    label: "Z.AI (智谱国际)",
    name: "Z.AI (智谱国际)",
    apiType: "openai-compatible",
    baseUrl: "https://api.z.ai/api/paas/v4",
    models: ["glm-4.5", "glm-4.5-air"],
    tag: "国际",
    category: "cn",
    brand: "zai",
    hint: "智谱国际版开放平台兼容端点"
  },
  {
    id: "minimax-anthropic",
    label: "MiniMax (Anthropic)",
    name: "MiniMax (国内 · Anthropic)",
    apiType: "anthropic",
    baseUrl: "https://api.minimaxi.com/anthropic/v1",
    models: ["MiniMax-M2.1", "MiniMax-M2"],
    tag: "国内",
    category: "cn",
    brand: "minimax",
    hint: "MiniMax 官方推荐的 Anthropic 协议地址（支持思维链与工具调用）"
  },
  {
    id: "minimax-openai",
    label: "MiniMax (OpenAI)",
    name: "MiniMax (国内 · OpenAI)",
    apiType: "openai-compatible",
    baseUrl: "https://api.minimaxi.com/v1",
    models: ["MiniMax-M2.1", "MiniMax-Text-01"],
    tag: "国内",
    category: "cn",
    brand: "minimax",
    hint: "MiniMax 国内版 OpenAI 兼容接口（国际账号请改用 api.minimax.io/v1）"
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    name: "DeepSeek 官方",
    apiType: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner"],
    tag: "国内",
    category: "cn",
    brand: "deepseek",
    hint: "deepseek-chat 为 V3 对话与编码模型，deepseek-reasoner 为 R1 推理模型"
  },
  {
    id: "moonshot-kimi",
    label: "Kimi / Moonshot",
    name: "月之暗面 Kimi",
    apiType: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    models: ["moonshot-v1-32k", "moonshot-v1-128k"],
    tag: "国内",
    category: "cn",
    brand: "kimi",
    hint: "国内版开放平台地址（国际版请改用 api.moonshot.ai/v1）"
  },
  {
    id: "aliyun-dashscope",
    label: "阿里云百炼 (Qwen)",
    name: "阿里云百炼 (通义千问)",
    apiType: "openai-compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen-max", "qwen-plus", "qwen-turbo"],
    tag: "国内",
    category: "cn",
    brand: "bailian",
    hint: "北京地域默认兼容端点；可在「模型服务」顶部为全局辅助模型选择具体型号"
  },
  {
    id: "volcengine-ark",
    label: "火山方舟 (豆包)",
    name: "字节火山方舟 (Doubao)",
    apiType: "openai-compatible",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    models: ["doubao-1-5-pro-32k-250115"],
    tag: "国内",
    category: "cn",
    brand: "volcengine",
    hint: "若在控制台创建了推理接入点，可将模型 ID 替换为您的接入点 ID（ep-...）"
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    name: "硅基流动 (SiliconFlow)",
    apiType: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    models: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-72B-Instruct"],
    tag: "聚合",
    category: "cn",
    brand: "siliconflow",
    hint: "聚合多种开源模型（含免费与高速推理端点）"
  },
  {
    id: "hunyuan",
    label: "腾讯混元",
    name: "腾讯混元 (Hunyuan)",
    apiType: "openai-compatible",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    models: ["hunyuan-turbo", "hunyuan-t1-latest"],
    tag: "国内",
    category: "cn",
    brand: "hunyuan",
    hint: "腾讯云混元大模型 OpenAI 兼容端点"
  },
  {
    id: "baiducloud",
    label: "百度千帆",
    name: "百度智能云千帆",
    apiType: "openai-compatible",
    baseUrl: "https://qianfan.baidubce.com/v2",
    models: ["ernie-4.5-turbo-128k", "deepseek-v3"],
    tag: "国内",
    category: "cn",
    brand: "baiducloud",
    hint: "百度智能云千帆 V2 统一兼容接口"
  },
  {
    id: "spark",
    label: "讯飞星火",
    name: "讯飞星火 (Spark)",
    apiType: "openai-compatible",
    baseUrl: "https://spark-api-open.xf-yun.com/v1",
    models: ["generalv3.5", "4.0Ultra"],
    tag: "国内",
    category: "cn",
    brand: "spark",
    hint: "讯飞开放平台星火 OpenAI 兼容接口"
  },

  // ---------------- 国际与聚合 ----------------
  {
    id: "openai",
    label: "OpenAI 官方",
    name: "OpenAI",
    apiType: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-4o", "gpt-4o-mini"],
    tag: "国际",
    category: "global",
    brand: "openai"
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    name: "Anthropic Claude",
    apiType: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    models: ["claude-sonnet-4-5", "claude-3-5-haiku-latest"],
    tag: "国际",
    category: "global",
    brand: "anthropic"
  },
  {
    id: "google",
    label: "Google Gemini",
    name: "Google Gemini",
    apiType: "openai-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    tag: "国际",
    category: "global",
    brand: "google",
    hint: "Google AI Studio OpenAI 兼容端点"
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    name: "xAI (Grok)",
    apiType: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    models: ["grok-3", "grok-3-mini"],
    tag: "国际",
    category: "global",
    brand: "xai",
    hint: "xAI 官方 API 端点"
  },
  {
    id: "mistral",
    label: "Mistral AI",
    name: "Mistral AI",
    apiType: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    models: ["mistral-large-latest", "codestral-latest"],
    tag: "国际",
    category: "global",
    brand: "mistral",
    hint: "Mistral 官方平台端点"
  },
  {
    id: "groq",
    label: "Groq",
    name: "Groq",
    apiType: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    models: ["llama-3.3-70b-versatile", "deepseek-r1-distill-llama-70b"],
    tag: "国际",
    category: "global",
    brand: "groq",
    hint: "Groq 高速推理 API"
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    name: "OpenRouter",
    apiType: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["anthropic/claude-sonnet-4-5", "openai/o3"],
    tag: "聚合",
    category: "global",
    brand: "openrouter",
    hint: "多厂商聚合路由网关，模型 ID 通常带厂商前缀"
  },
  {
    id: "together",
    label: "Together AI",
    name: "Together AI",
    apiType: "openai-compatible",
    baseUrl: "https://api.together.xyz/v1",
    models: ["deepseek-ai/DeepSeek-V3", "meta-llama/Llama-3.3-70B-Instruct-Turbo"],
    tag: "聚合",
    category: "global",
    brand: "together",
    hint: "Together AI 开源模型推理服务"
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    name: "Fireworks AI",
    apiType: "openai-compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    models: ["accounts/fireworks/models/deepseek-v3"],
    tag: "聚合",
    category: "global",
    brand: "fireworks",
    hint: "Fireworks 高吞吐推理端点"
  },
  {
    id: "azure",
    label: "Azure OpenAI",
    name: "Azure OpenAI",
    apiType: "openai",
    baseUrl: "https://YOUR-RESOURCE.openai.azure.com/openai/v1",
    models: ["gpt-4o"],
    tag: "云厂",
    category: "global",
    brand: "azure",
    hint: "请替换为您的 Azure 资源域名与部署模型名"
  },
  {
    id: "bedrock",
    label: "AWS Bedrock",
    name: "AWS Bedrock",
    apiType: "openai-compatible",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
    models: ["anthropic.claude-sonnet-4-5"],
    tag: "云厂",
    category: "global",
    brand: "bedrock",
    hint: "通常配合兼容代理或网关使用"
  },

  // ---------------- 自定义 ----------------
  {
    id: "custom",
    label: "自定义 / 中转网关",
    name: "",
    apiType: "openai-compatible",
    baseUrl: "https://",
    models: [],
    tag: "自定义",
    category: "custom",
    brand: "gateway",
    hint: "适用于公司内网 One API / New API 中转站或私有代理；不会仅因 OpenAI Compatible 协议误判为 OpenAI 品牌"
  }
];
