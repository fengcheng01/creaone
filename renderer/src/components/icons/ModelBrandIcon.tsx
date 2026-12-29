/**
 * 统一厂商、连接、模型与 Agent 引擎品牌图标组件。
 * 使用 React.useId() 隔离 SVG 渐变 ID，确保深浅主题与同页多实例下不出现空白图标。
 */

import React, { useId, useMemo } from "react";
import { BRAND_SVG_MAP, type BrandIconId } from "./brandSvgData";
import {
  resolveEngineBrand,
  resolveProviderBrand,
  scopeSvgIds,
  type ProviderBrandInput,
} from "./brandResolve";

export interface ModelBrandIconProps {
  brand: BrandIconId;
  size?: number;
  className?: string;
  title?: string;
}

export const ModelBrandIcon: React.FC<ModelBrandIconProps> = React.memo(function ModelBrandIcon({
  brand,
  size = 16,
  className,
  title,
}) {
  const rawUid = useId();
  const svgHtml = useMemo(() => {
    const raw = BRAND_SVG_MAP[brand] ?? BRAND_SVG_MAP.generic;
    return scopeSvgIds(raw, rawUid);
  }, [brand, rawUid]);

  return (
    <span
      className={className ? `brand-icon ${className}` : "brand-icon"}
      style={{ width: size, height: size }}
      aria-hidden={title ? undefined : true}
      title={title}
      dangerouslySetInnerHTML={{ __html: svgHtml }}
    />
  );
});

export const ProviderBrandIcon: React.FC<{
  provider: ProviderBrandInput | null | undefined;
  size?: number;
  className?: string;
  title?: string;
}> = React.memo(function ProviderBrandIcon({ provider, size = 16, className, title }) {
  const brand = resolveProviderBrand(provider);
  return <ModelBrandIcon brand={brand} size={size} className={className} title={title} />;
});

export const EngineBrandIcon: React.FC<{
  harnessId: string | undefined;
  size?: number;
  className?: string;
  title?: string;
}> = React.memo(function EngineBrandIcon({ harnessId, size = 15, className, title }) {
  const brand = resolveEngineBrand(harnessId);
  return <ModelBrandIcon brand={brand} size={size} className={className} title={title} />;
});
