import type { PlanGraph } from "@/features/planner/types";

/** One alt recipe step whose own upstream chain reaches a raw
 * resource this factory hasn't claimed a node for. */
export interface AltRawIntroduction {
  nodeKey: string;
  /** Raw item names it pulls in, sorted, for the notice's wording. */
  unclaimedRawNames: string[];
}

/**
 * Alts the solver picked whose upstream chain reaches a raw resource
 * with zero claimed supply — not merely short of it, which is what
 * `rawShort` already covers, but genuinely unclaimed anywhere on the
 * map. The optimizer scores recipes on their merits alone, and this
 * module only reports the consequence — it never feeds back into the
 * solve, it only names the trade so a manual switch to the base
 * recipe is an informed choice instead of a surprise miner and belt
 * for a resource a factory has nothing else to do with.
 *
 * Walks the *live* solved graph's own edges rather than re-deriving a
 * recipe's ingredient tree from the library — the graph already has
 * the real chain, alts and all, so this only has to follow it
 * backward from each alt step to whatever raw nodes feed it.
 */
export function altRawIntroductions(graph: PlanGraph): AltRawIntroduction[] {
  const byKey = new Map(graph.nodes.map((n) => [n.nodeKey, n]));
  const producersOf = new Map<string, string[]>();
  for (const e of graph.edges) {
    const arr = producersOf.get(e.toNode) ?? [];
    arr.push(e.fromNode);
    producersOf.set(e.toNode, arr);
  }

  const results: AltRawIntroduction[] = [];
  for (const node of graph.nodes) {
    if (node.kind !== "recipe" || !node.isAlt) continue;

    const seen = new Set<string>([node.nodeKey]);
    const stack = [...(producersOf.get(node.nodeKey) ?? [])];
    const unclaimed = new Map<string, string>();
    while (stack.length > 0) {
      const key = stack.pop();
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      const upstream = byKey.get(key);
      if (!upstream) continue;
      if (upstream.kind === "raw") {
        // Zero claimed, not merely short of it — an under-claimed
        // resource already has its own `rawShort` warning to explain
        // itself; this is about a resource that's nowhere on the map.
        if (upstream.claimedSupplyIpm <= 0) {
          unclaimed.set(upstream.itemId, upstream.itemName);
        }
        continue;
      }
      for (const next of producersOf.get(key) ?? []) stack.push(next);
    }

    if (unclaimed.size > 0) {
      results.push({
        nodeKey: node.nodeKey,
        unclaimedRawNames: [...unclaimed.values()].sort(),
      });
    }
  }
  return results;
}

/**
 * The same result, keyed by node. The canvas renders one card per
 * node and needs its own entry (or none) — walking the array with
 * `.find()` per card turns one graph-wide DFS into one per recipe
 * node on every pan/zoom frame; a map built once per graph keeps the
 * per-card lookup at O(1) and keeps each node's own entry from ever
 * being read against a different one.
 */
export function altRawIntroductionsByNode(graph: PlanGraph): Map<string, AltRawIntroduction> {
  return new Map(altRawIntroductions(graph).map((intro) => [intro.nodeKey, intro]));
}
