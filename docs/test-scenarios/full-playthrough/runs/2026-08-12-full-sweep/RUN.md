# Run 2026-08-12-full-sweep

- **Playthrough:** 2026-08-12-full-sweep (created 12 Aug 2026 at Tier 0, game `1.2`)
- **Status:** in progress

Played from the map and the factory view only, per `constraints.md`. Every trip
to a list screen is recorded as a finding rather than treated as the way through.

| Tier group | State | Issues |
| ---------- | ----- | ------ |
| tier-0     | done — shipped as PR #126, merged `fbf6b410` | #113–#121, #124, #125 fixed |
| tiers-1-2  | done — shipped as PR #133, merged `d33c37c0` | #127–#131 fixed, #132 open |
| tiers-3-4  | done — shipped as PR #167 | #147–#160 fixed |
| tiers-5-6  | not started | — |
| tiers-7-8  | not started | — |
| tier-9     | not started | — |

## Tier 0

### What was built

**Claims — 4 nodes, 165 ipm**

| Ore | Node | Purity | Extractor | Clock | Rate | Feeds |
| --- | ---- | ------ | --------- | ----- | ---- | ----- |
| Iron | #N6 · 1.9 km W · 1.2 km N | Normal | Miner Mk.1 | 50% | 30/min | Iron Works |
| Iron | #N13 · 1.9 km W · 1.1 km N | Normal | Miner Mk.1 | 50% | 30/min | Iron Works |
| Copper | 1.7 km W · 1.3 km N | Normal | Miner Mk.1 | 50% | 30/min | Copper Works |
| Limestone | 1.7 km W · 1.3 km N | Pure | Miner Mk.1 | 37.5% | 45/min | Copper Works |

Two miners at 50% rather than one at 100% keeps each belt at 30/min, so no
segment goes near the Mk1 cap and each smelter is fed by its own miner with no
splitter in between.

**Iron Works** — 1.7 km W · 1.3 km N. Iron Plate 20/min, Iron Rod 20/min,
Screws 40/min. 2 Smelters, 4 Constructors, 2 Miner Mk.1 · 28.0 MW.
Iron Ore 60/min needed, 60/min claimed.

**Copper Works** — 1.4 km W · 1.0 km N. Wire 30/min, Cable 15/min,
Concrete 15/min. 1 Smelter, 4 Constructors, 2 Miner Mk.1 · 21.0 MW.
Copper Ore 30/min and Limestone 45/min needed, both fully claimed.

Neither plan carries a supply warning.

### Power

One Biomass Burner per factory, 30 MW each, hand-fed with Wood at 18/min.
Grid: 60 MW generated against 49 MW drawn, +11 MW.

Adding either of them was impossible until #113 landed — the fuel picker
offered nothing at any tier, so a Tier 0 playthrough could not be powered at
all.

### Checkpoint — green on the fixed build

| Check | Result |
| ----- | ------ |
| No belt segment over 60/min | pass — worst segment is the 45/min limestone run |
| Every input traces to a claimed node | pass — no supply warnings on either plan |
| Power balance ≥ 0 | pass — +2 MW Iron Works, +9 MW Copper Works |
| Validate → no findings | pass — "Nothing to fix at T0", 0 errors, 0 warnings, 2 notes |

The two notes are the hand-fed burners, which is the shape #121 gave them:
Wood has no node to claim and no recipe that makes it, so the burner reports as
a note rather than a shortfall the player can never clear.

### Findings

Filed, fixed, and re-checked against the fixed build in the same session.

| # | Severity | Title |
| - | -------- | ----- |
| #113 | showstopper | Biomass Burner has no selectable fuel, so no generator can be added at any tier |
| #114 | blocking-flow | Map claim popup ignores the selected factory and defaults to "— none —" |
| #115 | wrong-data | Product picker offers Crude Oil, Nitrogen Gas and Water at Tier 0, plus a raw blueprint id |
| #116 | friction | The map's claim flow withholds the numbers you need to make the choice |
| #117 | friction | The map factory card reports a missing input it can't help you fix |
| #118 | friction | "Add power" inside a factory throws you out of the factory |
| #119 | polish | Icon results, map-position fields and the claim row don't say what they mean |
| #120 | wrong-data | Editing a claim from the Resources row silently wipes its notes |
| #121 | blocking-flow | Hand-gathered generator fuel warns forever because the fuel check demands a claim |

#120 and #121 were found by the fixes rather than by playing: #120 while
checking whether rebinding a node preserved a deliberate underclock, and #121
by #113 removing the wall that had been hiding it.

#122 (Geothermal Generator pinned at T8 while its cost chain resolves to T6)
was found by the same sweep but deliberately not fixed here — moving a
generator two tiers earlier changes what power a T6 playthrough is offered,
which is a gameplay decision rather than the data-consistency work that
surfaced it.

### What the fixes broke

The batch that fixed nine issues introduced three regressions of its own, all
caught by review and none caught by the test suite, which was green for every
one of them.

- **The #121 fix hid every biofuel shortfall.** `hand_gathered_only_items`
  used the predicate "no automated tier, but a hand-gathered one", which is the
  transitive closure rather than the pickups — 17 items, including Liquid
  Biofuel, a Refinery product that travels by pipe. A Fuel Generator burning
  270/min against 60 supplied stopped warning and started printing "which is
  hand-gathered — there's no node to claim for it". The gate is now
  `is_hand_gathered` directly, and the function is deleted.
- **The #115 fix deleted a buildable product.** Excluding the `equipment`
  category to stop a blueprint id leaking also removed the Portable Miner,
  which has a real Assembler recipe at T3. The test encoded the removal as
  intended, so it locked the regression in.
- **`claimIntent` could rewrite a saved binding.** The intent set by "Claim a
  node" was never cleared, so reopening that node later showed the intended
  factory over the saved one, and any edit silently committed it.

The first slipped through 365 passing tests because its test asserted five
members present and four absent without ever bounding the set. That lesson is
now in the skill: a test over a derived set has to pin the boundary.

### Verified on screen, not just in tests

The claim card anchors beside the marker and stays inside the viewport at the
bottom edge; Enter opens a node card, focus moves into the dialog, and Escape
closes it and returns focus to the exact marker; resizing 1920→1200 with a card
open re-clamps it rather than stranding it off-screen. That last path has no
test — `ResizeObserver` is a no-op stub in this jsdom setup.

### What the run got wrong

Four of the nine issues stated something about the code that turned out to be
false. Recorded here because a run that only reports its hits is not a useful
record.

- **#113** asked for all five biomass fuels at tier 0. Solid Biofuel belongs at
  2, since `Recipe_Biofuel_C` is a Tier 2 recipe — putting it at 0 would have
  been #115's own bug in reverse.
- **#115** said Tier 0 unlocks nine products. It's eight; the three wrong rows
  had been counted into the total.
- **#116** claimed the factory card anchors near its pin, and that an unclaimed
  node's yield is hidden. The card is docked bottom-right, and the yield is
  genuinely `0` until a claim exists — the fix derives it from the placement
  loadout and says so.
- **#119.3** asked for the claim row to follow the editor live. That row was
  deliberately frozen under #49, with a test guarding it. The fix keeps both
  goals: the row follows the draft and grows an `unsaved` pill when it diverges.

## Tiers 1–2

Tier set to 2 on entry; all 7 alts reachable at T2 unlocked in one press of
"Select reachable".

### What was built

**Elevator Yard** (new) — 2.1 km W · 1.0 km N. Smart Plating 5/min for Space
Elevator Phase 1. 3 Assemblers · 35.4 MW. Both inputs imported from Iron Works;
claims none of its own. Layout: [`factories/elevator-yard.html`](factories/elevator-yard.html).

**Iron Works** (delta) — gained Reinforced Iron Plate 5/min, Rotor 9/min and
Modular Frame 4/min, and became the run's first exporter. 36 machines +
4 extractors · 207.8 MW, up from 6 machines · 28.0 MW at Tier 0. Iron ore
demand went 60 → 280.9/min, covered by two new Pure nodes at 100% (120/min
each) alongside the two original Normals, 300/min claimed in total.

The optimizer picked Stitched Iron Plate for RIP, which needs Wire, so Iron
Works grew a wire line of its own — fed by the Iron Wire alt from iron ingot
rather than by copper.

**Copper Works** (delta) — gained Copper Sheet 10/min. Adding it pushed part of
the wire production onto the Iron Wire alt, so Copper Works now needs 22.2/min
of iron ore and claims a Normal node at 50% for it.

**Power** — 11 Biomass Burners across the three factories, 330 MW generated
against 274 MW drawn.

### Checkpoint

| Check | Result |
| ----- | ------ |
| Phase 1 deliverable planned | pass — Smart Plating 5/min |
| Iron Works → Elevator Yard link with a belt plan | pass — two Mk2 links, 5/min each |
| No belt segment over 120/min | see below — two segments need parallel belts |
| Validate (before fixes) | 0 errors, 2 warnings, 3 notes |
| Validate (on the fixed build) | **"Nothing to fix at T2" — 0 errors, 0 warnings, 5 notes** |

The two belt warnings became notes once #130 landed, phrased as layout facts —
"Screws segment runs 225.0/min — needs 2 belts at Mk.2 (120/min each)" — because
running parallel belts is normal play, not a defect to clear. The fuel notes
were reworded by #131 to "every route to it starts with hand-gathered pickups,
so no build removes the gathering", which is true of a fluid you can only pipe
as well as a solid you can shovel; the old wording told you to hand-feed
Liquid Biofuel.

### Findings

| # | Severity | Title |
| - | -------- | ----- |
| #127 | blocking-flow | "import instead" adds the source with zero flow, so nothing changes |
| #128 | friction | Unlocking alts silently re-plans factories the player already built |
| #129 | friction | Claim popup defaults to the nearest factory even when it doesn't use that resource |
| #130 | polish | Belt-capacity warnings can't be cleared by building it correctly |

#127 is the tier's headline: the app offers "Iron Works already makes this,
5/min spare — import instead", and clicking it changes nothing on screen. It
adds the source at 0/min, so the solver keeps everything local. Typing the cap
by hand does the whole job — 21 machines/111.6 MW → 12/74.5 MW. And even done
correctly, only the consuming end is configured; the producer needs its Export
set separately or the link draws from nothing.

### What worked

"Select reachable" on the Alts screen unlocks exactly the right set in one
press, and says what it's about to do first. The plan graph spots surplus in
other factories on its own and offers the import before being asked — the offer
is right, it's only the click that doesn't land. And three Tier 0 fixes held up
under real use: Solid Biofuel appeared in the fuel picker at T2 and not before,
the stacked-node pager walked a 3-node cluster to find the unclaimed one, and
every unclaimed node tooltip carried its yield and coordinates before commitment.

### What the Tiers 1–2 fixes turned up

Two of the four issues had the wrong cause written into them, and both corrections
came from a teammate reading the code rather than from the run.

**#127 named the wrong mechanism, and the fix I suggested would have shipped the
bug.** A `null` cap on an external source doesn't mean "the solver ignores the
import" — it resolves to *whatever the producer actually offers*, and a factory
with no export slice open offers zero. So the zero-flow symptom and the
"exports cover 0.0" error are one fact seen from two ends, not two bugs. My
suggested fix — default the cap — would have bound the LP through
`declared_import_caps`, moved the numbers on screen, and left the link still
broken. Harder to catch than the original, because it looks fixed.

**#128 named the wrong trigger, and the real one is worse.** Unlocking alts
cannot change a plan; plans solve against tier-reachable alts, not the collected
set, and there's a test pinning that now. What rewrote Iron Works was a tier
bump plus any later plan *save* — and saves fire on factories the player isn't
looking at, including from `raise_export_target` and `assign_import_source`.
Which means **#127's own fix makes those saves more frequent**: repairing one
issue in this batch would have quietly widened the other.

That pairing is the argument for fixing a tier group as one batch rather than
issue by issue. Neither interaction is visible from a single issue.

## Tiers 3–4

Tier set to 4 and all 32 reachable alts unlocked. **Steel Mill** placed at
2.7 km W · 0.9 km N, between the western coal field and the iron nodes below
it — first laid down partial (5 machines · 30.7 MW, Steel Beam 10/min and
Steel Pipe 15/min with no ingot line of its own), then built out to its
finished state over the rest of the group.

One thing confirmed on the way: **#129's fix works in the wild.** Claiming a
coal node with three factories on the map defaulted to Steel Mill — the one
short of coal — rather than the nearest. Same for the iron and copper claims,
three for three. That's the fix I couldn't trigger during the Tiers 1–2
checkpoint because no factory was short of anything at the time.

### What was built

**Steel Mill** (finished this group) — 2.7 km W · 0.9 km N. Steel Beam
40/min (30 export), Steel Pipe 39/min (15 export, 15/min free), Encased
Industrial Beam 4/min. 13 machines + 5 extractors · 148.3 MW, up from 5
machines · 30.7 MW at the group's start. Raw demand — Coal 145.7, Iron Ore
77.7, Copper Ore 19.4, Limestone 15/min — is fully claimed across five
nodes, two of them Mk.2 upgrades onto already-claimed Mk.1 nodes. Imports
Concrete 15/min from Copper Works; exports Steel Beam 30/min to Elevator
Yard and Steel Pipe 15/min to Motor Works.
Layout: [`factories/steel-mill-t4.html`](factories/steel-mill-t4.html).

**Motor Works** (new) — 1.5 km W · 1.5 km N. Stator 5/min, Motor 2.5/min,
Automated Wiring 2.5/min. 20 machines + 3 extractors · 128.5 MW, no local
generation — it runs entirely off the grid the coal plant now carries.
Imports Cable from Copper Works, Rotor from Iron Works, and Steel Pipe from
Steel Mill. Layout: [`factories/motor-works.html`](factories/motor-works.html).

**Coal Power Station** (new) — 0.7 km W · 0.2 km N. 12 Coal Generators at
100%, 900.0 MW, station draw 97.3 MW (net +802.7 MW). Water for the
generator bank sits on the Grass Fields lakes, one of `constraints.md`'s
approved water bodies, 385 m from the plant.
Layout: [`factories/coal-power-station.html`](factories/coal-power-station.html).

**Elevator Yard** (delta) — gained Versatile Framework 5/min for Phase 2. 4
machines · 50.4 MW, up from 3 · 35.4 MW. That before/after hides a real
mid-group swing, not a tidy build: it briefly smelted its own steel to cover
Steel Beam demand — an Iron Ingot line, a Steel Ingot line and a Steel Beam
line, plus coal, iron and copper claims of its own — peaking at 9 machines
and 104.3 MW. Raising the Steel Mill's export cap to cover the full 30/min
the Yard needed dropped all three local lines and their claims back out,
before Versatile Framework went in. It's the clearest result in this run for
pulling an intermediate over a link instead of smelting it on-site — the
Yard never needed those ore claims at all.
Layout: [`factories/elevator-yard-t4.html`](factories/elevator-yard-t4.html).

**Iron Works** (delta) — one change: Rotor raised from 9/min to 11.67/min to
cover Motor Works' import, via the Add-source panel's "Raise target". 36
machines + 4 extractors · 227.3 MW, up from 207.8 MW at Tier 2 with no
machine count change — the extra output came from reclocking, not adding
machines. The knock-on: Iron Ore (294.3/min) and Screws (291.8/min) both now
run as two Mk.3 belts each, which `constraints.md` treats as normal play,
not a defect. Layout: [`factories/iron-works-t4.html`](factories/iron-works-t4.html).

**Copper Works** — unchanged this group. Now exports Concrete to Steel Mill
and Cable to Motor Works on top of its existing Tier 1–2 output.

### Power

Coal Power Station adds 900.0 MW against its own 97.3 MW draw. Grid total
after this group: **1230.0 MW generated against 683.3 MW consumed
(+546.7 MW)**, with coal power online.

Coal power was built to carry the whole grid, so the 11 biomass burners across
Copper Works, Elevator Yard and Iron Works were redundant the moment the station
came online. The group recorded that they could not be retired, because the
Power panel's delete "never arms" (#147), and carried three permanent
"generators burn Wood" notes on Validate as a result.

**That was wrong, and the correction is in the fix batch below.** The delete
arms and always did; it auto-disarmed after 3 seconds, which was faster than the
round trip the group used to observe it. All 11 burners have since been retired
through the UI, and the grid now stands at 900.0 MW generated against 683.3 MW
consumed, +216.7 MW, on coal alone.

### Checkpoint — green

| Check | Result |
| ----- | ------ |
| Phase 2 parts planned at stated rates with working imports | pass — Smart Plating 5/min (500 need, 5/min free), Versatile Framework 5/min (500 need, 5/min free), Automated Wiring 2.5/min (100 need, 2.5/min free); Phase 1 shows Delivered |
| Validate → 0 errors, 0 supply warnings | pass — 0 errors, 0 warnings, 5 notes |
| Grid generation ≥ draw with coal power online | pass — 1230.0 MW generated / 683.3 MW consumed (+546.7 MW) |
| Water groups on approved water bodies only | pass — Grass Fields lakes, 385 m from the Coal Power Station |
| No belt segment over 270/min, no pipe segment over 300 m³/min | pass — Iron Works' 291.8/min and 294.3/min segments each run as two Mk.3 belts (`constraints.md` allows this); the 540 m³/min water feed runs as two Mk.1 headers of 270 m³/min each |
| Layouts written, screenshots captured | pass — five factory pages, screenshots below |

The 5 notes at the time were the two Iron Works belt-count notes and the three
Wood-burning generator notes above. On the fixed build the burners are gone and
Validate reads **"Nothing to fix at T4" — 0 errors, 0 warnings, 2 notes**, the
two belt-count notes being the only ones left and both benign.

### Findings

Filed as #147–#160, in severity order.

| # | Severity | Title |
| - | -------- | ----- |
| #147 | blocking-flow | ConfirmDeleteButton never arms, so nothing that uses it can be deleted |
| #148 | blocking-flow | "import instead" adds supply on top of local production, then counts the sink as demand |
| #149 | blocking-flow | Export rate and local-build fields accept a number and change nothing |
| #150 | blocking-flow | Raising a source cap creates an underfed link; "Raise target" is only offered on the Add-source path |
| #151 | blocking-flow | "What should &lt;factory&gt; make?" can't be dismissed without deleting the factory, and doesn't block the page |
| #152 | blocking-flow | Window geometry restores onto an unavailable monitor and the splash never clears |
| #153 | friction | A restored map view can leave bare canvas down one side |
| #154 | friction | The supply banner says "(claim more nodes)" five times and none of them are clickable |
| #155 | friction | Add product defaults every item to 60/min |
| #156 | friction | The "import instead" link is a 9px-tall hit target at fit-view zoom |
| #157 | friction | Water extractor placement defaults to "— none —" and the group disappears once saved |
| #158 | friction | The optimizer picks alts that introduce a new raw resource for small ore savings |
| #159 | polish | Small number and label nits on the map card and power panel |
| #160 | polish | The playthrough switcher menu ignores Escape and never takes focus |

No showstoppers — the group reached its checkpoint. #147 is the headline:
it's the direct cause of the three Wood-burning notes that can't be cleared,
and of #149's Elevator Yard steel churn being invisible on-screen rather than
caught before Validate.

### Recovering from a stuck "import instead" offer

Taking the app's "import instead" offer on Motor Works' Rotor line created a
1.7/min sink that Re-optimize didn't clear (#148). The only way out: Add
source → "Raise target" on Iron Works, which took its Rotor line from 9 to
11.67/min and reported "its own plan still balances", followed by "Remove
local production" on Motor Works — a control that stays disabled until a
second source exists, so it's only reachable in that order. That's a real
recovery path, but nothing on screen points at it, and the next run
shouldn't have to rediscover it by trial and error.

### What worked

The claim-defaulting fix from Tiers 1–2 (#129) held up three for three on
coal, iron and copper claims this group — the popup picked the short
factory over the nearest one every time. "Import instead" also worked
correctly on two of the three factories it was tried on: Steel Mill's
Concrete import and Elevator Yard's Steel Beam import both displaced local
production the way the offer implies. It only broke on Motor Works' Rotor
import, where the producer's spare was smaller than local demand — see
Findings above.

### Screenshots

- [Validate clean at the checkpoint](screenshots/2026-08-12-full-sweep-t3-4-validate-clean.png)
- [Steel Mill plan](screenshots/2026-08-12-full-sweep-t3-4-steel-mill-plan.png)
- [Power view grid](screenshots/2026-08-12-full-sweep-t3-4-power-view-grid.png)
- [Remove generator never arms](screenshots/2026-08-12-full-sweep-t3-4-remove-generator-never-arms.png)
- ["Import instead" stacks and sinks Rotor](screenshots/2026-08-12-full-sweep-t3-4-import-instead-stacks-and-sinks-rotor.png)
- [Rotor short and sinking at once](screenshots/2026-08-12-full-sweep-t3-4-rotor-short-and-sinking-at-once.png)
- [Power-factory product modal trap](screenshots/2026-08-12-full-sweep-t3-4-power-factory-product-modal-trap.png)

### What the Tiers 3–4 fixes turned up

All 14 issues were fixed as one batch across four parallel workstreams. What is
worth recording is not the fixes but what checking them cost the report.

**Three of the fourteen premises did not survive being checked**, and every one
was caught by someone reading the code rather than by a test.

- **#147 was not "the delete never arms".** Driven live, the button arms and
  auto-disarms at exactly 3000 ms. The round trip the group used to observe it
  took longer than that, so every sample landed after the disarm. The defect was
  the 3-second window and an armed state announced only in a `title` attribute.
  Its knock-on claim — the 11 redundant burners being unretirable, and the three
  permanent Wood notes — fell with it.
- **#160's outside-click half was a harness artefact.** Dismissal by outside
  click is implemented and works; the automation dispatched only `mousedown` and
  `click`, never the `pointerdown` the listener waits for. The issue says so
  itself. Only focus and Escape were real.
- **#159's power half was not a defect at all.** The Count and Clock % inputs
  carry accessible names implicitly, from a wrapping `<label>`. The component
  was left unchanged and a regression test added to pin the association.

**Two findings were in the wrong place.** #159's zero-surplus product row is not
on the map — the map's factory popover already filters those — it is the plan
designer's ledger table. And #156's control lives in `PlanNodes.tsx`, shrinking
because React Flow scales the whole viewport, not in the sources panel.

**#148 and #156 both needed measuring rather than reasoning about.**

For #156, the fix as first written restored the button to its size at zoom 1,
on the assumption that this cleared the 24 px minimum. It does not: the button
is 16 px tall at zoom 1, from `text-xs`'s 12 px font over a 16 px line box.
Measured in the running app, an out-of-flow overlay sized `24 / zoom` holds
exactly 24 × 24 CSS px at every zoom from 0.2 to 2. At zoom 0.56 the real engine
renders the text box at 46.87 × 8.95, against the 46 × 9 the issue reported —
the original measurement, the arithmetic and the live render agreeing
independently.

For #148, the `.specsdb` settled it. Motor Works' saved Motor target is
2.50/min, so Rotor demand is exactly 5.00/min and the reported "6.7/min needed"
was genuinely wrong rather than a correct screen misread. The save also explains
why the shape could not be reproduced: it holds the *recovered* state, and
"Remove local production" is what deletes the self row, so Rotor is the only
imported item in that factory without one.

**The local build rate is now a real bound**, which is the batch's largest
change. It was a demand-shaping hint that the LP was free to ignore, and it had
no say at all on the solver's first pass or on a plan big enough to spend its
refinement budget — which is the closest thing found to #149's "the field does
nothing" on a real plan. It ships as a priced bound rather than a hard one: a
hard constraint makes the LP infeasible when a cap cannot be met, which is an
error wearing a constraint's clothes against this project's warn-don't-block
rule.

**Scope deliberately left out**, each with its own issue: #162 (per-factory
allowed resources, the lever that does what an objective penalty was reaching
for), #163 (migrating the remaining hand-rolled dialogs), #164 (seeding the
solver's first pass), #165 (a breached local cap reporting as `ImportShort`,
which names the wrong cause), #166 (whether a local cap should bound the item's
own line or how much of the item arrives).

### Checkpoint re-run on the fixed build

| Check | Result |
| ----- | ------ |
| Validate | **"Nothing to fix at T4" — 0 errors, 0 warnings, 2 notes** |
| Grid with the redundant burners retired | 900.0 MW generated / 683.3 MW consumed (+216.7 MW), coal alone |
| The three "burns Wood" notes | gone — all 11 burners retired through the UI |

Screenshot: [Validate clean after the fixes](screenshots/2026-08-12-full-sweep-t3-4-validate-clean-after-fixes.png).

## Where this run stands

| Tier group | State |
| --- | --- |
| Tier 0 | shipped — PR #126, merged `fbf6b410` |
| Tiers 1–2 | shipped — PR #133, merged `d33c37c0` |
| Tiers 3–4 | shipped as PR #167 — #147–#160 fixed, checkpoint re-run clean on the fixed build |

#133 sat draft on two blockers, both of them regressions its own fixes had
introduced, and both invisible to a green suite. #134 was a plan save dropping
the backfill; #135 demoted a single machine clocked past its output port to a
note, when that's the one belt case a player genuinely can't build around. Both
were fixed on the same branch before it merged (`MachineOverPortCapacity` first
appears in `d33c37c0`), so #133 carries its own repairs rather than handing them
to a follow-up.

Four PRs shipped after it. #138 (`7226f122`) queued export raises instead of
racing them, for #137. #140 (`46bc83d3`) narrowed that queue's comment to what
it actually covers, leaving #139 open. #141 (`022080a1`) stopped a re-save
wiping the transport on every import route and stopped Home guessing which
factory a claim belongs to, and #144 (`c3ca7a74`) closed an ordering hole in
#141's own fix, where two import rows drawing the same item from the same
producer could swap each other's belts.

Counted against `gh issue list --state all --limit 300` rather than by
arithmetic on the number range, since issues and pull requests share one
sequence and a span would fold every PR into the total:

- **30 findings filed by playing** — #113–#121, #124, #125 at Tier 0; #127–#131
  at Tiers 1–2; #147–#160 at Tiers 3–4.
- **10 more found while fixing, or by review** — #122, #123, #132, #134, #135,
  #136, #137, #139, #142, #143.
- **34 closed** once the Tiers 3–4 batch lands, leaving **6 open**: #122, #123,
  #132, #136, #139, #143.
- **5 filed deliberately as follow-ups** rather than fixed in the batch that
  found them: #162–#166.

Vitest went 470 → 523 → 596 across the three groups, cargo 379 → 406 → 425.

An earlier version of this section read "26 issues filed, 20 closed, and the 6
still open", which excluded the 14 Tiers 3–4 issues the section above it
records as filed. The file contradicted itself, and docs-only claims have
nothing to run and no test to go red — the only thing that catches them is
counting again.

### The pattern this run keeps producing

Six times a fix introduced a new defect, and the suite was green every time.

Three of those were tests asserting the bug as correct behaviour — the belt
note, the Portable Miner exclusion, and a picker test pinning the very enabled
state the fix was meant to change. Writing a test from the current behaviour
rather than the intended behaviour is how a suite ends up defending a bug.

The other three came from something overclaiming what it did: a code comment, an
undo, and a queue whose reach stops at the webview boundary. Module scope does
serialize the graph and the Sources panel together, which is what it was added
for, but a popped-out factory reloads the app in its own realm with its own copy
of the map. That's #139, and no JS queue can close it — it needs the backend
holding the read-modify-write under a lock.

What caught these was reverting each fix and watching a named test go red, then
driving the built app. Neither happens on its own, and playing is where most of
the run's findings came from, though not all: #120 and #121 surfaced while
fixing something else.

Review caught what neither of those could. Four claims in this section were
wrong and the bots found all four: the PR attribution, an inflated issue count,
a status table that disagreed with the one above it, and the queue boundary
described a paragraph ago. Docs-only, so there was nothing to run and no test to
go red. Writing up how the run overclaimed turned out to be another instance of
it, which is the least surprising thing in this file. No single method covers
it.

### Still open

Tiers 5–9 are untouched. Tiers 3–4 now has no gap left open within the group:
the burner retirement that #147 was believed to block has been done through the
UI, and Validate on the fixed build reads 0 errors, 0 warnings, 2 notes.

Carrying forward, unchanged from before this batch: #143 (stale shortfalls
during a background refetch), #139 (the export-raise race across popped-out
windows, which wants a Rust-side lock rather than the per-root queue), #136
(eleven remaining review findings), #132 (the factory slice README no longer
describes the slice), #123 (a hand-fed chain validates clean), and #122
(Geothermal listed at T8 against the game's T6).

Opened by this batch and deliberately not fixed in it: #162 (per-factory allowed
resources), #163 (the remaining hand-rolled dialogs), #164 (seeding the solver's
first pass so a tripped budget still keeps a local cap), #165 (a breached local
cap reporting as `ImportShort`), #166 (whether a local cap should bound the
item's own line or how much of the item arrives).
