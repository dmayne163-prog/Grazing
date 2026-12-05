import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";

mkdirSync(config.dataDir, { recursive: true });
const file = join(config.dataDir, "grazing.db");

export const db = new Database(file);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','viewer')),
  created_at    INTEGER NOT NULL,
  last_login    INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  label      TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Sign-ins, account changes and anything else worth being able to look back on.
CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,
  source   TEXT    NOT NULL,
  kind     TEXT    NOT NULL,
  severity TEXT    NOT NULL,
  message  TEXT    NOT NULL,
  value    TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);

-- The farm map. One row per paddock, fence, water point and so on, holding its
-- current state. Geometry is GeoJSON in WGS84 (lon/lat), the same as every
-- source it is imported from and every map library that draws it.
--
-- Rows are never deleted, only marked. Grazing history will refer to paddocks
-- by id, and a paddock that was merged or removed years ago still has to
-- resolve when its old mob movements are read back.
CREATE TABLE IF NOT EXISTS features (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT    NOT NULL,
  name       TEXT    NOT NULL DEFAULT '',
  subtype    TEXT,
  props      TEXT    NOT NULL DEFAULT '{}',
  geometry   TEXT    NOT NULL,
  -- Derived from the geometry on every save, so lists and stocking rates never
  -- have to recompute them. Area for polygons, length for lines.
  area_ha    REAL,
  length_m   REAL,
  rev        INTEGER NOT NULL DEFAULT 1,
  -- Where it came from: "drawn", "import:<id>", "split:<parent id>".
  source     TEXT    NOT NULL,
  parent_id  INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_features_kind ON features(kind) WHERE deleted_at IS NULL;

-- Every version of every feature, appended on each change. This is what lets a
-- paddock's area be known *as it was* on a given date once it has been
-- subdivided — a stocking rate from 2023 has to use the 2023 fence line — and
-- it is also the undo history for a bad edit.
CREATE TABLE IF NOT EXISTS feature_revisions (
  feature_id INTEGER NOT NULL,
  rev        INTEGER NOT NULL,
  ts         INTEGER NOT NULL,
  username   TEXT,
  action     TEXT    NOT NULL,
  kind       TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  subtype    TEXT,
  props      TEXT    NOT NULL,
  geometry   TEXT    NOT NULL,
  area_ha    REAL,
  length_m   REAL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (feature_id, rev),
  FOREIGN KEY (feature_id) REFERENCES features(id)
);

-- An uploaded map file, parsed and held for review before anything is written
-- to the map. The parsed shapes live here so "import" can act on exactly what
-- was previewed rather than re-parsing a file the browser may no longer have.
CREATE TABLE IF NOT EXISTS imports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  username     TEXT,
  filename     TEXT    NOT NULL,
  format       TEXT    NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN ('preview','committed','discarded')),
  payload      TEXT    NOT NULL,
  committed_at INTEGER,
  created_ids  TEXT
);

-- A mob: a group of animals managed together. What it *is* lives here; where
-- it is, how many and how heavy are not stored on the row but worked out from
-- its events, so the state on any past date can be reconstructed — which
-- stocking-rate history and pasture projections both depend on.
CREATE TABLE IF NOT EXISTS mobs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  species      TEXT    NOT NULL DEFAULT 'Cattle',
  breed        TEXT,
  age_class    TEXT,
  -- 'female', 'male', 'steer', or null where the class does not say
  -- (weaners, yearlings) and nobody has recorded it.
  sex          TEXT,
  tag_colour   TEXT,
  management_tag TEXT,
  origin       TEXT,
  birth_date   TEXT,
  description  TEXT,
  -- Null for the property's own stock; the owner's name for agistment cattle,
  -- which graze here but are not part of the herd's numbers or value.
  owner        TEXT,
  data         TEXT    NOT NULL DEFAULT '{}',
  source       TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  closed_at    INTEGER
);

-- Everything that happens to a mob, dated. Current state is these folded up
-- in date order:
--   opening  sets head and location, the starting point of an imported mob
--   move     sets location (one or more paddocks, gates open between them)
--   weigh    records an average weight and optionally an assumed daily gain
--   count    corrects head without a sale or death
--   purchase / sale / death / transfer  change head by head_change
CREATE TABLE IF NOT EXISTS mob_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mob_id      INTEGER NOT NULL,
  date        TEXT    NOT NULL,
  kind        TEXT    NOT NULL,
  head        INTEGER,
  head_change INTEGER,
  weight_kg   REAL,
  adg_kg      REAL,
  paddock_ids TEXT,
  data        TEXT    NOT NULL DEFAULT '{}',
  source      TEXT    NOT NULL,
  username    TEXT,
  created_at  INTEGER NOT NULL,
  FOREIGN KEY (mob_id) REFERENCES mobs(id)
);
CREATE INDEX IF NOT EXISTS idx_mob_events_mob ON mob_events(mob_id, date);

-- Gates opening and closing, dated. A gate joins two paddocks; opening it
-- gives every mob on either side access to both, which is recorded as moves on
-- those mobs in the same action (same batch), so undoing the one undoes all.
CREATE TABLE IF NOT EXISTS gate_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  gate_id    INTEGER NOT NULL,
  paddock_a  INTEGER NOT NULL,
  paddock_b  INTEGER NOT NULL,
  state      TEXT    NOT NULL CHECK (state IN ('open','closed')),
  date       TEXT    NOT NULL,
  time       TEXT,
  note       TEXT,
  batch      TEXT    NOT NULL,
  username   TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_events_gate ON gate_events(gate_id, date);

-- Individual animals. The EID is the identity where there is one (stored as
-- 15 digits, no spaces); the management (visual) tag and NLIS number are
-- searchable too. Head counts stay with the mob: an animal record adds detail
-- underneath it, it does not replace it.
CREATE TABLE IF NOT EXISTS animals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  eid         TEXT UNIQUE,
  tag         TEXT,
  nlis        TEXT,
  sex         TEXT,
  breed       TEXT,
  birth_date  TEXT,
  origin      TEXT,
  -- Alive, dead or sold is not stored here: it is worked out from the
  -- animal's events, so undoing a recorded death brings it back to life.
  data        TEXT    NOT NULL DEFAULT '{}',
  source      TEXT    NOT NULL,
  batch       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_animals_tag ON animals(tag COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_animals_nlis ON animals(nlis);

-- Everything that happens to one animal, dated:
--   join / leave  it enters or leaves a mob (mob_id) — which is what places it
--                 in paddocks, through that mob's own history
--   weigh         a weight (weight_kg), from a session or entered by hand
--   score         a condition score
--   note          free text
--   death / sale  and it is no longer on hand
CREATE TABLE IF NOT EXISTS animal_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  animal_id  INTEGER NOT NULL,
  date       TEXT    NOT NULL,
  time       TEXT,
  kind       TEXT    NOT NULL,
  mob_id     INTEGER,
  weight_kg  REAL,
  score      REAL,
  text       TEXT,
  session_id INTEGER,
  data       TEXT    NOT NULL DEFAULT '{}',
  source     TEXT    NOT NULL,
  batch      TEXT,
  username   TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (animal_id) REFERENCES animals(id)
);
CREATE INDEX IF NOT EXISTS idx_animal_events_animal ON animal_events(animal_id, date);
CREATE INDEX IF NOT EXISTS idx_animal_events_mob ON animal_events(mob_id);
CREATE INDEX IF NOT EXISTS idx_animal_events_batch ON animal_events(batch);

-- A weighing or processing session from the scales (Gallagher TSi, TWR-5,
-- APS), kept so each weight can say where it came from.
CREATE TABLE IF NOT EXISTS weigh_sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  date         TEXT    NOT NULL,
  source       TEXT    NOT NULL,
  filename     TEXT,
  animal_count INTEGER NOT NULL,
  mob_id       INTEGER,
  batch        TEXT,
  username     TEXT,
  created_at   INTEGER NOT NULL
);

-- Rain gauges, optionally tied to a point on the map.
CREATE TABLE IF NOT EXISTS rain_gauges (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  feature_id INTEGER,
  notes      TEXT,
  created_at INTEGER NOT NULL
);

-- One reading from one gauge. The date is the day the rain is booked to and
-- time is when the gauge was read, where known. Readings are kept exactly as
-- entered; the 9am rain-day convention SILO and the BOM use is applied when
-- comparing, not by rewriting what was recorded.
CREATE TABLE IF NOT EXISTS rain_readings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  gauge_id   INTEGER NOT NULL,
  date       TEXT    NOT NULL,
  time       TEXT,
  mm         REAL    NOT NULL,
  note       TEXT,
  source     TEXT    NOT NULL,
  username   TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (gauge_id) REFERENCES rain_gauges(id)
);
CREATE INDEX IF NOT EXISTS idx_rain_date ON rain_readings(date);

-- Kill sheets from the processor (Hewitt's assessment sheet and invoice), one
-- row per carcase. Kept whole, matched to an animal or not: the carcase
-- weights are what Ruminati's production figures and the audits rest on.
CREATE TABLE IF NOT EXISTS kill_sheets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice    TEXT,
  date       TEXT    NOT NULL,     -- processing (kill) date
  left_date  TEXT    NOT NULL,     -- the day they left the property
  plant      TEXT,
  pic        TEXT,
  vendor     TEXT,
  filename   TEXT,
  head       INTEGER NOT NULL,
  hscw_kg    REAL    NOT NULL,
  value      REAL,
  batch      TEXT,
  username   TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kill_sheet_rows (
  sheet_id     INTEGER NOT NULL,
  body         TEXT,
  animal_id    INTEGER,
  eid          TEXT,
  sex          TEXT,
  teeth        INTEGER,
  fat_mm       REAL,
  hscw_kg      REAL    NOT NULL,
  msa_index    REAL,
  price_per_kg REAL,
  value        REAL,
  live_kg      REAL,               -- its last liveweight within 30 days before the kill
  dressing_pct REAL,
  grading      TEXT,               -- the sheet's other columns, by heading
  batch        TEXT
);
CREATE INDEX IF NOT EXISTS idx_kill_rows_sheet ON kill_sheet_rows(sheet_id);
CREATE INDEX IF NOT EXISTS idx_kill_rows_animal ON kill_sheet_rows(animal_id);

-- NLIS movement reports for the PIC, tag by tag: moved off (to a PIC) and
-- moved on (from one). Kept whether or not the app knows the animal.
CREATE TABLE IF NOT EXISTS nlis_movements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  direction  TEXT    NOT NULL,   -- 'off' or 'on'
  eid        TEXT,
  nlis_id    TEXT,
  pic        TEXT,               -- destination (off) or source (on)
  nvd        TEXT,
  date       TEXT    NOT NULL,
  animal_id  INTEGER,
  filename   TEXT,
  batch      TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nlis_eid ON nlis_movements(eid);

-- Records undone in the app that had changed a head count, kept whole (as
-- JSON) from the moment of undoing, so the head count register still shows
-- them. Undo deletes from mob_events; this is the audit trail of that.
CREATE TABLE IF NOT EXISTS undone_mob_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  event     TEXT    NOT NULL,
  undone_by TEXT,
  undone_at INTEGER NOT NULL
);

-- Notes added to a mob record after the fact: an explanation found later for
-- a count that didn't add up. Only ever added to, never changed.
CREATE TABLE IF NOT EXISTS mob_event_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id   INTEGER NOT NULL,
  text       TEXT    NOT NULL,
  username   TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mob_event_notes ON mob_event_notes(event_id);

-- Tips counted by the automatic gauge, as the Cerbo GX's pulse meter reported
-- them: when the count went up, and by how much. Each rain day's reading for
-- that gauge is summed from these, so a deleted reading is rebuilt, not lost.
CREATE TABLE IF NOT EXISTS rain_tips (
  ts    INTEGER NOT NULL,   -- ms, when the new count arrived
  tips  INTEGER NOT NULL,
  count INTEGER NOT NULL    -- the Cerbo's running count after these tips
);
CREATE INDEX IF NOT EXISTS idx_rain_tips_ts ON rain_tips(ts);

-- SILO's gridded daily climate (0.05°, about 5 km) for each grid point that
-- has a paddock in it. Kept apart from rain_readings on purpose: SILO is an
-- estimate interpolated from BOM stations, the gauges are what fell here.
CREATE TABLE IF NOT EXISTS climate_cells (
  cell        TEXT PRIMARY KEY,        -- "lat,lon" to two decimals
  lat         REAL NOT NULL,
  lon         REAL NOT NULL,
  elevation_m REAL,
  first_date  TEXT,
  last_date   TEXT,
  fetched_at  INTEGER,
  error       TEXT
);
CREATE TABLE IF NOT EXISTS climate_daily (
  cell  TEXT NOT NULL,
  date  TEXT NOT NULL,
  rain  REAL,     -- mm, the 24 h to 9 am on this date
  tmax  REAL,     -- °C
  tmin  REAL,     -- °C
  evap  REAL,     -- class A pan, mm
  et0   REAL,     -- FAO56 short-crop reference evapotranspiration, mm
  PRIMARY KEY (cell, date)
) WITHOUT ROWID;

-- Pasture biomass readings: total standing dry matter (TSDM, kg/ha) from Cibo
-- Labs' satellite estimates. feature_id 0 means the whole farm as Cibo has it
-- registered; otherwise it is the paddock. A re-import of the same report
-- updates the same rows, so reports overlapping in time never double up.
-- Updates sent to the owners of agisted cattle (copied into an email by hand):
-- what was sent, and the newest mob record it covered, so the next update
-- starts after it.
CREATE TABLE IF NOT EXISTS owner_reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mob_id      INTEGER NOT NULL,
  owner       TEXT    NOT NULL,
  last_event  INTEGER NOT NULL,
  report      TEXT    NOT NULL,   -- the figures sent, as JSON
  username    TEXT,
  sent_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_reports_mob ON owner_reports(mob_id, sent_at);

CREATE TABLE IF NOT EXISTS pasture_obs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  feature_id  INTEGER NOT NULL DEFAULT 0,
  date        TEXT    NOT NULL,
  source      TEXT    NOT NULL,         -- e.g. "cibo-farm-report"
  tsdm_mean   REAL,
  tsdm_p10    REAL,
  tsdm_p25    REAL,
  tsdm_p50    REAL,
  tsdm_p75    REAL,
  tsdm_p90    REAL,
  growth      REAL,                     -- kg/ha grown since the previous reading
  ref_p25     REAL,                     -- Cibo's reference area around the farm
  ref_p50     REAL,
  ref_p75     REAL,
  rain        REAL,                     -- Cibo's own monthly rain figure, mm
  import_file TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (feature_id, date, source)
);

-- Changes made on a phone out of signal and sent later. Each carries an id
-- made on the phone; the answer is kept, so if the signal drops after the
-- server saved a change but before the phone heard back, sending it again
-- returns the same answer rather than saving it twice.
CREATE TABLE IF NOT EXISTS offline_requests (
  id         TEXT    PRIMARY KEY,
  method     TEXT    NOT NULL,
  path       TEXT    NOT NULL,
  status     INTEGER NOT NULL,
  response   TEXT,
  username   TEXT,
  created_at INTEGER NOT NULL
);

-- Notes from the paddock: on a paddock, water point or anything else on the
-- map, or on a mob; with a photo if one was taken (kept in DATA_DIR/photos).
CREATE TABLE IF NOT EXISTS field_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  target      TEXT    NOT NULL,         -- 'feature' or 'mob'
  target_id   INTEGER NOT NULL,
  date        TEXT    NOT NULL,
  time        TEXT,
  text        TEXT    NOT NULL DEFAULT '',
  photo       TEXT,                     -- file name in DATA_DIR/photos
  username    TEXT,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_field_notes_target ON field_notes(target, target_id);

-- Optiweigh's sessions: each a deployment of a walk-over unit with one mob.
-- A session is assigned to the mob it's with, so its animals and weights
-- follow that mob; or kept as a record only, the weights on each animal and
-- nothing else (every session that ended before the link was switched on).
-- Unassigned sessions are held: their weights wait until they're assigned.
CREATE TABLE IF NOT EXISTS optiweigh_sessions (
  session_id  INTEGER PRIMARY KEY,
  name        TEXT,
  start_date  TEXT,
  end_date    TEXT,
  status      TEXT,
  mob_id      INTEGER,
  record_only INTEGER NOT NULL DEFAULT 0,
  synced_to   TEXT,                       -- the last day its weights have been brought in
  assigned_by TEXT,
  updated_at  INTEGER NOT NULL
);

-- What the scales recorded about each animal in a session beyond its weight:
-- the reader's draft and every data field (the TWR-5's name for APS's traits
-- and activities) — "Sending to Hewitt Foods = Yes", "7in1 vacc", and so on.
-- Reports filter on these.
CREATE TABLE IF NOT EXISTS session_fields (
  session_id INTEGER NOT NULL,
  animal_id  INTEGER NOT NULL,
  field      TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  batch      TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_fields_field ON session_fields(field, value);
CREATE INDEX IF NOT EXISTS idx_session_fields_animal ON session_fields(animal_id);

-- Saved report setups: the filters, columns and dressing % of a report run again and again.
CREATE TABLE IF NOT EXISTS report_presets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  spec       TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Crops planted on the cultivation paddocks: when, what, the seeding and
-- fertiliser rates, and when it's ready to graze. The rotation planner leaves
-- a paddock out until its newest planting is ready.
CREATE TABLE IF NOT EXISTS plantings (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  feature_id  INTEGER NOT NULL,
  sown_on     TEXT    NOT NULL,
  crop        TEXT    NOT NULL,         -- the crops' names joined, "Oats + Vetch"
  crops       TEXT,                     -- JSON [{crop, rate_kg_ha}]: each crop in the mix and its seeding rate
  rate_kg_ha  REAL,                     -- the total seeding rate
  fertiliser  TEXT,
  ready_on    TEXT,
  note        TEXT,
  username    TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_plantings_feature ON plantings(feature_id, sown_on);

-- Feed checks: what was seen in a paddock, as a rating or a kg/ha estimate.
-- The pasture model starts the paddock from the newest one when it's newer
-- than the last Cibo reading.
CREATE TABLE IF NOT EXISTS feed_checks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  feature_id  INTEGER NOT NULL,
  checked_on  TEXT    NOT NULL,
  rating      TEXT,                     -- eaten | short | fair | plenty, or null for a kg/ha estimate alone
  kg_ha       REAL    NOT NULL,
  note        TEXT,
  username    TEXT,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_feed_checks_feature ON feed_checks(feature_id, checked_on);

-- Paddock cameras: an NVR channel and the paddock it looks over.
CREATE TABLE IF NOT EXISTS cameras (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel     INTEGER NOT NULL,
  name        TEXT    NOT NULL,
  feature_id  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
-- One picture a day from each camera: the file is DATA_DIR/cameras/<file>.
CREATE TABLE IF NOT EXISTS camera_shots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  camera_id   INTEGER NOT NULL,
  feature_id  INTEGER NOT NULL,
  taken_on    TEXT    NOT NULL,
  taken_at    INTEGER NOT NULL,
  file        TEXT    NOT NULL,
  bytes       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_camera_shots ON camera_shots(feature_id, taken_on);

-- Sentinel-2: one row per paddock per satellite pass, the average of each colour
-- band over the pixels seen clearly. The satellite estimate is worked out from
-- these, so the model can be refitted without fetching the imagery again.
CREATE TABLE IF NOT EXISTS sentinel_bands (
  feature_id  INTEGER NOT NULL,
  date        TEXT    NOT NULL,
  pixels      INTEGER NOT NULL,         -- 40 m pixels inside the paddock
  seen        INTEGER NOT NULL,         -- of those, inside the satellite's swath
  clear       INTEGER NOT NULL,         -- of those, free of cloud and shadow
  bands       TEXT,                     -- JSON band averages; null when nothing was clear
  scene       TEXT,
  fetched_at  INTEGER NOT NULL,
  PRIMARY KEY (feature_id, date)
);
-- The passes already looked at; an incomplete one is tried again for a few days.
CREATE TABLE IF NOT EXISTS sentinel_passes (
  date        TEXT PRIMARY KEY,
  scenes      TEXT    NOT NULL,
  complete    INTEGER NOT NULL,
  fetched_at  INTEGER NOT NULL
);

-- Small key/value settings changed from the app rather than the environment.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

/*
 * Columns added after the first release. SQLite has no ADD COLUMN IF NOT
 * EXISTS, so each is checked for first.
 */
{
  const cols = (db.pragma("table_info(mob_events)") as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes("time")) {
    // "HH:MM", local. Orders events within a day; null where only the date is known.
    db.exec("ALTER TABLE mob_events ADD COLUMN time TEXT");
    // Imported AgriWebb history kept its observation time in data.at.
    db.exec(`UPDATE mob_events SET time = substr(json_extract(data, '$.at'), 12, 5)
             WHERE time IS NULL AND json_extract(data, '$.at') IS NOT NULL`);
  }
  if (!cols.includes("batch")) {
    // Everything recorded by one action shares a batch, which is what undo removes.
    db.exec("ALTER TABLE mob_events ADD COLUMN batch TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_mob_events_batch ON mob_events(batch)");
  }
  const mobCols = (db.pragma("table_info(mobs)") as Array<{ name: string }>).map((c) => c.name);
  if (!mobCols.includes("batch")) {
    // Set on a mob created by an action (a draft), so undoing it removes the mob too.
    db.exec("ALTER TABLE mobs ADD COLUMN batch TEXT");
  }
  // PastureKey's paddock readings carry more than the farm report does.
  const pastureCols = (db.pragma("table_info(pasture_obs)") as Array<{ name: string }>).map((c) => c.name);
  for (const [col, type] of [
    ["tsdm_error", "REAL"],          // ± kg/ha on the median
    ["change_rate", "REAL"],         // kg/ha a day
    ["captured_pct", "REAL"],        // how much of the paddock the satellite saw clearly
    ["green", "REAL"],               // green (growing) part of the TSDM, kg/ha
    ["green_change_rate", "REAL"],
    ["dead", "REAL"],                // dead (dry) part of the TSDM, kg/ha
    ["fc_green", "REAL"],            // ground cover: green, dead and bare, % of the paddock
    ["fc_dead", "REAL"],
    ["fc_bare", "REAL"],
    ["signal", "TEXT"],              // Cibo's signal strength for the figure: good, low or poor
  ] as const) {
    if (!pastureCols.includes(col)) db.exec(`ALTER TABLE pasture_obs ADD COLUMN ${col} ${type}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_pasture_feature ON pasture_obs(feature_id, date)");
  // A gate opening worked out after the fact from the pasture readings, not
  // recorded at the time: likely, but inferred, and shown as such.
  const gateCols = (db.pragma("table_info(gate_events)") as Array<{ name: string }>).map((c) => c.name);
  if (!gateCols.includes("inferred")) db.exec("ALTER TABLE gate_events ADD COLUMN inferred INTEGER NOT NULL DEFAULT 0");
  // A planting can be a mix of crops, each with its own seeding rate.
  const plantingCols = (db.pragma("table_info(plantings)") as Array<{ name: string }>).map((c) => c.name);
  if (!plantingCols.includes("crops")) db.exec("ALTER TABLE plantings ADD COLUMN crops TEXT");
  // A turning (PTZ) camera: the saved position on the NVR it's turned to for this paddock.
  const cameraCols = (db.pragma("table_info(cameras)") as Array<{ name: string }>).map((c) => c.name);
  if (!cameraCols.includes("preset")) db.exec("ALTER TABLE cameras ADD COLUMN preset INTEGER");
  // The box of open grass the greenness is read from: JSON [left, top, right, bottom], fractions of the picture.
  if (!cameraCols.includes("roi")) db.exec("ALTER TABLE cameras ADD COLUMN roi TEXT");
  // The day a fixed camera was last moved or re-aimed: pictures before it are kept but not scored.
  if (!cameraCols.includes("moved_on")) db.exec("ALTER TABLE cameras ADD COLUMN moved_on TEXT");
  // Each picture's greenness (green share of the light in that box), and the box it was read from.
  const shotCols = (db.pragma("table_info(camera_shots)") as Array<{ name: string }>).map((c) => c.name);
  // from_recording: 1 for a picture taken afterwards from the NVR's recordings (filling in past days).
  // sig: a small edge thumbnail of the whole picture, for spotting the day a camera was moved.
  for (const [col, type] of [["gcc", "REAL"], ["gcc_ok", "INTEGER"], ["gcc_why", "TEXT"], ["gcc_roi", "TEXT"], ["from_recording", "INTEGER"], ["sig", "BLOB"]] as const) {
    if (!shotCols.includes(col)) db.exec(`ALTER TABLE camera_shots ADD COLUMN ${col} ${type}`);
  }
}

/* --------------------------------- events -------------------------------- */

export interface EventRow {
  id: number;
  ts: number;
  source: string;
  kind: string;
  severity: "info" | "warn" | "crit" | "good";
  message: string;
  value: string | null;
}

export function addEvent(e: Omit<EventRow, "id">) {
  db.prepare(
    "INSERT INTO events (ts, source, kind, severity, message, value) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(e.ts, e.source, e.kind, e.severity, e.message, e.value);
}

export function getEvents(limit: number): EventRow[] {
  return db.prepare("SELECT * FROM events ORDER BY ts DESC LIMIT ?").all(limit) as EventRow[];
}

/* -------------------------------- settings ------------------------------- */

export function getSetting(key: string): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string) {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

/* --------------------------------- users --------------------------------- */

export type Role = "admin" | "viewer";

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  created_at: number;
  last_login: number | null;
}

export function countUsers(): number {
  return (db.prepare("SELECT COUNT(*) n FROM users").get() as { n: number }).n;
}

export function getUserByName(username: string): UserRow | null {
  return (db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined) ?? null;
}

export function getUserById(id: number): UserRow | null {
  return (db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined) ?? null;
}

export function listUsers(): UserRow[] {
  return db.prepare("SELECT * FROM users ORDER BY role, username").all() as UserRow[];
}

export function createUser(username: string, passwordHash: string, role: Role): number {
  const r = db.prepare(
    "INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)"
  ).run(username, passwordHash, role, Date.now());
  return Number(r.lastInsertRowid);
}

export function setUserPassword(id: number, passwordHash: string) {
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, id);
}

export function setUserRole(id: number, role: Role) {
  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
}

export function markLogin(id: number) {
  db.prepare("UPDATE users SET last_login = ? WHERE id = ?").run(Date.now(), id);
}

export function deleteUser(id: number) {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
}

export function countAdmins(): number {
  return (db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin'").get() as { n: number }).n;
}

/* -------------------------------- sessions ------------------------------- */

export interface SessionRow {
  token: string;
  user_id: number;
  created_at: number;
  expires_at: number;
  label: string | null;
}

export function createSession(token: string, userId: number, expiresAt: number, label: string | null) {
  db.prepare(
    "INSERT INTO sessions (token, user_id, created_at, expires_at, label) VALUES (?, ?, ?, ?, ?)"
  ).run(token, userId, Date.now(), expiresAt, label);
}

export function getSession(token: string): SessionRow | null {
  return (db.prepare("SELECT * FROM sessions WHERE token = ?").get(token) as SessionRow | undefined) ?? null;
}

export function deleteSession(token: string) {
  db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
}

export function deleteExpiredSessions(): number {
  return db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now()).changes;
}

export function touchSession(token: string, expiresAt: number) {
  db.prepare("UPDATE sessions SET expires_at = ? WHERE token = ?").run(expiresAt, token);
}

export function listSessionsForUser(userId: number): SessionRow[] {
  return db.prepare(
    "SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC"
  ).all(userId) as SessionRow[];
}

/**
 * Ends every session for a user, optionally sparing the one making the
 * request — the lever to pull when a phone is lost or a password is suspected.
 */
export function deleteSessionsForUser(userId: number, exceptToken?: string): number {
  if (exceptToken) {
    return db.prepare("DELETE FROM sessions WHERE user_id = ? AND token != ?")
      .run(userId, exceptToken).changes;
  }
  return db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId).changes;
}

export function checkpointWal() {
  db.pragma("wal_checkpoint(PASSIVE)");
}
