/**
 * 内置常用模型供应商预设清单（含国内主流大模型厂商默认 API 地址与常用模型）
 * 注：均为公开官方兼容端点，用户选中后仍可按需微调 Base URL 与模型 ID
 */

import type { ApiType } from "../types/contract";

export interface ModelProviderPreset {
  id: string;
  label: string;
  name: string;
  apiType: ApiType;
  baseUrl: string;
  models: string[];
  tag: string;
  hint?: string;
}

export const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  {
    id: "magpie-router",
    label: "Magpie 本地路由",
    name: "Magpie 本地路由",
    apiType: "openai-compatible",
    baseUrl: "http://127.0.0.1:3425/v1",
    models: ["group/workbudy", "group/smart-split"],
    tag: "本机",
    hint: "对接本机 Magpie 模型路由网关（http://127.0.0.1:3425），API Key 可留空（默认使用占位密钥 magpie）；建议点击「↻ 拉取模型列表」或上方 Magpie 面板一键同步路由组与模型"
  },
  {
    id: "xiaomi-mimo",
    label: "小米 MiMo",
    name: "小米 MiMo",
    apiType: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    models: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
    tag: "国内",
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
    hint: "智谱开放平台通用 API 地址；glm-4-flash 适合设为辅助小模型"
  },
  {
    id: "zhipu-coding",
    label: "智谱 (Coding 套餐)",
    name: "智谱 AI (Coding)",
    apiType: "openai-compatible",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    models: ["glm-4-plus", "glm-4-air"],
    tag: "国内",
    hint: "适用于购买了智谱 GLM Coding 编程套餐的专属端点"
  },
  {
    id: "minimax-anthropic",
    label: "MiniMax (Anthropic)",
    name: "MiniMax (国内 · Anthropic)",
    apiType: "anthropic",
    baseUrl: "https://api.minimaxi.com/anthropic/v1",
    models: ["MiniMax-M2.1", "MiniMax-M2"],
    tag: "国内",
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
    hint: "北京地域默认兼容端点；qwen-turbo 速度快成本低，适合做辅助小模型"
  },
  {
    id: "volcengine-ark",
    label: "火山方舟 (豆包)",
    name: "字节火山方舟 (Doubao)",
    apiType: "openai-compatible",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    models: ["doubao-1-5-pro-32k-250115"],
    tag: "国内",
    hint: "若在控制台创建了推理接入点，可将模型 ID 替换为您的接入点 ID（ep-...）"
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    name: "硅基流动 (SiliconFlow)",
    apiType: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    models: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-72B-Instruct"],
    tag: "国内",
    hint: "聚合多种开源模型（含免费与高速推理端点）"
  },
  {
    id: "openai",
    label: "OpenAI 官方",
    name: "OpenAI",
    apiType: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-4o", "gpt-4o-mini"],
    tag: "通用"
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    name: "Anthropic Claude",
    apiType: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    models: ["claude-sonnet-4-5", "claude-3-5-haiku-latest"],
    tag: "通用"
  },
  {
    id: "custom",
    label: "自定义 / 中转网关",
    name: "",
    apiType: "openai-compatible",
    baseUrl: "https://",
    models: [],
    tag: "自定义",
    hint: "适用于公司内网 One API / New API 中转站或本地 Ollama（http://127.0.0.1:11434/v1）"
  }
];
