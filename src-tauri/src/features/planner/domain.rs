//! Pure planner logic. The Tauri command layer (in `commands.rs`) does
//! nothing more than gather the inputs (claims, alts, target spec) and
//! call `derive_chain`; everything that matters is here so the unit
//! tests can pin behaviour against the bundled dataset without going
//! through IPC.

use std::collections::{HashMap, HashSet};

use crate::features::factory::domain::machine_power_mw_amp;
use crate::shared::gamedata::GameData;
use crate::shared::gamedata::types::Recipe;

use super::dto::{
    ChainStage, ImportAllocation, PlanComputeOptions, PlanEdge, PlanGraph, PlanImportSpec,
    PlanNode, PlanTargetSpec, PlanWarning, PlannerError, RecipeFlow,
};
use super::solver;
use super::tier;

/// The smallest gap worth telling the user about. Rates render to one
/// decimal place everywhere, so anything under half of that prints as
/// "0.0/min" — "needs 0.0/min more" on a plan that balances is a
/// warning about nothing, and it costs the reader a trip to go and
/// check. Flow arithmetic keeps its own tighter tolerance; this is the
/// reporting threshold only.
pub const REPORTABLE_IPM: f32 = 0.05;

/// The smallest ipm difference that counts as a difference. Flow
/// arithmetic runs through f32 sums whose exact bits depend on the
/// order the terms arrived in, so a balanced plan lands a hair either
/// side of zero and every comparison needs a floor under it.
///
/// Deliberately named beside `REPORTABLE_IPM`, because the two get
/// confused: this is the *arithmetic* tolerance, twenty times tighter
/// than the threshold for putting a sentence on screen. Use the
/// reporting one to decide whether to mention a gap, this one to decide
/// whether the gap exists.
pub const FLOW_EPS_IPM: f32 = 1e-3;

/// What's left of a flow once everything already taking from it has had
/// its share. Negative never means "owed" — it means there is nothing
/// spare, so the floor is part of the rule, not a tidy-up.
///
/// The one derivation behind three figures that must agree:
/// `ExportOfferProduct.spare_ipm` and `remaining_ipm` (what another
/// factory can take), and a plan node's `free_output_ipm` (what this
/// factory can offer). They differ only in what counts as "drawn".
pub(crate) fn spare_ipm(produced_ipm: f32, drawn_ipm: f32) -> f32 {
    (produced_ipm - drawn_ipm).max(0.0)
}

/// How much of a target's declared export slice is real capacity. An
/// export larger than what the plan produces is a wish: the plan only
/// materializes machines for `produced_ipm`, so nothing above that can
/// leave the factory however the slice is declared.
///
/// A rule rather than an expression, because the export offers panel
/// and the overdraw check both size the same link against it. Let them
/// each write the clamp and they eventually contradict each other about
/// one link — one saying it overdraws its source, the other still
/// offering that source as a candidate.
pub fn export_slice_ipm(export_ipm: Option<f32>, produced_ipm: f32) -> f32 {
    export_ipm.unwrap_or(0.0).min(produced_ipm).max(0.0)
}

/// Per-machine ipm of `item_id` for this recipe at 100% clock with no
/// amplification.
fn recipe_output_rate(recipe: &Recipe, item_id: &str) -> Option<f32> {
    recipe
        .outputs
        .iter()
        .find(|o| o.item_id == item_id)
        .map(|o| o.per_minute)
}

/// Unpackage recipes are inverse-utility — they only exist to recover
/// the underlying liquid/gas from a packaged form (e.g. unpacking
/// "Packaged Alumina" back into "Alumina Solution"). Including them as
/// candidates produces a cycle the moment a chain consumes the liquid:
/// the picker sees an Unpackage recipe with a high output rate, picks
/// it, then recurses into the Packaged form, whose only recipe needs
/// the original liquid back. Filtered out wholesale here for the same
/// reason `PlannerView` (the cross-factory picker) hides them.
pub(crate) fn is_inverse_recipe(recipe_id: &str) -> bool {
    recipe_id.starts_with("Recipe_Unpackage")
}

/// Candidate recipes for one item. `tier_allowed` is the whole-chain
/// tier gate (`planner::tier`): a recipe stamped Tier 5 whose inputs
/// only ground out at Tier 7 is not a Tier 5 recipe, and the greedy
/// chain must not reach for it while something buildable exists.
///
/// When the gate leaves an item with no candidates at all, its
/// above-tier ones come back. This path is the fallback the optimizer
/// hands off to, and a chain that stops dead mid-recursion is a hard
/// error — worse than a rendered plan carrying the above-tier warning
/// that names exactly which steps are out of reach.
fn chain_candidates<'a>(
    item_id: &str,
    unlocked: &HashSet<String>,
    tier_allowed: Option<&HashSet<String>>,
    game_data: &'a GameData,
) -> Vec<&'a Recipe> {
    let all: Vec<&Recipe> = game_data
        .recipes_producing(item_id)
        .into_iter()
        .filter(|r| !is_inverse_recipe(&r.id))
        .filter(|r| !r.is_alt || unlocked.contains(&r.id))
        .collect();
    let Some(allowed) = tier_allowed else {
        return all;
    };
    let within_tier: Vec<&Recipe> =
        all.iter().copied().filter(|r| allowed.contains(&r.id)).collect();
    if within_tier.is_empty() { all } else { within_tier }
}

/// Pick the "best" candidate recipe for an item. The greedy rule is:
/// highest per-machine output rate of the target item, so the chain
/// uses the fewest machines for the demand. Standard recipes win ties
/// over alts (predictable, no surprises). The candidate must be
/// supply-viable — its inputs must trace to raw resources or other
/// viable recipes (handled by the caller's `viable_for_item` check
/// before this fn is invoked).
fn pick_recipe<'a>(
    item_id: &str,
    candidates: &[&'a Recipe],
) -> Option<&'a Recipe> {
    candidates
        .iter()
        .copied()
        .filter_map(|r| recipe_output_rate(r, item_id).map(|rate| (r, rate)))
        .max_by(|a, b| {
            a.1.partial_cmp(&b.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    // Ties → prefer non-alt (standard recipe) so the
                    // planner is deterministic when two recipes share
                    // a rate.
                    a.0.is_alt.cmp(&b.0.is_alt).reverse()
                })
        })
        .map(|(r, _)| r)
}

/// "Supply-viable" — there's a recipe chain to this item whose every
/// extracted-resource leaf is claimed. Used to *prefer* recipes whose
/// inputs the player can actually source. Cut items short-circuit to
/// viable — we trust the user's declaration; the cap check happens
/// after collection.
#[allow(clippy::too_many_arguments)]
fn supply_viable_for_item(
    item_id: &str,
    unlocked: &HashSet<String>,
    tier_allowed: Option<&HashSet<String>>,
    available_supply: &HashMap<String, f32>,
    cut_items: &HashSet<String>,
    game_data: &GameData,
    cache: &mut HashMap<String, bool>,
    visiting: &mut HashSet<String>,
) -> bool {
    if let Some(v) = cache.get(item_id) {
        return *v;
    }
    if cut_items.contains(item_id) {
        cache.insert(item_id.to_string(), true);
        return true;
    }
    if visiting.contains(item_id) {
        return false;
    }
    visiting.insert(item_id.to_string());

    if game_data.is_extracted_resource(item_id) {
        let ok = available_supply.contains_key(item_id);
        visiting.remove(item_id);
        cache.insert(item_id.to_string(), ok);
        return ok;
    }

    let candidates = chain_candidates(item_id, unlocked, tier_allowed, game_data);
    if candidates.is_empty() {
        visiting.remove(item_id);
        cache.insert(item_id.to_string(), false);
        return false;
    }

    let any = candidates.into_iter().any(|r| {
        r.inputs.iter().all(|inp| {
            supply_viable_for_item(
                &inp.item_id,
                unlocked,
                tier_allowed,
                available_supply,
                cut_items,
                game_data,
                cache,
                visiting,
            )
        })
    });
    visiting.remove(item_id);
    cache.insert(item_id.to_string(), any);
    any
}

/// "Structurally viable" — there's *any* recipe chain to this item,
/// ignoring whether the player has actually claimed enough supply. We
/// fall back to this when no supply-viable chain exists so the
/// planner can still produce a `ChainPlan` whose raw_demand exposes
/// exactly which raw is short — yielding a precise `Insufficient`
/// error instead of a vague "no recipe" one. Cut items short-circuit
/// to viable here too.
#[allow(clippy::too_many_arguments)]
fn structurally_viable_for_item(
    item_id: &str,
    unlocked: &HashSet<String>,
    tier_allowed: Option<&HashSet<String>>,
    cut_items: &HashSet<String>,
    game_data: &GameData,
    cache: &mut HashMap<String, bool>,
    visiting: &mut HashSet<String>,
) -> bool {
    if let Some(v) = cache.get(item_id) {
        return *v;
    }
    if cut_items.contains(item_id) {
        cache.insert(item_id.to_string(), true);
        return true;
    }
    if visiting.contains(item_id) {
        return false;
    }
    visiting.insert(item_id.to_string());

    if game_data.is_extracted_resource(item_id) {
        visiting.remove(item_id);
        cache.insert(item_id.to_string(), true);
        return true;
    }

    let candidates = chain_candidates(item_id, unlocked, tier_allowed, game_data);
    if candidates.is_empty() {
        visiting.remove(item_id);
        cache.insert(item_id.to_string(), false);
        return false;
    }

    let any = candidates.into_iter().any(|r| {
        r.inputs.iter().all(|inp| {
            structurally_viable_for_item(
                &inp.item_id,
                unlocked,
                tier_allowed,
                cut_items,
                game_data,
                cache,
                visiting,
            )
        })
    });
    visiting.remove(item_id);
    cache.insert(item_id.to_string(), any);
    any
}

/// Recursively size a stage. `demand_ipm` is how many of `item_id`
/// this stage must produce per minute. Returns the chosen stage and
/// folds raw demand into `raw_demand` so the caller can compare
/// against `available_supply` at the end.
/// Phase 1: walk the recipe graph leaves-first, accumulating total
/// demand per item across every dependency path. The same item showing
/// up twice (e.g. Iron Rod is both a direct Rotor input AND a Screw
/// input on the way to Rotor) gets its demand summed into one entry
/// instead of producing two separate stages — that was the duplicate-
/// stage bug in the earlier `size_stage` recursion.
#[allow(clippy::too_many_arguments)]
fn collect_demands(
    item_id: &str,
    demand_ipm: f32,
    unlocked: &HashSet<String>,
    tier_allowed: Option<&HashSet<String>>,
    available_supply: &HashMap<String, f32>,
    cut_items: &HashSet<String>,
    game_data: &GameData,
    raw_demand: &mut HashMap<String, f32>,
    imported_demand: &mut HashMap<String, f32>,
    item_demands: &mut HashMap<String, f32>,
    item_recipes: &mut HashMap<String, String>,
    visit_order: &mut Vec<String>,
    supply_cache: &mut HashMap<String, bool>,
    struct_cache: &mut HashMap<String, bool>,
    visiting: &mut HashSet<String>,
) -> Result<(), PlannerError> {
    // Cut items end the chain here: no upstream recursion, no recipe
    // pick, no raw_demand contribution. The cap/source check is
    // deferred to after collection so demand can accumulate across
    // multiple visits (Iron Plate as both a Rotor input and a Modular
    // Frame input lands on one row).
    if cut_items.contains(item_id) {
        *imported_demand.entry(item_id.to_string()).or_insert(0.0) += demand_ipm;
        return Ok(());
    }
    if game_data.is_extracted_resource(item_id) {
        *raw_demand.entry(item_id.to_string()).or_insert(0.0) += demand_ipm;
        return Ok(());
    }
    if visiting.contains(item_id) {
        return Err(PlannerError::CycleDetected {
            item_id: item_id.to_string(),
        });
    }
    visiting.insert(item_id.to_string());

    // Fold the additional demand into this item's running total
    // *before* recursing — if the same item appears again deeper in
    // the chain, all its demand lands on a single stage.
    *item_demands.entry(item_id.to_string()).or_insert(0.0) += demand_ipm;

    // Recipe pick is memoised per item — once the first visit pins
    // a recipe, all subsequent visits inherit it so we don't oscillate
    // between alts on different paths.
    let picked_recipe_id = item_recipes.get(item_id).cloned();

    let all_unlocked = chain_candidates(item_id, unlocked, tier_allowed, game_data);

    // Prefer recipes whose every input is supply-viable. If none are,
    // fall back to structurally viable so the chain still builds; the
    // raw_demand vs. available_supply comparison at the end then
    // surfaces a precise Insufficient error.
    let supply_viable: Vec<&Recipe> = all_unlocked
        .iter()
        .copied()
        .filter(|r| {
            r.inputs.iter().all(|inp| {
                supply_viable_for_item(
                    &inp.item_id,
                    unlocked,
                    tier_allowed,
                    available_supply,
                    cut_items,
                    game_data,
                    supply_cache,
                    &mut HashSet::new(),
                )
            })
        })
        .collect();
    let candidates: Vec<&Recipe> = if !supply_viable.is_empty() {
        supply_viable
    } else {
        all_unlocked
            .iter()
            .copied()
            .filter(|r| {
                r.inputs.iter().all(|inp| {
                    structurally_viable_for_item(
                        &inp.item_id,
                        unlocked,
                        tier_allowed,
                        cut_items,
                        game_data,
                        struct_cache,
                        &mut HashSet::new(),
                    )
                })
            })
            .collect()
    };
    if candidates.is_empty() {
        visiting.remove(item_id);
        return Err(PlannerError::NoRecipeForTarget {
            item_id: item_id.to_string(),
        });
    }

    let recipe = if let Some(rid) = picked_recipe_id.as_deref() {
        game_data
            .recipe(rid)
            .ok_or_else(|| PlannerError::NoRecipeForTarget {
                item_id: item_id.to_string(),
            })?
    } else {
        let r = pick_recipe(item_id, &candidates).ok_or_else(|| {
            PlannerError::NoRecipeForTarget {
                item_id: item_id.to_string(),
            }
        })?;
        item_recipes.insert(item_id.to_string(), r.id.clone());
        r
    };
    let per_machine = recipe_output_rate(recipe, item_id).expect("candidate filter guarantees output");

    // Recurse into upstream demands — the upstream demand from THIS
    // visit only is `recipe_input.per_minute × (demand_ipm /
    // per_machine_output_rate)`. The recipient call sums it into
    // `item_demands` to deduplicate across paths.
    let runs_for_delta = demand_ipm / per_machine;
    let input_demands: Vec<(String, f32)> = recipe
        .inputs
        .iter()
        .map(|io| (io.item_id.clone(), io.per_minute * runs_for_delta))
        .collect();
    for (input_item, input_ipm) in input_demands {
        collect_demands(
            &input_item,
            input_ipm,
            unlocked,
            tier_allowed,
            available_supply,
            cut_items,
            game_data,
            raw_demand,
            imported_demand,
            item_demands,
            item_recipes,
            visit_order,
            supply_cache,
            struct_cache,
            visiting,
        )?;
    }

    // Record first-visit order leaves-first so the eventual stage
    // list reads as "build these in order". Subsequent re-visits skip
    // re-appending; they only contribute to demand accumulation.
    if !visit_order.iter().any(|x| x == item_id) {
        visit_order.push(item_id.to_string());
    }
    visiting.remove(item_id);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn build_stage(
    item_id: &str,
    demand_ipm: f32,
    recipe: &Recipe,
    game_data: &GameData,
) -> ChainStage {
    let per_machine = recipe_output_rate(recipe, item_id).expect("recipe must produce target");
    // Greedy clock choice — overclock only if needed.
    let count_f = (demand_ipm / per_machine).ceil().max(1.0);
    let mut machine_count = count_f as i64;
    let mut clock = demand_ipm / (machine_count as f32 * per_machine) * 100.0;
    if clock < 1.0 {
        clock = 1.0;
    }
    while clock > 250.0 && machine_count < 10_000 {
        machine_count += 1;
        clock = demand_ipm / (machine_count as f32 * per_machine) * 100.0;
    }

    // Total recipe runs/min across the bank: each machine at 100%
    // clock runs the recipe N times/min where N = 60/cycle_seconds.
    // `per_minute` on a RecipeIo already encodes that for one
    // machine at 100% clock, so multiplying by the bank's
    // effective-clock factor gives the right total flow.
    let scaler = machine_count as f32 * clock / 100.0;
    let inputs: Vec<RecipeFlow> = recipe
        .inputs
        .iter()
        .map(|io| flow_for(io.item_id.clone(), io.per_minute * scaler, game_data))
        .collect();
    let outputs: Vec<RecipeFlow> = recipe
        .outputs
        .iter()
        .map(|io| flow_for(io.item_id.clone(), io.per_minute * scaler, game_data))
        .collect();

    let building_name = game_data
        .building(&recipe.building_id)
        .map(|b| b.name.clone())
        .unwrap_or_else(|| recipe.building_id.clone());
    // Planner doesn't track Somersloop slot fill (that's a per-machine
    // factory-side property set after the plan is built), so amp is
    // always 0/0 here — `machine_power_mw_amp` collapses that to the
    // plain overclock curve.
    let power_mw = game_data
        .building(&recipe.building_id)
        .map(|b| machine_power_mw_amp(b.power_mw, machine_count, clock, 0, 0))
        .unwrap_or(0.0);

    ChainStage {
        recipe_id: recipe.id.clone(),
        recipe_name: recipe.name.clone(),
        building_id: recipe.building_id.clone(),
        building_name,
        output_item_id: item_id.to_string(),
        output_ipm: demand_ipm,
        machine_count,
        clock_pct: clock,
        inputs,
        outputs,
        is_alt: recipe.is_alt,
        power_mw,
    }
}

fn flow_for(item_id: String, per_minute: f32, game_data: &GameData) -> RecipeFlow {
    let item_name = game_data
        .item(&item_id)
        .map(|i| i.name.clone())
        .unwrap_or_else(|| item_id.clone());
    RecipeFlow {
        item_id,
        item_name,
        per_minute,
    }
}

// ---- Production-plan graph (graph-first designer) ----

const RECIPE_NODE_PREFIX: &str = "recipe:";

pub fn recipe_node_key(item_id: &str) -> String {
    format!("{RECIPE_NODE_PREFIX}{item_id}")
}

/// The item a `recipe:` node key names, or `None` for any other node
/// kind. The inverse of [`recipe_node_key`]: a materialized machine
/// carries its node key and nothing else that says which item its step
/// was producing.
pub fn recipe_node_item(node_key: &str) -> Option<&str> {
    node_key.strip_prefix(RECIPE_NODE_PREFIX)
}

pub fn raw_node_key(item_id: &str) -> String {
    format!("raw:{item_id}")
}

pub fn import_node_key(item_id: &str) -> String {
    format!("import:{item_id}")
}

pub fn byproduct_node_key(item_id: &str) -> String {
    format!("byproduct:{item_id}")
}

fn item_name(item_id: &str, game_data: &GameData) -> String {
    game_data
        .item(item_id)
        .map(|i| i.name.clone())
        .unwrap_or_else(|| item_id.to_string())
}

const REASON_UNKNOWN_ITEM: &str = "this item is no longer in the game dataset";
const REASON_RAW_TARGET: &str = "raw resources come from claimed nodes, not plans";
const REASON_UNREACHABLE_CHAIN: &str =
    "its recipe chain needs an ingredient with no way to produce it";

/// Split targets into ones with a real shot at a recipe and warnings for
/// the ones that don't — a raw resource, or an id the current dataset no
/// longer has an entry for. Both used to hard-fail the whole compute;
/// now they're excluded and flagged instead, same as every other planner
/// shortfall (warn, don't block, always). This matters beyond typos: game
/// data moves (a tier re-shuffle can retire an item id), and a saved
/// plan referencing something now-gone must stay openable so the user
/// can actually remove the stale target — a hard fail here would put
/// the fix behind the very thing that's broken.
fn partition_structurally_plannable(
    targets: &[PlanTargetSpec],
    game_data: &GameData,
) -> (Vec<PlanTargetSpec>, Vec<PlanWarning>) {
    let mut plannable = Vec::with_capacity(targets.len());
    let mut warnings = Vec::new();
    for t in targets {
        let reason = if game_data.item(&t.item_id).is_none() {
            Some(REASON_UNKNOWN_ITEM)
        } else if game_data.is_extracted_resource(&t.item_id)
            || game_data.recipes_producing(&t.item_id).is_empty()
        {
            Some(REASON_RAW_TARGET)
        } else {
            None
        };
        match reason {
            Some(reason) => warnings.push(PlanWarning::TargetUnplannable {
                item_id: t.item_id.clone(),
                item_name: item_name(&t.item_id, game_data),
                reason: reason.to_string(),
            }),
            None => plannable.push(t.clone()),
        }
    }
    (plannable, warnings)
}

/// An empty-target-list graph, reused by both the empty-input fast path
/// and every "every target turned out unplannable" fallback.
fn empty_plan_graph(warnings: Vec<PlanWarning>) -> PlanGraph {
    PlanGraph {
        nodes: vec![],
        edges: vec![],
        total_machines: 0,
        total_power_mw: 0.0,
        raw_demand: HashMap::new(),
        warnings,
        ..PlanGraph::default()
    }
}

/// What a sourced spec can actually pull. An explicit cap is the
/// user's override and wins outright; without one, the source's real
/// remaining export capacity is the limit — a factory that exports
/// nothing (yet) contributes nothing, instead of notionally absorbing
/// the whole demand and starving the local line.
fn effective_external_cap(
    spec: &PlanImportSpec,
    export_capacity: &HashMap<(String, String), f32>,
) -> f32 {
    if let Some(cap) = spec.ipm_cap {
        return cap.max(0.0);
    }
    match &spec.source_factory_id {
        Some(source_id) => *export_capacity
            .get(&(source_id.clone(), spec.item_id.clone()))
            .unwrap_or(&0.0),
        None => 0.0,
    }
}

/// The ceiling the user actually declared for each fully-cut item, as a
/// number the optimizer can be bound by.
///
/// Only an explicit `ipm_cap` counts, and only when *every* spec for the
/// item carries one. The derived figure `effective_external_cap` falls
/// back to — the source's real remaining export capacity — is deliberately
/// not a bound: it is `0` for a factory that makes the item but hasn't
/// opened an export slice yet, which is the state every import is in for
/// the one click between picking a source and raising it. Binding the LP
/// on that would rewrite the plan around avoiding an item the user just
/// said they wanted. An explicit cap is a statement; an absent export
/// slice is an absence.
///
/// An item with any uncapped spec is left out entirely, which is what
/// keeps "however much it takes, from a factory I haven't built yet"
/// plannable.
fn declared_import_caps(
    full_cuts: &HashSet<String>,
    imports: &[PlanImportSpec],
) -> HashMap<String, f32> {
    let mut caps: HashMap<String, f32> = HashMap::new();
    for item in full_cuts {
        let specs: Vec<&PlanImportSpec> = imports.iter().filter(|s| s.item_id == *item).collect();
        if specs.is_empty() || specs.iter().any(|s| s.ipm_cap.is_none()) {
            continue;
        }
        let total: f32 = specs.iter().filter_map(|s| s.ipm_cap).map(|c| c.max(0.0)).sum();
        caps.insert(item.clone(), total);
    }
    caps
}

/// How one item's draw from outside the factory splits across its
/// import specs, and what part of it nothing is behind.
struct ImportSplit {
    allocations: Vec<ImportAllocation>,
    /// Demand no spec took on at all.
    unassigned_ipm: f32,
    /// True when a spec with no source factory is in the list — "a
    /// future factory", which is a legitimate saveable state.
    has_unsourced_spec: bool,
    /// Draw a source took on but cannot actually send: the part of its
    /// allocation standing above the export slice its own plan offers.
    ///
    /// A declared cap is the user's number and still steers the solve,
    /// so a cap raised past what the producer exports re-plans this
    /// factory around supply that isn't there. The link it saves draws
    /// more than the source covers, which is the same finding
    /// validation's `LinkOverdraw` makes — measured here so the plan
    /// screen says it without waiting to be validated.
    undeliverable_ipm: f32,
}

/// Distribute one cut item's accumulated demand across its import
/// specs in declared order. Sourced specs take up to their effective
/// cap (explicit cap, else real export capacity); whatever is left is
/// `unassigned` (covered by an unsourced spec — "a future factory" —
/// or by nothing at all if every spec falls short).
fn allocate_import_specs(
    item_id: &str,
    total_demand: f32,
    specs: &[PlanImportSpec],
    export_capacity: &HashMap<(String, String), f32>,
) -> ImportSplit {
    let mut remaining = total_demand;
    let mut allocations: Vec<ImportAllocation> = Vec::new();
    let mut has_unsourced_spec = false;
    let mut undeliverable = 0.0;
    for spec in specs.iter().filter(|s| s.item_id == item_id) {
        let Some(source_id) = &spec.source_factory_id else {
            has_unsourced_spec = true;
            continue;
        };
        if remaining <= 1e-3 {
            // Source declared but the demand is already covered —
            // record a zero allocation so the UI still lists it.
            allocations.push(ImportAllocation {
                source_factory_id: source_id.clone(),
                resolved_ipm: 0.0,
            });
            continue;
        }
        let cap = effective_external_cap(spec, export_capacity);
        let take = remaining.min(cap).max(0.0);
        let offers = *export_capacity
            .get(&(source_id.clone(), item_id.to_string()))
            .unwrap_or(&0.0);
        undeliverable += (take - offers).max(0.0);
        allocations.push(ImportAllocation {
            source_factory_id: source_id.clone(),
            resolved_ipm: take,
        });
        remaining -= take;
    }
    let unassigned = if remaining > REPORTABLE_IPM { remaining } else { 0.0 };
    ImportSplit {
        allocations,
        unassigned_ipm: unassigned,
        has_unsourced_spec,
        undeliverable_ipm: if undeliverable > REPORTABLE_IPM { undeliverable } else { 0.0 },
    }
}

/// The banner lines one item's import node earns: what nothing is
/// sourced for, and what its sources cannot send.
///
/// Both can be true at once and they need different fixes — pick a
/// source for the first, raise the producer's target for the second —
/// so they stay two warnings rather than one summed number.
fn warn_import_gaps(
    item_id: &str,
    split: &ImportSplit,
    game_data: &GameData,
    warnings: &mut Vec<PlanWarning>,
) {
    let unsourced = split.has_unsourced_spec || split.allocations.is_empty();
    if split.unassigned_ipm > 0.0 && unsourced {
        warnings.push(PlanWarning::ImportUnsourced {
            item_id: item_id.to_string(),
            item_name: item_name(item_id, game_data),
            ipm: split.unassigned_ipm,
        });
    }
    let short = split.undeliverable_ipm + if unsourced { 0.0 } else { split.unassigned_ipm };
    if short > REPORTABLE_IPM {
        warnings.push(PlanWarning::ImportShort {
            item_id: item_id.to_string(),
            item_name: item_name(item_id, game_data),
            gap_ipm: short,
        });
    }
}

/// The recipes this compute may draw on, given the playthrough's tier.
///
/// `None` lifts the gate entirely. That happens when there's no tier to
/// gate on, or when a target is itself above tier — planning the
/// endgame backwards is a supported thing to do here, and gating a
/// Tier 7 product at Tier 6 would turn a plan-ahead into a hard "no
/// recipe" failure instead of a plan carrying an above-tier warning.
///
/// Alts are counted as reachable at their own unlock tier, matching
/// `tier_reachable_alts` — the planner plans with alts it hasn't
/// collected yet and validation raises the "unlock these" shopping
/// list, so a stricter rule here would contradict that model.
fn tier_gate(
    targets: &[PlanTargetSpec],
    tier_table: &tier::TierTable,
    current_tier: u8,
    game_data: &GameData,
) -> Option<HashSet<String>> {
    // A target with no tier at all (raw, unknown id, chain that never
    // grounds out) is dropped and warned about further down, so it has
    // no say in whether the rest of the plan is gated.
    let every_target_within = targets
        .iter()
        .filter_map(|t| tier_table.get(&t.item_id).copied().flatten())
        .all(|needed| needed <= current_tier);
    every_target_within.then(|| tier::recipes_reachable_at(game_data, tier_table, current_tier))
}

/// Flag steps whose chain needs a tier the playthrough hasn't reached.
/// Runs on the assembled graph so it covers the optimizer, the greedy
/// fallback and a user's pinned recipe alike — including the deliberate
/// plan-ahead case where `tier_gate` lifted the gate on purpose.
///
/// One aggregated warning rather than one per step: an above-tier
/// product drags its whole chain with it, and fifteen amber lines would
/// bury every other warning in the banner.
fn warn_above_tier(
    graph: &mut PlanGraph,
    tier_table: &tier::TierTable,
    current_tier: u8,
    game_data: &GameData,
) {
    let mut required_tier = current_tier;
    let mut item_names: Vec<String> = Vec::new();
    for node in &graph.nodes {
        let PlanNode::Recipe { recipe_id, item_name, .. } = node else {
            continue;
        };
        let Some(recipe) = game_data.recipe(recipe_id) else {
            continue;
        };
        // A recipe with no reachable chain at all isn't an above-tier
        // finding — `TargetUnplannable` already owns that case.
        if let Some(needed) = tier::recipe_chain_tier(game_data, tier_table, recipe) {
            if needed > current_tier {
                required_tier = required_tier.max(needed);
                item_names.push(item_name.clone());
            }
        }
    }
    if item_names.is_empty() {
        return;
    }
    item_names.sort();
    item_names.dedup();
    graph.warnings.push(PlanWarning::AboveTier {
        current_tier,
        required_tier,
        item_names,
    });
}

/// Flag targets whose declared export slice is bigger than the rate the
/// plan is sized to deliver.
///
/// The rate is the yardstick because it is the same one
/// [`export_slice_ipm`] clamps against, so the banner and the offer
/// list can never disagree about whether a slice is real. Runs on the
/// assembled graph so the optimizer, the greedy fallback and a pinned
/// recipe are all covered.
///
/// A target that never made it into the plan is left alone:
/// `TargetUnplannable` already says the whole thing is missing, and a
/// second line about its export slice buries that.
fn warn_export_over_target(graph: &mut PlanGraph, targets: &[PlanTargetSpec], game_data: &GameData) {
    let mut findings: Vec<PlanWarning> = Vec::new();
    for t in targets {
        let unplannable = graph.warnings.iter().any(|w| {
            matches!(w, PlanWarning::TargetUnplannable { item_id, .. } if *item_id == t.item_id)
        });
        if unplannable {
            continue;
        }
        let export_ipm = t.export_ipm.unwrap_or(0.0);
        if export_ipm > t.ipm + REPORTABLE_IPM {
            findings.push(PlanWarning::ExportOverTarget {
                item_id: t.item_id.clone(),
                item_name: item_name(&t.item_id, game_data),
                export_ipm,
                produced_ipm: t.ipm,
            });
        }
    }
    graph.warnings.extend(findings);
}

/// Compute the production graph: optimizer first, greedy fallback.
///
/// The optimizer (see `solver.rs`) picks the recipe MIX that minimises
/// rarity-weighted raw consumption with byproducts netted against
/// demand. If it can't (solver error, budget overrun), the greedy
/// chain below still renders a standard tree instantly, plus an
/// `OptimizerFellBack` warning — warn, don't block, always.
///
/// `current_tier` is the playthrough's tier. `None` plans with no tier
/// gate at all, which is what a caller with no playthrough context
/// wants; every real plan passes the tier so a Tier 6 factory can't be
/// handed a Tier 7 chain without being told.
#[allow(clippy::too_many_arguments)]
pub fn compute_plan_graph(
    factory_id: &str,
    targets: &[PlanTargetSpec],
    unlocked_alts: &HashSet<String>,
    current_tier: Option<u8>,
    available_supply: &HashMap<String, f32>,
    imports: &[PlanImportSpec],
    recipe_overrides: &HashMap<String, String>,
    export_capacity: &HashMap<(String, String), f32>,
    options: &PlanComputeOptions,
    game_data: &GameData,
) -> Result<PlanGraph, PlannerError> {
    // One table per compute, shared by the candidate gate and the
    // after-the-fact warning pass.
    let tier_context =
        current_tier.map(|t| (t, tier::item_tier_table(game_data, tier::AltMode::On, tier::Sourcing::Automated)));
    let gate = tier_context
        .as_ref()
        .and_then(|(t, table)| tier_gate(targets, table, *t, game_data));

    let mut graph = match compute_plan_graph_solved(
        factory_id,
        targets,
        unlocked_alts,
        gate.as_ref(),
        available_supply,
        imports,
        recipe_overrides,
        export_capacity,
        options,
        game_data,
    ) {
        Ok(graph) => graph,
        Err(SolvedComputeError::Structural(e)) => return Err(e),
        Err(SolvedComputeError::Solver(reason)) => {
            let mut graph = compute_plan_graph_greedy(
                factory_id,
                targets,
                unlocked_alts,
                gate.as_ref(),
                available_supply,
                imports,
                recipe_overrides,
                export_capacity,
                game_data,
            )?;
            graph.warnings.push(PlanWarning::OptimizerFellBack { reason });
            graph
        }
    };

    if let Some((t, table)) = &tier_context {
        warn_above_tier(&mut graph, table, *t, game_data);
    }
    warn_export_over_target(&mut graph, targets, game_data);
    Ok(graph)
}

enum SolvedComputeError {
    /// Unknown target / no recipe — same contract as the greedy path.
    Structural(PlannerError),
    /// The optimizer itself failed; fall back to greedy.
    Solver(String),
}

/// Solve, and if the tier gate is what made a target unreachable, solve
/// again without it.
///
/// `tier_gate` already lifts the gate for an above-tier target, but a
/// pinned recipe can still leave a within-tier target with no gated
/// route (the pin excludes every other producer of that item). A hard
/// "no recipe" failure there would be the worst of both worlds — the
/// user can't see the plan they pinned, and the pin is only editable
/// from the graph the failure just hid. The relaxed solve renders it
/// instead, carrying the above-tier warning.
fn solve_with_gate_relaxation(
    game_data: &GameData,
    input: &solver::SolveInput,
    weights: &HashMap<String, f64>,
) -> Result<solver::PlanSolution, SolvedComputeError> {
    let to_compute_error = |e: solver::SolveError| match e {
        solver::SolveError::Unreachable { item_id } => {
            SolvedComputeError::Structural(PlannerError::NoRecipeForTarget { item_id })
        }
        solver::SolveError::Failed(reason) => SolvedComputeError::Solver(reason),
    };
    match solver::solve(game_data, input, weights) {
        Err(solver::SolveError::Unreachable { .. }) if input.tier_allowed.is_some() => {
            let ungated = solver::SolveInput { tier_allowed: None, ..*input };
            solver::solve(game_data, &ungated, weights).map_err(to_compute_error)
        }
        other => other.map_err(to_compute_error),
    }
}

/// The optimizer path: shared validation, mixed-import share passes,
/// LP solve, then graph assembly from the chosen recipe mix.
#[allow(clippy::too_many_arguments)]
fn compute_plan_graph_solved(
    factory_id: &str,
    targets: &[PlanTargetSpec],
    unlocked_alts: &HashSet<String>,
    tier_allowed: Option<&HashSet<String>>,
    available_supply: &HashMap<String, f32>,
    imports: &[PlanImportSpec],
    recipe_overrides: &HashMap<String, String>,
    export_capacity: &HashMap<(String, String), f32>,
    options: &PlanComputeOptions,
    game_data: &GameData,
) -> Result<PlanGraph, SolvedComputeError> {
    if targets.is_empty() {
        return Ok(empty_plan_graph(vec![]));
    }
    // Raw resources come from claimed nodes, not plans — even though
    // 1.2's Converter can technically craft ores, a plan that just
    // "makes ore" is the claims model wearing a costume.
    let (structural_targets, mut warnings_prefilter) =
        partition_structurally_plannable(targets, game_data);
    if structural_targets.is_empty() {
        return Ok(empty_plan_graph(warnings_prefilter));
    }

    let target_ipms_all: HashMap<&str, f32> =
        structural_targets.iter().map(|t| (t.item_id.as_str(), t.ipm)).collect();

    // Same import bookkeeping as the greedy path: an item the factory
    // also builds — because it has a self row, or because it is a
    // target — takes an external share on top of its local line; the
    // rest is cut out of the graph entirely.
    let sourced_items: HashSet<String> = imports.iter().map(|s| s.item_id.clone()).collect();
    let self_items: HashSet<String> = imports
        .iter()
        .filter(|sp| sp.source_factory_id.as_deref() == Some(factory_id))
        .map(|sp| sp.item_id.clone())
        .collect();
    let self_caps: HashMap<String, f32> = imports
        .iter()
        .filter(|sp| sp.source_factory_id.as_deref() == Some(factory_id))
        .filter_map(|sp| sp.ipm_cap.map(|cap| (sp.item_id.clone(), cap.max(0.0))))
        .collect();
    let external_specs: Vec<PlanImportSpec> = imports
        .iter()
        .filter(|sp| sp.source_factory_id.as_deref() != Some(factory_id))
        .cloned()
        .collect();
    // A target is what this factory delivers, so its local line always
    // survives — cutting it would delete the plan the user is looking
    // at. Sourcing part of it is a different statement and a supported
    // one: the mixed treatment below covers the target's own rate the
    // same way it covers a step's consumption.
    let built_here: HashSet<String> = self_items
        .iter()
        .cloned()
        .chain(target_ipms_all.keys().map(|i| (*i).to_string()))
        .collect();
    // The two halves take different routes through the optimizer, and
    // the difference is the point of the control rather than an accident
    // of it. A full cut has no local line at all, so its recipes are
    // struck from the candidate set and an import variable answers the
    // whole demand; a mixed item keeps its recipes and the outside only
    // covers the share the fixpoint sizes.
    //
    // The consequence worth knowing before changing either branch: an
    // UNCAPPED source row means different things on the two routes.
    // Mixed, it resolves to what the producer actually exports, so a
    // source with nothing on offer reserves nothing and the local line
    // carries on. Fully cut, it stays deliberately unbounded — there is
    // no local line left to fall back on, so bounding it on a producer's
    // current export slice would leave the demand with nowhere to go,
    // and "however much it takes, from a factory I haven't built yet" is
    // a legitimate thing to mean. The gap surfaces as a warning instead.
    //
    // So removing the self row moves an item between the two, which is
    // exactly what "stop building this here" asks for.
    let full_cuts: HashSet<String> =
        sourced_items.iter().filter(|i| !built_here.contains(*i)).cloned().collect();
    let import_caps = declared_import_caps(&full_cuts, imports);
    let mixed: Vec<String> = {
        let mut v: Vec<String> =
            sourced_items.iter().filter(|i| built_here.contains(*i)).cloned().collect();
        v.sort();
        v
    };

    // Honour valid recipe pins, drop stale ones (same rules as greedy).
    let mut overrides: HashMap<String, String> = HashMap::new();
    for (item_id, recipe_id) in recipe_overrides {
        let valid = game_data.recipe(recipe_id).is_some_and(|r| {
            !is_inverse_recipe(&r.id)
                && (!r.is_alt || unlocked_alts.contains(&r.id))
                && r.outputs.iter().any(|o| o.item_id == *item_id)
        });
        if valid {
            overrides.insert(item_id.clone(), recipe_id.clone());
        }
    }

    // A SAM-locked target forces the toggle on for this compute; the
    // UI renders the switch on + disabled. One fixpoint covers every
    // target.
    // Ungated on purpose: this asks whether SAM is the blocker, and a
    // tier gate would answer "not producible" for a mix of reasons.
    let producible_without_sam = solver::producible_items(game_data, unlocked_alts, false, None);
    let sam_forced = structural_targets
        .iter()
        .any(|t| solver::requires_sam_with(&producible_without_sam, &t.item_id, game_data));
    let include_sam = options.include_sam || sam_forced;

    // A second filter: a target can have a real recipe (passing the check
    // above) and still be impossible — Solid Biofuel needs Biomass, which
    // has neither a recipe nor an extracted-resource entry, so it never
    // enters the producible fixpoint. `producible_items(.., true)` is the
    // same fixpoint `solver::solve` computes internally before raising
    // `Unreachable`; checking it here, per target, means a broken chain
    // loses just that target instead of the whole compute. Always computed
    // with SAM allowed — `sam_forced` above already forces `include_sam`
    // on for this compute whenever any surviving target needs it, so this
    // is the reachable set the actual solve will use either way.
    let reachable = solver::producible_items(game_data, unlocked_alts, true, tier_allowed);
    let targets: Vec<PlanTargetSpec> = structural_targets
        .into_iter()
        .filter(|t| {
            // A target can never actually be a full cut: `full_cuts` is
            // `sourced_items` less `built_here`, and `built_here` holds
            // every target item. The check is here to mirror solve()'s
            // own "exogenous" exemption for parity, not because it fires.
            if full_cuts.contains(&t.item_id) || reachable.contains(&t.item_id) {
                true
            } else {
                warnings_prefilter.push(PlanWarning::TargetUnplannable {
                    item_id: t.item_id.clone(),
                    item_name: item_name(&t.item_id, game_data),
                    reason: REASON_UNREACHABLE_CHAIN.to_string(),
                });
                false
            }
        })
        .collect();
    if targets.is_empty() {
        return Ok(empty_plan_graph(warnings_prefilter));
    }

    let target_ipms: HashMap<&str, f32> =
        targets.iter().map(|t| (t.item_id.as_str(), t.ipm)).collect();
    let weights = solver::rarity_weights(game_data);
    let demands: HashMap<String, f32> =
        targets.iter().map(|t| (t.item_id.clone(), t.ipm)).collect();

    // Mixed items need the chain's consumption before their external
    // share is known, and the share feeds back into the chain — a
    // couple of passes converge (recipe mixes are stable; only the
    // scale shifts).
    let mut ext_supply: HashMap<String, f32> = HashMap::new();
    let mut solution: Option<solver::PlanSolution> = None;
    let started = std::time::Instant::now();
    // Why the loop stopped, for the warning below. `settled` starts
    // false so an empty `mixed` still has to reach the convergence
    // check to claim it — which it does, on pass 0, vacuously.
    let mut settled = false;
    let mut stopped_on_budget = false;
    let mut passes_run = 0usize;
    let mut unconverged = 0usize;
    for pass in 0..4 {
        // The budget guards further work, never an answer already in
        // hand. Each extra pass only sharpens a mixed import's external
        // share, so stopping early costs a little precision; stopping
        // *after* a solve used to cost the whole plan, because the
        // greedy chain it fell back to can't break a recycling loop at
        // all and returned `CycleDetected` for a plan the LP had just
        // solved.
        if pass > 0 && started.elapsed().as_millis() as u64 > options.solver_budget_ms {
            stopped_on_budget = true;
            break;
        }
        passes_run = pass + 1;
        let input = solver::SolveInput {
            demands: &demands,
            external_supply: &ext_supply,
            cut_items: &full_cuts,
            import_caps: &import_caps,
            local_caps: &self_caps,
            claimed_supply: available_supply,
            recipe_overrides: &overrides,
            unlocked_alts,
            include_sam,
            tier_allowed,
        };
        let sol = solve_with_gate_relaxation(game_data, &input, &weights)?;
        let mut next: HashMap<String, f32> = HashMap::new();
        for item in &mixed {
            let consumption: f32 = sol
                .recipes
                .iter()
                .filter_map(|(rid, runs)| {
                    game_data.recipe(rid).map(|r| {
                        r.inputs
                            .iter()
                            .filter(|io| io.item_id == *item)
                            .map(|io| io.per_minute as f64 * runs)
                            .sum::<f64>()
                    })
                })
                .sum::<f64>() as f32;
            // A mixed *target* is drawn on by this factory's own
            // deliveries as well as by its steps: its rate is demand on
            // the item exactly as another step's input is.
            let need = consumption + target_ipms.get(item.as_str()).copied().unwrap_or(0.0);
            let offered: f32 = external_specs
                .iter()
                .filter(|sp| sp.item_id == *item)
                .map(|sp| effective_external_cap(sp, export_capacity).max(0.0))
                .sum();
            // What this factory wants from outside: everything past the
            // declared local build rate, or the whole need when the
            // local line is elastic. Clamped to what the sources
            // actually offer, so the import node reads a delivery rather
            // than a claim on capacity nobody opened.
            //
            // This ceiling is half of what pins a capped local line. It
            // stops a free import displacing the line the user asked
            // for; `SolveInput::local_caps` stops the line growing past
            // the cap. Neither alone pins it — the cap on its own is an
            // upper bound the LP undercuts the moment imports are
            // cheaper, and this share on its own is what the local line
            // settles at only once the fixpoint converges, which pass 0
            // and a tripped budget never do.
            let wanted_from_outside = match self_caps.get(item) {
                Some(cap) => (need - cap.min(need)).max(0.0),
                None => need,
            };
            let share = wanted_from_outside.min(offered);
            if share > 1e-3 {
                next.insert(item.clone(), share);
            }
        }
        unconverged = mixed
            .iter()
            .filter(|m| {
                (next.get(*m).copied().unwrap_or(0.0)
                    - ext_supply.get(*m).copied().unwrap_or(0.0))
                .abs()
                    >= 1e-2
            })
            .count();
        solution = Some(sol);
        if unconverged == 0 {
            settled = true;
            break;
        }
        ext_supply = next;
    }
    // A mixed import's share is a number the designer prints, so an
    // unsettled exit cannot look like a settled one in the logs. Warn,
    // not error: the plan renders either way and the last pass's shares
    // are a real answer, just not a fixed point.
    if !settled {
        tracing::warn!(
            factory_id,
            passes_run,
            unconverged_items = unconverged,
            budget_ms = options.solver_budget_ms,
            elapsed_ms = started.elapsed().as_millis() as u64,
            stopped_on = if stopped_on_budget { "budget" } else { "pass_limit" },
            "plan refinement did not converge; mixed-import shares are the last pass's"
        );
    }
    let sol = solution.expect("loop always sets a solution");

    let mut graph = assemble_solved_graph(
        &sol,
        &target_ipms,
        &external_specs,
        &self_caps,
        available_supply,
        export_capacity,
        sam_forced,
        game_data,
    );
    graph.warnings.extend(warnings_prefilter);
    Ok(graph)
}

/// Turn the optimizer's recipe mix into the renderable graph: stages,
/// per-item flow edges (proportional when an item has several
/// producers), raw/import leaves, byproduct sinks, warnings.
#[allow(clippy::too_many_arguments)]
fn assemble_solved_graph(
    sol: &solver::PlanSolution,
    target_ipms: &HashMap<&str, f32>,
    external_specs: &[PlanImportSpec],
    // Declared local build rates, so a breach can be reported against
    // the number the user typed and not just by how far it was missed.
    self_caps: &HashMap<String, f32>,
    available_supply: &HashMap<String, f32>,
    export_capacity: &HashMap<(String, String), f32>,
    sam_forced: bool,
    game_data: &GameData,
) -> PlanGraph {
    let mut warnings: Vec<PlanWarning> = Vec::new();

    // Stages from the chosen mix. Node keys stay item-based (layouts
    // survive recipe swaps); a second primary producer of the same
    // item gets a recipe-suffixed key.
    struct SolvedStage {
        node_key: String,
        primary_item: String,
        stage: ChainStage,
    }
    let mut used_keys: HashSet<String> = HashSet::new();
    let mut stages: Vec<SolvedStage> = Vec::new();
    for (recipe_id, runs) in &sol.recipes {
        let Some(recipe) = game_data.recipe(recipe_id) else { continue };
        // The node's face is normally the recipe's first output, but a
        // demanded item keeps its identity even as a secondary output —
        // Polymer Resin made via the Fuel recipe is still the Resin
        // product, badge and all.
        let primary = recipe
            .outputs
            .iter()
            .find(|o| target_ipms.contains_key(o.item_id.as_str()))
            .or_else(|| recipe.outputs.first());
        let Some(primary) = primary else { continue };
        let demand_ipm = primary.per_minute as f64 * runs;
        let stage = build_stage(&primary.item_id, demand_ipm as f32, recipe, game_data);
        let base_key = recipe_node_key(&primary.item_id);
        let node_key = if used_keys.insert(base_key.clone()) {
            base_key
        } else {
            let k = format!("{base_key}:{recipe_id}");
            used_keys.insert(k.clone());
            k
        };
        stages.push(SolvedStage { node_key, primary_item: primary.item_id.clone(), stage });
    }

    // Net flow per (node, item): a recipe consuming its own byproduct
    // nets out inside the node instead of drawing a self-edge.
    let mut producers: HashMap<String, Vec<(String, f32)>> = HashMap::new();
    let mut consumers: HashMap<String, Vec<(String, f32)>> = HashMap::new();
    for s in &stages {
        let mut net: HashMap<&str, f32> = HashMap::new();
        for io in &s.stage.outputs {
            *net.entry(io.item_id.as_str()).or_insert(0.0) += io.per_minute;
        }
        for io in &s.stage.inputs {
            *net.entry(io.item_id.as_str()).or_insert(0.0) -= io.per_minute;
        }
        for (item, ipm) in net {
            if ipm > 1e-3 {
                producers.entry(item.to_string()).or_default().push((s.node_key.clone(), ipm));
            } else if ipm < -1e-3 {
                consumers.entry(item.to_string()).or_default().push((s.node_key.clone(), -ipm));
            }
        }
    }

    // Free output per step: what's left of a bank's production once the
    // rest of this factory's machines have taken their share. Computed
    // here, before raws and imports join `producers` and the sink joins
    // `consumers`, because those are flows in and out of the factory —
    // only the stages compete for an item internally. A Screws bank
    // making 519/min that the Rotor and Reinforced Plate lines eat has
    // nothing free, and offering its gross throughput as an export
    // declares one the factory can't honour.
    let mut free_output: HashMap<String, f32> = HashMap::new();
    for s in &stages {
        let Some(prods) = producers.get(&s.primary_item) else { continue };
        let produced: f32 = prods.iter().map(|(_, ipm)| *ipm).sum();
        let mine: f32 = prods
            .iter()
            .filter(|(key, _)| *key == s.node_key)
            .map(|(_, ipm)| *ipm)
            .sum();
        if produced <= 1e-3 || mine <= 0.0 {
            continue;
        }
        let drawn: f32 = consumers
            .get(&s.primary_item)
            .map(|cs| cs.iter().map(|(_, ipm)| *ipm).sum())
            .unwrap_or(0.0);
        // Several banks can make the same item; each is credited its
        // share of the free total, not all of it.
        free_output.insert(s.node_key.clone(), spare_ipm(produced, drawn) * (mine / produced));
    }

    // Raw extraction + imports are producers too.
    let mut raw_items: Vec<(&String, &f64)> = sol.raw_extraction.iter().collect();
    raw_items.sort_by(|a, b| a.0.cmp(b.0));
    for (item, ipm) in &raw_items {
        producers
            .entry((*item).clone())
            .or_default()
            .push((raw_node_key(item), **ipm as f32));
    }
    // Full cuts and mixed shares alike surface as import nodes, sized
    // by what the solve drew rather than by what the sources offered —
    // an offer nobody drew on is headroom, not a delivery to route.
    let import_ipm: HashMap<String, f32> = sol
        .imported
        .iter()
        .map(|(item, ipm)| (item.clone(), *ipm as f32))
        .collect();
    for (item, ipm) in &import_ipm {
        if *ipm > 1e-3 {
            producers
                .entry(item.clone())
                .or_default()
                .push((import_node_key(item), *ipm));
        }
    }
    // Surplus sinks consume.
    let mut surplus_items: Vec<(&String, &f64)> = sol.surplus.iter().collect();
    surplus_items.sort_by(|a, b| a.0.cmp(b.0));
    for (item, ipm) in &surplus_items {
        consumers
            .entry((*item).clone())
            .or_default()
            .push((byproduct_node_key(item), **ipm as f32));
    }

    // Edges: each consumer draws from every producer proportionally to
    // that producer's share of the item — same convention the greedy
    // path used for its local/import splits.
    let primary_by_key: HashMap<&str, &str> = stages
        .iter()
        .map(|s| (s.node_key.as_str(), s.primary_item.as_str()))
        .collect();
    let mut edges: Vec<PlanEdge> = Vec::new();
    let mut item_ids: Vec<&String> = consumers.keys().collect();
    item_ids.sort();
    for item in item_ids {
        let needs = &consumers[item];
        let Some(prods) = producers.get(item) else { continue };
        let total: f32 = prods.iter().map(|(_, ipm)| ipm).sum();
        if total <= 1e-3 {
            continue;
        }
        for (to_node, need) in needs {
            for (from_node, prod) in prods {
                let ipm = need * (prod / total);
                if ipm <= 1e-3 || from_node == to_node {
                    continue;
                }
                // A byproduct flowing back into the chain is a reuse
                // line; surplus heading to the sink is just surplus.
                let is_reuse = primary_by_key
                    .get(from_node.as_str())
                    .map(|primary| *primary != item.as_str())
                    .unwrap_or(false)
                    && !to_node.starts_with("byproduct:");
                edges.push(PlanEdge {
                    id: format!("{from_node}->{to_node}:{item}"),
                    from_node: from_node.clone(),
                    to_node: to_node.clone(),
                    item_id: item.clone(),
                    item_name: item_name(item, game_data),
                    ipm,
                    is_reuse,
                });
            }
        }
    }

    // Emit recipe nodes leaves-first (Kahn over recipe→recipe edges,
    // recycling loops broken in key order), targets at the end — the
    // reading order the designer always had.
    let stage_order = {
        let keys: Vec<String> = stages.iter().map(|s| s.node_key.clone()).collect();
        let key_set: HashSet<&String> = keys.iter().collect();
        let mut deps: HashMap<&String, HashSet<&String>> = HashMap::new();
        for e in &edges {
            if key_set.contains(&e.from_node) && key_set.contains(&e.to_node) {
                deps.entry(&e.to_node).or_default().insert(&e.from_node);
            }
        }
        let mut remaining: Vec<&String> = keys.iter().collect();
        let mut done: HashSet<&String> = HashSet::new();
        let mut order: Vec<String> = Vec::new();
        while !remaining.is_empty() {
            let idx = remaining
                .iter()
                .position(|k| {
                    deps.get(*k).map(|d| d.iter().all(|f| done.contains(*f))).unwrap_or(true)
                })
                // Cycle (e.g. water recycling): take the first node and
                // let the rest unwind.
                .unwrap_or(0);
            let k = remaining.remove(idx);
            done.insert(k);
            order.push(k.clone());
        }
        order
    };
    let mut nodes: Vec<PlanNode> = Vec::new();
    let mut ordered: Vec<&SolvedStage> = Vec::new();
    for key in &stage_order {
        if let Some(s) = stages.iter().find(|s| &s.node_key == key) {
            ordered.push(s);
        }
    }
    ordered.sort_by_key(|s| target_ipms.contains_key(s.primary_item.as_str()));
    for s in ordered {
        let is_target = target_ipms.contains_key(s.primary_item.as_str());
        nodes.push(PlanNode::Recipe {
            node_key: s.node_key.clone(),
            item_id: s.primary_item.clone(),
            item_name: item_name(&s.primary_item, game_data),
            recipe_id: s.stage.recipe_id.clone(),
            recipe_name: s.stage.recipe_name.clone(),
            building_id: s.stage.building_id.clone(),
            building_name: s.stage.building_name.clone(),
            machine_count: s.stage.machine_count,
            clock_pct: s.stage.clock_pct,
            power_mw: s.stage.power_mw,
            output_ipm: s.stage.output_ipm,
            free_output_ipm: free_output.get(&s.node_key).copied().unwrap_or(0.0),
            is_alt: s.stage.is_alt,
            is_target,
            target_ipm: target_ipms.get(s.primary_item.as_str()).copied(),
            inputs: s.stage.inputs.clone(),
            outputs: s.stage.outputs.clone(),
        });
    }

    let mut raw_demand: HashMap<String, f32> = HashMap::new();
    for (item, ipm) in &raw_items {
        let ipm = **ipm as f32;
        raw_demand.insert((*item).clone(), ipm);
        let claimed = *available_supply.get(*item).unwrap_or(&0.0);
        nodes.push(PlanNode::Raw {
            node_key: raw_node_key(item),
            item_id: (*item).clone(),
            item_name: item_name(item, game_data),
            ipm,
            claimed_supply_ipm: claimed,
        });
        if ipm > claimed + REPORTABLE_IPM {
            warnings.push(PlanWarning::RawShort {
                item_id: (*item).clone(),
                item_name: item_name(item, game_data),
                demand_ipm: ipm,
                claimed_ipm: claimed,
            });
        }
    }

    // A cap the plan could not build within. Its own finding, not an
    // import gap: the lever is the number the user typed, and a factory
    // with no source rows at all can still breach one. The solver hands
    // back only the breach, so the rate the line settled at is the cap
    // plus it.
    // Walked over the caps rather than over the breaches, so the cap
    // the warning quotes always comes from the row the user typed. An
    // item with no entry in `over_local_cap` was held within its cap.
    let mut capped_items: Vec<(&String, &f32)> = self_caps.iter().collect();
    capped_items.sort_by(|a, b| a.0.cmp(b.0));
    for (item, cap) in capped_items {
        let over = sol.over_local_cap.get(item).copied().unwrap_or(0.0) as f32;
        if over > REPORTABLE_IPM {
            warnings.push(PlanWarning::LocalCapExceeded {
                item_id: item.clone(),
                item_name: item_name(item, game_data),
                cap_ipm: *cap,
                needed_ipm: cap + over,
            });
        }
    }

    let mut import_items: Vec<(&String, &f32)> = import_ipm.iter().collect();
    import_items.sort_by(|a, b| a.0.cmp(b.0));
    for (item, demand) in import_items {
        if *demand <= 1e-3 {
            continue;
        }
        let split = allocate_import_specs(item, *demand, external_specs, export_capacity);
        warn_import_gaps(item, &split, game_data, &mut warnings);
        nodes.push(PlanNode::Import {
            node_key: import_node_key(item),
            item_id: item.clone(),
            item_name: item_name(item, game_data),
            ipm: *demand,
            allocations: split.allocations,
            unassigned_ipm: split.unassigned_ipm,
        });
    }

    for (item, surplus) in &surplus_items {
        let ipm = **surplus as f32;
        let is_fluid = game_data.item(item).map(|i| i.is_fluid).unwrap_or(false);
        nodes.push(PlanNode::Byproduct {
            node_key: byproduct_node_key(item),
            item_id: (*item).clone(),
            item_name: item_name(item, game_data),
            surplus_ipm: ipm,
            is_fluid,
        });
        if is_fluid && ipm > REPORTABLE_IPM {
            warnings.push(PlanWarning::FluidSurplus {
                item_id: (*item).clone(),
                item_name: item_name(item, game_data),
                ipm,
            });
        }
    }

    let total_machines = nodes
        .iter()
        .map(|n| match n {
            PlanNode::Recipe { machine_count, .. } => *machine_count,
            _ => 0,
        })
        .sum();
    let total_power_mw = nodes
        .iter()
        .map(|n| match n {
            PlanNode::Recipe { power_mw, .. } => *power_mw,
            _ => 0.0,
        })
        .sum();

    PlanGraph {
        nodes,
        edges,
        total_machines,
        total_power_mw,
        raw_demand,
        warnings,
        sam_forced,
        ..PlanGraph::default()
    }
}

/// Greedy single-recipe-per-item chain — the optimizer's fallback and
/// the legacy behaviour pinned by the older tests.
///
/// Unlike the legacy `derive_chain_with_options`, supply NEVER gates
/// the result — raw gaps, unsourced imports, and cap shortfalls come
/// back as `PlanGraph.warnings` (warn, don't block). Only structural
/// failures (unknown item, no recipe, dataset cycle) return `Err`.
#[allow(clippy::too_many_arguments)]
pub fn compute_plan_graph_greedy(
    factory_id: &str,
    targets: &[PlanTargetSpec],
    unlocked_alts: &HashSet<String>,
    tier_allowed: Option<&HashSet<String>>,
    available_supply: &HashMap<String, f32>,
    imports: &[PlanImportSpec],
    recipe_overrides: &HashMap<String, String>,
    // Remaining export capacity per (source factory, item), with this
    // factory's own existing draws excluded — caps uncapped sources at
    // what their plan actually offers.
    export_capacity: &HashMap<(String, String), f32>,
    game_data: &GameData,
) -> Result<PlanGraph, PlannerError> {
    if targets.is_empty() {
        return Ok(empty_plan_graph(vec![]));
    }

    // Raws come from claimed nodes, not plans (see the solved path).
    // Same treatment as there: excluded + flagged, not a hard fail.
    let (structural_targets, mut warnings_prefilter) =
        partition_structurally_plannable(targets, game_data);
    if structural_targets.is_empty() {
        return Ok(empty_plan_graph(warnings_prefilter));
    }

    let target_ipms_all: HashMap<&str, f32> =
        structural_targets.iter().map(|t| (t.item_id.as_str(), t.ipm)).collect();

    // A source row pointing at THIS factory means "also build it
    // here": external sources absorb up to their caps and the local
    // line elastically builds the remainder. A target counts as built
    // here too — it is what the factory delivers, so its local line
    // always survives even when part of the rate is sourced.
    let external_specs: Vec<PlanImportSpec> = imports
        .iter()
        .filter(|sp| sp.source_factory_id.as_deref() != Some(factory_id))
        .cloned()
        .collect();
    let self_items: HashSet<String> = imports
        .iter()
        .filter(|sp| sp.source_factory_id.as_deref() == Some(factory_id))
        .map(|sp| sp.item_id.clone())
        .collect();
    // A cap on the self row pins the local line ("build exactly N here");
    // without one the local line elastically covers whatever the
    // externals can't.
    let self_caps: HashMap<String, f32> = imports
        .iter()
        .filter(|sp| sp.source_factory_id.as_deref() == Some(factory_id))
        .filter_map(|sp| sp.ipm_cap.map(|cap| (sp.item_id.clone(), cap.max(0.0))))
        .collect();
    let built_here: HashSet<String> = self_items
        .iter()
        .cloned()
        .chain(target_ipms_all.keys().map(|i| (*i).to_string()))
        .collect();
    // Every sourced item is cut at collection time; the mixed ones are
    // seeded back into the chain below once their local share is known.
    let cut_items: HashSet<String> = imports.iter().map(|s| s.item_id.clone()).collect();
    // Items with no local line at all — the ones whose subtree really
    // does leave the graph, and the set a target's viability check has
    // to be read against.
    let full_cuts: HashSet<String> =
        cut_items.iter().filter(|i| !built_here.contains(*i)).cloned().collect();

    // A second filter: a target can have a real recipe (passing the check
    // above) and still be impossible — its chain can bottom out on an
    // ingredient with no recipe and no extraction. `structurally_viable_for_item`
    // is the same recursive walk `collect_demands` below falls back to when
    // picking a candidate; checking it here means a broken chain is isolated
    // to just that target, instead of aborting mid-recursion after this
    // function has already mutated the shared demand accumulators for
    // targets earlier in the list.
    let mut struct_cache: HashMap<String, bool> = HashMap::new();
    let targets: Vec<PlanTargetSpec> = structural_targets
        .into_iter()
        .filter(|t| {
            if full_cuts.contains(&t.item_id)
                || structurally_viable_for_item(
                    &t.item_id,
                    unlocked_alts,
                    tier_allowed,
                    &full_cuts,
                    game_data,
                    &mut struct_cache,
                    &mut HashSet::new(),
                )
            {
                true
            } else {
                warnings_prefilter.push(PlanWarning::TargetUnplannable {
                    item_id: t.item_id.clone(),
                    item_name: item_name(&t.item_id, game_data),
                    reason: REASON_UNREACHABLE_CHAIN.to_string(),
                });
                false
            }
        })
        .collect();
    if targets.is_empty() {
        return Ok(empty_plan_graph(warnings_prefilter));
    }
    let target_ipms: HashMap<&str, f32> =
        targets.iter().map(|t| (t.item_id.as_str(), t.ipm)).collect();

    // Honour the user's recipe choices, dropping invalid ids the same
    // way the legacy path does (stale override must never wedge the
    // plan — the auto pick takes over).
    let mut item_recipes: HashMap<String, String> = HashMap::new();
    for (item_id, recipe_id) in recipe_overrides {
        let valid = game_data.recipe(recipe_id).is_some_and(|r| {
            !is_inverse_recipe(&r.id)
                && (!r.is_alt || unlocked_alts.contains(&r.id))
                && r.outputs.iter().any(|o| o.item_id == *item_id)
        });
        if valid {
            item_recipes.insert(item_id.clone(), recipe_id.clone());
        }
    }

    // Seed the recursion once per target, sharing every accumulator so
    // overlapping chains fold (Cable + Wire targets share the Wire
    // subtree and Wire lands on a single node sized for both).
    let mut raw_demand: HashMap<String, f32> = HashMap::new();
    let mut imported_demand: HashMap<String, f32> = HashMap::new();
    let mut item_demands: HashMap<String, f32> = HashMap::new();
    let mut visit_order: Vec<String> = Vec::new();
    let mut supply_cache: HashMap<String, bool> = HashMap::new();
    let mut struct_cache: HashMap<String, bool> = HashMap::new();
    let mut visiting: HashSet<String> = HashSet::new();
    for t in &targets {
        collect_demands(
            &t.item_id,
            t.ipm,
            unlocked_alts,
            tier_allowed,
            available_supply,
            &cut_items,
            game_data,
            &mut raw_demand,
            &mut imported_demand,
            &mut item_demands,
            &mut item_recipes,
            &mut visit_order,
            &mut supply_cache,
            &mut struct_cache,
            &mut visiting,
        )?;
    }

    // Mixed items expand in waves: every round computes each mixed
    // item's local remainder (demand − external caps) and seeds the
    // delta back through the normal recursion. A seed can add demand
    // to ANOTHER mixed item, so repeat until the deltas dry up —
    // demand only ever grows, so this converges (20 rounds is far
    // beyond any sane chain depth).
    let mixed_items: Vec<String> = {
        let mut v: Vec<String> =
            cut_items.iter().filter(|i| built_here.contains(*i)).cloned().collect();
        v.sort();
        v
    };
    let mut seeded_local: HashMap<String, f32> = HashMap::new();
    if !mixed_items.is_empty() {
        for _round in 0..20 {
            let mut any_delta = false;
            for item in &mixed_items {
                let demand = *imported_demand.get(item).unwrap_or(&0.0);
                // What this factory asks the outside for: everything
                // past the declared local build rate, or the whole
                // demand when the local line is elastic.
                let wanted_from_outside = match self_caps.get(item) {
                    Some(cap) => (demand - cap.min(demand)).max(0.0),
                    None => demand,
                };
                // Externals reserve in declared order, up to what they
                // can actually deliver; the local line builds the rest,
                // growing past its cap when nothing else will cover it.
                // The optimizer prices that same breach and reports it
                // the same way — see `SolveInput::local_caps`.
                let mut remaining = wanted_from_outside;
                for spec in external_specs.iter().filter(|sp| sp.item_id == *item) {
                    let take = remaining.min(effective_external_cap(spec, export_capacity));
                    remaining = (remaining - take.max(0.0)).max(0.0);
                }
                let local_needed = demand - (wanted_from_outside - remaining);
                let already = *seeded_local.get(item).unwrap_or(&0.0);
                let delta = local_needed - already;
                if delta > 1e-3 {
                    any_delta = true;
                    seeded_local.insert(item.clone(), local_needed);
                    // Un-cut the item for this seed so its own recipe
                    // node grows by exactly `delta`.
                    let mut cut_without = cut_items.clone();
                    cut_without.remove(item);
                    collect_demands(
                        item,
                        delta,
                        unlocked_alts,
                        tier_allowed,
                        available_supply,
                        &cut_without,
                        game_data,
                        &mut raw_demand,
                        &mut imported_demand,
                        &mut item_demands,
                        &mut item_recipes,
                        &mut visit_order,
                        &mut supply_cache,
                        &mut struct_cache,
                        &mut visiting,
                    )?;
                }
            }
            if !any_delta {
                break;
            }
        }
    }

    let mut nodes: Vec<PlanNode> = Vec::new();
    let mut edges: Vec<PlanEdge> = Vec::new();
    let mut warnings: Vec<PlanWarning> = Vec::new();

    // Recipe nodes — one per visited item, leaves-first, sized via the
    // same bank math the legacy stage list used.
    let mut byproducts: Vec<(String, f32)> = Vec::new(); // (item_id, surplus ipm), insertion-ordered
    for item_id in &visit_order {
        let demand = *item_demands.get(item_id).unwrap_or(&0.0);
        let recipe_id = item_recipes
            .get(item_id)
            .expect("collect_demands records a recipe per visited item");
        let recipe = game_data
            .recipe(recipe_id)
            .expect("recipe id came from gamedata");
        let stage = build_stage(item_id, demand, recipe, game_data);
        let node_key = recipe_node_key(item_id);

        // Input edges. Mixed items have TWO producers — the local
        // line and the import — so consumers get a proportional edge
        // from each; everything else folds to a single producer.
        for io in &stage.inputs {
            let is_cut = cut_items.contains(&io.item_id);
            let local = *seeded_local.get(&io.item_id).unwrap_or(&0.0);
            let total = *imported_demand.get(&io.item_id).unwrap_or(&0.0);
            if is_cut && local > 1e-3 && total > 1e-3 {
                let local_frac = (local / total).min(1.0);
                let local_ipm = io.per_minute * local_frac;
                let import_ipm = io.per_minute - local_ipm;
                if local_ipm > 1e-3 {
                    let from = recipe_node_key(&io.item_id);
                    edges.push(PlanEdge {
                        id: format!("{from}->{node_key}:local"),
                        from_node: from,
                        to_node: node_key.clone(),
                        item_id: io.item_id.clone(),
                        item_name: io.item_name.clone(),
                        ipm: local_ipm,
                        is_reuse: false,
                    });
                }
                if import_ipm > 1e-3 {
                    let from = import_node_key(&io.item_id);
                    edges.push(PlanEdge {
                        id: format!("{from}->{node_key}:import"),
                        from_node: from,
                        to_node: node_key.clone(),
                        item_id: io.item_id.clone(),
                        item_name: io.item_name.clone(),
                        ipm: import_ipm,
                        is_reuse: false,
                    });
                }
                continue;
            }
            let from = if is_cut {
                import_node_key(&io.item_id)
            } else if game_data.is_extracted_resource(&io.item_id) {
                raw_node_key(&io.item_id)
            } else {
                recipe_node_key(&io.item_id)
            };
            edges.push(PlanEdge {
                id: format!("{from}->{node_key}"),
                from_node: from,
                to_node: node_key.clone(),
                item_id: io.item_id.clone(),
                item_name: io.item_name.clone(),
                ipm: io.per_minute,
                is_reuse: false,
            });
        }

        // Secondary outputs are surplus — no netting against demand in
        // v1, but they're shown honestly as byproduct sink nodes.
        for io in &stage.outputs {
            if io.item_id == *item_id || io.per_minute <= 1e-3 {
                continue;
            }
            let bp_key = byproduct_node_key(&io.item_id);
            edges.push(PlanEdge {
                id: format!("{node_key}->{bp_key}"),
                from_node: node_key.clone(),
                to_node: bp_key,
                item_id: io.item_id.clone(),
                item_name: io.item_name.clone(),
                ipm: io.per_minute,
                is_reuse: false,
            });
            if let Some(entry) = byproducts.iter_mut().find(|(id, _)| id == &io.item_id) {
                entry.1 += io.per_minute;
            } else {
                byproducts.push((io.item_id.clone(), io.per_minute));
            }
        }

        let is_target = target_ipms.contains_key(item_id.as_str());
        // Greedy sizes each bank to exactly the demand it collected, so
        // everything past the target's own rate is another step's
        // ingredient. Same `spare_ipm` rule as the optimizer path, with
        // the internal draw arrived at by subtraction rather than from a
        // per-node flow map.
        let target_ipm = target_ipms.get(item_id.as_str()).copied().unwrap_or(0.0);
        let internal_draw = (stage.output_ipm - target_ipm).max(0.0);
        nodes.push(PlanNode::Recipe {
            node_key,
            item_id: item_id.clone(),
            item_name: item_name(item_id, game_data),
            recipe_id: stage.recipe_id,
            recipe_name: stage.recipe_name,
            building_id: stage.building_id,
            building_name: stage.building_name,
            machine_count: stage.machine_count,
            clock_pct: stage.clock_pct,
            power_mw: stage.power_mw,
            output_ipm: stage.output_ipm,
            free_output_ipm: spare_ipm(stage.output_ipm, internal_draw),
            is_alt: stage.is_alt,
            is_target,
            target_ipm: target_ipms.get(item_id.as_str()).copied(),
            inputs: stage.inputs,
            outputs: stage.outputs,
        });
    }

    // A local build rate the chain had to outgrow, reported exactly as
    // the optimizer path reports it.
    let mut capped_items: Vec<(&String, &f32)> = self_caps.iter().collect();
    capped_items.sort_by(|a, b| a.0.cmp(b.0));
    for (item_id, cap) in capped_items {
        let built = *seeded_local.get(item_id).unwrap_or(&0.0);
        let over = built - cap;
        if over > REPORTABLE_IPM {
            warnings.push(PlanWarning::LocalCapExceeded {
                item_id: item_id.clone(),
                item_name: item_name(item_id, game_data),
                cap_ipm: *cap,
                needed_ipm: built,
            });
        }
    }

    // Raw nodes, sorted for a deterministic graph (HashMap order isn't).
    let mut raw_items: Vec<(&String, &f32)> = raw_demand.iter().collect();
    raw_items.sort_by(|a, b| a.0.cmp(b.0));
    for (item_id, demand) in raw_items {
        let claimed = *available_supply.get(item_id).unwrap_or(&0.0);
        nodes.push(PlanNode::Raw {
            node_key: raw_node_key(item_id),
            item_id: item_id.clone(),
            item_name: item_name(item_id, game_data),
            ipm: *demand,
            claimed_supply_ipm: claimed,
        });
        if *demand > claimed + REPORTABLE_IPM {
            warnings.push(PlanWarning::RawShort {
                item_id: item_id.clone(),
                item_name: item_name(item_id, game_data),
                demand_ipm: *demand,
                claimed_ipm: claimed,
            });
        }
    }

    // Import nodes — one per cut item with EXTERNAL demand (a mixed
    // item whose local line covers everything has no import node).
    let mut import_items: Vec<(&String, &f32)> = imported_demand.iter().collect();
    import_items.sort_by(|a, b| a.0.cmp(b.0));
    for (item_id, total_demand) in import_items {
        let local = *seeded_local.get(item_id.as_str()).unwrap_or(&0.0);
        let external = (*total_demand - local).max(0.0);
        if external <= 1e-3 {
            continue;
        }
        let demand = &external;
        let split = allocate_import_specs(item_id, *demand, &external_specs, export_capacity);
        warn_import_gaps(item_id, &split, game_data, &mut warnings);
        nodes.push(PlanNode::Import {
            node_key: import_node_key(item_id),
            item_id: item_id.clone(),
            item_name: item_name(item_id, game_data),
            ipm: *demand,
            allocations: split.allocations,
            unassigned_ipm: split.unassigned_ipm,
        });
    }

    for (item_id, surplus) in byproducts {
        let is_fluid = game_data.item(&item_id).map(|i| i.is_fluid).unwrap_or(false);
        // Same contract as the optimizer path: a stranded liquid is a
        // stall risk and must reach the banner, not just the node.
        if is_fluid && surplus > REPORTABLE_IPM {
            warnings.push(PlanWarning::FluidSurplus {
                item_id: item_id.clone(),
                item_name: item_name(&item_id, game_data),
                ipm: surplus,
            });
        }
        nodes.push(PlanNode::Byproduct {
            node_key: byproduct_node_key(&item_id),
            item_name: item_name(&item_id, game_data),
            is_fluid,
            item_id,
            surplus_ipm: surplus,
        });
    }

    let total_machines = nodes
        .iter()
        .map(|n| match n {
            PlanNode::Recipe { machine_count, .. } => *machine_count,
            _ => 0,
        })
        .sum();
    let total_power_mw = nodes
        .iter()
        .map(|n| match n {
            PlanNode::Recipe { power_mw, .. } => *power_mw,
            _ => 0.0,
        })
        .sum();

    warnings.extend(warnings_prefilter);
    Ok(PlanGraph {
        nodes,
        edges,
        total_machines,
        total_power_mw,
        raw_demand,
        warnings,
        sam_forced: {
            let producible_without_sam =
                solver::producible_items(game_data, unlocked_alts, false, None);
            targets.iter().any(|t| {
                solver::requires_sam_with(&producible_without_sam, &t.item_id, game_data)
            })
        },
        ..PlanGraph::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unlocked() -> HashSet<String> {
        HashSet::new()
    }

    /// The clamp behind the export offers panel and the overdraw check.
    /// Four call sites wrote it by hand before it had a name, two of
    /// them with a comment pointing at a third.
    #[test]
    fn export_slice_is_capped_by_production_and_floored_at_zero() {
        // Declaring more export than the plan makes doesn't materialise
        // machines — the slice is what actually gets built.
        assert_eq!(export_slice_ipm(Some(200.0), 120.0), 120.0);
        // Under production, the declared slice stands.
        assert_eq!(export_slice_ipm(Some(60.0), 120.0), 60.0);
        // No slice declared is no export, not "all of it".
        assert_eq!(export_slice_ipm(None, 120.0), 0.0);
        // A negative slice is not a debt owed to the exporter.
        assert_eq!(export_slice_ipm(Some(-30.0), 120.0), 0.0);
        // Nothing produced caps everything at nothing, however the
        // slice is declared.
        assert_eq!(export_slice_ipm(Some(90.0), 0.0), 0.0);
    }

    #[test]
    fn cycle_detected_error_serialises_with_camelcase_item_id() {
        // Defence-in-depth: a cycleDetected error rendered in the UI
        // was showing "involving — please report." with the item id
        // missing. The Rust value has the id, so the regression here
        // is on the JSON shape — the UI binds `itemId`, and serde's
        // `rename_all = "camelCase"` must rename `item_id` to match.
        let err = PlannerError::CycleDetected {
            item_id: "Desc_AluminaSolution_C".into(),
        };
        let json = serde_json::to_string(&err).expect("serialise");
        assert!(json.contains("\"itemId\":\"Desc_AluminaSolution_C\""), "got {json}");
        assert!(json.contains("\"kind\":\"cycleDetected\""), "got {json}");
    }

    #[test]
    fn the_two_newest_warnings_serialise_with_camelcase_fields() {
        // The same defence in depth as the error test above, for the two
        // variants that carry more than one number. `rename_all` renames
        // the VARIANT; only `rename_all_fields` renames a variant's
        // fields, and losing it leaves both renderers reading `undefined`
        // and printing `NaN/min` with every Rust and TypeScript test
        // still green.
        let json = serde_json::to_string(&PlanWarning::ExportOverTarget {
            item_id: "Desc_Cable_C".into(),
            item_name: "Cable".into(),
            export_ipm: 90.0,
            produced_ipm: 60.0,
        })
        .expect("serialise");
        assert!(json.contains("\"kind\":\"exportOverTarget\""), "got {json}");
        assert!(json.contains("\"itemId\":\"Desc_Cable_C\""), "got {json}");
        assert!(json.contains("\"itemName\":\"Cable\""), "got {json}");
        assert!(json.contains("\"exportIpm\":90.0"), "got {json}");
        assert!(json.contains("\"producedIpm\":60.0"), "got {json}");

        let json = serde_json::to_string(&PlanWarning::LocalCapExceeded {
            item_id: "Desc_Wire_C".into(),
            item_name: "Wire".into(),
            cap_ipm: 20.0,
            needed_ipm: 120.0,
        })
        .expect("serialise");
        assert!(json.contains("\"kind\":\"localCapExceeded\""), "got {json}");
        assert!(json.contains("\"itemId\":\"Desc_Wire_C\""), "got {json}");
        assert!(json.contains("\"itemName\":\"Wire\""), "got {json}");
        assert!(json.contains("\"capIpm\":20.0"), "got {json}");
        assert!(json.contains("\"neededIpm\":120.0"), "got {json}");
    }

    #[test]
    fn build_stage_power_uses_the_1_321928_curve_not_clock_squared() {
        // A 4 MW Constructor at 50% clock is 1.6 MW under Satisfactory's
        // real curve (0.5^1.321928 ≈ 0.4). The old `(clock/100).powi(2)`
        // formula gave 1.0 MW instead — this pins the plan graph to the
        // same number the Power view and Validate already agree on.
        let gd = GameData::from_bundled().unwrap();
        let recipe = gd.recipe("Recipe_Cable_C").expect("dataset ships standard Cable recipe");
        // 15 ipm against a 30 ipm/machine recipe sizes to 1 machine @ 50%.
        let stage = build_stage("Desc_Cable_C", 15.0, recipe, &gd);
        assert_eq!(stage.machine_count, 1);
        assert!((stage.clock_pct - 50.0).abs() < 0.01, "got {}", stage.clock_pct);
        assert!(
            (stage.power_mw - 1.6).abs() < 0.01,
            "expected 1.6 MW, got {}",
            stage.power_mw
        );
    }

    // ---------- compute_plan_graph tests ----------

    fn target(item: &str, ipm: f32) -> PlanTargetSpec {
        PlanTargetSpec { item_id: item.to_string(), ipm, export_ipm: None }
    }

    fn import_spec(item: &str, source: Option<&str>, cap: Option<f32>) -> PlanImportSpec {
        PlanImportSpec {
            item_id: item.to_string(),
            source_factory_id: source.map(str::to_string),
            ipm_cap: cap,
        }
    }

    fn recipe_keys(graph: &PlanGraph) -> Vec<&str> {
        graph
            .nodes
            .iter()
            .filter_map(|n| match n {
                PlanNode::Recipe { node_key, .. } => Some(node_key.as_str()),
                _ => None,
            })
            .collect()
    }

    // Where `capture_logs` puts the events raised on this thread.
    // `None` means this thread is not capturing, which is every thread
    // running every other test.
    thread_local! {
        static LOG_SINK: std::cell::RefCell<Option<Vec<String>>> =
            const { std::cell::RefCell::new(None) };
    }

    /// Runs `f` and returns every `tracing` event it raised on this
    /// thread, so a log line can be asserted on the way a return value
    /// is.
    ///
    /// The subscriber is installed GLOBALLY and once. A thread-local
    /// one is not enough: `tracing` caches a callsite's interest the
    /// first time it is reached, and a callsite first reached on a
    /// thread with no subscriber is cached as disabled for the life of
    /// the process. Under `cargo test` that is whichever test happens to
    /// run first, so a thread-local subscriber makes this pass alone and
    /// fail in the suite. The sink stays thread-local, which is what
    /// keeps parallel tests out of each other's captures.
    ///
    /// Because the install is global, this is the only one a test
    /// binary may have: a second `set_global_default` anywhere panics.
    /// Another slice wanting log assertions must therefore promote this
    /// helper to a shared `#[cfg(test)]` module and keep the one static
    /// `Once`, never copy it — two copies are two installs.
    fn capture_logs<T>(f: impl FnOnce() -> T) -> (T, Vec<String>) {
        use tracing_subscriber::layer::SubscriberExt;

        struct Sink;
        struct Render(String);
        impl tracing::field::Visit for Render {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0.push_str(&format!(" {}={value:?}", field.name()));
            }
        }
        impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Sink {
            fn on_event(
                &self,
                event: &tracing::Event<'_>,
                _: tracing_subscriber::layer::Context<'_, S>,
            ) {
                LOG_SINK.with(|sink| {
                    if let Some(events) = sink.borrow_mut().as_mut() {
                        let mut rendered = Render(event.metadata().level().to_string());
                        event.record(&mut rendered);
                        events.push(rendered.0);
                    }
                });
            }
        }

        static INSTALLED: std::sync::Once = std::sync::Once::new();
        INSTALLED.call_once(|| {
            tracing::subscriber::set_global_default(tracing_subscriber::registry().with(Sink))
                .expect("no other test installs a global tracing subscriber");
        });

        LOG_SINK.with(|sink| *sink.borrow_mut() = Some(Vec::new()));
        let out = f();
        let captured = LOG_SINK.with(|sink| sink.borrow_mut().take()).unwrap_or_default();
        (out, captured)
    }

    /// Every local-cap breach reported for one item, as
    /// `(cap_ipm, needed_ipm)`. Both figures travel together because
    /// the warning's whole job is the distance between them, and a test
    /// reading only one of them passes when the two are swapped.
    fn local_cap_breaches(graph: &PlanGraph, item_id: &str) -> Vec<(f32, f32)> {
        graph
            .warnings
            .iter()
            .filter_map(|w| match w {
                PlanWarning::LocalCapExceeded { item_id: id, cap_ipm, needed_ipm, .. }
                    if id == item_id =>
                    Some((*cap_ipm, *needed_ipm)),
                _ => None,
            })
            .collect()
    }

    /// Alts the planner may reach at `tier` — same rule as
    /// `commands::tier_reachable_alts`, which the tier tests need in
    /// order to plan the way the app does.
    fn alts_at(tier: u8, gd: &GameData) -> HashSet<String> {
        gd.recipes()
            .iter()
            .filter(|r| r.is_alt && r.unlock_tier <= tier)
            .map(|r| r.id.clone())
            .collect()
    }

    fn chosen_recipes(graph: &PlanGraph) -> Vec<&str> {
        graph
            .nodes
            .iter()
            .filter_map(|n| match n {
                PlanNode::Recipe { recipe_id, .. } => Some(recipe_id.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_tier_6_plan_never_reaches_for_a_tier_7_chain() {
        // The playthrough case: a plain Computer Plant at Tier 6. The
        // Supercomputer chain is Tier 7 top to bottom, and no step of a
        // Tier 6 plan may come from it — however a recipe's own
        // `unlock_tier` is stamped.
        let gd = GameData::from_bundled().unwrap();
        let table = tier::item_tier_table(&gd, tier::AltMode::On, tier::Sourcing::Automated);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Computer_C", 5.0)],
            &alts_at(6, &gd),
            Some(6),
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .expect("a Tier 6 product plans at Tier 6");

        for recipe_id in chosen_recipes(&graph) {
            let recipe = gd.recipe(recipe_id).expect("chosen recipe is in the dataset");
            assert!(
                tier::recipe_chain_tier(&gd, &table, recipe).is_some_and(|t| t <= 6),
                "{recipe_id} needs a tier above 6"
            );
        }
        assert!(
            !graph.warnings.iter().any(|w| matches!(w, PlanWarning::AboveTier { .. })),
            "a fully within-tier plan must not warn: {:?}",
            graph.warnings
        );
    }

    #[test]
    fn an_above_tier_product_still_plans_but_says_what_it_needs() {
        // Planning the endgame backwards is supported, so a Tier 7
        // product at Tier 6 must render — with the tier it needs named,
        // rather than quietly reading as buildable today.
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_ComputerSuper_C", 2.0)],
            &alts_at(6, &gd),
            Some(6),
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .expect("planning ahead is a valid state, not a failure");
        assert!(!graph.nodes.is_empty(), "the plan still renders");

        let above = graph
            .warnings
            .iter()
            .find_map(|w| match w {
                PlanWarning::AboveTier { current_tier, required_tier, item_names } => {
                    Some((*current_tier, *required_tier, item_names.clone()))
                }
                _ => None,
            })
            .expect("an above-tier plan must warn");
        assert_eq!(above.0, 6);
        assert_eq!(above.1, 7, "Supercomputer's chain needs Tier 7");
        assert!(
            above.2.iter().any(|n| n == "Supercomputer"),
            "the warning names the steps that are out of reach: {:?}",
            above.2
        );
    }

    #[test]
    fn raw_and_unknown_targets_are_flagged_not_fatal() {
        // Previously both cases hard-failed the whole compute
        // (`unwrap_err()` + a `PlannerError` variant). That's the bug
        // #66 reported: one bad target — even the only target — took
        // down the entire graph and left no way to fix it from inside
        // the factory. Both now warn and exclude, same treatment the
        // supply banner already gives every other shortfall. Unknown
        // targets get this too: a dataset update (a tier re-shuffle
        // retiring an item id) must never permanently brick a saved
        // plan that referenced it — the factory has to stay openable.
        let gd = GameData::from_bundled().unwrap();
        let raw = compute_plan_graph(
            "fac-self",
            &[target("Desc_OreIron_C", 30.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .expect("a raw target warns instead of failing the compute");
        assert!(raw.nodes.is_empty());
        assert!(matches!(
            raw.warnings.as_slice(),
            [PlanWarning::TargetUnplannable { item_id, .. }] if item_id == "Desc_OreIron_C"
        ));

        let unknown = compute_plan_graph(
            "fac-self",
            &[target("Desc_DefinitelyNotAThing_C", 30.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .expect("an unknown target warns instead of failing the compute");
        assert!(unknown.nodes.is_empty());
        assert!(matches!(
            unknown.warnings.as_slice(),
            [PlanWarning::TargetUnplannable { item_id, .. }] if item_id == "Desc_DefinitelyNotAThing_C"
        ));
    }

    #[test]
    fn unreachable_target_is_flagged_but_the_rest_of_the_plan_still_computes() {
        // The exact #66 repro: Solid Biofuel has a real recipe
        // (`Recipe_Biofuel_C`), so it clears the raw/unknown check
        // above, but every path to its Biomass input bottoms out on a
        // foraged item (Leaves/Wood/Mycelia/Alien Protein) with no
        // recipe and no extracted-resource entry — the chain is
        // genuinely impossible, just not for the "no recipe at all"
        // reason. Adding it alongside a normal target used to wipe the
        // whole graph; it should now only cost Biofuel its node.
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0), target("Desc_Biofuel_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .expect("one unreachable target must not fail the whole compute");
        assert!(
            recipe_keys(&graph).contains(&recipe_node_key("Desc_Cable_C").as_str()),
            "the still-plannable target must keep rendering: {graph:?}"
        );
        assert!(graph.warnings.iter().any(|w| matches!(
            w,
            PlanWarning::TargetUnplannable { item_id, .. } if item_id == "Desc_Biofuel_C"
        )));
    }

    #[test]
    fn greedy_unreachable_target_is_flagged_but_the_rest_of_the_plan_still_computes() {
        // Same contract, pinned directly against the greedy fallback —
        // it has its own copy of this validation (used whenever the LP
        // solver itself fails/times out), so it needs the same fix.
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph_greedy(
            "fac-self",
            &[target("Desc_Cable_C", 60.0), target("Desc_Biofuel_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &gd,
        )
        .expect("one unreachable target must not fail the whole greedy compute");
        assert!(
            recipe_keys(&graph).contains(&recipe_node_key("Desc_Cable_C").as_str()),
            "the still-plannable target must keep rendering: {graph:?}"
        );
        assert!(graph.warnings.iter().any(|w| matches!(
            w,
            PlanWarning::TargetUnplannable { item_id, .. } if item_id == "Desc_Biofuel_C"
        )));
    }

    #[test]
    fn supply_viability_still_steers_the_recipe_pick() {
        // Ported from the legacy derive tests: the water-using Pure
        // Iron Ingot alt only wins the pick when water is actually
        // claimable; without it the planner falls back to standard.
        let gd = GameData::from_bundled().unwrap();
        let pure_iron = gd
            .recipes()
            .iter()
            .find(|r| {
                r.is_alt
                    && r.outputs.iter().any(|o| o.item_id == "Desc_IronIngot_C")
                    && r.inputs.iter().any(|i| i.item_id == "Desc_Water_C")
            })
            .expect("dataset ships a water-using iron-ingot alt");
        let mut alts = HashSet::new();
        alts.insert(pure_iron.id.clone());

        let recipe_for_ingot = |supply: &HashMap<String, f32>| {
            // Supply-viability steering is a property of the greedy
            // fallback — the optimizer ranks by map rarity instead.
            let graph = compute_plan_graph_greedy(
                "fac-self",
                &[target("Desc_IronIngot_C", 60.0)],
                &alts,
                None,
                supply,
                &[],
                &HashMap::new(),
                &HashMap::new(),
                &gd,
            )
            .unwrap();
            graph
                .nodes
                .iter()
                .find_map(|n| match n {
                    PlanNode::Recipe { item_id, recipe_id, .. }
                        if item_id == "Desc_IronIngot_C" =>
                        Some(recipe_id.clone()),
                    _ => None,
                })
                .expect("ingot node")
        };

        let mut iron_only = HashMap::new();
        iron_only.insert("Desc_OreIron_C".to_string(), 10000.0);
        assert_ne!(recipe_for_ingot(&iron_only), pure_iron.id);

        let mut with_water = iron_only.clone();
        with_water.insert("Desc_Water_C".to_string(), 1000.0);
        assert_eq!(recipe_for_ingot(&with_water), pure_iron.id);
    }

    #[test]
    fn invalid_recipe_override_falls_back_to_auto_pick() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreIron_C".into(), 10000.0);
        let mut overrides = HashMap::new();
        overrides.insert(
            "Desc_IronIngot_C".to_string(),
            "Recipe_DefinitelyNotARecipe_C".to_string(),
        );
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_IronIngot_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[],
            &overrides,
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .expect("stale override must never wedge the plan");
        let recipe = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Recipe { recipe_id, .. } => Some(recipe_id.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(recipe, "Recipe_IngotIron_C");
    }

    #[test]
    fn unpackage_recipes_never_enter_the_graph() {
        // Regression port: Unpackage_* candidates once cycled alumina
        // chains. Empty supply forces the structural-fallback path
        // where the bug originally lived.
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_AluminumPlate_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .expect("aluminum chain must compute without cycles");
        for n in &graph.nodes {
            if let PlanNode::Recipe { recipe_id, .. } = n {
                assert!(!is_inverse_recipe(recipe_id), "{recipe_id} is an Unpackage recipe");
            }
        }
        assert!(recipe_keys(&graph).len() >= 4, "expected a multi-step chain");
    }

    #[test]
    fn multiple_sources_for_one_item_allocate_in_declared_order() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        // Cable @60 needs ~120 Wire: first source saturates its 50
        // cap, the second (uncapped) absorbs the rest because its
        // plan actually offers enough.
        let mut capacity = HashMap::new();
        capacity.insert(("fac-A".to_string(), "Desc_Wire_C".to_string()), 50.0);
        capacity.insert(("fac-B".to_string(), "Desc_Wire_C".to_string()), 100.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[
                import_spec("Desc_Wire_C", Some("fac-A"), Some(50.0)),
                import_spec("Desc_Wire_C", Some("fac-B"), None),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let allocations = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Import { item_id, allocations, unassigned_ipm, .. }
                    if item_id == "Desc_Wire_C" =>
                    Some((allocations.clone(), *unassigned_ipm)),
                _ => None,
            })
            .expect("wire import node");
        assert_eq!(allocations.0.len(), 2);
        assert_eq!(allocations.0[0].source_factory_id, "fac-A");
        assert!((allocations.0[0].resolved_ipm - 50.0).abs() < 1e-3);
        assert_eq!(allocations.0[1].source_factory_id, "fac-B");
        assert!((allocations.0[1].resolved_ipm - 70.0).abs() < 0.5);
        assert_eq!(allocations.1, 0.0, "everything covered → nothing unassigned");
        assert!(graph.warnings.is_empty(), "{:?}", graph.warnings);
    }

    #[test]
    fn recipe_nodes_arrive_leaves_first_with_no_duplicates() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreIron_C".into(), 100000.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_IronPlateReinforced_C", 10.0)],
            &unlocked(),
            None,
            &supply,
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let keys = recipe_keys(&graph);
        let mut seen = HashSet::new();
        for k in &keys {
            assert!(seen.insert(*k), "duplicate node {k}");
        }
        assert_eq!(
            keys.last().copied(),
            Some("recipe:Desc_IronPlateReinforced_C"),
            "the target sits at the end of the leaves-first order"
        );
    }

    #[test]
    fn mixed_source_splits_local_and_external_production() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 50.0);
        // Cable @60 needs 120 Wire. External factory caps at 50 and
        // really exports 50; a self row keeps the local line, which
        // builds the other 70.
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[
                import_spec("Desc_Wire_C", Some("fac-wire"), Some(50.0)),
                import_spec("Desc_Wire_C", Some("fac-self"), None),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();

        let wire_recipe = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Recipe { item_id, output_ipm, .. } if item_id == "Desc_Wire_C" =>
                    Some(*output_ipm),
                _ => None,
            })
            .expect("local wire line exists");
        assert!((wire_recipe - 70.0).abs() < 0.5, "local builds the remainder, got {wire_recipe}");

        let import = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Import { item_id, ipm, allocations, unassigned_ipm, .. }
                    if item_id == "Desc_Wire_C" =>
                    Some((*ipm, allocations.clone(), *unassigned_ipm)),
                _ => None,
            })
            .expect("import node carries the external share");
        assert!((import.0 - 50.0).abs() < 0.5);
        assert_eq!(import.1.len(), 1);
        assert!((import.1[0].resolved_ipm - 50.0).abs() < 0.5);
        assert_eq!(import.2, 0.0, "local elasticity leaves nothing unassigned");
        assert!(graph.warnings.iter().all(|w| !matches!(w, PlanWarning::ImportShort { .. })));

        // The local line pulls copper upstream — ore demand reflects
        // only the 70/min remainder (70 wire → 35 ingot → 35 ore).
        let ore = graph.raw_demand.get("Desc_OreCopper_C").copied().unwrap_or(0.0);
        assert!((ore - 35.0).abs() < 1.0, "got {ore}");

        // Consumers get a split edge from each producer.
        let to_cable: Vec<&PlanEdge> = graph
            .edges
            .iter()
            .filter(|e| e.to_node == "recipe:Desc_Cable_C" && e.item_id == "Desc_Wire_C")
            .collect();
        assert_eq!(to_cable.len(), 2, "one edge from the local line, one from the import");
    }

    #[test]
    fn a_refinement_that_runs_out_of_budget_says_so_in_the_log() {
        // A mixed import's share is a figure the designer prints, and it
        // is only settled once this loop reaches a fixed point. A run
        // that stopped on its clock instead produces the same graph,
        // saves the same way and reads exactly as confident — so the
        // only place the difference can live is the log.
        //
        // Same fixture as the budget-trip test below: the loop needs a
        // second pass and the zero budget denies it one.
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let imports = [
            import_spec("Desc_Wire_C", Some("fac-wire"), Some(50.0)),
            import_spec("Desc_Wire_C", Some("fac-self"), None),
        ];
        let plan = |budget_ms: u64| {
            compute_plan_graph(
                "fac-self",
                &[target("Desc_Cable_C", 60.0)],
                &unlocked(),
                None,
                &supply,
                &imports,
                &HashMap::new(),
                &HashMap::new(),
                &PlanComputeOptions { include_sam: false, solver_budget_ms: budget_ms },
                &gd,
            )
            .expect("the plan still computes either way")
        };

        let (_, tripped) = capture_logs(|| plan(0));
        let line = tripped
            .iter()
            .find(|l| l.contains("plan refinement did not converge"))
            .unwrap_or_else(|| panic!("no unconverged warning was raised: {tripped:?}"));
        assert!(line.starts_with("WARN"), "warn, not error — the plan renders: {line}");
        assert!(line.contains("stopped_on=\"budget\""), "names why it stopped: {line}");
        assert!(line.contains("unconverged_items=1"), "names how many were unsettled: {line}");
        assert!(line.contains("passes_run=1"), "names how far it got: {line}");
        assert!(line.contains("factory_id=\"fac-self\""), "names whose plan it was: {line}");

        // The control. Without it the assertions above hold just as
        // well on a build that warns after every solve, and a line that
        // is always there distinguishes nothing.
        let (_, settled) = capture_logs(|| plan(5_000));
        assert!(
            !settled.iter().any(|l| l.contains("plan refinement did not converge")),
            "a converged solve must stay quiet: {settled:?}"
        );
    }

    #[test]
    fn a_budget_trip_mid_refinement_imports_only_what_the_solve_itself_drew() {
        // Same mixed-source shape as the test above (Cable @60 needs 120
        // Wire, external caps at 50, a self row keeps the local line
        // elastic) with the budget forced to zero, so the refinement
        // loop stops after pass 0's solve.
        //
        // Pass 0 solves with an empty external-supply map, so its recipe
        // mix builds Wire fully local at 120/min. The loop then computes
        // the share pass 1 would have reserved outside — 50/min that no
        // solve has ever run against. What keeps that number off the
        // screen is where import nodes are sized from: `sol.imported`,
        // the solve's own import variables, and nothing else. A share
        // the loop merely projected has no route into the graph, so the
        // supply drawn can never outrun the demand solved for, on any
        // pass and at any budget.
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let options = PlanComputeOptions { include_sam: false, solver_budget_ms: 0 };
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[
                import_spec("Desc_Wire_C", Some("fac-wire"), Some(50.0)),
                import_spec("Desc_Wire_C", Some("fac-self"), None),
            ],
            &HashMap::new(),
            &HashMap::new(),
            &options,
            &gd,
        )
        .unwrap();

        let wire_local = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Recipe { item_id, output_ipm, .. } if item_id == "Desc_Wire_C" =>
                    Some(*output_ipm),
                _ => None,
            })
            .expect("local wire line exists");
        let wire_import = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Import { item_id, ipm, .. } if item_id == "Desc_Wire_C" => Some(*ipm),
                _ => None,
            })
            .unwrap_or(0.0);

        assert!(
            (wire_local + wire_import - 120.0).abs() < 0.5,
            "total wire supplied must equal the 120/min Cable actually demands, got \
             {wire_local} local + {wire_import} import = {}",
            wire_local + wire_import
        );
        // Pass 0, the only pass that ran, solved fully local. The 50/min
        // the loop projected afterwards is the number that must not
        // appear, and 0 is the only reading that proves it did not.
        assert!((wire_local - 120.0).abs() < 0.5, "got {wire_local}");
        assert_eq!(wire_import, 0.0, "no import was ever solved for; none should be assembled");
    }

    #[test]
    fn uncapped_source_with_no_real_exports_leaves_production_local() {
        // The bug Gordon hit live: picking "iron smelter" as a Wire
        // source before that factory exports anything tore the local
        // line down to 0/min. An uncapped source only reserves what
        // its plan actually offers — nothing on offer, nothing taken.
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[
                import_spec("Desc_Wire_C", Some("fac-smelter"), None),
                import_spec("Desc_Wire_C", Some("fac-self"), None),
            ],
            &HashMap::new(),
            &HashMap::new(), // fac-smelter exports nothing
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let wire_local = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Recipe { item_id, output_ipm, .. } if item_id == "Desc_Wire_C" =>
                    Some(*output_ipm),
                _ => None,
            })
            .expect("local wire line must survive");
        assert!((wire_local - 120.0).abs() < 0.5, "local builds everything, got {wire_local}");
        assert!(
            !graph.nodes.iter().any(|n| matches!(
                n,
                PlanNode::Import { item_id, .. } if item_id == "Desc_Wire_C"
            )),
            "nothing actually imported → no import node"
        );
    }

    #[test]
    fn self_row_cap_pins_the_local_share() {
        // "Build it here" with an explicit amount. The number is a bound
        // on the local recipe's runs, and the import share is capped at
        // what the plan asked the outside for, so the two together
        // settle the line on exactly what the user typed.
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 90.0);
        // Cable @60 needs 120 Wire. Local pinned at 80; fac-wire can
        // cover the other 40 out of the 90 it offers.
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[
                import_spec("Desc_Wire_C", Some("fac-wire"), None),
                import_spec("Desc_Wire_C", Some("fac-self"), Some(80.0)),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&graph, "Desc_Wire_C");
        assert!((local - 80.0).abs() < 0.5, "local pinned at 80, got {local}");
        assert!((imported - 40.0).abs() < 0.5, "the outside covers 120 - 80, got {imported}");
        assert!(
            graph.warnings.is_empty(),
            "a cap the plan can keep is not a finding: {:?}",
            graph.warnings
        );

        // The line must not drift below the cap either. An offer big
        // enough to cover everything is free to the optimizer, and
        // "build 80 here" has to survive it — otherwise the field means
        // nothing on exactly the plans where a source exists.
        let mut generous = HashMap::new();
        generous.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 500.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[
                import_spec("Desc_Wire_C", Some("fac-wire"), None),
                import_spec("Desc_Wire_C", Some("fac-self"), Some(80.0)),
            ],
            &HashMap::new(),
            &generous,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&graph, "Desc_Wire_C");
        assert!((local - 80.0).abs() < 0.5, "still pinned at 80, got {local}");
        assert!((imported - 40.0).abs() < 0.5, "only the remainder is drawn, got {imported}");
    }

    #[test]
    fn a_local_build_rate_the_plan_cannot_keep_is_reported_not_quietly_broken() {
        // Local pinned at 80 with sources covering only 30 leaves 110
        // against a need of 120, which is not a plan that runs. The line
        // takes the extra 10 and that breach is the finding — the cap is
        // priced rather than forbidden so the graph always renders.
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 30.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[
                import_spec("Desc_Wire_C", Some("fac-wire"), None),
                import_spec("Desc_Wire_C", Some("fac-self"), Some(80.0)),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&graph, "Desc_Wire_C");
        assert!((local - 90.0).abs() < 0.5, "the line covers what nobody sends, got {local}");
        assert!((imported - 30.0).abs() < 0.5, "the import node reads a delivery, got {imported}");
        assert!(
            (local + imported - 120.0).abs() < 0.5,
            "and the plan still builds its Cable: {local} + {imported}"
        );
        let breaches = local_cap_breaches(&graph, "Desc_Wire_C");
        assert_eq!(breaches.len(), 1, "one finding for the one breach: {:?}", graph.warnings);
        assert!((breaches[0].0 - 80.0).abs() < 0.5, "the cap named is the one typed, got {}", breaches[0].0);
        assert!((breaches[0].1 - 90.0).abs() < 0.5, "80 asked for, 90 built, got {}", breaches[0].1);
    }

    #[test]
    fn a_broken_cap_and_a_short_source_on_one_item_are_two_findings_and_only_two() {
        // The two halves of one item's supply can fail at once, and they
        // are separate sentences with separate fixes: the local line
        // grew past the 20/min the user typed, and the source it leant
        // on to stop growing further promised 50 while exporting 10.
        // Reporting either one alone hides half the reason the plan does
        // not run; reporting a third makes the reader hunt for a
        // problem that is not there.
        let gd = GameData::from_bundled().unwrap();
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 10.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[
                import_spec("Desc_Wire_C", Some("fac-self"), Some(20.0)),
                import_spec("Desc_Wire_C", Some("fac-wire"), Some(50.0)),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();

        let breaches = local_cap_breaches(&graph, "Desc_Wire_C");
        assert_eq!(breaches.len(), 1, "one broken cap: {:?}", graph.warnings);
        assert!((breaches[0].0 - 20.0).abs() < 0.5, "the cap typed, got {}", breaches[0].0);
        assert!(
            (breaches[0].1 - 70.0).abs() < 0.5,
            "120 needed less the 50 reserved outside, got {}",
            breaches[0].1
        );

        let short: Vec<f32> = graph
            .warnings
            .iter()
            .filter_map(|w| match w {
                PlanWarning::ImportShort { item_id, gap_ipm, .. } if item_id == "Desc_Wire_C" =>
                    Some(*gap_ipm),
                _ => None,
            })
            .collect();
        assert_eq!(short.len(), 1, "one underfed source: {:?}", graph.warnings);
        assert!((short[0] - 40.0).abs() < 0.5, "50 asked of a source offering 10, got {}", short[0]);

        // The boundary the two assertions above cannot see between them:
        // a third line, or the same gap counted twice under another
        // variant, still satisfies "one of each".
        assert_eq!(
            graph.warnings.len(),
            2,
            "the whole warning set, not just the two looked for: {:?}",
            graph.warnings
        );
    }

    #[test]
    fn a_local_build_rate_binds_with_no_external_source_at_all() {
        // The field is reachable with a source row beside it and stays
        // in the plan after that row is deleted. Honouring it by
        // conjuring the remainder invents an import node with no source
        // and no control to remove it; ignoring it makes the number the
        // user typed disappear silently. Neither: the line covers the
        // demand and the plan says the cap could not be kept.
        let gd = GameData::from_bundled().unwrap();
        let alone = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[import_spec("Desc_Wire_C", Some("fac-self"), Some(20.0))],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&alone, "Desc_Wire_C");
        assert!((local - 120.0).abs() < 0.5, "the line covers the demand, got {local}");
        assert_eq!(imported, 0.0, "nothing is sourced, so nothing is imported");
        assert!(
            !alone
                .nodes
                .iter()
                .any(|n| matches!(n, PlanNode::Import { item_id, .. } if item_id == "Desc_Wire_C")),
            "no import node with nothing behind it"
        );
        let breaches = local_cap_breaches(&alone, "Desc_Wire_C");
        assert_eq!(breaches.len(), 1, "the cap is 100 short of the demand: {:?}", alone.warnings);
        assert!((breaches[0].0 - 20.0).abs() < 0.5, "the cap named is the one typed, got {}", breaches[0].0);
        assert!((breaches[0].1 - 120.0).abs() < 0.5, "20 asked for, 120 built, got {}", breaches[0].1);

        // The control: add a source that can carry the rest and the same
        // cap binds exactly, with nothing to report.
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 100.0);
        let sourced = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[
                import_spec("Desc_Wire_C", Some("fac-self"), Some(20.0)),
                import_spec("Desc_Wire_C", Some("fac-wire"), None),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&sourced, "Desc_Wire_C");
        assert!((local - 20.0).abs() < 0.5, "the cap binds the local line, got {local}");
        assert!((imported - 100.0).abs() < 0.5, "the source covers the rest, got {imported}");
        assert!(sourced.warnings.is_empty(), "{:?}", sourced.warnings);
    }

    #[test]
    fn secondary_output_target_keeps_its_identity() {
        // Polymer Resin (no alts) only comes out of refineries as a
        // secondary output — the node must still present as the Resin
        // product, not as "Fuel".
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_PolymerResin_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let resin = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Recipe { item_id, is_target, target_ipm, .. }
                    if item_id == "Desc_PolymerResin_C" =>
                    Some((*is_target, *target_ipm)),
                _ => None,
            })
            .expect("resin keeps its identity as a node");
        assert!(resin.0, "resin node carries the Product badge");
        assert_eq!(resin.1, Some(60.0));
    }

    #[test]
    fn byproduct_feeds_are_flagged_as_reuse_edges() {
        // Aluminum Ingot consumes the alumina refinery's silica
        // byproduct — that edge is a reuse line; the primary flows
        // (alumina → scrap, scrap → ingot) are not.
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_AluminumIngot_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let reuse: Vec<&PlanEdge> = graph.edges.iter().filter(|e| e.is_reuse).collect();
        assert!(
            reuse.iter().any(|e| e.item_id == "Desc_Silica_C"),
            "silica byproduct feed must be a reuse edge: {:?}",
            reuse.iter().map(|e| &e.id).collect::<Vec<_>>()
        );
        assert!(
            graph
                .edges
                .iter()
                .filter(|e| e.item_id == "Desc_AluminumScrap_C")
                .all(|e| !e.is_reuse),
            "primary scrap flow must not be flagged"
        );
    }

    #[test]
    fn removing_the_self_row_is_a_full_cut() {
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[import_spec("Desc_Wire_C", Some("fac-wire"), None)],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        assert!(
            !recipe_keys(&graph).contains(&"recipe:Desc_Wire_C"),
            "no self row → no local line"
        );
    }

    #[test]
    fn empty_targets_compute_an_empty_graph() {
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        assert!(graph.nodes.is_empty() && graph.edges.is_empty() && graph.warnings.is_empty());
    }

    #[test]
    fn cable_graph_has_recipe_raw_nodes_and_connected_edges() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 1000.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();

        // Copper Ore → Copper Ingot → Wire → Cable.
        let keys = recipe_keys(&graph);
        assert!(keys.contains(&"recipe:Desc_Cable_C"));
        assert!(keys.contains(&"recipe:Desc_Wire_C"));
        assert!(
            graph.nodes.iter().any(|n| matches!(
                n,
                PlanNode::Raw { item_id, .. } if item_id == "Desc_OreCopper_C"
            )),
            "copper ore raw node expected"
        );
        // Every edge endpoint resolves to a real node.
        let node_keys: HashSet<&str> = graph.nodes.iter().map(|n| n.node_key()).collect();
        for e in &graph.edges {
            assert!(node_keys.contains(e.from_node.as_str()), "dangling from {}", e.from_node);
            assert!(node_keys.contains(e.to_node.as_str()), "dangling to {}", e.to_node);
        }
        // Cable node is flagged as the target at 60/min.
        let cable = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Recipe { item_id, is_target, target_ipm, output_ipm, .. }
                    if item_id == "Desc_Cable_C" =>
                    Some((*is_target, *target_ipm, *output_ipm)),
                _ => None,
            })
            .expect("cable recipe node");
        assert!(cable.0);
        assert_eq!(cable.1, Some(60.0));
        assert!((cable.2 - 60.0).abs() < 0.05);
        assert!(graph.warnings.is_empty(), "supply covers demand: {:?}", graph.warnings);
    }

    #[test]
    fn multi_target_chains_fold_shared_subtrees() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        // Cable consumes Wire; Wire is also its own target. One Wire
        // node sized for both demands.
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0), target("Desc_Wire_C", 30.0)],
            &unlocked(),
            None,
            &supply,
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let wire_nodes: Vec<_> = graph
            .nodes
            .iter()
            .filter_map(|n| match n {
                PlanNode::Recipe { item_id, output_ipm, is_target, target_ipm, .. }
                    if item_id == "Desc_Wire_C" =>
                    Some((*output_ipm, *is_target, *target_ipm)),
                _ => None,
            })
            .collect();
        assert_eq!(wire_nodes.len(), 1, "wire must fold onto one node");
        let (output_ipm, is_target, target_ipm) = wire_nodes[0];
        // Standard Cable needs 120 Wire for 60 Cable + 30 target Wire.
        assert!(output_ipm > 120.0, "wire output must cover cable demand plus its own target, got {output_ipm}");
        assert!(is_target);
        assert_eq!(target_ipm, Some(30.0));
    }

    #[test]
    fn unsourced_cut_removes_subtree_and_warns_import_unsourced() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        // Cut Copper Ingot with NO source factory — the whole smelting
        // subtree (and its ore demand) must vanish, replaced by an
        // import node carrying the unassigned demand.
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[import_spec("Desc_CopperIngot_C", None, None)],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        assert!(
            !recipe_keys(&graph).contains(&"recipe:Desc_CopperIngot_C"),
            "cut item must not have a recipe node"
        );
        assert!(
            graph.raw_demand.is_empty(),
            "ore demand belongs to the supplying factory now: {:?}",
            graph.raw_demand
        );
        let import = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Import { item_id, ipm, allocations, unassigned_ipm, .. }
                    if item_id == "Desc_CopperIngot_C" =>
                    Some((*ipm, allocations.len(), *unassigned_ipm)),
                _ => None,
            })
            .expect("import node for the cut item");
        assert!(import.0 > 0.0);
        assert_eq!(import.1, 0, "no sources → no allocations");
        assert!((import.2 - import.0).abs() < 1e-3, "all demand unassigned");
        assert!(
            graph.warnings.iter().any(|w| matches!(
                w,
                PlanWarning::ImportUnsourced { item_id, .. } if item_id == "Desc_CopperIngot_C"
            )),
            "unsourced import must warn (not error): {:?}",
            graph.warnings
        );
        // One gap earns one line. `warn_import_gaps` folds the
        // unassigned remainder into `ImportShort` only when the item
        // HAS sources, and this item has none — so a second line here
        // would be the same demand counted twice, the second telling
        // the user to raise a cap that does not exist. The assertion
        // above is this one's positive control: the unsourced arm
        // provably ran.
        assert!(
            !graph.warnings.iter().any(|w| matches!(
                w,
                PlanWarning::ImportShort { item_id, .. } if item_id == "Desc_CopperIngot_C"
            )),
            "an unsourced gap is not also a source shortfall: {:?}",
            graph.warnings
        );
    }

    #[test]
    fn an_unsourced_spec_beside_a_short_source_is_one_line_each() {
        let gd = GameData::from_bundled().unwrap();
        // Wire is fully cut — no self row — with two source rows: one
        // naming a factory that caps at 50 while really exporting 10,
        // and one naming nobody. Both gaps are real and they need
        // different fixes: pick a source for the 70 nothing covers,
        // raise the producer for the 40 its cap outruns. Two lines,
        // and the 40 must not be swept into the 70.
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 10.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[
                import_spec("Desc_Wire_C", Some("fac-wire"), Some(50.0)),
                import_spec("Desc_Wire_C", None, None),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();

        let unsourced: Vec<f32> = graph
            .warnings
            .iter()
            .filter_map(|w| match w {
                PlanWarning::ImportUnsourced { item_id, ipm, .. } if item_id == "Desc_Wire_C" =>
                    Some(*ipm),
                _ => None,
            })
            .collect();
        let short: Vec<f32> = graph
            .warnings
            .iter()
            .filter_map(|w| match w {
                PlanWarning::ImportShort { item_id, gap_ipm, .. } if item_id == "Desc_Wire_C" =>
                    Some(*gap_ipm),
                _ => None,
            })
            .collect();
        assert_eq!(unsourced.len(), 1, "exactly one unsourced line: {:?}", graph.warnings);
        assert_eq!(short.len(), 1, "exactly one shortfall line: {:?}", graph.warnings);
        assert!((unsourced[0] - 70.0).abs() < 0.5, "120 needed, 50 allocated, got {}", unsourced[0]);
        assert!((short[0] - 40.0).abs() < 0.5, "50 asked of a source offering 10, got {}", short[0]);
        // The set's boundary, not just its members: nothing else is
        // reported for this item, so folding one gap into the other
        // cannot hide inside a longer list.
        assert_eq!(
            graph.warnings.len(),
            2,
            "two gaps, two lines, nothing else: {:?}",
            graph.warnings
        );
    }

    #[test]
    fn sourced_cut_allocates_and_caps_warn_import_short() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 50.0);
        // Cable @60 needs 120 Wire/min on the standard chain. Source A
        // caps at 50 → 70 short, sourced-only → ImportShort.
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[import_spec("Desc_Wire_C", Some("fac-wire"), Some(50.0))],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let import = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Import { item_id, allocations, unassigned_ipm, .. }
                    if item_id == "Desc_Wire_C" =>
                    Some((allocations.clone(), *unassigned_ipm)),
                _ => None,
            })
            .expect("wire import node");
        assert_eq!(import.0.len(), 1);
        assert_eq!(import.0[0].source_factory_id, "fac-wire");
        assert!((import.0[0].resolved_ipm - 50.0).abs() < 1e-3);
        assert!((import.1 - 70.0).abs() < 0.1, "gap should be ~70, got {}", import.1);
        let gaps: Vec<f32> = graph
            .warnings
            .iter()
            .filter_map(|w| match w {
                PlanWarning::ImportShort { gap_ipm, .. } => Some(*gap_ipm),
                _ => None,
            })
            .collect();
        assert_eq!(gaps.len(), 1, "one gap, not one per way of measuring it: {gaps:?}");
        assert!((gaps[0] - 70.0).abs() < 0.1, "got {}", gaps[0]);
    }

    #[test]
    fn a_gap_too_small_to_print_is_not_reported_as_a_gap() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreCopper_C".into(), 100000.0);
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 119.99);
        // Cable @60 needs 120 Wire/min; the source caps a hundredth
        // short of that. A successful raise lands on numbers like this,
        // and "needs 0.0/min more · Raise target" on a plan that
        // balances is a warning about nothing.
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[import_spec("Desc_Wire_C", Some("fac-wire"), Some(119.99))],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let unassigned = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Import { item_id, unassigned_ipm, .. } if item_id == "Desc_Wire_C" => {
                    Some(*unassigned_ipm)
                }
                _ => None,
            })
            .expect("wire import node");
        assert_eq!(unassigned, 0.0, "a hundredth of an item per minute isn't a shortfall");
        assert!(
            !graph
                .warnings
                .iter()
                .any(|w| matches!(w, PlanWarning::ImportShort { .. })),
            "got {:?}",
            graph.warnings
        );
    }

    #[test]
    fn raw_gap_warns_but_still_computes() {
        let gd = GameData::from_bundled().unwrap();
        // Zero supply — legacy path would error Insufficient; the plan
        // graph computes anyway and warns (warn, don't block).
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_IronIngot_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        assert!(!graph.nodes.is_empty());
        assert!(graph.warnings.iter().any(|w| matches!(
            w,
            PlanWarning::RawShort { item_id, claimed_ipm, .. }
                if item_id == "Desc_OreIron_C" && *claimed_ipm == 0.0
        )));
    }

    #[test]
    fn recipe_override_changes_node_and_keeps_item_based_key() {
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        supply.insert("Desc_OreIron_C".into(), 100000.0);

        let auto = compute_plan_graph(
            "fac-self",
            &[target("Desc_IronIngot_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();

        let pure_iron = gd
            .recipes()
            .iter()
            .find(|r| {
                r.is_alt
                    && r.outputs.iter().any(|o| o.item_id == "Desc_IronIngot_C")
                    && r.inputs.iter().any(|i| i.item_id == "Desc_Water_C")
            })
            .expect("water-using iron ingot alt");
        let mut alts = HashSet::new();
        alts.insert(pure_iron.id.clone());
        let mut overrides = HashMap::new();
        overrides.insert("Desc_IronIngot_C".to_string(), pure_iron.id.clone());
        let swapped = compute_plan_graph(
            "fac-self",
            &[target("Desc_IronIngot_C", 60.0)],
            &alts,
            None,
            &supply,
            &[],
            &overrides,
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();

        let recipe_of = |g: &PlanGraph| {
            g.nodes
                .iter()
                .find_map(|n| match n {
                    PlanNode::Recipe { node_key, item_id, recipe_id, .. }
                        if item_id == "Desc_IronIngot_C" =>
                        Some((node_key.clone(), recipe_id.clone())),
                    _ => None,
                })
                .expect("iron ingot node")
        };
        let (auto_key, auto_recipe) = recipe_of(&auto);
        let (swapped_key, swapped_recipe) = recipe_of(&swapped);
        assert_ne!(auto_recipe, swapped_recipe, "override must change the recipe");
        assert_eq!(swapped_recipe, pure_iron.id);
        assert_eq!(
            auto_key, swapped_key,
            "node key is item-based — a recipe swap keeps the layout position"
        );
        // Knock-on: the alt pulls water into the raw demand.
        assert!(swapped.raw_demand.contains_key("Desc_Water_C"));
    }

    #[test]
    fn byproduct_outputs_get_sink_nodes_and_edges() {
        let gd = GameData::from_bundled().unwrap();
        // Plastic via the standard recipe emits Heavy Oil Residue as a
        // byproduct — the graph shows it as an explicit sink node.
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Plastic_C", 60.0)],
            &unlocked(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let byproducts: Vec<_> = graph
            .nodes
            .iter()
            .filter(|n| matches!(n, PlanNode::Byproduct { .. }))
            .collect();
        assert!(
            !byproducts.is_empty(),
            "plastic chain should surface at least one byproduct sink"
        );
        // Each byproduct node has at least one incoming edge from a recipe.
        for bp in byproducts {
            let key = bp.node_key();
            assert!(
                graph.edges.iter().any(|e| e.to_node == key),
                "byproduct {key} must be wired from its producer"
            );
        }
    }

    #[test]
    fn a_solve_that_completed_is_kept_however_long_it_took() {
        // The budget used to be checked *after* `problem.solve()`
        // returned, so a slow success was thrown away and handed to the
        // greedy chain — which can't break a recycling loop and errors
        // outright. `started.elapsed()` is load-dependent by
        // construction, so the same plan solved or failed depending on
        // what else the machine was doing. A budget of zero is the
        // extreme of that: every solve overruns it, and every solve must
        // still come back.
        let gd = GameData::from_bundled().unwrap();
        let options = PlanComputeOptions { include_sam: false, solver_budget_ms: 0 };
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &HashSet::new(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &options,
            &gd,
        )
        .unwrap();
        assert!(
            !graph
                .warnings
                .iter()
                .any(|w| matches!(w, PlanWarning::OptimizerFellBack { .. })),
            "the optimizer solved this; the budget must not discard it: {:?}",
            graph.warnings
        );
        assert!(!recipe_keys(&graph).is_empty());
    }

    #[test]
    fn free_output_is_production_minus_what_the_factory_eats_itself() {
        // A Screws bank making 519/min with the Rotor and Reinforced
        // Plate lines eating nearly all of it prefilled an export at
        // 519, declaring a rate the factory can't honour. Iron Plate is
        // the same shape in miniature: it's a target in its own right
        // *and* an ingredient for Reinforced Iron Plate.
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[
                target("Desc_IronPlateReinforced_C", 5.0),
                target("Desc_IronPlate_C", 20.0),
            ],
            &HashSet::new(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let plate = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Recipe { item_id, output_ipm, free_output_ipm, .. }
                    if item_id == "Desc_IronPlate_C" =>
                {
                    Some((*output_ipm, *free_output_ipm))
                }
                _ => None,
            })
            .expect("iron plate step");
        assert!(
            plate.0 > 20.0 + REPORTABLE_IPM,
            "the plate line also feeds the reinforced line: {}",
            plate.0
        );
        assert!(
            (plate.1 - 20.0).abs() < 0.5,
            "only the target's own rate is free to export, got {} of {}",
            plate.1,
            plate.0
        );
    }

    #[test]
    fn a_step_nobody_else_draws_from_has_all_of_its_output_free() {
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_IronPlate_C", 20.0)],
            &HashSet::new(),
            None,
            &HashMap::new(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        for node in &graph.nodes {
            let PlanNode::Recipe { item_id, output_ipm, free_output_ipm, .. } = node else {
                continue;
            };
            if item_id != "Desc_IronPlate_C" {
                continue;
            }
            assert!(
                (output_ipm - free_output_ipm).abs() < 0.5,
                "nothing consumes the plate here: {output_ipm} produced, {free_output_ipm} free"
            );
        }
    }

    #[test]
    fn a_declared_import_cap_reaches_the_optimizer_as_a_bound() {
        // The end-to-end half of the solver's cap test: the number the
        // user typed into the source row has to arrive at the LP, not
        // stop at the warning that reports the gap.
        let gd = GameData::from_bundled().unwrap();
        let mut alts = HashSet::new();
        alts.insert("Recipe_Alternate_Cable_2_C".to_string());
        let imports = [import_spec("Desc_Wire_C", Some("fac-wire"), Some(10.0))];
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 10.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &alts,
            None,
            &HashMap::new(),
            &imports,
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let wire = graph.nodes.iter().find_map(|n| match n {
            PlanNode::Import { item_id, ipm, .. } if item_id == "Desc_Wire_C" => Some(*ipm),
            _ => None,
        });
        assert!(
            wire.map(|ipm| ipm <= 10.0 + 1e-3).unwrap_or(true),
            "the plan drew {wire:?} against a declared cap of 10"
        );
    }

    #[test]
    fn an_uncapped_import_stays_unbounded_so_a_future_source_is_plannable() {
        // Planning the endgame backwards means sourcing from a factory
        // that doesn't exist yet. An absent cap has to keep meaning
        // "however much it takes" — bounding it on the source's current
        // (zero) export capacity would rewrite the plan around avoiding
        // the item the user just said they wanted.
        let gd = GameData::from_bundled().unwrap();
        let imports = [import_spec("Desc_Wire_C", None, None)];
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &HashSet::new(),
            None,
            &HashMap::new(),
            &imports,
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let wire = graph
            .nodes
            .iter()
            .find_map(|n| match n {
                PlanNode::Import { item_id, ipm, .. } if item_id == "Desc_Wire_C" => Some(*ipm),
                _ => None,
            })
            .expect("wire import node");
        assert!((wire - 120.0).abs() < 0.5, "the whole draw comes from the import: {wire}");
    }

    /// A factory with enough ore claimed that nothing in these tests
    /// warns about raw supply — the mixed-import findings are what they
    /// are looking at.
    fn ore_claimed() -> HashMap<String, f32> {
        let mut supply = HashMap::new();
        for raw in ["Desc_OreIron_C", "Desc_OreCopper_C", "Desc_Coal_C", "Desc_Stone_C"] {
            supply.insert(raw.to_string(), 100_000.0);
        }
        supply
    }

    /// Rotor node output, import node ipm, and whether anything is
    /// being sunk — the three figures the "import instead" offer moves.
    fn mixed_item_supply(graph: &PlanGraph, item_id: &str) -> (f32, f32, f32) {
        let local = graph
            .nodes
            .iter()
            .filter_map(|n| match n {
                PlanNode::Recipe { item_id: i, output_ipm, .. } if i == item_id => Some(*output_ipm),
                _ => None,
            })
            .sum();
        let imported = graph
            .nodes
            .iter()
            .filter_map(|n| match n {
                PlanNode::Import { item_id: i, ipm, .. } if i == item_id => Some(*ipm),
                _ => None,
            })
            .sum();
        let sunk = graph
            .nodes
            .iter()
            .filter_map(|n| match n {
                PlanNode::Byproduct { item_id: i, surplus_ipm, .. } if i == item_id => {
                    Some(*surplus_ipm)
                }
                _ => None,
            })
            .sum();
        (local, imported, sunk)
    }

    /// A Motor plant that also builds its own Rotors, taking a producer
    /// up on an offer of `offered`/min. Motor @2.5 draws 5/min of Rotor.
    fn motor_plant_importing_rotor(offered: f32, gd: &GameData) -> PlanGraph {
        let mut capacity = HashMap::new();
        capacity.insert(("fac-iron".to_string(), "Desc_Rotor_C".to_string()), offered);
        compute_plan_graph(
            "fac-motor",
            &[target("Desc_Motor_C", 2.5)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[
                import_spec("Desc_Rotor_C", Some("fac-motor"), None),
                import_spec("Desc_Rotor_C", Some("fac-iron"), None),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            gd,
        )
        .expect("a Motor plant plans")
    }

    #[test]
    fn an_offer_short_of_local_demand_shrinks_the_local_line_to_match() {
        // Taking a 4/min offer against 5/min of demand has to leave the
        // local line building the 1/min remainder. Supply landing on top
        // of an unchanged local line is 6.7 against 5 and a sink for the
        // difference — the plan paying for a surplus its own suggestion
        // created.
        let gd = GameData::from_bundled().unwrap();
        let graph = motor_plant_importing_rotor(4.0, &gd);

        let (local, imported, sunk) = mixed_item_supply(&graph, "Desc_Rotor_C");
        assert!((local - 1.0).abs() < 0.05, "local builds the remainder, got {local}");
        assert!((imported - 4.0).abs() < 0.05, "the offer is taken in full, got {imported}");
        assert!((local + imported - 5.0).abs() < 0.05, "supply must equal demand");
        assert_eq!(sunk, 0.0, "nothing to sink when supply matches demand");
        assert!(
            graph.warnings.is_empty(),
            "a plan that balances has nothing to report: {:?}",
            graph.warnings
        );
    }

    #[test]
    fn an_offer_that_covers_the_demand_replaces_the_local_line() {
        // The other half of the same rule, and the case that hid the
        // bug: where the producer spares everything, the optimizer drops
        // the local line on cost alone. The import node still has to
        // read the 5/min drawn, never the 20/min offered.
        let gd = GameData::from_bundled().unwrap();
        let graph = motor_plant_importing_rotor(20.0, &gd);

        let (local, imported, sunk) = mixed_item_supply(&graph, "Desc_Rotor_C");
        assert_eq!(local, 0.0, "nothing left for the local line to build, got {local}");
        assert!((imported - 5.0).abs() < 0.05, "the node reads the draw, not the offer: {imported}");
        assert_eq!(sunk, 0.0, "an offer nobody draws on is headroom, not surplus");
        assert!(
            !recipe_keys(&graph).contains(&"recipe:Desc_Rotor_C"),
            "a fully imported step keeps no machines"
        );
        assert!(graph.warnings.is_empty(), "{:?}", graph.warnings);
    }

    #[test]
    fn an_import_on_a_target_item_supplies_part_of_its_rate() {
        // A target's own node offers "import instead" like any other
        // step, and taking it has to mean something: the factory still
        // delivers its 60/min, with 20 of it arriving from the source
        // and 40 built here. What must never happen is the target losing
        // its local line altogether — that would delete the plan the
        // user is looking at.
        let gd = GameData::from_bundled().unwrap();
        let mut capacity = HashMap::new();
        capacity.insert(("fac-other".to_string(), "Desc_Cable_C".to_string()), 20.0);
        let graph = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[import_spec("Desc_Cable_C", Some("fac-other"), None)],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, sunk) = mixed_item_supply(&graph, "Desc_Cable_C");
        assert!((local - 40.0).abs() < 0.5, "the local line builds the remainder, got {local}");
        assert!((imported - 20.0).abs() < 0.5, "the source covers its share, got {imported}");
        assert_eq!(sunk, 0.0);
        assert!(
            recipe_keys(&graph).contains(&"recipe:Desc_Cable_C"),
            "the target keeps its local line"
        );
        assert!(graph.warnings.is_empty(), "{:?}", graph.warnings);
    }

    #[test]
    fn a_source_cap_past_the_producers_spare_is_reported_short() {
        // Raising a cap is how you move production to the right factory,
        // and the number typed in still steers the solve. What it cannot
        // do is stand in for an export the producer never opened: the
        // link that saves would draw 30/min against 10/min of cover, and
        // the plan screen has to say so without waiting for Validate.
        let gd = GameData::from_bundled().unwrap();
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 10.0);
        let imports = |cap: f32| {
            [
                import_spec("Desc_Wire_C", Some("fac-self"), None),
                import_spec("Desc_Wire_C", Some("fac-wire"), Some(cap)),
            ]
        };
        let over = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &imports(30.0),
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let gaps: Vec<f32> = over
            .warnings
            .iter()
            .filter_map(|w| match w {
                PlanWarning::ImportShort { item_id, gap_ipm, .. } if item_id == "Desc_Wire_C" => {
                    Some(*gap_ipm)
                }
                _ => None,
            })
            .collect();
        assert_eq!(gaps.len(), 1, "one finding for the one underfed link: {:?}", over.warnings);
        assert!((gaps[0] - 20.0).abs() < 0.1, "30 drawn against 10 offered, got {}", gaps[0]);

        // The control: a cap the producer can actually cover is not a
        // finding, however far under the demand it sits.
        let within = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &imports(10.0),
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        assert!(within.warnings.is_empty(), "{:?}", within.warnings);
    }

    #[test]
    fn a_target_that_cannot_be_planned_is_not_also_told_its_export_is_too_big() {
        // "Iron Ore can't be planned" and "Iron Ore promises more than
        // it makes" describe the same missing plan, and the second is
        // advice on a rate the user cannot raise, because there are no
        // machines behind it to raise. A plannable target beside it
        // carries the same over-export, and that one must still be
        // reported — otherwise this test would pass on a build that
        // dropped the whole warning.
        let gd = GameData::from_bundled().unwrap();
        let graph = compute_plan_graph(
            "fac-self",
            &[
                PlanTargetSpec {
                    item_id: "Desc_OreIron_C".into(),
                    ipm: 60.0,
                    export_ipm: Some(200.0),
                },
                PlanTargetSpec {
                    item_id: "Desc_Cable_C".into(),
                    ipm: 60.0,
                    export_ipm: Some(200.0),
                },
            ],
            &unlocked(),
            None,
            &ore_claimed(),
            &[],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();

        let over: Vec<&str> = graph
            .warnings
            .iter()
            .filter_map(|w| match w {
                PlanWarning::ExportOverTarget { item_id, .. } => Some(item_id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            over,
            vec!["Desc_Cable_C"],
            "the whole set, so the ore cannot slip in beside the cable: {:?}",
            graph.warnings
        );
        assert!(
            graph.warnings.iter().any(|w| matches!(
                w,
                PlanWarning::TargetUnplannable { item_id, .. } if item_id == "Desc_OreIron_C"
            )),
            "and the ore is still reported, as the one thing it is: {:?}",
            graph.warnings
        );
    }

    #[test]
    fn a_target_offering_more_export_than_its_rate_says_so() {
        // A target's rate is the whole of what leaves the factory,
        // export slice included, so a slice above it is a wish: the
        // machines are sized for the rate and the links other factories
        // draw come up short.
        let gd = GameData::from_bundled().unwrap();
        let plan_with_export = |export: f32| {
            compute_plan_graph(
                "fac-self",
                &[PlanTargetSpec {
                    item_id: "Desc_Cable_C".into(),
                    ipm: 10.0,
                    export_ipm: Some(export),
                }],
                &unlocked(),
                None,
                &ore_claimed(),
                &[],
                &HashMap::new(),
                &HashMap::new(),
                &PlanComputeOptions::default(),
                &gd,
            )
            .unwrap()
        };

        let over = plan_with_export(30.0);
        let findings: Vec<&PlanWarning> = over
            .warnings
            .iter()
            .filter(|w| matches!(w, PlanWarning::ExportOverTarget { .. }))
            .collect();
        assert_eq!(findings.len(), 1, "one finding per target: {:?}", over.warnings);
        let PlanWarning::ExportOverTarget { item_id, export_ipm, produced_ipm, .. } = findings[0]
        else {
            unreachable!("filtered on the variant");
        };
        assert_eq!(item_id, "Desc_Cable_C");
        assert!((export_ipm - 30.0).abs() < 1e-3, "got {export_ipm}");
        assert!((produced_ipm - 10.0).abs() < 1e-3, "got {produced_ipm}");

        // The control: a slice the rate covers is the ordinary case and
        // must stay silent.
        let within = plan_with_export(10.0);
        assert!(
            !within
                .warnings
                .iter()
                .any(|w| matches!(w, PlanWarning::ExportOverTarget { .. })),
            "{:?}",
            within.warnings
        );
    }

    #[test]
    fn the_greedy_fallback_splits_a_sourced_target_the_same_way() {
        // The fallback carries its own copy of the import bookkeeping
        // and runs whenever the LP fails, so a source row has to mean
        // the same thing on both paths — a plan that changes shape
        // because the solver timed out is worse than either answer.
        let gd = GameData::from_bundled().unwrap();
        let mut capacity = HashMap::new();
        capacity.insert(("fac-other".to_string(), "Desc_Cable_C".to_string()), 20.0);
        let graph = compute_plan_graph_greedy(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[import_spec("Desc_Cable_C", Some("fac-other"), None)],
            &HashMap::new(),
            &capacity,
            &gd,
        )
        .expect("the greedy chain plans a sourced target");
        let (local, imported, sunk) = mixed_item_supply(&graph, "Desc_Cable_C");
        assert!((local - 40.0).abs() < 0.5, "the local line builds the remainder, got {local}");
        assert!((imported - 20.0).abs() < 0.5, "the source covers its share, got {imported}");
        assert_eq!(sunk, 0.0);

        // And the same answer on a local build rate nothing else can
        // cover: the line grows past the cap, no import node is invented
        // to justify it, and the breach is the finding — the same
        // figures the optimizer path reports.
        let alone = compute_plan_graph_greedy(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[import_spec("Desc_Wire_C", Some("fac-self"), Some(20.0))],
            &HashMap::new(),
            &HashMap::new(),
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&alone, "Desc_Wire_C");
        assert!((local - 120.0).abs() < 0.5, "the local line covers it all, got {local}");
        assert_eq!(imported, 0.0, "no source, so no import node");
        let breaches = local_cap_breaches(&alone, "Desc_Wire_C");
        assert_eq!(breaches.len(), 1, "{:?}", alone.warnings);
        assert!((breaches[0].0 - 20.0).abs() < 0.5, "the cap named is the one typed, got {}", breaches[0].0);
        assert!((breaches[0].1 - 120.0).abs() < 0.5, "20 asked for, 120 built, got {}", breaches[0].1);

        // The control: a source that can carry the rest, and the cap
        // binds exactly here too.
        let mut wire_capacity = HashMap::new();
        wire_capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 100.0);
        let sourced = compute_plan_graph_greedy(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[
                import_spec("Desc_Wire_C", Some("fac-self"), Some(20.0)),
                import_spec("Desc_Wire_C", Some("fac-wire"), None),
            ],
            &HashMap::new(),
            &wire_capacity,
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&sourced, "Desc_Wire_C");
        assert!((local - 20.0).abs() < 0.5, "the cap binds the local line, got {local}");
        assert!((imported - 100.0).abs() < 0.5, "the source covers the rest, got {imported}");
        assert!(sourced.warnings.is_empty(), "{:?}", sourced.warnings);
    }

    #[test]
    fn an_item_is_never_short_and_sinking_at_the_same_time() {
        // Capping a source below the demand is how you hand part of a
        // step back to the local line, and both halves have to move
        // together: 2.3 imported, 2.7 built here, 5 in total. Supply
        // that ignores the local line reports the item short of demand
        // and sinks a surplus of it in the same breath, for the same
        // 1.7/min.
        let gd = GameData::from_bundled().unwrap();
        let mut capacity = HashMap::new();
        capacity.insert(("fac-iron".to_string(), "Desc_Rotor_C".to_string()), 4.0);
        let graph = compute_plan_graph(
            "fac-motor",
            &[target("Desc_Motor_C", 2.5)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[
                import_spec("Desc_Rotor_C", Some("fac-motor"), None),
                import_spec("Desc_Rotor_C", Some("fac-iron"), Some(2.3)),
            ],
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, sunk) = mixed_item_supply(&graph, "Desc_Rotor_C");
        assert!((imported - 2.3).abs() < 0.05, "the cap is honoured, got {imported}");
        assert!((local - 2.7).abs() < 0.05, "the local line takes the rest, got {local}");
        assert_eq!(sunk, 0.0, "nothing is spare when supply matches demand");
        assert!(graph.warnings.is_empty(), "nothing is short either: {:?}", graph.warnings);
    }

    #[test]
    fn a_local_build_rate_is_not_lost_when_the_refinement_budget_trips() {
        // Pass 0 always solves with an empty external-supply map, so a
        // rule carried only by that map has no say on the first solve —
        // and on a plan big enough to spend its budget, the first solve
        // is the one rendered. That is a local build rate that does
        // nothing, on exactly the plans big enough to need one.
        //
        // A bound the solve carries holds on every pass. It cannot
        // conjure the other 100/min out of a source pass 0 has not
        // reserved yet, so the line still covers the demand — but the
        // number the user typed reaches the screen as a finding instead
        // of vanishing.
        let gd = GameData::from_bundled().unwrap();
        let mut capacity = HashMap::new();
        capacity.insert(("fac-wire".to_string(), "Desc_Wire_C".to_string()), 100.0);
        let imports = [
            import_spec("Desc_Wire_C", Some("fac-self"), Some(20.0)),
            import_spec("Desc_Wire_C", Some("fac-wire"), None),
        ];
        let tripped = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &imports,
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions { include_sam: false, solver_budget_ms: 0 },
            &gd,
        )
        .unwrap();
        let breaches = local_cap_breaches(&tripped, "Desc_Wire_C");
        assert_eq!(breaches.len(), 1, "the cap it could not keep is reported: {:?}", tripped.warnings);
        assert!((breaches[0].0 - 20.0).abs() < 0.5, "the cap named is the one typed, got {}", breaches[0].0);
        assert!((breaches[0].1 - 120.0).abs() < 0.5, "20 asked for, 120 built, got {}", breaches[0].1);

        // The control: the same plan with a budget to converge in keeps
        // the cap outright and reports nothing, so the assertion above
        // is reading the budget trip and not the cap itself.
        let converged = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &imports,
            &HashMap::new(),
            &capacity,
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let (local, imported, _) = mixed_item_supply(&converged, "Desc_Wire_C");
        assert!((local - 20.0).abs() < 0.5, "the cap binds, got {local}");
        assert!((imported - 100.0).abs() < 0.5, "got {imported}");
        assert!(converged.warnings.is_empty(), "{:?}", converged.warnings);
    }

    #[test]
    fn a_local_build_rate_bounds_the_lines_that_make_the_item_not_what_falls_out_of_others() {
        // The bound is computed over a filtered set — the recipes whose
        // PRIMARY output is the capped item — and nothing else pins that
        // filter's boundary. Silica is the pair that tests it: its own
        // recipe makes it, and the Alumina Solution recipe drops it out
        // as a byproduct on the way to aluminium.
        //
        // Counting the byproduct would steer the mix away from Alumina
        // Solution because of something that merely falls out of it,
        // which is not what "build 20 Silica here" says.
        let gd = GameData::from_bundled().unwrap();
        let mut supply = HashMap::new();
        for raw in ["Desc_OreBauxite_C", "Desc_Coal_C", "Desc_Water_C", "Desc_RawQuartz_C"] {
            supply.insert(raw.to_string(), 100_000.0);
        }
        let silica_gaps = |graph: &PlanGraph| -> Vec<f32> {
            graph
                .warnings
                .iter()
                .filter_map(|w| match w {
                    PlanWarning::ImportShort { item_id, gap_ipm, .. }
                        if item_id == "Desc_Silica_C" =>
                    {
                        Some(*gap_ipm)
                    }
                    _ => None,
                })
                .collect()
        };

        // Silica capped at zero, and the only Silica in the plan is what
        // the aluminium chain drops out.
        let byproduct_only = compute_plan_graph(
            "fac-self",
            &[target("Desc_AluminumScrap_C", 60.0)],
            &unlocked(),
            None,
            &supply,
            &[import_spec("Desc_Silica_C", Some("fac-self"), Some(0.0))],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        // Without these two, the assertion below passes over a plan that
        // never made any Silica at all and measures nothing.
        assert!(
            chosen_recipes(&byproduct_only).contains(&"Recipe_AluminaSolution_C"),
            "the byproduct's producer has to be in the mix: {:?}",
            chosen_recipes(&byproduct_only)
        );
        let (_, _, byproduct_silica) = mixed_item_supply(&byproduct_only, "Desc_Silica_C");
        assert!(
            byproduct_silica > REPORTABLE_IPM,
            "and it has to actually drop Silica out, got {byproduct_silica}"
        );
        assert!(
            silica_gaps(&byproduct_only).is_empty(),
            "a cap of zero must not count what falls out of another line: {:?}",
            byproduct_only.warnings
        );

        assert!(
            !chosen_recipes(&byproduct_only).contains(&"Recipe_Silica_C"),
            "and no Silica line of its own, or the exemption is not what is being read: {:?}",
            chosen_recipes(&byproduct_only)
        );

        // The control on the other side of the boundary. It uses Wire
        // rather than Silica on purpose: capping Silica cannot be made
        // to bind while the aluminium chain is available, because the
        // demand is met from the byproduct — which is the first half's
        // finding, so it cannot also serve as its control. Wire has one
        // route and no byproduct source, so a change that stopped
        // counting primary output goes red here.
        let made_here = compute_plan_graph(
            "fac-self",
            &[target("Desc_Cable_C", 60.0)],
            &unlocked(),
            None,
            &ore_claimed(),
            &[import_spec("Desc_Wire_C", Some("fac-self"), Some(20.0))],
            &HashMap::new(),
            &HashMap::new(),
            &PlanComputeOptions::default(),
            &gd,
        )
        .unwrap();
        let breaches = local_cap_breaches(&made_here, "Desc_Wire_C");
        assert_eq!(breaches.len(), 1, "the cap binds its own line: {:?}", made_here.warnings);
        assert!((breaches[0].0 - 20.0).abs() < 0.5, "the cap named is the one typed, got {}", breaches[0].0);
        assert!((breaches[0].1 - 120.0).abs() < 0.5, "20 allowed against 120 built, got {}", breaches[0].1);
    }
}
