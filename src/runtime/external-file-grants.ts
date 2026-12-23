import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { deliverableFileRevision } from '../../common/deliverable.ts';
import { classifyExternalFilePath, fileInfo, hostPathProtection } from '../platform/paths.ts';
import type { Store } from '../storage/db.ts';
import { DeliverableError, type ResolvedDeliverable } from './deliverables.ts';

interface ExternalFileGrantRecord {
  grantId: string;
  sessionId: string;
  workspaceId: string;
  canonicalPath: string;
  displayPath: string;
  pathKey: string;
  dev: number;
  ino: number;
  revision: string;
  createdAt: number;
}

export interface AuthorizeExternalFileInput {
  sessionId: string;
  expectedWorkspaceId: string;
  selectedPath: string;
  expectedPath?: string;
}

function normalizePathCompareKey(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.normalize('NFC').toLowerCase() : normalized;
}

/**
 * 内存态单文件只读授权表：
 * - 仅接受主进程原生单文件选择器确认后的绝对路径；
 * - 严格绑定会话、工作区、规范路径、设备/节点与版本；
 * - 进程退出、会话删除、工作区切换、文件替换或手动撤销时立即失效。
 */
export class ExternalFileGrantStore {
  private readonly byId = new Map<string, ExternalFileGrantRecord>();
  private readonly onRevoked: (grantId: string) => void;

  constructor(onRevoked: (grantId: string) => void = () => {}) {
    this.onRevoked = onRevoked;
  }

  private removeGrant(grant: ExternalFileGrantRecord): void {
    if (this.byId.delete(grant.grantId)) {
      this.onRevoked(grant.grantId);
    }
  }

  private inspectSafeRegularFile(path: string, protectedHome: string) {
    if (classifyExternalFilePath(path, protectedHome) !== 'selectable') {
      throw new DeliverableError(40301, '此路径不允许预览', { reason: 'denied', canSelectFile: false });
    }
    const target = resolve(path);
    if (hostPathProtection(target, protectedHome)) {
      throw new DeliverableError(40301, '此路径不允许预览', { reason: 'denied', canSelectFile: false });
    }
    const info = fileInfo(target);
    if (!info) {
      throw new DeliverableError(40401, '文件不存在或已移动', { reason: 'missing', resolvedPath: path });
    }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
      throw new DeliverableError(40301, '此路径不允许预览', { reason: 'denied', canSelectFile: false });
    }
    let canonical: string;
    try {
      canonical = realpathSync.native(target);
    } catch {
      throw new DeliverableError(40301, '此路径不允许预览', { reason: 'denied', canSelectFile: false });
    }
    if (relative(target, canonical) !== '' || hostPathProtection(canonical, protectedHome)) {
      throw new DeliverableError(40301, '此路径不允许预览', { reason: 'denied', canSelectFile: false });
    }
    const current = fileInfo(canonical);
    if (!current) {
      throw new DeliverableError(40401, '文件不存在或已移动', { reason: 'missing', resolvedPath: path });
    }
    if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1) {
      throw new DeliverableError(40301, '此路径不允许预览', { reason: 'denied', canSelectFile: false });
    }
    return { canonical, stat: current };
  }

  private toResolved(grant: ExternalFileGrantRecord, stat: ReturnType<typeof fileInfo>): ResolvedDeliverable {
    return {
      target: grant.canonicalPath,
      stat: stat!,
      kind: 'file',
      externalGrantId: grant.grantId,
      externalReadOnly: true,
    };
  }

  private validateGrant(
    store: Store,
    protectedHome: string,
    grant: ExternalFileGrantRecord,
    sessionId: string,
  ): ResolvedDeliverable {
    let session;
    try {
      session = store.session(sessionId);
    } catch {
      this.removeGrant(grant);
      throw new DeliverableError(40301, '预览授权已失效，请重新选择文件', { reason: 'expired', canSelectFile: true });
    }
    if (grant.sessionId !== sessionId || session.workspaceId !== grant.workspaceId) {
      this.removeGrant(grant);
      throw new DeliverableError(40301, '预览授权已失效，请重新选择文件', {
        reason: 'expired',
        resolvedPath: grant.displayPath,
        canSelectFile: true,
      });
    }
    let inspected;
    try {
      inspected = this.inspectSafeRegularFile(grant.canonicalPath, protectedHome);
    } catch (error) {
      this.removeGrant(grant);
      throw error;
    }
    const currentRevision = deliverableFileRevision(inspected.stat);
    if (
      inspected.canonical !== grant.canonicalPath
      || inspected.stat.dev !== grant.dev
      || inspected.stat.ino !== grant.ino
      || currentRevision !== grant.revision
    ) {
      this.removeGrant(grant);
      throw new DeliverableError(40901, '文件已变化或预览授权已失效，请重新选择', {
        reason: 'changed',
        resolvedPath: grant.displayPath,
        canSelectFile: true,
      });
    }
    return this.toResolved(grant, inspected.stat);
  }

  authorize(store: Store, protectedHome: string, input: AuthorizeExternalFileInput): ResolvedDeliverable {
    const session = store.session(input.sessionId);
    if (session.workspaceId !== input.expectedWorkspaceId) {
      throw new DeliverableError(40901, '会话工作区已变动，请重新选择文件', {
        reason: 'expired',
        ...(input.expectedPath ? { resolvedPath: input.expectedPath } : {}),
        canSelectFile: true,
      });
    }
    const { canonical, stat } = this.inspectSafeRegularFile(input.selectedPath, protectedHome);
    if (input.expectedPath) {
      const expectedKey = normalizePathCompareKey(input.expectedPath);
      const selectedKey = normalizePathCompareKey(input.selectedPath);
      const canonicalKey = normalizePathCompareKey(canonical);
      if (expectedKey !== selectedKey && expectedKey !== canonicalKey) {
        throw new DeliverableError(40901, '所选文件与目标路径不一致，请重新选择对应文件', {
          reason: 'needs_selection',
          resolvedPath: input.expectedPath,
          canSelectFile: true,
        });
      }
    }
    const pathKey = normalizePathCompareKey(canonical);
    for (const existing of this.byId.values()) {
      if (existing.sessionId === input.sessionId && existing.pathKey === pathKey) {
        this.removeGrant(existing);
      }
    }
    const grantId = randomBytes(24).toString('base64url');
    const grant: ExternalFileGrantRecord = {
      grantId,
      sessionId: input.sessionId,
      workspaceId: session.workspaceId,
      canonicalPath: canonical,
      displayPath: input.expectedPath ?? input.selectedPath,
      pathKey,
      dev: stat.dev,
      ino: stat.ino,
      revision: deliverableFileRevision(stat),
      createdAt: Date.now(),
    };
    this.byId.set(grantId, grant);
    return this.toResolved(grant, stat);
  }

  hasPathGrant(sessionId: string, path: string): boolean {
    const key = normalizePathCompareKey(path);
    for (const grant of this.byId.values()) {
      if (grant.sessionId === sessionId && grant.pathKey === key) return true;
    }
    return false;
  }

  resolveByPath(store: Store, protectedHome: string, sessionId: string, path: string): ResolvedDeliverable | undefined {
    const key = normalizePathCompareKey(path);
    for (const grant of this.byId.values()) {
      if (grant.sessionId === sessionId && grant.pathKey === key) {
        return this.validateGrant(store, protectedHome, grant, sessionId);
      }
    }
    return undefined;
  }

  resolveByGrantId(store: Store, protectedHome: string, sessionId: string, grantId: string): ResolvedDeliverable {
    const grant = this.byId.get(grantId);
    if (!grant || grant.sessionId !== sessionId) {
      throw new DeliverableError(40301, '预览授权已失效，请重新选择文件', {
        reason: 'expired',
        canSelectFile: true,
      });
    }
    return this.validateGrant(store, protectedHome, grant, sessionId);
  }

  revoke(sessionId: string, grantId: string): boolean {
    const grant = this.byId.get(grantId);
    if (!grant || grant.sessionId !== sessionId) return false;
    this.removeGrant(grant);
    return true;
  }

  revokeSession(sessionId: string): void {
    for (const grant of [...this.byId.values()]) {
      if (grant.sessionId === sessionId) this.removeGrant(grant);
    }
  }

  revokeAll(): void {
    for (const grant of [...this.byId.values()]) {
      this.removeGrant(grant);
    }
  }
}
