export const DAG_NODE_WIDTH = 208;
export const DAG_NODE_HEIGHT = 86;
export const DAG_PORT_OFFSET_Y = DAG_NODE_HEIGHT / 2;

type PositionedNode = { x: number; y: number };
type IdentifiedNode = PositionedNode & { id: string };

/** 获取节点左（输入）或右（输出）端口在世界坐标系中的位置。 */
export function getDagPortPosition(node: PositionedNode, side: "in" | "out"): { x: number; y: number } {
  return {
    x: side === "out" ? node.x + DAG_NODE_WIDTH : node.x,
    y: node.y + DAG_PORT_OFFSET_Y,
  };
}

/**
 * 计算连线贝塞尔路径及其中点坐标。
 * 正向连线采用平滑三次贝塞尔；回折连线（目标在起点左侧）绕行至节点上下方，避免穿透卡片。
 */
export function buildDagConnectorGeometry(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): { path: string; midX: number; midY: number } {
  if (toX >= fromX - 16) {
    const bend = Math.max(54, Math.min(220, Math.abs(toX - fromX) * 0.45));
    const cp1x = fromX + bend;
    const cp1y = fromY;
    const cp2x = toX - bend;
    const cp2y = toY;
    const midX = 0.125 * fromX + 0.375 * cp1x + 0.375 * cp2x + 0.125 * toX;
    const midY = 0.125 * fromY + 0.375 * cp1y + 0.375 * cp2y + 0.125 * toY;
    return {
      path: `M ${fromX} ${fromY} C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${toX} ${toY}`,
      midX,
      midY,
    };
  }

  const lead = 56;
  const verticalGap = Math.abs(toY - fromY);
  const laneY = verticalGap < DAG_NODE_HEIGHT + 28
    ? (toY <= fromY ? Math.min(fromY, toY) - 76 : Math.max(fromY, toY) + 76)
    : (fromY + toY) / 2;
  const midX = (fromX + toX) / 2;
  const path = [
    `M ${fromX} ${fromY}`,
    `C ${fromX + lead} ${fromY}, ${fromX + lead} ${laneY}, ${midX} ${laneY}`,
    `C ${toX - lead} ${laneY}, ${toX - lead} ${toY}, ${toX} ${toY}`,
  ].join(" ");
  return { path, midX, midY: laneY };
}

/**
 * 在连线拖拽或点选过程中查找吸附的目标节点。
 * 优先命中节点卡片矩形（含 10px 容差），其次命中对侧端口吸附半径。
 */
export function findSnapConnectionTarget(
  point: { x: number; y: number },
  nodes: readonly IdentifiedNode[],
  sourceNodeId: string,
  dragSide: "out" | "in",
  snapRadius = 38,
): string | null {
  const targetPortSide: "in" | "out" = dragSide === "out" ? "in" : "out";
  const pad = 10;

  let insideBestId: string | null = null;
  let insideBestDistSq = Number.POSITIVE_INFINITY;
  for (const node of nodes) {
    if (node.id === sourceNodeId) continue;
    if (
      point.x >= node.x - pad
      && point.x <= node.x + DAG_NODE_WIDTH + pad
      && point.y >= node.y - pad
      && point.y <= node.y + DAG_NODE_HEIGHT + pad
    ) {
      const cx = node.x + DAG_NODE_WIDTH / 2;
      const cy = node.y + DAG_NODE_HEIGHT / 2;
      const distSq = (point.x - cx) ** 2 + (point.y - cy) ** 2;
      if (distSq < insideBestDistSq) {
        insideBestDistSq = distSq;
        insideBestId = node.id;
      }
    }
  }
  if (insideBestId) return insideBestId;

  let portBestId: string | null = null;
  let portBestDistSq = snapRadius * snapRadius;
  for (const node of nodes) {
    if (node.id === sourceNodeId) continue;
    const port = getDagPortPosition(node, targetPortSide);
    const distSq = (point.x - port.x) ** 2 + (point.y - port.y) ** 2;
    if (distSq <= portBestDistSq) {
      portBestDistSq = distSq;
      portBestId = node.id;
    }
  }
  return portBestId;
}

/** 围绕视口内指定光标坐标缩放画布，保持光标所指的世界坐标不变。 */
export function computeDagZoomAroundPoint(
  currentPan: { x: number; y: number },
  currentZoom: number,
  nextZoom: number,
  cursorX: number,
  cursorY: number,
  stageOffset = { x: 40, y: 34 },
): { pan: { x: number; y: number }; zoom: number } {
  const wx = (cursorX - stageOffset.x - currentPan.x) / currentZoom;
  const wy = (cursorY - stageOffset.y - currentPan.y) / currentZoom;
  return {
    zoom: nextZoom,
    pan: {
      x: cursorX - stageOffset.x - wx * nextZoom,
      y: cursorY - stageOffset.y - wy * nextZoom,
    },
  };
}

export function findDagNodePosition(nodes: readonly PositionedNode[], anchor = nodes.at(-1)): PositionedNode {
  if (!anchor) return { x: 80, y: 120 };
  const stepX = DAG_NODE_WIDTH + 64;
  const stepY = DAG_NODE_HEIGHT + 48;
  const available = (x: number, y: number) => x >= 0 && y >= 0 &&
    nodes.every(node => Math.abs(node.x - x) >= stepX || Math.abs(node.y - y) >= stepY);
  const right = anchor.x + stepX;
  for (let row = 0; row <= nodes.length; row++) {
    for (const y of row ? [anchor.y + row * stepY, anchor.y - row * stepY] : [anchor.y]) {
      if (available(right, y)) return { x: right, y };
    }
  }
  return { x: Math.max(0, ...nodes.map(node => node.x)) + stepX, y: Math.max(0, anchor.y) };
}

export type DagNodeBounds = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
};

export function getDagNodeBounds(nodes: readonly PositionedNode[]): DagNodeBounds | null {
  if (!nodes.length) return null;
  const minX = Math.min(...nodes.map(node => node.x));
  const minY = Math.min(...nodes.map(node => node.y));
  const maxX = Math.max(...nodes.map(node => node.x + DAG_NODE_WIDTH));
  const maxY = Math.max(...nodes.map(node => node.y + DAG_NODE_HEIGHT));
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export function calculateDagFit(
  nodes: readonly PositionedNode[],
  viewportWidth: number,
  viewportHeight: number,
) {
  const bounds = getDagNodeBounds(nodes);
  if (!bounds) return null;
  const zoom = Math.min(
    1,
    Math.max(1, viewportWidth - 96) / bounds.width,
    Math.max(1, viewportHeight - 88) / bounds.height,
  );
  return {
    zoom,
    contentCenterX: 40 + ((bounds.minX + bounds.maxX) / 2) * zoom,
    contentCenterY: 34 + ((bounds.minY + bounds.maxY) / 2) * zoom,
  };
}
