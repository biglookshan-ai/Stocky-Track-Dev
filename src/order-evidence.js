// Read-only proof for the Stock & Dispatch order block. No order edits,
// cached stock counts, mutation retries or writes to the adjustment journal.
import { timingSafeEqual } from 'node:crypto';
import { auditSql } from './move-source.js';
import { UK, CN } from './move-plan.js';

const adjustmentSql = `
 SELECT e.id::text event, a.applied_at AS at, a.status, a.move_event_id::text move,
   m.state AS move_status, a.reversal_of_adjustment_id AS reversal,
   i.shopify_inventory_item_gid item, i.shopify_variant_gid variant, loc.shopify_gid loc,
   al.delta,al.qty_after AS after,al.qty_before AS before,
   (SELECT count(*)=1 FROM inventory_ledger l WHERE l.event_id=e.id AND l.item_id=i.id
      AND l.location_id=loc.id AND l.state='available' AND l.delta=al.delta
      AND l.qty_after=al.qty_after AND l.attribution='shopifyql') AS available,
   (SELECT count(*)=1 FROM inventory_ledger l WHERE l.event_id=e.id AND l.item_id=i.id
      AND l.location_id=loc.id AND l.state='on_hand' AND l.delta=al.delta
      AND l.attribution='shopifyql') AS physical,
   EXISTS (SELECT 1 FROM adjustments r WHERE r.reversal_of_adjustment_id=a.id
       AND r.status IN ('applying','applied')) AS reversed
 FROM adjustments a
 JOIN adjustment_lines al ON al.adjustment_id=a.id
 JOIN items i ON i.id=al.item_id JOIN locations loc ON loc.id=al.location_id
 LEFT JOIN order_moves m ON m.event_id=a.move_event_id AND m.adjustment_id=a.id
 LEFT JOIN inventory_events e ON e.shopify_group_gid=a.shopify_group_gid
 WHERE m.order_id=$1 OR (a.move_event_id IS NULL AND a.notes ~* $2 AND a.status IN ('applying','applied'))
 ORDER BY a.applied_at,a.id,al.id`;

const num = Number.isSafeInteger;
const requireMatch = (ok) => {
  if (!ok) throw Error('Incomplete stock evidence');
};
function balance(map, row) {
  requireMatch(row.item && row.variant && [UK, CN].includes(row.loc) && num(row.delta) && row.delta !== 0);
  const key = row.item + '/' + row.loc;
  if (!map.has(key)) map.set(key, { item: row.item, variant: row.variant, loc: row.loc, qty: 0 });
  const slot = map.get(key);
  requireMatch(slot.variant === row.variant);
  return slot;
}

// Require a matching counter-entry for every available change, including
// separate entries for several kits consuming the same part in a single event.
function paired(rows, other, sign) {
  const changes = rows.filter((x) => x.state === 'available');
  const rest = rows.filter((x) => x.state === other);
  requireMatch(changes.length * 2 === rows.length && changes.length === rest.length);
  for (const r of changes) {
    const i = rest.findIndex(
      (x) =>
        x.event === r.event &&
        x.item === r.item &&
        x.variant === r.variant &&
        x.loc === r.loc &&
        x.delta === sign * r.delta &&
        num(x.after),
    );
    requireMatch(i >= 0 && num(r.after));
    rest.splice(i, 1);
  }
  return changes;
}

export function proveDebits(audit, adjustments) {
  try {
    requireMatch(audit.length && audit.every((x) => x.attribution === 'shopifyql' && x.event));
    const rows = audit.filter((x) => String(x.app) === '1215218');
    const normal = audit.filter((x) => String(x.app) !== '1215218');
    const purchased = normal.filter((x) => x.reason === 'purchase');
    const moved = normal.filter((x) => x.reason === 'fulfillment_location_changed');
    requireMatch(normal.length === purchased.length + moved.length && purchased.length && rows.length);
    const parents = new Map(),
      parts = new Map();
    const start = Math.min(...purchased.map((x) => +new Date(x.at)));
    for (const row of paired(purchased, 'committed', -1)) {
      requireMatch(row.delta < 0);
      balance(parents, row).qty -= row.delta;
    }
    for (const row of paired(rows, 'on_hand', 1)) {
      const age = +new Date(row.at) - start;
      requireMatch(row.reason === 'correction' && row.delta < 0 && age >= 0 && age <= 3600000);
      const slot = balance(parts, row);
      slot.qty -= row.delta;
      slot.after = row.after;
    }
    const events = new Map();
    for (const row of paired(moved, 'committed', -1)) {
      balance(parents, row).qty -= row.delta;
      const event = events.get(row.event) || { at: +new Date(row.at), byItem: new Map() };
      event.byItem.set(row.item, (event.byItem.get(row.item) || 0) + row.delta);
      events.set(row.event, event);
    }
    for (const event of events.values()) requireMatch([...event.byItem.values()].every((n) => n === 0));
    const source = new Map(),
      net = new Map();
    for (const row of adjustments) {
      const event = row.move ? events.get(row.move) : events.size === 1 ? [...events.values()][0] : null;
      requireMatch(
        event &&
          row.event &&
          row.status === 'applied' &&
          !row.reversed &&
          !row.reversal &&
          (!row.move || row.move_status === 'complete') &&
          row.available &&
          row.physical &&
          row.before + row.delta === row.after &&
          +new Date(row.at) >= event.at,
      );
      const key = (row.move || 'manual') + '/' + row.item;
      const origin = row.delta > 0 ? row.loc : row.loc === UK ? CN : UK;
      requireMatch(!source.has(key) || source.get(key) === origin);
      source.set(key, origin);
      net.set(key, (net.get(key) || 0) + row.delta);
      const slot = balance(parts, row);
      slot.qty -= row.delta;
      if (row.delta < 0) slot.after = row.after;
    }
    requireMatch([...net.values()].every((n) => n === 0));
    const positive = (map) => {
      const values = [...map.values()];
      requireMatch(values.every((r) => num(r.qty) && r.qty >= 0));
      return values.filter((r) => r.qty > 0);
    };
    const components = positive(parts);
    requireMatch(components.every((p) => num(p.after)));
    return { parents: positive(parents), components };
  } catch {
    return null;
  }
}

export async function orderEvidence(query, id, name) {
  const { rows } = await query(auditSql, [id]);
  const { rows: adjustments } = await query(adjustmentSql, [id, '(^|[^a-z0-9])' + name + '([^0-9]|$)']);
  return proveDebits(rows, adjustments);
}

export function evidenceRoute(query) {
  return async (req, res) => {
    const secret = process.env.STOCK_EVIDENCE_KEY;
    const actual = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from('Bearer ' + secret);
    res.set('Cache-Control', 'no-store');
    if (
      !secret ||
      secret.length < 32 ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    )
      return res.sendStatus(404);
    const { id, name } = req.params;
    if (!/^[1-9]\d{0,19}$/.test(id) || !/^CGP\d{1,19}$/.test(name)) return res.sendStatus(400);
    try {
      const proof = await orderEvidence(query, id, name);
      return res.json({ id, proof });
    } catch {
      return res.sendStatus(503);
    }
  };
}
