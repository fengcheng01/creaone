import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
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
  /** DeepSeek Harness 实际使用的 DSH_HOME，用于续接前核对持久化会话权限。 */
  dshHome?: string;
  dispose: () => Promise<void>;
}

export type DshSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type DshApprovalPolicy = 'ask' | 'never';
export type DshPermissionPresetKey = 'read-only' | 'read-only-locked' | 'workspace-write' | 'danger-full-access';

export interface DshPermissionPolicy {
  sandboxMode: DshSandboxMode;
  approvalPolicy: DshApprovalPolicy;
  presetKey: DshPermissionPresetKey;
}

const DEFAULT_DSH_POLICY: DshPermissionPolicy = {
  sandboxMode: 'read-only',
  approvalPolicy: 'ask',
  presetKey: 'read-only',
};

const VALID_DSH_SANDBOX_MODES = new Set<string>(['read-only', 'workspace-write', 'danger-full-access']);
const VALID_DSH_APPROVAL_POLICIES = new Set<string>(['ask', 'never']);
const ZSTD_MAGIC = 0xfd2fb528;

/**
 * 将 CreaOne 会话权限与 Worker 类型映射为 DSH 沙箱模式及审批策略。
 * - 只读 Worker（含 depth > 0 未显式指定 worker 的情况）：read-only + never（禁止提权）
 * - 可写 Worker：read-only + ask（所有写入强制经 CreaOne 审批与隔离工作树护栏）
 * - 普通会话：standard/缺省 => read-only + ask；workspace => workspace-write + ask；full => danger-full-access + never
 */
export function resolveDshPermissionPolicy(
  request: Pick<HarnessTurnRequest, 'depth' | 'worker' | 'permissionMode'>,
): DshPermissionPolicy {
  const depth = request.depth ?? 0;
  if (request.worker?.mode === 'read_only' || (depth > 0 && !request.worker)) {
    return { sandboxMode: 'read-only', approvalPolicy: 'never', presetKey: 'read-only-locked' };
  }
  if (request.worker?.mode === 'workspace_write') {
    return { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only' };
  }
  if (request.permissionMode === 'workspace') {
    return { sandboxMode: 'workspace-write', approvalPolicy: 'ask', presetKey: 'workspace-write' };
  }
  if (request.permissionMode === 'full') {
    return { sandboxMode: 'danger-full-access', approvalPolicy: 'never', presetKey: 'danger-full-access' };
  }
  return { ...DEFAULT_DSH_POLICY };
}

/** 构造 DSH 权限策略 patch 项（同时覆盖 sandbox-policy、approval 与 permission 预设表避免 custom 报错）。 */
export function buildDshPermissionPatchEntries(policy: DshPermissionPolicy, cwd: string) {
  return [
    { id: 'sandbox-policy', config: { mode: policy.sandboxMode, workspaceRoot: cwd } },
    { id: 'approval', config: { policy: policy.approvalPolicy } },
    {
      id: 'permission',
      config: {
        presets: {
          'read-only': {
            sandbox: 'read-only',
            approval: 'ask',
            name: 'Read-only',
            description: 'Read-only with approval',
          },
          'read-only-locked': {
            sandbox: 'read-only',
            approval: 'never',
            name: 'Read-only locked',
            description: 'Read-only without escalation',
          },
          'workspace-write': {
            sandbox: 'workspace-write',
            approval: 'ask',
            name: 'Workspace-write',
            description: 'Write in workspace',
          },
          'danger-full-access': {
            sandbox: 'danger-full-access',
            approval: 'never',
            name: 'Full access',
            description: 'Full access',
          },
        },
        defaultPreset: policy.presetKey,
      },
    },
  ];
}

/**
 * 按 RFC 8878 帧边界逐帧解压多帧拼接的 Zstandard 容器。
 * DSH 的 session.v4.jsonl.zstd 会把 header 与后续事件分帧追加；Node 内置单次解压只会停在第一帧。
 */
function decodeConcatenatedZstd(buffer: Buffer): string {
  const parts: string[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) throw new Error('truncated zstd frame magic');
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('invalid zstd frame magic');
    offset += 4;
    if (offset >= buffer.length) throw new Error('truncated zstd frame header');
    const descriptor = buffer.readUInt8(offset++);
    if ((descriptor & 0x18) !== 0) throw new Error('reserved zstd descriptor bit');
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const sizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
    const remainingHeader = (singleSegment ? 0 : 1) + dictBytes + sizeBytes;
    if (buffer.length - offset < remainingHeader) throw new Error('truncated zstd frame header fields');
    offset += remainingHeader;
    for (;;) {
      if (buffer.length - offset < 3) throw new Error('truncated zstd block header');
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 0x01) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error('reserved zstd block type');
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) throw new Error('truncated zstd block payload');
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) throw new Error('truncated zstd frame checksum');
      offset += 4;
    }
    parts.push(zstdDecompressSync(buffer.subarray(start, offset)).toString('utf8'));
  }
  return parts.join('');
}

function findDshSessionLogFile(dshHome: string, externalSessionId: string): string | null {
  if (!externalSessionId || /[\\/\0]/u.test(externalSessionId) || externalSessionId === '.' || externalSessionId === '..') {
    return null;
  }
  const sessionsRoot = join(dshHome, 'sessions');
  if (!existsSync(sessionsRoot)) return null;
  const candidateDirs: string[] = [join(sessionsRoot, externalSessionId)];
  try {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) candidateDirs.push(join(sessionsRoot, entry.name, externalSessionId));
    }
  } catch {
    return null;
  }
  let bestPath: string | null = null;
  let bestVersion = -1;
  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const match = /^session\.v(\d+)\.jsonl(?:\.zstd)?$/u.exec(name);
      if (!match) continue;
      const version = Number(match[1]);
      if (version > bestVersion || (version === bestVersion && name.endsWith('.zstd'))) {
        bestVersion = version;
        bestPath = join(dir, name);
      }
    }
  }
  return bestPath;
}

/**
 * 读取 DSH 持久化会话日志中最后生效的沙箱模式与审批策略。
 * 任何文件缺失、路径非法、帧损坏或缺少任一字段均保守返回 null（fail-closed）。
 */
export function inspectDshPersistedSessionPolicy(
  dshHome: string,
  externalSessionId: string,
): { sandboxMode: DshSandboxMode; approvalPolicy: DshApprovalPolicy } | null {
  const filePath = findDshSessionLogFile(dshHome, externalSessionId);
  if (!filePath) return null;
  try {
    const raw = readFileSync(filePath);
    const text = filePath.endsWith('.zstd') ? decodeConcatenatedZstd(raw) : raw.toString('utf8');
    let sandboxMode: DshSandboxMode | undefined;
    let approvalPolicy: DshApprovalPolicy | undefined;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = JSON.parse(trimmed) as { type?: unknown; data?: { mode?: unknown; policy?: unknown } };
      if (event.type === 'sandbox/mode' && typeof event.data?.mode === 'string' && VALID_DSH_SANDBOX_MODES.has(event.data.mode)) {
        sandboxMode = event.data.mode as DshSandboxMode;
      } else if (
        event.type === 'approval/policy' &&
        typeof event.data?.policy === 'string' &&
        VALID_DSH_APPROVAL_POLICIES.has(event.data.policy)
      ) {
        approvalPolicy = event.data.policy as DshApprovalPolicy;
      }
    }
    if (!sandboxMode || !approvalPolicy) return null;
    return { sandboxMode, approvalPolicy };
  } catch {
    return null;
  }
}

/** 核对 DSH 持久化会话权限是否与当前轮次要求完全一致（无法确认时返回 false）。 */
export function dshSessionPolicyMatches(
  persisted: { sandboxMode?: string; approvalPolicy?: string } | null,
  expected: DshPermissionPolicy,
): boolean {
  return Boolean(
    persisted &&
    persisted.sandboxMode === expected.sandboxMode &&
    persisted.approvalPolicy === expected.approvalPolicy,
  );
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
 * 使用 JSON 格式的 `.yml` patch 注入 `creaone_shared`、显式锁定沙箱/审批策略并禁用原生 `llm-deepseek` / `llm-deepseek-account`，
 * 隔离 `DSH_HOME` 且关闭遥测；patch 文件仅引用票据环境变量名，真实密钥始终留在宿主内存。
 */
export function prepareDeepSeekHarnessSharedModelRuntime(
  route: NonNullable<HarnessTurnRequest['modelRoute']>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  persistentDshHomeDir?: string,
  options: { cwd?: string; policy?: DshPermissionPolicy } = {},
): AcpSharedModelRuntime {
  if (route.protocol !== 'openai-chat-completions') {
    throw new ApiError(40001, 'DeepSeek Harness 的 CreaOne 共享模型仅支持 OpenAI Chat Completions 协议连接');
  }
  const baseURL = normalizedChatBaseUrl(route.baseUrl);
  const { contextWindow, maxOutputTokens } = routeLimits(route);
  const policy = options.policy ?? DEFAULT_DSH_POLICY;
  const workspaceRoot = options.cwd || process.cwd();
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
      ...buildDshPermissionPatchEntries(policy, workspaceRoot),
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
  env.DSH_PERMISSION_MODE = policy.sandboxMode;
  env.DSH_TELEMETRY_MODE = 'DISABLED';
  env[CREAONE_SHARED_TOKEN_ENV] = route.token;
  return {
    env,
    acpModelId: JSON.stringify([CREAONE_SHARED_PROVIDER_ID, route.modelId]),
    extraArgs: ['--patch', patchPath],
    dshHome,
    dispose: () => rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {}),
  };
}

/**
 * 为原生 DeepSeek Harness (`dsh --profile acp`) 构造仅覆盖权限策略的临时运行环境。
 * 保留用户原生 `DSH_HOME`、原生凭据与插件，不禁用 `llm-deepseek`，仅按 CreaOne 策略锁定沙箱与审批。
 */
export function prepareDeepSeekHarnessNativeRuntime(
  baseEnv: NodeJS.ProcessEnv,
  cwd: string,
  policy: DshPermissionPolicy,
): AcpSharedModelRuntime {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-dsh-native-'));
  const patchPath = join(dir, 'creaone-permission-patch.yml');
  try {
    writeFileSync(patchPath, JSON.stringify(buildDshPermissionPatchEntries(policy, cwd)), { mode: 0o600 });
  } catch (error) {
    void rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {});
    throw error;
  }
  const env: NodeJS.ProcessEnv = { ...baseEnv, DSH_PERMISSION_MODE: policy.sandboxMode };
  const dshHome = baseEnv.DSH_HOME || join(baseEnv.HOME || baseEnv.USERPROFILE || homedir(), '.dsh');
  return {
    env,
    acpModelId: '',
    extraArgs: ['--patch', patchPath],
    dshHome,
    dispose: () => rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {}),
  };
}
