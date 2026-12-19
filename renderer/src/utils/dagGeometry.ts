export const DAG_NODE_WIDTH = 208;
export const DAG_NODE_HEIGHT = 86;

type PositionedNode = { x: number; y: number };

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
