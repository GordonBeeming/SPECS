import type { FloorLabelBox } from "./floorAnnotations";

export const MAX_CANVAS_PX = 14_000;
export const SCALE_AT_100_PERCENT = 14;
const ZOOM_STEP = SCALE_AT_100_PERCENT * .03;

export type FloorCamera = FloorLabelBox & { scale: number };

export function resizeFloorCamera(
  content: FloorLabelBox,
  viewport: Pick<FloorLabelBox, "width" | "height">,
  currentScale: number,
  direction: number,
): FloorCamera {
  const max = Math.min(36, MAX_CANVAS_PX / Math.max(content.width, content.height));
  const scale = Math.min(max, Math.max(Math.min(1, max), currentScale + Math.sign(direction) * ZOOM_STEP));
  const width = Math.max(content.width, viewport.width / scale);
  const height = Math.max(content.height, viewport.height / scale);
  return {
    x: content.x - (width - content.width) / 2,
    y: content.y - (height - content.height) / 2,
    width, height, scale,
  };
}
