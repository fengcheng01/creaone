import type { DesktopElementInfo } from '../../../common/computer-use.ts';

export interface DesktopProfileAssessment {
  profile: 'jetbrains' | 'electron' | 'generic';
  semanticCoverage: 'normal' | 'limited';
  hint?: string;
}

const layoutOnlyRoles = new Set(['window', 'group', 'layout_area', 'generic', 'unknown', 'scroll_area', 'toolbar', 'splitter']);

/**
 * 经审查的只读应用 Profile 识别：
 * 仅提供工具选择建议与自绘界面语义覆盖度评估，绝不绕过任何授权、隐私边界、审批或用户接管。
 */
export function inspectDesktopProfile(
  target: { appId: string; appName: string },
  elements: readonly DesktopElementInfo[],
): DesktopProfileAssessment {
  const id = target.appId.trim().toLowerCase();
  const name = target.appName.trim().toLowerCase();
  const operableCount = elements.filter(element => !layoutOnlyRoles.has(element.role) && element.actions.length > 0).length;
  const unnamedOperable = elements.filter(element => element.actions.length > 0 && !(element.name ?? '').trim()).length;
  const sparse = operableCount <= 2 && elements.length <= 6;

  // JetBrains / IntelliJ IDEA（Swing 自绘控件覆盖有限）
  if (
    id.startsWith('com.jetbrains.') ||
    id === 'idea64.exe' || id === 'idea.exe' ||
    name.includes('intellij idea') || name.includes('jetbrains')
  ) {
    if (operableCount <= 3 || sparse) {
      return {
        profile: 'jetbrains',
        semanticCoverage: 'limited',
        hint: '检测到 JetBrains/IDEA 窗口且原生语义控件较少（可能为 Swing 自绘区域）：请优先使用 IDEA MCP、终端或文件工具；确需观察界面时再按需申请视觉辅助。',
      };
    }
    return {
      profile: 'jetbrains',
      semanticCoverage: 'normal',
      hint: '检测到 JetBrains/IDEA 窗口：代码编辑、构建与 Maven 检查建议优先使用 IDEA MCP、终端或文件工具。',
    };
  }

  // Electron / Chromium 应用（常见无标签图标按钮或网页画布）
  const hasWebArea = elements.some(element => element.role === 'web_area');
  if (
    hasWebArea ||
    id.includes('electron') || id.includes('creaone') || id.includes('vscode') ||
    id.includes('com.microsoft.vscode') || id === 'code.exe' ||
    id.includes('chrome') || id.includes('msedge')
  ) {
    if (sparse) {
      return {
        profile: 'electron',
        semanticCoverage: 'limited',
        hint: '检测到 Electron/Chromium 界面但可访问控件极少（可能是自绘或画布内容）：可按需启用视觉定位辅助，或请用户接管。',
      };
    }
    if (unnamedOperable >= 3) {
      return {
        profile: 'electron',
        semanticCoverage: 'normal',
        hint: `检测到 Electron/Chromium 界面存在 ${unnamedOperable} 个无标签可交互图标控件：语义不足时可使用 desktop_locate（SoM 标注）辅助定位。`,
      };
    }
    return { profile: 'electron', semanticCoverage: 'normal' };
  }

  // 通用自绘/画布稀疏窗口识别
  if (sparse) {
    return {
      profile: 'generic',
      semanticCoverage: 'limited',
      hint: '当前窗口公开的可操作原生控件很少，可能是自绘或画布界面；语义不足时可按需申请视觉辅助或请用户接管。',
    };
  }

  return { profile: 'generic', semanticCoverage: 'normal' };
}

/**
 * 经人工源码审查的应用适配无副作用导航判定：
 * 仅对静态登记的受信任应用与窗口约束下的精确导航控件返回 true，
 * 禁止配置化、禁止模型动态放宽，也不按普通未知按钮的名称免审。
 */
export function isTrustedAppNavigation(
  target: { appId: string; appName: string; title?: string },
  element: { role: string; name?: string },
): boolean {
  if (element.role !== 'button') return false;
  const appId = target.appId.trim().toLowerCase();
  const baseAppId = appId.split(/[\\/]/u).pop() ?? appId;
  const title = target.title?.trim() ?? '';
  const name = element.name?.trim() ?? '';

  // 1) macOS 隔离测试应用 DesktopTest.app：经源码核实仅在「表单页 / 详情页」之间切换本地视图状态。
  if (appId === 'com.creaone.desktoptest' && name === '切换页面') {
    return true;
  }
  // 2) Windows 隔离测试应用（test-app.ps1）：必须同时匹配 PowerShell 宿主进程与精确窗口标题 DesktopTest。
  if ((baseAppId === 'powershell.exe' || baseAppId === 'pwsh.exe') && title === 'DesktopTest' && name === '切换页面') {
    return true;
  }
  return false;
}
