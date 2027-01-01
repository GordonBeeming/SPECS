import { test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// `import.meta.dirname` is a recent Node 20+ addition that isn't part
// of the ESM spec; under Bun/older runners it can be undefined and
// `resolve(undefined, …)` then throws. The fileURLToPath pattern works
// everywhere ESM does, matching the rest of the repo's scripts.
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Reference-screenshot suite. Captures the dark workspace
 * for each route at 1280×800 to `docs/screens/`. Run locally with:
 *
 *   bun run e2e:screenshots
 *
 * Anything that needs `invoke` to resolve before first paint (the
 * playthrough switcher's dropdown, anything inside the
 * factory/logistics/power slices) is screenshot'd in its initial
 * empty state — capturing real data flows is deferred to a packaged-
 * binary E2E pass.
 */

const OUT = resolve(__dirname, "../../docs/screens");
mkdirSync(OUT, { recursive: true });

// Only routes whose nav button is visible without an active playthrough.
// Library and Home both render from the bundled dataset; the others
// (Factories, Power, etc.) hide their nav entry until a playthrough is
// open, which a browser-only Playwright run can't satisfy. Production
// data captures need a packaged binary E2E pass.
const ROUTES = [
  { id: "home", nav: "Home" },
  { id: "library", nav: "Library" },
] as const;

for (const route of ROUTES) {
  test(`${route.id} — reference`, async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: route.nav }).click();
    await page.locator("#splash").waitFor({ state: "detached" });
    await page.screenshot({ path: resolve(OUT, `${route.id}-dark.png`), fullPage: false, animations: "disabled" });
  });
}
