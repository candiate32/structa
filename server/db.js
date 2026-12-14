// SQLite storage using Node's built-in driver (node:sqlite). No native build step.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DB_PATH = process.env.STRUCTA_DB || resolve(root, 'data', 'structa.db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  client TEXT,
  city TEXT,
  start_date TEXT,
  end_date TEXT,
  budget REAL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('planning','active','on_hold','completed'))
);

-- Company -> Project -> Tower -> Floor -> Zone
CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  tower TEXT NOT NULL,
  floor INTEGER NOT NULL,
  zone TEXT NOT NULL DEFAULT 'All',
  UNIQUE (project_id, tower, floor, zone)
);

CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  std_rate REAL DEFAULT 0,
  reorder_level REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT,
  phone TEXT,
  gstin TEXT,
  city TEXT,
  rating INTEGER DEFAULT 3
);

CREATE TABLE IF NOT EXISTS contractors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  trade TEXT,
  phone TEXT,
  day_rate REAL DEFAULT 0
);

-- Bill of Quantities. material_id + material_per_unit tie a BOQ item to what it consumes
-- (e.g. 1 m3 blockwork = 80 blocks), which is how remaining work becomes material need.
CREATE TABLE IF NOT EXISTS boq_items (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  description TEXT NOT NULL,
  trade TEXT,
  unit TEXT NOT NULL,
  planned_qty REAL NOT NULL DEFAULT 0,
  rate REAL NOT NULL DEFAULT 0,
  material_id INTEGER REFERENCES materials(id),
  material_per_unit REAL DEFAULT 0,
  UNIQUE (project_id, code)
);

-- Schedule: one row per activity at a location.
CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  boq_item_id INTEGER REFERENCES boq_items(id) ON DELETE SET NULL,
  contractor_id INTEGER REFERENCES contractors(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  trade TEXT,
  planned_qty REAL DEFAULT 0,
  done_qty REAL DEFAULT 0,
  progress REAL NOT NULL DEFAULT 0,
  planned_start TEXT,
  planned_end TEXT,
  actual_start TEXT,
  actual_end TEXT,
  forecast_end TEXT,
  status TEXT NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started','in_progress','completed','on_hold'))
);

CREATE TABLE IF NOT EXISTS site_updates (
  id INTEGER PRIMARY KEY,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT 'web',
  sender TEXT,
  raw_text TEXT NOT NULL,
  received_at TEXT NOT NULL,
  parser TEXT,
  parsed_json TEXT,
  actions_json TEXT,
  activity_id INTEGER REFERENCES activities(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','needs_review','ignored'))
);

CREATE TABLE IF NOT EXISTS progress_log (
  id INTEGER PRIMARY KEY,
  activity_id INTEGER NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  progress_from REAL,
  progress_to REAL,
  qty_done REAL,
  update_id INTEGER REFERENCES site_updates(id) ON DELETE SET NULL,
  note TEXT
);

CREATE TABLE IF NOT EXISTS labour_logs (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  contractor_id INTEGER REFERENCES contractors(id) ON DELETE SET NULL,
  activity_id INTEGER REFERENCES activities(id) ON DELETE SET NULL,
  workers INTEGER NOT NULL,
  update_id INTEGER REFERENCES site_updates(id) ON DELETE SET NULL
);

-- Stock is a ledger: balance = SUM(qty). Receipts are +, issues to work are -.
CREATE TABLE IF NOT EXISTS stock_moves (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  date TEXT NOT NULL,
  qty REAL NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('receipt','issue','adjust','opening')),
  ref TEXT,
  note TEXT
);

CREATE TABLE IF NOT EXISTS material_requests (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  qty REAL NOT NULL,
  needed_by TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','ordered','closed','rejected')),
  po_id INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  order_date TEXT NOT NULL,
  expected_date TEXT,
  received_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','received','cancelled')),
  notes TEXT
);

CREATE TABLE IF NOT EXISTS po_lines (
  id INTEGER PRIMARY KEY,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  qty REAL NOT NULL,
  rate REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS cost_entries (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('material','labour','subcontract','equipment','overhead')),
  description TEXT,
  amount REAL NOT NULL,
  ref TEXT
);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('delay','material','issue','safety','quality','budget')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high')),
  title TEXT NOT NULL,
  detail TEXT,
  notify TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
  activity_id INTEGER REFERENCES activities(id) ON DELETE SET NULL,
  update_id INTEGER REFERENCES site_updates(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_act_project ON activities(project_id);
CREATE INDEX IF NOT EXISTS idx_act_location ON activities(location_id);
CREATE INDEX IF NOT EXISTS idx_stock_pm ON stock_moves(project_id, material_id);
CREATE INDEX IF NOT EXISTS idx_cost_project ON cost_entries(project_id, date);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status, project_id);
CREATE INDEX IF NOT EXISTS idx_progress_date ON progress_log(date);
CREATE INDEX IF NOT EXISTS idx_labour_date ON labour_logs(project_id, date);
`;

export function openDb(path = DB_PATH) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

/** Run fn inside a transaction; roll back on any error. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const all = (db, sql, ...p) => db.prepare(sql).all(...p);
export const get = (db, sql, ...p) => db.prepare(sql).get(...p);
export const run = (db, sql, ...p) => db.prepare(sql).run(...p);

/** Insert an object into a table; returns the new id. Column names come from code, never from users. */
export function insert(db, table, obj) {
  const keys = Object.keys(obj);
  const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
  return Number(db.prepare(sql).run(...keys.map((k) => obj[k] ?? null)).lastInsertRowid);
}

export function update(db, table, id, obj) {
  const keys = Object.keys(obj);
  if (!keys.length) return;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map((k) => obj[k] ?? null), id);
}

// ---- dates (all stored as YYYY-MM-DD, local calendar) ----
export function today() {
  if (process.env.STRUCTA_TODAY) return process.env.STRUCTA_TODAY;
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}
export function nowIso() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}
