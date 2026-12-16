import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderRequestLimiter } from '../src/runtime/models.ts';

test('供应商额度限制后台并发并为前台主对话保留名额', async () => {
  const limiter = new ProviderRequestLimiter({ total: 4, background: 3 });
  const signal = new AbortController().signal;
  const background = await Promise.all([
    limiter.acquire('provider-a', 'background', signal),
    limiter.acquire('provider-a', 'background', signal),
    limiter.acquire('provider-a', 'background', signal),
  ]);
  let fourthStarted = false;
  const fourth = limiter.acquire('provider-a', 'background', signal).then(release => {
    fourthStarted = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(fourthStarted, false);

  const foreground = await limiter.acquire('provider-a', 'foreground', signal);
  const otherProvider = await limiter.acquire('provider-b', 'background', signal);
  assert.equal(fourthStarted, false);
  foreground();
  background[0]();
  const releaseFourth = await fourth;
  assert.equal(fourthStarted, true);

  background[0]();
  otherProvider();
  releaseFourth();
  background[1]();
  background[2]();
});

test('后台或前台等待名额时都能按取消信号退出，不泄漏队列项', async () => {
  const limiter = new ProviderRequestLimiter({ total: 2, background: 1 });
  const active = await limiter.acquire('provider', 'background', new AbortController().signal);
  const controller = new AbortController();
  const waiting = limiter.acquire('provider', 'background', controller.signal);
  controller.abort(new Error('用户停止任务'));
  await assert.rejects(waiting, /用户停止任务/u);
  active();

  const foregroundLimiter = new ProviderRequestLimiter({ total: 1 });
  const foreground = await foregroundLimiter.acquire('provider', 'foreground', new AbortController().signal);
  const foregroundController = new AbortController();
  const foregroundWaiting = foregroundLimiter.acquire('provider', 'foreground', foregroundController.signal);
  foregroundController.abort(new Error('会话已中止'));
  await assert.rejects(foregroundWaiting, /会话已中止/u);
  foreground();
});
