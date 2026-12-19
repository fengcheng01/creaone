export const DAG_NODE_WIDTH = 208;
export const DAG_NODE_HEIGHT = 86;
export const DAG_FIT_MIN_ZOOM = 0.68;

type PositionedNode = { x: number; y: number };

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
    Math.max(
      DAG_FIT_MIN_ZOOM,
      Math.min((viewportWidth - 96) / bounds.width, (viewportHeight - 88) / bounds.height),
    ),
  );
  return {
    zoom,
    contentCenterX: 40 + ((bounds.minX + bounds.maxX) / 2) * zoom,
    contentCenterY: 34 + ((bounds.minY + bounds.maxY) / 2) * zoom,
  };
}
