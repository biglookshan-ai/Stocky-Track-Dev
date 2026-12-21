// Only a different, earlier order can explain a post-move balance. Never use
// an SKU, a timestamp alone or a Completed badge as proof of an adjustment.
import { UK, CN } from './move-plan.js';

const wait = { wait: true };
const conflict = { conflict: true };
const time = (x) => new Date(x).getTime();
const key = (item, loc) => item + ':' + loc;

export async function sharedMoves(client, event, parts) {
  const items = parts.map((p) => p.item);
  const read = async (sql, params) => (await client.query(sql, params)).rows;
  const blockers = await read(
    `SELECT 1 FROM order_moves m
     JOIN inventory_events e ON e.id=m.event_id
     WHERE m.state IN ('working','applying') AND m.finished_at IS NULL
       AND (e.occurred_at,e.id)<($1::timestamptz,$2::bigint)
       AND EXISTS (SELECT FROM jsonb_array_elements(m.receipt->'lines') p
         WHERE p->>'item'=ANY($3::text[]) AND p->>'part'='true' AND (p->>'moved')::int>0)
     LIMIT 1`,
    [event.occurred_at, event.id, items],
  );
  if (blockers.length) return wait;

  const legs = await read(
    `SELECT a.id,a.display_number,a.status,a.applied_at,a.reference_document_uri ref,
       a.shopify_group_gid gid,a.move_event_id,m.order_id,m.state,m.finished_at,m.receipt,
       e.occurred_at moved_at,i.shopify_inventory_item_gid item,o.shopify_gid loc,
       l.item_id,l.location_id,l.qty_before,l.delta,l.qty_after,
       g.id ledger_event,g.occurred_at changed,g.app_shopify_id app,g.reason,
       g.source_type,g.raw->>'id' raw_id,g.reference_document_uri group_ref,
       NOT EXISTS (SELECT FROM inventory_events other
         WHERE other.reference_document_uri=a.reference_document_uri AND other.id<>g.id
           AND other.occurred_at BETWEEN a.created_at-interval '2 seconds' AND a.created_at+interval '15 minutes') unique_ref,
       EXISTS (SELECT FROM adjustments rev WHERE rev.reversal_of_adjustment_id=a.id
         AND rev.status IN ('applying','applied')) reversed
     FROM adjustment_lines l JOIN adjustments a ON a.id=l.adjustment_id
     JOIN items i ON i.id=l.item_id JOIN locations o ON o.id=l.location_id
     LEFT JOIN order_moves m ON m.event_id=a.move_event_id AND m.adjustment_id=a.id
     LEFT JOIN inventory_events e ON e.id=m.event_id AND e.shopify_group_gid=m.group_gid
       AND e.reference_document_type='Order' AND e.reference_document_id=m.order_id
       AND e.reason='fulfillment_location_changed'
     LEFT JOIN inventory_events g ON g.shopify_group_gid=a.shopify_group_gid
     WHERE i.shopify_inventory_item_gid=ANY($1::text[])
       AND (a.status='applying' OR a.applied_at >= $2)
     ORDER BY a.applied_at,a.id,l.id`,
    [items, event.occurred_at],
  );
  if (!legs.length) return { ids: [], balances: new Map() };
  const ids = [...new Set(legs.map((x) => x.id))];
  for (const l of legs) {
    if (
      !l.order_id ||
      l.order_id === event.order_id ||
      !l.moved_at ||
      time(l.moved_at) > time(event.occurred_at) ||
      (time(l.moved_at) === time(event.occurred_at) && BigInt(l.move_event_id) >= BigInt(event.id))
    )
      return conflict;
    if (l.state === 'applying' && !l.finished_at) return wait;
    const r = l.receipt;
    // A synchronous success records the raw API group locally before the
    // history importer attaches ShopifyQL rows. An async one has its app ID.
    const own = l.app === '400595615745' && l.reason === 'correction';
    const immediate = l.source_type === 'adjustment' && !l.app && l.raw_id === l.gid;
    if (
      l.state !== 'complete' ||
      !l.finished_at ||
      l.status !== 'applied' ||
      l.reversed ||
      r.outcome !== 'applied' ||
      r.issues?.length !== 0 ||
      r.eventId !== String(l.move_event_id) ||
      r.adjustments?.length !== 1 ||
      r.adjustments[0] !== l.display_number ||
      ![UK, CN].includes(r.from) ||
      ![UK, CN].includes(r.to) ||
      r.from === r.to ||
      !l.ledger_event ||
      !l.ref?.endsWith('/adjustments/' + l.id) ||
      l.changed < l.moved_at ||
      time(r.at) !== time(l.moved_at) ||
      (r.verification && String(r.verification.ledgerEvent) !== String(l.ledger_event)) ||
      l.group_ref !== l.ref ||
      !l.unique_ref ||
      !/^gid:\/\/shopify\/InventoryAdjustmentGroup\/[1-9]\d*$/.test(l.gid) ||
      (r.expectedGroup && r.expectedGroup !== l.gid) ||
      (r.verification && r.verification.group !== l.gid) ||
      (!own && !immediate) ||
      time(l.changed) !== time(l.applied_at)
    )
      return conflict;
  }
  const shared = [...new Set(legs.map((x) => x.item_id))];
  const ledger = await read(
    `SELECT l.item_id,l.location_id,l.state,l.delta,l.qty_after,l.attribution,l.event_id,
       l.reference_document_uri,l.occurred_at
     FROM inventory_ledger l JOIN locations o ON o.id=l.location_id
     WHERE l.item_id=ANY($1::int[]) AND o.shopify_gid=ANY($2::text[])
       AND (l.occurred_at >= $3 OR l.event_id=ANY($4::bigint[]))`,
    [shared, [UK, CN], event.occurred_at, legs.map((x) => x.ledger_event)],
  );
  return proveShared(legs, ledger, ids);
}

function proveShared(legs, ledger, ids) {
  const balances = new Map();
  const groups = new Set(legs.map((l) => l.ledger_event));
  if (ledger.some((x) => !groups.has(x.event_id) && x.attribution === 'shopifyql')) return conflict;
  if (ledger.some((x) => x.attribution !== 'shopifyql')) return wait;
  if (ledger.length < 2 * legs.length) return wait;
  if (ledger.length !== 2 * legs.length) return conflict;
  for (const l of legs) {
    const pair = legs.filter((x) => x.id === l.id && x.item === l.item);
    const parts = l.receipt.lines.filter((p) => p.part && p.item === l.item && p.moved);
    const part = parts[0];
    if (
      pair.length !== 2 ||
      !pair.some((x) => x.loc === UK) ||
      !pair.some((x) => x.loc === CN) ||
      parts.length !== 1 ||
      !Number.isSafeInteger(part.moved) ||
      part.moved < 1 ||
      l.delta !== (l.loc === l.receipt.from ? part.moved : -part.moved) ||
      part.moved > part.qty ||
      !Number.isSafeInteger(l.qty_before) ||
      l.qty_after !== l.qty_before + l.delta ||
      !part.moves?.some(
        (m) => m.location === (l.loc === UK ? 'UK' : 'CN') && m.delta === l.delta && m.after === l.qty_after,
      )
    )
      return conflict;
    const rows = ledger.filter(
      (x) => x.event_id === l.ledger_event && x.item_id === l.item_id && x.location_id === l.location_id,
    );
    const physical = rows.find((x) => x.state === 'on_hand');
    if (
      rows.length !== 2 ||
      !physical ||
      !rows.some((x) => x.state === 'available' && x.qty_after === l.qty_after) ||
      rows.some(
        (x) =>
          x.delta !== l.delta ||
          !Number.isSafeInteger(x.qty_after) ||
          x.reference_document_uri !== l.ref ||
          Math.abs(time(x.occurred_at) - time(l.changed)) > 30000,
      )
    )
      return conflict;
    const k = key(l.item, l.loc);
    const prev = balances.get(k);
    if (prev && (prev.available !== l.qty_before || prev.onHand + l.delta !== physical.qty_after))
      return conflict;
    balances.set(k, {
      available: l.qty_after,
      onHand: physical.qty_after,
      at: time(l.changed),
      ledgerAt: time(physical.occurred_at),
    });
  }
  return { ids, balances };
}

// Stock snapshots and history can arrive in either order. Only accept exact
// counts on both sides and a timestamp tied to the last verified group.
export function matchesShared(b, level, cached) {
  if (!b) return false;
  const at = time(level?.updatedAt);
  return (
    level?.isActive &&
    cached?.available === b.available &&
    cached.on_hand === b.onHand &&
    level.quantities.find((x) => x.name === 'available')?.quantity === b.available &&
    level.quantities.find((x) => x.name === 'on_hand')?.quantity === b.onHand &&
    (Math.abs(at - b.ledgerAt) <= 1000 || Math.abs(at - b.at) <= 1000)
  );
}
