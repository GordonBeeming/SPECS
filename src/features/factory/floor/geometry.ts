export type MachinePort = {
  direction: "input" | "output";
  medium: "belt" | "pipe";
  face: "north" | "south" | "east" | "west" | null;
  /** Lateral distance from the face centre. Positive runs east or south. */
  offsetM: number | null;
};

export interface MachineGeometry {
  widthM: number;
  depthM: number;
  heightM: number;
  ports: readonly MachinePort[];
  sourceUrl: string;
}

function slots(
  direction: MachinePort["direction"],
  medium: MachinePort["medium"],
  count: number,
): MachinePort[] {
  return Array.from({ length: count }, () => ({
    direction,
    medium,
    face: null,
    offsetM: null,
  }));
}

// Normalized north-in/south-out orientation. The wiki's gallery shows the
// starter buildings connected along the centre lines of both faces:
// https://satisfactory.wiki.gg/wiki/File:Concrete_production.png
// https://satisfactory.wiki.gg/wiki/File:Boot_strap_factory.png
// These are plan-view face anchors. They do not specify the socket's height
// or inset, conveyor bend clearance, or the building's full collision mesh.
const centeredBeltEnds: readonly MachinePort[] = [
  { direction: "input", medium: "belt", face: "north", offsetM: 0 },
  { direction: "output", medium: "belt", face: "south", offsetM: 0 },
];

function machine(
  wikiPage: string,
  [widthM, depthM, heightM]: [number, number, number],
  ports: readonly MachinePort[],
): MachineGeometry {
  return {
    widthM,
    depthM,
    heightM,
    ports,
    sourceUrl: `https://satisfactory.wiki.gg/wiki/${wikiPage}`,
  };
}

const miner = machine("Miner", [6, 14, 18], slots("output", "belt", 1));

// Published dimensions and connector counts come from the linked building
// infoboxes. Keep unknown placements explicit. The existence of an input
// in the recipe does not identify the physical socket that serves it.
const standardGeometry = new Map<string, MachineGeometry>([
  ["Build_SmelterMk1_C", machine("Smelter", [5, 10, 8.5], centeredBeltEnds)],
  ["Build_ConstructorMk1_C", machine("Constructor", [8, 10, 8.5], centeredBeltEnds)],
  // Face anchors project the measured sockets onto the planning envelope.
  // https://github.com/ftovaro/satisfactory-blueprints/blob/main/data/connectors.json
  ["Build_AssemblerMk1_C", machine("Assembler", [9, 16, 11], [
    { direction: "input", medium: "belt", face: "north", offsetM: 2 },
    { direction: "input", medium: "belt", face: "north", offsetM: -2 },
    { direction: "output", medium: "belt", face: "south", offsetM: 0 },
  ])],
  ["Build_FoundryMk1_C", machine("Foundry", [10, 10, 9], [
    ...slots("input", "belt", 2), ...slots("output", "belt", 1),
  ])],
  ["Build_ManufacturerMk1_C", machine("Manufacturer", [18, 20, 12], [
    ...slots("input", "belt", 4), ...slots("output", "belt", 1),
  ])],
  ["Build_OilRefinery_C", machine("Refinery", [10, 22, 30], [
    ...slots("input", "belt", 1), ...slots("output", "belt", 1),
    ...slots("input", "pipe", 1), ...slots("output", "pipe", 1),
  ])],
  ["Build_Blender_C", machine("Blender", [18, 16, 15], [
    ...slots("input", "belt", 2), ...slots("output", "belt", 1),
    ...slots("input", "pipe", 2), ...slots("output", "pipe", 1),
  ])],
  ["Build_Packager_C", machine("Packager", [8, 8, 12], [
    ...slots("input", "belt", 1), ...slots("output", "belt", 1),
    ...slots("input", "pipe", 1), ...slots("output", "pipe", 1),
  ])],
  ["Build_Converter_C", machine("Converter", [16, 16, 18], [
    ...slots("input", "belt", 2), ...slots("output", "belt", 1),
    ...slots("output", "pipe", 1),
  ])],
  ["Build_QuantumEncoder_C", machine("Quantum_Encoder", [22, 50, 18], [
    ...slots("input", "belt", 3), ...slots("output", "belt", 1),
    ...slots("input", "pipe", 1), ...slots("output", "pipe", 1),
  ])],
  ["Build_HadronCollider_C", machine("Particle_Accelerator", [24, 38, 32], [
    ...slots("input", "belt", 2), ...slots("output", "belt", 1),
    ...slots("input", "pipe", 1),
  ])],
  ["Build_GeneratorNuclear_C", machine("Nuclear_Power_Plant", [36, 43, 39], [
    ...slots("input", "belt", 1), ...slots("output", "belt", 1),
    ...slots("input", "pipe", 1),
  ])],
  ["Build_MinerMk1_C", miner],
  ["Build_MinerMk2_C", miner],
  ["Build_MinerMk3_C", miner],
  ["Build_OilPump_C", machine("Oil_Extractor", [8, 14, 20], slots("output", "pipe", 1))],
  ["Build_WaterPump_C", machine("Water_Extractor", [20, 19.5, 26], slots("output", "pipe", 1))],
  ["Build_FrackingSmasher_C", machine("Resource_Well_Pressurizer", [20, 20, 23], [])],
  ["Build_FrackingExtractor_C", machine("Resource_Well_Pressurizer#Extractor-0", [4, 4, 5], slots("output", "pipe", 1))],
]);

export function standardMachineGeometry(buildingId: string): MachineGeometry | undefined {
  return standardGeometry.get(buildingId);
}
