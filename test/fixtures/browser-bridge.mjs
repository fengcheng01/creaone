import { randomUUID } from 'node:crypto';

export const screenshot = 'data:image/png;base64,c2NyZWVuc2hvdA==';

export function memoryBrowser(options = {}) {
  const states = new Map();
  const work = new Map();
  const temporary = new Map();
  const closed = [];
  const revealed = [];
  function save(id, patch) {
    const state = { sessionId: id, supported: true, mode: 'work', isOpen: false, isVisible: false,
      url: '', title: '', handoffRequired: false, handoffReason: null, lastObservationId: null,
      screenshotDataUrl: null, elements: [], error: null, ...states.get(id), ...patch, updatedAt: new Date().toISOString() };
    states.set(id, state);
    return state;
  }
  function storage(id) {
    if (states.get(id).mode === 'work') return work;
    if (!temporary.has(id)) temporary.set(id, new Map());
    return temporary.get(id);
  }
  return {
    closed, work, temporary, storage, revealed,
    async open(id, mode, url) {
      return save(id, { mode, url, isOpen: true, title: '测试页面', lastObservationId: null, screenshotDataUrl: null, elements: [],
        handoffReason: new URL(url).pathname === '/login' ? '页面需要人工登录' : null });
    },
    async observe(id, mode) {
      if (states.get(id)?.mode !== mode) return save(id, { mode, isOpen: false, url: '', title: '',
        lastObservationId: null, screenshotDataUrl: null, elements: [] });
      return save(id, { lastObservationId: randomUUID(), screenshotDataUrl: screenshot,
        elements: [{ targetId: 'button', role: 'button', name: '提交', tag: 'button' }] });
    },
    async read(id, _mode, options = {}) {
      const state = states.get(id);
      const text = '# 项目详情\n修复登录问题';
      const query = options.query?.trim();
      const needle = query?.toLocaleLowerCase();
      const allMatches = query
        ? [...text.toLocaleLowerCase().matchAll(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu'))]
          .map(match => ({
            offset: Array.from(text.slice(0, match.index)).length,
            length: Array.from(match[0]).length,
            snippet: text,
          }))
        : undefined;
      const matchOffset = options.matchOffset ?? 0;
      const matches = allMatches?.slice(matchOffset, matchOffset + 20);
      return {
        url: state?.url ?? '', title: state?.title ?? '', text, viewportText: text, viewportOffset: 0,
        snapshotId: 'read-snapshot', capturedAt: '2026-12-16T00:00:00.000Z',
        includesValues: options.includeValues === true, redactions: [], offset: 0,
        totalChars: 13, nextOffset: null, sourceTruncated: false,
        headings: [{ text: '项目详情', level: 1, offset: 0 }],
        links: [{ text: '详情', url: 'https://example.test/issue/42', offset: null }],
        ...(matches ? {
          matches, matchCount: allMatches.length,
          nextMatchOffset: matchOffset + matches.length < allMatches.length ? matchOffset + matches.length : null,
        } : {}),
      };
    },
    async scrollTo(id, _mode, options) {
      revealed.push({ id, ...options });
      return save(id, { lastObservationId: null, screenshotDataUrl: null, elements: [] });
    },
    async act(id, _mode, action, signal) {
      // 默认视为输入已交给页面；用例可以通过 act 选项把结果改写成结果未知、未发出或直接抛错。
      const outcome = await options.act?.(id, action, states.get(id), signal);
      if (outcome instanceof Error) throw outcome;
      // page：随这次动作一起变化的页面状态（例如需要人工处理的原因）。
      const { page = {}, ...receipt } = outcome ?? { state: 'dispatched' };
      return save(id, {
        lastObservationId: null, screenshotDataUrl: null, elements: [], ...page,
        lastAction: { action: action.action, at: new Date().toISOString(), ...receipt },
      });
    },
    async setVisibility(id, _mode, visible) { return save(id, { isVisible: visible }); },
    async requestHumanHandoff(id) { return save(id, { isVisible: true, lastObservationId: null, screenshotDataUrl: null, elements: [] }); },
    async resolveHandoff(id) { return save(id, { handoffReason: null }); },
    async clearWorkStorage() { work.clear(); },
    async closePage(id, mode) {
      const closed = save(id, {
        mode, isOpen: false, isVisible: false, url: '', title: '', handoffReason: null,
        lastObservationId: null, screenshotDataUrl: null, elements: [], error: null, lastAction: undefined,
      });
      if (mode === 'ephemeral') temporary.delete(id);
      return closed;
    },
    async closeSession(id) { states.delete(id); temporary.delete(id); closed.push(id); },
  };
}
