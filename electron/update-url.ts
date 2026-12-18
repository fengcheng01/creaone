/**
 * 更新相关地址校验：清单取数与安装包下载共用同一套重定向安全规则。
 */
import { safeUpdateRedirectTarget, secureUpdateUrl } from '../src/shared/update-url.ts';

/** 校验更新地址：仅允许 HTTPS 且不得携带凭证。 */
export const safeUpdateUrl = secureUpdateUrl;

/** 校验每一跳重定向目标：相对地址按当前更新地址解析后仍须为无凭证 HTTPS。 */
export const safeRedirectTarget = safeUpdateRedirectTarget;
