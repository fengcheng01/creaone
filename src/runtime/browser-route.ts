import { isDesktopBrowserApp } from '../../common/computer-use.ts';

/**
 * 任务级浏览器路由与目标一致性边界：
 * - 明确指定本机 Edge/Chrome/Safari/Firefox 等真实浏览器时，锁定该浏览器目标，禁止擅自切换到工作浏览器或其他浏览器；
 * - 明确指定 CreaOne 工作浏览器时，锁定工作浏览器，禁止擅自改用本机真实浏览器；
 * - 仅在未明确指定时进入自动选择（常规网页优先工作浏览器，遵守现有授权与隔离边界）。
 */

export type DesktopBrowserBrand =
  | 'edge'
  | 'chrome'
  | 'safari'
  | 'firefox'
  | 'arc'
  | 'brave'
  | 'opera'
  | 'vivaldi'
  | 'any_desktop_browser';

export interface TaskBrowserRoute {
  mode: 'desktop_browser' | 'work_browser' | 'auto';
  desktopBrowser?: DesktopBrowserBrand;
  targetLabel: string;
  source: 'user_prompt' | 'inherited' | 'session_preference' | 'auto';
  /** 用户本轮明确排除了 CreaOne 工作浏览器时为 true，宿主层不得重新选回工作浏览器。 */
  excludedWorkBrowser?: boolean;
  /** 用户本轮明确排除了一个或多个本机真实浏览器时记录在此。 */
  excludedDesktopBrowsers?: DesktopBrowserBrand[];
}

/** 判断路由是否带有需要宿主/提示词严格遵守的正向锁定或排除约束。 */
export function hasTaskBrowserRouteConstraint(route: TaskBrowserRoute | undefined): boolean {
  return Boolean(
    route && (route.mode !== 'auto' || route.excludedWorkBrowser || (route.excludedDesktopBrowsers?.length ?? 0) > 0),
  );
}

const brandLabels: Readonly<Record<DesktopBrowserBrand, string>> = Object.freeze({
  edge: 'Microsoft Edge',
  chrome: 'Google Chrome',
  safari: 'Safari',
  firefox: 'Firefox',
  arc: 'Arc',
  brave: 'Brave',
  opera: 'Opera',
  vivaldi: 'Vivaldi',
  any_desktop_browser: '本机真实浏览器',
});

const brandMatchers: Readonly<Record<Exclude<DesktopBrowserBrand, 'any_desktop_browser'>, readonly string[]>> = Object.freeze({
  edge: ['msedge', 'microsoft.edgemac', 'microsoft edge'],
  chrome: ['chrome.exe', 'com.google.chrome', 'chromium', 'google chrome'],
  safari: ['com.apple.safari', 'safari'],
  firefox: ['firefox', 'org.mozilla.firefox'],
  arc: ['arc.exe', 'company.thebrowser.browser'],
  brave: ['brave', 'com.brave.browser'],
  opera: ['opera', 'com.operasoftware.opera'],
  vivaldi: ['vivaldi', 'com.vivaldi.vivaldi'],
});

const explicitWorkBrowserPattern = /(?:creaone\s*工作浏览器|工作浏览器|内置浏览器|隔离浏览器|work\s*browser|browser_\*)/giu;

// 严防误伤常见技术词（如 edge case / border edge / chrome devtools protocol）。
const desktopBrowserBrandPatterns: ReadonlyArray<readonly [Exclude<DesktopBrowserBrand, 'any_desktop_browser'>, RegExp]> = [
  ['edge', /(?:microsoft\s+edge|msedge(?:\.exe)?|edge\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到|检查|基于)\s*edge\b|\bedge\s*(?:里|中|上)\b)/giu],
  ['chrome', /(?:google\s+chrome|chrome\.exe|chrome\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到|检查|基于)\s*chrome\b(?!\s*devtools\s*protocol)|\bchrome\s*(?:里|中|上)\b)/giu],
  ['safari', /(?:safari\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到|检查|基于)\s*safari\b|\bsafari\s*(?:里|中|上)\b)/giu],
  ['firefox', /(?:火狐\s*(?:浏览器|窗口)?|firefox\s*(?:浏览器|窗口|标签页)?)/giu],
  ['arc', /(?:arc\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*arc\s*(?:浏览器|里|中))/giu],
  ['brave', /(?:brave\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*brave\b)/giu],
  ['opera', /(?:opera\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*opera\b)/giu],
  ['vivaldi', /(?:vivaldi\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*vivaldi\b)/giu],
];

const genericDesktopBrowserPattern = /(?:已打开的(?:真实|本机|本地|桌面)?浏览器|我(?:正在用|打开)的浏览器|真实(?:桌面)?浏览器|电脑(?:上|里)?的?浏览器|本地浏览器|本机浏览器|桌面浏览器|外部浏览器|系统浏览器|默认浏览器|\b(?:local|system|desktop|native)\s+browser\b)/giu;

const clausePunctuationSplit = /[,，;；。!！?？\n]+/u;
const clausePivotSplit = /(?=(?:改用|改为|换成|换用|转用|而是|但是|但(?!是)|而用|请使用|请用|直接用|然后使用|然后用|instead\s+of\b))/iu;
const leadingNegationPattern = /(?:不要再?|别再?|不用|不使用|勿用|禁止(?:使用|用)?|并非|不是|而非|而不是|切勿|避免|排除|don'?t\s+(?:use|open)|do\s+not\s+(?:use|open)|not\s+(?:the\s+|using\s+)?|avoid|instead\s+of)/iu;
const resetBrowserRoutePattern = /(?:恢复自动(?:选择)?浏览器|取消浏览器锁定|解除浏览器锁定|不再锁定浏览器)/iu;

type PositiveMention =
  | { kind: 'brand'; brand: Exclude<DesktopBrowserBrand, 'any_desktop_browser'>; index: number }
  | { kind: 'work_browser'; index: number }
  | { kind: 'any_desktop_browser'; index: number };

interface NegatedTargets {
  workBrowser: boolean;
  anyDesktopBrowser: boolean;
  brands: Set<Exclude<DesktopBrowserBrand, 'any_desktop_browser'>>;
}

function splitRouteClauses(text: string): string[] {
  const result: string[] = [];
  for (const part of text.split(clausePunctuationSplit)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    for (const sub of trimmed.split(clausePivotSplit)) {
      const cleaned = sub.trim();
      if (cleaned) result.push(cleaned);
    }
  }
  return result;
}

function hasLeadingNegation(clause: string, matchIndex: number): boolean {
  const lead = clause.slice(0, matchIndex);
  return leadingNegationPattern.test(lead);
}

function matchAllFresh(pattern: RegExp, text: string): RegExpExecArray[] {
  const regex = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  const matches: RegExpExecArray[] = [];
  let current: RegExpExecArray | null;
  while ((current = regex.exec(text)) !== null) {
    matches.push(current);
    if (current[0].length === 0) regex.lastIndex += 1;
  }
  return matches;
}

function isRouteNegated(route: TaskBrowserRoute, negated: NegatedTargets): boolean {
  if (route.mode === 'work_browser') return negated.workBrowser;
  if (route.mode === 'desktop_browser') {
    if (negated.anyDesktopBrowser) return true;
    if (route.desktopBrowser && route.desktopBrowser !== 'any_desktop_browser') {
      return negated.brands.has(route.desktopBrowser);
    }
  }
  return false;
}

/** 解析本轮任务的浏览器路由目标；支持否定语境、多子句切换与同会话续发继承。 */
export function resolveTaskBrowserRoute(input: {
  userText?: string;
  preferWorkBrowser?: boolean;
  previousRoute?: TaskBrowserRoute;
}): TaskBrowserRoute {
  const text = (input.userText ?? '').trim();
  const negated: NegatedTargets = {
    workBrowser: false,
    anyDesktopBrowser: false,
    brands: new Set(),
  };
  const positives: PositiveMention[] = [];
  let explicitReset = false;

  if (text) {
    explicitReset = resetBrowserRoutePattern.test(text);
    let offset = 0;
    for (const clause of splitRouteClauses(text)) {
      const clausePositives: PositiveMention[] = [];
      let clauseHasPositiveBrand = false;

      // 1. 扫描具体浏览器品牌
      for (const [brand, pattern] of desktopBrowserBrandPatterns) {
        for (const match of matchAllFresh(pattern, clause)) {
          const matchIndex = match.index ?? 0;
          if (hasLeadingNegation(clause, matchIndex)) {
            negated.brands.add(brand);
          } else {
            clauseHasPositiveBrand = true;
            clausePositives.push({ kind: 'brand', brand, index: offset + matchIndex });
          }
        }
      }

      // 2. 扫描显式工作浏览器表达
      for (const match of matchAllFresh(explicitWorkBrowserPattern, clause)) {
        const matchIndex = match.index ?? 0;
        if (hasLeadingNegation(clause, matchIndex)) {
          negated.workBrowser = true;
        } else {
          clausePositives.push({ kind: 'work_browser', index: offset + matchIndex });
        }
      }

      // 3. 扫描通用桌面/本地浏览器表达；同子句已有正向品牌时，具体品牌优先替代通用词
      for (const match of matchAllFresh(genericDesktopBrowserPattern, clause)) {
        const matchIndex = match.index ?? 0;
        if (hasLeadingNegation(clause, matchIndex)) {
          negated.anyDesktopBrowser = true;
        } else if (!clauseHasPositiveBrand) {
          clausePositives.push({ kind: 'any_desktop_browser', index: offset + matchIndex });
        }
      }

      clausePositives.sort((a, b) => a.index - b.index);
      positives.push(...clausePositives);
      offset += clause.length + 1;
    }
  }

  // 若用户本轮给出了明确的正向目标，取最后一个（例如「不要用 Edge，改用工作浏览器」或「先说 Edge 后改用 Chrome」）
  if (positives.length > 0) {
    const selected = positives[positives.length - 1];
    if (selected.kind === 'brand') {
      return {
        mode: 'desktop_browser',
        desktopBrowser: selected.brand,
        targetLabel: brandLabels[selected.brand],
        source: 'user_prompt',
      };
    }
    if (selected.kind === 'work_browser') {
      return {
        mode: 'work_browser',
        targetLabel: 'CreaOne 工作浏览器',
        source: 'user_prompt',
      };
    }
    return {
      mode: 'desktop_browser',
      desktopBrowser: 'any_desktop_browser',
      targetLabel: brandLabels.any_desktop_browser,
      source: 'user_prompt',
    };
  }

  // 若未明确指定新目标且未显式重置锁定，沿用同会话上一轮显式锁定的目标与排除约束
  const previous = !explicitReset
    && input.previousRoute
    && (input.previousRoute.source === 'user_prompt' || input.previousRoute.source === 'inherited')
    ? input.previousRoute
    : undefined;
  const hasNewNegation = negated.workBrowser || negated.anyDesktopBrowser || negated.brands.size > 0;
  const currentExcludedDesktop: DesktopBrowserBrand[] = negated.anyDesktopBrowser
    ? ['any_desktop_browser']
    : [...negated.brands];
  const mergedDesktopExclusionsSet = new Set<DesktopBrowserBrand>([
    ...(previous?.excludedDesktopBrowsers ?? []),
    ...currentExcludedDesktop,
  ]);
  const mergedExcludedDesktop: DesktopBrowserBrand[] = mergedDesktopExclusionsSet.has('any_desktop_browser')
    ? ['any_desktop_browser']
    : [...mergedDesktopExclusionsSet];
  const mergedExcludedWork = Boolean(negated.workBrowser || previous?.excludedWorkBrowser);

  if (previous && previous.mode !== 'auto' && !isRouteNegated(previous, negated)) {
    return {
      ...previous,
      source: 'inherited',
      ...(previous.mode !== 'work_browser' && mergedExcludedWork ? { excludedWorkBrowser: true } : {}),
      ...(mergedExcludedDesktop.length > 0 ? { excludedDesktopBrowsers: mergedExcludedDesktop } : {}),
    };
  }

  const hasPreviousExclusion = Boolean(
    previous && (previous.excludedWorkBrowser || (previous.excludedDesktopBrowsers?.length ?? 0) > 0),
  );
  if (hasNewNegation || hasPreviousExclusion) {
    const excludedLabels: string[] = [];
    if (mergedExcludedWork) excludedLabels.push('CreaOne 工作浏览器');
    for (const brand of mergedExcludedDesktop) excludedLabels.push(brandLabels[brand]);
    return {
      mode: 'auto',
      targetLabel: `自动选择（已排除 ${excludedLabels.join('、')}）`,
      source: hasNewNegation ? 'user_prompt' : 'inherited',
      ...(mergedExcludedWork ? { excludedWorkBrowser: true } : {}),
      ...(mergedExcludedDesktop.length > 0 ? { excludedDesktopBrowsers: mergedExcludedDesktop } : {}),
    };
  }

  if (input.preferWorkBrowser) {
    return {
      mode: 'work_browser',
      targetLabel: 'CreaOne 工作浏览器',
      source: 'session_preference',
    };
  }
  return {
    mode: 'auto',
    targetLabel: '自动选择（常规网页优先 CreaOne 工作浏览器）',
    source: 'auto',
  };
}

/** 轻量会话级浏览器路由记忆（按最近使用淘汰，上限 500 条），供内置与外部 Agent 跨轮续发继承目标。 */
export class SessionBrowserRouteStore {
  private readonly routes = new Map<string, TaskBrowserRoute>();
  private readonly maxEntries: number;

  constructor(maxEntries = 500) {
    this.maxEntries = maxEntries;
  }

  get(sessionId: string): TaskBrowserRoute | undefined {
    return this.routes.get(sessionId);
  }

  resolveAndUpdate(sessionId: string, input: {
    userText?: string;
    preferWorkBrowser?: boolean;
  }): TaskBrowserRoute {
    const previousRoute = this.routes.get(sessionId);
    const resolved = resolveTaskBrowserRoute({ ...input, previousRoute });
    if (hasTaskBrowserRouteConstraint(resolved) && (resolved.source === 'user_prompt' || resolved.source === 'inherited')) {
      this.routes.delete(sessionId);
      this.routes.set(sessionId, resolved);
      if (this.routes.size > this.maxEntries) {
        const oldestKey = this.routes.keys().next().value;
        if (oldestKey !== undefined) this.routes.delete(oldestKey);
      }
    } else {
      this.routes.delete(sessionId);
    }
    return resolved;
  }

  delete(sessionId: string): void {
    this.routes.delete(sessionId);
  }
}

/** 判断目标桌面窗口是否属于指定的浏览器品牌。 */
export function matchesDesktopBrowserBrand(
  appId: string,
  appName: string,
  brand: DesktopBrowserBrand | undefined,
): boolean {
  if (!isDesktopBrowserApp(appId)) return false;
  if (!brand || brand === 'any_desktop_browser') return true;
  const haystack = `${appId} ${appName}`.toLowerCase();
  const patterns = brandMatchers[brand];
  return patterns.some(token => haystack.includes(token));
}

/** 宿主层硬校验：本轮是否允许调用 CreaOne 工作浏览器工具（browser_*）。 */
export function checkWorkBrowserToolAllowed(route: TaskBrowserRoute | undefined): string | undefined {
  if (!route) return undefined;
  if (route.excludedWorkBrowser) {
    return '本轮用户已明确排除「CreaOne 工作浏览器」，禁止重新选回工作浏览器工具；请如实反馈并按用户指定的其他方式处理，或等待用户确认。';
  }
  if (route.mode !== 'desktop_browser') return undefined;
  return `本轮任务已明确指定使用「${route.targetLabel}」，禁止擅自切换到 CreaOne 工作浏览器；`
    + `请继续使用桌面操作绑定该浏览器窗口。若「${route.targetLabel}」不可用或未获授权，请如实告知用户并等待指示。`;
}

/** 宿主层硬校验：本轮是否允许桌面操作绑定指定窗口。 */
export function checkDesktopBrowserTargetAllowed(
  route: TaskBrowserRoute | undefined,
  identity: { appId: string; appName: string },
): string | undefined {
  if (!route) return undefined;
  if (!isDesktopBrowserApp(identity.appId)) return undefined;
  if (route.excludedDesktopBrowsers?.length) {
    const blocked = route.excludedDesktopBrowsers.find(brand => matchesDesktopBrowserBrand(identity.appId, identity.appName, brand));
    if (blocked) {
      return `本轮用户已明确排除「${brandLabels[blocked]}」，禁止绑定或重新选回浏览器窗口「${identity.appName}」；请如实反馈并等待用户指示。`;
    }
  }
  if (route.mode === 'auto') return undefined;
  if (route.mode === 'work_browser') {
    return '本轮任务已锁定使用「CreaOne 工作浏览器」，禁止擅自改用本机真实桌面浏览器；'
      + '若工作浏览器不可用或被拒绝，请如实告知用户并等待指示。';
  }
  if (route.desktopBrowser && !matchesDesktopBrowserBrand(identity.appId, identity.appName, route.desktopBrowser)) {
    return `本轮任务已明确指定使用「${route.targetLabel}」，禁止擅自切换到其他浏览器窗口「${identity.appName}」；`
      + `若「${route.targetLabel}」未打开或不可用，请如实反馈并等待用户决定。`;
  }
  return undefined;
}

/** 构造简洁统一的任务级浏览器路由系统提示。 */
export function formatTaskBrowserRouteGuidance(
  route: TaskBrowserRoute,
  workBrowserAvailable: boolean,
): string {
  if (route.mode === 'desktop_browser') {
    const prefix = route.source === 'inherited'
      ? `任务浏览器路由（已锁定）：沿用本会话已锁定的「${route.targetLabel}」。`
      : `任务浏览器路由（已锁定）：用户本轮明确指定操作「${route.targetLabel}」。`;
    return `${prefix}`
      + `请保持目标一致，仅使用 desktop_* 绑定并操作「${route.targetLabel}」窗口；`
      + '不要擅自切换到 CreaOne 工作浏览器或其他浏览器。若目标窗口不可用或未获授权，请如实反馈并等待用户指示。';
  }
  if (route.mode === 'work_browser') {
    return (route.source === 'session_preference'
      ? '用户已为本会话选择「优先使用 CreaOne 工作浏览器」。'
      : route.source === 'inherited'
        ? '任务浏览器路由（已锁定）：沿用本会话已锁定的「CreaOne 工作浏览器」。'
        : '任务浏览器路由（已锁定）：本轮明确指定优先使用 CreaOne 工作浏览器。')
      + '网页任务请优先并仅使用 browser_* 工具；不要擅自改用本机真实浏览器或终端脚本。'
      + (workBrowserAvailable ? '' : '当前工作浏览器不可用，请如实告知用户并等待指示。');
  }
  if (route.excludedWorkBrowser || route.excludedDesktopBrowsers?.length) {
    const excludedParts: string[] = [];
    if (route.excludedWorkBrowser) {
      excludedParts.push('禁止调用 CreaOne 工作浏览器（browser_*），不得重新选回工作浏览器');
    }
    if (route.excludedDesktopBrowsers?.length) {
      const names = route.excludedDesktopBrowsers.map(brand => brandLabels[brand]).join('、');
      excludedParts.push(`禁止使用被排除的本机浏览器：${names}`);
    }
    const prefix = route.source === 'inherited'
      ? '任务浏览器路由（排除约束）：沿用本会话已设置的排除范围——'
      : '任务浏览器路由（排除约束）：用户本轮已明确指定排除范围——';
    return `${prefix}${excludedParts.join('；')}。`
      + '若当前没有符合要求且已获授权的可用浏览途径，请如实告知用户并等待确认，不得绕过排除约束或擅自切换工具。';
  }
  if (!workBrowserAvailable) return '';
  return '任务浏览器路由（自动）：未指定浏览器时，常规网页搜索、浏览、表格读取、分页与导航优先使用 CreaOne 工作浏览器（browser_*）；'
    + '若用户后续明确指定本机 Edge/Chrome 等真实浏览器窗口，则锁定并切换为 desktop_* 走窗口授权。'
    + '目标不可用或被拒绝时如实反馈，不得在工作浏览器、桌面操作和临时脚本之间盲目切换。';
}
