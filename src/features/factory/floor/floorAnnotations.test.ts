import { describe, expect, it } from "vitest";
import { placeFloorLabels, type FloorLabelBox } from "./floorAnnotations";

const box = (x: number, y: number, width = 12, height = 3) => ({ x, y, width, height });
const candidate = (id: string, ...options: FloorLabelBox[]) => ({
  id, text: id, anchor: { x: 0, y: 0 }, width: 12, height: 3, options,
});

describe("floor label placement", () => {
  it("keeps caller priority and uses the next option when a label is already there", () => {
    const near = box(8, 8);
    const far = box(8, 12);
    const high = candidate("machine bank", near);
    const low = candidate("belt rate", near, far);
    const third = candidate("duplicate", far, near);
    const bounds = box(0, 0, 40, 40);

    expect(placeFloorLabels([high, low, third], [], bounds)).toEqual([
      { candidate: high, box: near }, { candidate: low, box: far },
    ]);
    expect(placeFloorLabels([low, high, third], [], bounds)).toEqual([
      { candidate: low, box: near }, { candidate: third, box: far },
    ]);
  });

  it("avoids equipment and belt envelopes, permits touching, and skips clipped options", () => {
    const bounds = box(-32, -32, 64, 64);
    const equipment = box(-21, -3, 8, 12);
    const belt = box(-32, 12, 64, 2);
    const fit = box(-25, 9);
    const label = candidate("Iron Ore", box(21, 3), box(-20, -5), box(-25, 11), fit);

    expect(placeFloorLabels([label], [equipment, belt], bounds)).toEqual([{ candidate: label, box: fit }]);
  });

  it("checks oversized obstacles and options without filling the index with empty cells", () => {
    const bounds = box(0, 0, 4096, 4096);
    const wideBelt = box(0, 256, 4096, 2);
    const blocked = candidate("belt mark", box(900, 255));
    const fit = box(900, 300);
    const clear = candidate("material", fit);
    const wideLabel = candidate("bank", box(0, 299, 4096, 4));

    expect(placeFloorLabels([blocked, clear, wideLabel], [wideBelt], bounds)).toEqual([
      { candidate: clear, box: fit },
    ]);
  });
});
