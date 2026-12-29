import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  captureGitWorkspaceFingerprint,
  captureWorkspaceFingerprint,
} from '../src/runtime/workflow-workspace-fingerprint.ts';

function initRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('验收4：>256 MiB、上千文件 Java/Maven 多模块仓库通过 Git 基线可验证快照，无需放宽全量上限', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-maven-large-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(join(dir, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion></project>\n');
  writeFileSync(join(dir, '.gitignore'), 'target/\nbuild/\n.gradle/\n');
  mkdirSync(join(dir, 'module-core', 'src', 'main', 'java'), { recursive: true });
  mkdirSync(join(dir, 'module-core', 'target'), { recursive: true });
  for (let i = 0; i < 1_050; i++) {
    writeFileSync(join(dir, 'module-core', 'src', 'main', 'java', `Service${i}.java`), `class Service${i} {}\n`);
  }
  // 写入 270 MiB 稀疏构建产物文件模拟真实 Java/Maven 仓库 target/bundle.jar
  const fd = openSync(join(dir, 'module-core', 'target', 'bundle.jar'), 'w');
  truncateSync(join(dir, 'module-core', 'target', 'bundle.jar'), 270 * 1024 * 1024);
  closeSync(fd);
  initRepo(dir);

  // 1. 全量目录扫描仍然严格保持 256 MiB 上限不放宽
  const full = await captureWorkspaceFingerprint(dir);
  assert.equal(full.fingerprint, undefined);
  assert.match(full.reason ?? '', /256 MiB/u);

  // 2. Git 基线可验证快照正常成功
  const base = await captureGitWorkspaceFingerprint(dir);
  assert.ok(base.fingerprint, `Git 基线快照应成功：${base.reason}`);

  // 3. 模拟实现阶段修改了业务文件（即使该阶段随后失败，文件改动仍真实存在工作区）
  writeFileSync(join(dir, 'module-core', 'src', 'main', 'java', 'Service0.java'), 'class Service0 { int fixed = 1; }\n');
  const afterImplEdit = await captureGitWorkspaceFingerprint(dir);
  assert.ok(afterImplEdit.fingerprint);
  assert.notEqual(afterImplEdit.fingerprint.digest, base.fingerprint.digest, '已修改业务文件必须改变指纹');

  // 4. 审测期间未变化 -> 指纹一致
  const stableCheck = await captureGitWorkspaceFingerprint(dir);
  assert.equal(stableCheck.fingerprint.digest, afterImplEdit.fingerprint.digest);

  // 5. 审测期间外部又编辑了业务文件 -> 必须拦截
  writeFileSync(join(dir, 'module-core', 'src', 'main', 'java', 'Service1.java'), 'class Service1 { int externalEdit = 1; }\n');
  const afterExternalEdit = await captureGitWorkspaceFingerprint(dir);
  assert.notEqual(afterExternalEdit.fingerprint.digest, afterImplEdit.fingerprint.digest, '审测期间外部编辑必须改变指纹并触发拦截');

  // 6. 审测期间新增未忽略业务文件 -> 必须拦截
  writeFileSync(join(dir, 'module-core', 'src', 'main', 'java', 'NewFile.java'), 'class NewFile {}\n');
  const afterUntracked = await captureGitWorkspaceFingerprint(dir);
  assert.notEqual(afterUntracked.fingerprint.digest, afterExternalEdit.fingerprint.digest, '新增未跟踪业务文件必须被检测');

  // 7. 审测期间更新了 pom.xml 依赖配置 -> 必须拦截
  writeFileSync(join(dir, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><version>2</version></project>\n');
  const afterConfigEdit = await captureGitWorkspaceFingerprint(dir);
  assert.notEqual(afterConfigEdit.fingerprint.digest, afterUntracked.fingerprint.digest, '关键构建配置变化必须被检测');
});

test('验收4b：非 Git 目录对 Git 基线快照诚实返回失败原因，绝不冒充已核验', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-non-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'index.js'), 'export const a = 1;\n');
  const res = await captureGitWorkspaceFingerprint(dir);
  assert.equal(res.fingerprint, undefined);
  assert.match(res.reason ?? '', /Git/u);
});
