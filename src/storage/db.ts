import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseConnection, type DatabaseConnectionOptions } from './database-connection.ts';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import {
  agentConfigPatchSchema, agentConfigSchema, computerUseConfigPatchSchema, computerUseConfigSchema, DEFAULT_AGENT_CONFIG,
  DEFAULT_COMPUTER_USE_CONFIG, DEFAULT_CONTEXT_WINDOW, DEFAULT_DESKTOP_CONFIG, DEFAULT_SCENES, DEFAULT_TITLE,
  migrateComputerUseConfig, sameVisionModelTarget,
  DEFAULT_UPDATE_CONFIG, DEFAULT_COST_DISPLAY_CONFIG, activeWorkflowStatuses,
  costDisplayConfigPatchSchema, costDisplayConfigSchema,
  desktopConfigPatchSchema, desktopConfigSchema, NATIVE_HARNESS, orchestrationProfileSchema,
  PERSONAL_WORKSPACE_ID, reviewChecklistSchema, schemas, skillMatchSchema, updateConfigSchema, workflowGraphsStateSchema,
} from '../shared/contract.ts';
import type {
  AgentModelConnection, AgentModelConnectionInput, AgentRuntimeConfig, AgentTaskRecord, ComputerUseConfig, ComputerUseConfigPatchInput, CostDisplayConfig, CostDisplayConfigPatch, CreateAcpHarnessInput, DeferredTurnActivitySummary, DesktopConfig, DesktopConfigPatch, DiscoveredSkill, ExtensionsData, GitCheckpoint, GitCheckpointFile, HarnessId, HarnessSwitchedPayload, HistoryEvent, HistoryPage,
  ExternalSessionCapturedMessage, ExternalSessionHarness, ExternalSessionMessage, HarnessInfo, HarnessRuntimeConfig, HostBridge, Input, McpConnection, McpServer, Memory, MemoryPatch, ModelProvider, ModelReasoningConfigMap,
  Plugin, Role, SavedReview, SaveWorkspaceProjectActionsInput, ScanSkillsResult, Scene, SceneConfig, SceneCreateInput, SceneUpdateInput, Session, SessionActivity, SessionStats, TurnActivityPage, WorkflowRunStatus, PendingApprovalRecord, PendingApprovalTarget,
  Skill, TeamBundleConfig, UpdateConfig, UpdateHarnessConfigInput, Workspace, WorkspaceProjectActionsConfig,
  CreateWorkflowGraphInput, OrchestrationProfile, OrchestrationProfilePatch, UpdateWorkflowGraphInput,
  TaskHistory, TaskHistoryIssue, TaskHistoryRange, TaskHistoryRecord, TaskHistoryStatus, TaskHistorySummary, TaskHistoryTrendPoint, TaskUsage,
  WorkflowAttachmentRef, WorkflowGraphRecord, WorkflowGraphsState, WorkflowRun, WorkflowStageRecord, SessionHandoffSelection,
  UtilityModelTarget, UtilityUsageLogEntry, UtilityUsageStatus, UtilityUsageSummary,
  StoredVisionCapabilityRecord, AgentModelProtocol,
  ModelDependencyItem, ModelLifecycleState, ModelPricingRecord, ModelSpecOverrideRecord,
  RawProviderPricingMetadata,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { aggregateToolCallCapabilities } from '../shared/mcp-tool-meta.ts';
import {
  TASK_HISTORY_EXPORT_MAX_BYTES, TASK_HISTORY_EXPORT_MAX_RECORDS, TASK_HISTORY_PAGE_SIZE,
  encodeTaskHistoryCursor, isTaskHistoryIssue, isTaskHistoryStatus, normalizeTaskHistoryQuery,
  taskHistoryCsvHeader, taskHistoryCsvRow, taskHistoryRangeMs, taskHistorySearchTerms,
  taskHistoryTrendLayout, taskIssueLabels, type TaskHistoryCursor,
} from '../../common/task-history.ts';
import { WORKFLOW_INTERRUPTED_MESSAGE } from '../../common/workflow-recovery.ts';
import { isClaudeCodeInternalTranscriptMessage } from '../../common/claude-transcript.ts';
import {
  DISCOVERED_CTX_TTL_MS, isContextWindowSource, normalizeContextWindowTokens,
  type ModelConnectionMetadata,
} from '../shared/context-window.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import { validateAppShortcutConfig } from '../shared/shortcuts.ts';
import { clipContextText } from '../../common/context-text.ts';
import {
  DEFAULT_ORCHESTRATION_PROFILE, LEGACY_ORCHESTRATION_PRESETS, mapOrchestrationRoles, ORCHESTRATION_PRESETS, presetRoleConfigs,
  resolveAutonomousConfig,
} from '../shared/orchestration-profile.ts';
import { createBuiltinWorkflowGraph, extractProfilePatchFromGraph, syncGraphWithProfile, validateWorkflowGraph } from '../shared/workflow-graph.ts';
import { canonicalDirectory } from '../platform/paths.ts';
import { compactPayload } from './artifact-view.ts';
import { matchLogs } from './log-search.ts';
import { indexFileSources } from './file-sources.ts';
import { migrate } from './schema.ts';
import { normalizeExplicitReasoningLevels } from '../shared/reasoning-capabilities.ts';

const interruptedWorkflow = WORKFLOW_INTERRUPTED_MESSAGE;
const conversationOutputWarning = /^\s*(?:warn(?:ing)?\b|\[warn(?:ing)?\]|⚠)/iu;
const conversationOutputZeroFailure = /\b(?:0|zero|no)\s+(?:errors?|failures?|failed(?:\s+(?:tests?|cases?))?|exceptions?)\b|(?<!\d)0\s*(?:个|项)?\s*(?:错误|失败|异常)|(?:零|无|没有)\s*(?:个|项)?\s*(?:错误|失败|异常)/giu;
const conversationOutputDetailedFailure = /\b[A-Z][A-Za-z0-9_]*(?:Error|Exception)\b|\bpanicked\b|\bpanic\s*:|\berror(?:\s*\[[A-Z]+\d+\])?\s*:|\berror\s+(?:TS|CS)\d+\b|\b(?:npm\s+ERR!|ERR_[A-Z0-9_]+)\b|\b(?:ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EADDRINUSE|EADDRNOTAVAIL|ENOSPC|ENOMEM|EMFILE|ENFILE|EBUSY|EAGAIN|EINVAL|EISDIR|ENOTDIR|EEXIST|EROFS|EPIPE|EIO|EBADF|EFAULT|ENOTEMPTY|ENAMETOOLONG|ELOOP)\b(?=\s*:)/u;
const conversationOutputStrongFailure = /(?:^\s*---\s*FAIL\b|^\s*FAIL(?:ED)?\b|\bnot ok\s+\d+\b)/u;
const conversationOutputGenericFailure = /(?:(?:^|\b)(?:error|errors|failed|failing|failure|exception|panic|assert(?:ion)?(?:error)?|timeout|timed out|not ok)\b|[✖✗]|错误|失败|异常|超时)/iu;

/** 只为失败工具结果提取有界诊断；超长输出仅扫描首尾完整行，避免把边界残片当作原文外送。 */
function conversationFailureEvidence(head: string | null, tail: string | null) {
  if (head === null) return { line: '', score: 0 };
  const headLines = head.split(/\r?\n/u);
  const lines = tail === null
    ? headLines
    : [...headLines.slice(0, -1), ...tail.split(/\r?\n/u).slice(1)];
  let firstRaw = '';
  let bestLine = '';
  let bestScore = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const remaining = line.replace(conversationOutputZeroFailure, '');
    const detailed = conversationOutputDetailedFailure.exec(remaining);
    const strong = detailed ? null : conversationOutputStrongFailure.exec(remaining);
    const generic = detailed || strong ? null : conversationOutputGenericFailure.exec(remaining);
    if (conversationOutputWarning.test(line) && !detailed && !strong) continue;
    if (remaining !== line && !detailed && !strong && !generic) continue;
    if (!firstRaw) firstRaw = line;
    const score = detailed ? 4 : strong ? 3 : generic ? 2 : 0;
    if (score > bestScore) {
      bestLine = line;
      bestScore = score;
    }
  }
  if (!bestLine && !firstRaw) return { line: '', score: 0 };
  // 先在完整行上脱敏，再截取诊断窗口，避免窗口边界切开环境密钥后漏过匹配。
  const safeLine = redactSensitiveText(bestLine || firstRaw);
  const detailed = conversationOutputDetailedFailure.exec(safeLine);
  const strong = detailed ? null : conversationOutputStrongFailure.exec(safeLine);
  const generic = detailed || strong ? null : conversationOutputGenericFailure.exec(safeLine);
  const score = detailed ? 4 : strong ? 3 : generic ? 2 : 0;
  const match = detailed ?? strong ?? generic;
  const index = Math.max(0, (match?.index ?? 0) - 120);
  return { line: safeLine.slice(index, index + 400), score: bestScore ? score : 0 };
}

// 已有新轮次时，延迟补写的旧错误只用于回放和任务历史。
const currentTurnState = `type IN ('turn_started','turn_completed','turn_error')
  AND (type != 'turn_error' OR payload_json ->> 'historical' IS NOT 1)`;

export interface StoredHarnessProbe {
  fingerprint: string;
  info: HarnessInfo;
}

export interface TaskHistoryCsvResult {
  csv: string;
  records: number;
  total: number;
  truncated: boolean;
  generatedAt: string;
}

export interface PendingWorktreeCleanupRecord {
  id: string;
  sessionId: string;
  kind: 'worker_worktree' | 'run_worktree' | 'checkpoints' | 'session_dir';
  repoRoot: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  expectedRepoId: string | null;
  expectedWorktreeId: string | null;
  expectedDetached: boolean;
  strictDirectoryOwnership: boolean;
  requireRepoWhenAbsent: boolean;
  runId: string | null;
  lastError: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

type TaskHistoryRow = {
  id: string;
  sessionId: string;
  sessionTitle: string;
  workspaceName: string;
  turnId: string;
  prompt: string | null;
  status: TaskHistoryStatus;
  updatedAt: string;
  usageJson: string | null;
  workflowId: string | null;
  workflowStatus: WorkflowRunStatus | null;
  round: number | null;
  message: string | null;
  errorCategory?: string | null;
  eventType: string | null;
  interrupted: number | null;
  limited: number | null;
  sourceKind?: 'workflow' | 'dag' | 'turn';
  issue: TaskHistoryIssue | null;
};

// 出错文本可能包含命令或本地路径。活动列表只返回归类。
function activityIssue(message: string | null, workflow: boolean, errorCategory?: string | null): SessionActivity['issue'] {
  if (errorCategory === 'auth') return 'access';
  if (errorCategory === 'quota') return 'quota';
  if (errorCategory === 'network') return 'network';
  if (errorCategory === 'context_overflow') return 'context';
  if (errorCategory === 'empty_result' || errorCategory === 'outcome_unknown' || errorCategory === 'process' || errorCategory === 'model' || errorCategory === 'api') {
    return workflow ? 'workflow' : 'execution';
  }
  const text = message ?? '';
  if (/超时|timeout|timed out/iu.test(text)) return 'timeout';
  if (/上下文|context length|context window/iu.test(text)) return 'context';
  if (/配额|额度|预算|限流|余额|429|rate limit|quota/iu.test(text)) return 'quota';
  if (/权限|认证|登录|密钥|api key|401|403|unauthorized|forbidden/iu.test(text)) return 'access';
  if (/网络|连接|network|fetch failed|econn|enotfound/iu.test(text)) return 'network';
  return workflow ? 'workflow' : 'execution';
}

function activityUsage(json: string | null | undefined): SessionActivity['usage'] | undefined {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as Partial<NonNullable<SessionActivity['usage']>>;
    const number = (input: unknown) => typeof input === 'number' && Number.isFinite(input) ? input : 0;
    const costSummary = value.costSummary && typeof value.costSummary === 'object' ? value.costSummary : undefined;
    const knownCostUsd = typeof value.knownCostUsd === 'number' && Number.isFinite(value.knownCostUsd) ? value.knownCostUsd : undefined;
    const costStatus = typeof value.costStatus === 'string' ? value.costStatus : undefined;
    return {
      elapsedMs: number(value.elapsedMs),
      calls: number(value.calls),
      inputTokens: number(value.inputTokens),
      outputTokens: number(value.outputTokens),
      partialCalls: number(value.partialCalls),
      timeLimitMs: number(value.timeLimitMs),
      tokenLimit: number(value.tokenLimit),
      ...(costSummary ? { costSummary } : {}),
      ...(knownCostUsd !== undefined ? { knownCostUsd } : {}),
      ...(costStatus ? { costStatus } : {}),
    };
  } catch {
    return undefined;
  }
}

function promptExcerpt(value: string | null): string {
  const text = (value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > 160 ? text.slice(0, 159) + '…' : text;
}

const now = () => new Date().toISOString();
const workspaceColumns = 'id, name, kind, root_path AS rootPath, last_opened_at AS lastOpenedAt';
const sessionColumns = 's.id, s.workspace_id AS workspaceId, w.name AS workspaceName, w.kind AS workspaceKind, s.scene, s.title, ' +
  's.permission_mode AS permissionMode, s.prefer_work_browser AS preferWorkBrowser, ' +
  's.pinned AS pinned, s.pinned_at AS pinnedAt, s.agent_keep_alive AS agentKeepAlive, ' +
  's.updated_at AS updatedAt, s.summary_text AS summaryText, ' +
  's.compacted_before_seq AS compactedBeforeSeq, s.stats_json AS statsJson, ' +
  's.active_harness AS activeHarness, s.active_model AS activeModel, s.active_provider AS activeProvider, ' +
  's.active_model_source AS activeModelSource, ' +
  'at.topic_kind AS assistantTopicKind, at.workspace_id AS assistantWorkspaceId';
const sessionJoin = ' FROM sessions s JOIN workspaces w ON s.workspace_id=w.id ' +
  'LEFT JOIN assistant_topics at ON at.session_id=s.id';
const memoryColumns = 'id, scope, workspace_id AS workspaceId, title, content, enabled, pinned, updated_at AS updatedAt';
type MemoryRow = Omit<Memory, 'enabled' | 'pinned'> & { enabled: number; pinned: number };
const memoryValue = ({ enabled, pinned, ...row }: MemoryRow): Memory => ({ ...row, enabled: Boolean(enabled), pinned: Boolean(pinned) });
const skillColumns = 'id, plugin_id AS pluginId, source, scene, name, description, install_path AS installPath, content_md AS contentMd, enabled, always_load AS always, match_json AS matchJson';
const pluginColumns = 'id, name, version, source, description, enabled, status, last_error AS lastError';
const providerColumns = 'id, name, api_type AS apiType, base_url AS baseUrl, models_json AS modelsJson, key_cipher AS keyCipher, is_default AS isDefault, is_utility AS isUtility, reasoning_models_json AS reasoningModelsJson';
const mcpColumns = 'id, plugin_id AS pluginId, name, transport, config_json AS configJson, enabled, status, last_error AS lastError, updated_at AS updatedAt';

type ProviderRow = Omit<ModelProvider, 'models' | 'reasoningModels' | 'isDefault' | 'isUtility'> & {
  modelsJson: string; reasoningModelsJson: string; isDefault: number; isUtility: number;
};

function normalizeProviderReasoningModels(
  value: unknown,
  models: readonly string[],
  apiType: ModelProvider['apiType'],
): ModelReasoningConfigMap {
  if (apiType !== 'openai-compatible' || !value || typeof value !== 'object' || Array.isArray(value)) return {};
  const allowedModels = new Set(models);
  const normalized: ModelReasoningConfigMap = {};
  for (const [modelId, config] of Object.entries(value as Record<string, unknown>)) {
    if (!allowedModels.has(modelId) || !config || typeof config !== 'object' || Array.isArray(config)) continue;
    const candidates = (config as { levels?: unknown }).levels;
    const levels = normalizeExplicitReasoningLevels(
      Array.isArray(candidates) ? candidates.filter((item): item is string => typeof item === 'string') : undefined,
    );
    if (levels.length) normalized[modelId] = { levels };
  }
  return normalized;
}

function parseProviderReasoningModels(raw: string, models: readonly string[], apiType: ModelProvider['apiType']) {
  try {
    return normalizeProviderReasoningModels(JSON.parse(raw) as unknown, models, apiType);
  } catch {
    return {};
  }
}
type PluginRow = Omit<Plugin, 'enabled'> & { enabled: number };
type SkillRow = Omit<Skill, 'enabled' | 'always' | 'match'> & { enabled: number; always: number; matchJson: string | null };
type ProjectActionsRow = Omit<WorkspaceProjectActionsConfig, 'trusted'> & { trusted: number };
type McpConfig = Pick<McpServer, 'connectionCipher' | 'riskLevel' | 'tools' | 'lastSuccessAt'>;
type McpRow = Omit<McpServer, keyof McpConfig | 'enabled'> & { configJson: string; enabled: number };
type EventRow = Omit<HistoryEvent, 'payload'> & { payloadJson: string };
type SessionRow = Omit<Session, 'stats' | 'preferWorkBrowser' | 'pinned' | 'agentKeepAlive' | 'assistantTopicKind' | 'assistantWorkspaceId'> & {
  assistantTopicKind: 'home' | 'extra' | null;
  assistantWorkspaceId: string | null;
  statsJson: string;
  preferWorkBrowser: number;
  pinned: number;
  agentKeepAlive: number;
};
export type SessionHarnessBinding = {
  externalSessionId: string | null;
  /** completed 游标：接收方线程已完整完成到的事件 seq（列名沿用 last_synced_seq）。 */
  lastSyncedSeq: number;
  /** delivered 游标：输入已确认送达接收方线程到的事件 seq；失败轮次不回退、不重发原文。 */
  deliveredThroughSeq?: number;
  receiverVersion: number;
  routeId?: string;
};
/**
 * 交接送达三态的轮次证据（release 与启动对账共用同一判定）：
 * - 确认送达：正常完成/助手产出，或 delivered 游标已覆盖该轮用户消息；
 * - 确知未送达：明确失败终态且确认零执行，或引擎明确拒绝（鉴权/额度/限流/
 *   余额/上下文超限/模型/预算）且无副作用；turn_started 未落也属此类，因为
 *   外部与内置两条派发路径都先落 turn_started 再把输入交给引擎/模型；
 * - 送达未知：已开始轮次（turn_started 已落）但无送达回执、也无确知未送达
 *   证据（含 outcome_unknown、无分类报错、aborted 终态、崩溃无终态）。
 * 未知一律保留 paused 待核对：不自动重发、不静默丢失，用户在交接卡明确
 * 重选（回 pending）或放弃（cancelled）。
 */
const handoffTurnEvent = (condition: string) => `EXISTS (
  SELECT 1 FROM events
  WHERE events.session_id=session_handoff_selections.session_id
    AND json_valid(events.payload_json)
    AND typeof(events.payload_json ->> 'turnId')='text'
    AND events.payload_json ->> 'turnId'=session_handoff_selections.turn_id
    AND (${condition})
)`;
const outcomeUnknownTurnEvidence = handoffTurnEvent(
  `events.type='turn_error'
    AND (events.payload_json ->> 'outcomeStatus'='outcome_unknown'
      OR events.payload_json ->> 'errorCategory'='outcome_unknown')`,
);
const startedTurnEvidence = handoffTurnEvent(`events.type='turn_started'`);
const confirmedNotDeliveredEvidence = handoffTurnEvent(
  `events.type='turn_error' AND (
    json_extract(events.payload_json, '$.confirmedZeroExecution')=1
    OR (events.payload_json ->> 'outcomeStatus'='failed'
      AND events.payload_json ->> 'errorCategory' IN
        ('auth','quota','rate_limited','insufficient_balance','context_overflow','model','budget_exhausted')
      AND coalesce(json_extract(events.payload_json, '$.sideEffectsObserved'), 0) <> 1)
  )`,
);
const deliveredTurnEvidence = `(
  ${handoffTurnEvent(
    `(events.type='turn_completed'
        AND coalesce(events.payload_json ->> 'finishReason', 'stop') <> 'aborted')
      OR events.type='assistant_message'`,
  )}
  OR EXISTS (
    SELECT 1 FROM session_harness_bindings
    JOIN events ON events.session_id=session_handoff_selections.session_id
      AND events.type='user_message'
      AND json_valid(events.payload_json)
      AND typeof(events.payload_json ->> 'turnId')='text'
      AND events.payload_json ->> 'turnId'=session_handoff_selections.turn_id
    WHERE session_harness_bindings.session_id=session_handoff_selections.session_id
      AND session_harness_bindings.harness_id=session_handoff_selections.harness_id
      AND session_harness_bindings.external_session_id IS NOT NULL
      AND session_harness_bindings.external_session_id <> ''
      AND session_harness_bindings.delivered_through_seq >= events.seq
  )
)`;

export type StoredHandoffSelection = SessionHandoffSelection & { payload: Record<string, unknown> };
type HandoffSelectionRow = Omit<StoredHandoffSelection, 'payload'> & { payloadJson: string };
/** 按连接隔离的 /models 元数据持久化记录。 */
export type DiscoveredModelSpecRecord = {
  at: number;
  baseUrl: string;
  models: Record<string, ModelConnectionMetadata>;
};
export type StoredAcpHarness = {
  id: string;
  name: string;
  command: string;
  args: string[];
  defaultModel: string;
  executablePath?: string;
  presetId?: CreateAcpHarnessInput['presetId'];
  envCipher: Record<string, string>;
  receiverVersion: number;
};

export interface StoredExternalSessionImport {
  sessionId: string;
  sourceHarness: ExternalSessionHarness;
  sourceProfileKey: string;
  sourceExternalId: string;
  sourceCwd?: string;
  sourceRevision: string;
  importedThrough?: string;
  importedCount: number;
  resumeBound: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ImportExternalSessionInput {
  sourceHarness: ExternalSessionHarness;
  profileKey: string;
  externalId: string;
  sourceCwd?: string;
  sourceRevision: string;
  importedThrough?: string;
  complete: boolean;
  mode: 'resume' | 'history';
  title: string;
  permissionMode: Session['permissionMode'];
  model?: string;
  sourceUpdatedAt: string;
  workspaceId?: string;
  newWorkspace?: { name: string; rootPath: string };
  messages: ExternalSessionMessage[];
  sourcePositions?: ReadonlyMap<string, number>;
  repairEventIds?: string[];
  receiverVersion: number;
  routeId?: string;
}

export interface ExternalSessionScan {
  sourceRevision: string;
  sourceCwd?: string;
  sourceUpdatedAt: string;
  messages: ExternalSessionMessage[];
  complete?: boolean;
  nextCursor?: string;
}

export interface ImportExternalSessionResult {
  sessionId: string;
  workspaceId: string;
  importedMessages: number;
  totalImported: number;
  resumeBound: boolean;
  createdSession: boolean;
  createdWorkspace: boolean;
}
export interface ExternalSessionMessageRecord {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  origin: 'imported' | 'local' | 'internal';
  bodySynced: boolean;
  eventId?: string;
  sourcePosition?: number;
  eventSeq?: number;
}
export interface ExternalSessionLocalTurn {
  userEventId: string;
  userSourceMessageId?: string;
  assistantEventId?: string;
  assistantContent?: string;
}
export interface RecordExternalSessionTurnResult {
  hasAssistant: boolean;
  assistantComplete: boolean;
}
export type CheckpointRecord = Omit<GitCheckpoint, 'afterTree'> & {
  repoRoot: string; repoId?: string | null; beforeRef: string; afterRef: string | null; afterTree: string | null;
};
type CheckpointRow = Omit<CheckpointRecord, 'files' | 'reverted'> & { filesJson: string; reverted: number };
const checkpointColumns = 'id, session_id AS sessionId, turn_id AS turnId, harness_id AS harnessId, repo_root AS repoRoot, ' +
  'repo_id AS repoId, before_ref AS beforeRef, before_tree AS beforeTree, after_ref AS afterRef, after_tree AS afterTree, ' +
  'files_json AS filesJson, reverted, created_at AS createdAt';

export type StoredAgentTask = AgentTaskRecord & {
  baseTree: string | null;
  worktreeRepoId?: string | null;
  worktreeInstanceId?: string | null;
};
type AgentTaskRow = Omit<StoredAgentTask, 'files' | 'draft' | 'usage' | 'fileScope' | 'outOfScopeFiles' | 'modelSource' | 'sharedConnectionId' | 'providerName' | 'connectionName' | 'outputRef'> & {
  filesJson: string; draftJson: string | null;
  usageJson: string | null; fileScopeJson: string | null; outOfScopeFilesJson: string | null; approvalCount: number;
  modelSource: string | null; sharedConnectionId: string | null; providerName: string | null; connectionName: string | null;
  outputRefJson: string | null;
};
type CreateAgentTask = Pick<StoredAgentTask, 'id' | 'sessionId' | 'parentTurnId' | 'masterHarness' | 'workerHarness' |
  'role' | 'taskPrompt' | 'mode' | 'modelId'> & Pick<StoredAgentTask, 'fileScope' | 'modelSource' | 'sharedConnectionId' | 'providerName' | 'connectionName'>;
const taskColumns = 'id, session_id AS sessionId, parent_turn_id AS parentTurnId, master_harness AS masterHarness, ' +
  'worker_harness AS workerHarness, role, task_prompt AS taskPrompt, mode, model_id AS modelId, status, ' +
  'worktree_path AS worktreePath, worktree_branch AS worktreeBranch, base_tree AS baseTree, ' +
  'worktree_repo_id AS worktreeRepoId, worktree_instance_id AS worktreeInstanceId, summary, ' +
  'error_message AS errorMessage, files_json AS filesJson, created_at AS createdAt, started_at AS startedAt, ' +
  'finished_at AS finishedAt, merged_at AS mergedAt, draft_json AS draftJson, usage_json AS usageJson, ' +
  'file_scope_json AS fileScopeJson, out_of_scope_files_json AS outOfScopeFilesJson, approval_count AS approvalCount, denial_reason AS denialReason, ' +
  'model_source AS modelSource, shared_connection_id AS sharedConnectionId, provider_name AS providerName, connection_name AS connectionName, ' +
  'output_ref_json AS outputRefJson';
const mutableTaskColumns = {
  status: 'status', worktreePath: 'worktree_path', worktreeBranch: 'worktree_branch', baseTree: 'base_tree',
  worktreeRepoId: 'worktree_repo_id', worktreeInstanceId: 'worktree_instance_id',
  summary: 'summary', errorMessage: 'error_message', files: 'files_json', startedAt: 'started_at',
  finishedAt: 'finished_at', mergedAt: 'merged_at', draft: 'draft_json',
  usage: 'usage_json', fileScope: 'file_scope_json', outOfScopeFiles: 'out_of_scope_files_json',
  approvalCount: 'approval_count', denialReason: 'denial_reason', outputRef: 'output_ref_json',
} as const;

type WorkflowJsonKey = 'profileSnapshot' | 'reviews' | 'reviewAttempts' | 'stages' | 'checkpointIds' | 'recoveryRecords' | 'planApproval' | 'attachments';
type WorkflowVisual = Pick<WorkflowRun,
  'activeEdgeIds' | 'loopTriggered' | 'mergeState' | 'mergeCompleted' | 'mergeTotal' |
  'mergeStartedAt' | 'mergeFinishedAt' | 'approvalWaitStartedAt' | 'approvalWaitFinishedAt'>;
type WorkflowRow = Omit<WorkflowRun, WorkflowJsonKey | keyof WorkflowVisual | 'graphSnapshot'> & Record<WorkflowJsonKey, string> & {
  graphSnapshot: string | null; runtimeVisual: string | null;
};
type CreateWorkflowRun = Pick<WorkflowRun, 'sessionId' | 'workspaceId' | 'turnId' | 'mode' | 'prompt' | 'status' |
  'currentPhase' | 'maxRounds' | 'profileSnapshot' | 'graphSnapshot' | 'attachments'> & WorkflowVisual;
const mutableWorkflowColumns = {
  status: 'status', currentPhase: 'current_phase', round: 'round', specMd: 'spec_md', tasksMd: 'tasks_md',
  reviews: 'reviews_json', reviewAttempts: 'review_attempts_json', stages: 'stages_json',
  finalReportMd: 'final_report_md', haltReason: 'halt_reason',
  checkpointIds: 'checkpoint_ids_json', recoveryRecords: 'recovery_records_json', errorMessage: 'error_message', profileSnapshot: 'profile_snapshot_json',
  maxRounds: 'max_rounds', planVersion: 'plan_version', planApproval: 'plan_approval_json',
} as const;
export type WorkflowRunPatch = Partial<Pick<WorkflowRun, keyof typeof mutableWorkflowColumns>> & WorkflowVisual;
const workflowColumns = 'id, session_id AS sessionId, workspace_id AS workspaceId, turn_id AS turnId, mode, prompt, ' +
  'status, current_phase AS currentPhase, round, max_rounds AS maxRounds, profile_snapshot_json AS profileSnapshot, ' +
  'spec_md AS specMd, tasks_md AS tasksMd, reviews_json AS reviews, stages_json AS stages, final_report_md AS finalReportMd, ' +
  'review_attempts_json AS reviewAttempts, plan_version AS planVersion, plan_approval_json AS planApproval, ' +
  'attachments_json AS attachments, ' +
  'halt_reason AS haltReason, checkpoint_ids_json AS checkpointIds, error_message AS errorMessage, ' +
  'recovery_records_json AS recoveryRecords, graph_snapshot_json AS graphSnapshot, runtime_visual_json AS runtimeVisual, ' +
  'revision, created_at AS createdAt, updated_at AS updatedAt';
const workflowStatuses = activeWorkflowStatuses.map(() => '?').join(',');

export type WorkflowChatDeliveryStatus = 'pending' | 'failed' | 'delivered';
export type WorkflowChatDeliveryRecord = {
  runId: string; attemptId: string; sessionId: string; turnId: string;
  status: WorkflowChatDeliveryStatus; retryCount: number; lastErrorCode: string | null;
  reportMd: string | null; runRevision: number | null;
  createdAt: string; updatedAt: string; deliveredAt: string | null;
};
const workflowChatDeliveryColumns = 'run_id AS runId, attempt_id AS attemptId, session_id AS sessionId, ' +
  'turn_id AS turnId, status, retry_count AS retryCount, last_error_code AS lastErrorCode, ' +
  'report_md AS reportMd, run_revision AS runRevision, ' +
  'created_at AS createdAt, updated_at AS updatedAt, delivered_at AS deliveredAt';

function workflowValue({ profileSnapshot, reviews, reviewAttempts, stages, checkpointIds, recoveryRecords, planApproval,
  attachments, graphSnapshot, runtimeVisual, ...row }: WorkflowRow): WorkflowRun {
  return { ...row, profileSnapshot: JSON.parse(profileSnapshot), reviews: JSON.parse(reviews),
    reviewAttempts: JSON.parse(reviewAttempts || '[]'), stages: JSON.parse(stages), checkpointIds: JSON.parse(checkpointIds),
    ...(attachments && attachments !== '[]' && { attachments: JSON.parse(attachments) }),
    ...(planApproval && { planApproval: JSON.parse(planApproval) }),
    recoveryRecords: JSON.parse(recoveryRecords || '[]'),
    ...(graphSnapshot && { graphSnapshot: JSON.parse(graphSnapshot) }), ...(runtimeVisual && JSON.parse(runtimeVisual)) };
}

function parseJsonColumn<T>(value: string | null): T | undefined {
  return value ? JSON.parse(value) as T : undefined;
}

function taskValue({
  filesJson, draftJson, usageJson, fileScopeJson, outOfScopeFilesJson, approvalCount,
  modelSource, sharedConnectionId, providerName, connectionName, outputRefJson, ...task
}: AgentTaskRow): StoredAgentTask {
  const draft = draftJson ? JSON.parse(draftJson) as StoredAgentTask['draft'] : undefined;
  const usage = parseJsonColumn<StoredAgentTask['usage']>(usageJson);
  const fileScope = parseJsonColumn<string[]>(fileScopeJson);
  const outOfScopeFiles = parseJsonColumn<string[]>(outOfScopeFilesJson);
  const outputRef = parseJsonColumn<StoredAgentTask['outputRef']>(outputRefJson);
  const source = modelSource === 'native' || modelSource === 'creaone' ? modelSource : undefined;
  return {
    ...task, approvalCount: Number.isInteger(approvalCount) && approvalCount >= 0 ? approvalCount : 0,
    denialReason: task.denialReason ?? undefined,
    files: JSON.parse(filesJson) as GitCheckpointFile[],
    ...(source ? { modelSource: source } : {}),
    ...(sharedConnectionId ? { sharedConnectionId } : {}),
    ...(providerName ? { providerName } : {}),
    ...(connectionName ? { connectionName } : {}),
    ...(draft ? { draft } : {}), ...(usage ? { usage } : {}), ...(fileScope ? { fileScope } : {}),
    ...(outOfScopeFiles ? { outOfScopeFiles } : {}),
    ...(outputRef ? { outputRef } : {}),
  };
}

export function publicAgentTask({
  baseTree: _baseTree,
  worktreeRepoId: _worktreeRepoId,
  worktreeInstanceId: _worktreeInstanceId,
  ...task
}: StoredAgentTask): AgentTaskRecord {
  return task;
}

function checkpointValue({ filesJson, reverted, ...row }: CheckpointRow): CheckpointRecord {
  return { ...row, reverted: Boolean(reverted), files: JSON.parse(filesJson) as GitCheckpointFile[] };
}

function publicCheckpoint({ repoRoot: _root, repoId: _repoId, beforeRef: _before, afterRef: _after, afterTree, ...record }: CheckpointRecord): GitCheckpoint {
  return { ...record, afterTree: afterTree! };
}
export type LoadedPlugin = Pick<Plugin, 'id' | 'name' | 'version' | 'source' | 'description' | 'lastError'> & {
  installPath: string | null;
  installedFromZip?: boolean;
};
/** 插件加载/团队同步只写技能元数据；enabled 与 always 属于用户设置，重载不得覆盖。 */
export type LoadedSkill = Omit<Skill, 'enabled' | 'always'>;

const sessionNumericStatKeys = ['rounds', 'steps', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'totalTokens',
  'lastContextTokens', 'contextWindow', 'contextInputLimit', 'tokensPerSec', 'cacheHitRate'] as const;

const cacheCoverageValues = new Set(['unknown', 'complete', 'partial']);
const cacheSourceValues = new Set(['provider', 'relay', 'claude-code', 'codex', 'acp', 'pi', 'omp', 'mixed']);

/** 校验并还原持久化保存的缓存明细，避免旧数据或损坏字段污染遥测统计。 */
function normalizeSavedCacheBreakdown(raw: unknown): SessionStats['cache'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (typeof item.coverage !== 'string' || !cacheCoverageValues.has(item.coverage)) return undefined;
  const intOrZero = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
  const hitRate = item.hitRate === null
    ? null
    : typeof item.hitRate === 'number' && Number.isFinite(item.hitRate)
      ? Math.max(0, Math.min(100, Math.round(item.hitRate)))
      : null;
  const breakdown: NonNullable<SessionStats['cache']> = {
    coverage: item.coverage as NonNullable<SessionStats['cache']>['coverage'],
    totalInputTokens: intOrZero(item.totalInputTokens),
    reportedInputTokens: intOrZero(item.reportedInputTokens),
    unreportedInputTokens: intOrZero(item.unreportedInputTokens),
    cacheReadTokens: intOrZero(item.cacheReadTokens),
    cacheCreationTokens: intOrZero(item.cacheCreationTokens),
    uncachedInputTokens: intOrZero(item.uncachedInputTokens),
    hitRate,
    reportedRequests: intOrZero(item.reportedRequests),
    unreportedRequests: intOrZero(item.unreportedRequests),
  };
  if (typeof item.cacheCreationReported === 'boolean') breakdown.cacheCreationReported = item.cacheCreationReported;
  if (typeof item.source === 'string' && cacheSourceValues.has(item.source)) {
    breakdown.source = item.source as NonNullable<SessionStats['cache']>['source'];
  }
  return breakdown;
}

function sessionValue({ statsJson, activeModelSource, preferWorkBrowser, pinned, pinnedAt, agentKeepAlive, assistantTopicKind, assistantWorkspaceId, ...row }: SessionRow): Session {
  const stats: SessionStats = {
    rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
    lastContextTokens: 0, contextWindow: DEFAULT_CONTEXT_WINDOW, tokensPerSec: 0, cacheHitRate: 0,
  };
  const saved = JSON.parse(statsJson) as Partial<SessionStats> | null;
  for (const key of sessionNumericStatKeys) {
    const value = saved?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) stats[key] = value;
  }
  if (typeof saved?.cacheCreationInputTokens === 'number' && Number.isFinite(saved.cacheCreationInputTokens) && saved.cacheCreationInputTokens >= 0) {
    stats.cacheCreationInputTokens = saved.cacheCreationInputTokens;
  }
  // 保留合法的上下文窗口来源，实时同步到会话遥测。
  if (isContextWindowSource(saved?.contextWindowSource)) stats.contextWindowSource = saved.contextWindowSource;
  for (const key of ['contextEstimated', 'rateEstimated', 'usageEstimated', 'cacheReported'] as const) {
    if (typeof saved?.[key] === 'boolean') stats[key] = saved[key];
  }
  const savedCache = normalizeSavedCacheBreakdown(saved?.cache);
  if (savedCache) stats.cache = savedCache;
  if (typeof saved?.windowModelId === 'string') stats.windowModelId = saved.windowModelId;
  const savedUsage = saved?.contextUsage;
  if (savedUsage && typeof savedUsage === 'object' &&
      Number.isSafeInteger(savedUsage.tokens) && savedUsage.tokens > 0 &&
      (savedUsage.state === 'effective' || savedUsage.state === 'stale' || savedUsage.state === 'unknown') &&
      typeof savedUsage.externalSessionId === 'string' &&
      typeof savedUsage.harnessId === 'string' &&
      typeof savedUsage.modelId === 'string' &&
      (savedUsage.modelSource === 'default' || savedUsage.modelSource === 'native' || savedUsage.modelSource === 'creaone') &&
      typeof savedUsage.routeId === 'string' && Number.isSafeInteger(savedUsage.compactionEpoch) &&
      typeof savedUsage.observedAt === 'string') {
    stats.contextUsage = savedUsage;
  }
  if (saved?.otherContexts && typeof saved.otherContexts === 'object') stats.otherContexts = saved.otherContexts;
  if (saved?.throughput && typeof saved.throughput === 'object') stats.throughput = saved.throughput;
  if (saved?.lastTurnTelemetry && typeof saved.lastTurnTelemetry === 'object') stats.lastTurnTelemetry = saved.lastTurnTelemetry;
  const modelSource = activeModelSource === 'default' || activeModelSource === 'native' || activeModelSource === 'creaone'
    ? activeModelSource : undefined;
  return { ...row, ...(assistantTopicKind ? { assistantTopicKind, assistantWorkspaceId } : {}), ...(preferWorkBrowser === 1 ? { preferWorkBrowser: true } : {}),
    ...(pinned === 1 ? { pinned: true, ...(pinnedAt ? { pinnedAt } : {}) } : {}),
    ...(agentKeepAlive === 1 ? { agentKeepAlive: true } : {}),
    ...(modelSource ? { activeModelSource: modelSource } : {}), stats };
}

function skillValue({ enabled, always, matchJson, ...row }: SkillRow): Skill {
  let match: Skill['match'];
  if (matchJson) {
    try {
      const parsed = skillMatchSchema.safeParse(JSON.parse(matchJson));
      if (parsed.success) match = parsed.data;
    } catch {
      // 损坏的匹配规则不影响技能本身，回退为只按技能名称点名匹配。
    }
  }
  return { ...row, enabled: Boolean(enabled), always: Boolean(always), ...(match ? { match } : {}) };
}

function mcpValue({ configJson, enabled, ...row }: McpRow): McpServer {
  const config = JSON.parse(configJson) as Partial<McpConfig>;
  return { ...row, enabled: Boolean(enabled), connectionCipher: config.connectionCipher,
    riskLevel: config.riskLevel ?? 'L3', tools: config.tools ?? [], lastSuccessAt: config.lastSuccessAt };
}

export class Store extends DatabaseConnection {
  constructor(home: string, secondary = false, options?: DatabaseConnectionOptions) {
    super(home, secondary ? undefined : migrate, options);
    this.db.function('creaone_norm', { deterministic: true }, value =>
      typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : '');
    this.db.function('creaone_issue', { deterministic: true }, (message, workflow, errorCategory) =>
      activityIssue(
        typeof message === 'string' ? message : null,
        Number(workflow) === 1,
        typeof errorCategory === 'string' ? errorCategory : null,
      ) ?? '');
    this.db.function('creaone_issue_label', { deterministic: true }, (message, workflow, errorCategory) => {
      const issue = activityIssue(
        typeof message === 'string' ? message : null,
        Number(workflow) === 1,
        typeof errorCategory === 'string' ? errorCategory : null,
      );
      return issue ? taskIssueLabels[issue] : '';
    });
    if (!secondary) this.migrateUtilitySelection();
  }

  workspaces() {
    return this.all<Workspace>(
      'SELECT ' + workspaceColumns + ' FROM workspaces ORDER BY sort_order ASC, last_opened_at DESC, id',
    );
  }

  private nextWorkspaceSortOrder() {
    const row = this.get<{ value: number | null }>('SELECT MIN(sort_order) AS value FROM workspaces');
    return row?.value === null || row?.value === undefined ? 0 : row.value - 1;
  }

  workspace(id: string) {
    const row = this.get<Workspace>('SELECT ' + workspaceColumns + ' FROM workspaces WHERE id=?', id);
    if (!row) throw new ApiError(40401, '工作空间不存在');
    return row;
  }

  createWorkspace(input: Input<'workspace'>) {
    const root = input.kind === 'coding' ? canonicalDirectory(input.rootPath ?? '') : null;
    const id = randomUUID();
    this.transaction(() => {
      this.run(
        'INSERT INTO workspaces(id,name,kind,root_path,last_opened_at,sort_order) VALUES (?,?,?,?,?,?)',
        id, input.name, input.kind, root, now(), this.nextWorkspaceSortOrder(),
      );
    });
    return this.workspace(id);
  }

  reorderWorkspaces(ids: string[]) {
    return this.transaction(() => {
      const current = this.all<{ id: string }>('SELECT id FROM workspaces');
      const currentIds = new Set(current.map((workspace) => workspace.id));
      if (new Set(ids).size !== ids.length || ids.length !== current.length ||
        ids.some((id) => !currentIds.has(id))) {
        throw new ApiError(40901, '工作空间列表已变化，请刷新后重试');
      }
      const update = this.db.prepare('UPDATE workspaces SET sort_order=? WHERE id=?');
      for (const [index, id] of ids.entries()) update.run(index, id);
      return this.workspaces();
    });
  }

  deleteWorkspace(id: string) {
    this.workspace(id);
    if (id === PERSONAL_WORKSPACE_ID) throw new ApiError(40301, '默认个人空间不可删除');
    this.run('DELETE FROM workspaces WHERE id=?', id);
  }

  getWorkspaceProjectActions(workspaceId: string): WorkspaceProjectActionsConfig {
    const row = this.get<ProjectActionsRow>(
      'SELECT workspace_id AS workspaceId, trusted, jdk_home AS jdkHome, maven_home AS mavenHome, ' +
      'module_path AS modulePath, test_class AS testClass, timeout_sec AS timeoutSec, updated_at AS updatedAt ' +
      'FROM workspace_project_actions WHERE workspace_id=?', workspaceId,
    );
    return row ? { ...row, trusted: row.trusted === 1 } : {
      workspaceId, trusted: false, jdkHome: '', mavenHome: '', modulePath: '', testClass: '', timeoutSec: 180, updatedAt: '',
    };
  }

  saveWorkspaceProjectActions(workspaceId: string, input: SaveWorkspaceProjectActionsInput) {
    if (this.workspace(workspaceId).kind !== 'coding') throw new ApiError(40001, '仅编码工作空间支持项目验证配置');
    this.run(
      'INSERT INTO workspace_project_actions (workspace_id,trusted,jdk_home,maven_home,module_path,test_class,timeout_sec,updated_at) ' +
      'VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET trusted=excluded.trusted, jdk_home=excluded.jdk_home, ' +
      'maven_home=excluded.maven_home, module_path=excluded.module_path, test_class=excluded.test_class, ' +
      'timeout_sec=excluded.timeout_sec, updated_at=excluded.updated_at',
      workspaceId, input.trusted ? 1 : 0, input.jdkHome, input.mavenHome, input.modulePath ?? '', input.testClass ?? '',
      input.timeoutSec ?? 180, now(),
    );
    return this.getWorkspaceProjectActions(workspaceId);
  }

  sessions(workspaceId?: string, query?: string, check?: () => void) {
    const filters: string[] = [];
    const parameters: string[] = [];
    if (workspaceId) {
      filters.push('s.workspace_id=?');
      parameters.push(workspaceId);
    }
    const terms = query?.trim().split(/\s+/u).filter(Boolean) ?? [];
    if (terms.length) {
      const matches = matchLogs(this, terms, workspaceId, check);
      check?.();
      terms.forEach((term, i) => {
        const long = [...term].length >= 3;
        const predicate = long ? 'events_fts MATCH ?' : 'instr(lower(content), lower(?)) > 0';
        parameters.push(long ? '"' + term.replaceAll('"', '""') + '"' : term);
        const extra = matches[i].size ? ' UNION ALL SELECT value FROM json_each(?)' : '';
        if (extra) parameters.push(JSON.stringify([...matches[i]]));
        filters.push('s.id IN (SELECT session_id FROM events_fts WHERE ' + predicate + extra + ')');
      });
    }
    const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
    return this.all<SessionRow>('SELECT ' + sessionColumns + sessionJoin + where + ' ORDER BY s.updated_at DESC, s.rowid DESC', ...parameters)
      .map(sessionValue);
  }

  session(id: string) {
    const row = this.get<SessionRow>('SELECT ' + sessionColumns + sessionJoin + ' WHERE s.id=?', id);
    if (!row) throw new ApiError(40401, '会话不存在');
    return sessionValue(row);
  }

  createSession(input: Input<'session'>) {
    const workspace = this.workspace(input.workspaceId);
    const id = randomUUID();
    const timestamp = now();
    this.transaction(() => {
      const harnessId = input.harnessId ?? 'creaone-native';
      const tracksNativeConfig = harnessId === 'claude-code' || harnessId === 'codex' || harnessId === 'opencode';
      const config: UpdateHarnessConfigInput | undefined = harnessId === NATIVE_HARNESS ? undefined : this.harnessConfig(harnessId);
      const shared = config?.sharedConnectionId && config.sharedModelId
        ? { providerId: config.sharedConnectionId, modelId: config.sharedModelId } : undefined;
      const modelSource = harnessId === NATIVE_HARNESS ? 'native'
        : shared ? 'creaone'
        : tracksNativeConfig ? 'default'
        : config?.defaultModel ? 'native' : 'default';
      this.run('INSERT INTO sessions(id,workspace_id,scene,permission_mode,title,title_auto,updated_at,active_harness,' +
        'active_model_source,active_provider,active_model) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        id, workspace.id, input.scene ?? (workspace.kind === 'coding' ? 'coding' : 'office'),
        input.permissionMode ?? this.agentConfig().defaultPermissionMode, input.title ?? DEFAULT_TITLE, Number(!input.title), timestamp,
        harnessId, modelSource, shared?.providerId ?? '', shared?.modelId ?? '');
      this.run('UPDATE workspaces SET last_opened_at=? WHERE id=?', timestamp, workspace.id);
    });
    return this.session(id);
  }

  updateSession(id: string, update: Input<'sessionUpdate'>) {
    this.session(id);
    const hasContentChange = update.scene !== undefined || update.permissionMode !== undefined
      || update.title !== undefined || update.preferWorkBrowser !== undefined || update.agentKeepAlive !== undefined;
    const pinnedFlag = update.pinned === undefined ? null : Number(update.pinned);
    const timestamp = now();
    const pinnedAtValue = update.pinned === true ? timestamp : null;
    this.run('UPDATE sessions SET scene=coalesce(?,scene), permission_mode=coalesce(?,permission_mode), title=coalesce(?,title), ' +
      'prefer_work_browser=coalesce(?,prefer_work_browser), ' +
      'agent_keep_alive=coalesce(?,agent_keep_alive), ' +
      'pinned=coalesce(?,pinned), ' +
      'pinned_at=CASE WHEN ? IS NULL THEN pinned_at WHEN ?=1 THEN ? ELSE NULL END, ' +
      'title_auto=CASE WHEN ? IS NULL THEN title_auto ELSE 0 END, ' +
      'updated_at=CASE WHEN ?=1 THEN ? ELSE updated_at END WHERE id=?',
      update.scene ?? null, update.permissionMode ?? null, update.title ?? null,
      update.preferWorkBrowser === undefined ? null : Number(update.preferWorkBrowser),
      update.agentKeepAlive === undefined ? null : Number(update.agentKeepAlive),
      pinnedFlag,
      pinnedFlag, pinnedFlag, pinnedAtValue,
      update.title ?? null,
      Number(hasContentChange), timestamp, id);
    return this.session(id);
  }

  assignTitle(id: string, title: string): boolean {
    return Boolean(this.run('UPDATE sessions SET title=?, title_auto=0 WHERE id=? AND title_auto=1', title, id).changes);
  }

  /** 首条消息的本地临时标题：仅当仍为默认「新会话」且未被用户锁定，写入后保持 title_auto=1 供后台提炼覆盖。 */
  assignProvisionalTitle(id: string, title: string): boolean {
    return Boolean(this.run(
      'UPDATE sessions SET title=?, title_auto=1 WHERE id=? AND title_auto=1 AND title=?',
      title, id, DEFAULT_TITLE,
    ).changes);
  }

  /** 辅助模型不可用或未得到更优标题时锁定本地标题，避免续发/切换引擎后再次请求模型。 */
  finalizeTitle(id: string): boolean {
    return Boolean(this.run('UPDATE sessions SET title_auto=0 WHERE id=? AND title_auto=1', id).changes);
  }

  /** 会话标题是否仍处于「自动总结」状态（用户手动重命名后置 0，自动总结不得覆盖） */
  isSessionTitleAuto(id: string): boolean {
    return this.get<{ titleAuto: number }>('SELECT title_auto AS titleAuto FROM sessions WHERE id=?', id)?.titleAuto === 1;
  }

  updateSessionStats(id: string, stats: SessionStats) {
    this.run('UPDATE sessions SET stats_json=? WHERE id=?', JSON.stringify(stats), id);
  }

  setSessionHarness(id: string, harnessId: HarnessId, modelId: string, providerId = '',
    modelSource: Session['activeModelSource'] = harnessId === 'creaone-native' ? 'native' : 'default') {
    this.run('UPDATE sessions SET active_harness=?, active_model=?, active_provider=?, active_model_source=?, updated_at=? WHERE id=?',
      harnessId, modelId, providerId, modelSource ?? '', now(), id);
  }

  sessionProvider(id: string) {
    return this.get<{ providerId: string }>('SELECT active_provider AS providerId FROM sessions WHERE id=?', id)?.providerId || undefined;
  }

  harnessBinding(sessionId: string, harnessId: HarnessId): SessionHarnessBinding | undefined {
    const row = this.get<Required<SessionHarnessBinding>>(
      'SELECT external_session_id AS externalSessionId, last_synced_seq AS lastSyncedSeq, ' +
      'delivered_through_seq AS deliveredThroughSeq, ' +
      'receiver_version AS receiverVersion, route_id AS routeId ' +
      'FROM session_harness_bindings WHERE session_id=? AND harness_id=?', sessionId, harnessId);
    if (!row || !row.routeId) return row ? {
      externalSessionId: row.externalSessionId,
      lastSyncedSeq: row.lastSyncedSeq,
      deliveredThroughSeq: row.deliveredThroughSeq,
      receiverVersion: row.receiverVersion,
    } : undefined;
    return row;
  }

  saveHarnessBinding(sessionId: string, harnessId: HarnessId, binding: SessionHarnessBinding) {
    // delivered 只进不退：轮末保存传小值也不能覆盖送达时已持久化的游标；未给时默认与 completed 对齐。
    this.run('INSERT INTO session_harness_bindings ' +
      '(session_id,harness_id,external_session_id,last_synced_seq,delivered_through_seq,updated_at,receiver_version,route_id) ' +
      'VALUES (?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(session_id,harness_id) DO UPDATE SET external_session_id=excluded.external_session_id, ' +
      'last_synced_seq=excluded.last_synced_seq, ' +
      'delivered_through_seq=CASE WHEN session_harness_bindings.external_session_id IS excluded.external_session_id ' +
      'THEN max(session_harness_bindings.delivered_through_seq, excluded.delivered_through_seq) ' +
      'ELSE excluded.delivered_through_seq END, ' +
      'updated_at=excluded.updated_at, receiver_version=excluded.receiver_version, route_id=excluded.route_id',
      sessionId, harnessId, binding.externalSessionId, binding.lastSyncedSeq,
      binding.deliveredThroughSeq ?? binding.lastSyncedSeq, now(), binding.receiverVersion, binding.routeId ?? '');
  }

  /**
   * 送达即持久化 delivered 游标（不等轮末 commit）：崩溃/失败后下轮 delta 不重发已送达原文。
   * 同一外部线程 delivered 取 max、completed 不动；换线程 delivered 以新值为准，
   * completed 收敛到 min(旧 completed, 新 delivered)，避免旧线程完成度冒充新线程。
   * 带 handoff 时，精确轮次的送达回执与交接项状态在同一事务提交：不得出现游标已落盘、
   * 交接项仍 sending 的崩溃窗口，重启后重复注入附件/摘录。externalSessionId 为空
   * （delivered 先于 bind）时只原子标记交接项，游标待 bind 拿到线程 ID 后补记。
   */
  recordHarnessDelivery(sessionId: string, harnessId: HarnessId, delivery: {
    externalSessionId: string;
    deliveredThroughSeq: number;
    receiverVersion: number;
    routeId?: string;
  }, handoff?: { selectedIds: string[]; turnId: string }) {
    this.transaction(() => {
      if (delivery.externalSessionId) {
        this.run('INSERT INTO session_harness_bindings ' +
          '(session_id,harness_id,external_session_id,last_synced_seq,delivered_through_seq,updated_at,receiver_version,route_id) ' +
          'VALUES (?,?,?,0,?,?,?,?) ' +
          'ON CONFLICT(session_id,harness_id) DO UPDATE SET ' +
          'last_synced_seq=CASE WHEN session_harness_bindings.external_session_id IS excluded.external_session_id ' +
          'THEN session_harness_bindings.last_synced_seq ' +
          'ELSE min(session_harness_bindings.last_synced_seq, excluded.delivered_through_seq) END, ' +
          'delivered_through_seq=CASE WHEN session_harness_bindings.external_session_id IS excluded.external_session_id ' +
          'THEN max(session_harness_bindings.delivered_through_seq, excluded.delivered_through_seq) ' +
          'ELSE excluded.delivered_through_seq END, ' +
          'external_session_id=excluded.external_session_id, updated_at=excluded.updated_at, ' +
          'receiver_version=excluded.receiver_version, route_id=excluded.route_id',
          sessionId, harnessId, delivery.externalSessionId, delivery.deliveredThroughSeq,
          now(), delivery.receiverVersion, delivery.routeId ?? '');
      }
      if (handoff?.selectedIds.length) {
        this.markHandoffSelectionsDelivered(sessionId, handoff.selectedIds, handoff.turnId);
      }
    });
  }

  clearHarnessBinding(sessionId: string, harnessId: HarnessId) {
    this.run('DELETE FROM session_harness_bindings WHERE session_id=? AND harness_id=?', sessionId, harnessId);
  }

  private externalSessionImportValue(row: {
    sessionId: string; sourceHarness: ExternalSessionHarness; sourceProfileKey: string; sourceExternalId: string;
    sourceCwd: string | null; sourceRevision: string; importedThrough: string | null; importedCount: number;
    resumeBound: number; createdAt: string; updatedAt: string;
  }): StoredExternalSessionImport {
    return {
      sessionId: row.sessionId,
      sourceHarness: row.sourceHarness,
      sourceProfileKey: row.sourceProfileKey,
      sourceExternalId: row.sourceExternalId,
      ...(row.sourceCwd ? { sourceCwd: row.sourceCwd } : {}),
      sourceRevision: row.sourceRevision,
      ...(row.importedThrough ? { importedThrough: row.importedThrough } : {}),
      importedCount: Number(row.importedCount),
      resumeBound: row.resumeBound === 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private externalSessionImportSelect = 'SELECT session_id AS sessionId, source_harness AS sourceHarness, ' +
    'source_profile_key AS sourceProfileKey, source_external_id AS sourceExternalId, source_cwd AS sourceCwd, ' +
    'source_revision AS sourceRevision, imported_through AS importedThrough, imported_count AS importedCount, ' +
    'resume_bound AS resumeBound, created_at AS createdAt, updated_at AS updatedAt FROM external_session_imports';

  externalSessionImportBySource(harness: ExternalSessionHarness, profileKey: string, externalId: string) {
    const row = this.get<Parameters<Store['externalSessionImportValue']>[0]>(
      this.externalSessionImportSelect + ' WHERE source_harness=? AND source_profile_key=? AND source_external_id=?',
      harness, profileKey, externalId);
    return row ? this.externalSessionImportValue(row) : undefined;
  }

  externalSessionImport(sessionId: string) {
    const row = this.get<Parameters<Store['externalSessionImportValue']>[0]>(
      this.externalSessionImportSelect + ' WHERE session_id=?', sessionId);
    return row ? this.externalSessionImportValue(row) : undefined;
  }

  externalSessionMessageIds(sessionId: string): Set<string> {
    return new Set(this.all<{ id: string }>(
      'SELECT source_item_id AS id FROM external_session_messages WHERE session_id=?', sessionId).map(row => row.id));
  }

  externalSessionSyncedMessageIds(sessionId: string): Set<string> {
    return new Set(this.all<{ id: string }>(
      'SELECT source_item_id AS id FROM external_session_messages WHERE session_id=? AND body_synced=1',
      sessionId).map(row => row.id));
  }

  externalSessionMessageRecords(sessionId: string): Map<string, ExternalSessionMessageRecord> {
    const rows = this.all<{
      id: string; role: 'user' | 'assistant'; content: string | null; origin: 'imported' | 'local' | 'internal';
      bodySynced: number; eventId: string | null; sourcePosition: number | null; eventSeq: number | null;
    }>(`SELECT m.source_item_id AS id,m.role,m.content,m.origin,m.body_synced AS bodySynced,
        m.event_id AS eventId,m.source_position AS sourcePosition,e.seq AS eventSeq
      FROM external_session_messages m
      LEFT JOIN events e ON e.id=m.event_id AND e.session_id=m.session_id
      WHERE m.session_id=?
      ORDER BY m.source_position IS NULL,m.source_position,m.rowid`, sessionId);
    return new Map(rows.map(row => [row.id, {
      id: row.id,
      role: row.role,
      content: row.content ?? '',
      origin: row.origin,
      bodySynced: row.bodySynced === 1,
      ...(row.eventId ? { eventId: row.eventId } : {}),
      ...(row.sourcePosition !== null ? { sourcePosition: Number(row.sourcePosition) } : {}),
      ...(row.eventSeq !== null ? { eventSeq: Number(row.eventSeq) } : {}),
    }]));
  }

  externalSessionImportedMessageIds(sessionId: string): Set<string> {
    return new Set(this.all<{ id: string }>(
      "SELECT source_item_id AS id FROM external_session_messages WHERE session_id=? AND origin='imported' AND body_synced=1",
      sessionId).map(row => row.id));
  }

  externalSessionScan(
    harness: ExternalSessionHarness,
    profileKey: string,
    externalId: string,
  ): ExternalSessionScan | undefined {
    const scan = this.get<{
      sourceRevision: string; sourceCwd: string | null; sourceUpdatedAt: string;
      complete: number; nextCursor: string | null;
    }>(`SELECT source_revision AS sourceRevision,source_cwd AS sourceCwd,
      source_updated_at AS sourceUpdatedAt,complete,next_cursor AS nextCursor FROM external_session_scans
      WHERE source_harness=? AND source_profile_key=? AND source_external_id=?`,
    harness, profileKey, externalId);
    if (!scan) return undefined;
    const messages = this.all<{
      id: string; role: 'user' | 'assistant'; content: string; turnKey: string | null; createdAt: string | null;
    }>(`SELECT source_item_id AS id,role,content,source_turn_key AS turnKey,created_at AS createdAt
      FROM external_session_scan_items
      WHERE source_harness=? AND source_profile_key=? AND source_external_id=? ORDER BY position`,
    harness, profileKey, externalId).map(row => ({
      id: row.id,
      role: row.role,
      content: row.content,
      ...(row.turnKey ? { turnKey: row.turnKey } : {}),
      ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    }));
    return {
      sourceRevision: scan.sourceRevision,
      sourceUpdatedAt: scan.sourceUpdatedAt,
      ...(scan.sourceCwd ? { sourceCwd: scan.sourceCwd } : {}),
      messages,
      complete: scan.complete === 1,
      ...(scan.nextCursor ? { nextCursor: scan.nextCursor } : {}),
    };
  }

  saveExternalSessionScan(
    harness: ExternalSessionHarness,
    profileKey: string,
    externalId: string,
    scan: ExternalSessionScan,
  ) {
    const timestamp = now();
    const bytes = scan.messages.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0);
    this.transaction(() => {
      this.run(`DELETE FROM external_session_scan_items
        WHERE source_harness=? AND source_profile_key=? AND source_external_id=?`, harness, profileKey, externalId);
      this.run(`INSERT INTO external_session_scans
        (source_harness,source_profile_key,source_external_id,source_revision,source_cwd,source_updated_at,
         message_count,byte_count,complete,next_cursor,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_harness,source_profile_key,source_external_id) DO UPDATE SET
          source_revision=excluded.source_revision,source_cwd=excluded.source_cwd,
          source_updated_at=excluded.source_updated_at,message_count=excluded.message_count,
          byte_count=excluded.byte_count,complete=excluded.complete,
          next_cursor=excluded.next_cursor,updated_at=excluded.updated_at`,
      harness, profileKey, externalId, scan.sourceRevision, scan.sourceCwd ?? null, scan.sourceUpdatedAt,
      scan.messages.length, bytes, Number(scan.complete !== false), scan.nextCursor ?? null, timestamp);
      const insert = this.db.prepare(`INSERT INTO external_session_scan_items
        (source_harness,source_profile_key,source_external_id,position,source_item_id,role,content,
         source_turn_key,created_at) VALUES (?,?,?,?,?,?,?,?,?)`);
      scan.messages.forEach((message, position) => insert.run(
        harness, profileKey, externalId, position, message.id, message.role, message.content,
        message.turnKey ?? null, message.createdAt ?? null));
      // 已在本地登记的消息可能在扫描缓存更新前追加。扫描核对通过后，把持久化
      // 来源位置推进到本次可信顺序；校验旧顺序发生在调用这里之前。
      this.run(`UPDATE external_session_messages AS m
        SET source_position=(
          SELECT s.position FROM external_session_scan_items AS s
          WHERE s.source_harness=? AND s.source_profile_key=? AND s.source_external_id=?
            AND s.source_item_id=m.source_item_id
        )
        WHERE m.session_id=(
          SELECT i.session_id FROM external_session_imports AS i
          WHERE i.source_harness=? AND i.source_profile_key=? AND i.source_external_id=?
        )
          AND EXISTS (
            SELECT 1 FROM external_session_scan_items AS s
            WHERE s.source_harness=? AND s.source_profile_key=? AND s.source_external_id=?
              AND s.source_item_id=m.source_item_id
          )`,
      harness, profileKey, externalId, harness, profileKey, externalId,
      harness, profileKey, externalId);
    });
  }

  externalSessionLocalEvents(sessionId: string) {
    return this.all<{ id: string; role: 'user' | 'assistant'; seq: number; payloadJson: string }>(
      `SELECT id,role,seq,payload_json AS payloadJson FROM events
       WHERE session_id=? AND type IN ('user_message','assistant_message')
         AND (json_extract(payload_json,'$.imported') IS NULL OR json_extract(payload_json,'$.imported')=0)
       ORDER BY seq`, sessionId);
  }

  bindLegacyExternalSessionMessage(
    sessionId: string,
    messageId: string,
    eventId: string,
    content: string,
    synced = true,
  ) {
    const role = this.get<{ role: string }>(
      'SELECT role FROM external_session_messages WHERE session_id=? AND source_item_id=?',
      sessionId, messageId)?.role;
    if (synced && role === 'assistant') this.updateAssistantEvent(eventId, content);
    this.run(`UPDATE external_session_messages SET content=?,body_synced=?,event_id=?
      WHERE session_id=? AND source_item_id=? AND origin='local' AND body_synced=0`,
    content, Number(synced), eventId, sessionId, messageId);
  }

  private assistantEventSequence(userEventId: string, sessionId: string) {
    const user = this.get<{ seq: number; payloadJson: string }>(
      `SELECT seq,payload_json AS payloadJson FROM events WHERE session_id=? AND id=?`,
      sessionId, userEventId);
    if (!user) return undefined;
    let turnId = '';
    try {
      const payload = JSON.parse(user.payloadJson) as { turnId?: unknown };
      if (typeof payload.turnId === 'string') turnId = payload.turnId;
    } catch {
      return undefined;
    }
    if (!turnId) return undefined;
    const next = this.get<{ seq: number }>(
      `SELECT seq FROM events WHERE session_id=? AND seq>? AND type='user_message'
         AND json_valid(payload_json) AND json_extract(payload_json,'$.turnId')<>?
       ORDER BY seq LIMIT 1`,
      sessionId, user.seq, turnId,
    );
    if (!next) return undefined;
    const previous = this.get<{ seq: number }>(
      `SELECT coalesce(max(seq),?) AS seq FROM events
       WHERE session_id=? AND seq>=? AND seq<?`,
      user.seq, sessionId, user.seq, next.seq,
    );
    return ((previous?.seq ?? user.seq) + next.seq) / 2;
  }

  /**
   * 给按来源位置补入的可见消息分配事件序号。优先落在前后已映射事件之间；
   * 只有一侧锚点时向对应方向延伸。无法得到唯一有序序号时停止写入，避免
   * 静默把历史插到错误的轮次里。
   */
  private importedSourceEventSequence(
    harness: ExternalSessionHarness,
    profileKey: string,
    externalId: string,
    sourceMessageId: string,
    sessionId: string,
    knownPosition?: number,
  ) {
    const current = knownPosition === undefined
      ? this.get<{ position: number }>(
        `SELECT position FROM external_session_scan_items
         WHERE source_harness=? AND source_profile_key=? AND source_external_id=? AND source_item_id=?`,
        harness, profileKey, externalId, sourceMessageId,
      )
      : { position: knownPosition };
    if (!current) {
      return Number(this.get<{ seq: number }>(
        'SELECT coalesce(max(seq),0) AS seq FROM events WHERE session_id=?', sessionId)?.seq ?? 0) + 1;
    }
    const mapped = (operator: '<' | '>') => this.get<{ seq: number | null }>(
      `SELECT ${operator === '<' ? 'max' : 'min'}(e.seq) AS seq
       FROM external_session_scan_items AS s
       JOIN external_session_messages AS m
         ON m.session_id=? AND m.source_item_id=s.source_item_id
       JOIN events AS e ON e.id=m.event_id AND e.session_id=m.session_id
       WHERE s.source_harness=? AND s.source_profile_key=? AND s.source_external_id=?
         AND s.position ${operator} ?`,
      sessionId, harness, profileKey, externalId, current.position,
    )?.seq;
    const previous = mapped('<');
    const next = mapped('>');
    const used = (seq: number) => Boolean(this.get<{ found: number }>(
      'SELECT 1 AS found FROM events WHERE session_id=? AND seq=? LIMIT 1', sessionId, seq));
    if (previous !== null && previous !== undefined && next !== null && next !== undefined) {
      let candidate = (Number(previous) + Number(next)) / 2;
      for (let attempt = 0; attempt < 24; attempt++) {
        if (!(candidate > Number(previous) && candidate < Number(next))) break;
        if (!used(candidate)) return candidate;
        candidate = (candidate + Number(next)) / 2;
      }
      throw new ApiError(40901, '来源历史中间位置缺少可用的时间线编号，已暂停写入并保留现有事件');
    }
    if (next !== null && next !== undefined) {
      let candidate = Number(next) / 2;
      for (let attempt = 0; attempt < 24 && candidate < Number(next); attempt++) {
        if (!used(candidate)) return candidate;
        candidate /= 2;
      }
      candidate = Number(next) - 1;
      while (used(candidate)) candidate -= 1;
      return candidate;
    }
    const maximum = Number(this.get<{ seq: number }>(
      'SELECT coalesce(max(seq),0) AS seq FROM events WHERE session_id=?', sessionId)?.seq ?? 0);
    return Math.max(maximum, previous ?? maximum) + 1;
  }

  /**
   * 给同一缺口内的历史消息一次性分配位置，避免逐条取中点很快耗尽双精度。
   * 来源位置只决定消息之间的顺序，实际事件编号仍落在前后已映射事件之间，
   * 不会改变本地工具活动和错误事件。
   */
  private planImportedSourceEventSequences(
    input: ImportExternalSessionInput,
    sessionId: string,
    sourcePositions: ReadonlyMap<string, number>,
    skippedIds: Set<string>,
    maximumSeq: number,
  ) {
    const sequences = new Map<string, number>();
    const mergedEvents = new Map<string, string>();
    const positions = new Map(sourcePositions);
    for (const row of this.all<{ id: string; position: number }>(
      `SELECT source_item_id AS id,position FROM external_session_scan_items
       WHERE source_harness=? AND source_profile_key=? AND source_external_id=?`,
      input.sourceHarness, input.profileKey, input.externalId,
    )) {
      if (!positions.has(row.id)) positions.set(row.id, Number(row.position));
    }

    const candidates: Array<{ id: string; position: number }> = [];
    const seen = new Set<string>();
    for (const message of input.messages) {
      if (!message.id || !message.content.trim() || seen.has(message.id) || skippedIds.has(message.id)) continue;
      if (input.sourceHarness === 'claude-code' &&
          isClaudeCodeInternalTranscriptMessage(message.content)) continue;
      const current = this.get<{ bodySynced: number; eventId: string | null }>(
        `SELECT body_synced AS bodySynced,event_id AS eventId
         FROM external_session_messages WHERE session_id=? AND source_item_id=?`,
        sessionId, message.id,
      );
      if (current?.bodySynced === 1 || current?.eventId) continue;
      const position = positions.get(message.id);
      if (position === undefined || !Number.isFinite(position)) continue;
      seen.add(message.id);
      candidates.push({ id: message.id, position });
    }
    if (!candidates.length) return { sequences, mergedEvents };

    const anchors = this.all<{
      id: string; position: number | null; seq: number; eventId: string; type: string;
    }>(
      `SELECT m.source_item_id AS id,coalesce(m.source_position,s.position) AS position,e.seq AS seq,
        e.id AS eventId,e.type AS type
       FROM external_session_messages AS m
       JOIN events AS e ON e.id=m.event_id AND e.session_id=m.session_id
       LEFT JOIN external_session_scan_items AS s
         ON s.source_harness=? AND s.source_profile_key=? AND s.source_external_id=?
        AND s.source_item_id=m.source_item_id
       WHERE m.session_id=? AND m.event_id IS NOT NULL`,
      input.sourceHarness, input.profileKey, input.externalId, sessionId,
    ).flatMap(row => {
      const position = positions.get(row.id) ?? (row.position === null ? undefined : Number(row.position));
      return position !== undefined && Number.isFinite(position) && Number.isFinite(row.seq)
        ? [{ position, seq: Number(row.seq), eventId: row.eventId, type: row.type }] : [];
    }).sort((left, right) => left.position - right.position || left.seq - right.seq);
    const unordered = anchors.some((anchor, index) =>
      index > 0 && (anchor.seq < anchors[index - 1].seq ||
        (anchor.position === anchors[index - 1].position && anchor.seq !== anchors[index - 1].seq)));
    if (unordered) {
      throw new ApiError(40901, '来源历史位置与现有事件顺序冲突，已暂停写入并保留当前历史');
    }

    const used = new Set(this.all<{ seq: number }>(
      'SELECT seq FROM events WHERE session_id=?', sessionId,
    ).map(row => Number(row.seq)).filter(Number.isFinite));
    candidates.sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
    const groups = new Map<string, {
      lower?: { position: number; seq: number; eventId: string; type: string };
      upper?: { position: number; seq: number; eventId: string; type: string };
      messages: Array<{ id: string; position: number }>;
    }>();
    for (const candidate of candidates) {
      let upperIndex = 0;
      while (upperIndex < anchors.length && anchors[upperIndex].position <= candidate.position) upperIndex++;
      const lower = upperIndex > 0 ? anchors[upperIndex - 1] : undefined;
      const upper = anchors[upperIndex];
      if (lower?.position === candidate.position || upper?.position === candidate.position) {
        throw new ApiError(40901, '来源历史位置与已绑定消息重复，已暂停写入并保留当前历史');
      }
      const key = (lower ? String(lower.position) : '') + ':' + (upper ? String(upper.position) : '');
      const group = groups.get(key) ?? { ...(lower ? { lower } : {}), ...(upper ? { upper } : {}), messages: [] };
      group.messages.push(candidate);
      groups.set(key, group);
    }

    let appended = maximumSeq;
    for (const group of groups.values()) {
      const messages = group.messages.sort((left, right) =>
        left.position - right.position || left.id.localeCompare(right.id));
      if (!group.upper) {
        for (const message of messages) {
          appended += 1;
          if (!Number.isFinite(appended)) {
            throw new ApiError(40901, '来源历史已超过可用的时间线编号范围，已暂停写入并保留当前历史');
          }
          sequences.set(message.id, appended);
          used.add(appended);
        }
        continue;
      }

      if (group.lower && group.lower.seq === group.upper.seq) {
        if (group.lower.eventId !== group.upper.eventId ||
            group.lower.type !== 'assistant_message' || group.upper.type !== 'assistant_message') {
          throw new ApiError(40901, '来源历史补入位置与现有事件顺序冲突，已暂停写入并保留当前历史');
        }
        // 同一轮的多个回答片段可能曾合并到一张助手事件。中间补回片段时按来源
        // 位置重建这张事件，避免把它硬插到同一个序号或拆成顺序错误的卡片。
        for (const message of messages) mergedEvents.set(message.id, group.upper.eventId);
        continue;
      }

      const low = group.lower?.seq ?? 0;
      const high = group.upper.seq;
      if (!(high > low)) {
        throw new ApiError(40901, '来源历史补入位置与现有事件顺序冲突，已暂停写入并保留当前历史');
      }
      const bounds = [low, ...[...used].filter(seq => seq > low && seq < high).sort((left, right) => left - right), high];
      const intervals = bounds.slice(1).map((right, index) => ({
        left: bounds[index], right, width: right - bounds[index],
      })).filter(interval => interval.width > 0)
        .sort((left, right) => right.width - left.width);
      let allocated: number[] | undefined;
      for (const interval of intervals) {
        const values: number[] = [];
        let previous = interval.left;
        for (let index = 1; index <= messages.length; index++) {
          const value = interval.left + interval.width * index / (messages.length + 1);
          if (!Number.isFinite(value) || !(value > previous) || !(value < interval.right) || used.has(value)) break;
          values.push(value);
          previous = value;
        }
        if (values.length === messages.length) {
          allocated = values;
          break;
        }
      }
      if (!allocated) {
        throw new ApiError(40901, '来源历史中间位置缺少可用的时间线编号，已暂停写入并保留现有事件');
      }
      messages.forEach((message, index) => {
        sequences.set(message.id, allocated[index]);
        used.add(allocated[index]);
      });
    }
    return { sequences, mergedEvents };
  }

  private externalSessionSourceUserEvent(
    harness: ExternalSessionHarness,
    profileKey: string,
    externalId: string,
    sourceMessageId: string,
    sessionId: string,
  ) {
    const current = this.get<{ position: number }>(
      `SELECT position FROM external_session_scan_items
       WHERE source_harness=? AND source_profile_key=? AND source_external_id=? AND source_item_id=?`,
      harness, profileKey, externalId, sourceMessageId,
    );
    if (!current) return undefined;
    // 只允许沿最近的前一个来源用户消息确认所属轮次。该用户尚未绑定或归属
    // 有歧义时必须停止，不能越过它把回答挂到更早的一轮。
    const sourceUser = this.get<{ id: string }>(
      `SELECT source_item_id AS id FROM external_session_scan_items
       WHERE source_harness=? AND source_profile_key=? AND source_external_id=?
         AND role='user' AND position<?
       ORDER BY position DESC LIMIT 1`,
      harness, profileKey, externalId, current.position,
    );
    if (!sourceUser) return undefined;
    return this.get<{ eventId: string }>(
      `SELECT event_id AS eventId FROM external_session_messages
       WHERE session_id=? AND source_item_id=? AND event_id IS NOT NULL`,
      sessionId, sourceUser.id,
    )?.eventId;
  }

  private eventTurnId(eventId: string | undefined) {
    if (!eventId) return undefined;
    const row = this.get<{ payloadJson: string }>(
      'SELECT payload_json AS payloadJson FROM events WHERE id=?', eventId);
    if (!row) return undefined;
    try {
      const value = JSON.parse(row.payloadJson) as { turnId?: unknown };
      return typeof value.turnId === 'string' && value.turnId ? value.turnId : undefined;
    } catch {
      return undefined;
    }
  }

  private insertAssistantEventForTurn(
    sessionId: string,
    userEventId: string | undefined,
    content: string,
  ) {
    const user = userEventId ? this.get<{ seq: number; payloadJson: string }>(
      `SELECT seq,payload_json AS payloadJson FROM events WHERE session_id=? AND id=?`,
      sessionId, userEventId) : undefined;
    let seq = Number(this.get<{ seq: number }>(
      'SELECT coalesce(max(seq),0) AS seq FROM events WHERE session_id=?', sessionId)?.seq ?? 0) + 1;
    if (user) {
      seq = this.assistantEventSequence(userEventId!, sessionId) ?? seq;
    }
    const id = randomUUID();
    const payload: Record<string, unknown> = { content };
    if (user) {
      try {
        const parsed = JSON.parse(user.payloadJson) as { turnId?: unknown };
        if (typeof parsed.turnId === 'string') payload.turnId = parsed.turnId;
      } catch {
        // 沿用无法解析历史事件的普通助手消息形态。
      }
    }
    this.run(`INSERT INTO events(id,session_id,seq,role,type,payload_json,created_at)
      VALUES (?,?,?,?,?,?,?)`, id, sessionId, seq, 'assistant', 'assistant_message', JSON.stringify(payload), now());
    return id;
  }

  private updateAssistantEvent(eventId: string, content: string) {
    const event = this.get<{ payloadJson: string }>(
      'SELECT payload_json AS payloadJson FROM events WHERE id=?', eventId);
    if (!event) return;
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(event.payloadJson) as Record<string, unknown>; } catch { /* 重建有效载荷 */ }
    this.run('UPDATE events SET payload_json=? WHERE id=?',
      JSON.stringify({ ...payload, content }), eventId);
  }

  /**
   * 登记本轮原生消息与本地可见事件的对应关系。完整落盘的消息不再重复导入；
   * 原生端已有但本地缺失或只显示部分正文的消息保留待补齐状态。
   */
  recordExternalSessionTurn(
    sessionId: string,
    messages: ExternalSessionCapturedMessage[],
    local: ExternalSessionLocalTurn,
    sourceRevision?: string,
    sourceCwd?: string,
  ): RecordExternalSessionTurnResult {
    const normalize = (value: string) => value.replace(/\r\n?/gu, '\n').trim();
    const comparable = (value: string) => normalize(value).replace(/\n+/gu, '');
    const assistantContent = normalize(local.assistantContent ?? '');
    const assistantMessages = messages.filter(message =>
      !message.internal && message.role === 'assistant' && message.content.trim());
    const combinedAssistant = normalize(assistantMessages.map(message => message.content).join('\n\n'));
    const localComparable = comparable(assistantContent);
    const sourceComparable = comparable(combinedAssistant);
    const sourceIsComplete = Boolean(sourceComparable) &&
      (!localComparable || sourceComparable.startsWith(localComparable));
    const relatedAssistant = Boolean(sourceComparable) && (
      sourceIsComplete || localComparable.startsWith(sourceComparable));
    const userMatch = local.userSourceMessageId
      ? messages.find(message => !message.internal && message.role === 'user' && message.id === local.userSourceMessageId)
      : undefined;
    let assistantComplete = sourceIsComplete;
    let mappedAssistantEvent = relatedAssistant
      ? local.assistantEventId ?? (local.userEventId ? this.insertAssistantEventForTurn(
        sessionId, local.userEventId, sourceIsComplete ? combinedAssistant : assistantContent) : undefined)
      : local.assistantEventId;
    this.transaction(() => {
      const positionState = this.get<{ count: number; maximum: number | null }>(
        `SELECT count(source_position) AS count,max(source_position) AS maximum
         FROM external_session_messages WHERE session_id=?`, sessionId);
      let nextSourcePosition = Number(positionState?.count ?? 0) > 0 &&
        positionState?.maximum !== null && positionState?.maximum !== undefined
        ? Number(positionState!.maximum) + 1 : null;
      if (mappedAssistantEvent && sourceIsComplete && combinedAssistant) {
        this.updateAssistantEvent(mappedAssistantEvent, combinedAssistant);
      } else if (!mappedAssistantEvent && sourceIsComplete && assistantMessages.length) {
        mappedAssistantEvent = this.insertAssistantEventForTurn(sessionId, local.userEventId, combinedAssistant);
      }
      for (const message of messages) {
        if (!message.id) continue;
        const createdAt = message.createdAt && !Number.isNaN(Date.parse(message.createdAt))
          ? new Date(message.createdAt).toISOString() : null;
        const internal = message.internal === true;
        const isMappedUser = !internal && message === userMatch;
        const isMappedAssistant = !internal && assistantMessages.includes(message);
        const eventId = internal ? undefined
          : isMappedUser ? local.userEventId : isMappedAssistant ? mappedAssistantEvent : undefined;
        const bodySynced = internal ||
          isMappedUser || isMappedAssistant && assistantComplete && Boolean(mappedAssistantEvent);
        const explicitPosition = typeof message.sourcePosition === 'number' &&
          Number.isFinite(message.sourcePosition) && message.sourcePosition >= 0
          ? message.sourcePosition : undefined;
        const sourcePosition = explicitPosition ?? nextSourcePosition;
        if (sourcePosition !== null) {
          nextSourcePosition = nextSourcePosition === null
            ? sourcePosition + 1 : Math.max(nextSourcePosition, sourcePosition + 1);
        }
        const existing = this.get<{ bodySynced: number; origin: string }>(`SELECT body_synced AS bodySynced,origin
          FROM external_session_messages WHERE session_id=? AND source_item_id=?`, sessionId, message.id);
        if (existing?.bodySynced === 1) {
          if (eventId) {
            this.run(`UPDATE external_session_messages SET event_id=coalesce(event_id,?)
              WHERE session_id=? AND source_item_id=?`, eventId, sessionId, message.id);
          }
          continue;
        }
        this.run(`INSERT INTO external_session_messages
          (session_id,source_item_id,role,created_at,origin,content,body_synced,event_id,source_position)
          VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT(session_id,source_item_id) DO UPDATE SET
            role=excluded.role,created_at=coalesce(excluded.created_at,created_at),
            content=excluded.content,body_synced=excluded.body_synced,
            event_id=coalesce(excluded.event_id,event_id),
            source_position=coalesce(excluded.source_position,source_position)`,
        sessionId, message.id, message.role, createdAt, internal ? 'internal' : 'local', message.content.trim(), Number(bodySynced),
        eventId ?? null, sourcePosition);
      }
      if (sourceRevision) this.updateExternalSessionRevision(sessionId, sourceRevision, sourceCwd);
    });
    if (!sourceIsComplete && localComparable.startsWith(sourceComparable)) assistantComplete = false;
    return {
      hasAssistant: assistantMessages.length > 0,
      assistantComplete: Boolean(assistantComplete && mappedAssistantEvent),
    };
  }

  recordPendingExternalSessionTurn(
    sessionId: string,
    turnId: string,
    harnessId: ExternalSessionHarness,
    externalId: string,
    evidence: unknown,
    local: ExternalSessionLocalTurn,
  ) {
    this.run('DELETE FROM external_session_pending_turns WHERE session_id=? AND turn_id=?', sessionId, turnId);
    this.run(`INSERT INTO external_session_pending_turns
      (id,session_id,turn_id,source_harness,source_external_id,evidence_json,local_json,created_at)
      VALUES (?,?,?,?,?,?,?,?)`,
    randomUUID(), sessionId, turnId, harnessId, externalId, JSON.stringify(evidence), JSON.stringify(local), now());
  }

  pendingExternalSessionTurns(sessionId: string) {
    return this.all<{
      id: string; turnId: string; sourceHarness: ExternalSessionHarness; sourceExternalId: string;
      evidenceJson: string; localJson: string;
    }>(`SELECT id,turn_id AS turnId,source_harness AS sourceHarness,source_external_id AS sourceExternalId,
      evidence_json AS evidenceJson,local_json AS localJson FROM external_session_pending_turns
      WHERE session_id=? ORDER BY created_at,rowid`, sessionId);
  }

  deletePendingExternalSessionTurn(id: string) {
    this.run('DELETE FROM external_session_pending_turns WHERE id=?', id);
  }

  externalSessionImportedMessages(sessionId: string) {
    const imported = new Map<string, { role: 'user' | 'assistant'; content: string }>();
    const rows = this.all<{ payloadJson: string; role: 'user' | 'assistant' }>(
      "SELECT payload_json AS payloadJson, role FROM events WHERE session_id=? " +
      "AND type IN ('user_message','assistant_message') ORDER BY seq", sessionId);
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payloadJson) as {
          imported?: boolean;
          content?: string;
          importSource?: { sourceItemId?: string };
        };
        if (payload.imported && payload.importSource?.sourceItemId && typeof payload.content === 'string') {
          imported.set(payload.importSource.sourceItemId, { role: row.role, content: payload.content });
        }
      } catch {
        // 忽略损坏的历史事件；来源消息 ID 的截断保护仍由 external_session_messages 负责。
      }
    }
    return imported;
  }

  updateExternalSessionRevision(sessionId: string, sourceRevision: string, sourceCwd?: string) {
    this.run('UPDATE external_session_imports SET source_revision=?, source_cwd=coalesce(?,source_cwd), updated_at=? WHERE session_id=?',
      sourceRevision, sourceCwd ?? null, now(), sessionId);
  }

  /**
   * 在一个事务中创建工作区/会话（或复用已导入的来源）并追加去重后的可见文字历史。
   * 导入消息保留来源时间与标记，不写 turn_started、任务用量或审批。
   */
  importExternalSession(input: ImportExternalSessionInput): ImportExternalSessionResult {
    return this.transaction(() => {
      const existing = this.externalSessionImportBySource(
        input.sourceHarness, input.profileKey, input.externalId);
      let createdSession = false;
      let createdWorkspace = false;
      let sessionId: string;
      let workspaceId: string;
      if (existing) {
        sessionId = existing.sessionId;
        workspaceId = this.session(sessionId).workspaceId;
      } else {
        if (input.workspaceId) {
          workspaceId = this.workspace(input.workspaceId).id;
        } else if (input.newWorkspace) {
          workspaceId = randomUUID();
          this.run('INSERT INTO workspaces(id,name,kind,root_path,last_opened_at,sort_order) VALUES (?,?,?,?,?,?)',
            workspaceId, input.newWorkspace.name, 'coding', input.newWorkspace.rootPath, now(),
            this.nextWorkspaceSortOrder());
          createdWorkspace = true;
        } else {
          throw new ApiError(40901, '未找到匹配的工作区，请确认复用现有工作区或登记原目录');
        }
        const workspace = this.workspace(workspaceId);
        sessionId = randomUUID();
        const timestamp = now();
        const boundNow = input.mode === 'resume' && input.complete;
        this.run('INSERT INTO sessions(id,workspace_id,scene,permission_mode,title,title_auto,updated_at,' +
          'active_harness,active_model,active_provider,active_model_source) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        sessionId, workspace.id, workspace.kind === 'coding' ? 'coding' : 'office', input.permissionMode,
        input.title, 0, input.sourceUpdatedAt || timestamp,
        boundNow ? input.sourceHarness : NATIVE_HARNESS, boundNow ? input.model ?? '' : '', '',
        boundNow ? input.model ? 'native' : 'default' : 'native');
        this.run('INSERT INTO external_session_imports(session_id,source_harness,source_profile_key,' +
          'source_external_id,source_cwd,source_revision,imported_through,imported_count,resume_bound,created_at,updated_at) ' +
          'VALUES (?,?,?,?,?,?,?,0,0,?,?)',
        sessionId, input.sourceHarness, input.profileKey, input.externalId, input.sourceCwd ?? null,
        input.sourceRevision, input.complete ? null : input.importedThrough ?? null, timestamp, timestamp);
        createdSession = true;
      }

      let seq = Number(this.get<{ seq: number }>(
        'SELECT coalesce(max(seq),0) AS seq FROM events WHERE session_id=?', sessionId)?.seq ?? 0);
      const sourcePositions = input.sourcePositions ?? new Map<string, number>(this.all<{ id: string; position: number }>(
        `SELECT source_item_id AS id,position FROM external_session_scan_items
         WHERE source_harness=? AND source_profile_key=? AND source_external_id=?`,
        input.sourceHarness, input.profileKey, input.externalId,
      ).map(row => [row.id, row.position] as const));
      let appendAfterPosition = this.get<{ position: number | null }>(
        `SELECT max(s.position) AS position
         FROM external_session_scan_items AS s
         JOIN external_session_messages AS m
           ON m.session_id=? AND m.source_item_id=s.source_item_id
         JOIN events AS e ON e.id=m.event_id AND e.session_id=m.session_id
         WHERE s.source_harness=? AND s.source_profile_key=? AND s.source_external_id=?`,
        sessionId, input.sourceHarness, input.profileKey, input.externalId,
      )?.position ?? -1;
      const insertEvent = this.db.prepare('INSERT INTO events(id,session_id,seq,role,type,payload_json,created_at) ' +
        'VALUES (?,?,?,?,?,?,?)');
      const fallbackTime = input.sourceUpdatedAt || now();
      let importedMessages = 0;
      const repairedSourceIds = new Set<string>();
      for (const eventId of input.repairEventIds ?? []) {
        const rows = this.all<{
          id: string; role: 'user' | 'assistant'; content: string; createdAt: string | null;
        }>(`SELECT source_item_id AS id,role,content,created_at AS createdAt
          FROM external_session_messages WHERE session_id=? AND event_id=?
          ORDER BY rowid`, sessionId, eventId);
        const event = this.get<{ role: 'user' | 'assistant'; payloadJson: string }>(
          'SELECT role,payload_json AS payloadJson FROM events WHERE session_id=? AND id=?', sessionId, eventId);
        if (!event || !rows.length || rows.some(row => !row.content.trim())) continue;
        const content = rows.map(row => row.content.trim()).join('\n\n');
        let payload: Record<string, unknown> = {};
        try { payload = JSON.parse(event.payloadJson) as Record<string, unknown>; } catch { /* 重建有效载荷 */ }
        const first = rows[0];
        const localTurnEvent = typeof payload.turnId === 'string' && payload.turnId.length > 0;
        const repairedPayload: Record<string, unknown> = {
          ...payload,
          content,
          importSource: {
            harnessId: input.sourceHarness,
            profileKey: input.profileKey,
            externalId: input.externalId,
            sourceItemId: first.id,
            ...(first.createdAt ? { sourceCreatedAt: first.createdAt } : {}),
          },
        };
        if (!localTurnEvent) repairedPayload.imported = true;
        else delete repairedPayload.imported;
        const nextPayload = JSON.stringify(repairedPayload);
        this.run('UPDATE events SET payload_json=? WHERE session_id=? AND id=?', nextPayload, sessionId, eventId);
        for (const row of rows) {
          this.run(`UPDATE external_session_messages SET origin=?,body_synced=1,content=?
            WHERE session_id=? AND source_item_id=?`,
          localTurnEvent ? 'local' : 'imported', row.content.trim(), sessionId, row.id);
          repairedSourceIds.add(row.id);
        }
        importedMessages++;
      }
      // 先把整批来源消息映射到已有事件之间的空位，再写入事件。逐条取中点会
      // 在几十条中间历史后耗尽浮点数精度；预先按缺口分配可保持来源顺序。
      const plannedSources = this.planImportedSourceEventSequences(
        input, sessionId, sourcePositions, repairedSourceIds, seq);
      const plannedSourceSequences = plannedSources.sequences;
      for (const message of input.messages) {
        const content = message.content.trim();
        if (!content || !message.id) continue;
        const createdAt = message.createdAt && !Number.isNaN(Date.parse(message.createdAt))
          ? new Date(message.createdAt).toISOString() : fallbackTime;
        const role = message.role === 'user' ? 'user' : 'assistant';
        const sourcePosition = sourcePositions.get(message.id);
        const current = this.get<{ bodySynced: number; eventId: string | null }>(`SELECT body_synced AS bodySynced,
          event_id AS eventId
          FROM external_session_messages WHERE session_id=? AND source_item_id=?`, sessionId, message.id);
        if (current?.bodySynced === 1 || repairedSourceIds.has(message.id)) continue;
        if (input.sourceHarness === 'claude-code' && isClaudeCodeInternalTranscriptMessage(content)) {
          // 保留来源 ID 和正文用于后续完整性核对，但不生成聊天事件，也不计入可见导入量。
          this.run(`INSERT INTO external_session_messages
            (session_id,source_item_id,role,created_at,origin,content,body_synced,event_id,source_position)
            VALUES (?,?,?,?,?,?,1,NULL,?)
            ON CONFLICT(session_id,source_item_id) DO UPDATE SET
              role=excluded.role,created_at=coalesce(excluded.created_at,created_at),
              origin='internal',content=excluded.content,body_synced=1,event_id=NULL,
              source_position=coalesce(excluded.source_position,source_position)`,
          sessionId, message.id, role, createdAt, 'internal', content, sourcePosition ?? null);
          continue;
        }
        if (current?.eventId) {
          this.run(`UPDATE external_session_messages SET content=?,body_synced=0
            WHERE session_id=? AND source_item_id=?`, content, sessionId, message.id);
          continue;
        }
        const mergedEventId = plannedSources.mergedEvents.get(message.id);
        if (mergedEventId) {
          this.run(`INSERT INTO external_session_messages
            (session_id,source_item_id,role,created_at,origin,content,body_synced,event_id,source_position)
            VALUES (?,?,?,?,?,?,1,?,?)
            ON CONFLICT(session_id,source_item_id) DO UPDATE SET
              role=excluded.role,created_at=coalesce(excluded.created_at,created_at),
              origin='imported',content=excluded.content,body_synced=1,
              event_id=excluded.event_id,source_position=coalesce(excluded.source_position,source_position)`,
          sessionId, message.id, message.role, createdAt, 'imported', content, mergedEventId, sourcePosition ?? null);
          importedMessages++;
          continue;
        }
        const type = role === 'user' ? 'user_message' : 'assistant_message';
        let eventSeq = plannedSourceSequences.get(message.id);
        let anchoredUserEvent: string | undefined;
        if (role === 'assistant') {
          anchoredUserEvent = this.externalSessionSourceUserEvent(
            input.sourceHarness, input.profileKey, input.externalId, message.id, sessionId);
          if (eventSeq === undefined && anchoredUserEvent) {
            eventSeq = this.assistantEventSequence(anchoredUserEvent, sessionId);
          }
        }
        if (eventSeq === undefined) {
          if (sourcePosition !== undefined && sourcePosition > appendAfterPosition) {
            eventSeq = seq + 1;
            appendAfterPosition = sourcePosition;
          } else {
            eventSeq = this.importedSourceEventSequence(
              input.sourceHarness, input.profileKey, input.externalId, message.id, sessionId, sourcePosition);
          }
        }
        const localTurnId = this.eventTurnId(anchoredUserEvent);
        const eventId = randomUUID();
        this.run(`INSERT INTO external_session_messages
          (session_id,source_item_id,role,created_at,origin,content,body_synced,event_id,source_position)
          VALUES (?,?,?,?,?,?,1,?,?)
          ON CONFLICT(session_id,source_item_id) DO UPDATE SET
            role=excluded.role,created_at=coalesce(excluded.created_at,created_at),origin='imported',
            content=excluded.content,body_synced=1,event_id=coalesce(excluded.event_id,event_id),
            source_position=coalesce(excluded.source_position,source_position)`,
        sessionId, message.id, message.role, createdAt, 'imported', content, eventId, sourcePosition ?? null);
        const payload = JSON.stringify({
          content,
          ...(localTurnId ? { turnId: localTurnId } : { imported: true }),
          ...(!localTurnId && { importSource: {
              harnessId: input.sourceHarness,
              profileKey: input.profileKey,
              externalId: input.externalId,
              sourceItemId: message.id,
              ...(message.turnKey ? { sourceTurnKey: message.turnKey } : {}),
              ...(message.createdAt ? { sourceCreatedAt: createdAt } : {}),
            } }),
        });
        insertEvent.run(eventId, sessionId, eventSeq, role, type, payload, createdAt);
        if (eventSeq > seq) seq = eventSeq;
        importedMessages++;
      }
      for (const eventId of new Set(plannedSources.mergedEvents.values())) {
        const rows = this.all<{ content: string }>(
          `SELECT content FROM external_session_messages
           WHERE session_id=? AND event_id=? AND body_synced=1
           ORDER BY source_position,rowid`, sessionId, eventId);
        const content = rows.map(row => row.content.trim()).filter(Boolean).join('\n\n');
        if (content) this.updateAssistantEvent(eventId, content);
      }

      let resumeBound = existing?.resumeBound ?? false;
      const bindNow = input.mode === 'resume' && input.complete;
      const pauseIncompleteResume = Boolean(existing?.resumeBound && input.mode === 'resume' && !input.complete);
      if (pauseIncompleteResume) {
        resumeBound = false;
        // 未同步完整的新历史不能继续沿用旧游标或原线程绑定。
        this.clearHarnessBinding(sessionId, input.sourceHarness);
      }
      if (bindNow) {
        this.saveHarnessBinding(sessionId, input.sourceHarness, {
          externalSessionId: input.externalId,
          lastSyncedSeq: seq,
          receiverVersion: input.receiverVersion,
          routeId: input.routeId ?? '',
        });
        resumeBound = true;
      }
      if (bindNow || existing) {
        const keepCurrentHarness = Boolean(existing && !existing.resumeBound && input.mode === 'history');
        const current = this.session(sessionId);
        this.run('UPDATE sessions SET updated_at=?, active_harness=?, active_model=?, active_provider=?, active_model_source=? WHERE id=?',
          existing ? now() : input.sourceUpdatedAt || now(),
          resumeBound ? input.sourceHarness : keepCurrentHarness ? current.activeHarness ?? NATIVE_HARNESS : NATIVE_HARNESS,
          resumeBound ? input.model ?? '' : keepCurrentHarness ? current.activeModel ?? '' : '',
          resumeBound ? '' : keepCurrentHarness ? this.sessionProvider(sessionId) ?? '' : '',
          resumeBound ? input.model ? 'native' : 'default' : keepCurrentHarness ? current.activeModelSource ?? 'native' : 'native',
          sessionId);
      }
      this.run('UPDATE external_session_imports SET source_cwd=?, source_revision=?, imported_through=?, ' +
        'imported_count=imported_count+?, resume_bound=?, updated_at=? WHERE session_id=?',
      input.sourceCwd ?? null, input.sourceRevision, input.complete ? null : input.importedThrough ?? null,
      importedMessages, resumeBound ? 1 : 0, now(), sessionId);
      return {
        sessionId, workspaceId, importedMessages,
        totalImported: Number(this.get<{ count: number }>(
          "SELECT count(*) AS count FROM external_session_messages WHERE session_id=? AND origin='imported' AND body_synced=1",
          sessionId)?.count ?? 0),
        resumeBound, createdSession, createdWorkspace,
      };
    });
  }

  private handoffSelectionValue({ payloadJson, ...row }: HandoffSelectionRow): StoredHandoffSelection {
    return { ...row, payload: JSON.parse(payloadJson) as Record<string, unknown> };
  }

  /**
   * 交接卡可见的待处置项：pending（下轮注入）、sending（在途）、paused（送达
   * 未知待核对，用户明确重选或放弃）。发送规划只消费 status='pending'，
   * paused 绝不自动注入。
   */
  pendingHandoffSelections(sessionId: string, harnessId: HarnessId): StoredHandoffSelection[] {
    return this.all<HandoffSelectionRow>(
      'SELECT id, session_id AS sessionId, harness_id AS harnessId, kind, source_seq AS sourceSeq, ' +
      'source_round AS round, source_turn_id AS sourceTurnId, label, preview, payload_json AS payloadJson, ' +
      'status, turn_id AS turnId, created_at AS createdAt, delivered_at AS deliveredAt ' +
      "FROM session_handoff_selections WHERE session_id=? AND harness_id=? AND status IN ('pending','sending','paused') ORDER BY created_at, id",
      sessionId, harnessId,
    ).map(row => this.handoffSelectionValue(row));
  }

  private supersedeHandoffChoices(sessionId: string, harnessId: HarnessId) {
    this.run(`UPDATE session_handoff_selections SET status='cancelled'
      WHERE session_id=? AND harness_id=? AND status='pending'`, sessionId, harnessId);
    // 保留在途项的回执和待核对能力，仅阻止确知未送达时再次自动注入。
    this.run(`UPDATE session_handoff_selections
      SET payload_json=json_set(payload_json,'$.supersededWhileSending',1)
      WHERE session_id=? AND harness_id=? AND status='sending'`, sessionId, harnessId);
  }

  replacePendingHandoffSelection(selection: StoredHandoffSelection) {
    this.transaction(() => {
      this.supersedeHandoffChoices(selection.sessionId, selection.harnessId);
      this.run('INSERT INTO session_handoff_selections VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        selection.id, selection.sessionId, selection.harnessId, selection.kind, selection.sourceSeq, selection.round,
        selection.sourceTurnId ?? null, selection.label, selection.preview, JSON.stringify(selection.payload),
        selection.status, selection.turnId ?? null, selection.createdAt, selection.deliveredAt ?? null);
    });
    return selection;
  }

  handoffSelection(sessionId: string, harnessId: HarnessId, id: string) {
    const row = this.get<HandoffSelectionRow>(
      'SELECT id, session_id AS sessionId, harness_id AS harnessId, kind, source_seq AS sourceSeq, ' +
      'source_round AS round, source_turn_id AS sourceTurnId, label, preview, payload_json AS payloadJson, ' +
      'status, turn_id AS turnId, created_at AS createdAt, delivered_at AS deliveredAt ' +
      'FROM session_handoff_selections WHERE session_id=? AND harness_id=? AND id=?',
      sessionId, harnessId, id,
    );
    return row && this.handoffSelectionValue(row);
  }

  /** 与写入用户消息处于同一事务，避免发送后仍被取消接口改成 cancelled。 */
  claimPendingHandoffSelections(sessionId: string, harnessId: HarnessId, ids: string[], turnId: string) {
    for (const id of ids) {
      const result = this.run(
        "UPDATE session_handoff_selections SET status='sending', turn_id=? " +
        "WHERE session_id=? AND harness_id=? AND id=? AND status='pending'",
        turnId, sessionId, harnessId, id,
      );
      if (Number(result.changes) !== 1) {
        const current = this.handoffSelection(sessionId, harnessId, id);
        if (!current) throw new ApiError(40401, '交接项不存在');
        throw new ApiError(40901, current.status === 'sending'
          ? '交接内容已随本轮消息发出，正在等待接收确认'
          : current.status === 'delivered' ? '交接内容已送达'
            : current.status === 'paused' ? '交接内容送达未知已暂停待核对，请在交接卡明确重选或放弃' : '交接内容已取消');
      }
    }
  }

  cancelPendingHandoffSelection(sessionId: string, harnessId: HarnessId, id: string) {
    // sending 仅在会话无活跃轮次时由路由层放行（孤儿可取消）；活跃轮次的 409 由路由守卫保留。
    // paused 是送达未知待核对项，取消即用户明确放弃，不留死状态。
    const result = this.run("UPDATE session_handoff_selections SET status='cancelled' " +
      "WHERE session_id=? AND harness_id=? AND id=? AND status IN ('pending','sending','paused')", sessionId, harnessId, id);
    if (Number(result.changes) === 1) return;
    const current = this.handoffSelection(sessionId, harnessId, id);
    if (!current) throw new ApiError(40401, '交接项不存在');
    throw new ApiError(40901, current.status === 'sending'
      ? '交接内容已随本轮消息发出，不能再取消'
      : current.status === 'delivered' ? '交接内容已送达，不能再取消' : '交接内容已取消');
  }

  /**
   * 用户明确重选送达未知（paused）交接项：回 pending 随下一条消息注入一次。
   * 与新确认一致，同一会话+引擎只保留一个 pending，原 pending 被 supersede。
   */
  reselectPausedHandoffSelection(sessionId: string, harnessId: HarnessId, id: string) {
    this.transaction(() => {
      const current = this.handoffSelection(sessionId, harnessId, id);
      if (!current) throw new ApiError(40401, '交接项不存在');
      if (current.status !== 'paused') {
        throw new ApiError(40901, current.status === 'pending'
          ? '交接内容已在待发送中'
          : current.status === 'sending' ? '交接内容已随本轮消息发出，正在等待接收确认'
            : current.status === 'delivered' ? '交接内容已送达' : '交接内容已取消');
      }
      this.supersedeHandoffChoices(sessionId, harnessId);
      this.run("UPDATE session_handoff_selections SET status='pending', turn_id=NULL, " +
        "payload_json=json_remove(payload_json,'$.supersededWhileSending') " +
        "WHERE session_id=? AND harness_id=? AND id=? AND status='paused'", sessionId, harnessId, id);
    });
  }

  markHandoffSelectionsDelivered(sessionId: string, ids: string[], turnId: string) {
    if (!ids.length) return;
    const timestamp = now();
    this.transaction(() => {
      for (const id of ids) {
        this.run("UPDATE session_handoff_selections SET status='delivered', turn_id=?, delivered_at=? " +
          "WHERE session_id=? AND id=? AND turn_id=? AND status IN ('sending','pending')",
        turnId, timestamp, sessionId, id, turnId);
      }
    });
  }

  /**
   * sending 交接项三态结算（进程内 release 与启动/发送前对账共用同一判定，
   * 证据定义见文件上方三态说明）：确认送达→delivered；确知未送达→pending
   * 并清 turn_id，下轮可重新 claim；送达未知（已开始无回执无确知证据，含
   * 崩溃无终态、outcome_unknown、普通断线、aborted）→paused 保留 turn_id
   * 待核对，不自动重发、不静默丢失。turn_started 未落的剩余项确知未发出，
   * 回 pending。单事务内按序收敛，重复执行幂等。
   * 调用方必须保证目标会话无活跃轮次（启动全量版在恢复中断轮次之前执行），
   * 保证游标证据只可能来自该轮本身而非后续轮次。
   */
  private settleSendingHandoffSelections(scope: string, params: string[]) {
    // 仅明确被替代的旧项不再自动恢复，旧库批量对账产生的 pending 彼此独立。
    const restore = `UPDATE session_handoff_selections SET status=CASE
      WHEN json_extract(payload_json,'$.supersededWhileSending')=1 THEN 'cancelled'
      ELSE 'pending' END, turn_id=NULL`;
    this.transaction(() => {
      this.run(`UPDATE session_handoff_selections SET status='delivered', delivered_at=?
        WHERE status='sending'${scope} AND turn_id IS NOT NULL AND ${deliveredTurnEvidence}`,
      now(), ...params);
      this.run(`${restore}
        WHERE status='sending'${scope} AND turn_id IS NOT NULL
          AND ${confirmedNotDeliveredEvidence}`, ...params);
      this.run(`UPDATE session_handoff_selections SET status='paused'
        WHERE status='sending'${scope} AND turn_id IS NOT NULL
          AND (${startedTurnEvidence} OR ${outcomeUnknownTurnEvidence})`, ...params);
      this.run(`${restore}
        WHERE status='sending'${scope}`, ...params);
    });
  }

  /** 轮末释放本轮 sending 交接项，按三态结算（见 settleSendingHandoffSelections）。 */
  releaseSendingHandoffSelections(sessionId: string, ids: string[], turnId: string) {
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(',');
    this.settleSendingHandoffSelections(
      ` AND session_id=? AND turn_id=? AND id IN (${placeholders})`,
      [sessionId, turnId, ...ids],
    );
  }

  /** sending 孤儿对账（进程中断、release 入队竞态后），按三态结算。 */
  recoverSendingHandoffSelections(sessionId?: string) {
    this.settleSendingHandoffSelections(
      sessionId ? ' AND session_id=?' : '',
      sessionId ? [sessionId] : [],
    );
  }

  pendingHarnessSwitch(
    sessionId: string, target: HarnessId,
  ): { eventId: string; payload: HarnessSwitchedPayload } | undefined {
    const row = this.get<{ eventId: string; payloadJson: string }>(`
      SELECT id AS eventId, payload_json AS payloadJson
      FROM events
      WHERE session_id=? AND type='harness_switched' AND json_valid(payload_json)
      ORDER BY seq DESC LIMIT 1
    `, sessionId);
    if (!row) return undefined;
    let payload: HarnessSwitchedPayload;
    try {
      const parsed = JSON.parse(row.payloadJson) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      payload = parsed as HarnessSwitchedPayload;
    } catch {
      return undefined;
    }
    if (payload.toHarness !== target) return undefined;
    const handoffId = typeof payload.handoffId === 'string' ? payload.handoffId : '';
    const completed = this.get(`
      SELECT 1 AS found
      FROM events
      WHERE session_id=? AND type='harness_handoff_result' AND json_valid(payload_json)
        AND (
          json_extract(payload_json,'$.selectionEventId')=?
          OR (CAST(? AS TEXT) <> '' AND json_extract(payload_json,'$.handoffId')=?)
        )
      LIMIT 1
    `, sessionId, row.eventId, handoffId ?? '', handoffId ?? '');
    if (completed) return undefined;
    return { eventId: row.eventId, payload };
  }

  harnessConfigs(): Record<string, HarnessRuntimeConfig> {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='harness_configs'");
    return row ? JSON.parse(row.value) as Record<string, HarnessRuntimeConfig> : {};
  }

  harnessConfig(id: HarnessId) {
    return (id.startsWith('acp-') ? this.customAcpHarnesses()[id] : undefined) ?? this.harnessConfigs()[id];
  }

  agentModelConnections(): AgentModelConnection[] {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='agent_model_connections'");
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.value) as unknown;
      return Array.isArray(parsed) ? parsed as AgentModelConnection[] : [];
    } catch {
      return [];
    }
  }

  agentModelConnection(id: string) {
    return this.agentModelConnections().find(connection => connection.id === id);
  }

  saveAgentModelConnection(input: AgentModelConnectionInput, fixedId?: string) {
    const connections = this.agentModelConnections();
    const id = fixedId ?? randomUUID();
    const previous = connections.find(connection => connection.id === id);
    if (fixedId && !previous) throw new ApiError(40401, 'Agent 模型连接不存在');
    const sameRoute = previous && previous.providerId === input.providerId && previous.protocol === input.protocol &&
      previous.baseUrl === input.baseUrl && previous.authMode === input.authMode;
    const next: AgentModelConnection = { ...input, id, revision: sameRoute ? previous.revision : randomUUID() };
    const saved = previous
      ? connections.map(connection => connection.id === id ? next : connection)
      : [...connections, next];
    this.saveAgentModelConnections(saved);
    if (previous && !sameRoute) {
      this.invalidateModelVisionCapabilities(previous.providerId, { connectionId: previous.id });
    }
    return next;
  }

  deleteAgentModelConnection(id: string) {
    const connections = this.agentModelConnections();
    const target = connections.find(connection => connection.id === id);
    if (!target) throw new ApiError(40401, 'Agent 模型连接不存在');
    this.saveAgentModelConnections(connections.filter(connection => connection.id !== id));
    this.invalidateModelVisionCapabilities(target.providerId, { connectionId: id });
  }

  private saveAgentModelConnections(connections: AgentModelConnection[]) {
    this.run("INSERT INTO app_settings VALUES ('agent_model_connections',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify(connections));
  }

  harnessProbes(): Record<string, StoredHarnessProbe> {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='harness_probe_cache'");
    if (!row) return {};
    try {
      const parsed = JSON.parse(row.value) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, StoredHarnessProbe> : {};
    } catch {
      return {};
    }
  }

  saveHarnessProbes(records: Record<string, StoredHarnessProbe>) {
    this.run("INSERT INTO app_settings VALUES ('harness_probe_cache',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify(records));
  }

  saveHarnessConfig(id: HarnessId, patch: Pick<UpdateHarnessConfigInput,
    'executablePath' | 'defaultModel' | 'sharedConnectionId' | 'sharedModelId' | 'protocol'>) {
    const configs = this.harnessConfigs();
    const config = { ...configs[id], ...patch };
    if (config.sharedConnectionId === '') delete config.sharedConnectionId;
    if (config.sharedModelId === '') delete config.sharedModelId;
    this.run("INSERT INTO app_settings VALUES ('harness_configs',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify({ ...configs, [id]: config }));
    return config;
  }

  /** 一键安装器或升级渠道定位到的稳定入口，与用户手动配置分开保存，避免相互覆盖。 */
  saveInstalledHarnessExecutable(id: HarnessId, executablePath: string) {
    const configs = this.harnessConfigs();
    const config = { ...configs[id] };
    if (executablePath) config.installedExecutablePath = executablePath;
    else delete config.installedExecutablePath;
    this.run("INSERT INTO app_settings VALUES ('harness_configs',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify({ ...configs, [id]: config }));
    return config;
  }

  customAcpHarnesses(): Record<string, StoredAcpHarness> {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='custom_acp_harnesses'");
    if (!row) return {};
    const configs = JSON.parse(row.value) as Record<string, StoredAcpHarness>;
    return Object.fromEntries(Object.entries(configs).map(([id, config]) => [id, {
      ...config,
      receiverVersion: Number.isSafeInteger(config.receiverVersion) && config.receiverVersion > 0
        ? config.receiverVersion : 1,
    }]));
  }

  private writeCustomAcpHarnesses(configs: Record<string, StoredAcpHarness>) {
    this.run("INSERT INTO app_settings VALUES ('custom_acp_harnesses',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify(configs));
  }

  saveCustomAcpHarness(id: string, input: UpdateHarnessConfigInput & Pick<CreateAcpHarnessInput, 'presetId'>,
    host: HostBridge, assertReceiverCanChange?: (changed: boolean) => void) {
    const configs = this.customAcpHarnesses();
    const existing = configs[id];
    const { env, ...patch } = input;
    const name = patch.name ?? existing?.name;
    const command = patch.command ?? existing?.command;
    if (!name || !command) throw new ApiError(40001, 'ACP 引擎名称和命令不能为空');
    const envCipher = new Map(Object.entries(existing?.envCipher ?? {}));
    for (const [key, value] of Object.entries(env ?? {})) {
      if (process.platform === 'win32') {
        const previous = [...envCipher.keys()].find(name => name.toUpperCase() === key.toUpperCase());
        if (previous) envCipher.delete(previous);
      }
      if (existing && value === '') envCipher.delete(key);
      else envCipher.set(key, host.encrypt(value));
    }
    const identity = (value: Pick<StoredAcpHarness, 'command' | 'executablePath' | 'presetId' | 'args' | 'envCipher'>) => ({
      command: value.command,
      executablePath: value.executablePath,
      presetId: value.presetId,
      args: value.args,
      envCipher: Object.entries(value.envCipher).sort(([left], [right]) => left.localeCompare(right)),
    });
    const next = {
      ...existing, ...patch, id, name, command, envCipher: Object.fromEntries(envCipher),
      args: patch.args ?? existing?.args ?? [], defaultModel: patch.defaultModel ?? existing?.defaultModel ?? '',
    };
    const receiverChanged = Boolean(existing && JSON.stringify(identity(existing)) !== JSON.stringify(identity(next)));
    assertReceiverCanChange?.(receiverChanged);
    const config: StoredAcpHarness = {
      ...next,
      receiverVersion: (existing?.receiverVersion ?? 1) + Number(receiverChanged),
    };
    this.transaction(() => {
      this.writeCustomAcpHarnesses({ ...configs, [id]: config });
      if (receiverChanged) this.invalidateAcpIdentity(id, '目标引擎的命令、账号或版本配置已变化，请重新确认交接与队列');
    });
    return config;
  }

  /** 接收方配置变化或引擎实例被删除时，旧交接选择不能再用于新目标。 */
  private invalidateAcpIdentity(id: string, reason: string) {
    this.run('UPDATE session_harness_bindings SET external_session_id=NULL,last_synced_seq=0,delivered_through_seq=0,updated_at=? WHERE harness_id=?',
      now(), id);
    this.clearHarnessContextStats(id);
    this.run("UPDATE session_handoff_selections SET status='cancelled' WHERE harness_id=? AND status='pending'", id);
    this.run(`UPDATE session_queues SET paused=?,pause_kind='config_changed',pause_item_id=NULL,revision=revision+1
      WHERE item_count>0 AND EXISTS (
        SELECT 1 FROM json_each(items_json) item WHERE
          (json_extract(item.value,'$.kind')='message' AND json_extract(item.value,'$.input.harnessId')=?)
          OR (json_extract(item.value,'$.kind')='workflow' AND (
            json_extract(item.value,'$.workflow.harnessId')=?
            OR EXISTS (SELECT 1 FROM json_each(json_extract(item.value,'$.workflow.roleOverrides')) role
              WHERE json_extract(role.value,'$.harnessId')=?)
          ))
      )`, reason, id, id, id);
  }

  /** 只清某个接收方的窗口占用与速率；会话累计 Token 和轮次仍属于整段对话。 */
  private clearHarnessContextStats(id: HarnessId) {
    const rows = this.all<{ id: string; activeHarness: string; statsJson: string }>(
      'SELECT id,active_harness AS activeHarness,stats_json AS statsJson FROM sessions');
    for (const row of rows) {
      let stats: SessionStats;
      try {
        stats = JSON.parse(row.statsJson) as SessionStats;
      } catch {
        continue;
      }
      const contexts = { ...stats.otherContexts };
      delete contexts[id];
      const next = { ...stats };
      if (row.activeHarness === id) {
        next.lastContextTokens = 0;
        next.contextWindow = 0;
        next.tokensPerSec = 0;
        delete next.contextWindowSource;
        delete next.contextEstimated;
        delete next.windowModelId;
        delete next.rateEstimated;
      }
      if (Object.keys(contexts).length) next.otherContexts = contexts;
      else delete next.otherContexts;
      this.run('UPDATE sessions SET stats_json=? WHERE id=?', JSON.stringify(next), row.id);
    }
  }

  harnessReceiverVersion(id: HarnessId) {
    return id.startsWith('acp-') ? this.customAcpHarnesses()[id]?.receiverVersion ?? 0 : 0;
  }

  deletedAcpHarnessIds(): string[] {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='deleted_acp_harness_ids'");
    return row ? JSON.parse(row.value) as string[] : [];
  }

  deleteCustomAcpHarness(id: string) {
    this.transaction(() => {
      const configs = this.customAcpHarnesses();
      delete configs[id];
      this.writeCustomAcpHarnesses(configs);
      const deleted = new Set(this.deletedAcpHarnessIds());
      deleted.add(id);
      this.run("INSERT INTO app_settings VALUES ('deleted_acp_harness_ids',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        JSON.stringify([...deleted].slice(-1000)));
      this.run("UPDATE sessions SET active_harness=?,active_model='',active_provider='',updated_at=? WHERE active_harness=?",
        NATIVE_HARNESS, now(), id);
      this.run('DELETE FROM session_harness_bindings WHERE harness_id=?', id);
      this.invalidateAcpIdentity(id, '排队或交接引用的自定义 ACP 引擎已删除，请重新选择');
    });
  }

  checkpointRecords(sessionId: string) {
    return this.all<CheckpointRow>('SELECT ' + checkpointColumns + ' FROM git_checkpoints WHERE session_id=? ORDER BY created_at DESC,rowid DESC',
      sessionId).map(checkpointValue);
  }

  gitCheckpoints(sessionId: string) {
    this.session(sessionId);
    return this.checkpointRecords(sessionId).filter(row => row.afterTree).map(publicCheckpoint);
  }

  checkpoint(id: string) {
    const row = this.get<CheckpointRow>('SELECT ' + checkpointColumns + ' FROM git_checkpoints WHERE id=?', id);
    return row && checkpointValue(row);
  }

  turnCheckpoint(sessionId: string, turnId: string) {
    const row = this.get<CheckpointRow>('SELECT ' + checkpointColumns + ' FROM git_checkpoints WHERE session_id=? AND turn_id=? AND after_tree IS NOT NULL',
      sessionId, turnId);
    return row && checkpointValue(row);
  }

  /** 返回指定会话与轮次/任务的全部检查点记录（含 after_tree 为空的未完成占位记录）。 */
  turnCheckpoints(sessionId: string, turnId: string) {
    return this.all<CheckpointRow>(
      'SELECT ' + checkpointColumns + ' FROM git_checkpoints WHERE session_id=? AND turn_id=? ORDER BY created_at ASC, rowid ASC',
      sessionId, turnId,
    ).map(checkpointValue);
  }

  /** 返回指定会话与任务的全部检查点历史（含主记录及 __attempt_* 独立重试记录）。 */
  taskCheckpoints(sessionId: string, taskId: string) {
    return this.all<CheckpointRow>(
      'SELECT ' + checkpointColumns + ' FROM git_checkpoints WHERE session_id=? AND (turn_id=? OR turn_id LIKE ?) ORDER BY created_at ASC, rowid ASC',
      sessionId, taskId, `${taskId}__attempt_%`,
    ).map(checkpointValue);
  }

  insertCheckpoint(row: CheckpointRecord) {
    this.run(
      'INSERT INTO git_checkpoints(id, session_id, turn_id, harness_id, repo_root, repo_id, before_ref, before_tree, after_ref, after_tree, files_json, reverted, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.sessionId, row.turnId, row.harnessId, row.repoRoot, row.repoId ?? null,
      row.beforeRef, row.beforeTree, row.afterRef, row.afterTree, JSON.stringify(row.files), Number(row.reverted), row.createdAt,
    );
  }

  completeCheckpoint(id: string, afterRef: string, afterTree: string, files: GitCheckpointFile[]) {
    this.run('UPDATE git_checkpoints SET after_ref=?, after_tree=?, files_json=? WHERE id=?', afterRef, afterTree, JSON.stringify(files), id);
    return publicCheckpoint(this.checkpoint(id)!);
  }

  updateCheckpointReverts(id: string, files: GitCheckpointFile[]) {
    this.run('UPDATE git_checkpoints SET files_json=?, reverted=? WHERE id=?', JSON.stringify(files), Number(files.every(file => file.reverted)), id);
  }

  deleteCheckpoint(id: string) {
    this.run('DELETE FROM git_checkpoints WHERE id=?', id);
  }

  agentTasks(sessionId: string) {
    this.session(sessionId);
    return this.all<AgentTaskRow>('SELECT ' + taskColumns + ' FROM agent_tasks WHERE session_id=? ORDER BY created_at DESC,rowid DESC',
      sessionId).map(taskValue);
  }

  agentTask(taskId: string) {
    const row = this.get<AgentTaskRow>('SELECT ' + taskColumns + ' FROM agent_tasks WHERE id=?', taskId);
    return row && taskValue(row);
  }

  interruptedAgentTasks() {
    return this.all<AgentTaskRow>('SELECT ' + taskColumns + " FROM agent_tasks WHERE status IN ('queued','running') OR " +
      "(worktree_path IS NOT NULL AND status NOT IN ('merged','discarded') AND EXISTS (" +
      'SELECT 1 FROM workflow_runs WHERE status IN (' + workflowStatuses + ') AND session_id=agent_tasks.session_id ' +
      'AND turn_id=agent_tasks.parent_turn_id))', ...activeWorkflowStatuses).map(taskValue);
  }

  createAgentTask(task: CreateAgentTask) {
    this.run('INSERT INTO agent_tasks (id,session_id,parent_turn_id,master_harness,worker_harness,role,task_prompt,mode,model_id,status,created_at,' +
      'file_scope_json,model_source,shared_connection_id,provider_name,connection_name) VALUES (?,?,?,?,?,?,?,?,?,\'queued\',?,?,?,?,?,?)',
    task.id, task.sessionId, task.parentTurnId, task.masterHarness,
    task.workerHarness, task.role, task.taskPrompt, task.mode, task.modelId, now(),
    task.fileScope ? JSON.stringify(task.fileScope) : null,
    task.modelSource ?? null, task.sharedConnectionId ?? null, task.providerName ?? null, task.connectionName ?? null);
    return this.agentTask(task.id)!;
  }

  updateAgentTask(taskId: string, patch: Partial<Pick<StoredAgentTask, keyof typeof mutableTaskColumns>>) {
    const keys = (Object.keys(mutableTaskColumns) as (keyof typeof mutableTaskColumns)[]).filter(key => patch[key] !== undefined);
    if (keys.length) {
      const jsonKeys = new Set<string>(['usage', 'fileScope', 'outOfScopeFiles']);
      this.run('UPDATE agent_tasks SET ' + keys.map(key => mutableTaskColumns[key] + '=?').join(',') + ' WHERE id=?',
        ...keys.map(key => key === 'draft' || key === 'outputRef' ? (patch[key] ? JSON.stringify(patch[key]) : null)
          : key === 'files' || jsonKeys.has(key) ? JSON.stringify(patch[key])
          : patch[key] as string | number | null), taskId);
    }
    const task = this.agentTask(taskId);
    if (!task) throw new ApiError(40401, '派单任务不存在');
    return task;
  }

  deleteSessionTasks(sessionId: string) {
    this.run('DELETE FROM agent_tasks WHERE session_id=?', sessionId);
  }

  orchestrationProfile() {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='orchestration_profile'");
    if (!row) return structuredClone(DEFAULT_ORCHESTRATION_PROFILE);
    const profile = orchestrationProfileSchema.parse(JSON.parse(row.value));
    // 升级前保存的档案没有自主协同配置：读取时填充默认值，不在这里写回。
    return { ...profile, autonomous: resolveAutonomousConfig(profile) };
  }

  patchOrchestrationProfile({ roles, ...changes }: OrchestrationProfilePatch) {
    return this.transaction(() => {
      const current = this.orchestrationProfile();
      // 嵌套的自主协同配置按字段与已保存值合并，未提交的字段保持原值。
      const { autonomous: autonomousPatch, ...rest } = changes;
      const patch = { ...rest, autonomous: { ...resolveAutonomousConfig(current), ...autonomousPatch } };
      const state = this.workflowGraphs();
      const preset = patch.presetId !== current.presetId
        ? [...ORCHESTRATION_PRESETS, ...LEGACY_ORCHESTRATION_PRESETS].find(item => item.id === patch.presetId)
        : undefined;
      const baseRoles = preset ? presetRoleConfigs(preset) : current.roles;
      const next = orchestrationProfileSchema.parse({
        ...current, ...patch, roles: mapOrchestrationRoles(role => {
          const rolePatch = roles?.[role];
          const baseRole = baseRoles[role];
          const harnessChanged = Boolean(rolePatch?.harnessId && rolePatch.harnessId !== baseRole.harnessId);
          const baseSource = baseRole.modelSource ?? (baseRole.sharedConnectionId ? 'creaone' : 'inherit');
          let modelSource = rolePatch?.modelSource ?? (harnessChanged
            ? (baseSource === 'native' ? 'native' : 'inherit')
            : baseSource);
          const explicitShared = rolePatch?.sharedConnectionId && rolePatch.sharedConnectionId !== ''
            ? rolePatch.sharedConnectionId : undefined;
          if (rolePatch?.modelSource === undefined && rolePatch?.sharedConnectionId !== undefined) {
            modelSource = explicitShared ? 'creaone' : 'inherit';
          }
          const nextRole = {
            ...baseRole,
            ...(harnessChanged ? { modelId: '' } : {}),
            ...rolePatch,
            modelSource,
          };
          if (modelSource !== 'creaone' || rolePatch?.sharedConnectionId === '') {
            delete nextRole.sharedConnectionId;
          } else if (explicitShared) {
            nextRole.sharedConnectionId = explicitShared;
          } else if (harnessChanged) {
            delete nextRole.sharedConnectionId;
          }
          return nextRole;
        }),
      });
      const requestedMode = preset?.implementationMode ?? patch.implementationMode ?? next.implementationMode;
      const profile = orchestrationProfileSchema.parse({
        ...next,
        ...(requestedMode && { implementationMode: requestedMode }),
      });
      const currentGraph = this.findWorkflowGraph(state, state.activeGraphId);
      const currentMode = currentGraph.execution?.implementationMode ?? 'standard';
      const targetMode = profile.implementationMode ?? 'standard';
      if (preset && currentMode !== targetMode && !state.graphs.some(graph => graph.id === preset.id)) {
        state.graphs.push({ ...createBuiltinWorkflowGraph(preset), builtin: false });
      }
      const targetGraph = preset && currentMode !== targetMode
        ? this.findWorkflowGraph(state, preset.id)
        : currentGraph;
      if (targetGraph !== currentGraph) {
        validateWorkflowGraph(targetGraph);
        state.activeGraphId = targetGraph.id;
      }
      this.saveOrchestrationProfile(profile);
      this.saveWorkflowGraph(state, syncGraphWithProfile({ ...targetGraph, updatedAt: now() }, profile), false, false);
      return profile;
    });
  }

  private saveOrchestrationProfile(profile: OrchestrationProfile) {
    this.run("INSERT INTO app_settings VALUES ('orchestration_profile',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify(profile));
  }

  workflowGraphs(): WorkflowGraphsState {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='orchestration_graphs'");
    const builtins = ORCHESTRATION_PRESETS.map(preset => createBuiltinWorkflowGraph(preset));
    if (row) {
      const saved = workflowGraphsStateSchema.parse(JSON.parse(row.value));
      const retained = LEGACY_ORCHESTRATION_PRESETS.flatMap(preset => {
        const copy = saved.graphs.find(graph => graph.id === preset.id);
        if (copy && !copy.builtin) return [];
        const original = createBuiltinWorkflowGraph(preset);
        if (saved.activeGraphId !== preset.id && (!copy || isDeepStrictEqual({ ...copy, updatedAt: '' }, original))) return [];
        return [{ ...(copy ?? syncGraphWithProfile(original, this.orchestrationProfile())), builtin: false }];
      });
      return { activeGraphId: saved.activeGraphId, graphs: [
        ...builtins.map(graph => {
          const copy = saved.graphs.find(item => item.id === graph.id);
          if (!copy?.builtin || copy.execution) return copy ?? graph;
          const missingLoops = graph.edges.filter(edge => edge.kind === 'loop'
            && !copy.edges.some(item => item.id === edge.id
              || (item.kind === edge.kind && item.from === edge.from && item.to === edge.to))
            && copy.nodes.some(node => node.id === edge.to)
            && copy.nodes.some(node => node.id === edge.from && node.onFail?.startsWith('loop-to:')
              && (node.onFail === 'loop-to:' + edge.to
                // A default review declaration also permits the backend loop dispatched under R2/R3.
                || node.onFail === graph.nodes.find(item => item.id === node.id)?.onFail)));
          return { ...copy, edges: [...copy.edges, ...missingLoops] };
        }),
        ...retained, ...saved.graphs.filter(graph => !graph.builtin),
      ] };
    }
    const profile = this.orchestrationProfile();
    const legacy = LEGACY_ORCHESTRATION_PRESETS.find(preset => preset.id === profile.presetId);
    if (legacy) builtins.push({ ...createBuiltinWorkflowGraph(legacy), builtin: false });
    const activeGraphId = builtins.find(graph => graph.id === profile.presetId)?.id
      ?? builtins.find(graph => graph.id === DEFAULT_ORCHESTRATION_PROFILE.presetId)?.id
      ?? builtins[0].id;
    return { activeGraphId, graphs: builtins.map(graph => graph.id === activeGraphId ? syncGraphWithProfile(graph, profile) : graph) };
  }

  private findWorkflowGraph(state: WorkflowGraphsState, id: string) {
    const graph = state.graphs.find(item => item.id === id);
    if (!graph) throw new ApiError(40401, '编排图不存在');
    return graph;
  }

  private saveWorkflowGraphs(state: WorkflowGraphsState) {
    const defaults = new Map(ORCHESTRATION_PRESETS.map(preset => [preset.id, JSON.stringify(createBuiltinWorkflowGraph(preset))]));
    const graphs = state.graphs.filter(graph => JSON.stringify(graph) !== defaults.get(graph.id));
    this.run("INSERT INTO app_settings VALUES ('orchestration_graphs',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify({ ...state, graphs }));
  }

  private syncProfileFromGraph(graph: WorkflowGraphRecord) {
    const current = this.orchestrationProfile();
    const profile = orchestrationProfileSchema.parse({ ...current, ...extractProfilePatchFromGraph(graph, current) });
    this.saveOrchestrationProfile(profile);
    return profile;
  }

  private saveWorkflowGraph(state: WorkflowGraphsState, graph: WorkflowGraphRecord, activate: boolean, syncProfile = true) {
    const index = state.graphs.findIndex(item => item.id === graph.id);
    if (index === -1) state.graphs.push(graph);
    else state.graphs[index] = graph;
    if (activate) state.activeGraphId = graph.id;
    if (syncProfile && state.activeGraphId === graph.id) this.syncProfileFromGraph(graph);
    this.saveWorkflowGraphs(state);
    return graph;
  }

  createWorkflowGraph({ name, description, sourceGraphId, nodes, edges, execution, activate }: CreateWorkflowGraphInput) {
    return this.transaction(() => {
      const state = this.workflowGraphs();
      const legacy = LEGACY_ORCHESTRATION_PRESETS.find(preset => preset.id === sourceGraphId);
      const source = legacy && !state.graphs.some(graph => graph.id === legacy.id)
        ? createBuiltinWorkflowGraph(legacy)
        : this.findWorkflowGraph(state, sourceGraphId ?? state.activeGraphId);
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(0, 80).replace(/^-|-$/gu, '') || 'graph';
      let id: string;
      do { id = 'custom-' + slug + '-' + randomUUID().slice(0, 8); } while (state.graphs.some(graph => graph.id === id));
      const graph = { id, name, description: description ?? source.description, builtin: false,
        nodes: nodes ?? source.nodes, edges: edges ?? source.edges,
        execution: execution ?? (nodes || edges ? undefined : source.execution), updatedAt: now() };
      validateWorkflowGraph(graph);
      return this.saveWorkflowGraph(state, graph, activate === true);
    });
  }

  updateWorkflowGraph(id: string, { activate, ...patch }: UpdateWorkflowGraphInput) {
    return this.transaction(() => {
      const state = this.workflowGraphs();
      const current = this.findWorkflowGraph(state, id);
      if (current.builtin && patch.name !== undefined && patch.name !== current.name) {
        throw new ApiError(40001, '内置编排图不可改名');
      }
      const graph = { ...current, ...patch, updatedAt: now() };
      validateWorkflowGraph(graph);
      return this.saveWorkflowGraph(state, graph, activate === true);
    });
  }

  activateWorkflowGraph(id: string) {
    return this.transaction(() => {
      const state = this.workflowGraphs();
      const graph = this.findWorkflowGraph(state, id);
      validateWorkflowGraph(graph);
      state.activeGraphId = id;
      const profile = this.syncProfileFromGraph(graph);
      this.saveWorkflowGraphs(state);
      return { activeGraphId: id, graph, profile };
    });
  }

  resetWorkflowGraph(id: string) {
    return this.transaction(() => {
      const state = this.workflowGraphs();
      const graph = this.findWorkflowGraph(state, id);
      const preset = graph.builtin && ORCHESTRATION_PRESETS.find(item => item.id === id);
      if (!preset) throw new ApiError(40001, '仅内置编排图可恢复默认拓扑');
      return this.saveWorkflowGraph(state, createBuiltinWorkflowGraph(preset, now()), false);
    });
  }

  deleteWorkflowGraph(id: string) {
    return this.transaction(() => {
      const state = this.workflowGraphs();
      const graph = this.findWorkflowGraph(state, id);
      if (graph.builtin) throw new ApiError(40301, '内置编排图不可删除');
      state.graphs = state.graphs.filter(item => item.id !== id);
      if (state.activeGraphId === id) {
        state.activeGraphId = DEFAULT_ORCHESTRATION_PROFILE.presetId;
        this.syncProfileFromGraph(this.findWorkflowGraph(state, state.activeGraphId));
      }
      this.saveWorkflowGraphs(state);
      return { deleted: true as const, id, activeGraphId: state.activeGraphId };
    });
  }

  createWorkflowRun(input: CreateWorkflowRun) {
    const id = randomUUID();
    const timestamp = now();
    const { graphSnapshot, activeEdgeIds, loopTriggered, mergeState, mergeCompleted, mergeTotal } = input;
    const runtimeVisual = activeEdgeIds !== undefined || loopTriggered !== undefined ||
      mergeState !== undefined || mergeCompleted !== undefined || mergeTotal !== undefined
      ? JSON.stringify({ activeEdgeIds, loopTriggered, mergeState, mergeCompleted, mergeTotal })
      : null;
    this.run('INSERT INTO workflow_runs (id,session_id,workspace_id,turn_id,mode,prompt,status,current_phase,max_rounds,' +
      'profile_snapshot_json,graph_snapshot_json,attachments_json,runtime_visual_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    id, input.sessionId, input.workspaceId, input.turnId, input.mode, input.prompt, input.status, input.currentPhase,
    input.maxRounds, JSON.stringify(input.profileSnapshot), graphSnapshot ? JSON.stringify(graphSnapshot) : null,
    JSON.stringify(input.attachments ?? []),
    runtimeVisual, timestamp, timestamp);
    return this.workflowRun(id);
  }

  workflowRun(id: string) {
    const row = this.get<WorkflowRow>('SELECT ' + workflowColumns + ' FROM workflow_runs WHERE id=?', id);
    if (!row) throw new ApiError(40401, '流水线运行记录不存在');
    return workflowValue(row);
  }

  /** Worker 只能通过自己的任务 ID 取得所属运行的附件清单。 */
  workflowAttachmentsForTask(sessionId: string, taskId: string): WorkflowAttachmentRef[] {
    const row = this.get<{ json: string }>(
      'SELECT w.attachments_json AS json FROM workflow_runs w JOIN agent_tasks t ' +
      'ON t.session_id=w.session_id AND t.parent_turn_id=w.turn_id WHERE t.id=? AND t.session_id=? LIMIT 1',
      taskId, sessionId,
    );
    if (!row) return [];
    try {
      const value = JSON.parse(row.json) as unknown;
      return Array.isArray(value) ? value as WorkflowAttachmentRef[] : [];
    } catch {
      return [];
    }
  }

  workflowRuns(sessionId: string) {
    this.session(sessionId);
    return this.all<WorkflowRow>('SELECT ' + workflowColumns + ' FROM workflow_runs WHERE session_id=? ORDER BY created_at DESC,rowid DESC',
      sessionId).map(workflowValue);
  }

  /** 旧报告来源只需要少量列，避免普通交接把每次运行的阶段、轨迹和审测 JSON 全部解析。 */
  workflowReportOrigins(sessionId: string) {
    this.session(sessionId);
    return this.all<{
      runId: string; turnId: string; mode: string; prompt: string; name: string | null; revision: number; attachmentsJson: string;
    }>(
      "SELECT id AS runId, turn_id AS turnId, mode, prompt, revision, json_extract(graph_snapshot_json,'$.name') AS name, " +
      "attachments_json AS attachmentsJson FROM workflow_runs WHERE session_id=? ORDER BY created_at DESC,rowid DESC",
      sessionId,
    ).map(row => {
      let attachments: WorkflowAttachmentRef[] | undefined;
      try {
        const value = JSON.parse(row.attachmentsJson) as unknown;
        if (Array.isArray(value) && value.length) attachments = value as WorkflowAttachmentRef[];
      } catch { /* 损坏的历史附件只影响交接附件候选，不影响来源名称。 */ }
      return { runId: row.runId, turnId: row.turnId, mode: row.mode, prompt: row.prompt,
        revision: row.revision,
        ...(row.name ? { name: row.name } : {}), ...(attachments ? { attachments } : {}) };
    });
  }

  updateWorkflowRun(id: string, {
    activeEdgeIds, loopTriggered, mergeState, mergeCompleted, mergeTotal,
    mergeStartedAt, mergeFinishedAt, approvalWaitStartedAt, approvalWaitFinishedAt, ...patch
  }: WorkflowRunPatch) {
    const keys = (Object.keys(mutableWorkflowColumns) as (keyof typeof patch)[]).filter(key => patch[key] !== undefined);
    const setters = keys.map(key => mutableWorkflowColumns[key] + '=?');
    const values: SQLInputValue[] = keys.map(key => {
      const value = patch[key]!;
      return (Array.isArray(value) || key === 'profileSnapshot' || key === 'planApproval' ? JSON.stringify(value) : value) as SQLInputValue;
    });
    if (activeEdgeIds !== undefined || loopTriggered !== undefined ||
      mergeState !== undefined || mergeCompleted !== undefined || mergeTotal !== undefined ||
      mergeStartedAt !== undefined || mergeFinishedAt !== undefined ||
      approvalWaitStartedAt !== undefined || approvalWaitFinishedAt !== undefined) {
      setters.push("runtime_visual_json=json_patch(COALESCE(runtime_visual_json,'{}'), ?)");
      values.push(JSON.stringify({
        activeEdgeIds, loopTriggered, mergeState, mergeCompleted, mergeTotal,
        mergeStartedAt, mergeFinishedAt, approvalWaitStartedAt, approvalWaitFinishedAt,
      }));
    }
    if (setters.length) {
      this.run('UPDATE workflow_runs SET ' + setters.join(',') + ',revision=revision+1,updated_at=? WHERE id=?', ...values, now(), id);
    }
    return this.workflowRun(id);
  }

  /** 只更新轨迹所属阶段并推进一次版本，避免工具刷新读取和回写整条阶段数组。 */
  updateWorkflowStages(id: string, stages: WorkflowStageRecord[]) {
    if (!stages.length) return this.workflowRun(id).revision ?? 0;
    return this.transaction(() => {
      const positions = new Map(this.all<{ id: string; position: number }>(
        "SELECT json_extract(value,'$.id') AS id,CAST(key AS INTEGER) AS position " +
        'FROM workflow_runs,json_each(workflow_runs.stages_json) WHERE workflow_runs.id=?', id)
        .map(row => [row.id, row.position]));
      let expression = 'stages_json';
      const params: SQLInputValue[] = [];
      for (const stage of stages) {
        const position = positions.get(stage.id);
        if (position === undefined) throw new ApiError(40401, '流水线阶段不存在');
        expression = `json_set(${expression},'$[${position}]',json(?))`;
        params.push(JSON.stringify(stage));
      }
      const updated = this.run(`UPDATE workflow_runs SET stages_json=${expression},revision=revision+1,updated_at=? WHERE id=?`,
        ...params, now(), id).changes;
      if (!updated) throw new ApiError(40401, '流水线运行记录不存在');
      const row = this.get<{ revision: number }>('SELECT revision FROM workflow_runs WHERE id=?', id);
      if (!row) throw new ApiError(40401, '流水线运行记录不存在');
      return row.revision;
    });
  }

  recoverInterruptedWorkflowRuns() {
    this.transaction(() => {
      const rows = this.all<WorkflowRow>('SELECT ' + workflowColumns + ' FROM workflow_runs WHERE status IN (' + workflowStatuses + ')',
        ...activeWorkflowStatuses);
      for (const row of rows) {
        const run = workflowValue(row);
        const finishedAt = now();
        this.updateWorkflowRun(run.id, {
          status: 'cancelled', currentPhase: run.currentPhase, errorMessage: interruptedWorkflow,
          ...(run.activeEdgeIds !== undefined && { activeEdgeIds: [] }),
          ...(run.loopTriggered !== undefined && { loopTriggered: false }),
          stages: run.stages.map(stage => stage.status === 'queued' || stage.status === 'running'
            ? { ...stage, status: 'cancelled', finishedAt, traces: stage.traces?.map(trace => trace.status === 'running'
              ? { ...trace, status: 'error', finishedAt, durationMs: Math.max(trace.durationMs, Date.parse(finishedAt) - Date.parse(trace.startedAt)) }
              : trace) } : stage),
        });
      }
    });
  }

  /** 与运行终态同事务登记待发布的会话总结；同一运行尝试重复登记不会覆盖已有投递状态。 */
  enqueueWorkflowChatDelivery(input: {
    runId: string; attemptId: string; sessionId: string; turnId: string;
    reportMd?: string; runRevision?: number;
  }) {
    const timestamp = now();
    this.run('INSERT OR IGNORE INTO workflow_chat_deliveries ' +
      '(run_id,attempt_id,session_id,turn_id,status,retry_count,report_md,run_revision,created_at,updated_at) ' +
      'VALUES (?,?,?,?,?,0,?,?,?,?)', input.runId, input.attemptId, input.sessionId, input.turnId, 'pending',
    input.reportMd ?? null, input.runRevision ?? null, timestamp, timestamp);
    return this.workflowChatDelivery(input.runId, input.attemptId)!;
  }

  workflowChatDelivery(runId: string, attemptId: string) {
    return this.get<WorkflowChatDeliveryRecord>(
      'SELECT ' + workflowChatDeliveryColumns + ' FROM workflow_chat_deliveries WHERE run_id=? AND attempt_id=?',
      runId, attemptId);
  }

  workflowChatDeliveries(sessionId: string) {
    return this.all<WorkflowChatDeliveryRecord>(
      'SELECT ' + workflowChatDeliveryColumns + ' FROM workflow_chat_deliveries WHERE session_id=? ORDER BY created_at,rowid',
      sessionId);
  }

  retriableWorkflowChatDeliveries(sessionId: string | undefined, maxAttempts: number, limit: number) {
    const statuses = "status IN ('pending','failed') AND retry_count < ?";
    return sessionId
      ? this.all<WorkflowChatDeliveryRecord>('SELECT ' + workflowChatDeliveryColumns + ' FROM workflow_chat_deliveries ' +
        'WHERE session_id=? AND ' + statuses + ' ORDER BY updated_at,rowid LIMIT ?', sessionId, maxAttempts, limit)
      : this.all<WorkflowChatDeliveryRecord>('SELECT ' + workflowChatDeliveryColumns + ' FROM workflow_chat_deliveries ' +
        'WHERE ' + statuses + ' ORDER BY updated_at,rowid LIMIT ?', maxAttempts, limit);
  }

  /**
   * 判断该运行尝试是否已经写入过聊天总结。
   * 旧版报告没有 attempt 标识，按运行 ID 或 turnId 识别，避免升级后的补偿重复插入。
   */
  hasWorkflowChatDeliveryEvent(runId: string, attemptId: string, turnId: string, sessionId?: string) {
    const scope = sessionId ? 'session_id=? AND ' : '';
    const params = sessionId ? [sessionId, runId, attemptId, turnId] : [runId, attemptId, turnId];
    return Boolean(this.get(`SELECT 1 AS found FROM events
      WHERE ${scope}type='assistant_message' AND json_valid(payload_json) AND (
        (json_extract(payload_json,'$.workflowRunId')=?
          AND (json_extract(payload_json,'$.workflowAttemptId')=? OR json_extract(payload_json,'$.workflowAttemptId') IS NULL))
        OR (json_extract(payload_json,'$.turnId')=? AND json_extract(payload_json,'$.workflowAttemptId') IS NULL)
      ) LIMIT 1`, ...params));
  }

  markWorkflowChatDeliveryDelivered(runId: string, attemptId: string) {
    const timestamp = now();
    this.run("UPDATE workflow_chat_deliveries SET status='delivered', last_error_code=NULL, delivered_at=?, updated_at=? " +
      'WHERE run_id=? AND attempt_id=?', timestamp, timestamp, runId, attemptId);
  }

  recordWorkflowChatDeliveryFailure(runId: string, attemptId: string, errorCode: string) {
    this.run("UPDATE workflow_chat_deliveries SET status='failed', retry_count=retry_count+1, last_error_code=?, updated_at=? " +
      "WHERE run_id=? AND attempt_id=? AND status<>'delivered'", errorCode, now(), runId, attemptId);
  }

  // turn_started 也可能写入失败，此时以已提交的用户消息确定当前轮次。
  isSupersededTurn(sessionId: string, turnId: string) {
    const latest = this.get<{ turnId: string }>(`SELECT payload_json ->> 'turnId' AS turnId FROM events
      WHERE session_id=? AND (type='user_message' OR (${currentTurnState})) ORDER BY seq DESC LIMIT 1`, sessionId);
    return !!latest && latest.turnId !== turnId;
  }

  // 仅供终态补写期间的实时投影，正文由写入队列保留。
  readonly pendingTurnErrors = new Map<string, { turnId: string; createdAt: string; message: string }>();

  // 每个会话只投影最新轮次，避免为全局状态读取消息正文、工具输出或流水线轨迹。
  sessionActivity(
    pending: PendingApprovalRecord[] = [],
    activeElapsed?: (sid: string, tid: string) => number | undefined,
    dagPending: PendingApprovalTarget[] = []
  ): SessionActivity[] {
    const approvals = new Map<string, string[]>();
    const targetsBySession = new Map<string, PendingApprovalTarget[]>();
    for (const item of pending) {
      const ids = approvals.get(item.sessionId) ?? [];
      ids.push(item.approvalId);
      approvals.set(item.sessionId, ids);
      const list = targetsBySession.get(item.sessionId) ?? [];
      list.push({
        approvalId: item.approvalId,
        sessionId: item.sessionId,
        ...(item.title ? { label: item.title } : {}),
      });
      targetsBySession.set(item.sessionId, list);
    }
    for (const item of dagPending) {
      const list = targetsBySession.get(item.sessionId) ?? [];
      list.push({
        approvalId: item.approvalId,
        sessionId: item.sessionId,
        ...(item.dagRunId ? { dagRunId: item.dagRunId } : {}),
        ...(item.dagNodeId ? { dagNodeId: item.dagNodeId } : {}),
        ...(item.label ? { label: item.label } : {}),
      });
      targetsBySession.set(item.sessionId, list);
    }
    type Row = {
      sessionId: string; eventType: string | null; eventAt: string | null; turnId: string | null;
      message: string | null; errorCategory: string | null; workflowMessage: string | null; round: number;
      turnUsage?: string; workflowUsage?: string;
      aborted: number; interrupted: number; limited: number; workflowId: string | null;
      workflowAt: string | null; workflowStatus: WorkflowRunStatus | null; workflowTurn: string | null;
      dagId: string | null; dagAt: string | null; dagStatus: string | null; dagTurn: string | null; dagError: string | null;
      queueCount: number | null; queueRevision: number | null; queuePausedReason: string | null;
      queueWorkflowCount: number; workflowInterrupted: number; activeWorkers: number; recoveryCount: number; updatedAt: string;
    };
    const rows = this.all<Row>(`
      SELECT s.id AS sessionId, s.updated_at AS updatedAt, e.type AS eventType, e.created_at AS eventAt,
        e.payload_json ->> 'turnId' AS turnId, e.payload_json ->> 'finishReason' = 'aborted' AS aborted,
        e.payload_json ->> 'interrupted' AS interrupted, e.payload_json ->> 'stepLimitReached' AS limited,
        w.id AS workflowId, w.updated_at AS workflowAt, w.status AS workflowStatus, w.turn_id AS workflowTurn,
        w.round AS round, w.error_message AS workflowMessage, e.payload_json ->> 'message' AS message,
        e.payload_json ->> 'errorCategory' AS errorCategory,
        d.id AS dagId, d.updated_at AS dagAt, d.status AS dagStatus, d.turn_id AS dagTurn, d.error AS dagError,
        ${activeElapsed ? 'tu.usage_json AS turnUsage, wu.usage_json AS workflowUsage,' : ''}
        w.error_message = ? AS workflowInterrupted, q.item_count AS queueCount, q.revision AS queueRevision,
        q.paused AS queuePausedReason, q.workflow_count AS queueWorkflowCount,
        (SELECT count(*) FROM file_writes WHERE session_id=s.id AND needs_review=1) AS recoveryCount,
        (SELECT count(*) FROM agent_tasks WHERE session_id=s.id AND status IN ('queued','running')) AS activeWorkers
      FROM sessions s
      LEFT JOIN session_queues q ON q.session_id=s.id
      LEFT JOIN events e ON e.id=(SELECT id FROM events WHERE session_id=s.id
        AND ${currentTurnState} ORDER BY seq DESC LIMIT 1)
      LEFT JOIN workflow_runs w ON w.id=(SELECT id FROM workflow_runs WHERE session_id=s.id
        ORDER BY updated_at DESC,rowid DESC LIMIT 1)
      LEFT JOIN dag_workflow_runs d ON d.id=(SELECT id FROM dag_workflow_runs WHERE session_id=s.id
        ORDER BY updated_at DESC,rowid DESC LIMIT 1)
      ${activeElapsed ? `LEFT JOIN task_usage tu ON tu.session_id=s.id AND tu.turn_id=(e.payload_json ->> 'turnId')
      LEFT JOIN task_usage wu ON wu.session_id=s.id AND wu.turn_id=w.turn_id` : ''}
      ORDER BY s.updated_at DESC`, interruptedWorkflow);
    const result: SessionActivity[] = [];
    for (const row of rows) {
      const pendingError = this.pendingTurnErrors.get(row.sessionId);
      if (pendingError && (pendingError.turnId === row.turnId || !this.isSupersededTurn(row.sessionId, pendingError.turnId))) {
        row.interrupted = row.limited = 0;
        row.turnId = pendingError.turnId;
        row.eventType = 'turn_error';
        row.message = pendingError.message;
        row.eventAt = pendingError.createdAt;
      }
      const { sessionId, activeWorkers, eventType, workflowStatus, dagStatus } = row;
      const approvalIds = approvals.get(sessionId) ?? [];
      const workflowActive = activeWorkflowStatuses.some(status => status === workflowStatus);
      const dagActive = dagStatus === 'running' || dagStatus === 'awaiting_approval';
      const workflow = row.workflowId && (workflowActive || row.workflowTurn === row.turnId || !row.eventAt ||
        (row.workflowAt && row.workflowAt > row.eventAt && eventType !== 'turn_started'));
      const dag = Boolean(row.dagId && !workflowActive && (
        dagActive || (
          !workflow && (row.dagTurn === row.turnId || !row.eventAt ||
            (row.dagAt && row.dagAt > row.eventAt && eventType !== 'turn_started'))
        ) || (
          workflow && row.dagAt && row.workflowAt && row.dagAt > row.workflowAt && eventType !== 'turn_started'
        )
      ));
      let status: SessionActivity['status'];
      if (approvalIds.length || workflowStatus === 'awaiting_approval' || dagStatus === 'awaiting_approval') status = 'pending';
      else if (activeWorkers || workflowActive || dagStatus === 'running') status = 'running';
      else if (row.recoveryCount && eventType !== 'turn_started') status = 'interrupted';
      else if (dag) {
        status = dagStatus === 'cancelled' ? 'cancelled' : dagStatus === 'completed' ? 'completed' : 'failed';
      } else if (workflow) {
        status = workflowStatus === 'cancelled' ? (row.workflowInterrupted ? 'interrupted' : 'cancelled')
          : workflowStatus === 'completed' ? 'completed' : 'failed';
      } else if (eventType === 'turn_started') status = 'running';
      else if (eventType === 'turn_error') status = row.interrupted ? 'interrupted' : 'failed';
      else if (eventType === 'turn_completed') status = row.aborted ? 'cancelled' : row.limited ? 'failed' : 'completed';
      else if (row.queueCount) status = 'paused';
      else continue;
      if (row.queuePausedReason && status === 'completed') status = 'paused';
      const turnId = dag ? row.dagTurn : workflow ? row.workflowTurn : row.turnId;
      const json = dag ? undefined : workflow ? row.workflowUsage : row.turnUsage;
      let usage: SessionActivity['usage'];
      if (json && turnId && activeElapsed) {
        const { calls, inputTokens, outputTokens, elapsedMs, partialCalls, tokenLimit, timeLimitMs } = JSON.parse(json);
        usage = { calls, inputTokens, outputTokens, partialCalls, tokenLimit, timeLimitMs,
          elapsedMs: activeElapsed(sessionId, turnId) ?? elapsedMs };
      }
      const issue = status === 'interrupted' ? (row.recoveryCount ? 'writes' : 'interrupted')
        : status !== 'failed' ? undefined : dag ? activityIssue(row.dagError, true)
          : !workflow && row.limited ? 'steps'
            : activityIssue(workflow ? row.workflowMessage : row.message, Boolean(workflow), workflow ? undefined : row.errorCategory);
      const approvalTargets = targetsBySession.get(sessionId) ?? [];
      result.push({ sessionId, status, approvalIds, ...(approvalTargets.length ? { approvalTargets } : {}), activeWorkers, recoveryCount: row.recoveryCount,
        ...(issue ? { issue } : {}), ...(usage ? { usage } : {}),
        ...(row.queueCount ? {
          queueCount: row.queueCount,
          queueRevision: row.queueRevision ?? 0,
          queuePaused: Boolean(row.queuePausedReason),
          queueWorkflowCount: row.queueWorkflowCount,
          ...(row.queuePausedReason ? { queuePausedReason: row.queuePausedReason } : {})
        } : {}),
        ...(!dag && workflow && row.workflowId && workflowStatus ? { workflowId: row.workflowId, workflowStatus, round: row.round } : {}),
        updatedAt: (dag ? row.dagAt : workflow ? row.workflowAt : row.eventAt) ?? row.updatedAt });
    }
    return result;
  }

  // 任务历史只返回已结束任务，排除工具日志、错误原文、命令和本机路径。
  taskHistory(
    range: TaskHistoryRange,
    at = Date.now(),
    before?: TaskHistoryCursor,
    query = '',
    status: TaskHistoryStatus | 'all' = 'all',
    issue: TaskHistoryIssue | 'all' = 'all'
  ): TaskHistory {
    if (status !== 'all' && !isTaskHistoryStatus(status)) throw new ApiError(40001, '任务历史状态筛选无效');
    if (issue !== 'all' && !isTaskHistoryIssue(issue)) throw new ApiError(40001, '任务历史异常分类筛选无效');
    const normalizedQuery = normalizeTaskHistoryQuery(query);
    if (before && before.range !== range) throw new ApiError(40001, '任务历史分页范围不匹配');
    if (before && (before.query !== normalizedQuery || before.status !== status || before.issue !== issue)) {
      throw new ApiError(40001, '任务历史分页筛选条件不匹配');
    }
    return this.withTaskHistorySnapshot(range, at, normalizedQuery, issue, (snapshotTable, from, generatedAt) =>
      this.readTaskHistorySnapshot(
        snapshotTable, range, at, before, normalizedQuery, status, issue,
        TASK_HISTORY_PAGE_SIZE, from, generatedAt
      )
    );
  }

  /**
   * 生成一次连接级临时快照，供统计、分页与 CSV 导出复用。
   * 快照在回调结束后立即删除，不落盘，也不跨连接共享。
   */
  private withTaskHistorySnapshot<T>(
    range: TaskHistoryRange,
    at: number,
    normalizedQuery: string,
    issue: TaskHistoryIssue | 'all',
    read: (snapshotTable: string, from: string, generatedAt: string) => T
  ): T {
    const fromMs = at - taskHistoryRangeMs[range];
    const from = new Date(fromMs).toISOString();
    const generatedAt = new Date(at).toISOString();
    const searchTerms = taskHistorySearchTerms(normalizedQuery);
    // 无搜索词时不在临时快照中全量读取并复制 4KB 正文，改在当前分页内按需回填。
    const includePrompt = searchTerms.length > 0;
    const historyBaseColumns = [
      'id', 'sessionId', 'sessionTitle', 'workspaceName', 'turnId', 'prompt', 'status',
      'updatedAt', 'usageJson', 'workflowId', 'workflowStatus', 'round', 'message',
      'errorCategory', 'eventType', 'interrupted', 'limited', 'sourceKind'
    ].join(', ');
    const historyColumns = historyBaseColumns + ', issue';
    const issueExpr = `CASE
      WHEN status='interrupted' THEN 'interrupted'
      WHEN status!='failed' THEN NULL
      WHEN workflowId IS NOT NULL THEN creaone_issue(message, 1, NULL)
      WHEN limited=1 THEN 'steps'
      ELSE creaone_issue(message, 0, errorCategory)
    END`;
    const issueLabelExpr = `CASE
      WHEN status='interrupted' THEN '运行中断'
      WHEN status='failed' AND workflowId IS NOT NULL THEN creaone_issue_label(message, 1, NULL)
      WHEN status='failed' AND limited=1 THEN '达到步数上限'
      WHEN status='failed' THEN creaone_issue_label(message, 0, errorCategory)
      ELSE ''
    END`;
    const searchTextExpr = `creaone_norm(
      COALESCE(sessionTitle, '') || char(10) || COALESCE(workspaceName, '') ||
      char(10) || COALESCE(prompt, '') || char(10) || COALESCE(workflowId, '') ||
      char(10) || ${issueLabelExpr}
    )`;
    const taskHistoryCte = `task_history AS (
      SELECT ${historyBaseColumns}, ${issueExpr} AS issue${searchTerms.length ? `, ${searchTextExpr} AS searchText` : ''}
      FROM (
        SELECT ${historyBaseColumns} FROM workflow_history
        UNION ALL
        SELECT ${historyBaseColumns} FROM dag_history
        UNION ALL
        SELECT ${historyBaseColumns} FROM turn_history
      )
    )`;
    const historyCte = `
      WITH workflow_history AS (
        SELECT w.id AS id, w.session_id AS sessionId, s.title AS sessionTitle,
          ws.name AS workspaceName, w.turn_id AS turnId, ${includePrompt ? 'substr(w.prompt, 1, 4096)' : 'NULL'} AS prompt,
          CASE
            WHEN w.status='completed' THEN 'completed'
            WHEN w.status='cancelled' THEN CASE WHEN w.error_message=? THEN 'interrupted' ELSE 'cancelled' END
            ELSE 'failed'
          END AS status,
          w.updated_at AS updatedAt, tu.usage_json AS usageJson,
          w.id AS workflowId, w.status AS workflowStatus, w.round AS round,
          w.error_message AS message, NULL AS errorCategory, NULL AS eventType, NULL AS interrupted, NULL AS limited,
          'workflow' AS sourceKind
        FROM workflow_runs w
        JOIN sessions s ON s.id=w.session_id
        JOIN workspaces ws ON ws.id=s.workspace_id
        LEFT JOIN task_usage tu ON tu.session_id=w.session_id AND tu.turn_id=w.turn_id
        WHERE w.status IN ('completed','halted','failed','cancelled')
          AND w.updated_at>=? AND w.updated_at<=?
      ),
      dag_history AS (
        SELECT d.id AS id, d.session_id AS sessionId, s.title AS sessionTitle,
          ws.name AS workspaceName, d.turn_id AS turnId, ${includePrompt ? 'substr(d.prompt, 1, 4096)' : 'NULL'} AS prompt,
          CASE
            WHEN d.status='completed' THEN 'completed'
            WHEN d.status='cancelled' THEN 'cancelled'
            ELSE 'failed'
          END AS status,
          d.updated_at AS updatedAt, tu.usage_json AS usageJson,
          NULL AS workflowId, NULL AS workflowStatus, NULL AS round,
          COALESCE(NULLIF(d.error,''), '自由编排 ' || d.graph_revision) AS message,
          NULL AS errorCategory, NULL AS eventType, NULL AS interrupted, NULL AS limited,
          'dag' AS sourceKind
        FROM dag_workflow_runs d
        JOIN sessions s ON s.id=d.session_id
        JOIN workspaces ws ON ws.id=s.workspace_id
        LEFT JOIN task_usage tu ON tu.session_id=d.session_id AND tu.turn_id=d.turn_id
        WHERE d.status IN ('completed','blocked','failed','cancelled')
          AND d.updated_at>=? AND d.updated_at<=?
      ),
      turn_candidates AS (
        SELECT e.session_id AS sessionId, s.title AS sessionTitle, ws.name AS workspaceName,
          json_extract(e.payload_json, '$.turnId') AS turnId, e.type AS eventType,
          e.payload_json ->> '$.finishReason' AS finishReason,
          CASE WHEN COALESCE(json_extract(e.payload_json, '$.interrupted'), 0) NOT IN (0,'0','false','')
            THEN 1 ELSE 0 END AS interrupted,
          CASE WHEN COALESCE(json_extract(e.payload_json, '$.stepLimitReached'), 0) NOT IN (0,'0','false','')
            THEN 1 ELSE 0 END AS limited,
          e.payload_json ->> '$.message' AS message, e.payload_json ->> '$.errorCategory' AS errorCategory,
          e.created_at AS updatedAt,
          tu.usage_json AS usageJson,
          (e.session_id || ':' || json_extract(e.payload_json, '$.turnId')) AS recordId,
          ${includePrompt ? `(SELECT substr(json_extract(um.payload_json, '$.content'), 1, 4096) FROM events um
            WHERE um.session_id=e.session_id AND um.type='user_message' AND json_valid(um.payload_json)
              AND json_extract(um.payload_json, '$.turnId')=json_extract(e.payload_json, '$.turnId')
            ORDER BY um.seq DESC LIMIT 1)` : 'NULL'} AS prompt
        FROM events e
        JOIN sessions s ON s.id=e.session_id
        JOIN workspaces ws ON ws.id=s.workspace_id
        LEFT JOIN task_usage tu ON tu.session_id=e.session_id
          AND tu.turn_id=json_extract(e.payload_json, '$.turnId')
        WHERE e.type IN ('turn_completed','turn_error') AND e.created_at>=? AND e.created_at<=?
          AND json_valid(e.payload_json)
          AND typeof(json_extract(e.payload_json, '$.turnId'))='text'
          AND e.seq = (
            SELECT max(latest.seq) FROM events latest
            WHERE latest.session_id=e.session_id
              AND latest.type IN ('turn_completed','turn_error')
              AND json_valid(latest.payload_json)
              AND json_extract(latest.payload_json, '$.turnId')=json_extract(e.payload_json, '$.turnId')
          )
          AND NOT EXISTS (
            SELECT 1 FROM workflow_runs w WHERE w.session_id=e.session_id
              AND w.turn_id=json_extract(e.payload_json, '$.turnId')
          )
          AND NOT EXISTS (
            SELECT 1 FROM dag_workflow_runs d WHERE d.session_id=e.session_id
              AND d.turn_id=json_extract(e.payload_json, '$.turnId')
          )
      ),
      turn_history AS (
        SELECT recordId AS id, sessionId, sessionTitle, workspaceName, turnId, prompt,
          CASE
            WHEN eventType='turn_completed' THEN CASE
              WHEN finishReason='aborted' THEN 'cancelled'
              WHEN limited=1 THEN 'failed'
              ELSE 'completed'
            END
            WHEN interrupted=1 THEN 'interrupted'
            ELSE 'failed'
          END AS status,
          updatedAt, usageJson, NULL AS workflowId, NULL AS workflowStatus, NULL AS round,
          message, errorCategory, eventType, interrupted, limited,
          'turn' AS sourceKind
        FROM turn_candidates
      ),
      ${taskHistoryCte}
    `;
    const cteParams = [interruptedWorkflow, from, generatedAt, from, generatedAt, from, generatedAt];
    const searchWhere = searchTerms.map(() => 'AND instr(searchText, ?) > 0').join(' ');
    const issueWhere = issue === 'all' ? '' : 'AND issue=?';
    const snapshotTable = 'task_history_snapshot';
    this.run(`DROP TABLE IF EXISTS temp.${snapshotTable}`);
    try {
      this.run(`
        CREATE TEMP TABLE ${snapshotTable} AS
        ${historyCte}
        SELECT ${historyColumns}
        FROM task_history
        WHERE 1=1 ${searchWhere} ${issueWhere}`,
      ...cteParams, ...searchTerms, ...(issue === 'all' ? [] : [issue]));
      return read(snapshotTable, from, generatedAt);
    } finally {
      this.run(`DROP TABLE IF EXISTS temp.${snapshotTable}`);
    }
  }

  private taskHistoryRecord(row: TaskHistoryRow): TaskHistoryRecord {
    const workflow = Boolean(row.workflowId);
    const issue = row.issue && isTaskHistoryIssue(row.issue) ? row.issue
      : row.status === 'interrupted' ? 'interrupted'
        : row.status !== 'failed' ? undefined
          : !workflow && row.limited ? 'steps' : activityIssue(row.message, workflow, row.errorCategory);
    const usage = activityUsage(row.usageJson);
    return {
      id: row.id,
      sessionId: row.sessionId,
      sessionTitle: row.sessionTitle,
      workspaceName: row.workspaceName,
      promptExcerpt: promptExcerpt(row.prompt),
      turnId: row.turnId,
      status: row.status,
      updatedAt: row.updatedAt,
      ...(row.workflowId && row.workflowStatus ? {
        workflowId: row.workflowId, workflowStatus: row.workflowStatus, round: row.round ?? 0
      } : {}),
      ...(issue ? { issue } : {}),
      ...(usage ? { usage } : {})
    };
  }

  /** 仅为当前分页命中的记录按需回填需求摘要，避免全窗口扫描与复制大文本。 */
  private hydrateTaskHistoryPrompts(rows: TaskHistoryRow[]) {
    if (!rows.length) return;
    const workflowIds = rows.filter(row => row.sourceKind === 'workflow' && row.prompt === null).map(row => row.id);
    if (workflowIds.length) {
      const placeholders = workflowIds.map(() => '?').join(',');
      const found = this.all<{ id: string; prompt: string | null }>(
        `SELECT id, substr(prompt, 1, 4096) AS prompt FROM workflow_runs WHERE id IN (${placeholders})`,
        ...workflowIds
      );
      const map = new Map(found.map(item => [item.id, item.prompt]));
      for (const row of rows) {
        if (row.sourceKind === 'workflow' && row.prompt === null) row.prompt = map.get(row.id) ?? null;
      }
    }
    const dagIds = rows.filter(row => row.sourceKind === 'dag' && row.prompt === null).map(row => row.id);
    if (dagIds.length) {
      const placeholders = dagIds.map(() => '?').join(',');
      const found = this.all<{ id: string; prompt: string | null }>(
        `SELECT id, substr(prompt, 1, 4096) AS prompt FROM dag_workflow_runs WHERE id IN (${placeholders})`,
        ...dagIds
      );
      const map = new Map(found.map(item => [item.id, item.prompt]));
      for (const row of rows) {
        if (row.sourceKind === 'dag' && row.prompt === null) row.prompt = map.get(row.id) ?? null;
      }
    }
    const turnRows = rows.filter(row => row.sourceKind === 'turn' && row.prompt === null);
    if (turnRows.length) {
      const lookup = this.db.prepare(`
        SELECT substr(json_extract(um.payload_json, '$.content'), 1, 4096) AS prompt
        FROM events um
        WHERE um.session_id=? AND um.type='user_message' AND json_valid(um.payload_json)
          AND json_extract(um.payload_json, '$.turnId')=?
        ORDER BY um.seq DESC LIMIT 1`);
      for (const row of turnRows) {
        const hit = lookup.get(row.sessionId, row.turnId) as { prompt: string | null } | undefined;
        row.prompt = hit?.prompt ?? null;
      }
    }
  }

  /** 在已生成的快照上读取一页记录，导出与常规分页共用同一排序和游标边界。 */
  private readTaskHistoryRows(
    snapshotTable: string,
    status: TaskHistoryStatus | 'all',
    before: TaskHistoryCursor | undefined,
    limit: number,
    hydratePrompts = false
  ): { records: TaskHistoryRecord[]; truncated: boolean; last?: TaskHistoryRow } {
    const statusWhere = status === 'all' ? '' : 'AND status=?';
    const cursorWhere = before
      ? 'AND (updatedAt < ? OR (updatedAt = ? AND id < ?))'
      : '';
    const rows = this.all<TaskHistoryRow>(`
      SELECT *
      FROM ${snapshotTable}
      WHERE 1=1 ${statusWhere} ${cursorWhere}
      ORDER BY updatedAt DESC, id DESC
      LIMIT ?`,
    ...(status === 'all' ? [] : [status]),
    ...(before ? [before.updatedAt, before.updatedAt, before.id] : []),
    limit + 1);
    const truncated = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    if (hydratePrompts) this.hydrateTaskHistoryPrompts(pageRows);
    return {
      records: pageRows.map(row => this.taskHistoryRecord(row)),
      truncated,
      last: pageRows.at(-1)
    };
  }

  private readTaskHistorySnapshot(
    snapshotTable: string,
    range: TaskHistoryRange,
    at: number,
    before: TaskHistoryCursor | undefined,
    normalizedQuery: string,
    status: TaskHistoryStatus | 'all',
    issue: TaskHistoryIssue | 'all',
    limit: number,
    from: string,
    generatedAt: string
  ): TaskHistory {
    const validUsage = `usageJson IS NOT NULL AND json_valid(usageJson) AND json_type(usageJson)='object'`;
    const usageNumber = (field: string) => `CASE
      WHEN ${validUsage} AND json_type(usageJson, '$.${field}') IN ('integer','real')
      THEN json_extract(usageJson, '$.${field}') ELSE 0 END`;
    const measuredExpr = `CASE WHEN ${validUsage} THEN 1 ELSE 0 END`;
    const tokensExpr = `(${usageNumber('inputTokens')} + ${usageNumber('outputTokens')})`;
    const elapsedExpr = `CASE
      WHEN status='completed' AND ${validUsage}
        AND json_type(usageJson, '$.elapsedMs') IN ('integer','real')
      THEN json_extract(usageJson, '$.elapsedMs') END`;
    const statusRows = this.all<{
      status: TaskHistoryStatus;
      count: number;
      measured: number;
      calls: number;
      tokens: number;
      partial: number;
    }>(`
      SELECT status, count(*) AS count,
        SUM(${measuredExpr}) AS measured,
        SUM(${usageNumber('calls')}) AS calls,
        SUM(${tokensExpr}) AS tokens,
        MAX(CASE WHEN ${usageNumber('partialCalls')} <> 0 THEN 1 ELSE 0 END) AS partial
      FROM ${snapshotTable}
      GROUP BY status`);
    const validStatusRows = statusRows.filter(row => isTaskHistoryStatus(row.status));
    const counts = { all: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0 };
    for (const row of validStatusRows) {
      counts[row.status] = Number(row.count);
    }
    counts.all = counts.completed + counts.failed + counts.interrupted + counts.cancelled;
    const selectedStatusRows = status === 'all'
      ? validStatusRows
      : validStatusRows.filter(row => row.status === status);
    const includesStatus = (value: TaskHistoryStatus) => status === 'all' || status === value;
    let measured = 0, calls = 0, tokens = 0, partial = false;
    for (const row of selectedStatusRows) {
      measured += Number(row.measured ?? 0);
      calls += Number(row.calls ?? 0);
      tokens += Number(row.tokens ?? 0);
      if (Number(row.partial ?? 0) !== 0) partial = true;
    }
    const summary: TaskHistorySummary = {
      total: status === 'all' ? counts.all : counts[status],
      completed: includesStatus('completed') ? counts.completed : 0,
      failed: includesStatus('failed') ? counts.failed : 0,
      interrupted: includesStatus('interrupted') ? counts.interrupted : 0,
      cancelled: includesStatus('cancelled') ? counts.cancelled : 0,
      successRate: null,
      measured,
      calls,
      tokens,
      partial,
      medianMs: null
    };
    const summaryTerminal = summary.completed + summary.failed + summary.interrupted;
    summary.successRate = summaryTerminal ? summary.completed / summaryTerminal * 100 : null;
    const selectedStatusWhere = status === 'all' ? '' : 'AND status=?';
    const selectedStatusParams = status === 'all' ? [] : [status];
    if (summary.completed) {
      const medianRow = this.get<{ medianMs: number | null }>(`
        SELECT avg(elapsedMs) AS medianMs
        FROM (
          SELECT ${elapsedExpr} AS elapsedMs,
            ROW_NUMBER() OVER (ORDER BY ${elapsedExpr}) AS rowNumber,
            COUNT(*) OVER() AS rowCount
          FROM ${snapshotTable}
          WHERE 1=1 ${selectedStatusWhere}
            AND ${elapsedExpr} IS NOT NULL
        )
        WHERE rowNumber IN ((rowCount + 1) / 2, (rowCount + 2) / 2)`,
      ...selectedStatusParams);
      const medianMs = medianRow?.medianMs === null || medianRow?.medianMs === undefined
        ? null : Number(medianRow.medianMs);
      summary.medianMs = medianMs !== null && Number.isFinite(medianMs) ? medianMs : null;
    }

    const trendLayout = taskHistoryTrendLayout(range, at);
    const trendRows = this.all<{
      bucket: number;
      taskCount: number;
      completed: number;
      failed: number;
      cancelled: number;
      tokens: number;
      medianMs: number | null;
    }>(`
      SELECT bucket,
        COUNT(*) AS taskCount,
        SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status IN ('failed','interrupted') THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled,
        SUM(tokens) AS tokens,
        AVG(CASE
          WHEN status='completed' AND durationRow IN ((durationCount + 1) / 2, (durationCount + 2) / 2)
          THEN elapsedMs END) AS medianMs
      FROM (
        SELECT bucket, status, tokens, elapsedMs,
          ROW_NUMBER() OVER (
            PARTITION BY bucket, CASE WHEN elapsedMs IS NOT NULL THEN 1 ELSE 0 END
            ORDER BY elapsedMs
          ) AS durationRow,
          COUNT(elapsedMs) OVER (PARTITION BY bucket) AS durationCount
        FROM (
          SELECT
            MIN(${trendLayout.count - 1}, MAX(0,
              (CAST(ROUND((julianday(updatedAt) - 2440587.5) * 86400000) AS INTEGER) - CAST(? AS INTEGER))
                / CAST(? AS INTEGER)
            )) AS bucket,
            status,
            ${tokensExpr} AS tokens,
            ${elapsedExpr} AS elapsedMs
          FROM ${snapshotTable}
          WHERE 1=1 ${selectedStatusWhere}
        )
      )
      GROUP BY bucket
      ORDER BY bucket`,
    trendLayout.startMs, trendLayout.spanMs, ...selectedStatusParams);
    const trendByBucket = new Map(trendRows.map(row => [Number(row.bucket), row]));
    const trend: TaskHistoryTrendPoint[] = trendLayout.buckets.map(bucket => {
      const row = trendByBucket.get(Number(bucket.key));
      const completed = Number(row?.completed ?? 0);
      const failed = Number(row?.failed ?? 0);
      const cancelled = Number(row?.cancelled ?? 0);
      const terminal = completed + failed;
      const medianMs = row?.medianMs === null || row?.medianMs === undefined ? null : Number(row.medianMs);
      return {
        key: bucket.key,
        label: bucket.label,
        startAt: bucket.startAt,
        endAt: bucket.endAt,
        taskCount: Number(row?.taskCount ?? 0),
        completed,
        failed,
        cancelled,
        successRate: terminal ? completed / terminal * 100 : null,
        medianMs: medianMs !== null && Number.isFinite(medianMs) ? medianMs : null,
        tokens: Number(row?.tokens ?? 0)
      };
    });

    const page = this.readTaskHistoryRows(snapshotTable, status, before, limit, !normalizedQuery);
    const history: TaskHistory = {
      range, from, generatedAt, query: normalizedQuery, status, issue, counts,
      summary, trend, truncated: page.truncated, records: page.records
    };
    if (page.truncated && page.last) {
      history.nextBefore = encodeTaskHistoryCursor({
        range, at, updatedAt: page.last.updatedAt, id: page.last.id,
        query: normalizedQuery, status, issue
      });
    }
    return history;
  }

  /** 按完整筛选结果分页导出 CSV，记录数和字节数均有硬上限。 */
  taskHistoryCsv(
    range: TaskHistoryRange,
    at = Date.now(),
    query = '',
    status: TaskHistoryStatus | 'all' = 'all',
    issue: TaskHistoryIssue | 'all' = 'all',
    limits: { maxRecords?: number; maxBytes?: number } = {}
  ): TaskHistoryCsvResult {
    const maxRecords = Math.max(0, Math.min(
      TASK_HISTORY_EXPORT_MAX_RECORDS,
      limits.maxRecords ?? TASK_HISTORY_EXPORT_MAX_RECORDS
    ));
    const maxBytes = Math.max(0, Math.min(
      TASK_HISTORY_EXPORT_MAX_BYTES,
      limits.maxBytes ?? TASK_HISTORY_EXPORT_MAX_BYTES
    ));
    if (status !== 'all' && !isTaskHistoryStatus(status)) throw new ApiError(40001, '任务历史状态筛选无效');
    if (issue !== 'all' && !isTaskHistoryIssue(issue)) throw new ApiError(40001, '任务历史异常分类筛选无效');
    const normalizedQuery = normalizeTaskHistoryQuery(query);
    return this.withTaskHistorySnapshot(range, at, normalizedQuery, issue,
      (snapshotTable, _from, generatedAt) => {
        const statusWhere = status === 'all' ? '' : 'WHERE status=?';
        const total = Number(this.get<{ total: number }>(
          `SELECT count(*) AS total FROM ${snapshotTable} ${statusWhere}`,
          ...(status === 'all' ? [] : [status])
        )?.total ?? 0);
        const header = taskHistoryCsvHeader();
        const chunks = [header];
        let bytes = Buffer.byteLength(header);
        let records = 0;
        let cursor: TaskHistoryCursor | undefined;
        let stopped = false;
        while (!stopped) {
          const page = this.readTaskHistoryRows(snapshotTable, status, cursor, TASK_HISTORY_PAGE_SIZE, !normalizedQuery);
          for (const record of page.records) {
            if (records >= maxRecords) {
              stopped = true;
              break;
            }
            const row = taskHistoryCsvRow(record);
            const rowBytes = Buffer.byteLength(row);
            if (bytes + rowBytes > maxBytes) {
              stopped = true;
              break;
            }
            chunks.push(row);
            bytes += rowBytes;
            records++;
          }
          if (stopped || !page.truncated || !page.last) break;
          cursor = {
            range, at, updatedAt: page.last.updatedAt, id: page.last.id,
            query: normalizedQuery, status, issue
          };
        }
        return {
          csv: chunks.join(''),
          records,
          total,
          truncated: records < total,
          generatedAt
        };
      });
  }

  unfinishedTurns() {
    return this.all<{ sessionId: string; turnId: string }>(`
        SELECT s.id AS sessionId, e.payload_json ->> 'turnId' AS turnId
        FROM sessions s JOIN events e ON e.id=(SELECT id FROM events WHERE session_id=s.id
          AND ${currentTurnState} ORDER BY seq DESC LIMIT 1)
        WHERE e.type='turn_started' AND typeof(e.payload_json ->> 'turnId')='text'`);
  }

  recoverInterruptedTurns() {
    this.transaction(() => {
      for (const { sessionId, turnId } of this.unfinishedTurns()) {
        this.append(sessionId, 'system', 'turn_error', { sessionId, turnId, code: 50001, interrupted: true,
          message: '上次运行意外中断。请先核对工作面板中的文件变更和检查点，再继续任务。' });
      }
    });
  }

  recoverInterruptedApprovals() {
    this.transaction(() => {
      const pending = this.all<{ sessionId: string; approvalId: string; turnId: string }>(`
        WITH approvals AS (
          SELECT session_id, seq, type, json_extract(payload_json, '$.approvalId') AS approvalId,
            json_extract(payload_json, '$.turnId') AS turnId
          FROM events WHERE type IN ('approval_required', 'approval_resolved') AND json_valid(payload_json)
        )
        SELECT session_id AS sessionId, approvalId, turnId FROM approvals
        WHERE typeof(approvalId) = 'text' AND approvalId <> ''
        GROUP BY session_id, approvalId
        HAVING count(*) FILTER (WHERE type = 'approval_resolved') = 0
          AND typeof(turnId) = 'text' AND turnId <> ''
        ORDER BY min(seq)
      `);
      for (const { sessionId, approvalId, turnId } of pending) {
        this.append(sessionId, 'system', 'approval_resolved', { sessionId, turnId, approvalId, decision: 'reject', reason: 'cancelled' });
      }
    });
  }

  saveSessionCompaction(id: string, summaryText: string, compactedBeforeSeq: number, stats: SessionStats) {
    this.run('UPDATE sessions SET summary_text=?, compacted_before_seq=?, stats_json=? WHERE id=?',
      summaryText, compactedBeforeSeq, JSON.stringify(stats), id);
  }

  latestEventSeq(id: string) {
    return this.get<{ seq: number }>('SELECT coalesce(max(seq),0) AS seq FROM events WHERE session_id=?', id)!.seq;
  }

  /** 最近一条带 turnId 的事件所属轮次；会话没有活跃轮次时用于确定遥测归属。 */
  latestEventTurnId(id: string) {
    return this.get<{ turnId: string }>('SELECT json_extract(payload_json,\'$.turnId\') AS turnId FROM events WHERE session_id=? ' +
      'AND json_valid(payload_json) AND typeof(json_extract(payload_json,\'$.turnId\'))=\'text\' ' +
      'AND json_extract(payload_json,\'$.turnId\')!=\'\' ORDER BY seq DESC LIMIT 1', id)?.turnId;
  }

  deleteSession(id: string) {
    this.session(id);
    this.transaction(() => {
      const imported = this.externalSessionImport(id);
      if (imported) {
        const scanKeys = [imported.sourceHarness, imported.sourceProfileKey, imported.sourceExternalId] as const;
        this.run(`DELETE FROM external_session_scan_items
          WHERE source_harness=? AND source_profile_key=? AND source_external_id=?`, ...scanKeys);
        this.run(`DELETE FROM external_session_scans
          WHERE source_harness=? AND source_profile_key=? AND source_external_id=?`, ...scanKeys);
      }
      this.run('DELETE FROM sessions WHERE id=?', id);
    });
  }

  /** 预览调度只需要体量档位，不读取正文；调用方会按产物键缓存结果。 */
  artifactBytes(sessionId: string, kind: 'args' | 'output' | 'diff' | 'table', id: string, query: string) {
    const params = new URLSearchParams(query);
    if (kind === 'diff') {
      const source = params.get('source');
      const path = params.get('path');
      if (source === 'file_snapshot' && path !== null) {
        return this.get<{ bytes: number }>(
          'SELECT octet_length(diff_text) AS bytes FROM file_snapshots WHERE session_id=? AND id=? AND file_path=?',
          sessionId, id, path)?.bytes;
      }
      if (source === 'git_checkpoint') {
        return this.get<{ bytes: number }>(
          'SELECT octet_length(files_json) AS bytes FROM git_checkpoints WHERE session_id=? AND id=?',
          sessionId, id)?.bytes;
      }
      if (source === 'worktree_task') {
        return this.get<{ bytes: number }>(
          'SELECT octet_length(files_json) AS bytes FROM agent_tasks WHERE session_id=? AND id=?',
          sessionId, id)?.bytes;
      }
      return undefined;
    }
    const type = kind === 'args' ? 'tool_call' : kind === 'output' ? 'tool_result' : 'artifact_preview';
    return this.get<{ bytes: number }>(
      'SELECT octet_length(payload_json) AS bytes FROM events WHERE session_id=? AND id=? AND type=?',
      sessionId, id, type)?.bytes;
  }

  events(id: string) {
    this.session(id);
    return this.readEvents(id, false, '1');
  }

  private readEvents(id: string, compact: boolean, condition: string, ...values: SQLInputValue[]) {
    // 逐行投影，避免同时持有整页未裁剪的工具日志和差异文本。
    const data = compact ? 'coalesce(summary,payload_json)' : 'payload_json';
    const rows = this.db.prepare(`SELECT id,session_id AS sessionId,seq,role,type,${data} AS payloadJson,created_at AS createdAt,
      ${compact ? 'summary IS NOT NULL' : '0'} AS projected
      FROM events ${compact ? "LEFT JOIN event_summaries ON event_id=events.id" : ""} WHERE session_id=? AND (${condition}) ORDER BY seq`).iterate(id, ...values);
    return Array.from(rows, raw => {
      const { payloadJson, projected, ...row } = raw as EventRow & { projected: number };
      const payload = JSON.parse(payloadJson) as HistoryEvent['payload'];
      return { ...row, payload: compact && !projected ? compactPayload(row.type, payload, row.id, payloadJson.length) : payload };
    });
  }

  // 编辑只影响工作台视图，模型历史与原始产物保持不变。
  private readReview(eventId: string, payload: HistoryEvent['payload']): SavedReview {
    const raw = payload.payload ?? payload;
    const result = reviewChecklistSchema.safeParse(raw);
    if (payload.kind !== 'review' || !result.success) throw new ApiError(40001, '评审清单格式无效');
    const review = result.data;
    type Change = { itemId: string; done: number; level: SavedReview['items'][number]['level'] | null; text: string | null };
    const changes = this.all<Change>('SELECT item_id AS itemId, done, level, text FROM review_changes WHERE event_id=? ORDER BY rowid', eventId);
    const originals = new Map(review.items.map(item => [item.id, item]));
    for (const { itemId, done, level, text } of changes) {
      const item = originals.get(itemId);
      if (item) item.done = Boolean(done);
      else if (level && text) review.items.push({ id: itemId, level, text, done: Boolean(done) });
    }
    return { ...review, kind: 'review', checklistId: eventId };
  }

  workbenchEvents(id: string) {
    return this.applyReviewChanges(this.events(id));
  }

  // 使用用户消息的 seq 作为排他游标。长轮次中的工具、审批和回复必须一起投影。
  sourceTurn(id: string, turnId: string, check?: () => void) {
    indexFileSources(this, id, check);
    const start = this.get<{ seq: number }>(`SELECT seq FROM file_sources WHERE session_id=? AND kind='task'
      AND ref=? ORDER BY seq DESC LIMIT 1`, id, turnId);
    if (!start) throw new ApiError(40401, '未找到对应的任务记录');
    const next = this.get<{ seq: number }>(`SELECT seq FROM events WHERE session_id=? AND type='user_message'
      AND seq>? ORDER BY seq LIMIT 1`, id, start.seq);
    return this.readEvents(id, true, 'seq>=? AND seq<?', start.seq, next?.seq ?? Number.MAX_SAFE_INTEGER)
      .filter(event => event.payload.turnId === turnId);
  }

  /**
   * 分页读取会话历史。
   * compact === true 时按字节与事件预算裁剪首屏，并将重型已结束轮次的工具明细延后到 turnActivityPage 按需分批加载；
   * 原始事件始终完整保留，compact === false 仍返回完整事件流。
   */
  historyPage(
    id: string,
    before?: number,
    compact = false,
    options?: {
      maxTurns?: number;
      maxBytes?: number;
      maxEvents?: number;
      inlineToolThreshold?: number;
      heavyToolThreshold?: number;
    },
    check?: () => void,
  ): HistoryPage {
    return this.readSnapshot(() => this.historyPageSnapshot(id, before, compact, options, check));
  }

  private historyPageSnapshot(
    id: string,
    before?: number,
    compact = false,
    options?: {
      maxTurns?: number;
      maxBytes?: number;
      maxEvents?: number;
      inlineToolThreshold?: number;
      heavyToolThreshold?: number;
    },
    check?: () => void,
  ): HistoryPage {
    check?.();
    this.session(id);
    const end = before ?? Number.MAX_SAFE_INTEGER;
    if (before !== undefined && !this.get("SELECT 1 FROM events WHERE session_id=? AND seq=? AND type='user_message'", id, end)) {
      throw new ApiError(40001, '无效的历史消息游标');
    }
    const maxTurns = Math.max(1, Math.min(24, Math.trunc(options?.maxTurns ?? 24)));
    const starts = this.all<{ seq: number }>(`SELECT seq FROM events WHERE session_id=? AND type='user_message'
      AND seq<? ORDER BY seq DESC LIMIT ?`, id, end, maxTurns + 1);
    let start = starts.length === maxTurns + 1 ? starts[maxTurns - 1].seq : 0;
    let deferredActivityTurns: Record<string, DeferredTurnActivitySummary> | undefined;
    let deferredTurnIds: string[] = [];

    if (compact) {
      const maxBytes = Math.max(16_384, Math.trunc(options?.maxBytes ?? 1_500_000));
      const maxEvents = Math.max(50, Math.trunc(options?.maxEvents ?? 800));
      const inlineThreshold = Math.max(4, Math.trunc(options?.inlineToolThreshold ?? 40));
      const heavyThreshold = Math.max(inlineThreshold, Math.trunc(options?.heavyToolThreshold ?? 80));

      type TurnAggRow = {
        turnId: string;
        minSeq: number;
        maxSeq: number;
        toolEvents: number;
        toolSteps: number;
        failedSteps: number;
        completed: number;
        nonToolEvents: number;
      };
      const turnAggs = this.all<TurnAggRow>(`SELECT
          i.turn_id AS turnId,
          min(i.seq) AS minSeq,
          max(i.seq) AS maxSeq,
          sum(CASE WHEN i.type IN ('tool_call', 'tool_result') THEN 1 ELSE 0 END) AS toolEvents,
          sum(CASE WHEN i.type = 'tool_call' THEN 1 ELSE 0 END) AS toolSteps,
          sum(CASE WHEN i.type = 'tool_result' AND i.failed = 1 THEN 1 ELSE 0 END) AS failedSteps,
          max(CASE WHEN i.type IN ('turn_completed', 'turn_error', 'assistant_message') THEN 1 ELSE 0 END) AS completed,
          sum(CASE WHEN i.type NOT IN ('tool_call', 'tool_result') THEN 1 ELSE 0 END) AS nonToolEvents
        FROM event_turn_index i
        WHERE i.session_id = ? AND i.seq >= ? AND i.seq < ?
        GROUP BY i.turn_id
        ORDER BY maxSeq DESC`, id, start, end);
      check?.();
      const latestTurnId = turnAggs.find(row => row.turnId)?.turnId ?? '';
      const deferredMap: Record<string, DeferredTurnActivitySummary> = {};
      const deferredSet = new Set<string>();
      for (const row of turnAggs) {
        if (!row.turnId) continue;
        const shouldDefer = row.toolEvents > heavyThreshold ||
          (row.toolEvents > inlineThreshold && row.completed > 0 && row.turnId !== latestTurnId);
        if (shouldDefer) {
          deferredSet.add(row.turnId);
          deferredMap[row.turnId] = {
            totalSteps: Number(row.toolSteps || Math.ceil(row.toolEvents / 2)),
            failedSteps: Number(row.failedSteps || 0),
            totalEvents: Number(row.toolEvents),
          };
        }
      }

      // 从最新轮向前按实际首屏字节与事件数收敛分页边界，至少保留最新 1 轮。
      const candidateBoundaries = [...starts.slice(0, maxTurns).map(r => r.seq)].sort((a, b) => b - a);
      if (candidateBoundaries.length > 0) {
        const deferredSql = deferredSet.size
          ? ` AND (i.type NOT IN ('tool_call','tool_result') OR i.turn_id NOT IN (${[...deferredSet].map(() => '?').join(',')}))`
          : '';
        const statsByRange = this.all<{
          boundary: number;
          effectiveEvents: number;
          effectiveBytes: number;
        }>(`WITH selected AS (
            SELECT i.event_id AS eventId, i.session_id AS sessionId, i.seq AS seq
            FROM event_turn_index i
            WHERE i.session_id = ? AND i.seq >= ? AND i.seq < ?${deferredSql}
          ), effective AS (
            SELECT selected.sessionId AS sessionId, selected.seq AS seq,
              coalesce(octet_length(s.summary), octet_length(e.payload_json)) AS bytes
            FROM selected
            JOIN events e ON e.id = selected.eventId
            LEFT JOIN event_summaries s ON s.event_id = selected.eventId
          )
          SELECT
            coalesce((SELECT max(u.seq) FROM events u
              WHERE u.session_id = effective.sessionId AND u.type = 'user_message'
                AND u.seq <= effective.seq AND u.seq >= ? AND u.seq < ?), ?) AS boundary,
            count(*) AS effectiveEvents,
            sum(bytes) AS effectiveBytes
          FROM effective
          GROUP BY boundary
          ORDER BY boundary DESC`, id, start, end, ...deferredSet, start, end, start);
        check?.();
        let usedBytes = 0;
        let usedEvents = 0;
        let chosenStart = start;
        let keptTurns = 0;
        for (const row of statsByRange) {
          const bBytes = Number(row.effectiveBytes || 0);
          const bEvents = Number(row.effectiveEvents || 0);
          if (keptTurns > 0 && (usedBytes + bBytes > maxBytes || usedEvents + bEvents > maxEvents)) {
            break;
          }
          usedBytes += bBytes;
          usedEvents += bEvents;
          chosenStart = Number(row.boundary);
          keptTurns += 1;
        }
        start = chosenStart;
      }

      // 只保留最终落在 [start, end) 窗口内的延后轮次统计。
      const filteredDeferred: Record<string, DeferredTurnActivitySummary> = {};
      for (const row of turnAggs) {
        if (row.turnId && deferredMap[row.turnId] && row.maxSeq >= start && row.minSeq < end) {
          filteredDeferred[row.turnId] = deferredMap[row.turnId];
        }
      }
      deferredTurnIds = Object.keys(filteredDeferred);
      if (deferredTurnIds.length > 0) {
        // 一次轻量查询汇总所有延后轮次的全部 tool_call 能力，并记录已覆盖 callId 供运行中轮次增量合并。
        const capabilityRows = this.all<{ turnId: string; eventId: string; payloadJson: string }>(
          `SELECT i.turn_id AS turnId, e.id AS eventId, e.payload_json AS payloadJson
           FROM event_turn_index i
           JOIN events e ON e.id = i.event_id
           WHERE i.session_id = ? AND i.type = 'tool_call'
             AND i.turn_id IN (${deferredTurnIds.map(() => '?').join(',')})
           ORDER BY i.seq ASC`,
          id, ...deferredTurnIds,
        );
        const serverNameMap = new Map(this.mcpServers().map(server => [server.id, server.name]));
        const grouped = new Map<string, { callId: string; toolName: string; args?: Record<string, unknown>; mcp?: unknown }[]>();
        for (const row of capabilityRows) {
          let payload: Record<string, unknown> | undefined;
          try {
            const parsed = JSON.parse(row.payloadJson);
            if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!payload || typeof payload.toolName !== 'string') continue;
          const callId = typeof payload.callId === 'string' && payload.callId.trim() ? payload.callId.trim() : row.eventId;
          const list = grouped.get(row.turnId) ?? [];
          list.push({
            callId,
            toolName: payload.toolName,
            args: payload.args && typeof payload.args === 'object' ? payload.args as Record<string, unknown> : undefined,
            mcp: payload.mcp,
          });
          grouped.set(row.turnId, list);
        }
        const resolveName = (serverId: string) => serverNameMap.get(serverId);
        for (const turnId of deferredTurnIds) {
          filteredDeferred[turnId].capabilities = aggregateToolCallCapabilities(grouped.get(turnId) ?? [], resolveName);
        }
        deferredActivityTurns = filteredDeferred;
      }
    }

    const excludeCondition = deferredTurnIds.length > 0
      ? `seq>=? AND seq<? AND NOT (type IN ('tool_call','tool_result') AND EXISTS (
          SELECT 1 FROM event_turn_index i WHERE i.event_id=events.id AND i.turn_id IN (${deferredTurnIds.map(() => '?').join(',')})
        ))`
      : 'seq>=? AND seq<?';
    const events = this.applyReviewChanges(this.readEvents(id, compact, excludeCondition, start, end, ...deferredTurnIds));
    // 面板仍需所有历史产物、验证结果、快照来源。跳过旧正文和无关工具的输出。
    const context = before === undefined && start ? this.applyReviewChanges(this.readEvents(id, compact, `seq<? AND (
      type IN ('artifact_preview','snapshot_created','checkpoint_created','session_compacted')
      OR (type='tool_result' AND payload_json ->> 'toolName' IN
        ('write_file','patch_file','office_export_spreadsheet','office_export_word','office_format_docx','office_edit_pptx','office_export_pptx','office_update_spreadsheet','run_project_action'))
      OR (type='turn_started' AND payload_json ->> 'turnId' IN
        (SELECT turn_id FROM file_snapshots WHERE session_id=?))
    )`, start, id)) : [];
    return {
      events,
      before: start || null,
      context,
      ...(deferredActivityTurns ? { deferredActivityTurns } : {}),
    };
  }

  /** 分页读取指定轮次的工具活动明细（tool_call / tool_result），保留完整历史记录。 */
  turnActivityPage(id: string, turnId: string, offset = 0, limit = 80, check?: () => void): TurnActivityPage {
    return this.readSnapshot(() => this.turnActivityPageSnapshot(id, turnId, offset, limit, check));
  }

  private turnActivityPageSnapshot(id: string, turnId: string, offset = 0, limit = 80, check?: () => void): TurnActivityPage {
    check?.();
    this.session(id);
    const safeOffset = Math.max(0, Math.trunc(offset));
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const total = Number(this.get<{ count: number }>(
      `SELECT count(*) AS count FROM event_turn_index
        WHERE session_id=? AND turn_id=? AND type IN ('tool_call','tool_result')`,
      id, turnId,
    )?.count ?? 0);
    check?.();
    const rows = this.all(
      `WITH page AS (
        SELECT event_id AS eventId, seq FROM event_turn_index
        WHERE session_id=? AND turn_id=? AND type IN ('tool_call','tool_result')
        ORDER BY seq LIMIT ? OFFSET ?
      )
      SELECT e.id, e.session_id AS sessionId, e.seq, e.role, e.type,
        coalesce(s.summary, e.payload_json) AS payloadJson,
        e.created_at AS createdAt,
        s.summary IS NOT NULL AS projected
       FROM page
       JOIN events e ON e.id=page.eventId
       LEFT JOIN event_summaries s ON s.event_id=e.id
       ORDER BY page.seq`,
      id, turnId, safeLimit, safeOffset,
    );
    check?.();
    const events: HistoryEvent[] = rows.map(raw => {
      const { payloadJson, projected, ...row } = raw as EventRow & { projected: number };
      const payload = JSON.parse(payloadJson) as HistoryEvent['payload'];
      return { ...row, payload: !projected ? compactPayload(row.type, payload, row.id, payloadJson.length) : payload };
    });
    return {
      events,
      offset: safeOffset,
      limit: safeLimit,
      total,
      hasMore: safeOffset + events.length < total,
    };
  }

  private applyReviewChanges(events: HistoryEvent[]) {
    for (const event of events) {
      if (event.type !== 'artifact_preview') continue;
      event.payload.eventId = event.id;
      if (event.payload.kind !== 'review') continue;
      if (!this.get('SELECT 1 FROM review_changes WHERE event_id=? LIMIT 1', event.id)) continue;
      const review = this.readReview(event.id, event.payload);
      if (event.payload.payload) event.payload.payload = review;
      else event.payload = review;
    }
    return events;
  }

  editReview(sessionId: string, input: Input<'reviewEdit'>): SavedReview {
    return this.transaction(() => {
      const session = this.session(sessionId);
      if (input.checklistId === null) {
        if (input.op !== 'add') throw new ApiError(40001, '缺少清单标识');
        const review = { kind: 'review' as const, title: session.title.slice(0, 230) + ' · 评审复核清单',
          summary: '人工与 Agent 协同复核清单', items: [{ id: randomUUID(), level: input.level, text: input.text, done: false }] };
        const checklistId = this.append(sessionId, 'user', 'artifact_preview', { kind: 'review', payload: review });
        return { ...review, checklistId };
      }
      const row = this.get<{ json: string }>("SELECT payload_json AS json FROM events WHERE session_id=? AND id=? AND type='artifact_preview'", sessionId, input.checklistId);
      if (!row) throw new ApiError(40401, '当前会话中没有此清单');
      const review = this.readReview(input.checklistId, JSON.parse(row.json) as HistoryEvent['payload']);
      if (input.op === 'set') {
        const item = review.items.find(entry => entry.id === input.itemId);
        if (!item) throw new ApiError(40401, '评审条目不存在');
        item.done = input.done;
        this.run('INSERT INTO review_changes(event_id,item_id,done) VALUES (?,?,?) ON CONFLICT(event_id,item_id) DO UPDATE SET done=excluded.done',
          input.checklistId, item.id, Number(item.done));
      } else {
        if (review.items.length >= 500) throw new ApiError(40001, '每份清单最多 500 项');
        const item = { id: randomUUID(), level: input.level, text: input.text, done: false };
        this.run('INSERT INTO review_changes(event_id,item_id,done,level,text) VALUES (?,?,0,?,?)',
          input.checklistId, item.id, item.level, item.text);
        review.items.push(item);
      }
      return review;
    });
  }

  *sessionHistoryRows(id: string, fromSeq: number, toSeq: number, includeToolSummaries: boolean,
    options: { eventId?: string; toolCallId?: string; includeToolOutput?: boolean } = {}) {
    this.session(id);
    const includeToolOutput = options.includeToolOutput === true;
    const exactEvent = options.eventId !== undefined;
    const rows = this.db.prepare(`SELECT id, seq, type,
      CASE type
        WHEN 'tool_result' THEN json_extract(payload_json, '$.summary')
        WHEN 'tool_call' THEN json_extract(payload_json, '$.args')
        ELSE json_extract(payload_json, '$.content')
      END AS text,
      CASE WHEN type = 'tool_result' THEN json_extract(payload_json, '$.toolName') END AS toolName,
      CASE WHEN type = 'tool_result' THEN json_extract(payload_json, '$.callId') END AS toolCallId
      ${includeToolOutput ? ", CASE WHEN type='tool_result' THEN payload_json END AS payloadJson" : ', NULL AS payloadJson'}
      FROM events WHERE session_id = ? AND seq BETWEEN ? AND ? AND json_valid(payload_json)
        ${exactEvent ? 'AND id = ?' : ''}
        ${options.toolCallId ? "AND type = 'tool_result' AND json_extract(payload_json, '$.callId') = ?" : ''}
        AND (
          type IN ('user_message', 'turn_instruction', 'assistant_message')
          OR (${includeToolSummaries ? 1 : 0} = 1 AND type = 'tool_result')
          OR (${includeToolOutput || options.toolCallId ? 1 : 0} = 1 AND type = 'tool_result')
          OR (${exactEvent ? 1 : 0} = 1)
        )
      ORDER BY seq LIMIT 101`);
    const parameters: Array<string | number> = [id, fromSeq, toSeq];
    if (options.eventId) parameters.push(options.eventId);
    if (options.toolCallId) parameters.push(options.toolCallId);
    for (const row of rows.iterate(...parameters)) {
      let text = typeof row.text === 'string' ? row.text : '';
      if (includeToolOutput && row.type === 'tool_result' && typeof row.payloadJson === 'string') {
        try {
          const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
          const summary = typeof payload.summary === 'string' ? payload.summary : '';
          const output = payload.output === undefined
            ? ''
            : typeof payload.output === 'string'
              ? payload.output
              : JSON.stringify(payload.output);
          const metadata = ['ok', 'code', 'failureReason', 'timedOut', 'exitCode', 'exit_code', 'status', 'durationMs']
            .flatMap(key => {
              const value = payload[key];
              if (value === undefined) return [];
              return [`${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`];
            });
          text = [...metadata, summary, output].filter(Boolean).join('\n');
        } catch {
          text = '';
        }
      }
      yield {
        eventId: String(row.id), seq: Number(row.seq), type: String(row.type), text,
        toolName: typeof row.toolName === 'string' ? row.toolName : undefined,
        ...(typeof row.toolCallId === 'string' ? { toolCallId: row.toolCallId } : {}),
      };
    }
  }

  /**
   * 对话与交接专用的轻量投影。只读取正文、压缩点、文件名和验证摘要，
   * 不把大段工具输出、Diff 或快照正文载入主线程。
   * 常规调用方传 `{ includeFailureDiagnostics: false }` 跳过 SQL 层 stdout/stderr 提取，
   * 仅在任务状态恢复需要时通过 `hydrateConversationFailureDiagnostics` 按需批量补取。
   */
  conversationEvents(
    sessionId: string,
    afterSeq = 0,
    options?: { includeFailureDiagnostics?: boolean },
  ): HistoryEvent[] {
    this.session(sessionId);
    const includeFailureDiagnostics = options?.includeFailureDiagnostics ?? true;
    type Row = {
      id: string; seq: number; role: Role; type: HistoryEvent['type']; createdAt: string; content: string | null; turnId: string | null;
      replyToMessageId: string | null;
      sourceKind: string | null; workflowRunId: string | null; runRevision: number | null;
      imported: number | null; importSourceJson: string | null;
      attachmentsJson: string | null; attachedFilesJson: string | null; filePath: string | null; filesJson: string | null;
      snapshotId: string | null; checkpointId: string | null;
      toolName: string | null; callId: string | null; argsJson: string | null;
      argsCommand: string | null; argsCmd: string | null; argsCommandOrPath: string | null; argsItemCommand: string | null;
      finishReason: string | null; stepLimitReached: number | null;
      ok: number | null; code: number | null; errorMessage: string | null;
      interrupted: number | null; recoverable: number | null;
      errorCategory: string | null; outcomeStatus: string | null; recoveryMode: string | null;
      sideEffectsObserved: number | null; confirmedZeroExecution: number | null; autoRetried: number | null;
      diagnosticId: string | null;
      userHarnessId: string | null; userModelId: string | null; userProviderId: string | null;
      userReasoning: string | null; userScene: string | null;
      summary: string | null; outputExitCode: number | null; outputExitCodeSnake: number | null;
      outputStatus: string | null; outputTimedOut: number | null; outputSummary: string | null;
      outputAggregatedOutput: string | null;
      outputErrorMessage: string | null;
      outputStdoutHead: string | null; outputStdoutTail: string | null;
      outputStderrHead: string | null; outputStderrTail: string | null;
      resultCommand: string | null; resultCommandOrPath: string | null;
      outputCommand: string | null; outputCommandPreview: string | null; outputCmd: string | null;
      mergedFilesJson: string | null;
      taskId: string | null; taskSummary: string | null; taskRole: string | null; taskStatus: string | null;
      taskErrorMessage: string | null; taskParentTurnId: string | null;
    };
    const rows = this.all<Row>(`
      SELECT id, seq, role, type, created_at AS createdAt,
        CASE WHEN type IN ('user_message','turn_instruction','assistant_message')
          THEN json_extract(payload_json,'$.content') END AS content,
        json_extract(payload_json,'$.turnId') AS turnId,
        CASE WHEN type='user_message' AND json_type(payload_json,'$.replyTo.messageId')='text'
          THEN json_extract(payload_json,'$.replyTo.messageId') END AS replyToMessageId,
        CASE WHEN type='assistant_message' THEN json_extract(payload_json,'$.sourceKind') END AS sourceKind,
        CASE WHEN type='assistant_message' THEN json_extract(payload_json,'$.workflowRunId') END AS workflowRunId,
        CASE WHEN type='assistant_message' THEN json_extract(payload_json,'$.runRevision') END AS runRevision,
        CASE WHEN type IN ('user_message','assistant_message') THEN json_extract(payload_json,'$.imported') END AS imported,
        CASE WHEN type IN ('user_message','assistant_message') THEN json_extract(payload_json,'$.importSource') END AS importSourceJson,
        CASE WHEN type='user_message' THEN (
          SELECT json_group_array(json_object(
            'id', json_extract(value,'$.id'), 'kind', json_extract(value,'$.kind'),
            'name', json_extract(value,'$.name'), 'mime', json_extract(value,'$.mime')
          )) FROM json_each(payload_json,'$.attachments')
        ) END AS attachmentsJson,
        CASE WHEN type='user_message' THEN json_extract(payload_json,'$.attachedFiles') END AS attachedFilesJson,
        CASE WHEN type='snapshot_created' AND json_type(payload_json,'$.snapshot.id')='text'
          THEN json_extract(payload_json,'$.snapshot.id') END AS snapshotId,
        CASE WHEN type='checkpoint_created' AND json_type(payload_json,'$.checkpoint.id')='text'
          THEN json_extract(payload_json,'$.checkpoint.id') END AS checkpointId,
        json_extract(payload_json,'$.snapshot.filePath') AS filePath,
        CASE WHEN type='checkpoint_created' THEN (
          SELECT json_group_array(json_object('filePath', json_extract(file.value,'$.filePath')))
          FROM json_each(payload_json,'$.checkpoint.files') AS file
        ) END AS filesJson,
        CASE WHEN type IN ('tool_call','tool_result') THEN json_extract(payload_json,'$.toolName') END AS toolName,
        CASE WHEN type IN ('tool_call','tool_result') THEN json_extract(payload_json,'$.callId') END AS callId,
        CASE WHEN type='tool_call' AND json_type(payload_json,'$.args')='object' THEN (
          SELECT json_group_object(arg.key, CASE arg.type
            WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') ELSE arg.value END)
          FROM (
            SELECT key,value,type,id FROM json_each(payload_json,'$.args')
            WHERE typeof(key)='text' AND length(key)<=128
              AND (type IN ('integer','real','true','false') OR (type='text' AND length(value)<=160))
            ORDER BY id LIMIT 8
          ) AS arg
        ) END AS argsJson,
        CASE WHEN type='tool_call' THEN (
          CASE json_type(payload_json,'$.args.command')
            WHEN 'text' THEN json_extract(payload_json,'$.args.command')
            WHEN 'array' THEN json_extract(payload_json,'$.args.command')
          END
        ) END AS argsCommand,
        CASE WHEN type='tool_call' THEN (
          CASE WHEN json_type(payload_json,'$.args.cmd')='text'
            THEN json_extract(payload_json,'$.args.cmd') END
        ) END AS argsCmd,
        CASE WHEN type='tool_call' THEN (
          CASE WHEN json_type(payload_json,'$.args.commandOrPath')='text'
            THEN json_extract(payload_json,'$.args.commandOrPath') END
        ) END AS argsCommandOrPath,
        CASE WHEN type='tool_call' THEN (
          CASE json_type(payload_json,'$.args.item.command')
            WHEN 'text' THEN json_extract(payload_json,'$.args.item.command')
            WHEN 'array' THEN json_extract(payload_json,'$.args.item.command')
          END
        ) END AS argsItemCommand,
        CASE WHEN type='turn_completed' THEN json_extract(payload_json,'$.finishReason') END AS finishReason,
        CASE WHEN type='turn_completed' THEN json_extract(payload_json,'$.stepLimitReached') END AS stepLimitReached,
        CASE WHEN type='tool_result' THEN json_extract(payload_json,'$.ok') END AS ok,
        CASE WHEN type IN ('tool_result','turn_error') THEN json_extract(payload_json,'$.code') END AS code,
        CASE WHEN type='turn_error' AND json_type(payload_json,'$.message')='text'
          THEN json_extract(payload_json,'$.message') END AS errorMessage,
        CASE WHEN type='turn_error' THEN json_extract(payload_json,'$.interrupted') END AS interrupted,
        CASE WHEN type='turn_error' THEN json_extract(payload_json,'$.recoverable') END AS recoverable,
        CASE WHEN type='turn_error' AND json_type(payload_json,'$.errorCategory')='text'
          THEN json_extract(payload_json,'$.errorCategory') END AS errorCategory,
        CASE WHEN type='turn_error' AND json_type(payload_json,'$.outcomeStatus')='text'
          THEN json_extract(payload_json,'$.outcomeStatus') END AS outcomeStatus,
        CASE WHEN type='turn_error' AND json_type(payload_json,'$.recoveryMode')='text'
          THEN json_extract(payload_json,'$.recoveryMode') END AS recoveryMode,
        CASE WHEN type='turn_error' THEN json_extract(payload_json,'$.sideEffectsObserved') END AS sideEffectsObserved,
        CASE WHEN type='turn_error' THEN json_extract(payload_json,'$.confirmedZeroExecution') END AS confirmedZeroExecution,
        CASE WHEN type='turn_error' THEN json_extract(payload_json,'$.autoRetried') END AS autoRetried,
        CASE WHEN type='turn_error' AND json_type(payload_json,'$.diagnosticId')='text'
          THEN json_extract(payload_json,'$.diagnosticId') END AS diagnosticId,
        CASE WHEN type='user_message' AND json_type(payload_json,'$.harnessId')='text'
          THEN json_extract(payload_json,'$.harnessId') END AS userHarnessId,
        CASE WHEN type='user_message' AND json_type(payload_json,'$.modelId')='text'
          THEN json_extract(payload_json,'$.modelId') END AS userModelId,
        CASE WHEN type='user_message' AND json_type(payload_json,'$.providerId')='text'
          THEN json_extract(payload_json,'$.providerId') END AS userProviderId,
        CASE WHEN type='user_message' AND json_type(payload_json,'$.reasoning')='text'
          THEN json_extract(payload_json,'$.reasoning') END AS userReasoning,
        CASE WHEN type='user_message' AND json_type(payload_json,'$.scene')='text'
          THEN json_extract(payload_json,'$.scene') END AS userScene,
        CASE WHEN type='tool_result' AND json_type(payload_json,'$.summary')='text'
          THEN json_extract(payload_json,'$.summary') END AS summary,
        CASE WHEN type='tool_result' THEN json_extract(payload_json,'$.output.exitCode') END AS outputExitCode,
        CASE WHEN type='tool_result' THEN json_extract(payload_json,'$.output.exit_code') END AS outputExitCodeSnake,
        CASE WHEN type='tool_result' AND json_type(payload_json,'$.output.status')='text'
          THEN json_extract(payload_json,'$.output.status') END AS outputStatus,
        CASE WHEN type='tool_result' THEN json_extract(payload_json,'$.output.timedOut') END AS outputTimedOut,
        CASE WHEN type='tool_result' AND json_type(payload_json,'$.output.summary')='text'
          THEN json_extract(payload_json,'$.output.summary') END AS outputSummary,
        CASE WHEN type='tool_result' AND json_type(payload_json,'$.output.aggregatedOutput')='text'
          THEN json_extract(payload_json,'$.output.aggregatedOutput') END AS outputAggregatedOutput,
        CASE WHEN type='tool_result' AND json_type(payload_json,'$.output.errorMessage')='text'
          THEN json_extract(payload_json,'$.output.errorMessage') END AS outputErrorMessage,
        CASE WHEN ${includeFailureDiagnostics ? 1 : 0}=1 AND type='tool_result' AND json_type(payload_json,'$.output.stdout')='text'
          AND (json_extract(payload_json,'$.ok')=0 OR json_extract(payload_json,'$.output.timedOut')=1
            OR coalesce(json_extract(payload_json,'$.output.exitCode'),json_extract(payload_json,'$.output.exit_code'),0)<>0)
          THEN CASE WHEN length(json_extract(payload_json,'$.output.stdout'))<=65536
            THEN json_extract(payload_json,'$.output.stdout')
            ELSE substr(json_extract(payload_json,'$.output.stdout'),1,49152) END
        END AS outputStdoutHead,
        CASE WHEN ${includeFailureDiagnostics ? 1 : 0}=1 AND type='tool_result' AND json_type(payload_json,'$.output.stdout')='text'
          AND (json_extract(payload_json,'$.ok')=0 OR json_extract(payload_json,'$.output.timedOut')=1
            OR coalesce(json_extract(payload_json,'$.output.exitCode'),json_extract(payload_json,'$.output.exit_code'),0)<>0)
          AND length(json_extract(payload_json,'$.output.stdout'))>65536
          THEN substr(json_extract(payload_json,'$.output.stdout'),-16384) END AS outputStdoutTail,
        CASE WHEN ${includeFailureDiagnostics ? 1 : 0}=1 AND type='tool_result' AND json_type(payload_json,'$.output.stderr')='text'
          AND (json_extract(payload_json,'$.ok')=0 OR json_extract(payload_json,'$.output.timedOut')=1
            OR coalesce(json_extract(payload_json,'$.output.exitCode'),json_extract(payload_json,'$.output.exit_code'),0)<>0)
          THEN CASE WHEN length(json_extract(payload_json,'$.output.stderr'))<=65536
            THEN json_extract(payload_json,'$.output.stderr')
            ELSE substr(json_extract(payload_json,'$.output.stderr'),1,49152) END
        END AS outputStderrHead,
        CASE WHEN ${includeFailureDiagnostics ? 1 : 0}=1 AND type='tool_result' AND json_type(payload_json,'$.output.stderr')='text'
          AND (json_extract(payload_json,'$.ok')=0 OR json_extract(payload_json,'$.output.timedOut')=1
            OR coalesce(json_extract(payload_json,'$.output.exitCode'),json_extract(payload_json,'$.output.exit_code'),0)<>0)
          AND length(json_extract(payload_json,'$.output.stderr'))>65536
          THEN substr(json_extract(payload_json,'$.output.stderr'),-16384) END AS outputStderrTail,
        CASE WHEN type='tool_result' THEN (
          CASE json_type(payload_json,'$.command')
            WHEN 'text' THEN json_extract(payload_json,'$.command')
            WHEN 'array' THEN json_extract(payload_json,'$.command')
          END
        ) END AS resultCommand,
        CASE WHEN type='tool_result' THEN (
          CASE WHEN json_type(payload_json,'$.commandOrPath')='text'
            THEN json_extract(payload_json,'$.commandOrPath') END
        ) END AS resultCommandOrPath,
        CASE WHEN type='tool_result' THEN (
          CASE json_type(payload_json,'$.output.command')
            WHEN 'text' THEN json_extract(payload_json,'$.output.command')
            WHEN 'array' THEN json_extract(payload_json,'$.output.command')
          END
        ) END AS outputCommand,
        CASE WHEN type='tool_result' THEN (
          CASE json_type(payload_json,'$.output.commandPreview')
            WHEN 'text' THEN json_extract(payload_json,'$.output.commandPreview')
            WHEN 'array' THEN json_extract(payload_json,'$.output.commandPreview')
          END
        ) END AS outputCommandPreview,
        CASE WHEN type='tool_result' THEN (
          CASE json_type(payload_json,'$.output.cmd')
            WHEN 'text' THEN json_extract(payload_json,'$.output.cmd')
            WHEN 'array' THEN json_extract(payload_json,'$.output.cmd')
          END
        ) END AS outputCmd,
        CASE WHEN type='task_merged' THEN json_extract(payload_json,'$.mergedFiles') END AS mergedFilesJson,
        CASE WHEN type IN ('task_completed','task_discarded')
          THEN coalesce(json_extract(payload_json,'$.taskId'),json_extract(payload_json,'$.task.id')) END AS taskId,
        CASE WHEN type IN ('task_merged','task_completed','task_discarded') AND json_type(payload_json,'$.task.summary')='text'
          THEN json_extract(payload_json,'$.task.summary') END AS taskSummary,
        CASE WHEN type IN ('task_merged','task_completed','task_discarded') AND json_type(payload_json,'$.task.role')='text'
          THEN json_extract(payload_json,'$.task.role') END AS taskRole,
        CASE WHEN type IN ('task_completed','task_discarded') AND json_type(payload_json,'$.task.status')='text'
          THEN json_extract(payload_json,'$.task.status') END AS taskStatus,
        CASE WHEN type IN ('task_completed','task_discarded') AND json_type(payload_json,'$.task.errorMessage')='text'
          THEN json_extract(payload_json,'$.task.errorMessage') END AS taskErrorMessage,
        CASE WHEN type IN ('task_completed','task_discarded')
          THEN json_extract(payload_json,'$.task.parentTurnId') END AS taskParentTurnId
      FROM events
      WHERE session_id=? AND seq>? AND json_valid(payload_json)
        AND (type IN (
          'user_message','turn_instruction','assistant_message','snapshot_created','checkpoint_created',
          'task_merged','task_completed','task_discarded','turn_completed','turn_error'
        ) OR (type IN ('tool_call','tool_result') AND lower(json_extract(payload_json,'$.toolName')) IN
          ('run_shell','bash','shell','exec','run_command','command_execution','run_project_action')))
      ORDER BY seq`, sessionId, afterSeq);
    return rows.map(row => {
      const parsed = (value: string | null) => {
        if (!value) return [];
        try { return JSON.parse(value) as unknown[]; } catch { return []; }
      };
      const objectValue = (value: string | null) => {
        if (!value) return {};
        try {
          const result = JSON.parse(value) as unknown;
          return result && typeof result === 'object' && !Array.isArray(result)
            ? result as Record<string, unknown> : {};
        } catch { return {}; }
      };
      const safeField = (value: string | null, maxBytes: number) =>
        value === null ? null : clipContextText(redactSensitiveText(value), maxBytes, true);
      const commandCandidatePresent = (value: unknown): boolean => {
        if (typeof value === 'string') return Boolean(value.trim());
        if (Array.isArray(value)) return value.some(commandCandidatePresent);
        if (value && typeof value === 'object') {
          const data = value as Record<string, unknown>;
          return ['command', 'cmd', 'commandOrPath', 'commandLine', 'script', 'argv']
            .some(key => commandCandidatePresent(data[key]));
        }
        return false;
      };
      const preferredCommand = (...values: Array<string | null>) => {
        for (const value of values) {
          if (value === null) continue;
          const trimmed = value.trim();
          if (!trimmed) continue;
          if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            try {
              if (!commandCandidatePresent(JSON.parse(trimmed))) continue;
            } catch {
              // 以括号开头的 shell 文本不强制按 JSON 解析。
            }
          }
          return value;
        }
        return null;
      };
      const booleanValue = (value: unknown) => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number' && Number.isFinite(value)) return value !== 0;
        return undefined;
      };
      const numberValue = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? value : undefined;
      const importSource = row.importSourceJson
        ? (() => { try { return JSON.parse(row.importSourceJson!) as Record<string, unknown>; } catch { return undefined; } })()
        : undefined;
      const imported = row.imported === 1 && importSource ? { imported: true, importSource } : {};
      let payload: HistoryEvent['payload'];
      if (row.type === 'user_message') {
        payload = {
          content: row.content ?? '', ...(row.turnId && { turnId: row.turnId }),
          ...(row.replyToMessageId && { replyToMessageId: row.replyToMessageId }),
          attachments: parsed(row.attachmentsJson), attachedFiles: parsed(row.attachedFilesJson),
          ...(row.userHarnessId !== null && { harnessId: safeField(row.userHarnessId, 128) }),
          ...(row.userModelId !== null && { modelId: safeField(row.userModelId, 256) }),
          ...(row.userProviderId !== null && { providerId: safeField(row.userProviderId, 128) }),
          ...(row.userReasoning !== null && { reasoning: safeField(row.userReasoning, 64) }),
          ...(row.userScene !== null && { scene: safeField(row.userScene, 64) }),
          ...imported,
        };
      } else if (row.type === 'turn_instruction' || row.type === 'assistant_message') {
        payload = {
          content: row.content ?? '', ...(row.turnId && { turnId: row.turnId }),
          ...(row.sourceKind && { sourceKind: row.sourceKind }),
          ...(row.workflowRunId && { workflowRunId: row.workflowRunId }),
          ...(typeof row.runRevision === 'number' && { runRevision: row.runRevision }),
          ...imported,
        };
      } else if (row.type === 'snapshot_created') {
        payload = {
          ...(row.turnId && { turnId: row.turnId }),
          snapshot: {
            ...(row.snapshotId && { id: row.snapshotId }),
            filePath: row.filePath ?? '',
          },
        };
      } else if (row.type === 'checkpoint_created') {
        payload = {
          ...(row.turnId && { turnId: row.turnId }),
          checkpoint: {
            ...(row.checkpointId && { id: row.checkpointId }),
            files: parsed(row.filesJson),
          },
        };
      } else if (row.type === 'tool_call') {
        const args = objectValue(row.argsJson);
        const command = safeField(preferredCommand(
          row.argsCommand, row.argsCmd, row.argsCommandOrPath, row.argsItemCommand,
        ), 512);
        if (command) args.command = command;
        payload = {
          ...(row.turnId && { turnId: row.turnId }),
          ...(row.callId && { callId: row.callId }),
          toolName: row.toolName ?? '',
          args,
          argsRef: row.id,
        };
      } else if (row.type === 'tool_result') {
        const command = safeField(row.resultCommand, 512);
        const commandOrPath = safeField(row.resultCommandOrPath, 512);
        let derivedErrorMessage = '';
        if (includeFailureDiagnostics && row.outputErrorMessage === null) {
          const stdout = conversationFailureEvidence(row.outputStdoutHead, row.outputStdoutTail);
          const stderr = conversationFailureEvidence(row.outputStderrHead, row.outputStderrTail);
          const bestStdio = stderr.score > stdout.score || (stderr.score === stdout.score && !stdout.line && stderr.line)
            ? stderr : stdout;
          const aggregated = conversationFailureEvidence(row.outputAggregatedOutput, null);
          if (bestStdio.line && (!row.outputAggregatedOutput?.trim() || bestStdio.score > aggregated.score)) {
            derivedErrorMessage = bestStdio.line;
          }
        }
        const output = {
          ...(numberValue(row.outputExitCode) !== undefined && { exitCode: numberValue(row.outputExitCode) }),
          ...(numberValue(row.outputExitCodeSnake) !== undefined && { exit_code: numberValue(row.outputExitCodeSnake) }),
          ...(row.outputStatus !== null && { status: safeField(row.outputStatus, 80) }),
          ...(booleanValue(row.outputTimedOut) !== undefined && { timedOut: booleanValue(row.outputTimedOut) }),
          ...(row.outputSummary !== null && { summary: safeField(row.outputSummary, 2000) }),
          ...(row.outputAggregatedOutput !== null && { aggregatedOutput: safeField(row.outputAggregatedOutput, 2000) }),
          ...(row.outputErrorMessage !== null
            ? { errorMessage: safeField(row.outputErrorMessage, 2000) }
            : derivedErrorMessage ? { errorMessage: safeField(derivedErrorMessage, 2000) } : {}),
          ...(row.outputCommand !== null && { command: safeField(row.outputCommand, 512) }),
          ...(row.outputCommandPreview !== null && { commandPreview: safeField(row.outputCommandPreview, 512) }),
          ...(row.outputCmd !== null && { cmd: safeField(row.outputCmd, 512) }),
        };
        payload = {
          ...(row.turnId && { turnId: row.turnId }),
          ...(row.callId && { callId: row.callId }),
          toolName: row.toolName ?? '',
          ...(row.resultCommand !== null && { command }),
          ...(row.resultCommandOrPath !== null && { commandOrPath }),
          ...(booleanValue(row.ok) !== undefined && { ok: booleanValue(row.ok) }),
          ...(numberValue(row.code) !== undefined && { code: numberValue(row.code) }),
          summary: safeField(row.summary, 2000) ?? '',
          output,
        };
      } else if (row.type === 'turn_completed') {
        payload = {
          ...(row.turnId && { turnId: row.turnId }),
          ...(row.finishReason !== null && { finishReason: row.finishReason }),
          ...(booleanValue(row.stepLimitReached) !== undefined && { stepLimitReached: booleanValue(row.stepLimitReached) }),
        };
      } else if (row.type === 'turn_error') {
        payload = {
          ...(row.turnId && { turnId: row.turnId }),
          ...(numberValue(row.code) !== undefined && { code: numberValue(row.code) }),
          ...(row.errorMessage !== null && { message: safeField(row.errorMessage, 2000) }),
          ...(booleanValue(row.interrupted) !== undefined && { interrupted: booleanValue(row.interrupted) }),
          ...(booleanValue(row.recoverable) !== undefined && { recoverable: booleanValue(row.recoverable) }),
          ...(row.errorCategory !== null && { errorCategory: safeField(row.errorCategory, 64) }),
          ...(row.outcomeStatus !== null && { outcomeStatus: safeField(row.outcomeStatus, 64) }),
          ...(row.recoveryMode !== null && { recoveryMode: safeField(row.recoveryMode, 64) }),
          ...(booleanValue(row.sideEffectsObserved) !== undefined && { sideEffectsObserved: booleanValue(row.sideEffectsObserved) }),
          ...(booleanValue(row.confirmedZeroExecution) !== undefined && { confirmedZeroExecution: booleanValue(row.confirmedZeroExecution) }),
          ...(booleanValue(row.autoRetried) !== undefined && { autoRetried: booleanValue(row.autoRetried) }),
          ...(row.diagnosticId !== null && { diagnosticId: safeField(row.diagnosticId, 128) }),
        };
      } else if (row.type === 'task_completed' || row.type === 'task_discarded') {
        const taskTurnId = row.turnId ?? row.taskParentTurnId;
        payload = {
          ...(taskTurnId && { turnId: taskTurnId }),
          taskId: row.taskId ?? '',
          task: {
            id: row.taskId ?? '',
            summary: safeField(row.taskSummary, 2000) ?? '',
            role: safeField(row.taskRole, 128) ?? '',
            status: safeField(row.taskStatus, 80) ?? '',
            errorMessage: safeField(row.taskErrorMessage, 2000) ?? '',
            ...(row.taskParentTurnId && { parentTurnId: row.taskParentTurnId }),
          },
        };
      } else {
        payload = {
          mergedFiles: parsed(row.mergedFilesJson),
          task: {
            summary: safeField(row.taskSummary, 2000) ?? '',
            role: safeField(row.taskRole, 128) ?? '',
          },
        };
      }
      return { id: row.id, sessionId, seq: Number(row.seq), role: row.role, type: row.type, payload, createdAt: row.createdAt };
    });
  }

  /** 按需为失败工具结果事件批量补取脱敏后的诊断摘要，仅用于任务状态恢复等按需场景。 */
  hydrateConversationFailureDiagnostics(
    sessionId: string,
    events: HistoryEvent[],
    options?: { afterSeq?: number },
  ): void {
    const afterSeq = options?.afterSeq ?? 0;
    const targets = new Map<string, HistoryEvent>();
    for (const event of events) {
      if (event.type !== 'tool_result' || event.seq <= afterSeq) continue;
      const output = (event.payload.output && typeof event.payload.output === 'object')
        ? event.payload.output as Record<string, unknown>
        : undefined;
      if (!output || typeof output.errorMessage === 'string') continue;
      const exitCode = typeof output.exitCode === 'number' ? output.exitCode
        : typeof output.exit_code === 'number' ? output.exit_code : 0;
      const failed = event.payload.ok === false || output.timedOut === true || exitCode !== 0;
      if (failed) targets.set(event.id, event);
    }
    if (!targets.size) return;
    type DiagnosticRow = {
      id: string;
      outputAggregatedOutput: string | null;
      outputStdoutHead: string | null;
      outputStdoutTail: string | null;
      outputStderrHead: string | null;
      outputStderrTail: string | null;
    };
    const ids = [...targets.keys()];
    for (let i = 0; i < ids.length; i += 200) {
      const batch = ids.slice(i, i + 200);
      const placeholders = batch.map(() => '?').join(',');
      const rows = this.all<DiagnosticRow>(`
        SELECT id,
          CASE WHEN json_type(payload_json,'$.output.aggregatedOutput')='text'
            THEN json_extract(payload_json,'$.output.aggregatedOutput') END AS outputAggregatedOutput,
          CASE WHEN json_type(payload_json,'$.output.stdout')='text'
            THEN CASE WHEN length(json_extract(payload_json,'$.output.stdout'))<=65536
              THEN json_extract(payload_json,'$.output.stdout')
              ELSE substr(json_extract(payload_json,'$.output.stdout'),1,49152) END
          END AS outputStdoutHead,
          CASE WHEN json_type(payload_json,'$.output.stdout')='text'
            AND length(json_extract(payload_json,'$.output.stdout'))>65536
            THEN substr(json_extract(payload_json,'$.output.stdout'),-16384) END AS outputStdoutTail,
          CASE WHEN json_type(payload_json,'$.output.stderr')='text'
            THEN CASE WHEN length(json_extract(payload_json,'$.output.stderr'))<=65536
              THEN json_extract(payload_json,'$.output.stderr')
              ELSE substr(json_extract(payload_json,'$.output.stderr'),1,49152) END
          END AS outputStderrHead,
          CASE WHEN json_type(payload_json,'$.output.stderr')='text'
            AND length(json_extract(payload_json,'$.output.stderr'))>65536
            THEN substr(json_extract(payload_json,'$.output.stderr'),-16384) END AS outputStderrTail
        FROM events
        WHERE session_id=? AND type='tool_result' AND id IN (${placeholders})
      `, sessionId, ...batch);
      for (const row of rows) {
        const stdout = conversationFailureEvidence(row.outputStdoutHead, row.outputStdoutTail);
        const stderr = conversationFailureEvidence(row.outputStderrHead, row.outputStderrTail);
        const bestStdio = stderr.score > stdout.score || (stderr.score === stdout.score && !stdout.line && stderr.line)
          ? stderr : stdout;
        const aggregated = conversationFailureEvidence(row.outputAggregatedOutput, null);
        if (bestStdio.line && (!row.outputAggregatedOutput?.trim() || bestStdio.score > aggregated.score)) {
          const event = targets.get(row.id);
          const output = event?.payload.output as Record<string, unknown> | undefined;
          if (output && typeof output.errorMessage !== 'string') {
            output.errorMessage = redactSensitiveText(bestStdio.line).slice(0, 2000);
          }
        }
      }
    }
  }

  hasExternalTurnStarted(sessionId: string) {
    return Boolean(this.get(`SELECT 1 AS found FROM events
      WHERE session_id=? AND type='turn_started' AND json_valid(payload_json)
        AND json_extract(payload_json,'$.harnessId') IS NOT NULL
        AND json_extract(payload_json,'$.harnessId') <> ?
      LIMIT 1`, sessionId, NATIVE_HARNESS));
  }

  sentAttachmentIds(sessionId: string): Set<string> {
    const rows = this.all<{ id: string }>(
      `SELECT DISTINCT attachment.value ->> 'id' AS id
       FROM events, json_each(payload_json, '$.attachments') AS attachment
       WHERE events.session_id=? AND events.type='user_message' AND json_valid(payload_json)
         AND json_type(attachment.value, '$.id')='text' AND attachment.value ->> 'path' IS NULL
       UNION
       SELECT DISTINCT attachment.value ->> 'id' AS id
       FROM workflow_runs, json_each(workflow_runs.attachments_json) AS attachment
       WHERE workflow_runs.session_id=? AND json_valid(workflow_runs.attachments_json)
         AND json_type(attachment.value, '$.id')='text'
       UNION
       SELECT DISTINCT attachment.value ->> 'id' AS id
       FROM session_queues, json_each(session_queues.items_json) AS item,
            json_each(item.value, '$.input.attachments') AS attachment
       WHERE session_queues.session_id=? AND json_valid(session_queues.items_json)
         AND json_type(attachment.value, '$.id')='text'
       UNION
       SELECT DISTINCT attachment.value ->> 'id' AS id
       FROM turn_input_operations, json_each(turn_input_operations.input_json, '$.attachments') AS attachment
       WHERE turn_input_operations.session_id=? AND acknowledged_at IS NULL
         AND json_valid(turn_input_operations.input_json)
         AND json_type(attachment.value, '$.id')='text'`,
      sessionId, sessionId, sessionId, sessionId);
    return new Set(rows.map(row => row.id));
  }

  /** 保存任务用量快照；带 revision 守卫避免乱序或延迟重试的旧快照覆盖停止/完成终态。 */
  saveTaskUsage(usage: TaskUsage) {
    this.run(`INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES(?,?,?)
      ON CONFLICT(session_id,turn_id) DO UPDATE SET usage_json = excluded.usage_json
      WHERE COALESCE(CAST(json_extract(task_usage.usage_json, '$.revision') AS INTEGER), 0)
            <= COALESCE(CAST(json_extract(excluded.usage_json, '$.revision') AS INTEGER), 0)`,
    usage.sessionId, usage.turnId, JSON.stringify(usage));
  }

  /** 读取某会话关联的全部统一逻辑任务预算账本（单账本权威费用汇总来源）。 */
  listSessionTaskBudgetLedgers(sessionId: string): import('../runtime/task-budget.ts').PersistedTaskBudgetRecord[] {
    const rows = this.all<{ json: string }>(
      'SELECT ledger_json AS json FROM task_budget_ledgers WHERE session_id=? ORDER BY updated_at ASC',
      sessionId,
    );
    const out: import('../runtime/task-budget.ts').PersistedTaskBudgetRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.json) as import('../runtime/task-budget.ts').PersistedTaskBudgetRecord);
      } catch {
        // 损坏记录安全跳过，不阻断会话加载
      }
    }
    return out;
  }

  /** 读取持久化的统一逻辑任务预算账本。 */
  loadTaskBudgetLedger(logicalTaskId: string) {
    const row = this.get<{ json: string }>(
      'SELECT ledger_json AS json FROM task_budget_ledgers WHERE logical_task_id=?',
      logicalTaskId,
    );
    if (!row) return undefined;
    try {
      return JSON.parse(row.json) as import('../runtime/task-budget.ts').PersistedTaskBudgetRecord;
    } catch {
      return undefined;
    }
  }

  /** 持久化统一逻辑任务预算账本；带 revision 守卫防止旧快照覆盖新状态。 */
  saveTaskBudgetLedger(record: import('../runtime/task-budget.ts').PersistedTaskBudgetRecord) {
    this.run(`INSERT INTO task_budget_ledgers(logical_task_id,session_id,run_id,ledger_json,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(logical_task_id) DO UPDATE SET
        session_id = excluded.session_id,
        run_id = excluded.run_id,
        ledger_json = excluded.ledger_json,
        updated_at = excluded.updated_at
      WHERE COALESCE(CAST(json_extract(task_budget_ledgers.ledger_json, '$.revision') AS INTEGER), 0)
            <= COALESCE(CAST(json_extract(excluded.ledger_json, '$.revision') AS INTEGER), 0)`,
    record.logicalTaskId, record.sessionId ?? null, record.runId ?? null, JSON.stringify(record), record.updatedAt);
  }

  /** 读取会话当前绑定的活跃逻辑任务锚点（跨重启持久）。 */
  loadSessionActiveLogicalTask(sessionId: string): import('../runtime/task-budget.ts').SessionLogicalTaskAnchor | undefined {
    const row = this.get<{
      sessionId: string;
      logicalTaskId: string;
      state: string;
      sourceKind: string;
      updatedAt: string;
    }>(
      `SELECT session_id AS sessionId, logical_task_id AS logicalTaskId, state,
              source_kind AS sourceKind, updated_at AS updatedAt
       FROM session_active_logical_tasks WHERE session_id=?`,
      sessionId,
    );
    if (!row) return undefined;
    const state = (row.state === 'active' || row.state === 'paused' ||
      row.state === 'resumed_after_increase' || row.state === 'completed') ? row.state : 'active';
    const sourceKind = (row.sourceKind === 'chat_standard' || row.sourceKind === 'workflow' ||
      row.sourceKind === 'dag') ? row.sourceKind : 'chat_standard';
    return {
      sessionId: row.sessionId,
      logicalTaskId: row.logicalTaskId,
      state,
      sourceKind,
      updatedAt: row.updatedAt,
    };
  }

  /** 同步写入或更新会话当前绑定的活跃逻辑任务锚点。 */
  saveSessionActiveLogicalTask(anchor: import('../runtime/task-budget.ts').SessionLogicalTaskAnchor) {
    this.run(
      `INSERT INTO session_active_logical_tasks(session_id,logical_task_id,state,source_kind,updated_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET
         logical_task_id = excluded.logical_task_id,
         state = excluded.state,
         source_kind = excluded.source_kind,
         updated_at = excluded.updated_at`,
      anchor.sessionId, anchor.logicalTaskId, anchor.state, anchor.sourceKind, anchor.updatedAt,
    );
  }

  /** 清除指定会话的活跃逻辑任务锚点。 */
  clearSessionActiveLogicalTask(sessionId: string) {
    this.run('DELETE FROM session_active_logical_tasks WHERE session_id=?', sessionId);
  }

  /** 读取编排运行中某可写角色已绑定的原生 Worker 会话。 */
  loadWorkerSessionBinding(runId: string, role: string): {
    runId: string;
    role: string;
    harnessId: string;
    modelSource: 'native' | 'creaone';
    modelId: string;
    routeId: string;
    permissionCap: string;
    cwd: string;
    externalSessionId: string;
    updatedAt: string;
  } | undefined {
    const row = this.get<{
      runId: string; role: string; harnessId: string; modelSource: string;
      modelId: string; routeId: string; permissionCap: string; cwd: string;
      externalSessionId: string; updatedAt: string;
    }>(
      `SELECT run_id AS runId, role, harness_id AS harnessId, model_source AS modelSource,
              model_id AS modelId, route_id AS routeId, permission_cap AS permissionCap,
              cwd, external_session_id AS externalSessionId, updated_at AS updatedAt
       FROM worker_session_bindings WHERE run_id=? AND role=?`,
      runId, role,
    );
    if (!row) return undefined;
    return {
      ...row,
      modelSource: row.modelSource === 'creaone' ? 'creaone' : 'native',
    };
  }

  /** 持久化编排运行中某可写角色的原生 Worker 会话绑定。 */
  saveWorkerSessionBinding(record: {
    runId: string;
    role: string;
    harnessId: string;
    modelSource: 'native' | 'creaone';
    modelId?: string;
    routeId?: string;
    permissionCap?: string;
    cwd: string;
    externalSessionId: string;
    updatedAt?: string;
  }) {
    this.run(
      `INSERT INTO worker_session_bindings(
         run_id, role, harness_id, model_source, model_id, route_id, permission_cap, cwd, external_session_id, updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(run_id, role) DO UPDATE SET
         harness_id = excluded.harness_id,
         model_source = excluded.model_source,
         model_id = excluded.model_id,
         route_id = excluded.route_id,
         permission_cap = excluded.permission_cap,
         cwd = excluded.cwd,
         external_session_id = excluded.external_session_id,
         updated_at = excluded.updated_at`,
      record.runId, record.role, record.harnessId, record.modelSource,
      record.modelId ?? '', record.routeId ?? '', record.permissionCap ?? '',
      record.cwd, record.externalSessionId, record.updatedAt ?? now(),
    );
  }

  /** 清除指定编排运行中某一角色的失效 Worker 会话绑定。 */
  deleteWorkerSessionBinding(runId: string, role: string) {
    this.run('DELETE FROM worker_session_bindings WHERE run_id=? AND role=?', runId, role);
  }

  /** 清除指定编排运行的全部 Worker 会话绑定。 */
  deleteWorkerSessionBindings(runId: string) {
    this.run('DELETE FROM worker_session_bindings WHERE run_id=?', runId);
  }

  /** 读取指定作用域已确认送达的上下文块指纹记录。 */
  loadContextDeliveryRecord(scopeKey: string): import('../runtime/context-delivery.ts').PersistedContextDeliveryRecord | undefined {
    const row = this.get<{
      scopeKey: string; sessionId: string; harnessId: string; externalSessionId: string;
      routeId: string; permissionCap: string; permissionMode: string; cwd: string;
      compactionCursor: number; nativeCompactionEpoch: number; deliveredCompactionEpoch: number;
      blocksJson: string; updatedAt: string;
    }>(
      `SELECT scope_key AS scopeKey, session_id AS sessionId, harness_id AS harnessId,
              external_session_id AS externalSessionId, route_id AS routeId, permission_cap AS permissionCap,
              permission_mode AS permissionMode, cwd, compaction_cursor AS compactionCursor,
              native_compaction_epoch AS nativeCompactionEpoch,
              delivered_compaction_epoch AS deliveredCompactionEpoch,
              blocks_json AS blocksJson, updated_at AS updatedAt
       FROM context_delivery_fingerprints WHERE scope_key=?`,
      scopeKey,
    );
    if (!row) return undefined;
    try {
      const blocks = JSON.parse(row.blocksJson) as Record<string, string>;
      return {
        scopeKey: row.scopeKey,
        sessionId: row.sessionId,
        harnessId: row.harnessId,
        externalSessionId: row.externalSessionId,
        routeId: row.routeId,
        permissionCap: row.permissionCap,
        permissionMode: row.permissionMode ?? '',
        cwd: row.cwd,
        compactionCursor: row.compactionCursor,
        nativeCompactionEpoch: row.nativeCompactionEpoch ?? 0,
        deliveredCompactionEpoch: row.deliveredCompactionEpoch ?? 0,
        blocks: blocks && typeof blocks === 'object' ? blocks : {},
        updatedAt: row.updatedAt,
      };
    } catch {
      return undefined;
    }
  }

  /** 持久化已确认送达的上下文块指纹记录。 */
  saveContextDeliveryRecord(record: import('../runtime/context-delivery.ts').PersistedContextDeliveryRecord) {
    this.run(
      `INSERT INTO context_delivery_fingerprints(
         scope_key, session_id, harness_id, external_session_id, route_id, permission_cap, permission_mode, cwd, compaction_cursor, native_compaction_epoch, delivered_compaction_epoch, blocks_json, updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(scope_key) DO UPDATE SET
         session_id = excluded.session_id,
         harness_id = excluded.harness_id,
         external_session_id = excluded.external_session_id,
         route_id = excluded.route_id,
         permission_cap = excluded.permission_cap,
         permission_mode = excluded.permission_mode,
         cwd = excluded.cwd,
         compaction_cursor = excluded.compaction_cursor,
         native_compaction_epoch = excluded.native_compaction_epoch,
         delivered_compaction_epoch = excluded.delivered_compaction_epoch,
         blocks_json = excluded.blocks_json,
         updated_at = excluded.updated_at`,
      record.scopeKey, record.sessionId, record.harnessId, record.externalSessionId,
      record.routeId, record.permissionCap, record.permissionMode ?? '', record.cwd,
      record.compactionCursor, record.nativeCompactionEpoch ?? 0, record.deliveredCompactionEpoch ?? 0,
      JSON.stringify(record.blocks), record.updatedAt,
    );
  }

  /** 按会话清除全部已投递上下文块指纹（压缩、回滚或切换项目时调用）。 */
  deleteContextDeliveryBySession(sessionId: string) {
    this.run('DELETE FROM context_delivery_fingerprints WHERE session_id=?', sessionId);
  }

  /** 按单个作用域清除已投递上下文块指纹。 */
  deleteContextDeliveryByScope(scopeKey: string) {
    this.run('DELETE FROM context_delivery_fingerprints WHERE scope_key=?', scopeKey);
  }

  private eventInsert?: StatementSync;
  private touchSession?: StatementSync;

  append(id: string, role: Role, type: string, payload: object, fixedEventId?: string, fixedTimestamp?: string) {
    const timestamp = fixedTimestamp ?? now();
    const eventId = fixedEventId ?? randomUUID();
    const json = JSON.stringify(payload);
    this.transaction(() => {
      // 幂等保护：携带固定 eventId 安全重试时，若该事件已落库则直接跳过，避免重复写入或主键冲突。
      if (fixedEventId && this.get('SELECT 1 FROM events WHERE id=?', fixedEventId)) {
        return;
      }
      // 仅在子查询里读取序号，避免同表 INSERT ... SELECT 将大段正文写入临时表。
      const sql = 'INSERT INTO events VALUES(?,?,(SELECT coalesce(max(seq),0)+1 FROM events WHERE session_id=?),?,?,?,?)';
      // 高频追加复用带触发器的语句。大正文单独准备，避免常驻语句保留上次绑定的超大参数。
      const insert = json.length > 512 * 1024 ? this.db.prepare(sql) : (this.eventInsert ??= this.db.prepare(sql));
      insert.run(eventId, id, id, role, type, json, timestamp);
      this.touchSession ??= this.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?');
      this.touchSession.run(timestamp, id);
      if (json.length >= 64 * 1024) {
        const data = payload as Record<string, unknown>;
        const summary = compactPayload(type, data, eventId, json.length);
        if (summary !== data) {
          this.run('INSERT INTO event_summaries VALUES(?,?)', eventId, JSON.stringify(summary));
        }
      }
    });
    return eventId;
  }

  providers() {
    return this.all<ProviderRow>('SELECT ' + providerColumns + ' FROM model_providers ORDER BY is_default DESC,rowid')
      .map(this.providerValue);
  }

  provider(id: string) {
    const row = this.get<ProviderRow>('SELECT ' + providerColumns + ' FROM model_providers WHERE id=?', id);
    if (!row) throw new ApiError(40401, '模型供应商不存在');
    return this.providerValue(row);
  }

  private providerValue({ modelsJson, reasoningModelsJson, isDefault, isUtility, ...row }: ProviderRow): ModelProvider {
    const models = JSON.parse(modelsJson) as string[];
    return {
      ...row,
      models,
      reasoningModels: parseProviderReasoningModels(reasoningModelsJson, models, row.apiType),
      isDefault: Boolean(isDefault),
      isUtility: Boolean(isUtility),
    };
  }

  saveProvider(input: Input<'provider'>, host: HostBridge, fixedId?: string) {
    const id = fixedId ?? input.id ?? randomUUID();
    this.transaction(() => {
      const row = this.get<ProviderRow>('SELECT ' + providerColumns + ' FROM model_providers WHERE id=?', id);
      if (!row && input.id && !fixedId) throw new ApiError(40401, '模型供应商不存在');
      const old = row && this.providerValue(row);
      const key = input.apiKey === undefined ? old?.keyCipher ?? null : input.apiKey ? host.encrypt(input.apiKey) : null;
      const isDefault = input.isDefault ?? old?.isDefault ?? !this.providers().length;
      const isUtility = input.isUtility ?? old?.isUtility ?? false;
      const models = [...new Set(input.models)];
      const reasoningModels = normalizeProviderReasoningModels(
        input.reasoningModels === undefined ? old?.reasoningModels : input.reasoningModels,
        models,
        input.apiType,
      );
      if (isDefault) this.run('UPDATE model_providers SET is_default=0 WHERE is_default=1');
      if (isUtility) this.run('UPDATE model_providers SET is_utility=0 WHERE is_utility=1');
      this.run(`INSERT INTO model_providers(
        id, name, api_type, base_url, key_cipher, models_json, is_default, is_utility, reasoning_models_json
      ) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, api_type=excluded.api_type, base_url=excluded.base_url, key_cipher=excluded.key_cipher,
        models_json=excluded.models_json, is_default=excluded.is_default, is_utility=excluded.is_utility,
        reasoning_models_json=excluded.reasoning_models_json`,
      id, input.name, input.apiType, input.baseUrl, key, JSON.stringify(models), Number(isDefault), Number(isUtility),
      JSON.stringify(reasoningModels));
      const removedModels = old?.models.filter(modelId => !models.includes(modelId)) ?? [];
      if (removedModels.length) {
        this.invalidateModelConnectionSpecs(id, removedModels);
        this.invalidateModelVisionCapabilities(id, { removedModels });
      }
      // 协议、地址或凭据变化时清理该供应商的全部旧视觉测试结果，防止错继承，并递增规格世代号使在途旧请求失效。
      if (old && (old.apiType !== input.apiType || old.baseUrl !== input.baseUrl || old.keyCipher !== key)) {
        this.invalidateModelVisionCapabilities(id);
        this.bumpProviderSpecGeneration(id);
      }
    });
    return this.provider(id);
  }

  private migrateUtilitySelection() {
    const existing = this.get<{ value: string }>(
      "SELECT value_json AS value FROM app_settings WHERE key='utility_model_selection_v1'",
    );
    if (existing) {
      this.run('UPDATE model_providers SET is_utility=0 WHERE is_utility=1');
      return;
    }
    const legacy = this.get<{ id: string; modelsJson: string }>(
      "SELECT id, models_json AS modelsJson FROM model_providers WHERE is_utility=1 ORDER BY rowid LIMIT 1",
    );
    let selection: UtilityModelTarget | null = null;
    if (legacy) {
      try {
        const models = JSON.parse(legacy.modelsJson) as unknown;
        if (Array.isArray(models) && typeof models[0] === 'string' && models[0].trim()) {
          selection = { providerId: legacy.id, modelId: models[0] };
        }
      } catch {
        selection = null;
      }
    }
    this.transaction(() => {
      this.run(
        "INSERT INTO app_settings VALUES ('utility_model_selection_v1',?) ON CONFLICT(key) DO NOTHING",
        JSON.stringify({ selection }),
      );
      // 旧列只参与这一次迁移，之后不再作为辅助模型来源或激活依据。
      this.run('UPDATE model_providers SET is_utility=0');
    });
  }

  utilityModelSelection(): UtilityModelTarget | null {
    const row = this.get<{ value: string }>(
      "SELECT value_json AS value FROM app_settings WHERE key='utility_model_selection_v1'",
    );
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as { selection?: unknown };
      const value = parsed?.selection;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const record = value as Record<string, unknown>;
      const providerId = typeof record.providerId === 'string' ? record.providerId.trim() : '';
      const modelId = typeof record.modelId === 'string' ? record.modelId.trim() : '';
      const connectionId = typeof record.connectionId === 'string' ? record.connectionId.trim() : '';
      if (!providerId || !modelId) return null;
      return { providerId, modelId, ...(connectionId ? { connectionId } : {}) };
    } catch {
      return null;
    }
  }

  saveUtilityModelSelection(selection: UtilityModelTarget | null): UtilityModelTarget | null {
    const normalized = selection ? {
      providerId: selection.providerId.trim(),
      modelId: selection.modelId.trim(),
      ...(selection.connectionId?.trim() ? { connectionId: selection.connectionId.trim() } : {}),
    } : null;
    if (normalized && (!normalized.providerId || !normalized.modelId)) {
      throw new ApiError(40001, '辅助模型必须同时指定供应商和具体模型');
    }
    this.transaction(() => {
      this.run(
        "INSERT INTO app_settings VALUES ('utility_model_selection_v1',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        JSON.stringify({ selection: normalized }),
      );
      this.run('UPDATE model_providers SET is_utility=0');
    });
    return normalized;
  }

  computerUseConfig(): ComputerUseConfig {
    try {
      const row = this.get<{ value: string }>(
        "SELECT value_json AS value FROM app_settings WHERE key='computer_use_config_v1'",
      );
      if (!row) return { ...DEFAULT_COMPUTER_USE_CONFIG };
      const { config, migrated } = migrateComputerUseConfig(JSON.parse(row.value));
      if (migrated) {
        // v1 旧配置平滑升级为 v2 统一自适应，同时写回迁移结果避免重复判断。
        try {
          this.run(
            "INSERT INTO app_settings VALUES ('computer_use_config_v1',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
            JSON.stringify(config),
          );
        } catch { /* 只读场景忽略写回失败，仍返回安全迁移结果 */ }
      }
      return config;
    } catch {
      return { ...DEFAULT_COMPUTER_USE_CONFIG };
    }
  }

  patchComputerUseConfig(patch: ComputerUseConfigPatchInput): ComputerUseConfig {
    const parsed = computerUseConfigPatchSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(40001, '电脑操作配置无效');
    if (parsed.data.visionModel) {
      const target = parsed.data.visionModel;
      if (!target.providerId.trim() || !target.modelId.trim()) {
        throw new ApiError(40001, '视觉模型必须同时指定供应商和具体模型');
      }
      if (!this.provider(target.providerId).models.includes(target.modelId)) {
        throw new ApiError(40001, '所选视觉模型不在该供应商的模型列表中');
      }
    }
    const current = this.computerUseConfig();
    const nextStagePolicy = parsed.data.stagePolicy !== undefined
      ? parsed.data.stagePolicy
      : (parsed.data.stage === 'm1' || parsed.data.stage === 'm2')
        ? 'legacy'
        : (current.stagePolicy ?? 'adaptive');
    // 更换或清空视觉覆盖模型时自动撤销原有的视觉定位服务预授权，防止授权静默延续到其他服务。
    const modelChanged = parsed.data.visionModel !== undefined
      && !sameVisionModelTarget(current.visionModel, parsed.data.visionModel);
    const nextVisionServiceAllowed = modelChanged && parsed.data.visionServiceAllowed !== true
      ? false
      : (parsed.data.visionServiceAllowed ?? current.visionServiceAllowed);
    const config = computerUseConfigSchema.parse({
      ...current,
      ...parsed.data,
      configVersion: 2,
      stagePolicy: nextStagePolicy,
      visionServiceAllowed: nextVisionServiceAllowed,
    });
    this.run(
      "INSERT INTO app_settings VALUES ('computer_use_config_v1',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify(config),
    );
    return config;
  }

  /** 原子更新单个模型的兼容协议推理档位，避免并发设置其他模型时被旧快照覆盖。 */
  setProviderReasoning(providerId: string, modelId: string, levels: readonly string[]) {
    return this.transaction(() => {
      const row = this.get<ProviderRow>('SELECT ' + providerColumns + ' FROM model_providers WHERE id=?', providerId);
      if (!row) throw new ApiError(40401, '模型供应商不存在');
      const provider = this.providerValue(row);
      if (provider.apiType !== 'openai-compatible') {
        throw new ApiError(40001, '只有 OpenAI Compatible 供应商可以配置推理档位');
      }
      if (!provider.models.includes(modelId)) {
        throw new ApiError(40001, '所选供应商未配置该模型');
      }
      const reasoningModels = { ...provider.reasoningModels };
      const normalized = normalizeExplicitReasoningLevels(levels);
      if (normalized.length > 0) reasoningModels[modelId] = { levels: normalized };
      else delete reasoningModels[modelId];
      this.run(
        'UPDATE model_providers SET reasoning_models_json=? WHERE id=?',
        JSON.stringify(normalizeProviderReasoningModels(reasoningModels, provider.models, provider.apiType)),
        providerId,
      );
      return this.provider(providerId);
    });
  }

  deleteProvider(id: string) {
    this.transaction(() => {
      if (!this.run('DELETE FROM model_providers WHERE id=?', id).changes) throw new ApiError(40401, '模型供应商不存在');
      // 联动清理该供应商的上下文窗口手动覆盖。
      const overrides = this.modelContextOverrides();
      if (id in overrides) {
        delete overrides[id];
        this.saveModelContextOverrides(overrides);
      }
      this.invalidateModelConnectionSpecs(id);
      this.invalidateModelVisionCapabilities(id);
      this.run('DELETE FROM model_spec_overrides WHERE provider_id=?', id);
      this.run('DELETE FROM model_pricing_configs WHERE provider_id=?', id);
      this.run('DELETE FROM model_lifecycle_states WHERE provider_id=?', id);
      this.bumpProviderSpecGeneration(id);
    });
  }

  /** 模型上下文窗口手动覆盖：providerId -> (modelId -> tokens)，modelId '*' 表示供应商默认 */
  modelContextOverrides(): Record<string, Record<string, number>> {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='model_context_overrides'");
    const clean: Record<string, Record<string, number>> = {};
    if (!row) return clean;
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      for (const [providerId, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const models: Record<string, number> = {};
        for (const [modelId, tokens] of Object.entries(entry as Record<string, unknown>)) {
          const value = normalizeContextWindowTokens(tokens);
          if (modelId && value !== undefined) models[modelId] = value;
        }
        if (Object.keys(models).length) clean[providerId] = models;
      }
    } catch {
      // 损坏的覆盖配置按空处理，回落到自动解析。
    }
    return clean;
  }

  private saveModelContextOverrides(overrides: Record<string, Record<string, number>>) {
    this.run("INSERT INTO app_settings VALUES ('model_context_overrides',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify(overrides));
  }

  /** 写入或清除（tokens=0）单个模型的上下文窗口手动覆盖，并同步更新新表 model_spec_overrides 中对应分桶避免锁死。 */
  setModelContextOverride(providerId: string, modelId: string, tokens: number) {
    return this.transaction(() => {
      const overrides = this.modelContextOverrides();
      const models = { ...overrides[providerId] };
      const value = normalizeContextWindowTokens(tokens);
      if (value === undefined) delete models[modelId];
      else models[modelId] = value;
      if (Object.keys(models).length) overrides[providerId] = models;
      else delete overrides[providerId];
      this.saveModelContextOverrides(overrides);
      if (modelId !== '*') {
        const row = this.get<{ json: string }>(
          "SELECT override_json AS json FROM model_spec_overrides WHERE provider_id=? AND connection_id='provider' AND model_id=?",
          providerId, modelId,
        );
        if (row) {
          try {
            const current = JSON.parse(row.json) as ModelSpecOverrideRecord;
            const locked = new Set(current.lockedFields ?? []);
            const next: ModelSpecOverrideRecord = { ...current };
            if (value === undefined) {
              delete next.totalContextWindow;
              locked.delete('totalContextWindow');
            } else {
              next.totalContextWindow = value;
              locked.add('totalContextWindow');
            }
            next.lockedFields = [...locked];
            const hasRemaining = next.totalContextWindow !== undefined
              || next.maxInputTokens !== undefined
              || next.maxOutputTokens !== undefined
              || next.supportsVision !== undefined
              || next.supportsTools !== undefined
              || next.supportsStructuredOutput !== undefined
              || next.supportsReasoning !== undefined
              || next.reasoningLevels !== undefined
              || next.lockedFields.length > 0;
            if (!hasRemaining) {
              this.run(
                "DELETE FROM model_spec_overrides WHERE provider_id=? AND connection_id='provider' AND model_id=?",
                providerId, modelId,
              );
            } else {
              this.run(
                "UPDATE model_spec_overrides SET override_json=?, updated_at=? WHERE provider_id=? AND connection_id='provider' AND model_id=?",
                JSON.stringify({ ...next, updatedAt: new Date().toISOString() }), new Date().toISOString(), providerId, modelId,
              );
            }
          } catch { /* 旧 JSON 无法解析时不阻塞主覆盖写入 */ }
        }
      }
      return overrides;
    });
  }

  /**
   * 模型连接规格缓存（v2）：key 已包含供应商、协议、地址和凭据指纹，
   * 值不含 API Key 明文。旧版仅按 endpoint 记录的缓存不再读取，避免跨连接串联。
   */
  modelConnectionSpecs(): Record<string, DiscoveredModelSpecRecord> {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='model_connection_specs_v2'");
    const clean: Record<string, DiscoveredModelSpecRecord> = {};
    if (!row) return clean;
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const record = entry as { at?: unknown; baseUrl?: unknown; models?: unknown };
        const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : 0;
        if (at <= 0 || now - at > DISCOVERED_CTX_TTL_MS || !record.models ||
            typeof record.models !== 'object' || Array.isArray(record.models)) continue;
        const models: Record<string, ModelConnectionMetadata> = {};
        for (const [modelId, value] of Object.entries(record.models as Record<string, unknown>)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
          const raw = value as Record<string, unknown>;
          const metadata: ModelConnectionMetadata = {
            ...(normalizeContextWindowTokens(raw.totalContextWindow) !== undefined
              ? { totalContextWindow: normalizeContextWindowTokens(raw.totalContextWindow) } : {}),
            ...(normalizeContextWindowTokens(raw.maxInputTokens) !== undefined
              ? { maxInputTokens: normalizeContextWindowTokens(raw.maxInputTokens) } : {}),
            ...(normalizeContextWindowTokens(raw.maxOutputTokens) !== undefined
              ? { maxOutputTokens: normalizeContextWindowTokens(raw.maxOutputTokens) } : {}),
            ...(normalizeContextWindowTokens(raw.theoreticalMaxContextWindow) !== undefined
              ? { theoreticalMaxContextWindow: normalizeContextWindowTokens(raw.theoreticalMaxContextWindow) } : {}),
          };
          if (raw.routingKind === 'model' || raw.routingKind === 'auto' || raw.routingKind === 'group') {
            metadata.routingKind = raw.routingKind;
          }
          if (raw.routingCapacityConfidence === 'verified' || raw.routingCapacityConfidence === 'member-minimum' ||
              raw.routingCapacityConfidence === 'gateway-unverified') {
            metadata.routingCapacityConfidence = raw.routingCapacityConfidence;
          }
          if (typeof raw.routingMemberCount === 'number' && Number.isSafeInteger(raw.routingMemberCount) &&
              raw.routingMemberCount >= 0) {
            metadata.routingMemberCount = raw.routingMemberCount;
          }
          if (typeof raw.supportsVision === 'boolean') {
            metadata.supportsVision = raw.supportsVision;
          }
          if (Array.isArray(raw.inputModalities)) {
            const list = raw.inputModalities.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
            if (list.length) metadata.inputModalities = list;
          }
          if (Array.isArray(raw.outputModalities)) {
            const list = raw.outputModalities.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
            if (list.length) metadata.outputModalities = list;
          }
          if (typeof raw.supportsTools === 'boolean') metadata.supportsTools = raw.supportsTools;
          if (typeof raw.supportsStructuredOutput === 'boolean') metadata.supportsStructuredOutput = raw.supportsStructuredOutput;
          if (typeof raw.supportsReasoning === 'boolean') metadata.supportsReasoning = raw.supportsReasoning;
          if (Array.isArray(raw.supportedReasoningLevels)) {
            const levels = normalizeExplicitReasoningLevels(raw.supportedReasoningLevels.filter((item): item is string => typeof item === 'string'));
            if (levels.length) metadata.supportedReasoningLevels = levels;
          }
          if (raw.routingMemberCapabilities && typeof raw.routingMemberCapabilities === 'object' && !Array.isArray(raw.routingMemberCapabilities)) {
            metadata.routingMemberCapabilities = raw.routingMemberCapabilities as ModelConnectionMetadata['routingMemberCapabilities'];
          }
          if (raw.providerPricing && typeof raw.providerPricing === 'object' && !Array.isArray(raw.providerPricing)) {
            metadata.providerPricing = raw.providerPricing as RawProviderPricingMetadata;
          }
          if (Object.keys(metadata).length) models[modelId] = metadata;
        }
        if (Object.keys(models).length) {
          clean[key] = {
            at,
            baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl : '',
            models,
          };
        }
      }
    } catch {
      return {};
    }
    return clean;
  }

  saveModelConnectionSpecs(
    cacheKey: string,
    baseUrl: string,
    models: Record<string, ModelConnectionMetadata>,
  ) {
    return this.transaction(() => {
      const cache = this.modelConnectionSpecs();
      if (Object.keys(models).length) {
        cache[cacheKey] = { at: Date.now(), baseUrl, models: structuredClone(models) };
      } else {
        delete cache[cacheKey];
      }
      this.run(
        "INSERT INTO app_settings VALUES ('model_connection_specs_v2',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        JSON.stringify(cache),
      );
      return cache;
    });
  }

  invalidateModelConnectionSpecs(providerId: string, removedModels: readonly string[] = []) {
    const cache = this.modelConnectionSpecs();
    const prefix = `v2:${providerId}:`;
    const removed = new Set(removedModels);
    let changed = false;
    for (const [key, record] of Object.entries(cache)) {
      if (!key.startsWith(prefix)) continue;
      if (removed.size === 0) {
        delete cache[key];
        changed = true;
        continue;
      }
      for (const modelId of removed) {
        if (modelId in record.models) {
          delete record.models[modelId];
          changed = true;
        }
      }
      if (!Object.keys(record.models).length) {
        delete cache[key];
        changed = true;
      }
    }
    if (changed) {
      this.run(
        "INSERT INTO app_settings VALUES ('model_connection_specs_v2',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        JSON.stringify(cache),
      );
    }
  }

  /**
   * 视觉能力验证缓存（v1）：key 已包含供应商、连接 ID、协议、上游协议、认证方式、
   * 规范化地址、凭据指纹与连接修订号，不保存明文 API Key。
   */
  modelVisionCapabilities(): Record<string, {
    at: number;
    baseUrl: string;
    models: Record<string, StoredVisionCapabilityRecord>;
  }> {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='model_vision_capabilities_v1'");
    const clean: Record<string, { at: number; baseUrl: string; models: Record<string, StoredVisionCapabilityRecord> }> = {};
    if (!row) return clean;
    const validProtocols = new Set<AgentModelProtocol>(['anthropic-messages', 'openai-responses', 'openai-chat-completions']);
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const record = entry as { at?: unknown; baseUrl?: unknown; models?: unknown };
        const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : 0;
        if (at <= 0 || now - at > DISCOVERED_CTX_TTL_MS || !record.models ||
            typeof record.models !== 'object' || Array.isArray(record.models)) continue;
        const models: Record<string, StoredVisionCapabilityRecord> = {};
        for (const [modelId, value] of Object.entries(record.models as Record<string, unknown>)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
          const raw = value as Record<string, unknown>;
          if (raw.support !== 'supported' && raw.support !== 'unsupported') continue;
          if (raw.source !== 'verified_test' && raw.source !== 'runtime_feedback') continue;
          if (typeof raw.verifiedAt !== 'string' || !raw.verifiedAt) continue;
          if (typeof raw.protocol !== 'string' || !validProtocols.has(raw.protocol as AgentModelProtocol)) continue;
          const verifiedMs = Date.parse(raw.verifiedAt);
          if (!Number.isFinite(verifiedMs) || now - verifiedMs > DISCOVERED_CTX_TTL_MS) continue;
          const item: StoredVisionCapabilityRecord = {
            support: raw.support,
            source: raw.source,
            verifiedAt: raw.verifiedAt,
            protocol: raw.protocol as AgentModelProtocol,
            endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '',
            detail: typeof raw.detail === 'string' ? raw.detail : '',
            ...(typeof raw.upstreamProtocol === 'string' && validProtocols.has(raw.upstreamProtocol as AgentModelProtocol)
              ? { upstreamProtocol: raw.upstreamProtocol as AgentModelProtocol }
              : {}),
          };
          models[modelId] = item;
        }
        if (Object.keys(models).length) {
          clean[key] = {
            at,
            baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl : '',
            models,
          };
        }
      }
    } catch {
      return {};
    }
    return clean;
  }

  saveModelVisionCapability(
    cacheKey: string,
    baseUrl: string,
    modelId: string,
    record: StoredVisionCapabilityRecord,
  ) {
    return this.transaction(() => {
      const cache = this.modelVisionCapabilities();
      const existing = cache[cacheKey];
      const nextModels = { ...(existing?.models ?? {}), [modelId]: structuredClone(record) };
      cache[cacheKey] = { at: Date.now(), baseUrl, models: nextModels };
      this.run(
        "INSERT INTO app_settings VALUES ('model_vision_capabilities_v1',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        JSON.stringify(cache),
      );
      return cache;
    });
  }

  invalidateModelVisionCapabilities(
    providerId: string,
    options: { removedModels?: readonly string[]; connectionId?: string } = {},
  ) {
    const cache = this.modelVisionCapabilities();
    const prefix = options.connectionId
      ? `v1:${providerId}:${options.connectionId}:`
      : `v1:${providerId}:`;
    const removed = new Set(options.removedModels ?? []);
    let changed = false;
    for (const [key, record] of Object.entries(cache)) {
      if (!key.startsWith(prefix)) continue;
      if (removed.size === 0) {
        delete cache[key];
        changed = true;
        continue;
      }
      for (const modelId of removed) {
        if (modelId in record.models) {
          delete record.models[modelId];
          changed = true;
        }
      }
      if (!Object.keys(record.models).length) {
        delete cache[key];
        changed = true;
      }
    }
    if (changed) {
      this.run(
        "INSERT INTO app_settings VALUES ('model_vision_capabilities_v1',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        JSON.stringify(cache),
      );
    }
  }

  /** 查询供应商规格配置世代号（地址、协议、Key 变更或删除时递增，废止在途旧探测/旧请求）。 */
  providerSpecGeneration(providerId: string): number {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='provider_spec_generations_v1'");
    if (!row) return 0;
    try {
      const map = JSON.parse(row.value) as Record<string, unknown>;
      const val = map[providerId];
      return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : 0;
    } catch {
      return 0;
    }
  }

  bumpProviderSpecGeneration(providerId: string): number {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='provider_spec_generations_v1'");
    let map: Record<string, number> = {};
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) map[k] = v;
        }
      } catch { map = {}; }
    }
    const next = (map[providerId] ?? 0) + 1;
    map[providerId] = next;
    this.run(
      "INSERT INTO app_settings VALUES ('provider_spec_generations_v1',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify(map),
    );
    return next;
  }

  /** 读取单模型统一规格覆盖（兼容回落旧 model_context_overrides）。 */
  modelSpecOverride(providerId: string, modelId: string, connectionId = 'provider'): ModelSpecOverrideRecord | undefined {
    const row = this.get<{ json: string }>(
      'SELECT override_json AS json FROM model_spec_overrides WHERE provider_id=? AND connection_id=? AND model_id=?',
      providerId, connectionId, modelId,
    );
    let override: ModelSpecOverrideRecord | undefined;
    if (row) {
      try {
        override = JSON.parse(row.json) as ModelSpecOverrideRecord;
      } catch { override = undefined; }
    }
    // 兼容旧版上下文覆盖（仅在连接级为 provider 或新表无 totalContextWindow 时合并）
    if (connectionId === 'provider') {
      const legacyCtx = this.modelContextOverrides()[providerId]?.[modelId];
      if (legacyCtx !== undefined && override?.totalContextWindow === undefined) {
        override = {
          ...(override ?? {}),
          totalContextWindow: legacyCtx,
          lockedFields: [...new Set([...(override?.lockedFields ?? []), 'totalContextWindow'])],
        };
      }
    }
    return override;
  }

  /** 保存单模型统一规格覆盖，并同步维护旧上下文覆盖与兼容推理档位以保持完全兼容。 */
  saveModelSpecOverride(
    providerId: string,
    modelId: string,
    override: ModelSpecOverrideRecord,
    connectionId = 'provider',
  ): ModelSpecOverrideRecord {
    const now = new Date().toISOString();
    const record: ModelSpecOverrideRecord = { ...override, updatedAt: now };
    this.transaction(() => {
      this.run(
        `INSERT INTO model_spec_overrides(provider_id, connection_id, model_id, override_json, updated_at)
         VALUES(?,?,?,?,?)
         ON CONFLICT(provider_id, connection_id, model_id) DO UPDATE SET
           override_json=excluded.override_json, updated_at=excluded.updated_at`,
        providerId, connectionId, modelId, JSON.stringify(record), now,
      );
      if (connectionId === 'provider') {
        if (record.totalContextWindow !== undefined) {
          this.setModelContextOverride(providerId, modelId, record.totalContextWindow);
        } else {
          this.setModelContextOverride(providerId, modelId, 0);
        }
        if (record.reasoningLevels !== undefined) {
          try {
            const p = this.provider(providerId);
            if (p.apiType === 'openai-compatible' && p.models.includes(modelId)) {
              this.setProviderReasoning(providerId, modelId, record.reasoningLevels);
            }
          } catch { /* 非兼容协议或未加入列表时忽略 */ }
        }
      }
    });
    return record;
  }

  /** 清除单模型统一规格覆盖（恢复自动识别）。 */
  deleteModelSpecOverride(providerId: string, modelId: string, connectionId = 'provider'): void {
    this.transaction(() => {
      this.run(
        'DELETE FROM model_spec_overrides WHERE provider_id=? AND connection_id=? AND model_id=?',
        providerId, connectionId, modelId,
      );
      if (connectionId === 'provider') {
        this.setModelContextOverride(providerId, modelId, 0);
      }
    });
  }

  /** 读取单模型价格配置。 */
  modelPricingConfig(providerId: string, modelId: string, connectionId = 'provider'): ModelPricingRecord | undefined {
    const row = this.get<{ json: string }>(
      'SELECT pricing_json AS json FROM model_pricing_configs WHERE provider_id=? AND connection_id=? AND model_id=?',
      providerId, connectionId, modelId,
    );
    if (!row) return undefined;
    try {
      return JSON.parse(row.json) as ModelPricingRecord;
    } catch {
      return undefined;
    }
  }

  /** 保存单模型价格配置。 */
  saveModelPricingConfig(
    providerId: string,
    modelId: string,
    pricing: ModelPricingRecord,
    connectionId = 'provider',
  ): ModelPricingRecord {
    const now = new Date().toISOString();
    const record: ModelPricingRecord = { ...pricing, updatedAt: now };
    this.run(
      `INSERT INTO model_pricing_configs(provider_id, connection_id, model_id, pricing_json, effective_from, updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(provider_id, connection_id, model_id) DO UPDATE SET
         pricing_json=excluded.pricing_json, effective_from=excluded.effective_from, updated_at=excluded.updated_at`,
      providerId, connectionId, modelId, JSON.stringify(record), record.effectiveFrom ?? now, now,
    );
    return record;
  }

  /** 删除单模型价格配置（恢复自动识别）。 */
  deleteModelPricingConfig(providerId: string, modelId: string, connectionId = 'provider'): void {
    this.run(
      'DELETE FROM model_pricing_configs WHERE provider_id=? AND connection_id=? AND model_id=?',
      providerId, connectionId, modelId,
    );
  }

  /** 读取供应商下所有模型的生命周期状态。 */
  modelLifecycleStates(providerId: string): Record<string, ModelLifecycleState> {
    const rows = this.all<{
      modelId: string; availability: string; hidden: number;
      customName: string | null; unavailableSince: string | null; lastSeenAt: string | null;
    }>(
      `SELECT model_id AS modelId, availability, hidden, custom_name AS customName,
              unavailable_since AS unavailableSince, last_seen_at AS lastSeenAt
       FROM model_lifecycle_states WHERE provider_id=?`,
      providerId,
    );
    const out: Record<string, ModelLifecycleState> = {};
    for (const row of rows) {
      out[row.modelId] = {
        availability: row.availability === 'unavailable' ? 'unavailable' : 'available',
        hidden: Boolean(row.hidden),
        ...(row.customName ? { customName: row.customName } : {}),
        ...(row.unavailableSince ? { unavailableSince: row.unavailableSince } : {}),
        ...(row.lastSeenAt ? { lastSeenAt: row.lastSeenAt } : {}),
      };
    }
    return out;
  }

  /** 保存单个模型的生命周期状态（可用/暂不可用/隐藏/自定义名称）。 */
  saveModelLifecycleState(
    providerId: string,
    modelId: string,
    patch: Partial<ModelLifecycleState>,
  ): ModelLifecycleState {
    const current = this.modelLifecycleStates(providerId)[modelId] ?? {
      availability: 'available' as const,
      hidden: false,
    };
    const next: ModelLifecycleState = {
      availability: patch.availability ?? current.availability,
      hidden: patch.hidden ?? current.hidden,
      ...(patch.customName !== undefined
        ? (patch.customName ? { customName: patch.customName } : {})
        : (current.customName ? { customName: current.customName } : {})),
      ...(patch.unavailableSince !== undefined
        ? (patch.unavailableSince ? { unavailableSince: patch.unavailableSince } : {})
        : (current.unavailableSince ? { unavailableSince: current.unavailableSince } : {})),
      ...(patch.lastSeenAt !== undefined
        ? (patch.lastSeenAt ? { lastSeenAt: patch.lastSeenAt } : {})
        : (current.lastSeenAt ? { lastSeenAt: current.lastSeenAt } : {})),
    };
    const now = new Date().toISOString();
    this.run(
      `INSERT INTO model_lifecycle_states(provider_id, model_id, availability, hidden, custom_name, unavailable_since, last_seen_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(provider_id, model_id) DO UPDATE SET
         availability=excluded.availability, hidden=excluded.hidden, custom_name=excluded.custom_name,
         unavailable_since=excluded.unavailable_since, last_seen_at=excluded.last_seen_at, updated_at=excluded.updated_at`,
      providerId, modelId, next.availability, Number(next.hidden),
      next.customName ?? null, next.unavailableSince ?? null, next.lastSeenAt ?? null, now,
    );
    return next;
  }

  /**
   * 全面检索指定供应商模型被哪些会话、辅助模型、视觉定位、个人 Bot、固定/自由编排及外部 Agent 配置引用。
   * 用于下架/删除前的依赖风险展示，绝不破坏已有引用。
   */
  findModelDependencies(providerId: string, modelIds: readonly string[]): Record<string, ModelDependencyItem[]> {
    const result: Record<string, ModelDependencyItem[]> = {};
    const targetSet = new Set(modelIds);
    for (const modelId of modelIds) result[modelId] = [];
    if (!targetSet.size) return result;

    const push = (modelId: string | null | undefined, item: ModelDependencyItem) => {
      if (!modelId || !targetSet.has(modelId)) return;
      const list = result[modelId] ??= [];
      if (!list.some(existing => existing.kind === item.kind && existing.id === item.id)) {
        list.push(item);
      }
    };

    // 1. 会话（直连 active_provider 与共享连接 ID）
    const providerConnectionIds = new Set<string>();
    try {
      for (const conn of this.agentModelConnections()) {
        if (conn.providerId === providerId) providerConnectionIds.add(conn.id);
      }
    } catch { /* 容错 */ }
    try {
      const sessionRows = this.all<{ id: string; title: string; modelId: string }>(
        'SELECT id, title, active_model AS modelId FROM sessions WHERE active_provider=?',
        providerId,
      );
      for (const row of sessionRows) {
        push(row.modelId, { kind: 'session', id: row.id, label: `会话：${row.title || row.id}` });
      }
      const allSessionRefs = this.all<{ id: string; title: string; activeProvider: string; modelId: string }>(
        "SELECT id, title, active_provider AS activeProvider, active_model AS modelId FROM sessions WHERE active_provider LIKE 'automatic:%' OR active_provider != ''",
      );
      for (const row of allSessionRefs) {
        if (row.activeProvider.endsWith(`:${providerId}`) || providerConnectionIds.has(row.activeProvider)) {
          push(row.modelId, { kind: 'session', id: row.id, label: `会话：${row.title || row.id}` });
        }
      }
    } catch { /* 表结构旧版本容错 */ }

    // 2. 全局辅助模型
    const utility = this.utilityModelSelection();
    if (utility && utility.providerId === providerId) {
      push(utility.modelId, { kind: 'utility', id: 'utility', label: '全局辅助模型' });
    }

    // 3. Computer Use 视觉模型
    const cu = this.computerUseConfig();
    if (cu.visionModel && cu.visionModel.providerId === providerId) {
      push(cu.visionModel.modelId, { kind: 'computer_use', id: 'computer-use', label: '电脑操作视觉模型' });
    }

    // 4. 个人 Bot 默认底座与话题覆盖
    try {
      const botProfile = this.get<{ providerId: string; modelId: string; name: string }>(
        "SELECT default_provider_id AS providerId, default_model_id AS modelId, name FROM assistant_profile WHERE id='default'",
      );
      if (botProfile && botProfile.providerId === providerId) {
        push(botProfile.modelId, { kind: 'bot_profile', id: 'default', label: `个人 Bot 默认底座（${botProfile.name}）` });
      }
      const topicRows = this.all<{ sessionId: string; modelId: string; title: string | null }>(
        `SELECT t.session_id AS sessionId, t.override_model_id AS modelId, s.title AS title
         FROM assistant_topics t LEFT JOIN sessions s ON s.id=t.session_id
         WHERE t.override_provider_id=?`,
        providerId,
      );
      for (const row of topicRows) {
        push(row.modelId, { kind: 'bot_topic', id: row.sessionId, label: `Bot 话题：${row.title || row.sessionId}` });
      }
    } catch { /* 表不存在容错 */ }

    const matchesProviderAndModel = (raw: string, modelId: string) => {
      if (!raw.includes(modelId)) return false;
      if (raw.includes(providerId)) return true;
      for (const connId of providerConnectionIds) {
        if (raw.includes(connId)) return true;
      }
      return false;
    };

    // 5. 固定编排配置、模板与运行中任务
    try {
      const orchRow = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='orchestration_profile'");
      if (orchRow) {
        for (const modelId of targetSet) {
          if (matchesProviderAndModel(orchRow.value, modelId)) {
            push(modelId, { kind: 'orchestration_profile', id: 'orchestration_profile', label: '固定编排角色配置' });
          }
        }
      }
      const graphsRow = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='workflow_graphs'");
      if (graphsRow) {
        for (const modelId of targetSet) {
          if (matchesProviderAndModel(graphsRow.value, modelId)) {
            push(modelId, { kind: 'workflow_template', id: 'workflow_graphs', label: '固定编排模板' });
          }
        }
      }
      const wfRows = this.all<{ id: string; prompt: string; snapshot: string; status: string }>(
        `SELECT id, prompt, profile_snapshot_json AS snapshot, status FROM workflow_runs
         WHERE status IN ('running','awaiting_approval','paused','pending','queued')`,
      );
      for (const row of wfRows) {
        for (const modelId of targetSet) {
          if (matchesProviderAndModel(row.snapshot, modelId)) {
            push(modelId, { kind: 'workflow_run', id: row.id, label: `编排运行：${(row.prompt || row.id).slice(0, 24)}` });
          }
        }
      }
    } catch { /* 容错 */ }

    // 6. 自由 DAG 模板与运行中任务
    try {
      const dagTemplates = this.all<{ graphId: string; revision: number; json: string }>(
        'SELECT graph_id AS graphId, revision, workflow_json AS json FROM dag_workflow_versions',
      );
      for (const row of dagTemplates) {
        for (const modelId of targetSet) {
          if (matchesProviderAndModel(row.json, modelId)) {
            push(modelId, { kind: 'dag_template', id: `${row.graphId}@${row.revision}`, label: `自由流程模板：${row.graphId}` });
          }
        }
      }
      const dagRuns = this.all<{ id: string; prompt: string; snapshot: string }>(
        `SELECT id, prompt, graph_snapshot_json AS snapshot FROM dag_workflow_runs
         WHERE status IN ('running','awaiting_approval','paused','pending','queued')`,
      );
      for (const row of dagRuns) {
        for (const modelId of targetSet) {
          if (matchesProviderAndModel(row.snapshot, modelId)) {
            push(modelId, { kind: 'dag_run', id: row.id, label: `自由流程运行：${(row.prompt || row.id).slice(0, 24)}` });
          }
        }
      }
    } catch { /* 容错 */ }

    // 7. 外部 Agent 共享连接默认模型
    try {
      const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='harness_configs'");
      if (row) {
        const configs = JSON.parse(row.value) as Record<string, { sharedConnectionId?: string; sharedModelId?: string }>;
        const providerConnections = new Set(
          this.agentModelConnections().filter(c => c.providerId === providerId).map(c => c.id),
        );
        for (const [harnessId, cfg] of Object.entries(configs)) {
          if (!cfg?.sharedModelId || !cfg.sharedConnectionId) continue;
          const matchesAuto = cfg.sharedConnectionId.endsWith(`:${providerId}`);
          if (matchesAuto || providerConnections.has(cfg.sharedConnectionId)) {
            push(cfg.sharedModelId, { kind: 'harness_config', id: harnessId, label: `外部 Agent 默认模型：${harnessId}` });
          }
        }
      }
    } catch { /* 容错 */ }

    return result;
  }

  extensions(): ExtensionsData {
    return {
      plugins: this.all<PluginRow>('SELECT ' + pluginColumns + ' FROM plugins ORDER BY rowid')
        .map(row => ({ ...row, enabled: Boolean(row.enabled) })),
      skills: this.all<SkillRow>('SELECT ' + skillColumns + ' FROM skills ORDER BY rowid')
        .map(skillValue),
    };
  }

  pluginRecords() {
    const rows = this.all<Omit<LoadedPlugin, 'installedFromZip'> & { installedFromZip: number }>('SELECT ' + pluginColumns +
      ",install_path AS installPath, COALESCE(manifest_json ->> 'installedFromZip',0) AS installedFromZip FROM plugins ORDER BY rowid");
    return rows.map(row => ({ ...row, installedFromZip: Boolean(row.installedFromZip) }));
  }

  saveLoadedPlugin({ id, name, version, source, description, installPath, lastError, installedFromZip = false }: LoadedPlugin) {
    this.run(`INSERT INTO plugins(id,name,version,source,description,install_path,manifest_json,enabled,status,last_error,updated_at)
      VALUES (?,?,?,?,?,?,?,1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,version=excluded.version,source=excluded.source,
      description=excluded.description,install_path=excluded.install_path,manifest_json=excluded.manifest_json,
      status=CASE WHEN excluded.last_error IS NOT NULL THEN 'error' WHEN plugins.enabled=0 THEN 'disabled' ELSE 'ready' END,
      last_error=excluded.last_error,updated_at=excluded.updated_at`,
    id, name, version, source, description, installPath, JSON.stringify({ id, name, version, description, installedFromZip }),
    lastError === null ? 'ready' : 'error', lastError, now());
  }

  saveLoadedSkill(skill: LoadedSkill) {
    const { id, pluginId, source, scene, name, description, installPath, contentMd } = skill;
    const matchJson = skill.match ? JSON.stringify(skill.match) : null;
    const saved = this.run(`INSERT INTO skills(id,plugin_id,source,scene,name,description,install_path,content_md,enabled,scanned_at,match_json)
      VALUES (?,?,?,?,?,?,?,?,1,?,?)
      ON CONFLICT(id) DO UPDATE SET plugin_id=excluded.plugin_id,scene=excluded.scene,name=excluded.name,
        description=excluded.description,install_path=excluded.install_path,content_md=excluded.content_md,scanned_at=excluded.scanned_at,
        match_json=excluded.match_json
      WHERE skills.source=excluded.source AND (skills.plugin_id IS NOT excluded.plugin_id OR skills.scene IS NOT excluded.scene
        OR skills.name IS NOT excluded.name OR skills.description IS NOT excluded.description
        OR skills.install_path IS NOT excluded.install_path OR skills.content_md IS NOT excluded.content_md
        OR skills.match_json IS NOT excluded.match_json)`,
    id, pluginId, source, scene, name, description, installPath, contentMd, now(), matchJson);
    return Boolean(saved.changes);
  }

  teamBundleConfig(): TeamBundleConfig {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='team_bundle'");
    return row ? JSON.parse(row.value) as TeamBundleConfig : { subscriptionUrl: '', lastSyncedAt: null, teamName: null };
  }

  saveTeamBundleConfig(config: TeamBundleConfig) {
    this.run("INSERT INTO app_settings VALUES ('team_bundle',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", JSON.stringify(config));
  }

  updateConfig(): UpdateConfig {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='update_config'");
    return row ? updateConfigSchema.parse(JSON.parse(row.value)) : { ...DEFAULT_UPDATE_CONFIG };
  }

  patchUpdateConfig(patch: Partial<UpdateConfig>): UpdateConfig {
    const config = { ...this.updateConfig(), ...patch };
    this.run("INSERT INTO app_settings VALUES ('update_config',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", JSON.stringify(config));
    return config;
  }

  updateCheckTime(feedUrl: string): number | null {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='update_last_check'");
    if (!row) return null;
    const stamp = JSON.parse(row.value) as { feedUrl: string; checkedAt: number };
    return stamp.feedUrl === feedUrl && Number.isFinite(stamp.checkedAt) ? stamp.checkedAt : null;
  }

  saveUpdateCheckTime(feedUrl: string, checkedAt: number): void {
    this.run("INSERT INTO app_settings VALUES ('update_last_check',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify({ feedUrl, checkedAt }));
  }

  clearUpdateCheckTime(): void {
    this.run("DELETE FROM app_settings WHERE key='update_last_check'");
  }

  costDisplayConfig(): CostDisplayConfig {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='cost_display_config'");
    if (!row) return { ...DEFAULT_COST_DISPLAY_CONFIG };
    try {
      const parsed = costDisplayConfigSchema.safeParse(JSON.parse(row.value));
      return parsed.success ? parsed.data : { ...DEFAULT_COST_DISPLAY_CONFIG };
    } catch {
      return { ...DEFAULT_COST_DISPLAY_CONFIG };
    }
  }

  patchCostDisplayConfig(patch: CostDisplayConfigPatch): CostDisplayConfig {
    const parsed = costDisplayConfigPatchSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(40001, '费用显示币种配置无效');
    const current = this.costDisplayConfig();
    const merged: CostDisplayConfig = {
      displayCurrency: parsed.data.displayCurrency ?? current.displayCurrency,
      exchangeRateMode: parsed.data.exchangeRateMode ?? current.exchangeRateMode,
      manualUsdToCnyRate: parsed.data.manualUsdToCnyRate !== undefined
        ? parsed.data.manualUsdToCnyRate
        : (current.manualUsdToCnyRate ?? null),
    };
    const config = costDisplayConfigSchema.parse(merged);
    this.run("INSERT INTO app_settings VALUES ('cost_display_config',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", JSON.stringify(config));
    return config;
  }

  desktopConfig(): DesktopConfig {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='desktop_config'");
    return row ? desktopConfigSchema.parse(JSON.parse(row.value)) : { ...DEFAULT_DESKTOP_CONFIG };
  }

  patchDesktopConfig(patch: DesktopConfigPatch): DesktopConfig {
    const parsed = desktopConfigPatchSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(40001, '桌面配置无效');
    const current = this.desktopConfig();
    const merged: DesktopConfig = { ...current };
    if (parsed.data.globalShortcut !== undefined) merged.globalShortcut = parsed.data.globalShortcut;
    if (parsed.data.trayLowMemory !== undefined) merged.trayLowMemory = parsed.data.trayLowMemory;
    const platform = process.platform === 'darwin' ? 'mac' : 'win';
    const globalShortcut = parsed.data.globalShortcut ?? current.globalShortcut;

    if (parsed.data.appShortcuts) {
      const validation = validateAppShortcutConfig(parsed.data.appShortcuts, {
        platform,
        globalShortcut,
        existing: current.appShortcuts,
      });
      if (!validation.ok) throw new ApiError(40001, validation.error);
      merged.appShortcuts = validation.value;
    } else if (parsed.data.globalShortcut !== undefined) {
      const validation = validateAppShortcutConfig({}, {
        platform,
        globalShortcut,
        existing: current.appShortcuts,
      });
      if (!validation.ok) throw new ApiError(40001, validation.error);
      if (current.appShortcuts) merged.appShortcuts = validation.value;
    }

    const config = desktopConfigSchema.parse(merged);
    this.run("INSERT INTO app_settings VALUES ('desktop_config',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", JSON.stringify(config));
    return config;
  }

  scenes(): SceneConfig[] {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='scenes'");
    const defaults = new Map(DEFAULT_SCENES.map(scene => [scene.id, { ...scene }]));
    const scenes = new Map(defaults);
    if (row) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        return [...scenes.values()];
      }
      if (Array.isArray(parsed)) {
        for (const raw of parsed as Partial<SceneConfig>[]) {
          if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) continue;
          const builtin = defaults.get(raw.id);
          // 兼容旧版本自定义场景及用户编辑过的内置场景：仅合并用户覆盖项，不丢弃自定义设置。
          if (builtin && !raw.updatedAt) continue;
          const mergedLabel = typeof raw.label === 'string' && raw.label.trim() ? raw.label : builtin?.label ?? raw.id;
          const merged: SceneConfig = {
            id: raw.id,
            label: mergedLabel,
            shortLabel: typeof raw.shortLabel === 'string' && raw.shortLabel.trim()
              ? raw.shortLabel
              : builtin?.shortLabel ?? mergedLabel.slice(0, 6),
            description: typeof raw.description === 'string' ? raw.description : builtin?.description ?? '',
            toolsBadge: typeof raw.toolsBadge === 'string' ? raw.toolsBadge : builtin?.toolsBadge ?? '',
            instruction: typeof raw.instruction === 'string' && raw.instruction.trim() ? raw.instruction : builtin?.instruction ?? '',
            defaultRightTab: typeof raw.defaultRightTab === 'string' ? raw.defaultRightTab : builtin?.defaultRightTab ?? 'diff',
            isBuiltin: Boolean(builtin),
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
          };
          scenes.set(raw.id, merged);
        }
      }
    }
    return [...scenes.values()];
  }

  private saveScenes(scenes: SceneConfig[]) {
    const overrides = scenes.filter(scene => !scene.isBuiltin || scene.updatedAt);
    this.run("INSERT INTO app_settings VALUES ('scenes',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", JSON.stringify(overrides));
  }

  createScene(input: SceneCreateInput): SceneConfig {
    return this.transaction(() => {
      const scenes = this.scenes();
      const id = input.id ?? randomUUID();
      if (scenes.some(scene => scene.id === id)) throw new ApiError(40901, '场景标识已存在');
      const scene: SceneConfig = {
        id, label: input.label, shortLabel: input.shortLabel ?? input.label, description: input.description ?? '',
        toolsBadge: input.toolsBadge ?? '', instruction: input.instruction, defaultRightTab: input.defaultRightTab ?? 'diff',
        isBuiltin: false, updatedAt: now(),
      };
      this.saveScenes([...scenes, scene]);
      return scene;
    });
  }

  updateScene(id: string, patch: SceneUpdateInput): SceneConfig {
    return this.transaction(() => {
      const scenes = this.scenes();
      const index = scenes.findIndex(scene => scene.id === id);
      if (index < 0) throw new ApiError(40401, '场景不存在');
      const scene = { ...scenes[index], ...patch, updatedAt: now() };
      scenes[index] = scene;
      this.saveScenes(scenes);
      return scene;
    });
  }

  deleteScene(id: string) {
    this.transaction(() => {
      const scenes = this.scenes();
      const index = scenes.findIndex(scene => scene.id === id);
      if (index < 0) throw new ApiError(40401, '场景不存在');
      if (scenes[index].isBuiltin) throw new ApiError(40301, '内置场景不可删除');
      scenes.splice(index, 1);
      this.saveScenes(scenes);
    });
  }

  agentConfig(): AgentRuntimeConfig {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='agent_config'");
    return row ? agentConfigSchema.parse(JSON.parse(row.value)) : { ...DEFAULT_AGENT_CONFIG };
  }

  patchAgentConfig(patch: Partial<AgentRuntimeConfig>): AgentRuntimeConfig {
    const parsed = agentConfigPatchSchema.safeParse(patch);
    if (!parsed.success) throw new ApiError(40001, 'Agent 运行配置无效');
    return this.transaction(() => {
      const config = agentConfigSchema.parse({ ...this.agentConfig(), ...parsed.data });
      this.run("INSERT INTO app_settings VALUES ('agent_config',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", JSON.stringify(config));
      return config;
    });
  }

  togglePlugin(id: string, enabled: boolean) {
    if (!this.run("UPDATE plugins SET enabled=?,status=CASE WHEN last_error IS NOT NULL THEN 'error' ELSE ? END,updated_at=? WHERE id=?",
      Number(enabled), enabled ? 'ready' : 'disabled', now(), id).changes) {
      throw new ApiError(40401, '插件不存在');
    }
    return this.extensions().plugins.find(plugin => plugin.id === id);
  }

  saveSkill(input: Input<'skill'>) {
    const id = input.id ?? randomUUID();
    if (input.id) {
      const skill = this.get<SkillRow>('SELECT ' + skillColumns + ' FROM skills WHERE id=?', id);
      if (!skill) throw new ApiError(40401, '技能不存在');
      if (skill.source !== 'local') throw new ApiError(40301, '只能编辑自定义技能');
      this.run('UPDATE skills SET scene=?,name=?,content_md=? WHERE id=?', input.scene, input.name, input.contentMd, id);
    } else {
      this.run("INSERT INTO skills(id,source,scene,name,content_md,enabled) VALUES (?,'local',?,?,?,1)", id, input.scene, input.name, input.contentMd);
    }
    return this.skill(id);
  }

  private skill(id: string) {
    const row = this.get<SkillRow>('SELECT ' + skillColumns + ' FROM skills WHERE id=?', id);
    if (!row) throw new ApiError(40401, '技能不存在');
    return skillValue(row);
  }

  setSkillEnabled(id: string, enabled?: boolean, scene?: Scene, always?: boolean) {
    this.run('UPDATE skills SET enabled=coalesce(?,enabled), scene=coalesce(?,scene), always_load=coalesce(?,always_load) WHERE id=?',
      enabled === undefined ? null : Number(enabled), scene ?? null, always === undefined ? null : Number(always), id);
    return this.skill(id);
  }

  upsertDiscoveredSkills(discovered: DiscoveredSkill[]): ScanSkillsResult {
    return this.transaction(() => {
      let added = 0;
      let updated = 0;
      const timestamp = now();
      const insert = this.db.prepare(`INSERT OR IGNORE INTO skills
        (id,source,scene,name,description,install_path,content_md,enabled,scanned_at) VALUES (?,?,?,?,?,?,?,0,?)`);
      const update = this.db.prepare('UPDATE skills SET source=?, name=?, description=?, content_md=?, install_path=?, scanned_at=? WHERE id=?');
      const skills = discovered.map(({ id, source, scene, name, description, installPath, contentMd }) => {
        if (insert.run(id, source, scene, name, description, installPath, contentMd, timestamp).changes) added++;
        else {
          const before = this.skill(id);
          update.run(source, name, description, contentMd, installPath, timestamp, id);
          if (before.source !== source || before.name !== name || before.description !== description ||
              before.contentMd !== contentMd || before.installPath !== installPath) updated++;
        }
        return this.skill(id);
      });
      return { added, updated, skills };
    });
  }

  mcpServers() {
    return this.all<McpRow>('SELECT ' + mcpColumns + ' FROM mcp_servers ORDER BY rowid').map(mcpValue);
  }

  enabledMcpServers() {
    return this.all<McpRow>('SELECT ' + mcpColumns + `
      FROM mcp_servers WHERE enabled=1 AND (plugin_id IS NULL OR plugin_id IN
        (SELECT id FROM plugins WHERE enabled=1 AND status='ready')) ORDER BY rowid`).map(mcpValue);
  }

  saveMcpTemplate(id: string, pluginId: string | null, input: Input<'mcp'>, host: HostBridge) {
    const row = this.get<McpRow>('SELECT ' + mcpColumns + ' FROM mcp_servers WHERE id=?', id);
    const old = row && mcpValue(row);
    const connection: McpConnection = input.transport === 'stdio'
      ? { command: input.command, args: input.args, env: input.env }
      : { url: input.url, headers: input.headers };
    const riskLevel = input.riskLevel ?? 'L3';
    if (old?.name === input.name && old.transport === input.transport && old.riskLevel === riskLevel &&
        JSON.stringify(this.mcpConnection(old, host)) === JSON.stringify(connection)) return false;
    const config: McpConfig = { connectionCipher: host.encrypt(JSON.stringify(connection)), riskLevel, tools: [] };
    // 新增或改动的外部模板须由用户在 MCP 设置中启用。
    this.run(`INSERT INTO mcp_servers(id,plugin_id,name,transport,config_json,enabled,status,updated_at)
      VALUES (?,?,?,?,?,0,'idle',?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,transport=excluded.transport,config_json=excluded.config_json,
        enabled=0,status='idle',last_error=NULL,updated_at=excluded.updated_at`,
    id, pluginId, input.name, input.transport, JSON.stringify(config), now());
    return true;
  }

  mcpServer(id: string) {
    const row = this.get<McpRow>('SELECT ' + mcpColumns + ' FROM mcp_servers WHERE id=?', id);
    if (!row) throw new ApiError(40401, 'MCP 服务不存在');
    return mcpValue(row);
  }

  mcpConnection(server: McpServer, host: HostBridge): McpConnection {
    return server.connectionCipher ? JSON.parse(host.decrypt(server.connectionCipher)) as McpConnection : {};
  }

  initializeMcp(host: HostBridge) {
    this.transaction(() => {
      const rows = this.all<McpRow>('SELECT ' + mcpColumns + ' FROM mcp_servers');
      for (const row of rows) {
        const config = JSON.parse(row.configJson) as Partial<McpConfig & McpConnection> | null;
        if (config?.connectionCipher) continue;
        const parsed = schemas.mcp.safeParse({ ...config, name: row.name, transport: row.transport });
        if (!parsed.success) continue;
        const { command, args, env, url, headers, riskLevel = 'L3' } = parsed.data;
        const connectionCipher = host.encrypt(JSON.stringify({ command, args, env, url, headers }));
        this.run("UPDATE mcp_servers SET config_json=?, status='idle', last_error=NULL, updated_at=? WHERE id=?",
          JSON.stringify({ connectionCipher, riskLevel, tools: [] }), now(), row.id);
      }
      this.run("UPDATE mcp_servers SET status='idle' WHERE status='connected'");
    });
  }

  saveMcpServer(input: Input<'mcp'>, host: HostBridge) {
    if (input.id === 'builtin-idea') throw new ApiError(40301, '内置 IDEA 服务请通过专用开关管理');
    return this.transaction(() => {
      return this.writeMcpServer(input, host, input.id ? this.mcpServer(input.id) : undefined);
    });
  }

  /** 仅供 CreaOne 内置集成在用户首次启用时创建固定 ID 的记录。 */
  ensureBuiltinMcpServer(input: Input<'mcp'>, host: HostBridge) {
    if (input.id !== 'builtin-idea') throw new ApiError(40301, '内置服务标识无效');
    const id = input.id;
    return this.transaction(() => {
      let old: McpServer | undefined;
      try { old = this.mcpServer(id); }
      catch (error) { if (!(error instanceof ApiError) || error.code !== 40401) throw error; }
      return this.writeMcpServer(input, host, old, 'builtin-idea');
    });
  }

  private writeMcpServer(input: Input<'mcp'>, host: HostBridge, old: McpServer | undefined, preferredId?: string) {
    const previous = old?.transport === input.transport ? this.mcpConnection(old, host) : {};
    let url = input.url;
    if (url && previous.url) {
      const previousUrl = new URL(previous.url);
      const hasPrivateQuery = Boolean(previousUrl.search);
      previousUrl.search = '';
      if (hasPrivateQuery && previousUrl.href === new URL(url).href) url = previous.url;
    }
    const connection: McpConnection = input.transport === 'stdio'
      ? { command: input.command, args: input.args ?? previous.args, env: input.env ?? previous.env }
      : { url, headers: input.headers ?? previous.headers };
    const id = old?.id ?? preferredId ?? randomUUID();
    const config: McpConfig = { connectionCipher: host.encrypt(JSON.stringify(connection)), riskLevel: input.riskLevel ?? old?.riskLevel ?? 'L3', tools: [] };
    this.run(`INSERT INTO mcp_servers(id,name,transport,config_json,enabled,status,updated_at) VALUES (?,?,?,?,?,'idle',?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,transport=excluded.transport,config_json=excluded.config_json,
      enabled=excluded.enabled,status='idle',last_error=NULL,updated_at=excluded.updated_at`,
    id, input.name, input.transport, JSON.stringify(config), Number(input.enabled ?? old?.enabled ?? true), now());
    return this.mcpServer(id);
  }

  toggleMcpServer(id: string, enabled: boolean) {
    this.mcpServer(id);
    this.run("UPDATE mcp_servers SET enabled=?,status='idle',last_error=NULL,updated_at=? WHERE id=?", Number(enabled), now(), id);
    return this.mcpServer(id);
  }

  deleteMcpServer(id: string) {
    if (id === 'builtin-idea') throw new ApiError(40301, '内置 IDEA 服务不可删除，可以关闭');
    if (!this.run('DELETE FROM mcp_servers WHERE id=?', id).changes) throw new ApiError(40401, 'MCP 服务不存在');
  }

  updateMcpDiscovery(id: string, status: McpServer['status'], tools: McpServer['tools'], lastError: string | null) {
    const current = this.mcpServer(id);
    const { connectionCipher, riskLevel } = current;
    const lastSuccessAt = status === 'connected' ? now() : current.lastSuccessAt;
    if (status !== 'connected') tools = current.tools;
    this.run('UPDATE mcp_servers SET config_json=?,status=?,last_error=?,updated_at=? WHERE id=?',
      JSON.stringify({ connectionCipher, riskLevel, tools, lastSuccessAt }), status, lastError, now(), id);
  }

  memories(workspaceId?: string) {
    // 常驻记忆排在最前，其余按最近更新排序。
    return this.all<MemoryRow>('SELECT ' + memoryColumns +
      ' FROM memories WHERE scope=\'user\' OR workspace_id=? ORDER BY pinned DESC,updated_at DESC,rowid DESC', workspaceId ?? null)
      .map(memoryValue);
  }

  createMemory(input: Input<'memory'>) {
    const workspaceId = input.scope === 'project' ? input.workspaceId : null;
    if (input.scope === 'project' && !workspaceId) throw new ApiError(40001, '项目记忆需要工作空间');
    if (workspaceId) this.workspace(workspaceId);
    const id = randomUUID();
    this.run('INSERT INTO memories(id,scope,workspace_id,title,content,enabled,pinned,updated_at) VALUES (?,?,?,?,?,1,?,?)',
      id, input.scope, workspaceId ?? null, input.title, input.content, Number(input.pinned ?? false), now());
    return this.memory(id);
  }

  updateMemory(id: string, patch: MemoryPatch): Memory {
    const current = this.memory(id);
    const next = { ...current, ...patch };
    this.run('UPDATE memories SET title=?,content=?,enabled=?,pinned=?,updated_at=? WHERE id=?',
      next.title, next.content, Number(next.enabled), Number(next.pinned), now(), id);
    return this.memory(id);
  }

  private memory(id: string): Memory {
    const row = this.get<MemoryRow>('SELECT ' + memoryColumns + ' FROM memories WHERE id=?', id);
    if (!row) throw new ApiError(40401, '记忆不存在');
    return memoryValue(row);
  }

  deleteMemory(id: string) {
    if (!this.run('DELETE FROM memories WHERE id=?', id).changes) throw new ApiError(40401, '记忆不存在');
  }

  private utilityPruneLastAt = 0;
  private utilityWritesSincePrune = 0;

  /**
   * 清理过期或超出上限的辅助小模型用量记录。
   * 默认保留 30 天、最多保留 5,000 条。
   */
  pruneUtilityUsageLogs(options: { retentionDays?: number; maxRows?: number; nowMs?: number } = {}): number {
    const retentionDays = Math.max(1, Math.floor(options.retentionDays ?? 30));
    const maxRows = Math.max(1, Math.floor(options.maxRows ?? 5_000));
    const nowMs = options.nowMs ?? Date.now();
    const cutoffIso = new Date(nowMs - retentionDays * 86_400_000).toISOString();

    const deletedExpired = this.run('DELETE FROM utility_usage_logs WHERE created_at < ?', cutoffIso).changes;
    const deletedOverflow = this.run(
      `DELETE FROM utility_usage_logs
       WHERE id IN (
         SELECT id FROM utility_usage_logs
         ORDER BY created_at DESC, rowid DESC
         LIMIT -1 OFFSET ?
       )`,
      maxRows,
    ).changes;

    this.utilityPruneLastAt = nowMs;
    this.utilityWritesSincePrune = 0;
    return Number(deletedExpired) + Number(deletedOverflow);
  }

  /**
   * 写入一条辅助小模型用量记录（独立于 task_usage / events / sessionStats）。
   * 仅在真实发出上游模型请求后调用；绝不存储草稿原文、上下文历史或模型密钥。
   */
  recordUtilityUsage(entry: Omit<UtilityUsageLogEntry, 'id' | 'createdAt'>): UtilityUsageLogEntry {
    const id = randomUUID();
    const createdAt = now();
    const safeInt = (value: number | null | undefined): number | null =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
    const latencyMs = Math.max(0, Math.round(Number.isFinite(entry.latencyMs) ? entry.latencyMs : 0));
    const record: UtilityUsageLogEntry = {
      id,
      kind: entry.kind,
      sessionId: entry.sessionId ?? null,
      workspaceId: entry.workspaceId ?? null,
      providerId: entry.providerId,
      modelId: entry.modelId,
      route: entry.route,
      status: entry.status,
      inputTokens: safeInt(entry.inputTokens),
      outputTokens: safeInt(entry.outputTokens),
      cachedInputTokens: safeInt(entry.cachedInputTokens),
      firstTokenMs: safeInt(entry.firstTokenMs),
      latencyMs,
      createdAt,
    };
    this.run(
      `INSERT INTO utility_usage_logs (
        id, kind, session_id, workspace_id, provider_id, model_id, route, status,
        input_tokens, output_tokens, cached_input_tokens, first_token_ms, latency_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.kind,
      record.sessionId,
      record.workspaceId,
      record.providerId,
      record.modelId,
      record.route,
      record.status,
      record.inputTokens,
      record.outputTokens,
      record.cachedInputTokens,
      record.firstTokenMs,
      record.latencyMs,
      record.createdAt,
    );
    this.utilityWritesSincePrune += 1;
    const nowMs = Date.now();
    if (this.utilityWritesSincePrune >= 50 || nowMs - this.utilityPruneLastAt >= 3_600_000) {
      try {
        this.pruneUtilityUsageLogs({ nowMs });
      } catch {
        // 后台节流清理失败不阻断当前记录返回
      }
    }
    return record;
  }

  /** 统计指定会话中由 CreaOne 自身发起的辅助模型请求次数（仅返回脱敏计数，不含正文）。 */
  countUtilityUsageBySession(sessionId: string): { total: number; byKind: Record<string, number> } {
    const rows = this.all<{ kind: string; count: number }>(
      `SELECT kind, COUNT(*) AS count FROM utility_usage_logs WHERE session_id = ? GROUP BY kind`,
      sessionId,
    );
    const byKind: Record<string, number> = {};
    let total = 0;
    for (const row of rows) {
      const count = Number(row.count) || 0;
      byKind[row.kind] = count;
      total += count;
    }
    return { total, byKind };
  }

  /** 查询辅助小模型用量聚合与最近 N 条明细（默认 50，上限 200），明确区分未知与部分用量。 */
  utilityUsageSummary(options: { kind?: string; limit?: number } = {}): UtilityUsageSummary {
    const kindFilter = typeof options.kind === 'string' && options.kind.trim() ? options.kind.trim() : null;
    const rawLimit = Number(options.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;
    const whereSql = kindFilter ? 'WHERE kind = ?' : '';
    const params: SQLInputValue[] = kindFilter ? [kindFilter] : [];

    const agg = this.get<{
      totalCount: number;
      totalInputTokens: number;
      totalOutputTokens: number;
      totalCachedInputTokens: number;
      unknownUsageCount: number;
      partialUsageCount: number;
      avgLatencyMs: number;
    }>(
      `SELECT
        COUNT(*) AS totalCount,
        COALESCE(SUM(input_tokens), 0) AS totalInputTokens,
        COALESCE(SUM(output_tokens), 0) AS totalOutputTokens,
        COALESCE(SUM(cached_input_tokens), 0) AS totalCachedInputTokens,
        COALESCE(SUM(CASE WHEN input_tokens IS NULL AND output_tokens IS NULL THEN 1 ELSE 0 END), 0) AS unknownUsageCount,
        COALESCE(SUM(CASE WHEN (input_tokens IS NULL) != (output_tokens IS NULL) THEN 1 ELSE 0 END), 0) AS partialUsageCount,
        COALESCE(AVG(latency_ms), 0) AS avgLatencyMs
       FROM utility_usage_logs ${whereSql}`,
      ...params,
    );

    const statusRows = this.all<{ status: UtilityUsageStatus; count: number }>(
      `SELECT status, COUNT(*) AS count FROM utility_usage_logs ${whereSql} GROUP BY status`,
      ...params,
    );
    const byStatus: Partial<Record<UtilityUsageStatus, number>> = {};
    for (const row of statusRows) {
      byStatus[row.status] = Number(row.count);
    }

    const recent = this.all<{
      id: string;
      kind: string;
      sessionId: string | null;
      workspaceId: string | null;
      providerId: string;
      modelId: string;
      route: string;
      status: UtilityUsageStatus;
      inputTokens: number | null;
      outputTokens: number | null;
      cachedInputTokens: number | null;
      firstTokenMs: number | null;
      latencyMs: number;
      createdAt: string;
    }>(
      `SELECT
        id, kind, session_id AS sessionId, workspace_id AS workspaceId,
        provider_id AS providerId, model_id AS modelId, route, status,
        input_tokens AS inputTokens, output_tokens AS outputTokens,
        cached_input_tokens AS cachedInputTokens, first_token_ms AS firstTokenMs,
        latency_ms AS latencyMs, created_at AS createdAt
       FROM utility_usage_logs ${whereSql}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
      ...params,
      limit,
    );

    return {
      kind: kindFilter,
      totalCount: Number(agg?.totalCount ?? 0),
      byStatus,
      totalInputTokens: Number(agg?.totalInputTokens ?? 0),
      totalOutputTokens: Number(agg?.totalOutputTokens ?? 0),
      totalCachedInputTokens: Number(agg?.totalCachedInputTokens ?? 0),
      unknownUsageCount: Number(agg?.unknownUsageCount ?? 0),
      partialUsageCount: Number(agg?.partialUsageCount ?? 0),
      avgLatencyMs: Math.round(Number(agg?.avgLatencyMs ?? 0)),
      lastLatencyMs: recent.length > 0 ? recent[0].latencyMs : null,
      recent,
    };
  }

  /** R01：在删除事务内登记待清理工作树/检查点/空会话目录记录。 */
  enqueuePendingWorktreeCleanup(input: {
    sessionId: string;
    kind: PendingWorktreeCleanupRecord['kind'];
    repoRoot?: string | null;
    worktreePath?: string | null;
    worktreeBranch?: string | null;
    expectedRepoId?: string | null;
    expectedWorktreeId?: string | null;
    expectedDetached?: boolean;
    strictDirectoryOwnership?: boolean;
    requireRepoWhenAbsent?: boolean;
    runId?: string | null;
  }): string {
    const id = `pwc-${randomUUID()}`;
    const ts = now();
    this.run(
      `INSERT INTO pending_worktree_cleanups(
        id, session_id, kind, repo_root, worktree_path, worktree_branch,
        expected_repo_id, expected_worktree_id, expected_detached,
        strict_directory_ownership, require_repo_when_absent, run_id,
        last_error, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
      id,
      input.sessionId,
      input.kind,
      input.repoRoot ?? null,
      input.worktreePath ?? null,
      input.worktreeBranch ?? null,
      input.expectedRepoId ?? null,
      input.expectedWorktreeId ?? null,
      input.expectedDetached ? 1 : 0,
      input.strictDirectoryOwnership ? 1 : 0,
      input.requireRepoWhenAbsent ? 1 : 0,
      input.runId ?? null,
      ts,
      ts,
    );
    return id;
  }

  /** R01：列出待处理（或指定 ID 集合）的持久化清理记录。 */
  listPendingWorktreeCleanups(ids?: string[]): PendingWorktreeCleanupRecord[] {
    type Row = {
      id: string;
      sessionId: string;
      kind: PendingWorktreeCleanupRecord['kind'];
      repoRoot: string | null;
      worktreePath: string | null;
      worktreeBranch: string | null;
      expectedRepoId: string | null;
      expectedWorktreeId: string | null;
      expectedDetached: number;
      strictDirectoryOwnership: number;
      requireRepoWhenAbsent: number;
      runId: string | null;
      lastError: string | null;
      attempts: number;
      createdAt: string;
      updatedAt: string;
    };
    const cols = `id, session_id AS sessionId, kind, repo_root AS repoRoot,
      worktree_path AS worktreePath, worktree_branch AS worktreeBranch,
      expected_repo_id AS expectedRepoId, expected_worktree_id AS expectedWorktreeId,
      expected_detached AS expectedDetached, strict_directory_ownership AS strictDirectoryOwnership,
      require_repo_when_absent AS requireRepoWhenAbsent, run_id AS runId,
      last_error AS lastError, attempts, created_at AS createdAt, updated_at AS updatedAt`;
    if (ids && ids.length === 0) return [];
    const rows = ids
      ? this.all<Row>(
          `SELECT ${cols} FROM pending_worktree_cleanups
           WHERE id IN (${ids.map(() => '?').join(',')})
           ORDER BY created_at ASC, rowid ASC`,
          ...ids,
        )
      : this.all<Row>(
          `SELECT ${cols} FROM pending_worktree_cleanups ORDER BY created_at ASC, rowid ASC`,
        );
    return rows.map(row => ({
      ...row,
      expectedDetached: row.expectedDetached === 1,
      strictDirectoryOwnership: row.strictDirectoryOwnership === 1,
      requireRepoWhenAbsent: row.requireRepoWhenAbsent === 1,
    }));
  }

  /** R01：删除已彻底清理完成的持久化清理记录。 */
  deletePendingWorktreeCleanup(id: string): void {
    this.run('DELETE FROM pending_worktree_cleanups WHERE id=?', id);
  }

  /** R01：记录清理失败原因并累加尝试次数，保留记录供解锁或重启后续做。 */
  recordPendingWorktreeCleanupError(id: string, message: string): void {
    this.run(
      'UPDATE pending_worktree_cleanups SET last_error=?, attempts=attempts+1, updated_at=? WHERE id=?',
      message,
      now(),
      id,
    );
  }

  /** R01：判断指定会话是否仍有指定类型的未完成清理记录。 */
  hasPendingWorktreeCleanupItems(sessionId: string, kinds: PendingWorktreeCleanupRecord['kind'][]): boolean {
    if (kinds.length === 0) return false;
    const row = this.get<{ found: number }>(
      `SELECT 1 AS found FROM pending_worktree_cleanups
       WHERE session_id=? AND kind IN (${kinds.map(() => '?').join(',')})
       LIMIT 1`,
      sessionId,
      ...kinds,
    );
    return Boolean(row);
  }
}
