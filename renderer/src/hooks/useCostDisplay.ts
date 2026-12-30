import { useEffect, useState } from "react";
import {
  getGlobalCostDisplayContext,
  subscribeCostDisplayContext,
  type CostDisplayContext,
} from "../utils/costFormat";

/** 订阅全局费用显示币种与当前有效汇率上下文（切换币种时全部展示入口实时同步更新）。 */
export function useCostDisplay(): CostDisplayContext {
  const [ctx, setCtx] = useState<CostDisplayContext>(() => getGlobalCostDisplayContext());
  useEffect(() => {
    setCtx(getGlobalCostDisplayContext());
    return subscribeCostDisplayContext(() => {
      setCtx(getGlobalCostDisplayContext());
    });
  }, []);
  return ctx;
}
