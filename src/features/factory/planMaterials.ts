import type { PlanGraph } from "@/features/planner/types";
import { assignRoutePatterns } from "@/shared/theme/materialRoutes";

export function planMaterials(graph: PlanGraph) {
  const names = new Map(graph.edges.map(({ itemId, itemName }) => [itemId, itemName]));
  const neighbours = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    if (node.kind !== "recipe") continue;
    for (const { itemId, itemName } of node.outputs) names.set(itemId, itemName);
    const materials = new Set([...node.inputs, ...node.outputs].map(({ itemId }) => itemId));
    for (const material of materials) {
      const nearby = neighbours.get(material) ?? new Set<string>();
      for (const other of materials) {
        if (other !== material) nearby.add(other);
      }
      neighbours.set(material, nearby);
    }
  }
  return {
    entries: [...names].sort(([, a], [, b]) => a.localeCompare(b)),
    patterns: assignRoutePatterns(names.keys(), neighbours),
  };
}
