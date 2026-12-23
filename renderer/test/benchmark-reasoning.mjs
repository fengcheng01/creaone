import { build } from 'vite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import electron from 'electron';

const home = mkdtempSync(join(tmpdir(), 'creaone-reasoning-'));
try {
  await build({
    configFile: false, base: './', logLevel: 'error',
    build: { outDir: home, cssCodeSplit: false, rollupOptions: {
      input: resolve('renderer/test/reasoning-benchmark.jsx'),
      output: { entryFileNames: 'reasoning.js', assetFileNames: '[name][extname]' }
    } }
  });
  writeFileSync(join(home, 'index.html'), `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"><link rel="stylesheet" href="./style.css">` +
    '<div id="root" class="chat-scroll"></div><script type="module" src="./reasoning.js"></script>');
  const result = spawnSync(electron, ['scripts/verify-reasoning-window.mjs', home], { stdio: 'inherit', timeout: 60000 });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
