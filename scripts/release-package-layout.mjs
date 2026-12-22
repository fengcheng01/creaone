import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assetNames } from './release-manifest.mjs';

export function macAppDirectory(releaseDirectory, arch, { exists = existsSync } = {}) {
  const candidates = arch === 'x64'
    ? ['mac-x64', 'mac']
    : [`mac-${arch}`];
  for (const directory of candidates) {
    const app = join(releaseDirectory, directory, 'CreaOne.app');
    if (exists(join(app, 'Contents', 'Resources'))) return app;
  }
  throw new Error(`未找到 macOS ${arch} 打包应用；已检查：${candidates
    .map(directory => join(releaseDirectory, directory, 'CreaOne.app')).join('、')}`);
}

export function packagedResourcesDirectory({ releaseDirectory, target, arch, exists = existsSync }) {
  if (target === 'win') {
    const resources = join(releaseDirectory, 'win-unpacked', 'resources');
    if (!exists(resources)) throw new Error(`未找到 Windows 打包资源目录：${resources}`);
    return resources;
  }
  if (target === 'mac') return join(macAppDirectory(releaseDirectory, arch, { exists }), 'Contents', 'Resources');
  throw new Error(`不支持的打包目标：${target}`);
}

export function stageCandidateInput({
  releaseDirectory,
  reportsDirectory,
  outputDirectory,
  target,
  arch,
  version,
}) {
  const assetsDirectory = join(outputDirectory, 'assets');
  const stagedReports = join(outputDirectory, 'reports');
  rmSync(outputDirectory, { recursive: true, force: true });
  mkdirSync(assetsDirectory, { recursive: true });
  mkdirSync(stagedReports, { recursive: true });

  const names = assetNames(version);
  const installer = target === 'win'
    ? names.win32
    : target === 'mac'
      ? names[`darwin-${arch}`]
      : undefined;
  if (!installer) throw new Error(`不支持的打包目标：${target}/${arch}`);
  const source = join(releaseDirectory, installer);
  if (existsSync(source)) copyFileSync(source, join(assetsDirectory, basename(source)));

  if (existsSync(reportsDirectory)) {
    for (const name of readdirSync(reportsDirectory)) {
      if (!name.endsWith('.json')) continue;
      const source = join(reportsDirectory, name);
      if (existsSync(source)) copyFileSync(source, join(stagedReports, name));
    }
  }
  return { assetsDirectory, reportsDirectory: stagedReports };
}

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  const values = options(args);
  const releaseDirectory = resolve(values['release-dir'] || 'build/release');
  if (command === 'resources') {
    console.log(packagedResourcesDirectory({
      releaseDirectory,
      target: values.target,
      arch: values.arch,
    }));
    return;
  }
  if (command === 'stage') {
    for (const key of ['reports-dir', 'output', 'target', 'arch', 'version']) {
      if (!values[key]) throw new Error(`缺少参数 --${key}`);
    }
    stageCandidateInput({
      releaseDirectory,
      reportsDirectory: resolve(values['reports-dir']),
      outputDirectory: resolve(values.output),
      target: values.target,
      arch: values.arch,
      version: values.version,
    });
    return;
  }
  throw new Error('用法：release-package-layout.mjs <resources|stage> ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
