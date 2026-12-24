import type { Risk } from '../../shared/contract.ts';

export const IDEA_BUILTIN_MCP_ID = 'builtin-idea';

export type IdeaIntegrationStatus =
  | 'disabled'
  | 'scanning'
  | 'needs_setup'
  | 'waiting_for_ide'
  | 'ready'
  | 'limited'
  | 'error';

export type IdeaPluginKind = 'original' | 'legacy-patch' | 'builtin-only' | 'none';

export interface IdeaPluginState {
  installed: boolean;
  version: string | null;
  compatible: boolean;
  kind: IdeaPluginKind;
}

export interface IdeaInstallation {
  id: string;
  name: string;
  version: string;
  build: string;
  configDir: string;
  installDir: string | null;
  mcpPlugin: IdeaPluginState;
  consolePlugin: { installed: boolean; compatible: boolean };
  guidance: string;
}

export interface IdeaIntegrationView {
  enabled: boolean;
  existingManual: boolean;
  status: IdeaIntegrationStatus;
  message: string;
  lastError: string | null;
  nativeSelection: boolean;
  console: boolean;
  installations: IdeaInstallation[];
}

export interface IdeaSelectionResult {
  ok: boolean;
  text: string;
  source: 'editor' | null;
  message: string;
}

export interface IdeaMcpConnection {
  id?: string;
  name: string;
  transport: 'streamable-http';
  url: string;
  headers?: Record<string, string>;
  riskLevel?: Risk;
  enabled?: boolean;
}
