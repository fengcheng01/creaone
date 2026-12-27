import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MACOS_MINIMUM_SYSTEM_VERSION, runWindowsBuildBatch, windowsCompilerSetup } from './build-reader.mjs';

const source = fileURLToPath(new URL('../native/system-fonts/', import.meta.url));

export function buildSystemFonts(output = fileURLToPath(new URL('../electron/dist/electron/', import.meta.url))) {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  mkdirSync(output, { recursive: true });
  if (process.platform === 'darwin') {
    const target = join(output, 'creaone-system-fonts');
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    execFileSync('xcrun', ['swiftc', '-O', '-target', arch + '-apple-macos' + MACOS_MINIMUM_SYSTEM_VERSION,
      join(source, 'main.swift'), '-o', target], { stdio: 'inherit' });
    return target;
  }
  const target = join(output, 'creaone-system-fonts.exe');
  const args = ['/nologo', '/O2', '/EHsc', '/std:c++17', '/MT', join(source, 'main.cpp'), 'dwrite.lib', '/link', '/OUT:' + target];
  const dir = mkdtempSync(join(tmpdir(), 'creaone-system-fonts-'));
  try {
    const setup = windowsCompilerSetup();
    if (setup.direct) execFileSync('cl.exe', args, { cwd: dir, stdio: 'inherit' });
    else runWindowsBuildBatch(setup.vcvars, args, dir);
    return target;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) buildSystemFonts();
