const ROUTE_PATTERNS = [
  [1.3, 1.8],
  [3.2, 1.65],
  [3, 1.15, .7, 1.15],
  [.65, 1.35],
  [2.7, 1.1, .65, 1, .65, 1.2],
  [1.9, .8, 1.9, 2.2],
  [4.2, 3.4],
  [.55, 2.2],
  [1, .8, 3.9, 2],
  [1.1, .7, 1.1, 2.8],
  [5, 1.1, .6, 1.1],
  [.9, 1, .9, 1, .9, 2.6],
] as const;

// Keep these closely related materials distinct in the same starter factory.
const starterPatterns: Readonly<Record<string, number>> = {
  Desc_OreIron_C: 3,
  Desc_IronIngot_C: 0,
  Desc_IronPlate_C: 1,
  Desc_IronRod_C: 2,
  Desc_IronPlateReinforced_C: 4,
  Desc_IronScrew_C: 5,
  Desc_RawQuartz_C: 5,
  Desc_QuartzCrystal_C: 2,
  Desc_Silica_C: 1,
};

function preferredPattern(itemId: string): number {
  let key = 0;
  for (const char of itemId) key = (Math.imul(key, 31) + char.charCodeAt(0)) >>> 0;
  return Object.hasOwn(starterPatterns, itemId) ? starterPatterns[itemId] : key % ROUTE_PATTERNS.length;
}

export function assignRoutePatterns(
  itemIds: Iterable<string>,
  neighbours: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): ReadonlyMap<string, number> {
  const items = [...new Set(itemIds)].sort((a, b) =>
    Number(Object.hasOwn(starterPatterns, b)) - Number(Object.hasOwn(starterPatterns, a)) || a.localeCompare(b));
  const result = new Map<string, number>();
  const counts = ROUTE_PATTERNS.map(() => 0);
  const pending: string[] = [];
  for (const item of items) {
    const index = preferredPattern(item);
    if (counts[index]) pending.push(item);
    else {
      result.set(item, index);
      counts[index]++;
    }
  }
  for (const item of pending) {
    const preferred = preferredPattern(item);
    const scores = [...counts];
    for (const other of neighbours.get(item) ?? []) {
      const assigned = result.get(other);
      if (assigned !== undefined) scores[assigned] += items.length + 1;
    }
    // Use the preferred rhythm to break ties. If the plan uses more
    // textures than fit in the key, share across unrelated branches first.
    let choice = preferred;
    for (let step = 1; step < scores.length; step++) {
      const candidate = (preferred + step) % scores.length;
      if (scores[candidate] < scores[choice]) choice = candidate;
    }
    result.set(item, choice);
    counts[choice]++;
  }
  return result;
}

export function materialRouteDash(itemId: string, scale = 1, assignment?: ReadonlyMap<string, number>): string {
  const index = assignment?.get(itemId) ?? preferredPattern(itemId);
  return ROUTE_PATTERNS[index].map((length) => Number((length * scale).toFixed(2))).join(" ");
}

export function shortRouteName(name: string): string {
  if (name === "Reinforced Iron Plate") return "RIP";
  if (name.startsWith("Iron ") && name.split(" ").length === 2) return name.slice(5);
  return name;
}
