/**
 * 全局唤起快捷键切换的纯函数：先让系统注册生效，再持久化到运行时配置。
 */

export type GlobalShortcutHost<T> = {
  /** 让系统快捷键生效（空字符串表示关闭），返回是否生效 */
  apply: (accelerator: string) => Promise<boolean>;
  /** 持久化到运行时配置，返回保存后的桌面配置 */
  save: (accelerator: string) => Promise<T>;
};

export type GlobalShortcutChange<T> =
  | { outcome: "saved"; config: T }
  /** 新快捷键无效或被其它应用占用：系统保持原快捷键 */
  | { outcome: "rejected" }
  /** 系统已切到新快捷键但配置没能保存 */
  | { outcome: "save_failed"; rolledBack: boolean };

/**
 * 切换全局快捷键。系统注册成功而配置保存失败时，把系统注册回滚到原快捷键，
 * 否则本次运行用新快捷键、重启后又变回旧快捷键，两边不一致。
 */
export async function changeGlobalShortcut<T>(
  desired: string,
  previous: string,
  host: GlobalShortcutHost<T>
): Promise<GlobalShortcutChange<T>> {
  if (!(await host.apply(desired))) return { outcome: "rejected" };
  try {
    return { outcome: "saved", config: await host.save(desired) };
  } catch {
    const rolledBack = await host.apply(previous).catch(() => false);
    return { outcome: "save_failed", rolledBack };
  }
}
