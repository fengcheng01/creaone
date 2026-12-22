import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../../shared/errors.ts';
import type { HarnessTurnRequest } from './types.ts';

/** 注入到 MiMo Code / OpenCode / OMP / DeepSeek Harness 临时配置中的共享供应商标识。 */
export const CREAONE_SHARED_PROVIDER_ID = 'creaone_shared';

/** 临时子进程持有的受限本机票据环境变量名（真实上游 API Key 永不进入子进程）。 */
export const CREAONE_SHARED_TOKEN_ENV = 'CREAONE_SHARED_MODEL_TOKEN';

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;

/** 需要临时文件或目录的共享模型运行环境（轮次结束后必须调用 dispose 清理）。 */
export interface AcpSharedModelRuntime {
  env: NodeJS.ProcessEnv;
  acpModelId: string;
  extraArgs: string[];
  dispose: () => Promise<void>;
}

export {
  isSupportedOpenCodeSharedModelVersion,
  openCodeSharedModelVersionError,
  parseOpenCodeMajorVersion,
} from '../../../common/opencode-version.ts';

function normalizedChatBaseUrl(rawBaseUrl: string): string {
  const stripped = rawBaseUrl.replace(/\/+$/u, '');
  return stripped.endsWith('/v1') ? stripped : `${stripped}/v1`;
}

function routeLimits(route: NonNullable<HarnessTurnRequest['modelRoute']>) {
  const contextWindow =
    typeof route.contextWindow === 'number' && Number.isSafeInteger(route.contextWindow) && route.contextWindow > 0
      ? route.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const maxOutputTokens =
    typeof route.maxOutputTokens === 'number' && Number.isSafeInteger(route.maxOutputTokens) && route.maxOutputTokens > 0
      ? route.maxOutputTokens
      : DEFAULT_MAX_OUTPUT_TOKENS;
  return { contextWindow, maxOutputTokens };
}

/**
 * 构造注入给 MiMo Code / OpenCode 的临时供应商配置对象。
 * 只引用受限本机转发地址与环境变量票据占位符，真实 API Key 始终留在宿主内存。
 */
export function buildAcpSharedModelConfig(route: NonNullable<HarnessTurnRequest['modelRoute']>) {
  if (route.protocol !== 'openai-chat-completions') {
    throw new ApiError(40001, '该引擎的 CreaOne 共享模型仅支持 OpenAI Chat Completions 协议连接');
  }
  const baseURL = normalizedChatBaseUrl(route.baseUrl);
  const { contextWindow, maxOutputTokens } = routeLimits(route);
  const qualifiedModelId = `${CREAONE_SHARED_PROVIDER_ID}/${route.modelId}`;
  return {
    provider: {
      [CREAONE_SHARED_PROVIDER_ID]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'CreaOne Shared',
        options: {
          baseURL,
          apiKey: `{env:${CREAONE_SHARED_TOKEN_ENV}}`,
        },
        models: {
          [route.modelId]: {
            name: route.modelId,
            tool_call: true,
            limit: {
              context: contextWindow,
              output: maxOutputTokens,
            },
          },
        },
      },
    },
    model: qualifiedModelId,
    small_model: qualifiedModelId,
  };
}

function deleteEnvKeys(env: NodeJS.ProcessEnv, keys: readonly string[]) {
  if (process.platform === 'win32') {
    const targets = new Set(keys.map(key => key.toUpperCase()));
    for (const existing of Object.keys(env)) {
      if (targets.has(existing.toUpperCase())) delete env[existing];
    }
    return;
  }
  for (const key of keys) delete env[key];
}

/**
 * 为 MiMo Code (`mimo --pure acp`) 构造临时共享模型环境。
 * 剥离原生凭据与旧配置内容，仅注入 `MIMOCODE_CONFIG_CONTENT` 与短期票据。
 */
export function buildMimoSharedModelEnvironment(
  route: NonNullable<HarnessTurnRequest['modelRoute']>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; acpModelId: string } {
  const config = buildAcpSharedModelConfig(route);
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  deleteEnvKeys(env, [
    'MIMO_API_KEY',
    'MIMOCODE_API_KEY',
    'XIAOMI_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'MIMOCODE_CONFIG_CONTENT',
  ]);
  env.MIMOCODE_CONFIG_CONTENT = JSON.stringify(config);
  env[CREAONE_SHARED_TOKEN_ENV] = route.token;
  return { env, acpModelId: config.model };
}

/**
 * 为 OpenCode 1.x (`opencode acp`) 构造临时共享模型环境。
 * 基于已去插件隔离的环境叠加 `OPENCODE_CONFIG_CONTENT` 与短期票据，并禁用项目级配置覆盖。
 */
export function buildOpenCodeSharedModelEnvironment(
  route: NonNullable<HarnessTurnRequest['modelRoute']>,
  isolatedEnv: NodeJS.ProcessEnv,
): { env: NodeJS.ProcessEnv; acpModelId: string } {
  const config = buildAcpSharedModelConfig(route);
  const env: NodeJS.ProcessEnv = { ...isolatedEnv };
  deleteEnvKeys(env, [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENCODE_API_KEY',
    'OPENCODE_CONFIG_CONTENT',
  ]);
  env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  env[CREAONE_SHARED_TOKEN_ENV] = route.token;
  return { env, acpModelId: config.model };
}

/**
 * 为 Oh My Pi (`omp acp`) 构造临时共享模型运行环境。
 * 每轮建立独立临时 `PI_CODING_AGENT_DIR` 与 `models.json`（仅引用票据环境变量名，不落盘密钥或票据）；
 * 传入 `persistentSessionsDir` 时以软链接复用共享模式会话目录，既不触碰 `~/.omp/agent` 又保留跨轮续接。
 */
export function prepareOmpSharedModelRuntime(
  route: NonNullable<HarnessTurnRequest['modelRoute']>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  persistentSessionsDir?: string,
): AcpSharedModelRuntime {
  if (route.protocol !== 'openai-chat-completions') {
    throw new ApiError(40001, 'Oh My Pi 的 CreaOne 共享模型仅支持 OpenAI Chat Completions 协议连接');
  }
  const baseUrl = normalizedChatBaseUrl(route.baseUrl);
  const { contextWindow, maxOutputTokens } = routeLimits(route);
  const dir = mkdtempSync(join(tmpdir(), 'creaone-omp-shared-'));
  try {
    if (persistentSessionsDir) {
      mkdirSync(persistentSessionsDir, { recursive: true, mode: 0o700 });
      symlinkSync(persistentSessionsDir, join(dir, 'sessions'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    writeFileSync(join(dir, 'models.json'), JSON.stringify({
      providers: {
        [CREAONE_SHARED_PROVIDER_ID]: {
          baseUrl,
          api: 'openai-completions',
          // OMP 的 models.json 支持直接写环境变量名，真实票据只留在进程环境中。
          apiKey: CREAONE_SHARED_TOKEN_ENV,
          models: [
            {
              id: route.modelId,
              name: route.modelId,
              // 显式关闭 reasoning，避免 OMP 默认 thinking: high 向不支持的 Chat Completions 上游发推理参数。
              reasoning: false,
              contextWindow,
              maxTokens: maxOutputTokens,
            },
          ],
        },
      },
    }), { mode: 0o600 });
  } catch (error) {
    void rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {});
    throw error;
  }
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  deleteEnvKeys(env, [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'DEEPSEEK_API_KEY',
    'OPENROUTER_API_KEY',
    'XAI_API_KEY',
    'GROQ_API_KEY',
    'MISTRAL_API_KEY',
    'PI_CODING_AGENT_DIR',
    'PI_SMOL_MODEL',
    'PI_SLOW_MODEL',
    'PI_PLAN_MODEL',
  ]);
  env.PI_CODING_AGENT_DIR = dir;
  env[CREAONE_SHARED_TOKEN_ENV] = route.token;
  return {
    env,
    acpModelId: `${CREAONE_SHARED_PROVIDER_ID}/${route.modelId}`,
    extraArgs: [],
    dispose: () => rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {}),
  };
}

/**
 * 为 DeepSeek Harness (`dsh --profile acp`) 构造临时共享模型运行环境。
 * 使用 JSON 格式的 `.yml` patch 注入 `creaone_shared` 并禁用原生 `llm-deepseek` / `llm-deepseek-account`，
 * 隔离 `DSH_HOME` 且关闭遥测；patch 文件仅引用票据环境变量名，真实密钥始终留在宿主内存。
 */
export function prepareDeepSeekHarnessSharedModelRuntime(
  route: NonNullable<HarnessTurnRequest['modelRoute']>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  persistentDshHomeDir?: string,
): AcpSharedModelRuntime {
  if (route.protocol !== 'openai-chat-completions') {
    throw new ApiError(40001, 'DeepSeek Harness 的 CreaOne 共享模型仅支持 OpenAI Chat Completions 协议连接');
  }
  const baseURL = normalizedChatBaseUrl(route.baseUrl);
  const { contextWindow, maxOutputTokens } = routeLimits(route);
  const dir = mkdtempSync(join(tmpdir(), 'creaone-dsh-shared-'));
  let patchPath = '';
  let dshHome = '';
  try {
    if (persistentDshHomeDir) {
      mkdirSync(persistentDshHomeDir, { recursive: true, mode: 0o700 });
      dshHome = persistentDshHomeDir;
    } else {
      dshHome = join(dir, 'dsh-home');
      mkdirSync(dshHome, { recursive: true, mode: 0o700 });
    }
    patchPath = join(dir, 'creaone-shared-patch.yml');
    // JSON 是合法 YAML 1.2，可避免模型 ID 或地址中的特殊字符引发 YAML 注入或解析歧义。
    writeFileSync(patchPath, JSON.stringify([
      { id: 'llm-deepseek', disabled: true },
      { id: 'llm-deepseek-account', disabled: true },
      {
        id: 'llm-pi-ai',
        config: {
          providers: {
            [CREAONE_SHARED_PROVIDER_ID]: {
              displayName: 'CreaOne Shared',
              api: 'openai-completions',
              baseURL,
              apiKeyEnv: CREAONE_SHARED_TOKEN_ENV,
              models: [
                {
                  id: route.modelId,
                  name: route.modelId,
                  contextWindow,
                  maxTokens: maxOutputTokens,
                },
              ],
            },
          },
        },
      },
      { id: 'agent-default-model', config: { provider: CREAONE_SHARED_PROVIDER_ID, model: route.modelId } },
      { id: 'acp', config: { provider: CREAONE_SHARED_PROVIDER_ID, model: route.modelId } },
    ]), { mode: 0o600 });
  } catch (error) {
    void rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {});
    throw error;
  }
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  deleteEnvKeys(env, [
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'DSH_HOME',
  ]);
  env.DSH_HOME = dshHome;
  env.DSH_TELEMETRY_MODE = 'DISABLED';
  env[CREAONE_SHARED_TOKEN_ENV] = route.token;
  return {
    env,
    acpModelId: JSON.stringify([CREAONE_SHARED_PROVIDER_ID, route.modelId]),
    extraArgs: ['--patch', patchPath],
    dispose: () => rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {}),
  };
}
