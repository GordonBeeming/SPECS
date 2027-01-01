# SPECS Design System

The single source of truth for visual decisions in SPECS. Every PR that touches
UI references this file; if a decision needs to change, update `DESIGN.md` first
and the code afterwards.

The base palette comes from the Gordon Beeming personal brand
(`~/.claude/skills/personal-brand-guidelines/`); SPECS extends it with
app-specific tokens (success/warn/danger, transport kinds, belt tiers). Every
pair is checked against the dark workspace surfaces.

## Brand tokens

All tokens are defined in `src/shared/theme/brand.css` and exposed as both CSS
variables and Tailwind v4 `@theme` tokens. Use Tailwind utilities (`bg-primary`,
`text-fg-muted`) in components rather than reaching for the variables directly,
unless an unusual case demands it.

### Dark workspace

| Token | Hex | Use |
| --- | --- | --- |
| `--color-bg` | `#101722` | App background |
| `--color-bg-raised` | `#182334` | Cards and modals |
| `--color-fg` | `#E9F1F6` | Primary text |
| `--color-fg-muted` | `#ABBDD0` | Secondary text |
| `--color-primary` | `#68DFF3` | Focus, selection and primary controls |
| `--color-accent` | `#7BE1C5` | Secondary accent |
| `--color-on-bright` | `#0D1723` | Text on bright fills |
| `--color-border` | `#37495D` | Borders and dividers |
| `--color-success` | `#73DFA0` | Healthy throughput |
| `--color-warning` | `#F4C675` | Underuse and capacity warnings |
| `--color-danger` | `#FF9698` | Missing inputs and over-capacity links |

Flow and the factory floor use `#111925` for the canvas, `#152233` for the
occupied foundation footprint and `#30455B` for quiet grid lines. Transport
marks retain separate colors in `brand.css`. Material routes use the editable
item palette and a non-color texture.

## Typography

System sans-serif stack: `-apple-system, "Segoe UI", system-ui, sans-serif`.
System monospace for code and numerical readouts. `font-feature-settings:
"tnum" 1` is set globally so throughput numbers (45 ipm, 120 ipm, 1200 ipm) are
column-aligned.

| Use            | Tailwind class | Notes                                   |
| -------------- | -------------- | --------------------------------------- |
| Page heading   | `text-2xl font-semibold` |                                  |
| Section heading| `text-lg font-semibold`  |                                  |
| Body           | `text-sm`                |                                  |
| Caption        | `text-xs text-fg-muted`  |                                  |
| Numerical      | `tabular-nums font-mono` | for throughput / power readouts |

## Appearance

SPECS uses one dark theme. The splash, main window and factory pop-outs all
use the workspace background during startup and document load.

## Component standards

Branded primitives live in `src/shared/ui/`. Anything reused across slices goes
here and references brand tokens (no slice should hard-code colours).

- `Button` — `primary` and `ghost` variants. Always pair icon-only buttons
  with `aria-label`.
- `Card` — raised surface with subtle border. Default padding `p-5`.
- `Badge` — pill with `neutral / success / warning / danger` tones. Colour is
  never the only signal — pair with a Lucide icon.
- `Dialog` — the modal contract, in one place. See below.
- `ConfirmDeleteButton` — the two-click delete. See below.

Add new primitives sparingly: a primitive only earns its slot if 2+ slices use
it. Otherwise keep it inside the slice.

### `Dialog`

Every modal in the app shares one contract, and it lives here rather than being
re-derived per screen: a `fixed inset-0 z-50 bg-black/40` backdrop carrying
`role="dialog" aria-modal="true"`, a `Card` inside it with an `<h2>` title wired
through `aria-labelledby` and a top-right `X` (`aria-label="Close"`), Escape via
a window listener, backdrop click, focus moved in on open and handed back to the
opening control on close.

**Modality is two separate mechanisms, and one of them is not the scrim.**

`fixed`, not `absolute`, is what covers the viewport. A scrim positioned against
a flex child covers only that child, so the header and app shell stay clickable
behind a dialog that looks modal, and anything reachable from them can be
operated while the dialog is still asking its question.

That settles the pointer only. Tab order is unrelated to where the backdrop
sits, and `aria-modal="true"` is a promise to assistive tech rather than a
behaviour the browser enforces — so keyboard containment is its own mechanism.
A dedicated `keydown` listener reads the focusables under the dialog fresh on
every Tab press, so a footer that changes while the dialog is open stays
correct, and wraps at the edges only: Tab past the last jumps to the first,
Shift+Tab past the first jumps to the last. Everything between the edges tabs
normally. Without it, a full-viewport scrim still lets a keyboard user tab onto
controls they cannot see.

The scrim is `bg-fg/30` with `backdrop-blur-sm`, a token rather than a raw
colour, so it follows the light and dark palettes like everything else.

**Initial focus** goes to `initialFocusRef` if given, then the first focusable
element in `children`, then the first in `footer`, then the dialog surface.
Content comes before footer because a dialog usually exists to collect
something, and the thing it collects is in the content. Focusing the action row
instead pushes every consumer into ordering its buttons defensively, so that the
control focus lands on is at least a safe one.

`dismissible={false}` removes the backdrop-click exit only. Escape and the close
control stay live, so a dialog mid-mutation can refuse a stray click without
becoming a trap.

### `ConfirmDeleteButton`

Tauri 2's webview suppresses `window.confirm()`, so a `confirm() ? delete : noop`
site silently does nothing. Every delete uses two clicks instead: the first arms,
the second fires.

**Arming never expires on a clock.** It clears on Escape, on blur, or on a
pointerdown outside the button. A timed auto-disarm asks the person to notice,
read and click again inside one window, which is a shorter budget than the pause
it takes to notice the button changed at all.

The armed state announces itself twice over, from one element: a sibling
`role="status" aria-live="polite"` span, empty and `sr-only` while idle, becomes
visible "Click again to confirm" text once armed. A trackpad user with no hover
gets the same information a screen-reader user does, and the idle case costs
nothing.

Do not hand-roll this pattern beside the primitive. A duplicate implementation
inherits none of the above, and a grep for the component's name will not find it.

## React Flow styling

- Nodes are factory cards. Header colour reflects factory category (set by the
  user; falls back to `--color-primary`). Body lists net inputs/outputs in
  tabular-nums.
- Edges are logistics links. Stroke colour comes from the transport-kind token
  (or belt-tier token for belt links). Stroke width grows from 1px to 4px as
  utilisation rises 0% → 100%; over 100% switches to `--color-danger` and adds
  a `!` icon at the midpoint.
- Edges that share a train route are dashed; tooltip lists every link on the
  route.

## Game icons

We **must not** invent icons for items and buildings. Players need to recognise
"Iron Plate" or "Manufacturer" instantly.

**Pack bundled:** the 64-pixel icon set from the community-maintained
[SatisfactoryTools](https://github.com/greeny/SatisfactoryTools) project
(`www/assets/images/items/*.png`), one icon per item, building, and
generator id in the v1.1 dataset.

- **Pack name + source URL:** SatisfactoryTools icon dump — `master` branch
  at `https://github.com/greeny/SatisfactoryTools/tree/master/www/assets/images/items`.
- **Pack version pinned:** Vendored when the v1.1 buildout PR landed.
  Re-fetch with `bun run scripts/fetch-icons.ts` against the same branch
  to pull anything new (idempotent).
- **Licence:** original PNG assets remain © Coffee Stain Studios; we bundle
  under the Coffee Stain fan-content policy. The SatisfactoryTools project
  itself is MIT-licensed.
- **Item ID → filename mapping:** SF class names like `Desc_IronIngot_C`
  map to `desc-ironingot-c_64.png` in the source repo (lowercase, `_` →
  `-`, `_64.png` suffix). The fetch script normalises back to the SPECS
  class-name basename (`Desc_IronIngot_C.png`) on disk so the runtime
  `<Icon itemId>` primitive needs no mapping table.
- **Bundle path:** `src/assets/icons/satisfactory/*.png`. Vite's
  `import.meta.glob` picks them up at build time; nothing reaches the
  network at runtime.

**Icon picker tiles carry their name.** The picker grids on
`auto-fill, minmax(84px, 1fr)` with the item name captioned under each
thumbnail, not on a fixed column count with icon-only tiles. At the size a
tile can afford, several of the game's icons are near-indistinguishable —
Iron Plate against Reinforced Iron Plate is the standing example — so a
picker that shows only the art asks the player to guess and confirm. A
`title` tooltip doesn't rescue it: hover pays out one tile at a time, after
you've already decided where to point. Selected state is conveyed by more
than colour.

The About panel credits Coffee Stain Studios + SatisfactoryTools by name.
If Coffee Stain ever objects, swap to "extract from the player's local
install on first run". The `<Icon itemId="…" />` component abstracts the
source — only the glob path changes.

## Map view

The Map tab renders the bundled `src/assets/map/satisfactory-map.webp`
(2048×1981, ~325 KB) as a flat background with two layers on top:
node markers + draggable factory pins.

- **Node markers** are 6 px dots for unclaimed, 10 px for claimed.
  Purity colours: Pure `#facc15` (gold), Normal `#94a3b8` (silver),
  Impure `#b45309` (copper). Tooltip carries resource name + purity +
  current ipm when claimed.
- **Rates render at one decimal everywhere**, through the shared `num()`
  formatter, markers and popover badges included. Rounding a claim to a whole
  number makes a marker reading "23 ipm" impossible to line up against a plan
  asking for 22.2/min, and the two surfaces have to agree or the comparison is
  guesswork.
- **A marker's click opens its card.** That holds for water extractor groups as
  well as resource nodes — anything else has to be a control that says what it
  does. Lock and unlock live on a labelled button inside the card, not on the
  marker's primary click, and the marker's tooltip names the gestures it still
  carries.
- **A layer turns itself on when something is placed on it.** Saving a water
  extractor group with "Show water extractors" off would otherwise make the
  thing just placed vanish with no cue.
- **Factory pins** are rounded chips with the factory's icon + name.
  The icon sits on a light `fg/20` disc — dark item renders (Modular
  Engine, coal) disappear straight onto the dark chip without it; the
  popover header uses the same disc. Drag-to-move writes straight to
  `factory.world_x/world_y` via the `set_factory_position` Tauri
  command — no intermediate buffer; the database is the source of
  truth.
- **Node data source:** the `nodes.json` catalog is derived from
  satisfactory-calculator.com's interactive-map JSON
  (`mapData/en-Stable.json`); per-purity counts + 3D coordinates for
  every ore, oil seep, fracking satellite, water well, nitrogen well,
  and geothermal vent. Credited in About.
- **Map image source:** community high-res game map (the same
  artwork SCIM uses, downsampled to 2048 px wide for bundle size).
  Used under Coffee Stain's fan-content policy.
- **Coordinate transform:** `src/features/map/transform.ts` maps
  in-game (x, y) to image pct. The world bounds are empirical
  approximations against the bundled catalog — if pins land
  off-target on the released map, tweak `WORLD_BOUNDS` rather than
  touching the renderer.
- **Factory links layer** (`MapLinksLayer`): every logistics link
  draws as one line per factory pair (items aggregate into a count
  chip; the tooltip lists them). With nothing selected the lines sit
  at 30% opacity; selecting a factory lights its lines (accent
  incoming, primary outgoing, arrowheads) and fades the rest to 8%.
  Toggleable via "Show factory links" (persisted).
- **Pin badges:** ⚡ top-right for power gear; a red top-left badge
  with a count + alert icon for unsourced inputs (colour is never the
  only signal — icon + tooltip ride along).
- **Drag-to-source:** the factory popover lists unsourced inputs
  with grab handles. Dragging one onto another pin assigns that
  factory as the source — same ghost-line gesture as node binding,
  green over a valid drop target. Self-drops are rejected.
- **Route transport:** select a factory to see its incoming and outgoing
  routes, with the other factory, item, rate, and chosen transport. Open a
  route from that list to choose belts, pipes, or another transport in
  the logistics editor. The saved route sets the endpoints, item, and
  rate. Closing the editor returns focus to the route on the map.
- **Quick-create:** choose **Place factory** or right-click the spot,
  then name the factory. The map selects the new pin. Drag resource
  nodes onto it, or open **Plan** to choose a product.
- **Placement loadout:** a pill at the top-right of the canvas shows
  the miner mark + clock new claims use and the defaults for water
  extractor groups ("Mk2 @ 150.5% · 4× @ 100%"); clicking expands
  the editor card. Persisted globally, like the filters.
- **Water extractor groups:** extractors are free-placed in game, so
  they get their own marker instead of a node claim — the droplet
  button in the zoom column arms placement (the cursor becomes a
  droplet), one click drops a group with the loadout defaults. A
  group holds up to two banks ("40 @ 100% and 2 @ 45%"), shows its
  total m³/min, binds to a factory like a node claim, and feeds the
  same supply pool the planner and ledgers read. Groups start
  unlocked (drag moves them); the lock in the popover pins them in
  place, after which dragging starts the bind-to-factory gesture —
  the same ghost line nodes use. Bound groups follow the node
  visibility rule (hidden unless their factory is selected) with a
  "Show water extractors" toggle to force them all visible, and get
  the same detach button on their input line.
- **Ledger link supply:** every factory ledger row carries
  `fromLinksPerMinute` — what arrives via incoming logistics links —
  next to the node supply. The popover's raw-demand rollup subtracts
  it before tracing to raw, so a factory importing its Copper Ingot
  never reads as "ore missing", and the ledger table only paints a
  deficit red when links don't cover it.
- **Clock inputs:** every clock control pairs the slider (whole
  steps, coarse scrubbing) with a typed input where decimals are
  first-class — 100.01–250.00, matching the x100 storage precision.
  Sliders alone are banned; precision lives in the text field.
- **Node card placement:** the selected-node card renders beside the
  marker it describes, not in a dock — claiming is a pointing action,
  and a card across the canvas from the thing pointed at has to be
  re-verified every time. It flips to the other side of the pointer
  rather than clipping, and both boxes (card and viewport) are
  measured from the DOM: a card grows and shrinks with its conditional
  rows, so an assumed height puts the Claim button off-screen. When the
  camera moves itself to a node, the anchor is where that marker
  actually landed — the pan clamps to keep bare canvas out of frame, so
  a node near the world's edge doesn't end up centred and a card pinned
  to the middle would point at empty map.
- **A pre-filled default has to be defensible, or there shouldn't be
  one.** A fresh claim's factory is picked in falling order of how much
  the app actually knows: the factory whose card is open, the only
  factory there is, the nearest factory *that's currently short of this
  resource*, then the nearest factory of any kind. Need outranks
  distance because distance alone answers a question nobody asked —
  offering a copper plant for an iron node is confidently wrong, and a
  plausible wrong answer gets accepted without reading in a way that
  "— none —" never does. Where none of those rules applies (two
  factories, neither placed, neither short) the picker stays empty
  rather than pre-binding a coin toss dressed as a measurement. The
  shortfall this reads is the same one the factory card's "Claim a
  node" button is built on, so the default can't disagree with the
  number that sent the player here.
- **The open card's node ignores the filters.** Whatever is selected
  stays rendered even when a resource, purity or claimed-node filter
  would hide it. The alternative — switching filters off to make room —
  rewrites preferences the player set deliberately, and they persist,
  so a one-off action would permanently change the saved view.
- **Stacked markers:** markers hold a constant on-screen size while
  the gap between them grows with zoom, so a cluster separates by
  zooming in. Below the zoom that separates them the top marker is the
  only route to the ones it covers, so activating it again pages
  through the stack, and a pager above the card names the position
  ("2 of 3 nodes stacked here"). The pager sits outside the card,
  which is keyed by node id: inside it, paging would unmount the
  button being pressed.

  A cluster belongs to the *place*, not to the marker you happened to
  ask. Membership is transitive — A covers B and B covers C without A
  covering C, and all three are one pile — so every member sees the
  same list in the same order. Built the other way, as "what overlaps
  this one", the count changes as you page, paging wanders into
  markers that were never in the pile, and the far members become
  unreachable: they can't be clicked either, because something is
  covering them.
- **Marker naming:** the accessible name describes the node (resource,
  purity, rate, coordinates, claim state) and stops there. Gesture
  hints — "click to bind or drag onto a factory" — live in `title`
  only: a name is re-announced on every focus pass, and click/drag
  name gestures a keyboard user doesn't have. Markers activate on
  Enter and Space, and Escape closes any open map card.

## Factory editor

There's one factory editor: the production plan designer below. The old
standalone "detail" view — a built-machines `@xyflow/react` graph with inline
machine editing — is gone, and every factory click (factories list, Home,
Network, Map pin, Space Elevator, validation findings) opens the designer
instead. The three things that pane uniquely offered now live in the designer's
header:

- **Ledger** toggle → left panel with the per-item current-flow table
  (`FactoryLedgerTable` over `factory_ledger`): produced vs consumed vs net for
  the machines actually built.
- **Add machine** toggle → left panel with `AddMachineForm` to add a machine by
  hand, outside the plan. Hand-added machines coexist with plan-materialised ones
  (`plan_node_key = NULL`).
- **Add power** toggle → left panel with this factory's generated / consumed /
  net figures and a form to add generators. It sits beside the ledger and
  add-machine panels rather than navigating away: the draw it balances against
  is already printed in the same header, so leaving the factory to act on it
  loses the number you came for. The whole-grid view stays one ghost button
  away, and the panel is the only route to power in a popped-out factory
  window, which has no app nav to jump to.

## Production plan designer

Factory design is outcome-first: the user names what the factory
should make ("60/min Cable", plus any other products) and the app
computes the whole production graph back to raw. The designer is a
**full-screen surface** (route `plan`) opened from anywhere a factory
is clicked — the sidebar hides, a back button returns to where the
user came from. The word "derive" never
appears in the UI; the feature is the **Production plan**, compute
is automatic on every edit, and the only verb is **Save plan**.

Two conventions the graph and its panels share:

- **A callout on a node card is bordered and tinted from one token**, at
  `border-<tone>/40 bg-<tone>/10` with a Lucide icon. The accent tone carries an
  offer the plan is making ("this factory already makes it — import instead");
  the warning tone carries a cost the plan has accepted on the player's behalf,
  such as an alternate recipe pulling in a raw resource this factory does not
  claim. Same shape, different tone, so the two read as a family rather than as
  unrelated boxes.
- **An inline action inside a sentence is underlined**, dotted and offset in the
  warning tone when the sentence is a shortfall, solid in the accent tone
  otherwise. A phrase that reads as a call to action has to be one. Plain text
  saying "(claim more nodes)", repeated once per shortfall row, is worse than
  saying nothing, because it sends the player looking for a control that is not
  there.

A control that changes nothing is a defect, not a cosmetic issue. A number field
either moves the plan or says why it cannot, and a rate that opens on a flat
default regardless of the item is one confirm away from a factory nobody asked
for — 60/min of Encased Industrial Beam is 240 Steel Beam and 300 Concrete.
Default a rate to one machine's output at 100% for the item actually chosen.

Layout, top to bottom:

1. **Header bar** — back button, factory name, targets strip
   (chip per product: icon + name + inline ipm input + remove,
   plus "Add product" backed by the tier-grouped item
   `FilterSelect`), totals, Save plan button
   (primary; dirty-state dot when unsaved edits exist).
   Totals read `N machines + M extractors · X MW`: the MW figure
   includes the factory's bound extractors, so the count names them
   too rather than letting the two numbers count different sets.
   The extractor half only appears when there are any, and the
   machine/extractor MW split sits in the tooltip.
2. **Sink strip** — raised strip naming what the plan throws away
   (`Sinking 145.5/min Petroleum Coke`), biggest first. In an oil
   plan, how much is being sunk is the number that separates a
   balanced refinery from one burning a third of its throughput, and
   it must not require finding a node on the canvas. Neutral card
   with an amber `Recycle` label, deliberately not the warnings
   banner's amber wash — sinking surplus is a fact about the plan,
   not a gap to close.
3. **Warnings banner** — amber strip listing supply gaps,
   unsourced inputs, cap shortfalls, and steps that need a tier the
   playthrough hasn't reached. Warn, don't block: the
   plan still renders and still saves.
4. **Canvas** — `@xyflow/react` + dagre (LR), one node per item.

Node cards (all 250 px wide, `tabular-nums` for rates):

- **Step** (`recipe:*` keys) — neutral card: item icon + name,
  `count× Building @ clock%`, MW, out-rate. EVERY step carries the
  recipe `FilterSelect` (standard + unlocked alts; Unpackage
  filtered) so any link in the chain re-recipes in place — node
  keys are item-based so the card keeps its position. Recipe
  options carry an `io` payload, so the dropdown reads like the
  in-game build menu: a second line per option with input icons +
  rates `→` output icons + rates (per machine at 100% clock,
  wrapping for 4-input Manufacturer alts; the panel widens to
  32rem when any option has the strip). The same strip shows in
  the factory graph's machine editor picker. **Import** opens a searchable
  list of factories with their available export rates. Pick one to request
  the full rate. The request reserves available production and shows any
  shortfall on both factories. **Manage mixed sources** opens the
  sources panel for sharing demand across sources or keeping some
  production local. **Export** offers the item to other factories.
  Product steps get a primary border and a **Product** badge. Edit
  their export rate inline.
- **Input** (`import:*`) — accent-bordered card for the item share
  that arrives from other factories. Lists each allocation
  (factory + ipm); unassigned demand shows the amber **Unsourced**
  badge ("a future factory will supply this") — a fully valid,
  saveable state. An item can be **mixed**: external sources absorb
  up to their caps and the local line elastically builds the
  remainder (a self-source row marks "build it here"). Removing the
  local source makes it a full import; "Build it here too" brings
  it back.
- **Sources panel** — docked right of the canvas per item: the
  local line ("Build it here", with a rate field that pins how much
  to build locally; empty = elastic remainder), external rows
  (cap-editable, each with the source factory's icon and what the
  last solve actually pulled from it), and a searchable add-list in
  four named groups: factories whose remaining export covers the
  whole need, factories that make it but haven't opened an export
  slice, factories that make it but not enough, and everyone else
  ("plan it there later"). Making the item is what earns a place in
  the list, not declaring an export — a factory with the item fully
  spare is a source you can have, and filing it under "plan it
  there later" hides a working flow behind a screen nobody has a
  reason to open. Remaining capacity = export − what others already
  draw; 0 stays selectable.
  Every row carries the way through with it. A factory that makes
  enough and exports none offers **Export it**: one click opens the
  slice and takes the source, no extra machines. One that would have
  to build more offers **Raise target**. A source already in the list
  gets the same affordance on its own row, asking for what it sends
  now plus the whole uncovered gap (raising any one short source
  closes it, so rows don't each ask for a share), and it lifts its
  own cap when the cap is what's binding. Gaps under 0.05/min are
  never mentioned, because they print as "0.0/min" and read as a
  warning about nothing.
  Each raise reports what it cost the exporter, wording a gap it
  opened differently from one it merely widened, and a collapsed
  tally holds the running cost of every raise in the session —
  after five of them that total otherwise only exists on the
  Validate screen. Accounting, never cascading edits: what closes an
  upstream gap is the user's call.
  An uncapped source only delivers what its plan
  actually offers — picking a factory that exports nothing leaves
  production local instead of tearing the local line to zero. An
  explicit cap is the user's override and wins regardless.
  "A future factory" stays available for fully unsourced inputs.
- **Exports** — a target's `export_ipm` is the slice offered to
  other factories ("produce 500, export 300, keep 200"). The Export
  button on any step adds the item as a product at its current
  rate; the slice is editable inline on the node and shows as an ↗
  badge on the product chip.
- **Raw** (`raw:*`) — leaf card for mined/pumped items: demand vs
  claimed-node supply, success tone when covered, danger + icon
  when short.
- **Byproduct** (`byproduct:*`) — sink card for surplus outputs
  nobody consumes (no netting in v1; honesty over magic). Warning
  tone, heavier dashed border, `Recycle` glyph, full-strength item
  name and rate: sunk output is throughput the factory is paying
  for and discarding, so it's never the quietest card on the
  canvas. A fluid surplus takes the danger tone instead — it can't
  be sunk at all.

The graph is computed by an **optimizer**, not a top-down recipe
walk: a small linear program picks the recipe mix that minimises
rarity-weighted raw consumption (weights = the whole map's yield per
resource at a fixed Mk3 @ 100% basis, iron ≈ 1.0; water is treated
as nearly free because extractors aren't node-bound). Byproducts net
against demand inside the balance constraints, so recycling loops
(scrap water back into alumina) and partial byproduct coverage
(silica from the alumina refinery topped up from quartz) come out
the way satisfactorytools renders them. Solid surplus goes to a
"Byproduct → sink" card; a fluid surplus has no sink in game, so its
card goes red and a warning names the stalled liquid. Recipe pins
still hold (a pinned item excludes other primary producers), and if
the solver fails or blows its time budget (2 s, tunable via the
`specs:solver:budget-ms` localStorage key until a settings page
exists) the greedy single-recipe chain renders instead, with a
banner line saying so.

Tier gating follows the **whole input chain**, never a recipe's own
`unlock_tier`: a recipe stamped Tier 5 whose ingredients don't ground
out until Tier 7 is a Tier 7 recipe. The optimizer's candidates are
gated on it, so a Tier 6 plan can't be handed a Tier 7 chain, and
the product picker groups on it, so a product's heading is the tier
it can really be made at (`Tier 7 — not unlocked yet` above the
playthrough's tier, with an `above your tier` hint). Products above
tier stay pickable (planning the endgame backwards is the point),
and the plan then carries an above-tier warning naming the tier it
needs and the steps that are out of reach. Alts count as available
at their own unlock tier, matching how the planner already plans
with alts before they're collected.

Rate fields accept fractions (`step="any"`): 2.5/min Computers and
37.5/min Screws are ordinary targets, and a whole-number step makes
the browser cancel the submit before any handler runs — a dialog
that silently refuses to close. Forms carrying a rate set
`noValidate` and own the check themselves, so a rejected value
always comes with a message.

Each plan has a **SAM** toggle in the header
(persisted in `factory_plan_option`): off by default, it removes
recipes whose chain needs SAM; a product that can only be made with
SAM forces it on and disables the switch (the 1.2 dataset carries
the full SAM/converter chain, so the gate is live).

Edges carry the item name + ipm as their label; items with several
producers emit a proportional edge from each (local lines, imports,
byproduct flows alike). A byproduct feeding back into the chain is a
**reuse** line: an amber outline around the material stroke and a "(reuse)" label suffix, because
piping those wrong is exactly how a line stalls — they must not read
like ordinary flows. Node
drags persist to `factory_plan_layout` (sparse; missing row = dagre
position). **The camera never moves on its own** — no fit/zoom/pan
on click or recompute; `Auto-arrange` is the explicit button that
re-runs the layout (and refits, since the user asked). Selection
survives recompute too: when an edit swaps an item's node kind
(recipe ↔ import), the selection follows the item instead of
silently clearing. Plans
**auto-save** once edits settle, and Back flushes any remainder —
leaving the designer can't lose work. Saving runs in one
transaction: plan inputs persist, the graph recomputes server-side,
plan-managed machines regenerate (manual machines survive via
`plan_node_key IS NULL`), and sourced inputs become logistics links
(self rows never do — they're the local-production marker).

**A saved plan keeps the recipes it was saved with.** The recipe each
step landed on is written back with the plan, so every later solve
rebuilds the same sheet. This matters because the pool the solver may
choose from widens on its own as the playthrough reaches new tiers,
and plenty of saves happen to a factory the player isn't looking at —
raising an exporter's target from someone else's Sources panel, or
dropping an unsourced input onto a pin. A plan is a build sheet for
machines already standing in the game, so a better plan arriving that
way puts the app and the factory quietly out of step with no record of
what moved. Collecting alts changes none of this. The checklist is an
inventory of hard drives; plans are computed against every alt
*reachable* at the current tier, and an uncollected one comes back as a
shopping-list note beside the graph.

**Re-optimize** is the only way in to a redesign, so it's always
available; a plan that already holds recipes is exactly the plan worth
re-solving, and a disabled button there leaves the player nothing to
press. It names the tier it would solve against rather than a count of
recipes, because "drops your 4 pinned recipes" reads as a threat to work
the player did when most of those recipes were the solver's own choice
and they pinned nothing. The confirmation says what can move — the
recipes, plus the imports and links a recipe change drags with them —
and an Undo rides the save.

**A plan save carries a link forward; it never rebuilds one.** The
transport kind, the plan under it, the notes beside it and the train it
rides are answers only the player can give, and a save that regenerated
the link row would quietly reset all four, on a re-optimize and on any
ordinary edit that re-saves the plan. A route still in the plan keeps its
link row and its id (a train route attaches by that id), and only the
throughput and the map-measured distance are restated. That's what lets
the Undo mean what it says: put the recipes back and the factory is as
it was. The one thing it can't return is a route the new recipes stopped
needing — that link is gone, and undoing brings the route back as a
plain belt. Both confirmations say so, because a partial undo the player
doesn't know is partial is worse than no undo: it removes the reason to
be careful.

The offer that sends people there lives on **Home**, under the tier
picker, since reaching a tier is what makes a better plan possible.
Every factory it names carries both sides of its machine and power
figures and the recipes that would swap. Applying is per factory,
because the whole point is being able to redesign the new plant and
leave the one already standing in the game alone.

**Both re-optimizes carry the same guard rails, because they are the
same act.** Neither is a redesign one click can reach, and both leave an
Undo on screen afterwards. Home's needs them more if anything: the
designer's edits a draft that still has to be saved, where Home's writes
the plan the moment it's confirmed, and its confirmation says as much.
Its Undo puts back the recipes the re-solve dropped rather than solving
again, since solving again is what produced the plan being undone.
Guard rails belong to the action, not to the screen it was pressed
from. Give one surface a cheaper version and that surface becomes the
way to redesign a factory by accident.

The header edits the factory in place: click the name to rename,
the icon to open the icon picker, the trash to delete (the
confirmation lists factories that currently draw inputs from this
one).

**Anywhere the player types a map position, they type the coordinates
the app already shows them.** Positions are stored in Unreal `cm`, and
that unit appears nowhere in the UI: a distance box in kilometres and a
compass select, echoing back the same `1.9km W · 1.2km N` string the map
and the resource rows print. Labelling a raw `World X` field with its
unit would make it legible but still unusable — the number the player
holds comes off a map pin, and there's no path from that to a cm value
without doing arithmetic in your head. Direction lives in the compass select and only
there, so a stray minus sign can't silently mirror a factory across the
map.
An empty plan opens a searchable, tier-grouped product picker.
Selecting a product builds the graph at one machine’s output. Edit
the rate in the product chip above the graph. **Skip for now** keeps
the factory empty, which is useful for factories that only generate
power. Incoming export requests appear in the picker so a new supplier
knows what to produce. The first product sets the factory icon when it
has none.

The legacy "Build to target" panel, the stage-list preview, and the
cross-factory Planner wizard are retired; manual "Add machine"
remains available behind a disclosure on factory detail for legacy
factories.

## Validate playthrough

The header's Validate button (ShieldCheck icon, next to the
playthrough switcher, disabled with no playthrough open) opens a
right-hand slide-over (`max-w-xl`, backdrop `bg-black/40`) that runs
the whole-playthrough sweep on mount. Presentation rules:

- Summary chips up top: error count in a `danger` pill, warning count
  in a `warning` pill, note count in a `primary` pill, current tier in
  a neutral pill, then the grid one-liner (danger-toned when net is
  negative). All three counts carry colour, icon and label together —
  `CircleAlert`, `TriangleAlert`, `Info`. The tier chip stays bare on
  purpose: it's metadata rather than a status, and the icon is what
  separates them rather than a font weight.
- **A finding names the control the player can actually reach.** A declared
  local build rate the plan had to outgrow reads "{item} — capped at
  {capIpm}/min here, and this plan needs {neededIpm}/min", not the
  import-shortfall sentence, because that one says to add a source and the
  factory may have no source rows at all. Two conditions that need different
  actions get different sentences, even when the number in them is the same.
  Both figures go through the shared `rate()` helper, so a whole number reads
  `20/min` rather than `20.0/min`, matching every rate in the app.
- Findings group under four sentence-case headings: "Above your
  tier", "Cross-factory flows", "Supply & power", "Alts you haven't
  collected". Rows are `bg-bg-raised` cards with a severity icon
  (CircleAlert danger / TriangleAlert warning / Info note); clickable
  rows deep-link to the owning view and close the panel.
- **Three severities, and the third one earns its place.** A note is
  something true the player should know that no action of theirs will
  ever retire. Two shapes qualify: nothing to fix (a hand-fed Biomass
  Burner has no node to claim, so counting it as a shortfall is an
  accusation the player can never answer), and nothing the app can see
  fixed (a segment carrying 280/min is four parallel belts, which is
  ordinary play, and laying them leaves it reading 280/min). Notes
  stay out of the error and warning counts, and the panel keeps its
  all-clear with the notes listed underneath, phrased as facts rather
  than demands: "needs 3 belts at Mk.2", never "or an underclock". A
  note that does describe an action has to describe one the player can
  actually take — Liquid Biofuel arrives by pipe, so the row names the
  hand-gathering at the root of its chain instead of telling anyone to
  hand-feed a fluid. Anything the player can fix *and the app then
  reads as fixed* stays a warning: a miner clocked past its single
  output port is unbuildable, and the warning clears the moment the
  claim's clock comes down. Softening a warning to a note to reach a
  clean sweep is the failure this level exists to prevent.
- **One port is one belt, wherever the port is.** The aggregate/single
  split is about how many ports the flow leaves through, not about
  extractors versus machines. A machine has one output port per item
  it makes, exactly as a miner does, and a splitter after either only
  divides what already came through. So a bank's rate divided by its
  machine count, above the best carrier unlocked, warns and names the
  two moves that exist — clock it down, or spread the same output over
  more machines — instead of a belt count. Several recipes reach that
  from one machine at stock clock: Biomass (Wood) is 300/min against
  Tier 0's 60/min belt. What's left for the note is flow that
  genuinely does leave through several ports and merge. The warning's
  unit is the producing node, never the segment, because one machine
  feeding two consumers splits into two under-cap segments while its
  single port still carries the sum.
- The hard-drive shopping list is its own warning-tinted card above
  the categories — it's the actionable output, not just another
  finding row.
- Validation reports, never blocks: nothing in the panel disables
  editing anywhere. Pairs with the planner rule that recipe pickers
  offer every tier-reachable alt, suffixing uncollected ones with
  "· not collected".
- For solid belt exports, validate local demand and all outbound
  requests together. A proven split lists the belt mark, splitter
  stages and how to merge the lanes, including any feedback loop.
  Production shortages show the missing rate. If the search cannot
  prove a single-trunk layout at the current tier, show a warning
  and suggest a higher production rate when it yields a valid split.

## Launch, app icon & window

- **App icon** is the Hexgauge mark — a gauge needle buried near the
  redline inside a hex-nut outline, signal cyan on `#1a1a1a`, with a
  ~9% transparent margin so the macOS dock size matches its
  neighbours. `app-icon.svg` at the repo root is the source of
  truth; rasterise to `app-icon.png` (1024², transparent corners)
  and run `bun run tauri icon app-icon.png` to regenerate
  `src-tauri/icons` (the ios/android outputs are deleted — no
  mobile targets).
- **Splash:** The static Hexgauge splash and Tauri window share the app's dark workspace surface. The operating system colour preference does not change route colours or the workspace.
- **Window state:** `tauri-plugin-window-state` restores size,
  position and maximized/fullscreen across launches. Minimized is
  never recorded as a state, so closing a minimized window restores
  the last real geometry.

## Accessibility

- Every text/background pair WCAG AA verified before committing a token change.
  A spot-check helper script lives at `scripts/check-contrast.ts` _(planned)_.
- Pair coloured fills with a verified foreground. Route colours have a minimum 4.5:1 contrast against the dark planning surfaces. Material names, quantitative labels and textures accompany colour. Pipes have distinct edges and reuse has an outline and a text label.
- Focus is never left on `document.body`. A floating card takes focus on open
  and returns it to the control that opened it on close; anything that
  remounts mid-interaction keeps its controls outside the remounting subtree.
- Motion that moves the viewport or loops (camera flights, pulsing rings) is
  guarded by `prefers-reduced-motion` — `motion-safe:` for CSS animation, a
  zero duration for scripted transforms.
- `*:focus-visible` shows a 2px primary outline with 2px offset.
- Never colour-only signalling. Every red gets an icon. Every dashed edge gets
  a tooltip. Every status badge has both colour + icon + label.

## Planning workspace

Home uses the world map as context and puts the Map and Space Elevator actions beside the current playthrough. The sidebar groups places by workspace, infrastructure and progress. The active destination uses the primary tint with a foreground label. Map filters and layer toggles sit behind a disclosure with an active-filter count, giving the map room when filters are closed.

Production nodes show the current recipe as a disclosure. Opening it reveals the searchable picker at that node. Escape or a selection closes the picker and returns focus to its trigger.

The Space Elevator puts the next phase first and shows how many parts have free production. Once every part is available, it estimates the time from zero stock from the slowest required part at the displayed free rates. Delivering parts and launching the project still happen in the game.

The floor and flow canvases share light architectural grid paper. Equipment silhouettes sit inside their measured envelopes. Belts show their physical lanes, carrier marks and direction; selected materials have a lane count and peak rate. Bank labels describe rows instead of repeating type labels over machines. Drag on empty grid to select a group, then drag any selected machine to move it. Shift-click edits the selection, and arrow keys move it on the metre grid. Routes recompute once after the move. Manifold is the default when machine banks can share capacity-checked trunks. Balanced is an explicit alternative. A factory design tier controls available carriers, while the floor marks planned machines and recipes above that tier. Conveyor-balancer presets have placeable envelopes, wiring and terminals to connect manually. Compact auto-placement uses a 12 m column pitch and a 20 m clear transfer aisle for starter iron banks; larger footprints widen the pitch. The 8 m scale bar shares units with the building outlines. Roomy spacing is available when the build needs access.

## Reference screenshots

Historical 1280 × 800 captures live under `docs/screens/`. Verify current visual changes against live workspace evidence.

## Material palette

`src/shared/theme/material-colors.json` maps bundled game item IDs to icon accents and readable route ink. Both the floor and Flow use that ink and share the factory's material textures. Texture assignments give each item a distinct pattern while space is available and prioritise materials feeding the same machine when patterns repeat. The floor legend pairs each name with the item icon and a patterned route sample. Route names and isolation remain available in large factories. The palette is editable independently of the routing engine.

## Factory floor

Flow stays the schematic for products, recipes and sources. Factory floor is a separate, saved, metre-based layout on an 8 × 8 m foundation grid. It expands recipe banks into individual building envelopes. Finished products start at the top and raw inputs enter from the bottom. Existing placements stay where the player saved them. A factory placed on the world map supplies the snapped grid origin. Machines can move between levels and within each level without changing the recipe plan.

Standard envelopes use published machine dimensions. Route anchors require mapped ports or the sides declared by a blueprint. A blueprint uses evenly spaced connections on the sides it declares. Floor spacing, lift positions and bus waypoints persist with the layout. Show the chosen mark and capacity on routed segments and list unresolved routing separately. Routing checks describe steady-state paths with known geometry. Pipe head lift and real building clearance still need checking in game.

A manifold group owns its machines, metre spacing, and the side where its input and output trunks meet the aisle. Both default to the west. Drag the group label to move the row as a unit, or drag a machine away to create a group with the same settings. Nearby compatible rows show a snap target before release. Group edits keep the floor camera in place. Hold Space and drag to pan at any zoom. Fit restores the overview. Modified-wheel zoom holds the world point beneath the cursor, even when the scrollbar reaches an edge.

Floor tools show the next click action and mark valid and blocked placement points on the canvas. Select & move shows controls for the selected equipment. Conveyor lift, Bus point and Belt balancer show their own setup fields and offer coordinate entry. Done or Escape restores Select & move.

Parallel lanes of the same material remain separate through their floor boundary. Raw feeds start side by side at the bottom and run north to their branches. Finished belts leave the top side by side at their individual rates. A three-belt corridor uses the 1 m, 4 m and 7 m positions inside one foundation before the belts branch. Between rows, the collector returns to the chosen side to feed the next manifold. When a shared corridor is blocked, routing checks identify the lanes that need separate approaches.

The foundation grid measures the buildable area. The scale occupies one grid cell, and the canvas shows the minimum rectangle of foundations that contains the floor plan. Generated rows sit within whole-foundation strips with space for transport aisles. Whole-metre moves let a player position equipment between foundation centres.

Independent manifold feeds enter from the group's inlet side. A top-up uses a side socket after a downstream tap has left enough capacity to accept the entire feeder. Longer top-up feeds use the service aisle beside intermediate machine banks. A lift can carry a belt across an occupied aisle at a verified elevation. The drawing orders tracks and devices by height and labels the lift's endpoints. When the geometry cannot fit, the material stays in routing checks.

Multi-bank transfers use the foundation grid to separate their service lanes. A through strip has one centered belt, two symmetric belts, or three belts at its left, center and right positions. Further belts use the next 8 m strip. The route keeps the actual device and machine sockets for the local leads. Different elevations may cross at a right angle, while parallel belts need distinct paths in the plan. A blocked configured corridor is reported before a belt is drawn through the other side.

Floor annotations sit above the drawing and use collision-free space beside the machines, belts and devices. Row badges keep the usual drag action. Routes use high-contrast chevrons oriented from the source to the destination. Dense views show representative material badges and preserve the full labels in route details.

Machine footprints use the bundled building icons, with the building type and product in the row badge and tooltip. The lift key matches the shaft marker used on the floor. Automatic lifts show their two elevations on hover.
