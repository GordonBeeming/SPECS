/** One foundation is 8m across. Positions are whole metres relative to its grid. */
export type FloorSide = "west" | "east" | "north" | "south";

export interface FactoryFloor {
  id: string;
  name: string;
}

export interface FloorPoint {
  floorId: string;
  x: number;
  y: number;
}

export interface FloorPlacement extends FloorPoint {
  rotation?: 0 | 90 | 180 | 270;
  blueprintId?: string;
}

export type RoutingStrategy = "manifold" | "balanced";

export interface FloorBalancerPlacement extends FloorPoint {
  id: string;
  inputCount: number;
  outputCount: number;
  mark: number;
}

export type ManifoldSide = "west" | "east";

export interface FloorManifoldGroup {
  id: string;
  machineIds: string[];
  /** Clear metres between the machine envelopes in this row. */
  spacing: number;
  inputSide: ManifoldSide;
  outputSide: ManifoldSide;
}

export interface FactoryFloorLayout {
  floors: FactoryFloor[];
  /** Whole metres between floors. Older layouts default to 16m. */
  floorHeightM?: number;
  designTier?: number;
  routingStrategy?: RoutingStrategy;
  placementDensity?: "compact" | "roomy";
  balancers?: FloorBalancerPlacement[];
  /** Explicit membership and per-row settings, independent of the graph. */
  groups?: FloorManifoldGroup[];
  /** Use stable plan-node keys and a zero-based ordinal for individual machines. */
  placements: Record<string, FloorPlacement>;
  /** Ordered points on the course of an individual conveyor or pipe. */
  waypoints?: Record<string, FloorPoint[]>;
}

export interface FactoryFloorState {
  revision: number;
  layout: FactoryFloorLayout;
}

export interface FloorBlueprint {
  id: string;
  name: string;
  buildingId: string;
  widthM: number;
  depthM: number;
  inputSide?: FloorSide;
  outputSide?: FloorSide;
  /** Keep this value when editing an existing blueprint. Omit it on creation. */
  revision?: number;
}
