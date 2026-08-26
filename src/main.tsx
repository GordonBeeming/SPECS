import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { queryClient } from "@/shared/query/client";
import { bootstrapTheme } from "@/shared/theme/useThemeMode";
import { ErrorBoundary } from "@/shared/ui/ErrorBoundary";
import "@/shared/theme/brand.css";

bootstrapTheme();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);

/** If requestAnimationFrame below never fires, the splash still clears after this long. */
export const SPLASH_FALLBACK_MS = 1500;

/**
 * Fades `splash` out and drops it from the DOM. Tries a frame callback
 * first, for a transition that lines up with the browser's own paint,
 * but doesn't depend on it: a window positioned off every current
 * monitor never gets composited on macOS, so that callback can sit
 * pending forever, leaving "Loading…" on top of a fully populated
 * `#root` with nothing on screen to act on. The `fallbackMs` timeout
 * is what actually guarantees this runs.
 */
export function scheduleSplashClear(splash: HTMLElement, fallbackMs = SPLASH_FALLBACK_MS): void {
  let cleared = false;
  const clear = () => {
    if (cleared) return;
    cleared = true;
    splash.classList.add("splash-done");
    window.setTimeout(() => splash.remove(), 300);
  };
  requestAnimationFrame(clear);
  window.setTimeout(() => {
    if (cleared) return;
    // The only witness to the composite-never-happened condition this
    // fallback exists for — the rAF path stays silent since it's the
    // expected one.
    console.warn("Splash cleared by the fallback timeout; requestAnimationFrame never fired.");
    clear();
  }, fallbackMs);
}

// React owns the screen now — fade the index.html splash out and drop
// it from the DOM once the transition lands.
const splash = document.getElementById("splash");
if (splash) scheduleSplashClear(splash);
