// ACT: turn one understood site update into project changes.
// identify location -> update progress -> labour + cost -> check schedule -> remaining qty -> material need -> alerts
import { all, get, insert, update, tx, today, addDays, daysBetween, nowIso } from './db.js';
import { parseUpdate } from './parser.js';
import { parseWithClaude } from './ai.js';

// Maps parser material words to material codes in the materials table.
export const MATERIAL_CODES = {
  cement: 'CEM', sand: 'SND', steel: 'STL', blocks: 'BLK', bricks: 'BLK', aggregate: 'AGG', tiles: 'TIL', plaster: 'PLS',
};

export function stockBalance(db, projectId, materialId) {
  return get(db, 'SELECT COALESCE(SUM(qty),0) AS q FROM stock_moves WHERE project_id = ? AND material_id = ?', projectId, materialId).q;
}

/** Context for the Claude parser: names it should map to. */
export function projectContext(db, projectId) {
  const towers = all(db, 'SELECT DISTINCT tower FROM locations WHERE project_id = ? ORDER BY tower', projectId).map((r) => r.tower);
  const floors = all(db, 'SELECT DISTINCT floor FROM locations WHERE project_id = ? ORDER BY floor', projectId).map((r) => r.floor);
  const activities = all(db, 'SELECT DISTINCT trade FROM activities WHERE project_id = ? AND trade IS NOT NULL', projectId).map((r) => r.trade);
  return { towers, floors, activities };
}

/**
 * Find the scheduled activity an update refers to.
 * Returns { activity, candidates, missing } - activity is null when the update is ambiguous.
 */
export function resolveActivity(db, projectId, p) {
  const missing = [];
  if (!p.activity) missing.push('activity');
  if (p.tower == null) missing.push('tower');
  if (p.floor == null) missing.push('floor');

  const rows = all(db, `
    SELECT a.*, l.tower, l.floor, l.zone
    FROM activities a LEFT JOIN locations l ON l.id = a.location_id
    WHERE a.project_id = ?`, projectId);

  const scored = [];
  for (const a of rows) {
    if (p.activity && a.trade !== p.activity) continue;
    if (p.tower != null && String(a.tower).toUpperCase() !== String(p.tower).toUpperCase()) continue;
    if (p.floor != null && a.floor !== p.floor) continue;
    let score = 0;
    if (p.zone && a.zone.toLowerCase() === p.zone) score += 2;
    else if (p.zone && a.zone !== 'All') continue; // named a different zone
    if (a.status === 'in_progress') score += 1;
    scored.push({ a, score });
  }
  scored.sort((x, y) => y.score - x.score || x.a.id - y.a.id);
  const candidates = scored.map((s) => s.a);

  // Need at least the trade plus a location, and one clear winner.
  const clear = candidates.length === 1 || (candidates.length > 1 && scored[0].score > scored[1].score);
  const activity = p.activity && (p.tower != null || p.floor != null) && clear ? candidates[0] : null;
  return { activity, candidates: candidates.slice(0, 5), missing };
}

export function locationLabel(a) {
  if (!a || a.tower == null) return '';
  return `Tower ${a.tower} · Floor ${a.floor}${a.zone && a.zone !== 'All' ? ` · ${a.zone[0].toUpperCase()}${a.zone.slice(1)}` : ''}`;
}

/** Raise an alert unless an identical one is still open. Returns the alert id, or null if deduped. */
export function raiseAlert(db, alert) {
  const dup = get(db, `SELECT id FROM alerts WHERE project_id IS ? AND type = ? AND title = ? AND status != 'resolved'`,
    alert.project_id ?? null, alert.type, alert.title);
  if (dup) return null;
  return insert(db, 'alerts', { status: 'open', created_at: nowIso(), ...alert });
}

function requestMaterial(db, { projectId, material, qty, neededBy, reason }) {
  const open = get(db, `SELECT id FROM material_requests WHERE project_id = ? AND material_id = ? AND status = 'open'`, projectId, material.id);
  if (open) return null;
  const rounded = Math.ceil(qty / 10) * 10;
  return insert(db, 'material_requests', {
    project_id: projectId, material_id: material.id, qty: rounded, needed_by: neededBy,
    source: 'ai', reason, status: 'open', created_at: nowIso(),
  });
}

/** Full pipeline: understand (Claude or rules) then act. */
export async function handleSiteUpdate(db, { projectId, text, sender = null, channel = 'web' }) {
  const ctx = projectContext(db, projectId);
  const ai = await parseWithClaude(text, ctx);
  const parsed = ai ? ai.parsed : parseUpdate(text);
  const parser = ai ? `claude (${ai.model})` : 'rules';
  return applyUpdate(db, { projectId, text, sender, channel, parsed, parser });
}

/** ACT layer. Synchronous and transactional: either every change lands or none do. */
export function applyUpdate(db, { projectId, text, sender, channel, parsed, parser }) {
  return tx(db, () => {
    const date = today();
    const actions = [];
    const project = get(db, 'SELECT * FROM projects WHERE id = ?', projectId);
    if (!project) throw Object.assign(new Error('Project not found'), { status: 404 });

    const updateId = insert(db, 'site_updates', {
      project_id: projectId, channel, sender, raw_text: text, received_at: nowIso(),
      parser, parsed_json: JSON.stringify(parsed), status: 'applied',
    });

    // 1. Identify
    const { activity: act, candidates, missing } = resolveActivity(db, projectId, parsed);
    let contractor = null;

    if (!act) {
      actions.push({
        kind: 'review', label: 'Needs review',
        detail: candidates.length > 1
          ? `Matches ${candidates.length} activities; say the tower, floor and zone.`
          : missing.length ? `Could not find: ${missing.join(', ')}.` : 'No scheduled activity matches this location and trade.',
      });
    } else {
      actions.push({ kind: 'identify', label: 'Identified', detail: `${act.name} — ${locationLabel(act)}` });
      contractor = act.contractor_id ? get(db, 'SELECT * FROM contractors WHERE id = ?', act.contractor_id) : null;
      const boq = act.boq_item_id ? get(db, 'SELECT * FROM boq_items WHERE id = ?', act.boq_item_id) : null;
      const material = boq?.material_id ? get(db, 'SELECT * FROM materials WHERE id = ?', boq.material_id) : null;

      // 2. Progress. If no % was given but "N <material> left" was, derive % from the BOQ consumption factor.
      let progress = parsed.progress;
      if (progress == null && parsed.remaining && material && boq?.material_per_unit > 0 && parsed.remaining.unit === material.unit) {
        const remainingWork = parsed.remaining.qty / boq.material_per_unit;
        progress = Math.max(0, Math.min(100, ((act.planned_qty - remainingWork) / act.planned_qty) * 100));
      }

      const before = { progress: act.progress, done_qty: act.done_qty };
      if (progress != null) {
        progress = Math.round(progress * 10) / 10;
        const doneQty = Math.round(act.planned_qty * progress) / 100;
        const patch = {
          progress, done_qty: doneQty,
          status: progress >= 100 ? 'completed' : progress > 0 ? 'in_progress' : act.status,
          actual_start: act.actual_start || (progress > 0 ? date : null),
          actual_end: progress >= 100 ? date : null,
        };
        update(db, 'activities', act.id, patch);
        Object.assign(act, patch);
        const qtyDelta = Math.round((doneQty - before.done_qty) * 100) / 100;
        insert(db, 'progress_log', {
          activity_id: act.id, date, progress_from: before.progress, progress_to: progress,
          qty_done: qtyDelta, update_id: updateId,
        });
        actions.push({
          kind: 'progress', label: 'Progress updated',
          detail: `${before.progress}% → ${progress}%${qtyDelta ? ` (+${qtyDelta} ${boq?.unit || ''} today)` : ''}`,
        });
        actions.push({ kind: 'dpr', label: 'DPR updated', detail: `Added to the ${date} daily progress report.` });

        // Material consumed by today's work leaves the site store.
        if (material && qtyDelta > 0 && boq.material_per_unit > 0) {
          const used = Math.round(qtyDelta * boq.material_per_unit);
          const bal = stockBalance(db, projectId, material.id);
          const issued = Math.min(used, Math.max(0, bal));
          if (issued > 0) {
            insert(db, 'stock_moves', {
              project_id: projectId, material_id: material.id, date, qty: -issued, type: 'issue',
              ref: `UPD-${updateId}`, note: `Consumed by ${act.name}`,
            });
            actions.push({ kind: 'stock', label: 'Stock issued', detail: `${issued} ${material.unit} ${material.name} booked to this activity.` });
          }
        }
      }

      // 3. Labour + labour cost
      if (parsed.workers != null) {
        insert(db, 'labour_logs', {
          project_id: projectId, date, contractor_id: act.contractor_id, activity_id: act.id, workers: parsed.workers, update_id: updateId,
        });
        const cost = contractor ? parsed.workers * contractor.day_rate : 0;
        if (cost > 0) {
          insert(db, 'cost_entries', {
            project_id: projectId, date, category: 'labour', amount: cost,
            description: `${parsed.workers} workers · ${act.name} (${contractor.name})`, ref: `UPD-${updateId}`,
          });
        }
        actions.push({
          kind: 'labour', label: 'Labour logged',
          detail: `${parsed.workers} workers${contractor ? ` from ${contractor.name}` : ''}${cost ? ` · ₹${cost.toLocaleString('en-IN')} cost booked` : ''}`,
        });
      }

      // 4. Schedule check
      if (act.status !== 'completed') {
        let forecast = null;
        let basis = '';
        if (parsed.expected_finish_days != null) {
          forecast = addDays(date, parsed.expected_finish_days);
          basis = 'as reported from site';
        } else if (act.progress > 0 && act.actual_start) {
          const elapsed = Math.max(1, daysBetween(act.actual_start, date));
          const perDay = act.progress / elapsed;
          forecast = addDays(date, Math.ceil((100 - act.progress) / perDay));
          basis = `at the current rate of ${perDay.toFixed(1)}%/day`;
        }
        if (forecast) {
          update(db, 'activities', act.id, { forecast_end: forecast });
          const slip = act.planned_end ? daysBetween(act.planned_end, forecast) : 0;
          if (slip > 0) {
            const severity = slip > 5 ? 'high' : slip > 2 ? 'medium' : 'low';
            raiseAlert(db, {
              project_id: projectId, type: 'delay', severity, activity_id: act.id, update_id: updateId,
              title: `${act.name} (${locationLabel(act)}) running ${slip} day${slip > 1 ? 's' : ''} late`,
              detail: `Planned finish ${act.planned_end}; forecast ${forecast} ${basis}.`,
              notify: ['Project manager', contractor?.name].filter(Boolean).join(', '),
            });
            actions.push({ kind: 'schedule', label: 'Schedule risk', tone: 'bad', detail: `Forecast ${forecast} vs planned ${act.planned_end} (+${slip}d).` });
          } else {
            actions.push({ kind: 'schedule', label: 'On schedule', tone: 'good', detail: `Forecast ${forecast}, planned ${act.planned_end}.` });
          }
        }
      } else {
        actions.push({ kind: 'schedule', label: 'Activity complete', tone: 'good', detail: `Closed on ${date}${act.planned_end && date > act.planned_end ? ` (${daysBetween(act.planned_end, date)}d after plan)` : ''}.` });
      }

      // 5. Remaining quantity and material need
      if (boq) {
        const remainingWork = Math.max(0, act.planned_qty - act.done_qty);
        actions.push({ kind: 'quantity', label: 'Remaining work', detail: `${round(remainingWork)} ${boq.unit} of ${round(act.planned_qty)} ${boq.unit}` });
        if (material && boq.material_per_unit > 0 && remainingWork > 0) {
          const need = parsed.remaining && parsed.remaining.unit === material.unit
            ? parsed.remaining.qty
            : Math.ceil(remainingWork * boq.material_per_unit);
          const stock = stockBalance(db, projectId, material.id);
          if (stock < need) {
            const short = need - stock;
            raiseAlert(db, {
              project_id: projectId, type: 'material', severity: stock <= 0 ? 'high' : 'medium', activity_id: act.id, update_id: updateId,
              title: `${material.name} short for ${act.name} (${locationLabel(act)})`,
              detail: `Need ${round(need)} ${material.unit}, site stock ${round(stock)} ${material.unit}. Short by ${round(short)}.`,
              notify: 'Project manager, Procurement',
            });
            const reqId = requestMaterial(db, {
              projectId, material, qty: short * 1.1,
              neededBy: addDays(date, 2), reason: `Shortage for ${act.name}, ${locationLabel(act)}`,
            });
            actions.push({
              kind: 'material', label: 'Material shortage', tone: 'bad',
              detail: `Need ${round(need)} ${material.unit} ${material.name}, have ${round(stock)}.${reqId ? ` Material request #${reqId} raised.` : ' A request is already open.'}`,
            });
          } else {
            actions.push({ kind: 'material', label: 'Material OK', tone: 'good', detail: `Need ${round(need)} ${material.unit} ${material.name}, have ${round(stock)}.` });
          }
        }
      }
      update(db, 'site_updates', updateId, { activity_id: act.id });
    }

    // 6. Issues mentioned in the update
    for (const issue of parsed.issues || []) {
      const where = act ? ` — ${act.name}, ${locationLabel(act)}` : '';
      if (issue.type === 'material' && issue.material) {
        const material = get(db, 'SELECT * FROM materials WHERE code = ?', MATERIAL_CODES[issue.material] || '');
        raiseAlert(db, {
          project_id: projectId, type: 'material', severity: 'high', activity_id: act?.id ?? null, update_id: updateId,
          title: `Site reports ${issue.material} shortage${where}`, detail: issue.text, notify: 'Project manager, Procurement',
        });
        let reqNote = '';
        if (material) {
          const need = Math.max(material.reorder_level * 2, 10);
          const reqId = requestMaterial(db, { projectId, material, qty: need, neededBy: addDays(date, 1), reason: `Reported from site: "${issue.text}"` });
          if (reqId) reqNote = ` Material request #${reqId} raised.`;
        }
        actions.push({ kind: 'alert', label: 'Shortage reported', tone: 'bad', detail: `${issue.text}${reqNote}` });
      } else {
        const severity = issue.type === 'safety' ? 'high' : 'medium';
        raiseAlert(db, {
          project_id: projectId, type: issue.type === 'delay' ? 'delay' : issue.type, severity,
          activity_id: act?.id ?? null, update_id: updateId,
          title: `${cap(issue.type)} reported${where}`, detail: issue.text,
          notify: issue.type === 'safety' ? 'Project manager, Safety officer' : ['Project manager', contractor?.name].filter(Boolean).join(', '),
        });
        actions.push({ kind: 'alert', label: `${cap(issue.type)} alert`, tone: 'bad', detail: issue.text });
      }
    }

    const alertsRaised = actions.filter((a) => a.tone === 'bad').length;
    if (alertsRaised) {
      actions.push({ kind: 'notify', label: 'Management notified', detail: `${alertsRaised} alert${alertsRaised > 1 ? 's' : ''} sent to the project manager${contractor ? ` and ${contractor.name}` : ''}.` });
    }

    const status = act ? 'applied' : 'needs_review';
    update(db, 'site_updates', updateId, { actions_json: JSON.stringify(actions), status });
    return { id: updateId, status, parser, parsed, activity: act ? { id: act.id, name: act.name, location: locationLabel(act) } : null, candidates: candidates.map((c) => ({ id: c.id, name: c.name, location: locationLabel(c) })), actions };
  });
}

/** Periodic checks that do not depend on a site update: overdue work, low stock, budget burn. */
export function runChecks(db) {
  const date = today();
  let raised = 0;
  return tx(db, () => {
    const overdue = all(db, `
      SELECT a.*, l.tower, l.floor, l.zone FROM activities a LEFT JOIN locations l ON l.id = a.location_id
      WHERE a.status != 'completed' AND a.planned_end < ?`, date);
    for (const a of overdue) {
      const late = daysBetween(a.planned_end, date);
      if (raiseAlert(db, {
        project_id: a.project_id, type: 'delay', severity: late > 5 ? 'high' : 'medium', activity_id: a.id,
        title: `${a.name} (${locationLabel(a)}) past planned finish`,
        detail: `Planned finish ${a.planned_end}, now ${late} day${late > 1 ? 's' : ''} overdue at ${a.progress}%.`, notify: 'Project manager',
      })) raised++;
    }

    const low = all(db, `
      SELECT p.id AS project_id, p.name AS project, m.id AS material_id, m.name, m.unit, m.reorder_level,
             COALESCE((SELECT SUM(qty) FROM stock_moves s WHERE s.project_id = p.id AND s.material_id = m.id),0) AS stock
      FROM projects p CROSS JOIN materials m
      WHERE p.status = 'active' AND m.reorder_level > 0
        AND EXISTS (SELECT 1 FROM stock_moves s WHERE s.project_id = p.id AND s.material_id = m.id)`);
    for (const r of low.filter((x) => x.stock < x.reorder_level)) {
      if (raiseAlert(db, {
        project_id: r.project_id, type: 'material', severity: r.stock <= 0 ? 'high' : 'medium',
        title: `${r.name} below reorder level`, detail: `Stock ${round(r.stock)} ${r.unit}, reorder level ${r.reorder_level} ${r.unit}.`,
        notify: 'Procurement',
      })) raised++;
    }

    for (const p of all(db, `SELECT id, name, budget FROM projects WHERE status = 'active' AND budget > 0`)) {
      const spent = get(db, 'SELECT COALESCE(SUM(amount),0) AS s FROM cost_entries WHERE project_id = ?', p.id).s;
      const earned = get(db, `SELECT COALESCE(SUM(a.done_qty * b.rate),0) AS e FROM activities a JOIN boq_items b ON b.id = a.boq_item_id WHERE a.project_id = ?`, p.id).e;
      if (earned > 0 && spent > earned * 1.1) {
        if (raiseAlert(db, {
          project_id: p.id, type: 'budget', severity: spent > earned * 1.25 ? 'high' : 'medium',
          title: `Cost running ahead of work done`, detail: `Spent ₹${Math.round(spent).toLocaleString('en-IN')} against ₹${Math.round(earned).toLocaleString('en-IN')} of work done (${Math.round((spent / earned) * 100)}%).`,
          notify: 'Project manager, Finance',
        })) raised++;
      }
    }
    return { raised };
  });
}

const round = (n) => Math.round(n * 100) / 100;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
