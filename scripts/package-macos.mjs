import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const defaultBuilder = fileURLToPath(new URL('../node_modules/electron-builder/cli.js', import.meta.url));
const defaultEntitlements = join(root, 'build', 'entitlements.mac.plist');

/**
 * 解析 macOS 打包签名配置（不会自动拾取本机 Apple Development 开发证书）：
 * - 显式配置 CREAONE_MAC_CODESIGN_IDENTITY 或 CSC_LINK 时启用 Developer ID 签名与 Hardened Runtime；
 * - 未配置时显式维持 ad-hoc 签名并禁用自动证书发现，避免误用个人开发证书或破坏无证书 CI。
 */
export function resolveMacosPackageConfig(env = process.env, extraArgs = [], options = {}) {
  const entitlements = options.entitlements ?? defaultEntitlements;
  const rawIdentity = (env.CREAONE_MAC_CODESIGN_IDENTITY ?? '').trim();
  const cscLink = (env.CSC_LINK ?? '').trim();
  const cscPassword = env.CSC_KEY_PASSWORD ?? '';
  const hasExplicitIdentity = Boolean(rawIdentity && rawIdentity !== '-');
  const hasCscLink = Boolean(cscLink);
  const hasNotarizeCreds = Boolean(
    (env.APPLE_ID?.trim() && env.APPLE_APP_SPECIFIC_PASSWORD?.trim() && env.APPLE_TEAM_ID?.trim())
    || (env.APPLE_API_KEY?.trim() && env.APPLE_API_KEY_ID?.trim() && env.APPLE_API_ISSUER?.trim())
    || env.APPLE_KEYCHAIN_PROFILE?.trim(),
  );
  const baseArgs = extraArgs.length > 0 ? [...extraArgs] : ['--mac', 'dmg', '--arm64', '--publish', 'never'];

  if (hasExplicitIdentity || hasCscLink) {
    if (hasCscLink && !cscPassword) {
      throw new Error('已设置 CSC_LINK 但缺少 CSC_KEY_PASSWORD，无法完成 macOS Developer ID 证书导入');
    }
    const configArgs = [
      '-c.mac.hardenedRuntime=true',
      `-c.mac.entitlements=${entitlements}`,
      `-c.mac.entitlementsInherit=${entitlements}`,
      `-c.mac.notarize=${hasNotarizeCreds ? 'true' : 'false'}`,
    ];
    if (hasExplicitIdentity) {
      configArgs.push(`-c.mac.identity=${rawIdentity}`);
    } else {
      // 使用 CSC_LINK 时交由 electron-builder 从导入的 p12 解析证书，并覆写配置中的 "-"。
      configArgs.push('-c.mac.identity=');
    }
    return {
      mode: 'developer-id',
      notarize: hasNotarizeCreds,
      builderArgs: [...baseArgs, ...configArgs],
      env: { ...env },
      warning: hasNotarizeCreds
        ? null
        : '已启用 Developer ID 签名，但未配置公证凭据（APPLE_ID/APPLE_API_KEY/APPLE_KEYCHAIN_PROFILE），本次不执行 notarize。',
    };
  }

  return {
    mode: 'adhoc',
    notarize: false,
    builderArgs: [...baseArgs, '-c.mac.identity=-', '-c.mac.hardenedRuntime=false', '-c.mac.notarize=false'],
    env: { ...env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
    warning: '未配置 CREAONE_MAC_CODESIGN_IDENTITY 或 CSC_LINK：当前 macOS 包使用 ad-hoc 签名，不会自动拾取开发证书，覆盖升级后系统权限可能无法继承。',
  };
}

export function runMacosPackage(options = {}) {
  const env = options.env ?? process.env;
  const extraArgs = options.extraArgs ?? process.argv.slice(2);
  const config = resolveMacosPackageConfig(env, extraArgs, options);
  if (config.mode === 'developer-id' && !existsSync(defaultEntitlements)) {
    throw new Error(`缺少 macOS Hardened Runtime entitlements 文件：${defaultEntitlements}`);
  }
  if (config.warning) console.log(`[package-macos] ${config.warning}`);
  else console.log(`[package-macos] 已启用 Developer ID 签名（notarize=${config.notarize}）`);

  const result = spawnSync(process.execPath, [defaultBuilder, ...config.builderArgs], {
    cwd: root,
    env: config.env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  return config;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMacosPackage();
}
