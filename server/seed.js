// Demo data. All dates are relative to the day you seed, so the demo always looks current.
// Run `npm run seed` to wipe and reseed. The server seeds automatically when the database is empty.
import { rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb, DB_PATH, insert, get, all, tx, today, addDays, daysBetween } from './db.js';
import { runChecks } from './engine.js';
import { parseUpdate } from './parser.js';

// Small deterministic PRNG so every seed gives the same demo.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const MATERIALS = [
  { code: 'CEM', name: 'Cement OPC 53', unit: 'bag', std_rate: 385, reorder_level: 400 },
  { code: 'BLK', name: 'AAC blocks 600×200×150', unit: 'nos', std_rate: 62, reorder_level: 600 },
  { code: 'STL', name: 'TMT steel Fe550', unit: 't', std_rate: 61500, reorder_level: 8 },
  { code: 'SND', name: 'M-sand', unit: 't', std_rate: 1150, reorder_level: 40 },
  { code: 'AGG', name: 'Aggregate 20 mm', unit: 't', std_rate: 1350, reorder_level: 40 },
  { code: 'CND', name: 'PVC conduit 25 mm', unit: 'rm', std_rate: 28, reorder_level: 1500 },
  { code: 'TIL', name: 'Vitrified tiles 600×600', unit: 'm2', std_rate: 640, reorder_level: 300 },
  { code: 'PLS', name: 'Plaster mix', unit: 'bag', std_rate: 330, reorder_level: 150 },
];

const VENDORS = [
  { name: 'Shree Balaji Cement Traders', category: 'Cement', phone: '+91 98220 11402', gstin: '27AABCS1402K1Z5', city: 'Pune', rating: 4 },
  { name: 'Deccan AAC Blocks', category: 'Blocks', phone: '+91 98500 23318', gstin: '27AAGFD2331B1Z2', city: 'Chakan', rating: 4 },
  { name: 'Mahalaxmi Steel Suppliers', category: 'Steel', phone: '+91 99230 45120', gstin: '27AAKFM4512C1Z9', city: 'Pune', rating: 5 },
  { name: 'Sai Aggregates & Sand', category: 'Aggregates', phone: '+91 97640 77810', gstin: '27ABCFS7781D1Z1', city: 'Wagholi', rating: 3 },
  { name: 'Kumar Electrical Stores', category: 'Electrical', phone: '+91 98811 60294', gstin: '27AAHFK6029E1Z7', city: 'Mumbai', rating: 4 },
  { name: 'Om Tiles & Sanitary', category: 'Finishes', phone: '+91 90110 33876', gstin: '27AAEFO3387F1Z3', city: 'Mumbai', rating: 3 },
];

const CONTRACTORS = [
  { name: 'Kale RCC Contractors', trade: 'slab', phone: '+91 98230 55101', day_rate: 950 },
  { name: 'Patil Masonry Works', trade: 'blockwork', phone: '+91 98904 22671', day_rate: 850 },
  { name: 'Shinde Plaster Contractors', trade: 'plaster', phone: '+91 97300 81442', day_rate: 800 },
  { name: 'Joshi Electricals', trade: 'electrical', phone: '+91 99700 10398', day_rate: 900 },
];

// Trade templates: BOQ unit and rate, consumption per unit, quantity per location, timing within a floor cycle.
const TRADES = [
  { trade: 'slab', name: 'RCC slab casting', boq: 'RCC M25 slab incl. formwork', unit: 'm3', rate: 7600, mat: 'CEM', per: 7.5, qty: 110, perZone: false, offset: 0, dur: 10 },
  { trade: 'blockwork', name: 'AAC blockwork', boq: 'AAC blockwork 150 mm in CM 1:6', unit: 'm3', rate: 5800, mat: 'BLK', per: 55, qty: 45, perZone: true, offset: 24, dur: 12 },
  { trade: 'electrical', name: 'Electrical conduiting', boq: 'Concealed PVC conduit 25 mm', unit: 'rm', rate: 140, mat: 'CND', per: 1, qty: 1200, perZone: false, offset: 28, dur: 12 },
  { trade: 'plaster', name: 'Internal plaster', boq: 'Internal plaster 12 mm CM 1:4', unit: 'm2', rate: 320, mat: 'CEM', per: 0.12, qty: 900, perZone: true, offset: 41, dur: 10 },
];

const PROJECTS = [
  {
    code: 'SKY', name: 'Skyline Residences', client: 'Skyline Developers Pvt Ltd', city: 'Pune',
    towers: [{ t: 'A', lag: 0 }, { t: 'B', lag: 10 }], floors: 8, zones: ['east', 'west'], cycle: 12,
    // Tower A, Floor 4 blockwork finishes on plan today, so the pitch-deck demo update lands as a 1-day slip.
    startOffset: -(24 + 12 + 3 * 12 + 2),
    stock: { CEM: 620, BLK: 680, STL: 14, SND: 85, AGG: 70, CND: 2600 },
  },
  {
    code: 'GBP', name: 'Greenfield Business Park', client: 'Greenfield Infra LLP', city: 'Mumbai',
    towers: [{ t: 'C', lag: 0 }], floors: 6, zones: ['north', 'south'], cycle: 14,
    startOffset: -64,
    stock: { CEM: 240, BLK: 2100, STL: 6, SND: 30, AGG: 55, CND: 900 },
  },
];

// Activities that are deliberately behind plan, by "project/tower/floor/trade/zone".
const LAGGING = {
  'SKY/B/3/blockwork/east': 0.55,
  'SKY/A/4/electrical/All': 0.6,
  'GBP/C/3/slab/All': 0.7,
  'GBP/C/2/blockwork/south': 0.75,
};

export function seed(db) {
  const T = today();
  const rand = rng(20261214);
  const pick = (lo, hi) => Math.round(lo + rand() * (hi - lo));

  tx(db, () => {
    const mat = {};
    for (const m of MATERIALS) mat[m.code] = { ...m, id: insert(db, 'materials', m) };
    const vendorIds = VENDORS.map((v) => insert(db, 'vendors', v));
    const con = {};
    for (const c of CONTRACTORS) con[c.trade] = { ...c, id: insert(db, 'contractors', c) };

    let poSeq = 1;
    for (const P of PROJECTS) {
      const start = addDays(T, P.startOffset);
      const pid = insert(db, 'projects', {
        code: P.code, name: P.name, client: P.client, city: P.city, start_date: start,
        end_date: addDays(start, 30 + P.floors * P.cycle + 120), budget: 0, status: 'active',
      });

      // BOQ: one line per trade, quantity filled in after activities are created.
      const boq = {};
      TRADES.forEach((tr, i) => {
        boq[tr.trade] = {
          ...tr,
          id: insert(db, 'boq_items', {
            project_id: pid, code: `${P.code}-${String(i + 1).padStart(2, '0')}`, description: tr.boq, trade: tr.trade,
            unit: tr.unit, planned_qty: 0, rate: tr.rate, material_id: mat[tr.mat].id, material_per_unit: tr.per,
          }),
          total: 0,
        };
      });

      for (const { t, lag } of P.towers) {
        for (let f = 1; f <= P.floors; f++) {
          const zones = ['All', ...P.zones];
          const loc = {};
          for (const z of zones) loc[z] = insert(db, 'locations', { project_id: pid, tower: t, floor: f, zone: z });

          for (const tr of TRADES) {
            for (const z of tr.perZone ? P.zones : ['All']) {
              const ps = addDays(start, lag + (f - 1) * P.cycle + tr.offset + (z === P.zones[1] ? 2 : 0));
              const pe = addDays(ps, tr.dur);
              const key = `${P.code}/${t}/${f}/${tr.trade}/${z}`;
              let expected = Math.max(0, Math.min(1, daysBetween(ps, T) / tr.dur));
              let progress = Math.round(expected * 100 * (LAGGING[key] ?? 1) / 5) * 5;
              if (key === 'SKY/A/4/blockwork/west') progress = 65; // the demo activity
              const status = progress >= 100 ? 'completed' : progress > 0 ? 'in_progress' : 'not_started';
              const qty = tr.qty;
              boq[tr.trade].total += qty;
              insert(db, 'activities', {
                project_id: pid, location_id: loc[z], boq_item_id: boq[tr.trade].id, contractor_id: con[tr.trade].id,
                name: tr.name, trade: tr.trade, planned_qty: qty, done_qty: Math.round(qty * progress) / 100, progress,
                planned_start: ps, planned_end: pe,
                actual_start: progress > 0 ? addDays(ps, pick(0, 2)) : null,
                actual_end: status === 'completed' ? addDays(pe, pick(-1, 2)) : null,
                status,
              });
            }
          }
        }
      }

      let budget = 0;
      for (const b of Object.values(boq)) {
        db.prepare('UPDATE boq_items SET planned_qty = ? WHERE id = ?').run(b.total, b.id);
        budget += b.total * b.rate;
      }
      db.prepare('UPDATE projects SET budget = ? WHERE id = ?').run(Math.round(budget * 1.08), pid);

      // Purchase orders: received ones put stock on site and book material cost.
      const pos = [
        { m: 'CEM', v: 0, qty: 1800, days: -40, status: 'received' },
        { m: 'BLK', v: 1, qty: 9000, days: -25, status: 'received' },
        { m: 'STL', v: 2, qty: 22, days: -35, status: 'received' },
        { m: 'CND', v: 4, qty: 4000, days: -20, status: 'received' },
        { m: 'SND', v: 3, qty: 120, days: -15, status: 'received' },
        { m: 'STL', v: 2, qty: 18, days: -2, status: 'approved' },
        { m: 'TIL', v: 5, qty: 1200, days: 0, status: 'draft' },
      ];
      const received = {};
      for (const po of pos) {
        const number = `PO-${String(poSeq++).padStart(4, '0')}`;
        const m = mat[po.m];
        const rate = Math.round(m.std_rate * (0.95 + rand() * 0.1));
        const poId = insert(db, 'purchase_orders', {
          number, project_id: pid, vendor_id: vendorIds[po.v], order_date: addDays(T, po.days - 5),
          expected_date: addDays(T, po.days + (po.status === 'received' ? 0 : 4)),
          received_date: po.status === 'received' ? addDays(T, po.days) : null, status: po.status,
          notes: po.status === 'draft' ? 'For flooring, Tower lobbies' : null,
        });
        insert(db, 'po_lines', { po_id: poId, material_id: m.id, qty: po.qty, rate });
        if (po.status === 'received') {
          insert(db, 'stock_moves', { project_id: pid, material_id: m.id, date: addDays(T, po.days), qty: po.qty, type: 'receipt', ref: number });
          insert(db, 'cost_entries', { project_id: pid, date: addDays(T, po.days), category: 'material', amount: po.qty * rate, description: `${m.name} × ${po.qty} ${m.unit}`, ref: number });
          received[po.m] = (received[po.m] || 0) + po.qty;
        }
      }
      // Consumption to date brings each material to its target site balance.
      for (const [code, target] of Object.entries(P.stock)) {
        const used = (received[code] || 0) - target;
        insert(db, 'stock_moves', {
          project_id: pid, material_id: mat[code].id, date: addDays(T, -1), qty: -used,
          type: used >= 0 ? 'issue' : 'adjust', ref: 'TO-DATE', note: 'Consumption to date',
        });
      }

      // Subcontract bills and overheads, monthly, so cost tracks work done.
      const earned = get(db, 'SELECT COALESCE(SUM(a.done_qty * b.rate),0) AS e FROM activities a JOIN boq_items b ON b.id = a.boq_item_id WHERE a.project_id = ?', pid).e;
      const months = Math.max(1, Math.ceil(-P.startOffset / 30));
      const subFactor = P.code === 'GBP' ? 0.95 : 0.55; // Greenfield is spending ahead of progress
      for (let i = 0; i < months; i++) {
        const d = addDays(T, P.startOffset + (i + 1) * 30 - 2);
        if (d > T) break;
        insert(db, 'cost_entries', { project_id: pid, date: d, category: 'subcontract', amount: Math.round((earned * subFactor) / months), description: `RA bill ${i + 1} — civil works`, ref: `RA-${P.code}-${i + 1}` });
        insert(db, 'cost_entries', { project_id: pid, date: d, category: 'overhead', amount: 185000, description: 'Site office, security, utilities', ref: null });
        insert(db, 'cost_entries', { project_id: pid, date: d, category: 'equipment', amount: 240000, description: 'Tower crane and hoist hire', ref: null });
      }

      // Labour and progress history for the last 10 days on activities that are running.
      const running = all(db, `SELECT a.*, l.tower, l.floor, l.zone FROM activities a JOIN locations l ON l.id = a.location_id WHERE a.project_id = ? AND a.status = 'in_progress'`, pid);
      for (let d = -10; d <= -1; d++) {
        const date = addDays(T, d);
        if (new Date(date + 'T00:00:00Z').getUTCDay() === 0) continue; // Sundays off
        for (const a of running) {
          if (a.actual_start > date) continue;
          const workers = pick(4, 12);
          const c = Object.values(con).find((x) => x.id === a.contractor_id);
          insert(db, 'labour_logs', { project_id: pid, date, contractor_id: a.contractor_id, activity_id: a.id, workers });
          insert(db, 'cost_entries', { project_id: pid, date, category: 'labour', amount: workers * c.day_rate, description: `${workers} workers · ${a.name} (${c.name})`, ref: null });
          const step = Math.min(a.progress, pick(3, 8));
          if (step > 0 && d >= -3) {
            insert(db, 'progress_log', { activity_id: a.id, date, progress_from: a.progress - step, progress_to: a.progress, qty_done: Math.round(a.planned_qty * step) / 100, note: 'Seeded history' });
          }
        }
      }
    }

    // A few earlier site messages so the feed is not empty.
    const sky = get(db, `SELECT id FROM projects WHERE code = 'SKY'`).id;
    const history = [
      { days: -1, time: '17:42', sender: 'Rahul (Site engineer)', channel: 'whatsapp', text: 'Tower A 3rd floor plaster east side 85% ho gaya, 9 log kaam pe the.' },
      { days: -1, time: '12:15', sender: 'Amit (Supervisor)', channel: 'voice', text: 'Tower A floor 4 conduiting slow hai, electrician 2 din absent the. 5 workers today.' },
      { days: -2, time: '18:05', sender: 'Rahul (Site engineer)', channel: 'whatsapp', text: 'Tower A floor 5 east blockwork 15%, 8 workers. Blocks delivery late from vendor.' },
    ];
    for (const h of history) {
      insert(db, 'site_updates', {
        project_id: sky, channel: h.channel, sender: h.sender, raw_text: h.text,
        received_at: `${addDays(T, h.days)} ${h.time}:00`, parser: 'rules',
        parsed_json: JSON.stringify(parseUpdate(h.text)),
        actions_json: JSON.stringify([{ kind: 'progress', label: 'Progress updated', detail: 'Applied when received.' }]),
        status: 'applied',
      });
    }
  });

  runChecks(db);
  return { seededOn: T };
}

export function isEmpty(db) {
  return get(db, 'SELECT COUNT(*) AS n FROM projects').n === 0;
}

// CLI: `npm run seed` (wipes the database file first)
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--reset') && existsSync(DB_PATH)) {
    for (const suffix of ['', '-wal', '-shm']) rmSync(DB_PATH + suffix, { force: true });
  }
  const db = openDb();
  if (!isEmpty(db)) {
    console.log('Database already has data. Use `npm run seed` to reset it.');
  } else {
    const r = seed(db);
    const n = (t) => get(db, `SELECT COUNT(*) AS n FROM ${t}`).n;
    console.log(`Seeded ${DB_PATH} for ${r.seededOn}: ${n('projects')} projects, ${n('activities')} activities, ${n('purchase_orders')} POs, ${n('alerts')} alerts.`);
  }
  db.close();
}
