import assert from 'node:assert/strict';
import test from 'node:test';
import { decideWorkerApproval, dynamicProbeGuidance } from '../src/runtime/worker-approval.ts';
import { createValidationGrants, matchValidationGrant } from '../src/runtime/validation-grant.ts';

const shell = overrides => ({
  riskLevel: 'L1',
  guardrail: 'none',
  outsideWorkspace: false,
  ...overrides,
});

const base = overrides => ({
  mode: 'workspace_write',
  permissionMode: 'standard',
  worktreeRoot: '/tmp/creaone-worktree',
  cwd: '/tmp/creaone-worktree',
  toolName: 'run_shell',
  riskLevel: 'L1',
  outsideWorkspace: false,
  ...overrides,
});

test('静态只读命令链只读 Worker 和可写 Worker 都免审，静态研发链不再获得通用放行', () => {
  const readOnly = decideWorkerApproval(base({
    shell: shell({ workerSafeCompound: 'read_only' }),
    command: 'cat AGENTS.md | head -80',
  }));
  assert.equal(readOnly.action, 'allow');

  const development = decideWorkerApproval(base({
    mode: 'read_only',
    shell: shell({
      riskLevel: 'L3',
      guardrail: 'force_confirm',
      guardrailReason: '复合命令',
      workerSafeCompound: 'workspace',
    }),
    command: 'npm test && npm run lint',
  }));
  assert.equal(development.action, 'deny');

  const writable = decideWorkerApproval(base({
    shell: shell({
      riskLevel: 'L3',
      guardrail: 'force_confirm',
      guardrailReason: '复合命令',
      workerSafeCompound: 'workspace',
    }),
    command: 'npm test && npm run lint',
  }));
  assert.equal(writable.action, 'gate');
});

test('运行级验证授权不覆盖引擎要求、越界、只读角色或模糊参数', () => {
  const grant = { actionId: 'compile', label: '编译', command: 'mvn -B -Dstyle.color=never test-compile' };
  assert.equal(decideWorkerApproval(base({
    shell: shell({ riskLevel: 'L3' }),
    authorizedValidation: grant,
  })).action, 'allow');
  assert.equal(decideWorkerApproval(base({
    engineGuardrail: 'force_confirm',
    engineGuardrailReason: '引擎限制',
    authorizedValidation: grant,
  })).action, 'gate');
  assert.equal(decideWorkerApproval(base({
    outsideWorkspace: true,
    shell: shell({ outsideWorkspace: true }),
    authorizedValidation: grant,
  })).action, 'gate');
  assert.equal(decideWorkerApproval(base({
    mode: 'read_only',
    shell: shell({ riskLevel: 'L3' }),
    authorizedValidation: grant,
  })).action, 'deny');
});

test('只读 Worker 写入与越界终端直接拒绝，工作区外文件读取仍可单独确认', () => {
  assert.deepEqual(decideWorkerApproval(base({
    mode: 'read_only',
    toolName: 'write_file',
    riskLevel: 'L2',
  })), { action: 'deny', reason: '只读 Worker 不能写入或修改文件' });
  assert.equal(decideWorkerApproval(base({
    mode: 'read_only',
    shell: shell({ outsideWorkspace: true, riskLevel: 'L1' }),
  })).action, 'deny');
  const fileRead = decideWorkerApproval(base({
    mode: 'read_only',
    toolName: 'read_file',
    outsideWorkspace: true,
    allowSession: true,
    grantDirectory: '/tmp/external/reference',
    sessionGrantLabel: '本会话放行该目录',
  }));
  assert.equal(fileRead.action, 'gate');
  assert.equal(fileRead.grantDirectory, '/tmp/external/reference');
  assert.equal(fileRead.sessionGrantLabel, '本会话放行该目录');
});

test('动态只读探查首次给出结构化工具建议，写入和非探查命令不进入引导', () => {
  const probe = dynamicProbeGuidance('C=node_modules/react; cat $C/package.json 2>/dev/null; grep useState $C/index.js');
  assert.deepEqual(probe?.suggestions, ['read_file', 'search_dependency']);
  assert.equal(probe?.code, 'use_structured_read_tools');
  assert.equal(dynamicProbeGuidance('C=src; echo $C'), undefined);
  assert.equal(dynamicProbeGuidance('C=src; rm $C/file.txt'), undefined);
  assert.equal(dynamicProbeGuidance('C=src; cat $C/file.txt > copy.txt'), undefined);
});

test('验证命令按固定 Maven 参数比对，拼接、增参和换工具都不会命中', () => {
  const config = {
    trusted: true, jdkHome: '/jdk8', mavenHome: '/maven', modulePath: 'service/api',
    testClass: 'OrderService*Test', timeoutSec: 120,
  };
  const grants = createValidationGrants(['compile', 'test_class'], config);
  assert.equal(grants.length, 2);
  assert.equal(matchValidationGrant('mvn -B -Dstyle.color=never test-compile -pl service/api -am', grants)?.actionId, 'compile');
  assert.equal(matchValidationGrant('mvn -Dstyle.color=never -B test -pl service/api -Dtest="OrderService*Test" -DfailIfNoTests=true', grants)?.actionId, 'test_class');
  assert.equal(matchValidationGrant('mvn -B -Dstyle.color=never test-compile -pl service/api -am -DskipTests', grants), undefined);
  assert.equal(matchValidationGrant('mvn -B -Dstyle.color=never test-compile && whoami', grants), undefined);
  assert.equal(matchValidationGrant('./mvnw -B -Dstyle.color=never test-compile -pl service/api -am', grants), undefined);
  assert.equal(matchValidationGrant('/tmp/worktree/mvn -B -Dstyle.color=never test-compile -pl service/api -am', grants), undefined);
  assert.equal(matchValidationGrant('mvnw -B -Dstyle.color=never deploy', grants), undefined);
  assert.deepEqual(createValidationGrants(['compile'], { ...config, trusted: false }), []);
});
