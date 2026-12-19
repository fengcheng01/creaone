import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';
import { ESLint } from 'eslint';

const root = fileURLToPath(new URL('../', import.meta.url));
const boundaryRules = new Set(['no-restricted-imports', 'no-restricted-syntax']);

// npm run lint 只能证明现有代码没有越界；规则被删掉或改松时它依然是绿的，所以用不落盘的虚拟文件逐条验证规则本身。
test('ESLint 模块导入边界规则拦截越界依赖且不误伤合法引用', { timeout: 60_000 }, async () => {
  const eslint = new ESLint({ cwd: root });
  const cases = [
    ['common/probe.ts', "import { Store } from '../src/storage/db.ts';"],
    ['common/probe.ts', "import fs from 'node:fs';"],
    ['common/probe.ts', "import type { TablePreviewPayload } from '../src/shared/contract.ts';", false],
    ['src/runtime/probe.ts', "import { createKeychain } from '../electron/keychain.ts';"],
    ['src/runtime/harnesses/probe.ts', "import type { Foo } from '../../renderer/src/types/contract.ts';"],
    ['src/runtime/probe.ts', "const { app } = await import('electron');"],
    ['src/storage/probe.ts', "import { AgentLoop } from '../runtime/agent-loop.ts';"],
    ['src/tools/probe.ts', "import { BrowserManager } from '../runtime/browser-manager.ts';"],
    ['src/shared/probe.ts', "import { readFile } from 'node:fs';"],
    ['src/shared/probe.ts', "import { x } from '../platform/paths.ts';"],
    ['src/shared/probe.ts', "import type { X } from '../runtime/x.ts';"],
    ['renderer/src/probe.ts', "import { schemas } from '../../src/shared/contract.ts';"],
    ['renderer/src/probe.ts', "const { schemas } = await import('../../src/shared/contract.ts');"],
    ['renderer/src/probe.ts', "import fs from 'node:fs';"],
    ['renderer/src/probe.ts', "import { contextBridge } from 'electron';"],
    // 以下都是合法引用：同层与自下而上的依赖、下层对 runtime 的类型引用、测试与脚本不受边界限制。
    ['src/runtime/probe.ts', "import { Store } from '../storage/db.ts';", false],
    ['src/runtime/harnesses/probe.ts', "import { x } from '../runtime/server.ts';", false],
    ['src/storage/probe.ts', "import type { AgentLoop } from '../runtime/agent-loop.ts';", false],
    ['src/tools/probe.ts', "import type { BrowserManager } from '../runtime/browser-manager.ts';", false],
    ['src/shared/probe.ts', "import { z } from 'zod';", false],
    // 前端共享契约仅允许从单一出口 renderer/src/types/contract.ts 引入类型，其余目录绕过即拦截。
    ['renderer/src/api/probe.ts', 'import type { StreamEvents } from "../../../src/shared/contract.ts";'],
    ['renderer/src/types/contract.ts', 'export type { HarnessInstallResult } from "../../../src/shared/contract.ts";', false],
    ['renderer/src/probe.ts', "import { apiClient } from '../api/client.ts';", false],
    ['test/probe.mjs', "import { createKeychain } from '../electron/keychain.ts';", false],
    ['electron/probe.ts', "import { startRuntime } from '../src/runtime/server.ts';", false],
  ];
  for (const [file, source, restricted = true] of cases) {
    const [{ messages }] = await eslint.lintText(source, { filePath: join(root, file) });
    const hits = messages.filter(message => boundaryRules.has(message.ruleId));
    assert.equal(hits.length > 0, restricted, `${file}: ${source}\n${messages.map(message => message.message).join('\n')}`);
  }
});
