import { z } from 'zod';

export const VERSION = '0.1.0';
export const DEFAULT_TITLE = '新会话';
export const PERSONAL_WORKSPACE_ID = 'personal';
export const DEFAULT_CONTEXT_WINDOW = 128000;

const label = z.string().trim().min(1).max(256);
const content = z.string().min(1).max(1_000_000);
const id = z.string().min(1).max(256);
const scene = z.enum(['coding', 'triage', 'review', 'office']);
const kind = z.enum(['coding', 'personal']);
const apiType = z.enum(['openai', 'anthropic', 'openai-compatible']);
const decision = z.enum(['allow_once', 'allow_session', 'reject']);
const risk = z.enum(['L1', 'L2', 'L3']);
const transport = z.enum(['stdio', 'streamable-http', 'sse']);
const apiKey = z.string().trim().max(16384).regex(/^[\x20-\x7e\xa0-\xff]*$/u).optional();
const modelIds = z.array(label).min(1).max(128);
const baseUrl = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, '请输入无凭证的 HTTP 或 HTTPS 地址');
const mcpUrl = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
});
const mcpFields = z.object({
  command: z.string().trim().min(1).max(4096).refine(value => !value.includes('\0')).optional(),
  args: z.array(z.string().max(16384).refine(value => !value.includes('\0'))).max(128).optional(),
  env: z.record(z.string().regex(/^[^=\0]+$/u), z.string().max(16384).refine(value => !value.includes('\0'))).optional(),
  url: mcpUrl.optional(),
  headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u), z.string().max(16384)
    .regex(/^[\t\x20-\x7e\xa0-\xff]*$/u)).optional(),
});

export function isLoopbackUrl(value: string) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(value).hostname);
}

export const schemas = {
  workspace: z.object({ name: label, kind, rootPath: z.string().min(1).optional() }),
  session: z.object({ workspaceId: id, scene: scene.optional(), title: label.optional() }),
  sessionUpdate: z.object({ scene: scene.optional(), title: label.optional() }),
  compact: z.object({ providerId: id.optional(), modelId: label.optional() }),
  message: z.object({
    content: content.refine(value => Boolean(value.trim())), scene: scene.optional(),
    providerId: id.optional(), modelId: label.optional(),
    skillIds: z.array(id).max(64).optional(), attachedFiles: z.array(z.string().min(1).max(4096)).max(32).optional(),
  }),
  approval: z.object({ decision, reason: z.string().max(4096).optional() }),
  revert: z.object({ force: z.boolean().optional() }),
  provider: z.object({
    id: id.optional(), name: label, apiType, baseUrl, apiKey,
    models: modelIds, isDefault: z.boolean().optional(), isUtility: z.boolean().optional(),
  }),
  modelTest: z.object({ modelId: label.optional() }),
  modelDiscover: z.object({ providerId: id.optional(), apiType: apiType.optional(), baseUrl: baseUrl.optional(), apiKey })
    .refine(input => Boolean(input.providerId || (input.apiType && input.baseUrl))),
  magpieSync: z.object({ models: modelIds, isDefault: z.boolean().optional(), isUtility: z.boolean().optional(), baseUrl: baseUrl.optional() }),
  plugin: z.object({ enabled: z.boolean() }),
  skill: z.object({ id: id.optional(), name: label, scene, contentMd: content }),
  skillScan: z.object({ workspaceId: id.optional() }),
  skillUpdate: z.object({ enabled: z.boolean().optional(), scene: scene.optional() })
    .refine(input => input.enabled !== undefined || input.scene !== undefined),
  mcp: mcpFields.extend({ id: id.optional(), name: label, transport, riskLevel: risk.optional(), enabled: z.boolean().optional() })
    .refine(input => input.transport === 'stdio' ? Boolean(input.command) : Boolean(input.url)),
  mcpToggle: z.object({ enabled: z.boolean() }),
  memory: z.object({ scope: z.enum(['user', 'project']), workspaceId: id.optional(), title: label, content }),
};

export type Scene = z.infer<typeof scene>;
export type WorkspaceKind = z.infer<typeof kind>;
export type ApiType = z.infer<typeof apiType>;
export type Decision = z.infer<typeof decision>;
export type Input<K extends keyof typeof schemas> = z.infer<(typeof schemas)[K]>;
export type Risk = z.infer<typeof risk>;
export type Role = 'user' | 'assistant' | 'tool' | 'system';

export interface Workspace {
  id: string;
  name: string;
  kind: WorkspaceKind;
  rootPath: string | null;
  lastOpenedAt: string;
}

export interface Session {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspaceKind: WorkspaceKind;
  scene: Scene;
  title: string;
  updatedAt: string;
  stats: SessionStats;
  summaryText?: string | null;
  compactedBeforeSeq?: number;
}

export interface SessionStats {
  rounds: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  lastContextTokens: number;
  contextWindow: number;
  // 用量缺失或仍在生成时，按每四个输出字符估算。
  tokensPerSec: number;
  cacheHitRate: number;
}

export interface HistoryEvent {
  id: string;
  sessionId: string;
  seq: number;
  role: Role;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface Snapshot {
  id: string;
  turnId: string;
  filePath: string;
  isNew: boolean;
  beforeHash: string;
  afterHash: string;
  additions: number;
  deletions: number;
  diffText: string;
  reverted: boolean;
  createdAt: string;
}

export interface ModelProvider {
  id: string;
  name: string;
  apiType: ApiType;
  baseUrl: string;
  models: string[];
  isDefault: boolean;
  isUtility: boolean;
  keyCipher: string | null;
}

export interface ModelDiscoverItem {
  id: string;
  displayName: string;
  ownedBy?: string;
  isRoutingGroup?: boolean;
  contextWindow?: number;
}

export interface Plugin {
  id: string;
  name: string;
  version: string;
  source: string;
  description: string;
  enabled: boolean;
  status: string;
  lastError: string | null;
}

export interface Skill {
  id: string;
  pluginId: string | null;
  source: string;
  scene: Scene;
  name: string;
  description: string;
  installPath: string | null;
  contentMd: string;
  enabled: boolean;
}

export type DiscoveredSkill = Pick<Skill, 'id' | 'scene' | 'name' | 'description' | 'contentMd'> & {
  source: 'discovered' | 'project'; installPath: string;
};

export type McpConnection = z.infer<typeof mcpFields>;
export type McpToolSummary = { name: string; description: string };
export type McpStatus = 'idle' | 'connected' | 'error';
export interface McpServer {
  id: string;
  name: string;
  transport: z.infer<typeof transport>;
  connectionCipher?: string;
  riskLevel: Risk;
  enabled: boolean;
  status: McpStatus;
  lastError: string | null;
  tools: McpToolSummary[];
  updatedAt: string;
}

export interface Memory {
  id: string;
  scope: 'user' | 'project';
  workspaceId: string | null;
  title: string;
  content: string;
  updatedAt: string;
}

type Turn = { sessionId: string; turnId: string };
export type SseTurnMetricsPayload = Turn & { stats: SessionStats };
type SessionCompactedPayload = { sessionId: string; summaryText: string; compactedBeforeSeq: number; stats: SessionStats };
export type CompactSessionResult = SessionCompactedPayload & { compactedCount: number };

export interface StreamEvents {
  turn_started: Turn & { scene: Scene; modelId: string };
  text_delta: Turn & { delta: string };
  reasoning_delta: Turn & { delta: string };
  tool_call: Turn & { callId: string; toolName: string; args: object; riskLevel: Risk };
  tool_result: Turn & { callId: string; toolName: string; ok: boolean; summary: string; output: unknown; durationMs: number };
  approval_required: Turn & {
    approvalId: string; callId: string; toolName: string; riskLevel: 'L2' | 'L3';
    title: string; detail: string; commandOrPath: string;
  };
  approval_resolved: Turn & { approvalId: string; decision: Decision };
  snapshot_created: Turn & { snapshot: Pick<Snapshot, 'id' | 'filePath' | 'isNew' | 'additions' | 'deletions' | 'diffText'> };
  session_title_updated: { sessionId: string; title: string };
  turn_metrics: SseTurnMetricsPayload;
  session_compacted: SessionCompactedPayload;
  turn_completed: SseTurnMetricsPayload & { finishReason: 'stop' | 'aborted' };
  turn_error: Turn & { code: number; message: string };
  heartbeat: { ts: number };
}

export type Publish = <K extends keyof StreamEvents>(type: K, data: StreamEvents[K]) => void;

export interface HostBridge {
  encrypt(value: string): string;
  decrypt(ciphertext: string): string;
}

export interface RuntimeConfig {
  baseUrl: string;
  token: string;
}

export interface CreaOneHostBridge {
  getRuntimeConfig(): Promise<RuntimeConfig>;
  pickDirectory(): Promise<string | null>;
  windowControl(action: 'minimize' | 'maximize' | 'close-to-tray'): Promise<void>;
  getPlatformInfo(): Promise<{ platform: 'win32' | 'darwin' | 'linux'; version: string }>;
}
