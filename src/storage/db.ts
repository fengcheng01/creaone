import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import {
  agentConfigPatchSchema, agentConfigSchema, DEFAULT_AGENT_CONFIG, DEFAULT_CONTEXT_WINDOW, DEFAULT_SCENES, DEFAULT_TITLE, DEFAULT_UPDATE_CONFIG,
  PERSONAL_WORKSPACE_ID, schemas, updateConfigSchema,
} from '../shared/contract.ts';
import type {
  AgentRuntimeConfig, DiscoveredSkill, HistoryEvent, HostBridge, Input, McpConnection, McpServer, Memory, ModelProvider,
  Plugin, Role, SaveWorkspaceProjectActionsInput, Scene, SceneConfig, SceneCreateInput, SceneUpdateInput, Session, SessionStats,
  Skill, TeamBundleConfig, UpdateConfig, Workspace, WorkspaceProjectActionsConfig,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { canonicalDirectory } from '../platform/paths.ts';
import { migrate } from './schema.ts';

const now = () => new Date().toISOString();
const workspaceColumns = 'id, name, kind, root_path AS rootPath, last_opened_at AS lastOpenedAt';
const sessionColumns = 's.id, s.workspace_id AS workspaceId, w.name AS workspaceName, w.kind AS workspaceKind, s.scene, s.title, ' +
  's.permission_mode AS permissionMode, s.updated_at AS updatedAt, s.summary_text AS summaryText, ' +
  's.compacted_before_seq AS compactedBeforeSeq, s.stats_json AS statsJson';
const sessionJoin = ' FROM sessions s JOIN workspaces w ON s.workspace_id=w.id';
const memoryColumns = 'id, scope, workspace_id AS workspaceId, title, content, updated_at AS updatedAt';
const skillColumns = 'id, plugin_id AS pluginId, source, scene, name, description, install_path AS installPath, content_md AS contentMd, enabled';
const pluginColumns = 'id, name, version, source, description, enabled, status, last_error AS lastError';
const providerColumns = 'id, name, api_type AS apiType, base_url AS baseUrl, models_json AS modelsJson, key_cipher AS keyCipher, is_default AS isDefault, is_utility AS isUtility';
const mcpColumns = 'id, name, transport, config_json AS configJson, enabled, status, last_error AS lastError, updated_at AS updatedAt';

type ProviderRow = Omit<ModelProvider, 'models' | 'isDefault' | 'isUtility'> & {
  modelsJson: string; isDefault: number; isUtility: number;
};
type PluginRow = Omit<Plugin, 'enabled'> & { enabled: number };
type SkillRow = Omit<Skill, 'enabled'> & { enabled: number };
type ProjectActionsRow = Omit<WorkspaceProjectActionsConfig, 'trusted'> & { trusted: number };
type McpConfig = Pick<McpServer, 'connectionCipher' | 'riskLevel' | 'tools'>;
type McpRow = Omit<McpServer, keyof McpConfig | 'enabled'> & { configJson: string; enabled: number };
type EventRow = Omit<HistoryEvent, 'payload'> & { payloadJson: string };
type SessionRow = Omit<Session, 'stats'> & { statsJson: string };
export type LoadedPlugin = Pick<Plugin, 'id' | 'name' | 'version' | 'source' | 'description' | 'lastError'> & {
  installPath: string | null;
  installedFromZip?: boolean;
};
export type LoadedSkill = Omit<Skill, 'enabled'>;

function sessionValue({ statsJson, ...row }: SessionRow): Session {
  const stats: SessionStats = {
    rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
    lastContextTokens: 0, contextWindow: DEFAULT_CONTEXT_WINDOW, tokensPerSec: 0, cacheHitRate: 0,
  };
  const saved = JSON.parse(statsJson) as Partial<SessionStats> | null;
  for (const key of Object.keys(stats) as (keyof SessionStats)[]) {
    const value = saved?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) stats[key] = value;
  }
  return { ...row, stats };
}

function skillValue({ enabled, ...row }: SkillRow): Skill {
  return { ...row, enabled: Boolean(enabled) };
}

function mcpValue({ configJson, enabled, ...row }: McpRow): McpServer {
  const config = JSON.parse(configJson) as Partial<McpConfig>;
  return { ...row, enabled: Boolean(enabled), connectionCipher: config.connectionCipher,
    riskLevel: config.riskLevel ?? 'L3', tools: config.tools ?? [] };
}

export class Store {
  readonly db: DatabaseSync;

  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(home, 'creaone.sqlite'));
    try {
      migrate(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }

  get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined;
  }

  run(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).run(...values);
  }

  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) {
      const point = 'nested_' + randomUUID().replaceAll('-', '');
      this.db.exec('SAVEPOINT ' + point);
      try {
        const value = work();
        this.db.exec('RELEASE ' + point);
        return value;
      } catch (error) {
        this.db.exec('ROLLBACK TO ' + point);
        this.db.exec('RELEASE ' + point);
        throw error;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  workspaces() {
    return this.all<Workspace>('SELECT ' + workspaceColumns + ' FROM workspaces ORDER BY last_opened_at DESC, id');
  }

  workspace(id: string) {
    const row = this.get<Workspace>('SELECT ' + workspaceColumns + ' FROM workspaces WHERE id=?', id);
    if (!row) throw new ApiError(40401, '工作空间不存在');
    return row;
  }

  createWorkspace(input: Input<'workspace'>) {
    const root = input.kind === 'coding' ? canonicalDirectory(input.rootPath ?? '') : null;
    const id = randomUUID();
    this.run('INSERT INTO workspaces VALUES (?,?,?,?,?)', id, input.name, input.kind, root, now());
    return this.workspace(id);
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

  sessions(workspaceId?: string, query?: string) {
    const filters: string[] = [];
    const parameters: string[] = [];
    if (workspaceId) {
      filters.push('s.workspace_id=?');
      parameters.push(workspaceId);
    }
    const terms = query?.trim().split(/\s+/u).filter(Boolean) ?? [];
    if (terms.length) {
      // 三元索引支持无空格中文检索。短词在同一索引上按字面匹配。
      const words = terms.map(term => {
        parameters.push([...term].length >= 3 ? '"' + term.replaceAll('"', '""') + '"' : term);
        return [...term].length >= 3
          ? 's.id IN (SELECT session_id FROM events_fts WHERE events_fts MATCH ?)'
          : 's.id IN (SELECT session_id FROM events_fts WHERE instr(lower(content), lower(?)) > 0)';
      });
      filters.push(...words);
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
      this.run('INSERT INTO sessions(id,workspace_id,scene,permission_mode,title,title_auto,updated_at) VALUES (?,?,?,?,?,?,?)',
        id, workspace.id, input.scene ?? (workspace.kind === 'coding' ? 'coding' : 'office'),
        input.permissionMode ?? this.agentConfig().defaultPermissionMode, input.title ?? DEFAULT_TITLE, Number(!input.title), timestamp);
      this.run('UPDATE workspaces SET last_opened_at=? WHERE id=?', timestamp, workspace.id);
    });
    return this.session(id);
  }

  updateSession(id: string, update: Input<'sessionUpdate'>) {
    this.session(id);
    this.run('UPDATE sessions SET scene=coalesce(?,scene), permission_mode=coalesce(?,permission_mode), title=coalesce(?,title), ' +
      'title_auto=CASE WHEN ? IS NULL THEN title_auto ELSE 0 END, updated_at=? WHERE id=?',
      update.scene ?? null, update.permissionMode ?? null, update.title ?? null, update.title ?? null, now(), id);
    return this.session(id);
  }

  assignTitle(id: string, title: string): boolean {
    return Boolean(this.run('UPDATE sessions SET title=?, title_auto=0 WHERE id=? AND title_auto=1', title, id).changes);
  }

  updateSessionStats(id: string, stats: SessionStats) {
    this.run('UPDATE sessions SET stats_json=? WHERE id=?', JSON.stringify(stats), id);
  }

  saveSessionCompaction(id: string, summaryText: string, compactedBeforeSeq: number, stats: SessionStats) {
    this.run('UPDATE sessions SET summary_text=?, compacted_before_seq=?, stats_json=? WHERE id=?',
      summaryText, compactedBeforeSeq, JSON.stringify(stats), id);
  }

  latestEventSeq(id: string) {
    return this.get<{ seq: number }>('SELECT coalesce(max(seq),0) AS seq FROM events WHERE session_id=?', id)!.seq;
  }

  deleteSession(id: string) {
    this.session(id);
    this.run('DELETE FROM sessions WHERE id=?', id);
  }

  events(id: string) {
    this.session(id);
    return this.all<EventRow>('SELECT id,session_id AS sessionId,seq,role,type,payload_json AS payloadJson,created_at AS createdAt FROM events WHERE session_id=? ORDER BY seq', id)
      .map(({ payloadJson, ...row }) => ({ ...row, payload: JSON.parse(payloadJson) as HistoryEvent['payload'] }));
  }

  append(id: string, role: Role, type: string, payload: object) {
    const timestamp = now();
    this.run('INSERT INTO events SELECT ?,?,coalesce(max(seq),0)+1,?,?,?,? FROM events WHERE session_id=?',
      randomUUID(), id, role, type, JSON.stringify(payload), timestamp, id);
    this.run('UPDATE sessions SET updated_at=? WHERE id=?', timestamp, id);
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

  private providerValue({ modelsJson, isDefault, isUtility, ...row }: ProviderRow): ModelProvider {
    return { ...row, models: JSON.parse(modelsJson) as string[], isDefault: Boolean(isDefault), isUtility: Boolean(isUtility) };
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
      if (isDefault) this.run('UPDATE model_providers SET is_default=0 WHERE is_default=1');
      if (isUtility) this.run('UPDATE model_providers SET is_utility=0 WHERE is_utility=1');
      this.run('INSERT INTO model_providers VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, api_type=excluded.api_type, base_url=excluded.base_url, key_cipher=excluded.key_cipher, models_json=excluded.models_json, is_default=excluded.is_default, is_utility=excluded.is_utility',
        id, input.name, input.apiType, input.baseUrl, key, JSON.stringify([...new Set(input.models)]), Number(isDefault), Number(isUtility));
    });
    return this.provider(id);
  }

  deleteProvider(id: string) {
    if (!this.run('DELETE FROM model_providers WHERE id=?', id).changes) throw new ApiError(40401, '模型供应商不存在');
  }

  extensions() {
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
    const saved = this.run(`INSERT INTO skills(id,plugin_id,source,scene,name,description,install_path,content_md,enabled,scanned_at)
      VALUES (?,?,?,?,?,?,?,?,1,?)
      ON CONFLICT(id) DO UPDATE SET plugin_id=excluded.plugin_id,scene=excluded.scene,name=excluded.name,
        description=excluded.description,install_path=excluded.install_path,content_md=excluded.content_md,scanned_at=excluded.scanned_at
      WHERE skills.source=excluded.source AND (skills.plugin_id IS NOT excluded.plugin_id OR skills.scene IS NOT excluded.scene
        OR skills.name IS NOT excluded.name OR skills.description IS NOT excluded.description
        OR skills.install_path IS NOT excluded.install_path OR skills.content_md IS NOT excluded.content_md)`,
    id, pluginId, source, scene, name, description, installPath, contentMd, now());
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

  scenes(): SceneConfig[] {
    const row = this.get<{ value: string }>("SELECT value_json AS value FROM app_settings WHERE key='scenes'");
    const scenes = new Map(DEFAULT_SCENES.map(scene => [scene.id, { ...scene }]));
    if (row) {
      for (const scene of JSON.parse(row.value) as SceneConfig[]) scenes.set(scene.id, scene);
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

  setSkillEnabled(id: string, enabled?: boolean, scene?: Scene) {
    this.run('UPDATE skills SET enabled=coalesce(?,enabled), scene=coalesce(?,scene) WHERE id=?',
      enabled === undefined ? null : Number(enabled), scene ?? null, id);
    return this.skill(id);
  }

  upsertDiscoveredSkills(discovered: DiscoveredSkill[]) {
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
    return this.transaction(() => {
      const old = input.id ? this.mcpServer(input.id) : undefined;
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
      const id = old?.id ?? randomUUID();
      const config: McpConfig = { connectionCipher: host.encrypt(JSON.stringify(connection)), riskLevel: input.riskLevel ?? old?.riskLevel ?? 'L3', tools: [] };
      this.run(`INSERT INTO mcp_servers(id,name,transport,config_json,enabled,status,updated_at) VALUES (?,?,?,?,?,'idle',?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,transport=excluded.transport,config_json=excluded.config_json,
        enabled=excluded.enabled,status='idle',last_error=NULL,updated_at=excluded.updated_at`,
      id, input.name, input.transport, JSON.stringify(config), Number(input.enabled ?? old?.enabled ?? true), now());
      return this.mcpServer(id);
    });
  }

  toggleMcpServer(id: string, enabled: boolean) {
    this.mcpServer(id);
    this.run("UPDATE mcp_servers SET enabled=?,status='idle',last_error=NULL,updated_at=? WHERE id=?", Number(enabled), now(), id);
    return this.mcpServer(id);
  }

  deleteMcpServer(id: string) {
    if (!this.run('DELETE FROM mcp_servers WHERE id=?', id).changes) throw new ApiError(40401, 'MCP 服务不存在');
  }

  updateMcpDiscovery(id: string, status: McpServer['status'], tools: McpServer['tools'], lastError: string | null) {
    const { connectionCipher, riskLevel } = this.mcpServer(id);
    this.run('UPDATE mcp_servers SET config_json=?,status=?,last_error=?,updated_at=? WHERE id=?',
      JSON.stringify({ connectionCipher, riskLevel, tools }), status, lastError, now(), id);
  }

  memories(workspaceId?: string) {
    return this.all<Memory>('SELECT ' + memoryColumns +
      ' FROM memories WHERE scope=\'user\' OR workspace_id=? ORDER BY updated_at DESC,rowid DESC', workspaceId ?? null);
  }

  createMemory(input: Input<'memory'>) {
    const workspaceId = input.scope === 'project' ? input.workspaceId : null;
    if (input.scope === 'project' && !workspaceId) throw new ApiError(40001, '项目记忆需要工作空间');
    if (workspaceId) this.workspace(workspaceId);
    const id = randomUUID();
    this.run('INSERT INTO memories VALUES (?,?,?,?,?,?)', id, input.scope, workspaceId ?? null, input.title, input.content, now());
    return this.get<Memory>('SELECT ' + memoryColumns + ' FROM memories WHERE id=?', id);
  }

  deleteMemory(id: string) {
    if (!this.run('DELETE FROM memories WHERE id=?', id).changes) throw new ApiError(40401, '记忆不存在');
  }
}
