import { describe, expect, it } from "vitest";
import palette from "./material-colors.json";
import { assignRoutePatterns, materialRouteDash, shortRouteName } from "./materialRoutes";

describe("material route textures", () => {
  it("distinguishes the materials sharing the reinforced iron plate floor without using hue", () => {
    const items = [
      "Desc_OreIron_C", "Desc_IronIngot_C", "Desc_IronPlate_C",
      "Desc_IronRod_C", "Desc_IronPlateReinforced_C", "Desc_IronScrew_C",
    ];
    const patterns = assignRoutePatterns(items);
    expect(new Set(items.map((id) => materialRouteDash(id, 1, patterns))).size).toBe(items.length);
  });

  it("keeps comparable materials in adjacent production steps apart in a crowded plan", () => {
    const pairs = [
      ["Desc_SteelPlate_C", "Desc_Cement_C"],
      ["Desc_Stator_C", "Desc_Motor_C"],
      ["Desc_Battery_C", "Desc_AluminumCasing_C"],
      ["Desc_LiquidFuel_C", "Desc_Fuel_C"],
      ["Desc_NitrogenGas_C", "Desc_AluminumCasing_C"],
    ];
    const neighbours = new Map<string, Set<string>>();
    for (const [first, second] of pairs) {
      for (const [a, b] of [[first, second], [second, first]]) {
        const related = neighbours.get(a) ?? new Set<string>();
        related.add(b);
        neighbours.set(a, related);
      }
    }
    const all = Object.keys(palette);
    const assignment = assignRoutePatterns(all, neighbours);
    expect(assignRoutePatterns([...all].reverse(), neighbours)).toEqual(assignment);
    for (const [first, second] of pairs) {
      expect(materialRouteDash(first, 1, assignment)).not.toBe(materialRouteDash(second, 1, assignment));
    }
    expect(shortRouteName("Alumina Solution")).not.toBe(shortRouteName("Aluminum Scrap"));
  });
});
