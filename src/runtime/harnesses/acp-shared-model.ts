import { ApiError } from '../../shared/errors.ts';
import type { HarnessTurnRequest } from './types.ts';

/** 注入到 MiMo Code / OpenCode 临时配置中的共享供应商标识。 */
export const CREAONE_SHARED_PROVIDER_ID = 'creaone_shared';

/** 临时子进程持有的受限本机票据环境变量名（真实上游 API Key 永不进入子进程）。 */
export const CREAONE_SHARED_TOKEN_ENV = 'CREAONE_SHARED_MODEL_TOKEN';

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;

export {
  isSupportedOpenCodeSharedModelVersion,
  openCodeSharedModelVersionError,
  parseOpenCodeMajorVersion,
} from '../../../common/opencode-version.ts';

function normalizedChatBaseUrl(rawBaseUrl: string): string {
  const stripped = rawBaseUrl.replace(/\/+$/u, '');
  return stripped.endsWith('/v1') ? stripped : `${stripped}/v1`;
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
  const contextWindow =
    typeof route.contextWindow === 'number' && Number.isSafeInteger(route.contextWindow) && route.contextWindow > 0
      ? route.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const maxOutputTokens =
    typeof route.maxOutputTokens === 'number' && Number.isSafeInteger(route.maxOutputTokens) && route.maxOutputTokens > 0
      ? route.maxOutputTokens
      : DEFAULT_MAX_OUTPUT_TOKENS;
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
