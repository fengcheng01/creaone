import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IdeaInstallation, IdeaPluginKind, IdeaPluginState } from './types.ts';

/** 扫描用户已安装的 IDEA 和插件。这里只读，不创建、替换或删除任何 IDEA 文件。 */
export interface IdeaScanOptions {
  env?: NodeJS.ProcessEnv;
  configRoots?: string[];
  appRoots?: string[];
}

function xmlValue(xml: string, tag: string) {
  return new RegExp(`<${tag}>([^<]+)</${tag}>`, 'u').exec(xml)?.[1]?.trim() ?? null;
}

function readJar(path: string): Buffer | null {
  try {
    const bytes = readFileSync(path);
    if (bytes.length < 4) return null;
    const signature = bytes.readUInt32LE(0);
    // JAR 是 ZIP 容器。普通、空归档或分卷标记才算可读 JAR，避免把空文件、
    // 同名目录或任意占位文件误报成已安装插件。
    return signature === 0x04034b50 || signature === 0x06054b50 || signature === 0x08074b50 ? bytes : null;
  } catch {
    return null;
  }
}

function pluginState(bytes: Buffer | null, kind: IdeaPluginKind, build: number, compatible: boolean): IdeaPluginState {
  if (kind === 'none' || kind === 'builtin-only') {
    return { installed: false, version: null, compatible, kind };
  }
  let version: string | null = null;
  try {
    if (bytes) {
      const index = bytes.lastIndexOf(Buffer.from('META-INF/plugin.xml'));
      if (index >= 0) {
        const segment = bytes.subarray(index, index + 12_000).toString('utf8');
        version = xmlValue(segment, 'version');
      }
    }
  } catch {
    // 版本元数据不可读时仍可判断用户已安装插件目录。
  }
  return { installed: true, version, compatible: compatible && build >= 242 && build < 264, kind };
}

function configDirectories(options: IdeaScanOptions) {
  const env = options.env ?? process.env;
  const roots = options.configRoots ?? [join(env.APPDATA ?? env.HOME ?? '', 'JetBrains')];
  const found: Array<{ name: string; dir: string; year: number; minor: number }> = [];
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const match = /^IntelliJIdea(\d{4})\.(\d+)$/u.exec(entry.name);
      if (entry.isDirectory() && match) {
        found.push({ name: entry.name, dir: join(root, entry.name), year: Number(match[1]), minor: Number(match[2]) });
      }
    }
  }
  return found;
}

function installations(options: IdeaScanOptions) {
  const env = options.env ?? process.env;
  const appRoots = options.appRoots ?? [
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs') : '',
    env.ProgramFiles ? join(env.ProgramFiles, 'JetBrains') : '',
  ];
  const products = new Map<string, { installDir: string; name: string; version: string; build: string }>();
  for (const root of appRoots) {
    if (!root || !existsSync(root)) continue;
    const candidates = [root, ...readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => join(root, entry.name))];
    for (const dir of candidates) {
      const productFile = join(dir, 'product-info.json');
      if (!existsSync(productFile)) continue;
      try {
        const product = JSON.parse(readFileSync(productFile, 'utf8')) as {
          name?: string; version?: string; buildNumber?: string; dataDirectoryName?: string;
        };
        if (product.dataDirectoryName) products.set(product.dataDirectoryName, {
          installDir: dir, name: product.name ?? 'IntelliJ IDEA',
          version: product.version ?? product.buildNumber ?? '未知版本', build: product.buildNumber ?? '',
        });
      } catch {
        // 无法解析的安装不阻断其它目录扫描。
      }
    }
  }
  return configDirectories(options).map(item => {
    const product = products.get(item.name);
    const version = product?.version ?? `${item.year}.${item.minor}`;
    const build = product?.build ?? `${String(item.year).slice(-2)}${item.minor}.0`;
    const numericBuild = Number(/^\d+/u.exec(build)?.[0] ?? '0');
    const compatible = numericBuild >= 242 && numericBuild < 264;
    const plugins = join(item.dir, 'plugins');
    const legacyDir = join(plugins, 'mcp-server-legacy');
    const originalDir = join(plugins, 'mcp-server-plugin');
    const originalJar = readJar(join(originalDir, 'lib', 'mcp-server-plugin.jar'));
    const legacyJar = readJar(join(legacyDir, 'lib', 'mcp-server-plugin.jar'));
    // 原版旧插件只声明支持到 253。高版本残留目录可能已被 IDE 停用，不能当作可用选区能力。
    const originalNative = numericBuild < 260 && originalJar !== null;
    const legacyPatch = legacyJar !== null;
    const kind: IdeaPluginKind = originalNative ? 'original' : legacyPatch ? 'legacy-patch'
      : numericBuild >= 252 ? 'builtin-only' : 'none';
    const mcpPlugin = pluginState(kind === 'original' ? originalJar : legacyJar, kind, numericBuild, compatible);
    const consoleDir = join(plugins, 'idea-console-reader');
    const consolePlugin = {
      installed: readJar(join(consoleDir, 'lib', 'idea-console-reader.jar')) !== null,
      compatible: numericBuild >= 233 && numericBuild < 264,
    };
    let guidance: string;
    if (!compatible) {
      guidance = numericBuild < 242
        ? '当前 IDEA 版本低于 2024.2，不在已验证的选区和控制台范围内。CreaOne 不会安装或修改插件。'
        : '当前 IDEA 版本超出已验证范围。CreaOne 不会安装或修改插件。';
    } else if (kind === 'original') {
      guidance = '已检测到旧版官方 MCP Server 插件。请在 Settings → Plugins 确认它已启用，并保持 IDEA 运行。';
    } else if (kind === 'legacy-patch') {
      guidance = '已检测到用户安装的原生选区兼容插件。CreaOne 不会修改它；请确认它已启用并重启过 IDEA。';
    } else if (kind === 'builtin-only') {
      guidance = '当前 IDEA 只有新版内置 MCP 服务，未检测到支持原生选区的兼容插件。CreaOne 不携带或安装插件；如需选区能力，请自行准备并启用兼容插件后重新扫描。';
    } else {
      guidance = '未检测到支持原生选区的 MCP 插件。CreaOne 不携带、下载或安装插件；请自行安装并启用兼容插件后重新扫描。';
    }
    return {
      id: item.name.replace('IntelliJIdea', ''),
      name: product?.name ?? 'IntelliJ IDEA',
      version,
      build,
      configDir: item.dir,
      installDir: product?.installDir ?? null,
      mcpPlugin,
      consolePlugin,
      guidance,
    } satisfies IdeaInstallation;
  }).sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));
}

export function scanIdeaInstallations(options: IdeaScanOptions): IdeaInstallation[] {
  return installations(options);
}
