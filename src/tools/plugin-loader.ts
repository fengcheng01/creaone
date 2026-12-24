import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import JSZip from 'jszip';
import type { z } from 'zod';
import { fileInfo, isPortablePathSegment, workspacePath } from '../platform/paths.ts';
import { pluginManifestSchema, schemas, teamBundleBytesLimit, teamBundleSchema, zipBytesLimit } from '../shared/contract.ts';
import type { HostBridge, Input, TeamBundleSyncResult } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { LoadedPlugin, LoadedSkill, Store } from '../storage/db.ts';
import { readFileState } from '../storage/snapshots.ts';

type Source = 'builtin' | 'local' | 'team';
type Manifest = z.infer<typeof pluginManifestSchema>;
type Template = { id: string; config: Input<'mcp'> };
type LoadedManifest = { plugin: LoadedPlugin; skills: LoadedSkill[]; templates: Template[] };
type ZipEntry = { size: number; crc: number };

const manifestName = 'plugin.json';
const maxManifestBytes = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const badZip = () => new ApiError(40001, '插件压缩包格式无效或不受支持');
const badPath = () => new ApiError(40301, '插件包包含越界路径或不安全的文件名');
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const pluginPrefix = (id: string) => 'plugin-' + hash(id) + '-';

function safeParts(input: string) {
  const parts = input.split('/');
  if (!parts.every(part => isPortablePathSegment(part) && Buffer.byteLength(part) <= 255)) throw badPath();
  return parts;
}

function zipEntries(bytes: Buffer) {
  // JSZip 会清理原始路径并合并同名条目，先检查中央目录与本地文件头。
  let end = bytes.length - 22;
  for (; end >= Math.max(0, bytes.length - 65_557); end--) {
    if (bytes.readUInt32LE(end) === 0x06054b50 && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length) break;
  }
  if (end < Math.max(0, bytes.length - 65_557)) throw badZip();
  const count = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt32LE(end + 4) !== 0 || !count || count > 4096 ||
      bytes.readUInt16LE(end + 8) !== count || offset + bytes.readUInt32LE(end + 12) !== end) throw badZip();
  const centralStart = offset;
  let unpacked = 0;
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50 || bytes.readUInt16LE(offset + 34) !== 0) throw badZip();
    const checksum = bytes.readUInt32LE(offset + 16);
    const compressed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const length = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const nameStart = offset + 46;
    const next = nameStart + length + extraLength + bytes.readUInt16LE(offset + 32);
    const local = bytes.readUInt32LE(offset + 42);
    if (next > end || local + 30 > centralStart || bytes.readUInt32LE(local) !== 0x04034b50) throw badZip();
    const localNameStart = local + 30;
    const localLength = bytes.readUInt16LE(local + 26);
    const localExtraLength = bytes.readUInt16LE(local + 28);
    if (localNameStart + localLength + localExtraLength + compressed > centralStart) throw badZip();
    const rawName = bytes.subarray(nameStart, nameStart + length);
    if (!rawName.equals(bytes.subarray(localNameStart, localNameStart + localLength))) throw badZip();
    // 拉丁编码只用于检查 ASCII 路径控制字符，实际文件名由 JSZip 解码。
    safeParts(rawName.toString('latin1').replace(/\/$/u, ''));
    for (const [start, extraSize] of [[nameStart + length, extraLength], [localNameStart + localLength, localExtraLength]]) {
      for (let cursor = start; cursor < start + extraSize;) {
        if (cursor + 4 > start + extraSize) throw badZip();
        const field = bytes.readUInt16LE(cursor);
        const length = bytes.readUInt16LE(cursor + 2);
        const fieldEnd = cursor + 4 + length;
        if (fieldEnd > start + extraSize) throw badZip();
        if (field === 0x7075) {
          if (length < 5) throw badZip();
          safeParts(utf8.decode(bytes.subarray(cursor + 9, fieldEnd)).replace(/\/$/u, ''));
        }
        cursor = fieldEnd;
      }
    }
    const mode = (bytes.readUInt32LE(offset + 38) >>> 16) & 0o170000;
    if (mode && mode !== 0o040000 && mode !== 0o100000) throw badPath();
    unpacked += size;
    if (unpacked > zipBytesLimit) throw new ApiError(40001, '插件解压后超过 20 MiB');
    entries.push({ size, crc: checksum });
    offset = next;
  }
  if (offset !== end) throw badZip();
  return entries;
}

async function unpackZip(base64Zip: string) {
  if (base64Zip.length > Math.ceil(zipBytesLimit / 3) * 4 ||
      base64Zip.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(base64Zip)) throw badZip();
  const bytes = Buffer.from(base64Zip, 'base64');
  if (!bytes.length || bytes.length > zipBytesLimit || bytes.toString('base64') !== base64Zip) throw badZip();
  try {
    const entries = zipEntries(bytes);
    const zip = await JSZip.loadAsync(bytes, { createFolders: false });
    const parsed = Object.values(zip.files);
    if (parsed.length !== entries.length) throw badPath();
    const paths = new Map<string, { path: string; directory: boolean }>();
    const files = new Map<string, Buffer>();
    let total = 0;
    for (const entry of parsed) {
      const original = entry.unsafeOriginalName ?? entry.name;
      if (entry.name !== original) throw badPath();
      const name = entry.dir ? original.replace(/\/$/u, '') : original;
      const segments = safeParts(name);
      for (let index = 1; index <= segments.length; index++) {
        const path = segments.slice(0, index).join('/');
        const key = path.normalize('NFC').toLowerCase();
        const directory = index < segments.length || entry.dir;
        const previous = paths.get(key);
        if (previous && (previous.path !== path || !previous.directory || !directory)) throw badPath();
        paths.set(key, { path, directory });
      }
      if (entry.dir) continue;
      const chunks: Buffer[] = [];
      let size = 0;
      // JSZip 的旧版流通过 Node Readable 转接后可以逐块迭代。
      for await (const chunk of new Readable().wrap(entry.nodeStream()) as AsyncIterable<Buffer>) {
        size += chunk.length;
        total += chunk.length;
        if (total > zipBytesLimit) throw new ApiError(40001, '插件解压后超过 20 MiB');
        chunks.push(chunk);
      }
      files.set(name, Buffer.concat(chunks, size));
    }
    // 对象枚举可能调整数字文件名的顺序，因此排序后对比。
    const signature = ({ size, crc }: ZipEntry) => size + ':' + crc;
    const expected = entries.map(signature).sort();
    const actual = [...parsed.map(entry => {
      const file = entry.dir ? Buffer.alloc(0) : files.get(entry.name)!;
      return signature({ size: file.length, crc: crc32(file) });
    })].sort();
    if (actual.some((value, index) => value !== expected[index])) throw badZip();
    if (files.has(manifestName)) return files;
    const [prefix] = files.keys().next().value?.split('/') ?? [];
    if (!prefix || !files.has(prefix + '/' + manifestName) || [...files.keys()].some(name => !name.startsWith(prefix + '/'))) {
      throw new ApiError(40001, '插件包缺少 plugin.json');
    }
    return new Map([...files].map(([name, file]) => [name.slice(prefix.length + 1), file]));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw badZip();
  }
}

function parseManifest(bytes: Buffer | undefined): Manifest {
  if (!bytes) throw new ApiError(40001, '插件缺少 plugin.json');
  if (bytes.length > maxManifestBytes) throw new ApiError(40001, 'plugin.json 超过大小限制');
  let json: unknown;
  try {
    json = JSON.parse(utf8.decode(bytes));
  } catch {
    throw new ApiError(40001, 'plugin.json 不是有效的 UTF-8 JSON');
  }
  const parsed = pluginManifestSchema.safeParse(json);
  if (!parsed.success) {
    const details = parsed.error.issues.slice(0, 6).map(issue => (issue.path.join('.') || '根节点') + '（' + issue.code + '）');
    throw new ApiError(40001, 'plugin.json 校验失败：' + details.join('、'));
  }
  if (!isPortablePathSegment(parsed.data.id)) throw badPath();
  return parsed.data;
}

function loadManifest(manifest: Manifest, installPath: string, source: Source, read: (path: string) => Buffer | undefined): LoadedManifest {
  const { skills, mcpServers, ...metadata } = manifest;
  const prefix = pluginPrefix(metadata.id);
  const loadedSkills = skills.map(({ id, path, contentMd, ...skill }) => {
    let file: string | null = null;
    if (path !== undefined) {
      const parts = safeParts(path);
      const bytes = read(path);
      if (!bytes?.length || bytes.length > maxManifestBytes) throw new ApiError(40001, '插件技能文件缺失、为空或过大：' + path);
      file = join(installPath, ...parts);
      contentMd = utf8.decode(bytes);
      if (!contentMd.trim()) throw new ApiError(40001, '插件技能文件没有正文：' + path);
    }
    return { ...skill, id: prefix + hash(id ?? path ?? skill.name), pluginId: metadata.id, source, installPath: file, contentMd: contentMd! };
  });
  const templates = mcpServers.map(config => ({ id: prefix + hash(config.id ?? config.name), config }));
  for (const entries of [loadedSkills, templates]) {
    if (new Set(entries.map(item => item.id)).size !== entries.length) throw new ApiError(40001, '插件包含重复的技能或 MCP 模板标识');
  }
  return { plugin: { ...metadata, installPath, source, lastError: null }, skills: loadedSkills, templates };
}

/** 尝试解析本地真实规范路径，路径尚未创建时回退绝对路径。 */
function safeRealpath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return resolve(target);
  }
}

function builtinPluginsPath(appPath: string): string {
  const root = basename(appPath).toLowerCase() === 'app.asar'
    ? join(dirname(appPath), 'app.asar.unpacked')
    : appPath;
  return safeRealpath(join(root, 'assets', 'builtin', 'plugins'));
}

export class PluginLoader {
  private readonly store: Store;
  private readonly host: HostBridge;
  private readonly home: string;
  private readonly appPath: string;

  constructor(store: Store, host: HostBridge, home: string, appPath: string) {
    this.store = store;
    this.host = host;
    this.home = safeRealpath(home);
    this.appPath = safeRealpath(appPath);
  }

  private directories(): { path: string; source: Source; installedOnly?: boolean }[] {
    const local = safeRealpath(join(this.home, 'plugins'));
    const override = process.env.CREAONE_PLUGIN_DIRS;
    const paths = override?.split(delimiter).map(part => part.trim()).filter(Boolean).map(part => safeRealpath(resolve(part))) ?? [local];
    return [
      { path: builtinPluginsPath(this.appPath), source: 'builtin' },
      ...[...new Set(paths)].map(path => ({ path, source: 'local' as const })),
      // 启用目录覆盖时，仍可重载通过本机安装接口写入固定位置的插件。
      ...(!paths.includes(local) ? [{ path: local, source: 'local' as const, installedOnly: true }] : []),
      { path: safeRealpath(join(this.home, 'team-extensions')), source: 'team' },
    ];
  }

  private update({ plugin, skills, templates }: LoadedManifest) {
    const prefix = pluginPrefix(plugin.id);
    return this.store.transaction(() => {
      this.store.saveLoadedPlugin(plugin);
      if (plugin.lastError !== null) return;
      for (const skill of skills) this.store.saveLoadedSkill(skill);
      for (const { id, config } of templates) this.store.saveMcpTemplate(id, plugin.id, config, this.host);
      for (const table of ['skills', 'mcp_servers']) {
        const desired = new Set((table === 'skills' ? skills : templates).map(item => item.id));
        const before = this.store.all<{ id: string }>(`SELECT id FROM ${table} WHERE plugin_id=? AND substr(id,1,?)=?`, plugin.id, prefix.length, prefix);
        for (const { id } of before) {
          if (!desired.has(id)) this.store.run(`DELETE FROM ${table} WHERE id=?`, id);
        }
      }
    });
  }

  reload() {
    const previous = this.store.pluginRecords();
    const byPath = new Map(previous.filter(plugin => plugin.installPath).map(plugin => [plugin.installPath, plugin]));
    const builtin = new Set(previous.filter(plugin => plugin.source === 'builtin').map(plugin => plugin.id.toLowerCase()));
    const seen = new Set<string>();
    const occupied = (id: string, source: Source) => seen.has(id.toLowerCase()) || (source !== 'builtin' && builtin.has(id.toLowerCase()));
    const retained = new Set<string>();
    const unreadable = new Set<string>();
    for (const { path, source, installedOnly } of this.directories()) {
      let rootDir = path;
      let entries;
      try {
        if (!fileInfo(path)) continue;
        rootDir = realpathSync.native(path);
        workspacePath(rootDir, '.');
        entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        unreadable.add(rootDir);
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || !isPortablePathSegment(entry.name)) continue;
        const directory = join(rootDir, entry.name);
        const before = byPath.get(directory);
        if (installedOnly && !before?.installedFromZip) continue;
        let manifest: Manifest | undefined;
        try {
          const root = workspacePath(rootDir, entry.name);
          const read = (name: string) => readFileState(workspacePath(root, join(...safeParts(name)), true), maxManifestBytes)?.bytes;
          manifest = parseManifest(read(manifestName));
          if (occupied(manifest.id, source)) continue;
          const loaded = loadManifest(manifest, root, source, read);
          loaded.plugin.installedFromZip = before?.installedFromZip;
          this.update(loaded);
          seen.add(manifest.id.toLowerCase());
          retained.add(manifest.id);
        } catch (error) {
          const fallback = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(entry.name) ? entry.name : 'broken-' + hash(directory);
          const id = manifest?.id ?? before?.id ?? fallback;
          if (occupied(id, source)) continue;
          const lastError = error instanceof ApiError ? error.message : '插件清单或附属文件无法读取';
          const plugin = {
            id, name: manifest?.name ?? before?.name ?? entry.name, version: manifest?.version ?? before?.version ?? '未知',
            description: manifest?.description ?? before?.description ?? '', source, installPath: directory, lastError,
            installedFromZip: before?.installedFromZip,
          };
          this.update({ plugin, skills: [], templates: [] });
          seen.add(id.toLowerCase());
          retained.add(id);
        }
      }
    }
    for (const plugin of previous) {
      if (!plugin.installPath || retained.has(plugin.id) || unreadable.has(dirname(plugin.installPath))) continue;
      if (plugin.source === 'builtin') {
        this.store.saveLoadedPlugin({ ...plugin, lastError: '内置插件目录已移除' });
      } else {
        this.store.run('DELETE FROM plugins WHERE id=?', plugin.id);
      }
    }
    return this.store.extensions();
  }

  async installPluginFromZip(base64Zip: string, targetDir = join(this.home, 'plugins')) {
    const files = await unpackZip(base64Zip);
    const manifest = parseManifest(files.get(manifestName));
    const root = workspacePath(this.home, targetDir, true);
    const target = join(root, manifest.id);
    const loaded = loadManifest(manifest, target, 'local', name => files.get(name));
    loaded.plugin.installedFromZip = true;
    const before = this.store.pluginRecords().find(item => item.id.toLowerCase() === manifest.id.toLowerCase());
    if (before?.source === 'builtin') throw new ApiError(40301, '不能覆盖内置插件');
    if (before && (before.id !== manifest.id || (before.installPath && before.installPath !== target))) {
      throw new ApiError(40901, '已存在同名插件，请卸载后重试');
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    workspacePath(root, manifest.id, true);
    const stage = mkdtempSync(join(root, '.installation-'));
    const backup = join(root, '.previous-' + randomUUID());
    let moved = false;
    let installed = false;
    const beforeSkills = new Set(this.store.extensions().skills.map(skill => skill.id));
    try {
      for (const [name, bytes] of files) {
        const destination = join(stage, ...safeParts(name));
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
      }
      const current = fileInfo(workspacePath(root, manifest.id, true));
      if (current) {
        if (!current.isDirectory()) throw new ApiError(40901, '插件安装位置已被文件占用');
        renameSync(target, backup);
        moved = true;
      }
      renameSync(stage, target);
      installed = true;
      this.update(loaded);
    } catch (error) {
      if (installed) rmSync(target, { recursive: true, force: true });
      if (moved) renameSync(backup, target);
      throw error;
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    if (moved) rmSync(backup, { recursive: true, force: true });
    return {
      plugin: this.store.extensions().plugins.find(plugin => plugin.id === manifest.id)!,
      skillsAdded: loaded.skills.filter(skill => !beforeSkills.has(skill.id)).length,
    };
  }

  uninstall(id: string) {
    const plugin = this.store.pluginRecords().find(item => item.id === id);
    if (!plugin) throw new ApiError(40401, '插件不存在');
    if (plugin.source === 'builtin') throw new ApiError(40301, '内置插件不可卸载');
    let removed: { original: string; backup: string } | undefined;
    if (plugin.installPath) {
      const root = dirname(plugin.installPath);
      const path = workspacePath(root, basename(plugin.installPath), true);
      if (fileInfo(path)) {
        const backup = join(root, '.removed-' + randomUUID());
        renameSync(path, backup);
        removed = { original: path, backup };
      }
    }
    try {
      this.store.run('DELETE FROM plugins WHERE id=?', id);
    } catch (error) {
      if (removed) renameSync(removed.backup, removed.original);
      throw error;
    }
    if (removed) rmSync(removed.backup, { recursive: true, force: true });
    return { deleted: true };
  }
}

const blockedMetadataHosts = new Set([
  '169.254.169.254', '[fd00:ec2::254]', 'fd00:ec2::254', 'metadata.google.internal', 'metadata.goog',
]);

function isBlockedMetadataUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return blockedMetadataHosts.has(host) || host.startsWith('169.254.');
  } catch {
    return true;
  }
}

async function fetchBundle(url: string, signal: AbortSignal) {
  try {
    let sawHttps = false;
    for (let redirects = 0; redirects <= 5; redirects++) {
      const parsed = schemas.teamBundleSync.safeParse({ url });
      if (!parsed.success) throw new ApiError(40001, '团队订阅必须是无凭证的 HTTP 或 HTTPS 地址');
      if (isBlockedMetadataUrl(url)) throw new ApiError(40301, '团队订阅不允许访问链路本地或云元数据地址');
      const protocol = new URL(url).protocol;
      if (sawHttps && protocol !== 'https:') {
        throw new ApiError(40001, '团队订阅重定向不得从 HTTPS 降级为 HTTP');
      }
      if (protocol === 'https:') sawHttps = true;
      const response = await fetch(url, { redirect: 'manual', signal, headers: { Accept: 'application/json' } });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) break;
        url = new URL(location, url).href;
        continue;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        break;
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > teamBundleBytesLimit) throw new ApiError(40001, '团队配置包超过大小限制');
        chunks.push(chunk);
      }
      return utf8.decode(Buffer.concat(chunks, total));
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal.aborted) throw new ApiError(40001, '团队配置包同步超时或已取消');
  }
  throw new ApiError(40001, '无法获取团队配置包，请检查订阅地址与服务状态');
}

function providerAddress(value: string) {
  return new URL(value).href.replace(/\/+$/u, '');
}

export async function syncTeamBundle(store: Store, host: HostBridge, input: Input<'teamBundleSync'> | z.input<typeof teamBundleSchema>, signal?: AbortSignal) {
  const request = 'teamName' in input ? undefined : schemas.teamBundleSync.parse(input);
  let value: unknown = input;
  if (request) {
    const url = request.url || store.teamBundleConfig().subscriptionUrl;
    if (!request.bundleJson && !url) throw new ApiError(40001, '请提供团队配置包或订阅地址');
    const text = request.bundleJson ?? await fetchBundle(url, AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]));
    if (Buffer.byteLength(text) > teamBundleBytesLimit) throw new ApiError(40001, '团队配置包超过大小限制');
    try {
      value = JSON.parse(text.replace(/^\uFEFF/u, ''));
    } catch {
      throw new ApiError(40001, '团队配置包不是有效的 JSON');
    }
  }
  signal?.throwIfAborted();
  const parsed = teamBundleSchema.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues.slice(0, 6).map(issue => issue.path.join('.') || '根节点');
    throw new ApiError(40001, '团队配置包校验失败：' + details.join('、'));
  }
  const { teamName, modelPresets, plugins, skills, mcpTemplates } = parsed.data;
  const syncedAt = new Date().toISOString();
  return store.transaction(() => {
    const result: TeamBundleSyncResult = { teamName, modelsMerged: 0, pluginsMerged: 0, skillsMerged: 0, mcpsMerged: 0, syncedAt };
    for (const preset of modelPresets) {
      // 只有同名且 API 地址和类型相同的供应商才复用本地 Key。
      const same = store.providers().find(item => item.name.toLowerCase() === preset.name.toLowerCase() && item.apiType === preset.apiType &&
        providerAddress(item.baseUrl) === providerAddress(preset.baseUrl));
      if (same) {
        const models = [...new Set([...same.models, ...preset.models])];
        if (models.length === same.models.length) continue;
        store.saveProvider({ name: same.name, apiType: same.apiType, baseUrl: same.baseUrl, models, id: same.id }, host);
      } else {
        store.saveProvider(preset, host);
      }
      result.modelsMerged++;
    }
    for (const metadata of plugins) {
      if (!isPortablePathSegment(metadata.id)) throw badPath();
      const previous = store.pluginRecords().find(item => item.id.toLowerCase() === metadata.id.toLowerCase());
      if (previous && (previous.source !== 'team' || previous.installPath || previous.id !== metadata.id)) continue;
      if (previous && previous.name === metadata.name && previous.version === metadata.version && previous.description === metadata.description) continue;
      store.saveLoadedPlugin({ ...metadata, source: 'team', installPath: null, lastError: null });
      result.pluginsMerged++;
    }
    const known = new Set(store.pluginRecords().filter(plugin => plugin.source === 'team').map(plugin => plugin.id));
    const namespace = 'team-' + hash(teamName) + '-';
    for (const { id, pluginId, ...skill } of skills) {
      if (pluginId && !known.has(pluginId)) throw new ApiError(40001, '团队技能引用的插件不存在：' + pluginId);
      if (store.saveLoadedSkill({ ...skill, id: namespace + hash(id ?? skill.name), pluginId: pluginId ?? null,
        source: 'team', installPath: null })) result.skillsMerged++;
    }
    for (const config of mcpTemplates) {
      if (store.saveMcpTemplate(namespace + hash(config.id ?? config.name), null, config, host)) result.mcpsMerged++;
    }
    store.saveTeamBundleConfig({ subscriptionUrl: request?.url ?? store.teamBundleConfig().subscriptionUrl, lastSyncedAt: syncedAt, teamName });
    return result;
  });
}
