import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import {
  DEFAULT_FALLBACK_TITLE, deriveFallbackSessionTitle, formatSessionTitleContext, isContinuationInstruction,
  sanitizeSessionTitle, SessionTitleService, shouldUseDeterministicSessionTitle,
} from '../src/runtime/session-title.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

function withStore(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-title-')));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return store;
}

const usage = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 6, text: 6, reasoning: 0 },
};

function titleResponse(text) {
  return { content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
}

test('sanitizeSessionTitle 先去尾部标点再剥引号，「标题」。不残留右引号', () => {
  assert.equal(sanitizeSessionTitle('「修复登录」。'), '修复登录');
  assert.equal(sanitizeSessionTitle('「修复登录。」'), '修复登录');
  assert.equal(sanitizeSessionTitle('"修复登录 bug"。'), '修复登录 bug');
  assert.equal(sanitizeSessionTitle('修复登录 bug」'), '修复登录 bug');
  assert.equal(sanitizeSessionTitle('修复登录\n  遮挡  。'), '修复登录 遮挡');
  assert.equal(sanitizeSessionTitle('超长标题'.repeat(30)).length, 80);
});

test('deriveFallbackSessionTitle 提取首行或首句，多行提示词不混入正文', () => {
  // 多行需求：仅取首行（ISS-3 回归用例）
  assert.equal(deriveFallbackSessionTitle('## 修复登录 bug\n\n更多说明与细节', ''), '修复登录 bug');
  assert.equal(deriveFallbackSessionTitle('# 修复底部遮挡与模型上下文窗口', ''), '修复底部遮挡与模型上下文窗口');
  // 首句提取：句号/分号后不混入
  assert.equal(deriveFallbackSessionTitle('修复登录问题。还有性能优化。', ''), '修复登录问题');
  // 列表符、代码块标记与强调标记剥离
  assert.equal(deriveFallbackSessionTitle('- **补齐** `context-window` 解析\n- 第二项', ''), '补齐 context-window 解析');
  // 超出 32 字截断并追加省略号
  const long = deriveFallbackSessionTitle('修复对话框底部非全屏遮挡问题并同步模型上下文窗口来源展示与手动覆盖能力', '');
  assert.equal([...long].length, 33);
  assert.ok(long.endsWith('…'));
  // 空需求回退语义化标题，严禁回退为「新会话」
  assert.equal(deriveFallbackSessionTitle('', '附件分析'), '附件分析');
  assert.equal(deriveFallbackSessionTitle('   \n ``` \n ', '工作区代码审测'), '工作区代码审测');
  assert.equal(deriveFallbackSessionTitle('', ''), DEFAULT_FALLBACK_TITLE);
  assert.notEqual(deriveFallbackSessionTitle('', ''), '新会话');
  assert.notEqual(deriveFallbackSessionTitle('', '新会话'), '新会话');
});

test('简短单行需求确定性生成标题，长文本和多行请求才调用辅助模型', () => {
  assert.equal(shouldUseDeterministicSessionTitle('你好'), true);
  assert.equal(shouldUseDeterministicSessionTitle('修复登录问题。还有性能优化。'), true);
  assert.equal(shouldUseDeterministicSessionTitle('', '附件分析'), true);
  assert.equal(shouldUseDeterministicSessionTitle(
    '请分析这次跨平台迁移中多个模块的兼容性、并发边界、失败恢复与回归验证范围'), false);
  assert.equal(shouldUseDeterministicSessionTitle(
    '请分析这次跨平台迁移中多个模块的兼容性、并发边界、失败恢复与回归验证范围', '协同编排任务'), false);
  assert.equal(shouldUseDeterministicSessionTitle('第一行\n第二行'), false);
});

test('承接性指令不直接作为标题，带上下文时从最近用户任务提炼', () => {
  assert.equal(isContinuationInstruction('请继续执行上面尚未完成的任务'), true);
  assert.equal(isContinuationInstruction('继续完成'), true);
  assert.equal(isContinuationInstruction('按上面的方案继续'), true);
  assert.equal(isContinuationInstruction('继续优化登录页性能'), false);
  assert.equal(isContinuationInstruction('你好'), false);
  assert.equal(shouldUseDeterministicSessionTitle('请继续执行上面尚未完成的任务'), false);
  assert.equal(shouldUseDeterministicSessionTitle('继续优化登录页性能'), true);
  const context = '用户：开发 OMP 原生适配器\n助手：已完成 RPC 握手分析';
  assert.equal(deriveFallbackSessionTitle('请继续执行上面尚未完成的任务', '', context), '开发 OMP 原生适配器');
  assert.equal(deriveFallbackSessionTitle('请继续执行上面尚未完成的任务', ''), '继续任务');
});

test('formatSessionTitleContext 保留最近有序对话并跳过当前消息', () => {
  const events = [
    { id: '1', sessionId: 's', seq: 1, role: 'user', type: 'user_message', payload: { content: '开发 OMP 原生适配器' }, createdAt: '' },
    { id: '2', sessionId: 's', seq: 2, role: 'assistant', type: 'assistant_message', payload: { content: '已开始实现' }, createdAt: '' },
    { id: '3', sessionId: 's', seq: 3, role: 'user', type: 'user_message', payload: { content: '请继续执行上面尚未完成的任务' }, createdAt: '' },
  ];
  assert.equal(formatSessionTitleContext(events, '请继续执行上面尚未完成的任务'),
    '用户：开发 OMP 原生适配器\n助手：已开始实现');
});

test('首条消息立即写临时标题，后台提炼完成后替换并锁定，同会话不重复请求模型', async t => {
  const store = withStore(t);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'native' });
  const published = [];
  const gate = Promise.withResolvers();
  let modelCalls = 0;
  let lastPrompt = '';
  const mockModel = new MockLanguageModelV3({
    doGenerate: async options => {
      modelCalls += 1;
      lastPrompt = JSON.stringify(options);
      await gate.promise;
      return titleResponse('OMP 原生适配器开发');
    },
  });
  const service = new SessionTitleService({
    store,
    models: {
      utility: () => ({ id: 'utility-model', provider: { id: 'utility-provider' } }),
      connect: () => mockModel,
    },
    publish: (type, data) => published.push({ type, data }),
  });
  const context = '用户：开发 OMP 原生适配器\n助手：已完成 RPC 握手分析';
  const task = service.prime(session.id, {
    prompt: '请继续执行上面尚未完成的任务',
    context,
  });
  // prime 同步写入本地临时标题，不等待辅助模型返回。
  assert.equal(store.session(session.id).title, '开发 OMP 原生适配器');
  assert.equal(store.isSessionTitleAuto(session.id), true);
  assert.deepEqual(published.map(item => item.data.title), ['开发 OMP 原生适配器']);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(modelCalls, 1);
  assert.match(lastPrompt, /开发 OMP 原生适配器/u);
  assert.match(lastPrompt, /请继续执行上面尚未完成的任务/u);

  gate.resolve();
  await task;
  assert.equal(store.session(session.id).title, 'OMP 原生适配器开发');
  assert.equal(store.isSessionTitleAuto(session.id), false);
  assert.deepEqual(published.map(item => item.data.title), ['开发 OMP 原生适配器', 'OMP 原生适配器开发']);
  assert.deepEqual(published.map(item => item.type), ['session_title_updated', 'session_title_updated']);

  await service.prime(session.id, { prompt: '续发消息不应再次生成标题' });
  assert.equal(modelCalls, 1);
  assert.equal(store.session(session.id).title, 'OMP 原生适配器开发');
  assert.equal(published.length, 2);
});

test('后台提炼期间用户手动改名后绝不覆盖', async t => {
  const store = withStore(t);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'native' });
  const published = [];
  const gate = Promise.withResolvers();
  const mockModel = new MockLanguageModelV3({
    doGenerate: async () => {
      await gate.promise;
      return titleResponse('不应覆盖的模型标题');
    },
  });
  const service = new SessionTitleService({
    store,
    models: {
      utility: () => ({ id: 'utility-model', provider: { id: 'utility-provider' } }),
      connect: () => mockModel,
    },
    publish: (type, data) => published.push({ type, data }),
  });
  const task = service.prime(session.id, {
    prompt: '请分析跨平台迁移中多个模块的兼容性、并发边界、失败恢复与回归验证范围',
  });
  assert.equal(published.length, 1);
  store.updateSession(session.id, { title: '用户手动命名' });
  gate.resolve();
  await task;
  assert.equal(store.session(session.id).title, '用户手动命名');
  assert.equal(store.isSessionTitleAuto(session.id), false);
  assert.deepEqual(published.map(item => item.data.title).length, 1);
});

test('辅助模型未配置或失败时保留本地提炼标题并锁定，不影响主任务', async t => {
  const prompt = '请分析这次跨平台迁移中多个模块的兼容性、并发边界、失败恢复与回归验证范围';
  const expected = deriveFallbackSessionTitle(prompt, '');
  for (const mode of ['no-models', 'no-utility', 'generate-fails']) {
    const store = withStore(t);
    const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'native' });
    const published = [];
    const models = mode === 'no-models' ? undefined : {
      utility: () => mode === 'no-utility' ? undefined : ({ id: 'utility-model', provider: { id: 'utility-provider' } }),
      connect: () => new MockLanguageModelV3({ doGenerate: async () => { throw new Error('辅助模型不可用'); } }),
    };
    const service = new SessionTitleService({
      store,
      ...(models ? { models } : {}),
      publish: (type, data) => published.push({ type, data }),
    });
    await service.prime(session.id, { prompt });
    assert.equal(store.session(session.id).title, expected, mode);
    assert.equal(store.isSessionTitleAuto(session.id), false, mode);
    assert.deepEqual(published.map(item => item.data.title), [expected], mode);
  }
  const store = withStore(t);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'native' });
  const service = new SessionTitleService({ store, publish: () => {} });
  await service.prime(session.id, {
    prompt: '请继续执行上面尚未完成的任务',
    context: '用户：开发 OMP 原生适配器\n助手：已开始实现',
  });
  assert.equal(store.session(session.id).title, '开发 OMP 原生适配器');
  assert.equal(store.isSessionTitleAuto(session.id), false);
});
