export type WorkbenchTheme = 'light' | 'dark';

const WORKBENCH_BACKGROUND: Record<WorkbenchTheme, string> = {
  light: '#f6f7f9',
  dark: '#17191e',
};

export function normalizeWorkbenchTheme(value: unknown): WorkbenchTheme {
  return value === 'dark' ? 'dark' : 'light';
}

export function workbenchBackgroundColor(theme: WorkbenchTheme): string {
  return WORKBENCH_BACKGROUND[theme];
}
