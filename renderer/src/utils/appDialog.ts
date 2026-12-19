/**
 * 全局应用内异步弹窗调度器：替代 Electron 渲染层不支持的 window.prompt
 * 及阻塞主线程的 window.confirm / window.alert。
 */

export interface ConfirmDialogOptions {
  title: string;
  description?: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
}

export interface PromptDialogOptions {
  title: string;
  description?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
}

export interface ChooseOptionItem {
  id: string;
  label: string;
  description?: string;
}

export interface ChooseDialogOptions {
  title: string;
  description?: string;
  options: ChooseOptionItem[];
  cancelLabel?: string;
}

export type AppDialogRequest =
  | { kind: "confirm"; id: number; options: ConfirmDialogOptions; resolve: (value: boolean) => void }
  | { kind: "prompt"; id: number; options: PromptDialogOptions; resolve: (value: string | null) => void }
  | { kind: "choose"; id: number; options: ChooseDialogOptions; resolve: (value: string | null) => void };

type DialogListener = (current: AppDialogRequest | null) => void;

let nextId = 1;
const queue: AppDialogRequest[] = [];
const listeners = new Set<DialogListener>();

function emit() {
  const head = queue[0] ?? null;
  for (const listener of listeners) listener(head);
}

function enqueue<T>(entry: AppDialogRequest): Promise<T> {
  return new Promise<T>((resolve) => {
    const wrapped = { ...entry, resolve: resolve as (value: never) => void } as AppDialogRequest;
    queue.push(wrapped);
    emit();
  });
}

export function subscribeAppDialogs(listener: DialogListener): () => void {
  listeners.add(listener);
  listener(queue[0] ?? null);
  return () => {
    listeners.delete(listener);
  };
}

export function settleAppDialog(id: number, value: boolean | string | null): void {
  const index = queue.findIndex((item) => item.id === id);
  if (index < 0) return;
  const [removed] = queue.splice(index, 1);
  if (removed.kind === "confirm") removed.resolve(Boolean(value));
  else removed.resolve(typeof value === "string" ? value : null);
  emit();
}

export function confirmAction(options: ConfirmDialogOptions): Promise<boolean> {
  return enqueue<boolean>({
    kind: "confirm",
    id: nextId++,
    options,
    resolve: () => {},
  });
}

export function promptInput(options: PromptDialogOptions): Promise<string | null> {
  return enqueue<string | null>({
    kind: "prompt",
    id: nextId++,
    options,
    resolve: () => {},
  });
}

export function chooseOption(options: ChooseDialogOptions): Promise<string | null> {
  return enqueue<string | null>({
    kind: "choose",
    id: nextId++,
    options,
    resolve: () => {},
  });
}
