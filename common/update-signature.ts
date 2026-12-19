export interface SignableUpdateAsset {
  fileName: string;
  url: string;
  sha256?: string;
}

export interface SignableUpdateManifest {
  version: string;
  publishedAt?: string | null;
  notes?: string;
  downloads?: Record<string, SignableUpdateAsset>;
}

/** 生成用于 Ed25519 签名与验签的确定性规范化 JSON 载荷（排除 signature 字段并固定键序）。 */
export function canonicalUpdateManifestPayload(manifest: SignableUpdateManifest): string {
  const downloads = manifest.downloads
    ? Object.fromEntries(
        Object.keys(manifest.downloads)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          .map(key => {
            const item = manifest.downloads![key];
            return [
              key,
              {
                fileName: item.fileName,
                url: item.url,
                ...(item.sha256 ? { sha256: item.sha256.toLowerCase() } : {}),
              },
            ];
          }),
      )
    : undefined;
  return JSON.stringify({
    version: manifest.version,
    publishedAt: manifest.publishedAt ?? null,
    notes: manifest.notes ?? '',
    ...(downloads ? { downloads } : {}),
  });
}
