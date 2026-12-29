import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildUnifiedModelOptionGroups,
  decodeUnifiedModelOptionValue,
  encodeUnifiedModelOptionValue,
  formatWorkflowFailureBanner,
  formatWorkflowRouteBadge,
  inspectUnifiedModelSelection,
  resolveCurrentUnifiedOptionValue,
  sanitizeUnifiedSelection,
} from '../src/utils/unifiedModelSelection.ts';

const harnesses = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    available: true,
    authenticated: true,
    defaultModel: 'deepseek-flash',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek Flash', isDefault: true, supportedReasoningLevels: ['low', 'high'] },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    ],
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    available: true,
    authenticated: true,
    defaultModel: 'qwen-coder',
    models: [{ id: 'qwen-coder', label: 'Qwen Coder', isDefault: true }],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    version: '2.0.0',
    available: true,
    authenticated: true,
    defaultModel: '',
    models: [],
  },
];

const connections = [
  {
    id: 'automatic:claude-code:p-mimo',
    providerId: 'p-mimo',
    providerName: 'MiMo',
    name: 'MiMo',
    automatic: true,
    protocol: 'anthropic-messages',
    upstreamProtocol: 'openai-chat-completions',
    baseUrl: 'https://mimo.example/v1',
    authMode: 'bearer',
    revision: 'rev-1',
    models: ['mimo-v2.6-flash', 'same-model'],
    hasApiKey: true,
    supportedHarnesses: ['claude-code', 'pi'],
  },
  {
    id: 'automatic:claude-code:p-b',
    providerId: 'p-b',
    providerName: 'VendorB',
    name: 'VendorB',
    automatic: true,
    protocol: 'anthropic-messages',
    upstreamProtocol: 'anthropic-messages',
    baseUrl: 'https://b.example/v1',
    authMode: 'x-api-key',
    revision: 'rev-2',
    models: ['same-model'],
    hasApiKey: true,
    supportedHarnesses: ['claude-code', 'pi'],
  },
  {
    id: 'automatic:openai-chat-completions:p-oc',
    providerId: 'p-oc',
    providerName: 'OC-Chat',
    name: 'OC-Chat',
    automatic: true,
    protocol: 'openai-chat-completions',
    upstreamProtocol: 'openai-chat-completions',
    baseUrl: 'https://oc.example/v1',
    authMode: 'bearer',
    revision: 'rev-3',
    models: ['oc-model'],
    hasApiKey: true,
    supportedHarnesses: ['opencode', 'mimo-code'],
  },
];

test('统一分组区分 Agent 默认／原生配置与 CreaOne 模型，且同名模型跨厂商唯一区分', () => {
  const groups = buildUnifiedModelOptionGroups({
    harnessId: 'claude-code',
    harnesses,
    models: [],
    connections,
  });
  assert.deepEqual(groups.map(g => g.label), ['Agent 默认／原生配置', 'CreaOne 模型']);
  const creaoneOpts = groups[1].options;
  const sameA = creaoneOpts.find(o => o.modelId === 'same-model' && o.providerName === 'MiMo');
  const sameB = creaoneOpts.find(o => o.modelId === 'same-model' && o.providerName === 'VendorB');
  assert.ok(sameA && sameB);
  assert.notEqual(sameA.value, sameB.value);
  assert.deepEqual(decodeUnifiedModelOptionValue(sameA.value), {
    modelSource: 'creaone',
    sharedConnectionId: 'automatic:claude-code:p-mimo',
    modelId: 'same-model',
  });
  assert.deepEqual(decodeUnifiedModelOptionValue(sameB.value), {
    modelSource: 'creaone',
    sharedConnectionId: 'automatic:claude-code:p-b',
    modelId: 'same-model',
  });
});

test('不支持共享模型的引擎不显示 CreaOne 分组；OpenCode 2.x 禁用共享项', () => {
  const qwenGroups = buildUnifiedModelOptionGroups({
    harnessId: 'qwen-code',
    harnesses,
    models: [],
    connections,
  });
  assert.equal(qwenGroups.length, 1);
  assert.equal(qwenGroups[0].id, 'native');

  const ocGroups = buildUnifiedModelOptionGroups({
    harnessId: 'opencode',
    harnesses,
    models: [],
    connections,
  });
  const sharedGroup = ocGroups.find(g => g.id === 'creaone');
  assert.ok(sharedGroup);
  assert.ok(sharedGroup.options.every(o => o.disabled));
});

test('P1-1：正反向歧义旧配置均阻断且不误显示原生，无歧义继承与后端解析一致', () => {
  const groups = buildUnifiedModelOptionGroups({
    harnessId: 'claude-code',
    harnesses,
    models: [],
    connections,
  });
  // 正向复现：引擎无默认共享连接，旧配置 inherit + mimo-v2.6-flash（存在于 MiMo 共享连接中）
  const ambiguous = {
    harnessId: 'claude-code',
    modelSource: 'inherit',
    modelId: 'mimo-v2.6-flash',
  };
  assert.equal(resolveCurrentUnifiedOptionValue(ambiguous, groups, harnesses, connections), '');
  const ambiguousStatus = inspectUnifiedModelSelection(ambiguous, harnesses, connections);
  assert.equal(ambiguousStatus.kind, 'ambiguous_source');
  assert.equal(ambiguousStatus.tone, 'error');

  // 反向复现：引擎已配默认共享连接（含 deepseek-flash），旧配置 inherit + 同名原生模型 deepseek-flash
  const harnessesWithDefaultShared = harnesses.map(h =>
    h.id === 'claude-code'
      ? { ...h, sharedConnectionId: 'automatic:claude-code:p-ds-shared', sharedModelId: 'mimo-v2.6-flash' }
      : h);
  const connectionsWithDsShared = [
    ...connections,
    {
      id: 'automatic:claude-code:p-ds-shared',
      providerId: 'p-ds-shared',
      providerName: 'DS-Shared',
      name: 'DS-Shared',
      automatic: true,
      protocol: 'anthropic-messages',
      upstreamProtocol: 'openai-chat-completions',
      baseUrl: 'https://ds-shared.example/v1',
      authMode: 'bearer',
      revision: 'rev-ds',
      models: ['deepseek-flash', 'mimo-v2.6-flash'],
      hasApiKey: true,
      supportedHarnesses: ['claude-code'],
    },
  ];
  const groupsWithDs = buildUnifiedModelOptionGroups({
    harnessId: 'claude-code',
    harnesses: harnessesWithDefaultShared,
    models: [],
    connections: connectionsWithDsShared,
  });
  const reverseAmbiguous = {
    harnessId: 'claude-code',
    modelSource: 'inherit',
    modelId: 'deepseek-flash',
  };
  assert.equal(
    resolveCurrentUnifiedOptionValue(reverseAmbiguous, groupsWithDs, harnessesWithDefaultShared, connectionsWithDsShared),
    '',
  );
  const reverseStatus = inspectUnifiedModelSelection(reverseAmbiguous, harnessesWithDefaultShared, connectionsWithDsShared);
  assert.equal(reverseStatus.kind, 'ambiguous_source');
  assert.equal(reverseStatus.tone, 'error');

  // 无歧义继承：仅在默认共享连接中存在且不在原生列表
  const unambiguousShared = {
    harnessId: 'claude-code',
    modelSource: 'inherit',
    modelId: 'mimo-v2.6-flash',
  };
  const connsOnlyDefaultMimo = connectionsWithDsShared.filter(c => c.id !== 'automatic:claude-code:p-mimo');
  const groupsOnlyDefaultMimo = buildUnifiedModelOptionGroups({
    harnessId: 'claude-code',
    harnesses: harnessesWithDefaultShared,
    models: [],
    connections: connsOnlyDefaultMimo,
  });
  assert.equal(
    resolveCurrentUnifiedOptionValue(unambiguousShared, groupsOnlyDefaultMimo, harnessesWithDefaultShared, connsOnlyDefaultMimo),
    encodeUnifiedModelOptionValue({
      source: 'creaone',
      sharedConnectionId: 'automatic:claude-code:p-ds-shared',
      modelId: 'mimo-v2.6-flash',
    }),
  );
  assert.equal(
    inspectUnifiedModelSelection(unambiguousShared, harnessesWithDefaultShared, connsOnlyDefaultMimo).kind,
    'inherit_creaone',
  );

  const deletedConn = {
    harnessId: 'claude-code',
    modelSource: 'creaone',
    sharedConnectionId: 'automatic:claude-code:missing',
    modelId: 'mimo-v2.6-flash',
  };
  assert.equal(inspectUnifiedModelSelection(deletedConn, harnesses, connections).kind, 'invalid_connection');

  const native = {
    harnessId: 'claude-code',
    modelSource: 'native',
    modelId: 'deepseek-flash',
  };
  assert.equal(inspectUnifiedModelSelection(native, harnesses, connections).kind, 'native_unverified');
});

test('切换至不支持思考等级的桥接共享模型时自动清理 reasoning，脱敏徽章与错误横幅准确', () => {
  const sanitized = sanitizeUnifiedSelection(
    {
      harnessId: 'claude-code',
      modelSource: 'creaone',
      sharedConnectionId: 'automatic:claude-code:p-mimo',
      modelId: 'mimo-v2.6-flash',
      reasoning: 'high',
    },
    harnesses,
    [],
    connections,
  );
  assert.equal(sanitized.reasoning, undefined);
  assert.equal(
    formatWorkflowRouteBadge(
      {
        harnessId: 'claude-code',
        modelSource: 'creaone',
        sharedConnectionId: 'automatic:claude-code:p-mimo',
        modelId: 'mimo-v2.6-flash',
      },
      connections,
    ),
    'CreaOne · MiMo',
  );
  assert.match(formatWorkflowFailureBanner('model_mismatch')?.title ?? '', /HTTP 400/u);
  assert.match(formatWorkflowFailureBanner('auth')?.title ?? '', /401\/403/u);
  assert.equal(
    encodeUnifiedModelOptionValue({ source: 'native', modelId: '' }),
    'native::',
  );
});
