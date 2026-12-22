import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeNodeCli(directory, name, source) {
  const token = createHash('sha256').update(name).digest('hex').slice(0, 12);
  const script = `node-cli-${token}.fixture.cjs`;
  if (process.platform === 'win32') {
    const stem = name.replace(/\.(?:cmd|bat)$/iu, '');
    writeFileSync(join(directory, script), source);
    const command = join(directory, `${stem}.cmd`);
    writeFileSync(command, `@echo off\r\n"${process.execPath}" "%~dp0${script}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
    return command;
  }
  const scriptPath = join(directory, script);
  writeFileSync(scriptPath, source);
  const quote = value => `'${value.replace(/'/gu, "'\\''")}'`;
  const file = join(directory, name);
  writeFileSync(file, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(scriptPath)} "$@"\n`, { mode: 0o700 });
  return file;
}
