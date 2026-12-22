import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { open, readdir, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import { ApiError } from '../../shared/errors.ts';
import type { HarnessTurnRequest } from './types.ts';

const zstdDecompressAsync = promisify(zstdDecompress);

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
const KNOWN_DSH_PERMISSION_PRESETS: Record<
  DshPermissionPresetKey,
  { sandboxMode: DshSandboxMode; approvalPolicies: readonly DshApprovalPolicy[] }
> = {
  'read-only': { sandboxMode: 'read-only', approvalPolicies: ['ask'] },
  'read-only-locked': { sandboxMode: 'read-only', approvalPolicies: ['ask', 'never'] },
  'workspace-write': { sandboxMode: 'workspace-write', approvalPolicies: ['ask'] },
  'danger-full-access': { sandboxMode: 'danger-full-access', approvalPolicies: ['ask', 'never'] },
};
const ZSTD_MAGIC = 0xfd2fb528;

/** DSH 审批闸门插件文件名（写入临时目录并与 --patch 同级，轮次结束后自动清理）。 */
export const DSH_APPROVAL_GATE_PLUGIN_FILE = 'creaone-approval-gate.mjs';

/** DSH 进程内不可纳入 CreaOne 审批闸门审计的插件清单，启动时统一禁用。 */
export const DSH_DISABLED_BYPASS_PLUGIN_IDS = [
  'tool-plugin-manager',
  'tool-workflow',
  'workflow-ptc',
  'ptc-runtime',
  'tool-registry-ptc',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-agent-team',
] as const;

/** DSH 持久化会话策略有界异步扫描参数。 */
export interface DshSessionPolicyInspectOptions {
  maxFileBytes?: number;
  maxFrameBytes?: number;
  maxFrameDecompressedBytes?: number;
  maxTotalDecompressedBytes?: number;
  maxFrames?: number;
}

const DEFAULT_DSH_INSPECT_LIMITS: Required<DshSessionPolicyInspectOptions> = {
  maxFileBytes: 64 * 1024 * 1024,
  maxFrameBytes: 8 * 1024 * 1024,
  maxFrameDecompressedBytes: 16 * 1024 * 1024,
  maxTotalDecompressedBytes: 64 * 1024 * 1024,
  maxFrames: 16_384,
};

/**
 * 将 CreaOne 会话权限与 Worker 类型映射为 DSH 沙箱模式及审批策略。
 * DSH 的 ApprovalService 在 approvalPolicy === 'never' 时会直接拒绝所有 ask 请求而不发送 ACP 审批，
 * 因此所有模式均统一使用 approvalPolicy: 'ask'，配合 creaone-approval-gate 插件将工具调用送入 CreaOne 裁决：
 * - 只读 Worker（含 depth > 0 未显式指定 worker 的情况）：read-only + ask（插件硬拒绝写操作与提权，CreaOne 仅放行 L1 只读命令）
 * - 可写 Worker：read-only + ask（所有写入与命令强制经 CreaOne 审批与隔离工作树护栏）
 * - 普通会话：standard/缺省 => read-only + ask；workspace => workspace-write + ask；full => danger-full-access + ask
 */
export function resolveDshPermissionPolicy(
  request: Pick<HarnessTurnRequest, 'depth' | 'worker' | 'permissionMode'>,
): DshPermissionPolicy {
  const depth = request.depth ?? 0;
  if (request.worker?.mode === 'read_only' || (depth > 0 && !request.worker)) {
    return { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only-locked' };
  }
  if (request.worker?.mode === 'workspace_write') {
    return { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only' };
  }
  if (request.permissionMode === 'workspace') {
    return { sandboxMode: 'workspace-write', approvalPolicy: 'ask', presetKey: 'workspace-write' };
  }
  if (request.permissionMode === 'full') {
    return { sandboxMode: 'danger-full-access', approvalPolicy: 'ask', presetKey: 'danger-full-access' };
  }
  return { ...DEFAULT_DSH_POLICY };
}

/** 生成注入到 DSH 的 CreaOne 工具执行前审批闸门插件源码（ESM）。 */
export function buildDshApprovalGatePluginSource(): string {
  return `import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export const name = 'creaone-approval-gate';
export const inject = ['tools'];

const READ_ONLY_NO_PATH_TOOLS = new Set(['todo_write']);
const READ_ONLY_WORKSPACE_TOOLS = new Set(['read', 'grep', 'glob', 'ls', 'list_dir', 'find']);
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'cmd', 'shell', 'run_shell', 'run_command']);
const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'move_file',
  'notebook_edit',
]);
const CWD_KEYS = [
  'cwd',
  'Cwd',
  'workdir',
  'workDir',
  'work_dir',
  'workingDirectory',
  'working_directory',
  'directory',
  'Directory',
  'dir',
  'Dir',
];
const PATH_KEYS = [
  'path',
  'file_path',
  'filePath',
  'filepath',
  ...CWD_KEYS,
  'root',
  'target',
];

function isInsideRoot(root, candidate) {
  const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = relative(normalizedRoot, normalizedCandidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function realHostPath(target) {
  let current = target;
  for (;;) {
    try {
      return resolve(realpathSync(current), relative(current, target));
    } catch (error) {
      const parent = dirname(current);
      if (parent === current) return null;
      const code = error && typeof error === 'object' ? error.code : '';
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      current = parent;
    }
  }
}

function resolveRealRoot(workspaceRoot) {
  return realHostPath(resolve(workspaceRoot)) ?? resolve(workspaceRoot);
}

function expandHomePath(rawPath) {
  const match = /^(?:~|\\$(?:HOME|USERPROFILE)|\\$env:(?:HOME|USERPROFILE)|\\$\\{(?:env:)?(?:HOME|USERPROFILE)\\}|%HOMEDRIVE%%HOMEPATH%|%(?:USERPROFILE|HOMEPATH)%)(?=$|[\\\\/])/i.exec(rawPath);
  return match ? homedir() + rawPath.slice(match[0].length) : rawPath;
}

function extractValues(args, keys) {
  const values = [];
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) values.push(val.trim());
  }
  return values;
}

function extractPaths(args) {
  const paths = extractValues(args, PATH_KEYS);
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) {
      if (typeof item === 'string' && item.trim()) paths.push(item.trim());
    }
  }
  return paths;
}

function allPathsWithinWorkspace(workspaceRoot, paths) {
  if (!workspaceRoot) return false;
  const resolvedRoot = resolve(workspaceRoot);
  const realRoot = resolveRealRoot(resolvedRoot);
  for (const rawPath of paths) {
    if (rawPath.includes('\\0')) return false;
    const expanded = expandHomePath(rawPath);
    const target = resolve(realRoot, expanded);
    if (!isInsideRoot(resolvedRoot, target) && !isInsideRoot(realRoot, target)) return false;
    const realTarget = realHostPath(target);
    if (!realTarget || !isInsideRoot(realRoot, realTarget)) return false;
  }
  return true;
}

export function apply(ctx, config) {
  const workspaceRoot = typeof config?.workspaceRoot === 'string' ? config.workspaceRoot : '';
  const readOnlyWorker = config?.readOnlyWorker === true;
  ctx.on('tools/pre-execute', async (exec, next) => {
    const tool = String(exec?.name || '').toLowerCase();
    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
    const requestedSandbox = typeof args.sandbox_permissions === 'string' && args.sandbox_permissions.trim().length > 0;
    if (requestedSandbox) {
      if (readOnlyWorker) {
        return { kind: 'deny', reason: '只读任务禁止权限升级' };
      }
      return { kind: 'ask', reason: 'CreaOne approval required for sandbox escalation' };
    }
    if (readOnlyWorker && WRITE_TOOLS.has(tool)) {
      return { kind: 'deny', reason: '只读任务禁止修改文件' };
    }
    if (readOnlyWorker && SHELL_TOOLS.has(tool)) {
      const cwds = extractValues(args, CWD_KEYS);
      if (cwds.length > 0 && !allPathsWithinWorkspace(workspaceRoot, cwds)) {
        return { kind: 'deny', reason: '只读任务禁止在工作区外执行命令' };
      }
    }
    if (READ_ONLY_NO_PATH_TOOLS.has(tool)) {
      return next();
    }
    if (READ_ONLY_WORKSPACE_TOOLS.has(tool)) {
      if (allPathsWithinWorkspace(workspaceRoot, extractPaths(args))) {
        return next();
      }
      return { kind: 'ask', reason: 'CreaOne approval required for outside-workspace read' };
    }
    return { kind: 'ask', reason: 'CreaOne approval required for tool: ' + tool };
  }, { prepend: true });
}
`;
}

/** 构造 DSH 权限策略 patch 项（覆盖沙箱、审批预设、禁用不可审计插件并挂载审批闸门插件）。 */
export function buildDshPermissionPatchEntries(policy: DshPermissionPolicy, cwd: string) {
  return [
    ...DSH_DISABLED_BYPASS_PLUGIN_IDS.map(id => ({ id, disabled: true })),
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
            approval: 'ask',
            name: 'Read-only locked',
            description: 'Read-only worker gated by CreaOne',
          },
          'workspace-write': {
            sandbox: 'workspace-write',
            approval: 'ask',
            name: 'Workspace-write',
            description: 'Write in workspace with CreaOne gate',
          },
          'danger-full-access': {
            sandbox: 'danger-full-access',
            approval: 'ask',
            name: 'Full access',
            description: 'Full access with CreaOne guardrails',
          },
        },
        defaultPreset: policy.presetKey,
      },
    },
    {
      insert: [
        {
          id: 'creaone-approval-gate',
          name: `./${DSH_APPROVAL_GATE_PLUGIN_FILE}`,
          config: {
            workspaceRoot: cwd,
            readOnlyWorker: policy.presetKey === 'read-only-locked',
          },
        },
      ],
    },
  ];
}

async function readExactBytes(
  handle: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<Buffer | null> {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, position + total);
    if (bytesRead === 0) return null;
    total += bytesRead;
  }
  return buffer;
}

/** 仅按 RFC 8878 帧与块头部探测单帧边界（不把整个文件读入内存），超限或损坏返回 null。 */
async function probeZstdFrameEnd(
  handle: Awaited<ReturnType<typeof open>>,
  startOffset: number,
  fileSize: number,
  maxFrameBytes: number,
): Promise<number | null> {
  let offset = startOffset;
  if (fileSize - offset < 5) return null;
  const prefix = await readExactBytes(handle, offset, 5);
  if (!prefix) return null;
  if (prefix.readUInt32LE(0) !== ZSTD_MAGIC) return null;
  const descriptor = prefix.readUInt8(4);
  if ((descriptor & 0x18) !== 0) return null;
  const contentSizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const checksum = (descriptor & 0x04) !== 0;
  const dictFlag = descriptor & 0x03;
  const dictBytes = dictFlag === 3 ? 4 : dictFlag;
  const sizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
  const remainingHeader = (singleSegment ? 0 : 1) + dictBytes + sizeBytes;
  offset += 5 + remainingHeader;
  if (offset > fileSize || offset - startOffset > maxFrameBytes) return null;

  const blockHeaderBuf = Buffer.allocUnsafe(3);
  for (;;) {
    if (fileSize - offset < 3) return null;
    const { bytesRead } = await handle.read(blockHeaderBuf, 0, 3, offset);
    if (bytesRead !== 3) return null;
    offset += 3;
    const blockHeader = blockHeaderBuf.readUIntLE(0, 3);
    const lastBlock = (blockHeader & 0x01) !== 0;
    const blockType = (blockHeader >>> 1) & 0x03;
    const blockSize = blockHeader >>> 3;
    if (blockType === 3) return null;
    const payloadBytes = blockType === 1 ? 1 : blockSize;
    offset += payloadBytes;
    if (offset > fileSize || offset - startOffset > maxFrameBytes) return null;
    if (lastBlock) break;
  }
  if (checksum) {
    offset += 4;
    if (offset > fileSize || offset - startOffset > maxFrameBytes) return null;
  }
  return offset;
}

function applyPolicyLine(
  rawLine: string,
  state: { sandboxMode?: DshSandboxMode; approvalPolicy?: DshApprovalPolicy; preset?: DshPermissionPresetKey },
): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  const event = parsed as { type?: unknown; data?: { mode?: unknown; policy?: unknown; preset?: unknown } };
  if (event.type === 'sandbox/mode') {
    if (typeof event.data?.mode !== 'string' || !VALID_DSH_SANDBOX_MODES.has(event.data.mode)) {
      return false;
    }
    state.sandboxMode = event.data.mode as DshSandboxMode;
  } else if (event.type === 'approval/policy') {
    if (typeof event.data?.policy !== 'string' || !VALID_DSH_APPROVAL_POLICIES.has(event.data.policy)) {
      return false;
    }
    state.approvalPolicy = event.data.policy as DshApprovalPolicy;
  } else if (event.type === 'permission/preset') {
    if (typeof event.data?.preset !== 'string' || !Object.hasOwn(KNOWN_DSH_PERMISSION_PRESETS, event.data.preset)) {
      return false;
    }
    state.preset = event.data.preset as DshPermissionPresetKey;
  }
  return true;
}

async function findDshSessionLogFile(dshHome: string, externalSessionId: string): Promise<string | null> {
  if (!externalSessionId || /[\\/\0]/u.test(externalSessionId) || externalSessionId === '.' || externalSessionId === '..') {
    return null;
  }
  const sessionsRoot = join(dshHome, 'sessions');
  if (!existsSync(sessionsRoot)) return null;
  const candidateDirs: string[] = [join(sessionsRoot, externalSessionId)];
  try {
    for (const entry of await readdir(sessionsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) candidateDirs.push(join(sessionsRoot, entry.name, externalSessionId));
    }
  } catch {
    return null;
  }
  let bestPath: string | null = null;
  let bestVersion = -1;
  for (const dir of candidateDirs) {
    let names: string[];
    try {
      names = await readdir(dir);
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
 * 异步、有界地读取 DSH 持久化会话日志中最后生效的沙箱模式与审批策略。
 * 使用逐帧/分块读取并把 Zstd 解压放到 libuv 线程池，避免阻塞事件循环或造成高内存尖峰。
 * 任何文件缺失、路径非法、超界、帧损坏或缺少任一字段均保守返回 null（fail-closed）。
 */
export async function inspectDshPersistedSessionPolicy(
  dshHome: string,
  externalSessionId: string,
  options: DshSessionPolicyInspectOptions = {},
): Promise<{ sandboxMode: DshSandboxMode; approvalPolicy: DshApprovalPolicy } | null> {
  const limits = { ...DEFAULT_DSH_INSPECT_LIMITS, ...options };
  const filePath = await findDshSessionLogFile(dshHome, externalSessionId);
  if (!filePath) return null;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > limits.maxFileBytes) return null;
    handle = await open(filePath, 'r');
    const state: { sandboxMode?: DshSandboxMode; approvalPolicy?: DshApprovalPolicy; preset?: DshPermissionPresetKey } = {};
    let remainder = '';
    const consumeText = (chunk: string): boolean => {
      const combined = remainder + chunk;
      let lineStart = 0;
      for (;;) {
        const newline = combined.indexOf('\n', lineStart);
        if (newline < 0) break;
        if (!applyPolicyLine(combined.slice(lineStart, newline), state)) return false;
        lineStart = newline + 1;
      }
      remainder = combined.slice(lineStart);
      return remainder.length <= limits.maxFrameDecompressedBytes;
    };

    if (filePath.endsWith('.zstd')) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let offset = 0;
      let frames = 0;
      let totalDecompressed = 0;
      while (offset < info.size) {
        if (++frames > limits.maxFrames) return null;
        const frameEnd = await probeZstdFrameEnd(handle, offset, info.size, limits.maxFrameBytes);
        if (frameEnd === null) return null;
        const frameBuf = await readExactBytes(handle, offset, frameEnd - offset);
        if (!frameBuf) return null;
        const decompressed = await zstdDecompressAsync(frameBuf, {
          maxOutputLength: limits.maxFrameDecompressedBytes,
        });
        totalDecompressed += decompressed.length;
        if (totalDecompressed > limits.maxTotalDecompressedBytes) return null;
        if (!consumeText(decoder.decode(decompressed, { stream: true }))) return null;
        offset = frameEnd;
      }
      const tail = decoder.decode();
      if (tail && !consumeText(tail)) return null;
    } else {
      const chunkSize = 64 * 1024;
      const chunkBuf = Buffer.allocUnsafe(chunkSize);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let offset = 0;
      while (offset < info.size) {
        const toRead = Math.min(chunkSize, info.size - offset);
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        if (!consumeText(decoder.decode(chunkBuf.subarray(0, bytesRead), { stream: offset < info.size }))) {
          return null;
        }
      }
    }

    if (remainder && !applyPolicyLine(remainder, state)) return null;
    if (!state.sandboxMode || !state.approvalPolicy) return null;
    if (state.preset) {
      const expected = KNOWN_DSH_PERMISSION_PRESETS[state.preset];
      if (expected.sandboxMode !== state.sandboxMode || !expected.approvalPolicies.includes(state.approvalPolicy)) {
        return null;
      }
    }
    return { sandboxMode: state.sandboxMode, approvalPolicy: state.approvalPolicy };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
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
    // 与 patch 同级写入 CreaOne 工具执行前审批闸门插件，轮次结束随临时目录一并清理。
    writeFileSync(join(dir, DSH_APPROVAL_GATE_PLUGIN_FILE), buildDshApprovalGatePluginSource(), { mode: 0o600 });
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
    writeFileSync(join(dir, DSH_APPROVAL_GATE_PLUGIN_FILE), buildDshApprovalGatePluginSource(), { mode: 0o600 });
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
