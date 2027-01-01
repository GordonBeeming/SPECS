-- Physical floor edits are independent of the schematic and its regenerated machines.
CREATE TABLE factory_floor (
    factory_id  TEXT PRIMARY KEY NOT NULL REFERENCES factory(id) ON DELETE CASCADE,
    revision    INTEGER NOT NULL CHECK (revision > 0),
    layout_json TEXT NOT NULL
);

-- A playthrough can reuse the same build envelope at several factories.
CREATE TABLE floor_blueprint (
    id             TEXT PRIMARY KEY NOT NULL,
    revision       INTEGER NOT NULL CHECK (revision > 0),
    blueprint_json TEXT NOT NULL
);
