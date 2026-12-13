import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The macOS distribution contains both architectures. sqlite3ext.h routes all
// calls through the host SQLite API, without linking another SQLite runtime.
if (process.platform === 'darwin') {
  const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
  execFileSync('xcrun', ['clang', '-O2', '-Wall', '-Wextra', '-dynamiclib', '-arch', 'arm64', '-arch', 'x86_64',
    path('native/artifact-reader.c'), '-o', path('electron/dist/src/storage/artifact-reader.dylib')], { stdio: 'inherit' });
}
