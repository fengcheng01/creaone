import type { WorkflowGraphNode } from "../types/contract";

type MinimapNodeStatus = "idle" | "running" | "waiting" | "done" | "failed";
const MINIMAP_NODE_WIDTH = 242;
const MINIMAP_NODE_HEIGHT = 112;

export interface WorkflowMinimapProjection {
  width: number;
  height: number;
  minX: number;
  minY: number;
  worldWidth: number;
  worldHeight: number;
  scale: number;
  offsetX: number;
  offsetY: number;
  nodes: Array<{
    id: string;
    x: number;
    y: number;
    width: number;
    height: number;
    status: MinimapNodeStatus;
  }>;
  viewport: { x: number; y: number; width: number; height: number };
}

export function projectWorkflowMinimap(
  nodes: readonly WorkflowGraphNode[],
  viewport: { x: number; y: number; zoom: number },
  canvas: { width: number; height: number },
  statusById: Record<string, MinimapNodeStatus> = {},
  size = { width: 176, height: 104 }
): WorkflowMinimapProjection {
  const padding = 12;
  const rawMinX = nodes.length ? Math.min(...nodes.map(node => node.x)) - 72 : 0;
  const rawMaxX = nodes.length
    ? Math.max(...nodes.map(node => node.x + MINIMAP_NODE_WIDTH)) + 72
    : 800;
  const rawMinY = nodes.length ? Math.min(...nodes.map(node => node.y)) - 64 : 0;
  const rawMaxY = nodes.length
    ? Math.max(...nodes.map(node => node.y + MINIMAP_NODE_HEIGHT)) + 64
    : 500;
  const worldWidth = Math.max(520, rawMaxX - rawMinX);
  const worldHeight = Math.max(320, rawMaxY - rawMinY);
  const minX = rawMinX - (worldWidth - (rawMaxX - rawMinX)) / 2;
  const minY = rawMinY - (worldHeight - (rawMaxY - rawMinY)) / 2;
  const scale = Math.min(
    (size.width - padding * 2) / worldWidth,
    (size.height - padding * 2) / worldHeight
  );
  const contentWidth = worldWidth * scale;
  const contentHeight = worldHeight * scale;
  const offsetX = (size.width - contentWidth) / 2;
  const offsetY = (size.height - contentHeight) / 2;
  const mapX = (x: number) => offsetX + (x - minX) * scale;
  const mapY = (y: number) => offsetY + (y - minY) * scale;
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const zoom = Math.max(0.1, viewport.zoom);
  const left = clamp(mapX(-viewport.x / zoom), offsetX, offsetX + contentWidth);
  const top = clamp(mapY(-viewport.y / zoom), offsetY, offsetY + contentHeight);
  const right = clamp(
    mapX((-viewport.x + canvas.width) / zoom),
    offsetX,
    offsetX + contentWidth
  );
  const bottom = clamp(
    mapY((-viewport.y + canvas.height) / zoom),
    offsetY,
    offsetY + contentHeight
  );

  return {
    width: size.width,
    height: size.height,
    minX,
    minY,
    worldWidth,
    worldHeight,
    scale,
    offsetX,
    offsetY,
    nodes: nodes.map(node => ({
      id: node.id,
      x: mapX(node.x),
      y: mapY(node.y),
      width: MINIMAP_NODE_WIDTH * scale,
      height: MINIMAP_NODE_HEIGHT * scale,
      status: statusById[node.id] ?? "idle",
    })),
    viewport: {
      x: left,
      y: top,
      width: Math.max(6, right - left),
      height: Math.max(6, bottom - top),
    },
  };
}

export function minimapPointToWorld(
  projection: WorkflowMinimapProjection,
  localX: number,
  localY: number
): { x: number; y: number } {
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  return {
    x: projection.minX + clamp(
      (localX - projection.offsetX) / projection.scale,
      0,
      projection.worldWidth
    ),
    y: projection.minY + clamp(
      (localY - projection.offsetY) / projection.scale,
      0,
      projection.worldHeight
    ),
  };
}

export function workflowViewportWorldCenter(
  viewport: { x: number; y: number; zoom: number },
  canvas: { width: number; height: number }
): { x: number; y: number } {
  const zoom = Math.max(0.1, viewport.zoom);
  return {
    x: (-viewport.x + canvas.width / 2) / zoom,
    y: (-viewport.y + canvas.height / 2) / zoom,
  };
}
