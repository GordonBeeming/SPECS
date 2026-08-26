import { describe, expect, it } from "vitest";
import type { Recipe } from "@/features/library/types";

import { defaultTargetIpm } from "./defaultRate";

const standardBeam: Recipe = {
  id: "Recipe_Beam_C",
  name: "Encased Industrial Beam",
  buildingId: "Desc_AssemblerMk1_C",
  isAlt: false,
  unlockTier: 4,
  cycleSeconds: 10,
  inputs: [{ itemId: "Desc_SteelIngot_C", perMinute: 24 }],
  outputs: [{ itemId: "Desc_IndustrialBeam_C", perMinute: 6 }],
};

const altBeam: Recipe = {
  ...standardBeam,
  id: "Recipe_Alternate_Beam_C",
  name: "Alternate: Beam",
  isAlt: true,
  outputs: [{ itemId: "Desc_IndustrialBeam_C", perMinute: 15 }],
};

const cable: Recipe = {
  id: "Recipe_Cable_C",
  name: "Cable",
  buildingId: "Desc_ConstructorMk1_C",
  isAlt: false,
  unlockTier: 0,
  cycleSeconds: 2,
  inputs: [{ itemId: "Desc_Wire_C", perMinute: 60 }],
  outputs: [{ itemId: "Desc_Cable_C", perMinute: 30 }],
};

function byOutput(recipes: Recipe[]): Map<string, Recipe[]> {
  const m = new Map<string, Recipe[]>();
  for (const r of recipes) {
    for (const o of r.outputs) {
      const arr = m.get(o.itemId) ?? [];
      arr.push(r);
      m.set(o.itemId, arr);
    }
  }
  return m;
}

describe("defaultTargetIpm", () => {
  it("uses the standard recipe's one-machine output", () => {
    expect(defaultTargetIpm("Desc_IndustrialBeam_C", byOutput([standardBeam]))).toBe(6);
  });

  it("prefers the standard recipe over an alt when both exist", () => {
    expect(defaultTargetIpm("Desc_IndustrialBeam_C", byOutput([altBeam, standardBeam]))).toBe(6);
  });

  it("falls back to an alt's output when only alts are reachable", () => {
    expect(defaultTargetIpm("Desc_IndustrialBeam_C", byOutput([altBeam]))).toBe(15);
  });

  it("gives two different items two different rates", () => {
    const map = byOutput([standardBeam, cable]);
    expect(defaultTargetIpm("Desc_IndustrialBeam_C", map)).toBe(6);
    expect(defaultTargetIpm("Desc_Cable_C", map)).toBe(30);
    expect(defaultTargetIpm("Desc_IndustrialBeam_C", map)).not.toBe(
      defaultTargetIpm("Desc_Cable_C", map),
    );
  });

  it("falls back to the neutral default for an item with no known recipe", () => {
    expect(defaultTargetIpm("Desc_Unknown_C", byOutput([standardBeam]))).toBe(60);
  });
});
