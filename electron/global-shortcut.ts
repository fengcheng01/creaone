import { globalShortcutSchema } from '../src/shared/contract.ts';

export interface ShortcutHost {
  register(accelerator: string, callback: () => void): boolean;
  unregisterAll(): void;
}

/**
 * 维护当前生效的全局唤起快捷键。新快捷键无效或被其它应用占用时恢复原快捷键，
 * 避免用户失去唤起入口；空字符串表示关闭。
 */
export function createGlobalShortcutBinding(host: ShortcutHost, show: () => void,
  onRegisterFailed?: (accelerator: string) => void) {
  let current = '';
  const register = (accelerator: string) => {
    try {
      if (host.register(accelerator, show)) {
        current = accelerator;
        return true;
      }
    } catch {
      // 无法解析的 Accelerator 在部分 Electron 版本中抛出异常，按注册失败处理。
    }
    onRegisterFailed?.(accelerator);
    return false;
  };
  return {
    /** 切换快捷键并返回是否生效，格式无效时抛出异常。 */
    apply(input: unknown) {
      const parsed = globalShortcutSchema.safeParse(input);
      if (!parsed.success) throw new Error('快捷键格式无效');
      const next: string = parsed.data;
      if (next === current) return true;
      host.unregisterAll();
      const previous = current;
      current = '';
      if (!next || register(next)) return true;
      if (previous) register(previous);
      return false;
    },
  };
}
