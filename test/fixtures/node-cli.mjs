import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeNodeCli(directory, name, source) {
  if (process.platform === 'win32') {
    const stem = name.replace(/\.(?:cmd|bat)$/iu, '');
    const token = createHash('sha256').update(name).digest('hex').slice(0, 12);
    const script = `node-cli-${token}.fixture.cjs`;
    writeFileSync(join(directory, script), source);
    const command = join(directory, `${stem}.cmd`);
    writeFileSync(command, `@echo off\r\n"${process.execPath}" "%~dp0${script}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
    return command;
  }
  const file = join(directory, name);
  writeFileSync(file, '#!/usr/bin/env node\n' + source, { mode: 0o700 });
  return file;
}
