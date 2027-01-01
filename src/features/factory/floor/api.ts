import { invoke } from "@/shared/tauri/invoke";
import type { FactoryFloorLayout, FactoryFloorState, FloorBlueprint } from "./types";

export const floorApi = {
  load: (factoryId: string, playthroughId?: string) =>
    invoke<FactoryFloorState>("get_factory_floor", { factoryId, playthroughId }),

  save: (factoryId: string, revision: number, layout: FactoryFloorLayout, playthroughId?: string) =>
    invoke<FactoryFloorState>("save_factory_floor", { factoryId, revision, layout, playthroughId }),

  listBlueprints: (playthroughId?: string) =>
    invoke<FloorBlueprint[]>("list_floor_blueprints", { playthroughId }),

  saveBlueprint: (blueprint: FloorBlueprint, playthroughId?: string) =>
    invoke<FloorBlueprint>("save_floor_blueprint", { blueprint, playthroughId }),
};
