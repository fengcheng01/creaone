import { confirmAction } from "./appDialog.ts";

type UnsavedGuard = { dirty: () => boolean; label: string; group: string };
const guards = new Map<symbol, UnsavedGuard>();
let listening = false;

function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (!Array.from(guards.values()).some(guard => guard.dirty())) return;
  event.preventDefault();
  event.returnValue = "";
}

export function registerUnsavedChangesGuard(dirty: () => boolean, label: string, group = "global"): () => void {
  const token = Symbol(label);
  guards.set(token, { dirty, label, group });
  if (!listening && typeof window !== "undefined") {
    window.addEventListener("beforeunload", handleBeforeUnload);
    listening = true;
  }
  return () => {
    guards.delete(token);
    if (guards.size === 0 && listening && typeof window !== "undefined") {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      listening = false;
    }
  };
}

export function pendingUnsavedLabels(group?: string): string[] {
  return Array.from(new Set(
    Array.from(guards.values())
      .filter(guard => guard.dirty() && (group === undefined || guard.group === group))
      .map(guard => guard.label),
  ));
}

async function confirmDiscardLabels(labels: string[]): Promise<boolean> {
  if (labels.length === 0) return true;
  return confirmAction({
    title: "放弃未保存的修改？",
    description: "离开后，这些草稿不会写入本地配置。",
    detail: labels.join("、"),
    confirmLabel: "放弃修改并离开",
    cancelLabel: "继续编辑",
    tone: "danger",
  });
}

/** 不传 group 时用于页面卸载，检查全部草稿；关闭弹窗或切页时传 group 限定到所属界面。 */
export async function confirmDiscardUnsavedChanges(group?: string): Promise<boolean> {
  return confirmDiscardLabels(pendingUnsavedLabels(group));
}

/**
 * 串行化「离开当前界面」类异步确认：确认弹窗打开期间的第二次请求直接拒绝，
 * 避免连续点击两个分类时确认排队、确认后连跳两次。异常后自动释放。
 */
export function createExclusiveAsyncGate() {
  let busy = false;
  return {
    async run<T>(action: () => Promise<T>): Promise<T | false> {
      if (busy) return false;
      busy = true;
      try {
        return await action();
      } finally {
        busy = false;
      }
    },
    get busy() {
      return busy;
    },
  };
}

/** 单个表单内部取消只确认自己的草稿，不牵连其他已挂载界面。 */
export async function confirmDiscardOwnUnsavedChanges(label: string): Promise<boolean> {
  return confirmDiscardLabels([label]);
}
