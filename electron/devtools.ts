import type { Input, OpenDevToolsOptions } from 'electron';

/** 是否启用开发者工具：开发服务器下始终启用；打包版默认关闭，排查问题时在启动前设置 CREAONE_DEVTOOLS=1。 */
export function devToolsEnabled(devServerUrl: string | undefined, override: string | undefined): boolean {
  return Boolean(devServerUrl) || override === '1';
}

type DevToolsInput = Pick<Input, 'type' | 'key' | 'control' | 'shift' | 'alt' | 'meta'>;

/** 是否为切换开发者工具的按键：Windows 与 Linux 为 Ctrl+Shift+I，macOS 为 Cmd+Option+I。 */
export function isDevToolsShortcut(input: DevToolsInput, platform: string): boolean {
  if (input.type !== 'keyDown' || input.key.toLowerCase() !== 'i') return false;
  return platform === 'darwin'
    ? input.meta && input.alt && !input.control && !input.shift
    : input.control && input.shift && !input.alt && !input.meta;
}

export interface DevToolsHost {
  on(event: 'before-input-event', listener: (event: { preventDefault(): void }, input: DevToolsInput) => void): unknown;
  once(event: 'did-finish-load', listener: () => void): unknown;
  isDevToolsOpened(): boolean;
  openDevTools(options?: OpenDevToolsOptions): void;
  closeDevTools(): void;
}

/**
 * 工作台窗口没有可见的菜单栏，开发者工具开启时提供入口：页面首次加载完成后自动打开，
 * 之后可用快捷键开关。
 */
export function attachDevTools(host: DevToolsHost, platform: string) {
  const open = () => {
    if (!host.isDevToolsOpened()) host.openDevTools({ mode: 'detach' });
  };
  host.once('did-finish-load', open);
  host.on('before-input-event', (event, input) => {
    if (!isDevToolsShortcut(input, platform)) return;
    event.preventDefault();
    if (host.isDevToolsOpened()) host.closeDevTools();
    else open();
  });
}
