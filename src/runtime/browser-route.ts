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
  source: 'user_prompt' | 'session_preference' | 'auto';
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

const negatedWorkBrowserPattern = /(?:不要|别|不用|不使用|勿用|禁止|而非|而不是)\s*(?:使用|用|打开|走|切到)?\s*(?:creaone\s*)?(?:内置|工作)?\s*浏览器|not\s+(?:the\s+)?work\s+browser/iu;
const explicitWorkBrowserPattern = /(?:creaone\s*工作浏览器|工作浏览器|内置浏览器|隔离浏览器|work\s*browser|browser_\*)/iu;

// 严防误伤常见技术词（如 edge case / border edge / chrome devtools protocol）。
const desktopBrowserBrandPatterns: ReadonlyArray<readonly [Exclude<DesktopBrowserBrand, 'any_desktop_browser'>, RegExp]> = [
  ['edge', /(?:microsoft\s+edge|msedge(?:\.exe)?|edge\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到|检查|基于)\s*edge\b|\bedge\s*(?:里|中|上)\b)/iu],
  ['chrome', /(?:google\s+chrome|chrome\.exe|chrome\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到|检查|基于)\s*chrome\b(?!\s*devtools\s*protocol)|\bchrome\s*(?:里|中|上)\b)/iu],
  ['safari', /(?:safari\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到|检查|基于)\s*safari\b|\bsafari\s*(?:里|中|上)\b)/iu],
  ['firefox', /(?:火狐\s*(?:浏览器|窗口)?|firefox\s*(?:浏览器|窗口|标签页)?)/iu],
  ['arc', /(?:arc\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*arc\s*(?:浏览器|里|中))/iu],
  ['brave', /(?:brave\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*brave\b)/iu],
  ['opera', /(?:opera\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*opera\b)/iu],
  ['vivaldi', /(?:vivaldi\s*(?:浏览器|窗口|标签页)|(?:用|在|打开|操作|切换到)\s*vivaldi\b)/iu],
];

const genericDesktopBrowserPattern = /(?:已打开的(?:真实|本机|桌面)?浏览器|真实(?:桌面)?浏览器|本机浏览器|桌面浏览器|外部浏览器|系统浏览器)/iu;

/** 解析本轮任务的浏览器路由目标；未指定时返回 auto（或遵守会话偏好）。 */
export function resolveTaskBrowserRoute(input: {
  userText?: string;
  preferWorkBrowser?: boolean;
}): TaskBrowserRoute {
  const text = (input.userText ?? '').trim();
  if (text) {
    // 1. 优先识别用户显式指定的本机真实浏览器品牌。
    for (const [brand, pattern] of desktopBrowserBrandPatterns) {
      if (pattern.test(text)) {
        return {
          mode: 'desktop_browser',
          desktopBrowser: brand,
          targetLabel: brandLabels[brand],
          source: 'user_prompt',
        };
      }
    }
    // 2. 显式指定 CreaOne 工作浏览器（且非否定语境）。
    if (explicitWorkBrowserPattern.test(text) && !negatedWorkBrowserPattern.test(text)) {
      return {
        mode: 'work_browser',
        targetLabel: 'CreaOne 工作浏览器',
        source: 'user_prompt',
      };
    }
    // 3. 显式要求操作“已打开的/本机/真实浏览器”。
    if (genericDesktopBrowserPattern.test(text)) {
      return {
        mode: 'desktop_browser',
        desktopBrowser: 'any_desktop_browser',
        targetLabel: brandLabels.any_desktop_browser,
        source: 'user_prompt',
      };
    }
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
  if (!route || route.mode !== 'desktop_browser') return undefined;
  return `本轮任务已明确指定使用「${route.targetLabel}」，禁止擅自切换到 CreaOne 工作浏览器；`
    + `请继续使用桌面操作绑定该浏览器窗口。若「${route.targetLabel}」不可用或未获授权，请如实告知用户并等待指示。`;
}

/** 宿主层硬校验：本轮是否允许桌面操作绑定指定窗口。 */
export function checkDesktopBrowserTargetAllowed(
  route: TaskBrowserRoute | undefined,
  identity: { appId: string; appName: string },
): string | undefined {
  if (!route || route.mode === 'auto') return undefined;
  if (!isDesktopBrowserApp(identity.appId)) return undefined;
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
    return `任务浏览器路由（已锁定）：用户本轮明确指定操作「${route.targetLabel}」。`
      + `请保持目标一致，仅使用 desktop_* 绑定并操作「${route.targetLabel}」窗口；`
      + '不要擅自切换到 CreaOne 工作浏览器或其他浏览器。若目标窗口不可用或未获授权，请如实反馈并等待用户指示。';
  }
  if (route.mode === 'work_browser') {
    return (route.source === 'session_preference'
      ? '用户已为本会话选择「优先使用 CreaOne 工作浏览器」。'
      : '任务浏览器路由（已锁定）：本轮明确指定优先使用 CreaOne 工作浏览器。')
      + '网页任务请优先并仅使用 browser_* 工具；不要擅自改用本机真实浏览器或终端脚本。'
      + (workBrowserAvailable ? '' : '当前工作浏览器不可用，请如实告知用户并等待指示。');
  }
  if (!workBrowserAvailable) return '';
  return '任务浏览器路由（自动）：未指定浏览器时，常规网页搜索、浏览、表格读取、分页与导航优先使用 CreaOne 工作浏览器（browser_*）；'
    + '若用户后续明确指定本机 Edge/Chrome 等真实浏览器窗口，则锁定并切换为 desktop_* 走窗口授权。'
    + '目标不可用或被拒绝时如实反馈，不得在工作浏览器、桌面操作和临时脚本之间盲目切换。';
}
