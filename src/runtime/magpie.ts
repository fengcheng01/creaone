import { schemas } from '../shared/contract.ts';
import type { HostBridge, Input } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { discoverModelList, publicProvider } from './models.ts';
import type { Models } from './models.ts';

const defaultUrl = 'http://127.0.0.1:3425';

function urls(value = process.env.CREAONE_MAGPIE_URL || defaultUrl) {
  const parsed = schemas.magpieSync.shape.baseUrl.safeParse(value);
  if (!parsed.success || !parsed.data) throw new ApiError(40001, 'Magpie 地址必须是无凭证的 HTTP 或 HTTPS 地址');
  const dashboardUrl = parsed.data.replace(/\/+$/u, '').replace(/\/v1$/u, '');
  return { dashboardUrl, baseUrl: dashboardUrl + '/v1' };
}

export async function magpieStatus(registry: Models, signal: AbortSignal) {
  let addresses = urls(defaultUrl);
  try {
    addresses = urls();
    const models = await discoverModelList(addresses.baseUrl, 'openai-compatible', undefined, signal, true);
    registry.rememberContextWindows(addresses.baseUrl, 'openai-compatible', models);
    return { ...addresses, online: true, error: null, models };
  } catch (error) {
    return { ...addresses, online: false, error: error instanceof ApiError ? error.message : 'Magpie 网关不可用', models: [] };
  }
}

export function syncToStore(store: Store, host: HostBridge, input: Input<'magpieSync'>) {
  return publicProvider(store.saveProvider({
    ...input, baseUrl: urls(input.baseUrl).baseUrl, name: 'Magpie 本地路由', apiType: 'openai-compatible', apiKey: '',
  }, host, 'magpie-router'));
}
