import { afterEach, describe, expect, it } from "vitest";
import { focusMapOnResource, useNavStore } from "./nav-store";

afterEach(() => {
  useNavStore.setState({
    pendingFactoryId: null,
    pendingRoute: null,
    pendingMapResourceFilter: null,
  });
});

describe("focusMapOnResource", () => {
  it("sets the resource intent and requests the map route together", () => {
    focusMapOnResource("Desc_OreIron_C");
    expect(useNavStore.getState().pendingMapResourceFilter).toBe("Desc_OreIron_C");
    expect(useNavStore.getState().pendingRoute).toBe("map");
  });
});

describe("takePendingMapResourceFilter", () => {
  it("reads and clears in one call, so a later take doesn't repeat it", () => {
    useNavStore.getState().focusMapResource("Desc_OreCopper_C");
    expect(useNavStore.getState().takePendingMapResourceFilter()).toBe("Desc_OreCopper_C");
    expect(useNavStore.getState().pendingMapResourceFilter).toBeNull();
    expect(useNavStore.getState().takePendingMapResourceFilter()).toBeNull();
  });

  it("returns null when nothing was ever requested", () => {
    expect(useNavStore.getState().takePendingMapResourceFilter()).toBeNull();
  });
});
