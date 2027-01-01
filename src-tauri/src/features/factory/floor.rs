//! Physical placement data. Machine and route identities refer to the derived
//! production graph, so saving or rebuilding that graph never rewrites a floor.

use std::collections::{BTreeMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tauri::State;

use crate::features::playthrough::state::ActivePlaythrough;
use crate::shared::db::playthrough_db::PlaythroughDb;
use crate::shared::error::{AppError, AppResult};
use crate::shared::gamedata::GameData;

const MAX_FLOORS: usize = 64;
const MAX_PLACEMENTS: usize = 16_384;
const MAX_WAYPOINTS: usize = 8_192;
const MAX_WAYPOINTS_PER_ROUTE: usize = 128;
const MAX_BLUEPRINTS: i64 = 128;
const MAX_COORDINATE_M: i32 = 100_000;
const MAX_BLUEPRINT_EDGE_M: f64 = 256.0;
const MAX_SAFE_REVISION: i64 = 9_007_199_254_740_991;
const INVALIDATED_PLAYTHROUGH: &str = "The active playthrough changed. Open the factory again.";
const STALE_FLOOR: &str = "The floor layout changed in another window. Reload it before saving.";
const STALE_BLUEPRINT: &str = "That blueprint changed in another window. Reload before saving.";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Floor {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Point {
    floor_id: String,
    x: i32,
    y: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Placement {
    #[serde(flatten)]
    point: Point,
    #[serde(skip_serializing_if = "Option::is_none")]
    rotation: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    blueprint_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum RoutingStrategy {
    Manifold,
    Balanced,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum PlacementDensity {
    Compact,
    Roomy,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct BalancerPlacement {
    id: String,
    input_count: u8,
    output_count: u8,
    mark: u8,
    #[serde(flatten)]
    point: Point,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum ManifoldSide {
    West,
    East,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ManifoldGroup {
    id: String,
    machine_ids: Vec<String>,
    spacing: u8,
    input_side: ManifoldSide,
    output_side: ManifoldSide,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FactoryFloorLayout {
    floors: Vec<Floor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    floor_height_m: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    design_tier: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    routing_strategy: Option<RoutingStrategy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    placement_density: Option<PlacementDensity>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    balancers: Vec<BalancerPlacement>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    groups: Vec<ManifoldGroup>,
    placements: BTreeMap<String, Placement>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    waypoints: BTreeMap<String, Vec<Point>>,
}

impl Default for FactoryFloorLayout {
    fn default() -> Self {
        Self {
            floors: vec![Floor {
                id: "ground".into(),
                name: "Ground floor".into(),
            }],
            floor_height_m: None,
            design_tier: None,
            routing_strategy: None,
            placement_density: None,
            balancers: Vec::new(),
            groups: Vec::new(),
            placements: BTreeMap::new(),
            waypoints: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FactoryFloorState {
    revision: i64,
    layout: FactoryFloorLayout,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Side {
    West,
    East,
    North,
    South,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct BlueprintEnvelope {
    id: String,
    name: String,
    building_id: String,
    width_m: f64,
    depth_m: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_side: Option<Side>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_side: Option<Side>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FloorBlueprint {
    #[serde(flatten)]
    envelope: BlueprintEnvelope,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<i64>,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::Invalid(message.into())
}

fn storage_error(error: impl std::fmt::Display) -> AppError {
    tracing::error!(%error, "physical factory floor storage");
    AppError::Internal("Could not access the saved factory floor or blueprint.".into())
}

fn decode<T: DeserializeOwned>(json: &str) -> AppResult<T> {
    serde_json::from_str(json).map_err(storage_error)
}

fn active_db(active: &ActivePlaythrough, expected_id: Option<&str>) -> AppResult<PlaythroughDb> {
    let (id, db) = active
        .snapshot()
        .ok_or_else(|| invalid("Open a playthrough to use the factory floor."))?;
    if expected_id.is_some_and(|expected| expected != id) {
        return Err(invalid(INVALIDATED_PLAYTHROUGH));
    }
    Ok(db)
}

fn factory_exists(conn: &Connection, id: &str) -> AppResult<()> {
    let found: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM factory WHERE id = ?)",
            [id],
            |row| row.get(0),
        )
        .map_err(storage_error)?;
    if !found {
        return Err(AppError::NotFound("That factory no longer exists.".into()));
    }
    Ok(())
}

fn valid_label(value: &str, max_chars: usize) -> bool {
    !value.is_empty()
        && value == value.trim()
        && value.chars().count() <= max_chars
        && !value.chars().any(char::is_control)
}

fn validate_point(point: &Point, floor_ids: &HashSet<&str>) -> AppResult<()> {
    if !floor_ids.contains(point.floor_id.as_str()) {
        return Err(invalid(
            "Every machine and route point must reference a floor that exists.",
        ));
    }
    if !(-MAX_COORDINATE_M..=MAX_COORDINATE_M).contains(&point.x)
        || !(-MAX_COORDINATE_M..=MAX_COORDINATE_M).contains(&point.y)
    {
        return Err(invalid(
            "Factory floor coordinates exceed the supported grid.",
        ));
    }
    Ok(())
}

fn validate_layout(layout: &FactoryFloorLayout) -> AppResult<()> {
    if layout
        .floor_height_m
        .is_some_and(|height| !(4..=48).contains(&height))
    {
        return Err(invalid("Floor spacing must be between 4 and 48 metres."));
    }
    if layout.design_tier.is_some_and(|tier| tier > 9) {
        return Err(invalid("Factory design tier must be between 0 and 9."));
    }
    if layout.balancers.len() > MAX_BLUEPRINTS as usize {
        return Err(invalid("This floor supports up to 128 conveyor balancers."));
    }
    if layout.floors.is_empty() || layout.floors.len() > MAX_FLOORS {
        return Err(invalid(format!(
            "A factory must have between 1 and {MAX_FLOORS} floors."
        )));
    }
    if layout.placements.len() > MAX_PLACEMENTS {
        return Err(invalid(format!(
            "A factory supports up to {MAX_PLACEMENTS} saved machine positions."
        )));
    }
    if layout.groups.len() > MAX_PLACEMENTS
        || layout
            .groups
            .iter()
            .map(|group| group.machine_ids.len())
            .sum::<usize>()
            > MAX_PLACEMENTS
    {
        return Err(invalid(format!(
            "A factory supports up to {MAX_PLACEMENTS} grouped machines."
        )));
    }
    if layout.waypoints.len() > MAX_WAYPOINTS
        || layout.waypoints.values().map(Vec::len).sum::<usize>() > MAX_WAYPOINTS
    {
        return Err(invalid(format!(
            "A factory supports up to {MAX_WAYPOINTS} route points."
        )));
    }

    let mut floor_ids = HashSet::new();
    for floor in &layout.floors {
        if !valid_label(&floor.name, 80)
            || !valid_label(&floor.id, 80)
            || !floor_ids.insert(floor.id.as_str())
        {
            return Err(invalid("Give each floor a name and a distinct identifier."));
        }
    }
    let mut module_ids = HashSet::new();
    for module in &layout.balancers {
        validate_point(&module.point, &floor_ids)?;
        if !valid_label(&module.id, 80)
            || !module_ids.insert(module.id.as_str())
            || !(1..=6).contains(&module.input_count)
            || !(1..=6).contains(&module.output_count)
            || !(1..=6).contains(&module.mark)
        {
            return Err(invalid(
                "A conveyor balancer has invalid ports, belt mark or identifier.",
            ));
        }
    }
    for (key, placement) in &layout.placements {
        validate_point(&placement.point, &floor_ids)?;
        if !valid_label(key, 256)
            || !matches!(placement.rotation.unwrap_or(0), 0 | 90 | 180 | 270)
            || placement
                .blueprint_id
                .as_deref()
                .is_some_and(|id| !valid_label(id, 80))
        {
            return Err(invalid(
                "A machine position has an invalid identifier or rotation.",
            ));
        }
    }
    let mut group_ids = HashSet::new();
    let mut grouped_machines = HashSet::new();
    for group in &layout.groups {
        if !valid_label(&group.id, 384)
            || !group_ids.insert(group.id.as_str())
            || !(1..=32).contains(&group.spacing)
            || group.machine_ids.is_empty()
            || group
                .machine_ids
                .iter()
                .any(|id| !valid_label(id, 256) || !grouped_machines.insert(id.as_str()))
        {
            return Err(invalid(
                "A manifold row needs a distinct identifier, 1 to 32 metres of spacing, and machines each assigned to one row.",
            ));
        }
    }
    for (route_key, points) in &layout.waypoints {
        if !valid_label(route_key, 512) || points.len() > MAX_WAYPOINTS_PER_ROUTE {
            return Err(invalid(
                "A route has an invalid identifier or too many points.",
            ));
        }
        for point in points {
            validate_point(point, &floor_ids)?;
        }
    }
    Ok(())
}

fn read_floor(conn: &Connection, id: &str) -> AppResult<FactoryFloorState> {
    factory_exists(conn, id)?;
    let stored: Option<(i64, String)> = conn
        .query_row(
            "SELECT revision, layout_json FROM factory_floor WHERE factory_id = ?",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(storage_error)?;
    match stored {
        Some((revision, json)) => Ok(FactoryFloorState {
            revision,
            layout: decode(&json)?,
        }),
        None => Ok(FactoryFloorState::default()),
    }
}

fn write_floor(
    conn: &mut Connection,
    factory_id: &str,
    expected_revision: i64,
    layout: FactoryFloorLayout,
) -> AppResult<FactoryFloorState> {
    validate_layout(&layout)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    let previous = read_floor(&tx, factory_id)?;
    // Retrying after a lost response can return the state already saved.
    if previous.layout == layout {
        return Ok(previous);
    }
    if previous.revision != expected_revision {
        return Err(invalid(STALE_FLOOR));
    }
    if previous.revision >= MAX_SAFE_REVISION {
        return Err(invalid("This floor has reached its maximum revision."));
    }

    let blueprint_ids: HashSet<_> = layout
        .placements
        .values()
        .filter_map(|position| position.blueprint_id.as_deref())
        .collect();
    if !blueprint_ids.is_empty() {
        let stored = read_blueprints(&tx)?;
        let known: HashSet<_> = stored
            .iter()
            .map(|blueprint| blueprint.envelope.id.as_str())
            .collect();
        if !blueprint_ids.is_subset(&known) {
            return Err(invalid(
                "One of the selected blueprints is missing from this playthrough.",
            ));
        }
    }

    let revision = previous.revision + 1;
    let json = serde_json::to_string(&layout).map_err(storage_error)?;
    tx.execute(
        "INSERT INTO factory_floor (factory_id, revision, layout_json) VALUES (?1, ?2, ?3)
         ON CONFLICT (factory_id) DO UPDATE SET revision = excluded.revision, layout_json = excluded.layout_json",
        params![factory_id, revision, json],
    ).map_err(storage_error)?;
    tx.commit().map_err(storage_error)?;
    Ok(FactoryFloorState { revision, layout })
}

fn read_blueprints(conn: &Connection) -> AppResult<Vec<FloorBlueprint>> {
    let mut stmt = conn
        .prepare("SELECT revision, blueprint_json FROM floor_blueprint ORDER BY id LIMIT ?")
        .map_err(storage_error)?;
    let rows = stmt
        .query_map([MAX_BLUEPRINTS], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(storage_error)?;
    let mut blueprints = Vec::new();
    for row in rows {
        let (revision, json) = row.map_err(storage_error)?;
        blueprints.push(FloorBlueprint {
            envelope: decode(&json)?,
            revision: Some(revision),
        });
    }
    blueprints.sort_by_key(|blueprint| blueprint.envelope.name.to_lowercase());
    Ok(blueprints)
}

fn write_blueprint(
    conn: &mut Connection,
    game_data: &GameData,
    blueprint: FloorBlueprint,
) -> AppResult<FloorBlueprint> {
    let FloorBlueprint {
        envelope,
        revision: expected_revision,
    } = blueprint;
    if !valid_label(&envelope.id, 80) || !valid_label(&envelope.name, 80) {
        return Err(invalid("Give the blueprint a name and an identifier."));
    }
    if game_data.building(&envelope.building_id).is_none() {
        return Err(invalid("Choose a known building for the blueprint."));
    }
    if !(1.0..=MAX_BLUEPRINT_EDGE_M).contains(&envelope.width_m)
        || !(1.0..=MAX_BLUEPRINT_EDGE_M).contains(&envelope.depth_m)
    {
        return Err(invalid(format!(
            "Blueprint width and depth must be between 1 and {MAX_BLUEPRINT_EDGE_M} metres."
        )));
    }
    // Match the floor renderer when a blueprint omits either face.
    let input_side = envelope.input_side.unwrap_or(Side::South);
    let output_side = envelope.output_side.unwrap_or(Side::North);
    if input_side == output_side {
        return Err(invalid(
            "Choose different sides for the blueprint's input and output.",
        ));
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    let previous: Option<(i64, String)> = tx
        .query_row(
            "SELECT revision, blueprint_json FROM floor_blueprint WHERE id = ?",
            [&envelope.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(storage_error)?;
    let revision = if let Some((version, json)) = previous {
        let previous_envelope: BlueprintEnvelope = decode(&json)?;
        if previous_envelope == envelope {
            return Ok(FloorBlueprint {
                envelope,
                revision: Some(version),
            });
        }
        if expected_revision != Some(version) {
            return Err(invalid(STALE_BLUEPRINT));
        }
        if previous_envelope.building_id != envelope.building_id {
            return Err(invalid(
                "Create a new blueprint to use a different building.",
            ));
        }
        if version >= MAX_SAFE_REVISION {
            return Err(invalid("This blueprint has reached its maximum revision."));
        }
        version + 1
    } else {
        if expected_revision.is_some() {
            return Err(invalid(STALE_BLUEPRINT));
        }
        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM floor_blueprint", [], |row| row.get(0))
            .map_err(storage_error)?;
        if count >= MAX_BLUEPRINTS {
            return Err(invalid(format!(
                "This playthrough already has {MAX_BLUEPRINTS} blueprints."
            )));
        }
        1
    };

    let json = serde_json::to_string(&envelope).map_err(storage_error)?;
    tx.execute(
        "INSERT INTO floor_blueprint (id, revision, blueprint_json) VALUES (?1, ?2, ?3)
         ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, blueprint_json = excluded.blueprint_json",
        params![envelope.id, revision, json],
    ).map_err(storage_error)?;
    tx.commit().map_err(storage_error)?;
    Ok(FloorBlueprint {
        envelope,
        revision: Some(revision),
    })
}

#[tauri::command]
pub fn get_factory_floor(
    active: State<ActivePlaythrough>,
    factory_id: String,
    playthrough_id: Option<String>,
) -> AppResult<FactoryFloorState> {
    let db = active_db(&active, playthrough_id.as_deref())?;
    db.with(|conn| read_floor(conn, &factory_id))
}

#[tauri::command]
pub fn save_factory_floor(
    active: State<ActivePlaythrough>,
    factory_id: String,
    revision: i64,
    layout: FactoryFloorLayout,
    playthrough_id: Option<String>,
) -> AppResult<FactoryFloorState> {
    let db = active_db(&active, playthrough_id.as_deref())?;
    db.with(|conn| write_floor(conn, &factory_id, revision, layout))
}

#[tauri::command]
pub fn list_floor_blueprints(
    active: State<ActivePlaythrough>,
    playthrough_id: Option<String>,
) -> AppResult<Vec<FloorBlueprint>> {
    let db = active_db(&active, playthrough_id.as_deref())?;
    db.with(|conn| read_blueprints(conn))
}

#[tauri::command]
pub fn save_floor_blueprint(
    active: State<ActivePlaythrough>,
    game_data: State<GameData>,
    blueprint: FloorBlueprint,
    playthrough_id: Option<String>,
) -> AppResult<FloorBlueprint> {
    let db = active_db(&active, playthrough_id.as_deref())?;
    db.with(|conn| write_blueprint(conn, &game_data, blueprint))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_factory_db() -> PlaythroughDb {
        let db = PlaythroughDb::open_in_memory().expect("migrate playthrough DB");
        db.with(|conn| {
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            for id in ["works", "mill"] {
                super::super::repo::factory_insert(
                    conn,
                    id,
                    id,
                    None,
                    None,
                    None,
                    "2027-01-01T00:00:00Z",
                )
                .unwrap();
            }
        });
        db
    }

    fn two_floor_layout() -> FactoryFloorLayout {
        serde_json::from_value(serde_json::json!({
            "floors":[{"id":"ground","name":"Ground floor"},{"id":"upper","name":"Upper floor"}],
            "placements": {"recipe:Desc_IronPlate_C:1":{"floorId":"upper","x":-4,"y":16}},
            "waypoints": {"iron-lift": [
                {"floorId":"ground","x":4,"y":8},
                {"floorId":"upper","x":4,"y":8}
            ]}
        }))
        .unwrap()
    }

    #[test]
    fn design_settings_and_manual_balancer_survive_json_round_trip() {
        let mut layout = two_floor_layout();
        layout.design_tier = Some(2);
        layout.routing_strategy = Some(RoutingStrategy::Manifold);
        layout.balancers.push(BalancerPlacement {
            id: "ore-balancer".into(),
            input_count: 2,
            output_count: 3,
            mark: 2,
            point: Point {
                floor_id: "ground".into(),
                x: 80,
                y: 24,
            },
        });
        validate_layout(&layout).unwrap();
        let saved = serde_json::to_string(&layout).unwrap();
        assert_eq!(
            serde_json::from_str::<FactoryFloorLayout>(&saved).unwrap(),
            layout
        );
        layout.design_tier = Some(10);
        assert!(validate_layout(&layout).is_err());
        layout.design_tier = Some(2);
        layout.balancers[0].point.floor_id = "missing".into();
        assert!(validate_layout(&layout).is_err());
    }

    #[test]
    fn saved_manifold_rows_round_trip_without_placement_overrides() {
        let db = open_factory_db();
        db.with(|conn| {
            let mut layout = two_floor_layout();
            assert!(layout.groups.is_empty());
            layout.groups.push(ManifoldGroup {
                id: "row:iron".into(),
                machine_ids: vec!["recipe:Desc_IronPlate_C:0".into()],
                spacing: 3,
                input_side: ManifoldSide::West,
                output_side: ManifoldSide::East,
            });

            write_floor(conn, "works", 0, layout.clone()).unwrap();
            assert_eq!(read_floor(conn, "works").unwrap().layout, layout);

            layout.groups[0].spacing = 0;
            assert!(validate_layout(&layout).is_err());
            layout.groups[0].spacing = 3;
            let mut duplicate = layout.groups[0].clone();
            duplicate.id = "row:duplicate".into();
            layout.groups.push(duplicate);
            assert!(validate_layout(&layout).is_err());
        });
    }

    #[test]
    fn existing_playthrough_migrates_without_replacing_its_schematic() {
        use crate::shared::db::migrations::{playthrough, run_playthrough_migrations};

        let mut conn = Connection::open_in_memory().unwrap();
        playthrough::migrations::runner()
            .set_target(refinery::Target::Version(17))
            .run(&mut conn)
            .unwrap();
        super::super::repo::factory_insert(
            &conn,
            "previous",
            "Previous factory",
            None,
            None,
            None,
            "2027-01-01T00:00:00Z",
        )
        .unwrap();
        crate::features::planner::repo::plan_layout_upsert(
            &conn,
            "previous",
            "recipe:Desc_IronPlate_C",
            16.0,
            32.0,
            "2027-01-01T00:00:00Z",
        )
        .unwrap();

        run_playthrough_migrations(&mut conn).unwrap();
        assert_eq!(
            read_floor(&conn, "previous").unwrap(),
            FactoryFloorState::default()
        );
        assert_eq!(
            crate::features::planner::repo::plan_layouts_for_factory(&conn, "previous").unwrap(),
            vec![("recipe:Desc_IronPlate_C".to_string(), 16.0, 32.0)],
        );
        assert_eq!(
            write_floor(&mut conn, "previous", 0, two_floor_layout())
                .unwrap()
                .revision,
            1
        );
    }

    #[test]
    fn physical_floor_round_trips_separately_from_schematic_and_other_factories() {
        let db = open_factory_db();
        db.with(|conn| {
            assert_eq!(
                read_floor(conn, "works").unwrap(),
                FactoryFloorState::default()
            );
            crate::features::planner::repo::plan_layout_upsert(
                conn,
                "works",
                "recipe:Desc_IronPlate_C",
                16.0,
                32.0,
                "2027-01-01T00:00:00Z",
            )
            .unwrap();

            let saved = write_floor(conn, "works", 0, two_floor_layout()).unwrap();
            assert_eq!(saved.revision, 1);
            assert_eq!(read_floor(conn, "works").unwrap(), saved);
            assert_eq!(
                read_floor(conn, "mill").unwrap(),
                FactoryFloorState::default()
            );
            assert_eq!(
                crate::features::planner::repo::plan_layouts_for_factory(conn, "works")
                    .unwrap()
                    .len(),
                1
            );
            assert_eq!(
                serde_json::to_value(saved).unwrap()["layout"]["placements"]
                    ["recipe:Desc_IronPlate_C:1"]["floorId"],
                "upper",
            );

            conn.execute("DELETE FROM factory WHERE id = 'works'", [])
                .unwrap();
            let saved_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM factory_floor", [], |row| row.get(0))
                .unwrap();
            assert_eq!(saved_count, 0);
        });
    }

    #[test]
    fn floor_edit_rejects_an_outdated_revision_but_allows_an_identical_retry() {
        let db = open_factory_db();
        db.with(|conn| {
            let original = two_floor_layout();
            assert_eq!(
                write_floor(conn, "works", 0, original.clone())
                    .unwrap()
                    .revision,
                1
            );
            assert_eq!(
                write_floor(conn, "works", 0, original.clone())
                    .unwrap()
                    .revision,
                1
            );
            let mut newer = original;
            newer.floors[1].name = "Assembly mezzanine".into();
            assert!(matches!(
                write_floor(conn, "works", 0, newer.clone()),
                Err(AppError::Invalid(message)) if message == STALE_FLOOR
            ));
            assert_eq!(
                write_floor(conn, "works", 1, newer.clone())
                    .unwrap()
                    .revision,
                2
            );
            assert_eq!(read_floor(conn, "works").unwrap().layout, newer);
        });
    }

    #[test]
    fn floor_spacing_round_trips_and_rejects_out_of_range_heights() {
        let db = open_factory_db();
        db.with(|conn| {
            let mut layout = two_floor_layout();
            assert_eq!(
                layout.floor_height_m, None,
                "older snapshots may omit spacing"
            );
            layout.floor_height_m = Some(24);
            let saved = write_floor(conn, "works", 0, layout.clone()).unwrap();
            assert_eq!(
                serde_json::to_value(&saved).unwrap()["layout"]["floorHeightM"],
                24
            );
            assert_eq!(read_floor(conn, "works").unwrap(), saved);

            for height in [-4, 3, 49] {
                layout.floor_height_m = Some(height);
                assert!(write_floor(conn, "works", saved.revision, layout.clone()).is_err());
            }
            assert_eq!(read_floor(conn, "works").unwrap(), saved);
        });
    }

    #[test]
    fn a_dangling_floor_or_blueprint_does_not_overwrite_saved_edits() {
        let db = open_factory_db();
        db.with(|conn| {
            let initial = two_floor_layout();
            write_floor(conn, "works", 0, initial.clone()).unwrap();
            let mut missing_floor = initial.clone();
            missing_floor.floors.pop();
            assert!(write_floor(conn, "works", 1, missing_floor).is_err());
            let mut missing_blueprint = initial.clone();
            missing_blueprint
                .placements
                .first_entry()
                .unwrap()
                .get_mut()
                .blueprint_id = Some("deleted-blueprint".into());
            assert!(write_floor(conn, "works", 1, missing_blueprint).is_err());
            assert_eq!(read_floor(conn, "works").unwrap().layout, initial);
        });
    }

    #[test]
    fn omitted_blueprint_faces_use_the_rendered_south_input_and_north_output() {
        let db = open_factory_db();
        let game_data = GameData::from_bundled().unwrap();
        db.with(|conn| {
            let blueprint: FloorBlueprint = serde_json::from_value(serde_json::json!({
                "id": "default-smelter",
                "name": "Default smelter",
                "buildingId": "Build_SmelterMk1_C",
                "widthM": 8,
                "depthM": 8
            }))
            .unwrap();
            for (input_side, output_side) in [(Some(Side::North), None), (None, Some(Side::South))] {
                let mut same_face = blueprint.clone();
                same_face.envelope.input_side = input_side;
                same_face.envelope.output_side = output_side;
                assert!(matches!(
                    write_blueprint(conn, &game_data, same_face),
                    Err(AppError::Invalid(message)) if message.contains("different sides")
                ));
            }

            let saved = write_blueprint(conn, &game_data, blueprint).unwrap();
            assert_eq!(saved.envelope.input_side, None);
            assert_eq!(saved.envelope.output_side, None);
        });
    }

    #[test]
    fn a_blueprint_can_be_reused_in_two_factories_and_preserves_concurrent_edits() {
        let db = open_factory_db();
        let game_data = GameData::from_bundled().unwrap();
        db.with(|conn| {
            let input: FloorBlueprint = serde_json::from_value(serde_json::json!({
                "id":"wide-smelter",
                "name":"Smelter on a foundation",
                "buildingId":"Build_SmelterMk1_C",
                "widthM":8,
                "depthM":8,
                "inputSide":"west",
                "outputSide":"east"
            }))
            .unwrap();
            let first = write_blueprint(conn, &game_data, input.clone()).unwrap();
            assert_eq!(first.revision, Some(1));
            assert_eq!(
                write_blueprint(conn, &game_data, input.clone()).unwrap(),
                first
            );

            let mut layout = two_floor_layout();
            layout
                .placements
                .first_entry()
                .unwrap()
                .get_mut()
                .blueprint_id = Some("wide-smelter".into());
            write_floor(conn, "works", 0, layout.clone()).unwrap();
            write_floor(conn, "mill", 0, layout.clone()).unwrap();

            let mut updated = first.clone();
            updated.envelope.depth_m = 9.5;
            let updated = write_blueprint(conn, &game_data, updated).unwrap();
            assert_eq!(updated.revision, Some(2));
            let mut conflicting = first;
            conflicting.envelope.width_m = 11.0;
            assert!(matches!(
                write_blueprint(conn, &game_data, conflicting),
                Err(AppError::Invalid(message)) if message == STALE_BLUEPRINT
            ));
            assert_eq!(read_blueprints(conn).unwrap(), vec![updated]);
            assert_eq!(read_floor(conn, "works").unwrap().layout, layout);
            assert_eq!(read_floor(conn, "mill").unwrap().layout, layout);
        });
    }

    #[test]
    fn stale_playthrough_reads_or_writes_cannot_cross_between_imported_copies() {
        let active = ActivePlaythrough::empty();
        active.set("second-playthrough".into(), open_factory_db());
        assert!(matches!(
            active_db(&active, Some("first-playthrough")),
            Err(AppError::Invalid(message)) if message == INVALIDATED_PLAYTHROUGH
        ));
        assert!(active_db(&active, Some("second-playthrough")).is_ok());
    }
}
