use std::collections::{HashMap, HashSet};

use tauri::State;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

use crate::features::alts::repo as alts_repo;
use crate::features::factory::repo as factory_repo;
use crate::features::logistics::repo as logistics_repo;
use crate::features::factory::commands::compose_ledger_with_supply;
use crate::features::planner::commands::saved_plan_graph;
use crate::features::planner::dto::PlanWarning;
use crate::features::planner::repo as plan_repo;
use crate::features::planner::tier;
use crate::features::playthrough::state::ActivePlaythrough;
use crate::features::power::commands::power_balance_with_supply;
use crate::features::resource_nodes::repo as nodes_repo;
use crate::shared::db::playthrough_db::PlaythroughDb;
use crate::shared::error::{AppError, AppResult};
use crate::shared::gamedata::GameData;

use super::domain;
use super::dto::{
    Category, FactoryRef, Finding, FindingKind, GridSummary, Severity, ValidationReport,
};

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| "unknown".to_string())
}

#[tauri::command]
pub fn validate_playthrough(
    active: State<ActivePlaythrough>,
    game_data: State<GameData>,
) -> AppResult<ValidationReport> {
    let (_id, db) = active
        .snapshot()
        .ok_or_else(|| AppError::Invalid("no active playthrough".into()))?;
    validate_impl(&db, &game_data)
}

pub(crate) fn validate_impl(db: &PlaythroughDb, gd: &GameData) -> AppResult<ValidationReport> {
    let (current_tier, _) = db.with(|c| {
        crate::features::playthrough::repo::progress_get(c).map_err(AppError::from)
    })?;
    let tier: u8 = current_tier.clamp(0, u8::MAX as i64) as u8;

    let factories = db.with(|c| factory_repo::factory_list(c).map_err(AppError::from))?;
    let factory_names: HashMap<String, String> =
        factories.iter().map(|f| (f.id.clone(), f.name.clone())).collect();
    let unlocked: HashSet<String> = db.with(|c| {
        alts_repo::alt_list(c)
            .map(|v| v.into_iter().map(|u| u.recipe_id).collect())
            .map_err(AppError::from)
    })?;
    let claims = db.with(|c| nodes_repo::claims_all(c).map_err(AppError::from))?;
    let water_groups = db.with(|c| nodes_repo::water_groups_all(c).map_err(AppError::from))?;
    let links = db.with(|c| logistics_repo::link_list(c).map_err(AppError::from))?;
    let mut outbound_by_factory: HashMap<&str, Vec<_>> = HashMap::new();
    for link in &links {
        outbound_by_factory.entry(&link.from_factory_id).or_default().push(link);
    }
    let targets = db.with(|c| plan_repo::plan_targets_all(c).map_err(AppError::from))?;
    // Whole-graph relaxation, so it's solved once for the sweep rather
    // than per factory.
    let no_automated_supply = tier::items_with_no_automated_supply(gd);
    let mut findings: Vec<Finding> = Vec::new();
    // (factory, recipe_id, in_plan, in_machines) — merged per factory
    // before the shopping list is built.
    let mut alt_hits: Vec<(FactoryRef, String, bool, bool)> = Vec::new();

    let mut grid_generated = 0.0_f32;
    let mut grid_consumed = 0.0_f32;
    // Held until the grid total is known: Satisfactory has one shared
    // grid, so a factory with no generators of its own is normal, not a
    // problem, as long as the grid overall covers the draw. Only surface
    // these once the grid is actually short (see below).
    let mut per_factory_deficits: Vec<(String, String, f32)> = Vec::new();
    // Local output from machines and resource claims can feed links
    // even when the factory has no saved plan declaring an export.
    let mut locally_produced = HashSet::new();

    for f in &factories {
        let fref = FactoryRef { factory_id: f.id.clone(), factory_name: f.name.clone() };

        // Machines: tier gating + locked alts.
        let machines = db.with(|c| {
            factory_repo::machines_for_factory(c, &f.id).map_err(AppError::from)
        })?;
        domain::check_machines_tier(&fref, &machines, tier, gd, &mut findings);
        let machine_alts = domain::check_machines_locked_alts(&machines, tier, &unlocked, gd);
        // Saved plan: recompute and inspect. A failure to even load one
        // factory's plan must not kill the sweep — report it and move on
        // (validation reports, never blocks).
        let mut plan_alts: Vec<String> = Vec::new();
        let mut demand_reported_elsewhere = HashMap::new();
        match saved_plan_graph(db, gd, &f.id) {
            Err(e) => findings.push(Finding {
                severity: Severity::Warning,
                category: Category::SupplyPower,
                kind: FindingKind::CheckFailed {
                    area: "plan".to_string(),
                    factory_name: Some(f.name.clone()),
                    reason: e.to_string(),
                },
            }),
            Ok(None) => {}
            Ok(Some(Err(reason))) => findings.push(Finding {
                severity: Severity::Error,
                category: Category::SupplyPower,
                kind: FindingKind::PlanDoesNotCompute {
                    factory_id: f.id.clone(),
                    factory_name: f.name.clone(),
                    reason,
                },
            }),
            Ok(Some(Ok(graph))) => {
                plan_alts =
                    domain::check_plan_graph(&fref, &graph, tier, &unlocked, gd, &mut findings);
                domain::check_plan_graph_capacity(&fref, &graph, tier, gd, &mut findings);
                demand_reported_elsewhere = graph
                    .warnings
                    .iter()
                    .filter_map(|warning| match warning {
                        PlanWarning::RawShort { item_id, demand_ipm, .. } => {
                            Some((item_id.clone(), *demand_ipm))
                        }
                        _ => None,
                    })
                    .collect();
            }
        }

        // Merge machine + plan hits per recipe so one factory wanting an
        // alt in both places is one row, flagged for both.
        let mut merged: HashMap<String, (bool, bool)> = HashMap::new();
        for r in plan_alts {
            merged.entry(r).or_insert((false, false)).0 = true;
        }
        for r in machine_alts {
            merged.entry(r).or_insert((false, false)).1 = true;
        }
        let mut merged: Vec<_> = merged.into_iter().collect();
        merged.sort_by(|a, b| a.0.cmp(&b.0));
        for (recipe_id, (in_plan, in_machines)) in merged {
            alt_hits.push((fref.clone(), recipe_id, in_plan, in_machines));
        }

        // Power. `claims`/`water_groups` are already loaded once above
        // for the whole sweep — pass them through rather than letting
        // this re-query both whole-playthrough tables on every factory.
        let link_supply = domain::incoming_link_supply(&links, &f.id);
        let ledger = compose_ledger_with_supply(
            &f.id, &machines, gd, &claims, &water_groups, &link_supply, tier,
        );
        for flow in &ledger.flows {
            if flow.produced_per_minute > 0.0 || flow.from_nodes_per_minute > 0.0 {
                locally_produced.insert((f.id.clone(), flow.item_id.clone()));
            }
        }
        match power_balance_with_supply(db, gd, &f.id, &claims, &water_groups, tier) {
            Ok(balance) => {
                grid_generated += balance.generated_mw;
                grid_consumed += balance.consumed_mw;
                if balance.net_mw < -0.001 {
                    per_factory_deficits.push((f.id.clone(), f.name.clone(), balance.net_mw));
                }
                // Use gross production and consumption together. Netting
                // production here would subtract recipe-backed generator
                // inputs again when we compare against the full demand.
                let supply = ledger
                    .flows
                    .iter()
                    .map(|flow| {
                        (
                            flow.item_id.clone(),
                            flow.from_nodes_per_minute
                                + flow.from_links_per_minute
                                + flow.produced_per_minute,
                        )
                    })
                    .collect();
                let machine_demand = ledger
                    .flows
                    .iter()
                    .map(|flow| (flow.item_id.clone(), flow.consumed_per_minute))
                    .collect();
                domain::check_generator_supply(
                    &fref,
                    &machine_demand,
                    &demand_reported_elsewhere,
                    &balance.fuel_flows,
                    &supply,
                    &no_automated_supply,
                    &mut findings,
                );
                if let Some(outbound) = outbound_by_factory.get(f.id.as_str()) {
                    domain::check_exports(
                        &fref,
                        &ledger,
                        outbound,
                        &balance.fuel_flows,
                        &factory_names,
                        tier,
                        gd,
                        &mut findings,
                    );
                }
            }
            Err(e) => {
                findings.push(Finding {
                    severity: Severity::Warning,
                    category: Category::SupplyPower,
                    kind: FindingKind::CheckFailed {
                        area: "power".to_string(),
                        factory_name: Some(f.name.clone()),
                        reason: e.to_string(),
                    },
                });
            }
        }
    }

    domain::check_claims(&claims, tier, gd, &mut findings);
    domain::check_claim_port_capacity(&claims, tier, gd, &mut findings);
    domain::check_unlocked_alts_tier(&unlocked, tier, gd, &mut findings);
    domain::check_link_transport(&links, &factory_names, tier, gd, &mut findings);
    domain::check_flows(&targets, &links, &locally_produced, &factory_names, gd, &mut findings);
    let alt_shopping_list = domain::build_alt_shopping_list(&alt_hits, gd, &mut findings);

    if grid_consumed > grid_generated + 0.001 {
        findings.push(Finding {
            severity: Severity::Error,
            category: Category::SupplyPower,
            kind: FindingKind::GridDeficit {
                generated_mw: grid_generated,
                consumed_mw: grid_consumed,
            },
        });
        // The grid itself is short, so it's worth knowing which factories
        // draw the most — that's where a new generator bank helps most.
        // When the grid nets positive, this same per-factory imbalance is
        // just "this factory has no power plant of its own", which is
        // true of every factory on a shared grid and not a to-do item.
        for (factory_id, factory_name, net_mw) in per_factory_deficits {
            findings.push(Finding {
                severity: Severity::Warning,
                category: Category::SupplyPower,
                kind: FindingKind::PowerDeficit { factory_id, factory_name, net_mw },
            });
        }
    }

    Ok(ValidationReport {
        current_tier: tier,
        findings,
        alt_shopping_list,
        grid: GridSummary {
            generated_mw: grid_generated,
            consumed_mw: grid_consumed,
            net_mw: grid_generated - grid_consumed,
        },
        checked_at: now_iso(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_test_db(tier: i64) -> PlaythroughDb {
        let db = PlaythroughDb::open_in_memory().expect("open in-memory playthrough db");
        db.with(|c| crate::features::playthrough::repo::progress_init(c, tier))
            .expect("seed progress");
        db
    }

    const NOW: &str = "2026-06-11T00:00:00Z";

    fn insert_factory(db: &PlaythroughDb, id: &str, name: &str) {
        db.with(|c| factory_repo::factory_insert(c, id, name, None, None, None, NOW))
            .expect("insert factory");
    }

    fn insert_machine(db: &PlaythroughDb, factory_id: &str, building: &str, recipe: &str) {
        db.with(|c| {
            factory_repo::machine_insert(
                c,
                &format!("m-{factory_id}-{recipe}"),
                factory_id,
                building,
                recipe,
                1,
                100.0,
                false,
                0,
                0,
                None,
                NOW,
            )
        })
        .expect("insert machine");
    }

    fn kinds(report: &ValidationReport) -> Vec<&FindingKind> {
        report.findings.iter().map(|f| &f.kind).collect()
    }

    #[test]
    fn empty_playthrough_validates_clean() {
        let db = open_test_db(0);
        let gd = GameData::from_bundled().unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        assert!(report.findings.is_empty(), "got {:?}", report.findings);
        assert!(report.alt_shopping_list.is_empty());
        assert_eq!(report.current_tier, 0);
    }

    #[test]
    fn unlocked_alt_above_tier_flags_instead_of_validating_clean() {
        // The Alts screen's "Select all" doesn't stop at the current
        // tier by design (someone may genuinely have the hard drive
        // early) — this pins that Validate is the safety net for that
        // permissiveness, not a silent no-op. Regression for the bug
        // where ticking a T7 alt at T0 read as "everything checks out".
        let db = open_test_db(0);
        let gd = GameData::from_bundled().unwrap();
        let late_alt = gd
            .recipes()
            .iter()
            .find(|r| r.is_alt && r.unlock_tier > 0)
            .expect("an alt above tier 0 exists");
        db.with(|c| alts_repo::alt_unlock(c, &late_alt.id, NOW)).unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        assert!(
            report.findings.iter().any(|f| matches!(&f.kind,
                FindingKind::UnlockedAltAboveTier { recipe_id, unlock_tier, .. }
                    if *recipe_id == late_alt.id && *unlock_tier == late_alt.unlock_tier)),
            "got {:?}",
            report.findings
        );
        // Warning, not error — the tick itself is still permitted.
        let finding = report
            .findings
            .iter()
            .find(|f| matches!(f.kind, FindingKind::UnlockedAltAboveTier { .. }))
            .unwrap();
        assert_eq!(finding.severity, Severity::Warning);
    }

    #[test]
    fn tier_reachable_unlocked_alt_does_not_flag() {
        // Collecting an alt you're already eligible for (the normal,
        // intended flow) must not trip the above-tier finding.
        let db = open_test_db(9);
        let gd = GameData::from_bundled().unwrap();
        let alt = gd.recipes().iter().find(|r| r.is_alt).expect("an alt exists");
        db.with(|c| alts_repo::alt_unlock(c, &alt.id, NOW)).unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        assert!(
            !report
                .findings
                .iter()
                .any(|f| matches!(f.kind, FindingKind::UnlockedAltAboveTier { .. })),
            "got {:?}",
            report.findings
        );
    }

    #[test]
    fn machines_above_tier_flag_after_a_downgrade() {
        // A Manufacturer (T6) running Computers (T6) in a tier-2 world —
        // exactly what a tier downgrade leaves behind.
        let db = open_test_db(2);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Compute Hall");
        insert_machine(&db, "f1", "Build_ManufacturerMk1_C", "Recipe_Computer_C");
        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::MachineRecipeAboveTier { recipe_id, unlock_tier, .. }
                    if recipe_id == "Recipe_Computer_C" && *unlock_tier > 2)),
            "missing recipe finding: {ks:?}"
        );
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::MachineBuildingAboveTier { building_id, .. }
                    if building_id == "Build_ManufacturerMk1_C")),
            "missing building finding: {ks:?}"
        );
        assert!(report.findings.iter().all(|f| f.severity == Severity::Error
            || !matches!(f.kind, FindingKind::MachineRecipeAboveTier { .. })));
    }

    #[test]
    fn locked_alt_in_machines_lands_on_the_shopping_list() {
        // Tier 9 world, alt machine present, alt never collected.
        let db = open_test_db(9);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Ingot Works");
        insert_machine(&db, "f1", "Build_SmelterMk1_C", "Recipe_Alternate_IngotIron_C");
        let report = validate_impl(&db, &gd).unwrap();
        assert_eq!(report.alt_shopping_list.len(), 1, "{:?}", report.alt_shopping_list);
        let alt = &report.alt_shopping_list[0];
        assert_eq!(alt.recipe_id, "Recipe_Alternate_IngotIron_C");
        assert_eq!(alt.wanted_by[0].factory_id, "f1");
        assert!(kinds(&report).iter().any(|k| matches!(k,
            FindingKind::LockedAltInUse { in_machines: true, .. })));

        // Collecting it clears the finding.
        db.with(|c| alts_repo::alt_unlock(c, "Recipe_Alternate_IngotIron_C", NOW)).unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        assert!(report.alt_shopping_list.is_empty());
    }

    #[test]
    fn link_overdraw_and_missing_product_flag() {
        let db = open_test_db(9);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "src", "Plate Source");
        insert_factory(&db, "dst", "Plate Sink");
        // Source plans 30 plates with a 10 export slice...
        db.with(|c| {
            plan_repo::plan_targets_replace(
                c,
                "src",
                &[plan_repo::PlanTargetRow {
                    item_id: "Desc_IronPlate_C".into(),
                    ipm: 30.0,
                    export_ipm: Some(10.0),
                    sort_order: 0,
                }],
                NOW,
            )
        })
        .unwrap();
        // ...but a link draws 25, and another link pulls an item the
        // source never makes.
        db.with(|c| {
            logistics_repo::link_insert(
                c, "l1", "src", "dst", "Desc_IronPlate_C", 25.0, "belt", "{}", None, None, NOW,
            )?;
            logistics_repo::link_insert(
                c, "l2", "src", "dst", "Desc_IronRod_C", 5.0, "belt", "{}", None, None, NOW,
            )
        })
        .unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::LinkOverdraw { item_id, drawn_ipm, available_ipm, .. }
                    if item_id == "Desc_IronPlate_C"
                        && (*drawn_ipm - 25.0).abs() < 0.01
                        && (*available_ipm - 10.0).abs() < 0.01)),
            "missing overdraw: {ks:?}"
        );
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::LinkSourceMissingProduct { item_id, .. }
                    if item_id == "Desc_IronRod_C")),
            "missing missing-product: {ks:?}"
        );
    }

    #[test]
    fn above_tier_alt_machine_is_tier_gating_not_shopping_list() {
        // After a downgrade to T0, a machine on a higher-tier alt is a
        // TierGating error — listing it as collectable would mislead.
        let db = open_test_db(0);
        let gd = GameData::from_bundled().unwrap();
        let late_alt = gd
            .recipes()
            .iter()
            .find(|r| r.is_alt && r.unlock_tier > 0)
            .expect("an alt above tier 0 exists");
        insert_factory(&db, "f1", "Downgraded");
        insert_machine(&db, "f1", &late_alt.building_id, &late_alt.id);
        let report = validate_impl(&db, &gd).unwrap();
        assert!(report.alt_shopping_list.is_empty(), "{:?}", report.alt_shopping_list);
        assert!(kinds(&report).iter().any(|k| matches!(k,
            FindingKind::MachineRecipeAboveTier { recipe_id, .. } if *recipe_id == late_alt.id)));
    }

    #[test]
    fn manual_machine_production_satisfies_link_source_check() {
        // A legacy factory with manual machines and no saved plan can
        // still feed links — no missing-product error, and no overdraw
        // either (no export slice declared, so no capacity to enforce).
        let db = open_test_db(9);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "legacy", "Manual Iron");
        insert_factory(&db, "dst", "Consumer");
        insert_machine(&db, "legacy", "Build_SmelterMk1_C", "Recipe_IngotIron_C");
        db.with(|c| {
            logistics_repo::link_insert(
                c, "l1", "legacy", "dst", "Desc_IronIngot_C", 30.0, "belt", "{}", None, None, NOW,
            )
        })
        .unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(
            !ks.iter().any(|k| matches!(k, FindingKind::LinkSourceMissingProduct { .. })),
            "manual production must satisfy the source check: {ks:?}"
        );
        assert!(!ks.iter().any(|k| matches!(k, FindingKind::LinkOverdraw { .. })));
    }

    #[test]
    fn checks_the_selected_belt_after_import_demand_increases() {
        let db = open_test_db(1);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "src", "Ironworks");
        insert_factory(&db, "dst", "Control units");
        let plan = r#"{"kind":"belt","segments":[{"mark":1,"count":1,"perUnitCapacity":60,"unlockTier":0}],"totalCapacityPerMinute":60,"utilisationPct":100,"minUnlockTier":0,"locked":false}"#;
        db.with(|c| {
            logistics_repo::link_insert(
                c, "iron", "src", "dst", "Desc_IronIngot_C", 60.0, "belt", plan, None, None, NOW,
            )
        }).unwrap();
        let over_capacity = |report: &ValidationReport| report.findings.iter().any(|finding| {
            matches!(&finding.kind, FindingKind::LinkTransportOverCapacity {
                link_id, requested_ipm, capacity_ipm, ..
            } if link_id == "iron" && *requested_ipm == 70.0 && *capacity_ipm == 60.0)
        });
        let initial = validate_impl(&db, &gd).unwrap();
        assert!(!initial.findings.iter().any(|finding| matches!(
            &finding.kind,
            FindingKind::LinkTransportOverCapacity { link_id, .. } if link_id == "iron"
        )));
        db.with(|c| logistics_repo::link_update(c, "iron", 70.0, "belt", plan, None, None, NOW))
            .unwrap();
        assert!(over_capacity(&validate_impl(&db, &gd).unwrap()));
    }

    #[test]
    fn node_only_truck_exports_share_production_with_local_consumption() {
        let db = open_test_db(5);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "src", "Ore mine");
        insert_factory(&db, "dst", "Smeltery");
        insert_factory(&db, "dst2", "Foundry");
        let ore = "Desc_OreIron_C";
        let node = gd.nodes().iter().find(|n| {
            n.resource_item_id == ore &&
                n.purity == crate::shared::gamedata::types::NodePurity::Normal
        }).unwrap();
        let plan = r#"{"kind":"truck","segments":[],"totalCapacityPerMinute":180,"utilisationPct":50,"minUnlockTier":5,"locked":false}"#;
        db.with(|c| {
            nodes_repo::claim_upsert(
                c, &node.id, Some("Build_MinerMk1_C"), 100.0, Some("src"), None, NOW,
            )?;
            logistics_repo::link_insert(
                c, "first", "src", "dst", ore, 30.0, "truck", plan, None, None, NOW,
            )?;
            logistics_repo::link_insert(
                c, "second", "src", "dst2", ore, 30.0, "truck", plan, None, None, NOW,
            )
        }).unwrap();

        let shortages = |report: &ValidationReport| report.findings.iter().filter_map(|finding| {
            match &finding.kind {
                FindingKind::ExportProductionShort { factory_id, missing_ipm, .. }
                    if factory_id == "src" => Some(*missing_ipm),
                _ => None,
            }
        }).collect::<Vec<_>>();
        let initial = validate_impl(&db, &gd).unwrap();
        assert!(shortages(&initial).is_empty());
        assert!(!initial.findings.iter().any(|finding| matches!(
            &finding.kind, FindingKind::LinkSourceMissingProduct { .. }
        )));

        db.with(|c| logistics_repo::link_update(c, "second", 90.0, "truck", plan, None, None, NOW))
            .unwrap();
        let overdrawn = validate_impl(&db, &gd).unwrap();
        assert_eq!(shortages(&overdrawn), vec![60.0]);
        assert!(!overdrawn.findings.iter().any(|finding| matches!(
            &finding.kind, FindingKind::ExportSplitLayout { .. }
                | FindingKind::ExportSplitNeedsReview { .. }
                | FindingKind::ExportSplitterTier { .. }
        )));

        insert_machine(&db, "src", "Build_SmelterMk1_C", "Recipe_IngotIron_C");
        assert_eq!(shortages(&validate_impl(&db, &gd).unwrap()), vec![90.0]);
    }

    #[test]
    fn belt_export_split_uses_actual_production_and_keeps_local_demand() {
        let db = open_test_db(1);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "src", "Ironworks");
        insert_factory(&db, "dst", "Control units");
        insert_machine(&db, "src", "Build_SmelterMk1_C", "Recipe_IngotIron_C");
        insert_machine(&db, "src", "Build_ConstructorMk1_C", "Recipe_IronRod_C");
        db.with(|c| {
            logistics_repo::link_insert(
                c, "iron", "src", "dst", "Desc_IronIngot_C", 12.0, "belt", "null", None, None, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        assert!(report.findings.iter().any(|finding| {
            matches!(&finding.kind, FindingKind::ExportSplitLayout { outlets, layout, .. }
                if outlets.len() == 3
                    && outlets[0].name == "Control units"
                    && outlets[1].ipm == 15.0
                    && outlets[2].ipm == 3.0
                    && layout.outlet_lanes == [4, 5, 1]
                    && layout.feedback_lanes == 2)
        }), "{:?}", report.findings);

        db.with(|c| logistics_repo::link_update(c, "iron", 20.0, "belt", "null", None, None, NOW))
            .unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        assert!(report.findings.iter().any(|finding| {
            matches!(&finding.kind, FindingKind::ExportProductionShort { missing_ipm, .. }
                if *missing_ipm == 5.0)
        }), "{:?}", report.findings);

        insert_factory(&db, "empty", "Unbuilt supplier");
        db.with(|c| {
            logistics_repo::link_insert(
                c, "incoming", "empty", "src", "Desc_IronIngot_C", 5.0, "belt", "null", None, None, NOW,
            )
        })
        .unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        assert!(report.findings.iter().any(|finding| {
            matches!(&finding.kind, FindingKind::ExportProductionShort { factory_id, missing_ipm, .. }
                if factory_id == "empty" && *missing_ipm == 5.0)
        }), "{:?}", report.findings);
        assert!(report.findings.iter().any(|finding| {
            matches!(&finding.kind, FindingKind::ExportSplitNeedsReview { factory_id, relies_on_imports: true, .. }
                if factory_id == "src")
        }), "{:?}", report.findings);
        assert!(!report.findings.iter().any(|finding| {
            matches!(&finding.kind, FindingKind::ExportSplitLayout { factory_id, .. } if factory_id == "src")
        }), "{:?}", report.findings);
    }

    #[test]
    fn playthrough_validate_flags_raw_supply_shortfall() {
        // Regression for #68: the playthrough sweep never checked raw
        // supply at all — a factory with a real ore shortfall (demand
        // against zero bound claims) validated clean under Supply &
        // power because only power was ever checked there.
        let db = open_test_db(9);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Copper Works");
        // Iron demanded with no claim bound to this factory at all.
        db.with(|c| {
            plan_repo::plan_targets_replace(
                c,
                "f1",
                &[plan_repo::PlanTargetRow {
                    item_id: "Desc_IronIngot_C".into(),
                    ipm: 30.0,
                    export_ipm: None,
                    sort_order: 0,
                }],
                NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        assert!(
            report.findings.iter().any(|f| f.category == Category::SupplyPower
                && matches!(&f.kind, FindingKind::PlanIssue { warning, .. }
                    if matches!(
                        warning,
                        crate::features::planner::dto::PlanWarning::RawShort { item_id, .. }
                            if item_id == "Desc_OreIron_C"
                    ))),
            "raw shortfall must surface under Supply & power, got {:?}",
            report.findings
        );
    }

    #[test]
    fn grid_deficit_is_an_error_per_factory_deficit_a_warning() {
        let db = open_test_db(9);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Hungry");
        // Machines draw power; no generators anywhere.
        insert_machine(&db, "f1", "Build_SmelterMk1_C", "Recipe_IngotIron_C");
        let report = validate_impl(&db, &gd).unwrap();
        let deficit = report.findings.iter().find(|f| {
            matches!(f.kind, FindingKind::PowerDeficit { .. })
        });
        let grid = report.findings.iter().find(|f| {
            matches!(f.kind, FindingKind::GridDeficit { .. })
        });
        assert_eq!(deficit.map(|f| f.severity), Some(Severity::Warning));
        assert_eq!(grid.map(|f| f.severity), Some(Severity::Error));
        assert!(report.grid.net_mw < 0.0);
    }

    #[test]
    fn generator_less_factory_on_a_healthy_shared_grid_gets_no_power_deficit() {
        // Regression for #77: a central power station covering the whole
        // grid means every consuming factory has zero generators of its
        // own — that's the normal shape of a shared grid, not a per-factory
        // problem, as long as the grid nets positive. Before the fix this
        // produced one PowerDeficit warning per consumer, forever.
        use crate::features::power::repo as power_repo;

        let db = open_test_db(9);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "plant", "Coal Power Station");
        insert_factory(&db, "consumer", "Steel Mill");
        // One Coal Generator (75 MW) comfortably covers one Smelter's draw.
        db.with(|c| {
            power_repo::power_gen_insert(
                c, "g1", "plant", "Build_GeneratorCoal_C", "Desc_Coal_C", 1, 100.0, None, NOW,
            )
        })
        .expect("insert generator");
        insert_machine(&db, "consumer", "Build_SmelterMk1_C", "Recipe_IngotIron_C");

        let report = validate_impl(&db, &gd).unwrap();
        assert!(report.grid.net_mw > 0.0, "grid must net positive: {:?}", report.grid);
        assert!(
            !kinds(&report).iter().any(|k| matches!(k, FindingKind::PowerDeficit { .. })),
            "no per-factory power deficit once the shared grid covers the draw: {:?}",
            report.findings
        );
        assert!(
            !kinds(&report).iter().any(|k| matches!(k, FindingKind::GridDeficit { .. })),
            "grid itself isn't short: {:?}",
            report.findings
        );
    }

    #[test]
    fn claims_with_invalid_or_above_tier_extractors_flag() {
        let db = open_test_db(0);
        let gd = GameData::from_bundled().unwrap();
        let oil = gd
            .nodes()
            .iter()
            .find(|n| n.resource_item_id == "Desc_LiquidOil_C"
                && n.kind == crate::shared::gamedata::types::NodeKind::MinerNode)
            .unwrap();
        let iron = gd
            .nodes()
            .iter()
            .find(|n| n.resource_item_id == "Desc_OreIron_C")
            .unwrap();
        db.with(|c| {
            // Stale Mk2 on an oil seep = invalid extractor; a Mk2 on
            // iron at tier 0 = valid but above tier (Mk2 is T4).
            nodes_repo::claim_upsert(c, &oil.id, Some("Build_MinerMk2_C"), 100.0, None, None, NOW)?;
            nodes_repo::claim_upsert(c, &iron.id, Some("Build_MinerMk2_C"), 100.0, None, None, NOW)
        })
        .unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(ks.iter().any(|k| matches!(k,
            FindingKind::ClaimInvalidExtractor { node_id, .. } if *node_id == oil.id)));
        assert!(ks.iter().any(|k| matches!(k,
            FindingKind::ClaimExtractorAboveTier { node_id, unlock_tier, .. }
                if *node_id == iron.id && *unlock_tier == 4)));
    }

    #[test]
    fn playthrough_validate_flags_extractor_over_the_ports_belt_cap() {
        // End-to-end regression for #82: a Miner Mk.1 on a Pure node
        // clocked to 250% reports 300/min at Tier 1, but the only belt
        // unlocked (Mk1, 60/min) is what the port can actually carry.
        let db = open_test_db(1);
        let gd = GameData::from_bundled().unwrap();
        let iron = gd
            .nodes()
            .iter()
            .find(|n| n.resource_item_id == "Desc_OreIron_C"
                && n.purity == crate::shared::gamedata::types::NodePurity::Pure)
            .unwrap();
        db.with(|c| {
            nodes_repo::claim_upsert(c, &iron.id, Some("Build_MinerMk1_C"), 250.0, None, None, NOW)
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        // The whole capacity set, not just membership: this claim is the
        // only thing in the playthrough, so one warning is the entire
        // answer — and a softened severity has to fail here rather than
        // hide behind an `any`.
        let capacity: Vec<&Finding> =
            report.findings.iter().filter(|f| f.category == Category::Capacity).collect();
        assert_eq!(capacity.len(), 1, "got {capacity:?}");
        assert_eq!(capacity[0].severity, Severity::Warning);
        assert!(
            matches!(&capacity[0].kind,
                FindingKind::ClaimOverPortCapacity {
                    node_id, output_ipm, capacity_ipm, capacity_mark, ..
                } if *node_id == iron.id
                    && (*output_ipm - 300.0).abs() < 0.01
                    && (*capacity_ipm - 60.0).abs() < 0.01
                    && *capacity_mark == 1),
            "missing port-capacity finding: {:?}",
            report.findings
        );
    }

    #[test]
    fn four_miners_feeding_one_segment_is_a_note_with_no_port_warning() {
        // The other half of the severity split. Four Normal iron nodes on
        // Miner Mk.1 at 100% deliver 60/min each — exactly what the Mk1
        // port carries, so no extractor is over its own port — and the
        // 240/min they add up to inside the factory is four parallel
        // belts, which is ordinary play. Laying those belts leaves the
        // segment reading 240/min, so this can only ever be a note.
        let db = open_test_db(0);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Iron Works");
        let iron_nodes: Vec<_> = gd
            .nodes()
            .iter()
            .filter(|n| {
                n.resource_item_id == "Desc_OreIron_C"
                    && n.purity == crate::shared::gamedata::types::NodePurity::Normal
            })
            .take(4)
            .collect();
        assert_eq!(iron_nodes.len(), 4, "the catalog must have four normal iron nodes");
        db.with(|c| {
            for n in &iron_nodes {
                nodes_repo::claim_upsert(
                    c, &n.id, Some("Build_MinerMk1_C"), 100.0, Some("f1"), None, NOW,
                )?;
            }
            plan_repo::plan_targets_replace(
                c,
                "f1",
                &[plan_repo::PlanTargetRow {
                    item_id: "Desc_IronIngot_C".into(),
                    ipm: 240.0,
                    export_ipm: None,
                    sort_order: 0,
                }],
                NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let capacity: Vec<&Finding> =
            report.findings.iter().filter(|f| f.category == Category::Capacity).collect();
        assert_eq!(capacity.len(), 1, "got {capacity:?}");
        assert_eq!(capacity[0].severity, Severity::Info);
        assert!(
            matches!(&capacity[0].kind,
                FindingKind::SegmentOverBeltCapacity { item_id, belts_needed, ipm, .. }
                    if item_id == "Desc_OreIron_C"
                        && *belts_needed == 4
                        && (*ipm - 240.0).abs() < 0.01),
            "expected an aggregate belt note, got {:?}",
            report.findings
        );
    }

    #[test]
    fn port_capped_supply_and_the_over_port_warning_both_hold_for_one_claim() {
        // The trap #90 was split out for. `check_claim_port_capacity`
        // fires on `output_ipm > cap`, so capping `extractor_output_ipm`
        // in place turns its own test into `cap > cap` — the warning
        // goes silent and every existing assertion still passes, because
        // they only ever check that the *supply* number moved. This
        // pins both halves against the same claim: the ledger reports
        // the 60/min that leaves the port, and the finding still names
        // the 300/min the player is paying 250% clock and 5 MW for.
        // Reporting the capped figure without the warning would be worse
        // than the original bug — the plan would quietly balance while
        // the player believed they'd bought five times the ore.
        let db = open_test_db(1);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Iron Works");
        let iron = gd
            .nodes()
            .iter()
            .find(|n| n.resource_item_id == "Desc_OreIron_C"
                && n.purity == crate::shared::gamedata::types::NodePurity::Pure)
            .unwrap();
        db.with(|c| {
            nodes_repo::claim_upsert(
                c, &iron.id, Some("Build_MinerMk1_C"), 250.0, Some("f1"), None, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        assert!(
            report.findings.iter().any(|f| matches!(&f.kind,
                FindingKind::ClaimOverPortCapacity { node_id, output_ipm, capacity_ipm, .. }
                    if *node_id == iron.id
                        && (*output_ipm - 300.0).abs() < 0.01
                        && (*capacity_ipm - 60.0).abs() < 0.01)),
            "the warning must survive the cap — it reports the raw rate: {:?}",
            report.findings
        );

        let machines = db
            .with(|c| factory_repo::machines_for_factory(c, "f1").map_err(AppError::from))
            .unwrap();
        let claims = db.with(|c| nodes_repo::claims_all(c).map_err(AppError::from)).unwrap();
        let ledger = compose_ledger_with_supply(
            "f1", &machines, &gd, &claims, &[], &HashMap::new(), 1,
        );
        let ore = ledger
            .flows
            .iter()
            .find(|f| f.item_id == "Desc_OreIron_C")
            .expect("bound claim shows as a flow");
        assert!(
            (ore.from_nodes_per_minute - 60.0).abs() < 0.01,
            "supply must be what the Mk1 belt carries off the port, got {}",
            ore.from_nodes_per_minute
        );
    }

    #[test]
    fn playthrough_validate_generator_fuel_satisfied_by_manufactured_supply() {
        // Regression for #84: an Oil Refinery running Recipe_LiquidFuel_C
        // at 60% clock manufactures 24 Fuel/min in its own machine bank.
        // A single Fuel Generator at 100% burns 20/min. Before the fix,
        // the check read raw claims only (0, since Fuel has no node to
        // claim), so this warned forever despite being fully self-fed.
        let db = open_test_db(6);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Oil Refinery");
        db.with(|c| {
            factory_repo::machine_insert(
                c, "m1", "f1", "Build_OilRefinery_C", "Recipe_LiquidFuel_C", 1, 60.0, false, 0, 0,
                None, NOW,
            )
        })
        .unwrap();
        db.with(|c| {
            crate::features::power::repo::power_gen_insert(
                c, "g1", "f1", "Build_GeneratorFuel_C", "Desc_LiquidFuel_C", 1, 100.0, None, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(
            !ks.iter().any(|k| matches!(k, FindingKind::GeneratorFuelShort { .. })),
            "manufactured Fuel must satisfy the generator's own draw: {:?}",
            report.findings
        );
    }





    #[test]
    fn playthrough_validate_reports_a_tier_0_burner_as_a_note_not_a_warning() {
        // The first thing a Tier 0 playthrough can build for power is a
        // Biomass Burner fed by hand. Measuring its draw against claims
        // produced a warning with no move behind it, for Wood off a
        // tree and equally for the Biomass a Constructor makes out of
        // it — every recipe for Biomass starts at a pickup, so no
        // arrangement of machines ever supplies it.
        let gd = GameData::from_bundled().unwrap();
        for (fuel_id, fuel_name, burn_ipm) in [
            ("Desc_Wood_C", "Wood", 18.0_f32),
            ("Desc_GenericBiomass_C", "Biomass", 10.0_f32),
        ] {
            let db = open_test_db(0);
            insert_factory(&db, "f1", "Iron Works");
            db.with(|c| {
                crate::features::power::repo::power_gen_insert(
                    c, "g1", "f1", "Build_GeneratorBiomass_C", fuel_id, 1, 100.0, None, NOW,
                )
            })
            .unwrap();

            let report = validate_impl(&db, &gd).unwrap();
            assert!(
                !report.findings.iter().any(|f| f.severity != Severity::Info),
                "{fuel_name}: a hand-fed burner is not an error or a warning: {:?}",
                report.findings
            );
            let note = report
                .findings
                .iter()
                .find(|f| matches!(&f.kind, FindingKind::GeneratorFuelHandGathered { .. }))
                .unwrap_or_else(|| panic!("{fuel_name}: no note: {:?}", report.findings));
            match &note.kind {
                FindingKind::GeneratorFuelHandGathered { item_name, demand_ipm, factory_name, .. } => {
                    assert_eq!(factory_name, "Iron Works");
                    assert_eq!(item_name, fuel_name);
                    assert!((*demand_ipm - burn_ipm).abs() < 0.01, "{fuel_name} burn rate");
                }
                other => panic!("expected GeneratorFuelHandGathered, got {other:?}"),
            }
        }
    }

    #[test]
    fn playthrough_validate_counts_manual_machine_demand_against_generator_fuel() {
        // Codex P1: a factory with manual machine rows but no saved
        // planner graph had `machine_raw_demand` stuck empty (it was only
        // ever filled from a plan graph's `raw_demand`), so its own
        // machines' ingredient draw never competed with a generator bank
        // for the same claimed supply. A Foundry running Steel Ingot at
        // 100% draws 45 Coal/min on its own; one Coal Generator draws
        // another 15/min, for 60/min combined against a coal claim
        // clocked to yield only 48/min — over budget only once the
        // machine's draw is counted.
        let db = open_test_db(3);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Steel Mill");
        db.with(|c| {
            factory_repo::machine_insert(
                c, "m1", "f1", "Build_FoundryMk1_C", "Recipe_IngotSteel_C", 1, 100.0, false, 0, 0,
                None, NOW,
            )
        })
        .unwrap();
        db.with(|c| {
            crate::features::power::repo::power_gen_insert(
                c, "g1", "f1", "Build_GeneratorCoal_C", "Desc_Coal_C", 1, 100.0, None, NOW,
            )
        })
        .unwrap();
        let coal = gd
            .nodes()
            .iter()
            .find(|n| n.resource_item_id == "Desc_Coal_C"
                && n.purity == crate::shared::gamedata::types::NodePurity::Normal)
            .unwrap();
        db.with(|c| {
            nodes_repo::claim_upsert(
                c, &coal.id, Some("Build_MinerMk1_C"), 80.0, Some("f1"), None, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::GeneratorFuelShort { item_id, demand_ipm, claimed_ipm, .. }
                    if item_id == "Desc_Coal_C"
                        && (*demand_ipm - 60.0).abs() < 0.01
                        && (*claimed_ipm - 48.0).abs() < 0.01)),
            "manual machine's coal draw must count against the generator's shared supply: {:?}",
            report.findings
        );
    }

    #[test]
    fn playthrough_validate_flags_manual_machine_fuel_short_even_when_machine_demand_alone_exceeds_claim() {
        // Codex P1, round 2: the skip inside `check_generator_supply`
        // ("machine demand alone already exceeds supply, so it's
        // reported by the forwarded RawShort") only holds when there's a
        // plan graph to produce that RawShort. A manual-machine factory
        // with no saved plan has no RawShort check anywhere, so with a
        // fully unclaimed coal node the old code silently skipped this
        // factory's coal shortfall instead of reporting it. Same
        // fixture as the test above but with zero coal claimed, so
        // machine demand (45) alone already exceeds supply (0).
        let db = open_test_db(3);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Steel Mill");
        db.with(|c| {
            factory_repo::machine_insert(
                c, "m1", "f1", "Build_FoundryMk1_C", "Recipe_IngotSteel_C", 1, 100.0, false, 0, 0,
                None, NOW,
            )
        })
        .unwrap();
        db.with(|c| {
            crate::features::power::repo::power_gen_insert(
                c, "g1", "f1", "Build_GeneratorCoal_C", "Desc_Coal_C", 1, 100.0, None, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::GeneratorFuelShort { item_id, demand_ipm, claimed_ipm, .. }
                    if item_id == "Desc_Coal_C"
                        && (*demand_ipm - 60.0).abs() < 0.01
                        && *claimed_ipm == 0.0)),
            "manual factory's coal shortfall must not be silently skipped: {:?}",
            report.findings
        );
    }

    #[test]
    fn playthrough_validate_counts_manual_machine_demand_alongside_a_saved_plan_graph() {
        // Codex P1, round 3: the plan-graph branch used only
        // `graph.raw_demand`, so a manual machine sitting alongside a
        // computed plan was invisible to the generator-fuel check even
        // though plan saves deliberately leave manual rows untouched
        // (`plan_node_key IS NULL`). A saved plan targeting Iron Plate,
        // a manual Foundry (Steel Ingot, 45 Coal/min) and a Coal
        // Generator (15/min) must all count against the same coal
        // claim — whatever the solver's own chain draws (it's free to
        // pick a coal-touching alt for Iron Plate at this tier) plus the
        // manual 45 plus the generator's 15.
        let db = open_test_db(3);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Mixed Factory");

        crate::features::planner::commands::plan_save_impl(
            &db,
            &gd,
            crate::features::planner::dto::SavePlanInput {
                factory_id: "f1".to_string(),
                targets: vec![crate::features::planner::dto::PlanTargetSpec {
                    item_id: "Desc_IronPlate_C".to_string(),
                    ipm: 60.0,
                    export_ipm: None,
                }],
                imports: vec![],
                recipe_overrides: Default::default(),
                options: Default::default(),
            },
            NOW,
        )
        .expect("save must succeed even with zero claimed iron supply (warn, don't block)");
        let graph_coal_demand = saved_plan_graph(&db, &gd, "f1")
            .unwrap()
            .unwrap()
            .unwrap()
            .raw_demand
            .get("Desc_Coal_C")
            .copied()
            .unwrap_or(0.0);

        db.with(|c| {
            factory_repo::machine_insert(
                c, "manual-1", "f1", "Build_FoundryMk1_C", "Recipe_IngotSteel_C", 1, 100.0, false,
                0, 0, None, NOW,
            )
        })
        .unwrap();
        db.with(|c| {
            crate::features::power::repo::power_gen_insert(
                c, "g1", "f1", "Build_GeneratorCoal_C", "Desc_Coal_C", 1, 100.0, None, NOW,
            )
        })
        .unwrap();
        let coal = gd
            .nodes()
            .iter()
            .find(|n| n.resource_item_id == "Desc_Coal_C"
                && n.purity == crate::shared::gamedata::types::NodePurity::Normal)
            .unwrap();
        db.with(|c| {
            nodes_repo::claim_upsert(
                c, &coal.id, Some("Build_MinerMk1_C"), 80.0, Some("f1"), None, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        let expected_demand = graph_coal_demand + 45.0 + 15.0;
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::GeneratorFuelShort { item_id, demand_ipm, claimed_ipm, .. }
                    if item_id == "Desc_Coal_C"
                        && (*demand_ipm - expected_demand).abs() < 0.01
                        && (*claimed_ipm - 48.0).abs() < 0.01)),
            "manual machine's coal draw ({} graph + 45 manual + 15 generator = {expected_demand}) \
             must still count when a saved plan graph exists too: {:?}",
            graph_coal_demand,
            report.findings
        );
    }

    #[test]
    fn playthrough_validate_counts_planned_nuclear_fuel_once() {
        use crate::features::planner::dto::{PlanTargetSpec, SavePlanInput};

        let db = open_test_db(8);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Nuclear Power");
        let saved = crate::features::planner::commands::plan_save_impl(
            &db,
            &gd,
            SavePlanInput {
                factory_id: "f1".into(),
                targets: vec![PlanTargetSpec {
                    item_id: "Desc_NuclearWaste_C".into(),
                    ipm: 20.0,
                    export_ipm: None,
                }],
                imports: vec![],
                recipe_overrides: Default::default(),
                options: Default::default(),
            },
            NOW,
        )
        .unwrap();
        let machines = db.with(|c| factory_repo::machines_for_factory(c, "f1")).unwrap();
        let ledger = compose_ledger_with_supply(
            "f1", &machines, &gd, &HashMap::new(), &[], &HashMap::new(), 8,
        );
        let flow = |item: &str| ledger.flows.iter().find(|flow| flow.item_id == item).unwrap();
        let rods = flow("Desc_NuclearFuelRod_C");
        assert!((rods.produced_per_minute - 0.4).abs() < 0.001, "{rods:?}");
        assert!((rods.consumed_per_minute - 0.4).abs() < 0.001, "{rods:?}");

        let water = flow("Desc_Water_C");
        let plan_water = saved.graph.raw_demand["Desc_Water_C"];
        let fresh_water = (-water.net_per_minute).max(plan_water);
        let pumps = (fresh_water / 120.0).ceil() as i64;
        let pump_clock = (fresh_water / (pumps as f32 * 120.0) * 10000.0).ceil() / 100.0;
        db.with(|c| {
            nodes_repo::water_group_upsert(
                c, "lake", -50000.0, -50000.0, pumps, pump_clock, None, None,
                Some("f1"), None, true, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        assert!((report.grid.generated_mw - 5000.0).abs() < 0.01);
        assert!(
            !kinds(&report).iter().any(|k| matches!(k, FindingKind::GeneratorFuelShort { .. })),
            "the planned reactors already have fuel and water: {:?}", report.findings,
        );

        db.with(|c| {
            crate::features::power::repo::power_gen_insert(
                c, "g1", "f1", "Build_GeneratorNuclear_C", "Desc_NuclearFuelRod_C", 1, 50.0,
                None, NOW,
            )
        })
        .unwrap();
        let report = validate_impl(&db, &gd).unwrap();
        assert!((report.grid.generated_mw - 6250.0).abs() < 0.01);
        for (item, expected_demand, expected_supply) in [
            ("Desc_NuclearFuelRod_C", 0.5, rods.produced_per_minute),
            (
                "Desc_Water_C",
                water.consumed_per_minute + 120.0,
                pumps as f32 * 120.0 * pump_clock / 100.0 + water.produced_per_minute,
            ),
        ] {
            assert!(kinds(&report).iter().any(|k| matches!(k,
                FindingKind::GeneratorFuelShort { item_id, demand_ipm, claimed_ipm, .. }
                    if item_id == item
                        && (*demand_ipm - expected_demand).abs() < 0.01
                        && (*claimed_ipm - expected_supply).abs() < 0.01)),
                "only the additional placed reactor should increase demand for {item}: {:?}",
                report.findings);
        }
    }

    #[test]
    fn playthrough_validate_checks_manual_recipe_backed_reactor_without_a_plan() {
        let db = open_test_db(8);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Nuclear Power");
        insert_machine(&db, "f1", "Build_GeneratorNuclear_C", "Recipe_NuclearWaste_C");

        let report = validate_impl(&db, &gd).unwrap();
        assert!(kinds(&report).iter().any(|k| matches!(k,
            FindingKind::GeneratorFuelShort { item_id, demand_ipm, claimed_ipm, .. }
                if item_id == "Desc_Water_C"
                    && (*demand_ipm - 240.0).abs() < 0.01
                    && *claimed_ipm == 0.0)),
            "one manual reactor still needs its recipe water: {:?}", report.findings);
    }

    #[test]
    fn playthrough_validate_flags_generator_fuel_and_water_shortfall() {
        // End-to-end regression: a coal generator bank's fuel and water
        // draw never touched the raw-supply check, so a factory could
        // run 14 Coal Generators fed by nothing at all and validate
        // clean. Exercises the full command-layer wiring (claims_all +
        // water_groups_all + power_balance_impl's fuel_flows), not just
        // the pure check in isolation.
        let db = open_test_db(3);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Coal Power");
        db.with(|c| {
            crate::features::power::repo::power_gen_insert(
                c, "g1", "f1", "Build_GeneratorCoal_C", "Desc_Coal_C", 14, 100.0, None, NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let ks = kinds(&report);
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::GeneratorFuelShort { item_id, demand_ipm, claimed_ipm, .. }
                    if item_id == "Desc_Coal_C"
                        && (*demand_ipm - 210.0).abs() < 0.01
                        && *claimed_ipm == 0.0)),
            "missing coal shortfall: {:?}",
            report.findings
        );
        assert!(
            ks.iter().any(|k| matches!(k,
                FindingKind::GeneratorFuelShort { item_id, demand_ipm, claimed_ipm, .. }
                    if item_id == "Desc_Water_C"
                        && (*demand_ipm - 630.0).abs() < 0.01
                        && *claimed_ipm == 0.0)),
            "missing water shortfall: {:?}",
            report.findings
        );
    }

    #[test]
    fn playthrough_validate_flags_belt_segment_over_tier_cap() {
        // End-to-end regression for #48: at Tier 0 only Mk1 (60/min) is
        // unlocked, so planning Iron Ingot at 90/min (1:1 with raw ore)
        // produces a raw-ore segment the app never flagged as needing
        // more than one belt.
        let db = open_test_db(0);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Ingot Works");
        db.with(|c| {
            plan_repo::plan_targets_replace(
                c,
                "f1",
                &[plan_repo::PlanTargetRow {
                    item_id: "Desc_IronIngot_C".into(),
                    ipm: 90.0,
                    export_ipm: None,
                    sort_order: 0,
                }],
                NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let capacity: Vec<&Finding> =
            report.findings.iter().filter(|f| f.category == Category::Capacity).collect();
        assert_eq!(capacity.len(), 1, "got {capacity:?}");
        assert_eq!(capacity[0].severity, Severity::Info);
        assert!(
            matches!(&capacity[0].kind,
                FindingKind::SegmentOverBeltCapacity { item_id, belts_needed, .. }
                    if item_id == "Desc_OreIron_C" && *belts_needed == 2),
            "missing belt-capacity finding: {:?}",
            report.findings
        );
    }

    #[test]
    fn playthrough_validate_warns_when_one_machine_outruns_its_own_output_port() {
        // The reported repro, end-to-end through the real planner and
        // the recipe pin a player sets from the plan designer's picker:
        // Tier 3, 225/min of Screws on Steel Screws, which sizes to one
        // Constructor at 86.5% because a single machine covers 260. The
        // 225/min leaving it used to read as a note offering a second
        // belt — and you cannot attach two belts to one output port, so
        // an unbuildable plan passed a clean sweep. It has to be a
        // warning, and the only fixes are the clock or more machines.
        let db = open_test_db(3);
        let gd = GameData::from_bundled().unwrap();
        insert_factory(&db, "f1", "Iron Works");
        db.with(|c| alts_repo::alt_unlock(c, "Recipe_Alternate_Screw_2_C", NOW)).unwrap();
        db.with(|c| {
            plan_repo::plan_recipes_replace(
                c,
                "f1",
                &[("Desc_IronScrew_C".into(), "Recipe_Alternate_Screw_2_C".into())],
                NOW,
            )
        })
        .unwrap();
        db.with(|c| {
            plan_repo::plan_targets_replace(
                c,
                "f1",
                &[plan_repo::PlanTargetRow {
                    item_id: "Desc_IronScrew_C".into(),
                    ipm: 225.0,
                    export_ipm: None,
                    sort_order: 0,
                }],
                NOW,
            )
        })
        .unwrap();

        let report = validate_impl(&db, &gd).unwrap();
        let capacity: Vec<&Finding> =
            report.findings.iter().filter(|f| f.category == Category::Capacity).collect();
        assert_eq!(capacity.len(), 1, "got {capacity:?}");
        assert_eq!(capacity[0].severity, Severity::Warning);
        assert!(
            matches!(&capacity[0].kind,
                FindingKind::MachineOverPortCapacity {
                    item_id,
                    recipe_name,
                    machine_count,
                    per_machine_ipm,
                    capacity_ipm,
                    max_fitting_clock_pct,
                    machines_needed,
                    ..
                }
                    if item_id == "Desc_IronScrew_C"
                        && recipe_name == "Alternate: Steel Screws"
                        && *machine_count == 1
                        && (*per_machine_ipm - 225.0).abs() < 0.01
                        && (*capacity_ipm - 120.0).abs() < 0.01
                        && (*max_fitting_clock_pct - 46.153_846).abs() < 0.01
                        && *machines_needed == 2),
            "missing port-capacity warning: {:?}",
            report.findings
        );
    }
}
