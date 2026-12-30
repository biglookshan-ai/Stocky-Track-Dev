import { graphql } from './shopify.js';
import { q } from './db.js';
import { UK, CN } from './move-plan.js';

const ORDER = `query MoveOrder($id:ID!, $after:String){
  order(id:$id){
    id name createdAt updatedAt cancelledAt displayFulfillmentStatus
    events(first:50,reverse:true){nodes{action createdAt ... on BasicEvent{arguments}}}
    kits:metafield(namespace:"bundles_app",key:"bundles_in_order"){jsonValue}
    lineItems(first:50,after:$after){
      nodes {
        id title sku quantity currentQuantity unfulfilledQuantity requiresShipping
        variant {id barcode inventoryItem{id tracked} recipe:metafield(namespace:"bundles_app",key:"content"){jsonValue}}
      }
      pageInfo{hasNextPage endCursor}
    }
  }
}`;

const LEVELS = `query MoveStock($ids:[ID!]!,$uk:ID!,$cn:ID!){
  nodes(ids:$ids){
    ... on ProductVariant {
      id sku barcode recipe:metafield(namespace:"bundles_app",key:"content"){id}
      inventoryItem {
        id tracked
        uk:inventoryLevel(locationId:$uk){isActive updatedAt quantities(names:["available","on_hand"]){name quantity}}
        cn:inventoryLevel(locationId:$cn){isActive updatedAt quantities(names:["available","on_hand"]){name quantity}}
      }
    }
  }
}`;

export async function readOrder(ctx, orderId) {
  const id = 'gid://shopify/Order/' + orderId;
  const { order } = await graphql(ctx, ORDER, { id });
  if (!order) return null;
  while (order.lineItems.pageInfo.hasNextPage) {
    const after = order.lineItems.pageInfo.endCursor;
    const page = (await graphql(ctx, ORDER, { id, after })).order;
    if (!after || page.updatedAt !== order.updatedAt || page.lineItems.pageInfo.endCursor === after)
      throw Error('Order changed during pagination');
    order.lineItems.nodes.push(...page.lineItems.nodes);
    order.lineItems.pageInfo = page.lineItems.pageInfo;
  }
  return order;
}

export async function readLevels(ctx, ids) {
  const nodes = [];
  for (let i = 0; i < ids.length; i += 20) {
    const data = await graphql(ctx, LEVELS, { ids: ids.slice(i, i + 20), uk: UK, cn: CN });
    nodes.push(...data.nodes);
  }
  return nodes;
}

export const auditSql = `
  SELECT e.id::text event, e.app_shopify_id app, e.occurred_at AS at,
    e.reason, l.state, l.delta, l.qty_after AS after, l.attribution,
    i.shopify_inventory_item_gid item, i.shopify_variant_gid variant,
    loc.shopify_gid loc, i.product_title title,i.sku,i.barcode
  FROM inventory_events e JOIN inventory_ledger l ON l.event_id=e.id
  JOIN items i ON i.id=l.item_id JOIN locations loc ON loc.id=l.location_id
  WHERE e.reference_document_type='Order' AND e.reference_document_id=$1
  ORDER BY e.id,l.id`;

export const readAudit = async (id) => (await q(auditSql, [id])).rows;
export async function readCached(ids) {
  return (
    await q(
      `SELECT cl.item_id, cl.location_id, i.shopify_inventory_item_gid item,
    loc.shopify_gid loc,cl.available,cl.on_hand FROM current_levels cl
    JOIN items i ON i.id=cl.item_id JOIN locations loc ON loc.id=cl.location_id
    WHERE i.shopify_inventory_item_gid=ANY($1::text[]) AND i.tracked AND loc.active`,
      [ids],
    )
  ).rows;
}

// Staff adjustments are a separate audit trail. A match is a veto, never
// evidence that the remaining half of a transfer is safe to run.
export async function manualRows(client, r) {
  return (
    await client.query(
      `SELECT a.id,a.status,a.display_number,a.applied_at,a.notes,
    i.sku,i.barcode,i.shopify_inventory_item_gid AS item,loc.name,al.qty_before,al.delta,al.qty_after,
    COALESCE((SELECT display_name_snapshot FROM adjustment_participants
      WHERE adjustment_id=a.id AND role='recorded_by' LIMIT 1),s.display_name) actor
    FROM adjustments a JOIN adjustment_lines al ON al.adjustment_id=a.id
    JOIN items i ON i.id=al.item_id JOIN locations loc ON loc.id=al.location_id
    LEFT JOIN staff s ON s.id=a.staff_id
    WHERE a.notes ~* $1 AND a.move_event_id IS NULL AND (a.status<>'archived' OR a.applied_at IS NOT NULL)
    ORDER BY a.id,al.id`,
      ['(^|[^a-z0-9])' + r.orderName.replace(/[^A-Za-z0-9]/g, '') + '([^0-9]|$)'],
    )
  ).rows;
}

// A "complete" label alone is not proof of a paired kit adjustment. Join each
// claimed move to its own adjustment and the exact Shopify group in our ledger.
export async function readPrior(orderId, eventId, client = { query: q }) {
  return (
    await client.query(
      `SELECT m.event_id::text id,m.state,m.receipt,m.adjustment_id,m.finished_at,
        m.group_gid, e.occurred_at, a.status, a.display_number, a.applied_at, a.shopify_group_gid,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('item',i.shopify_inventory_item_gid,
            'loc',loc.shopify_gid,'delta',al.delta,'before',al.qty_before,'after',al.qty_after,
            'confirmed',(SELECT count(*)=1 FROM inventory_ledger l
              JOIN inventory_events ae ON ae.id=l.event_id
              WHERE ae.shopify_group_gid=a.shopify_group_gid AND l.state='available'
                AND l.item_id=al.item_id AND l.location_id=al.location_id
                AND l.delta=al.delta AND l.qty_after=al.qty_after))
            ORDER BY al.id)
          FROM adjustment_lines al JOIN items i ON i.id=al.item_id
          JOIN locations loc ON loc.id=al.location_id WHERE al.adjustment_id=a.id
        ),'[]'::jsonb) legs
      FROM order_moves m
      JOIN inventory_events e ON e.id=m.event_id AND e.shopify_group_gid=m.group_gid
        AND e.reference_document_type='Order' AND e.reference_document_id=m.order_id
      LEFT JOIN adjustments a ON a.id=m.adjustment_id AND a.move_event_id=m.event_id
      WHERE m.order_id=$1 AND m.event_id<>$2 ORDER BY e.occurred_at,m.event_id`,
      [orderId, eventId],
    )
  ).rows;
}

// Reconcile a submitted move with ShopifyQL. Never call the mutation, insert
// synthetic stock history, or overwrite a later balance in current_levels.
// Caller supplies one transaction. A finished case needs an explicit,
// independently checked order, adjustment number and group ID.
export async function reconcileMove(client, eventId, { correction, preview = false } = {}) {
  const read = async (sql, args) => (await client.query(sql, args)).rows;
  const [a] = await read(
    `
    SELECT m.event_id,m.order_id,m.state,m.finished_at,m.sent_at,m.send_started_at,m.receipt,
      a.id,a.created_at,a.display_number,a.reference_document_uri,a.status,
      a.shopify_group_gid,a.applied_at,
      (now()>=a.created_at+interval '15 minutes' OR
       (now()>=a.created_at+interval '5 minutes' AND EXISTS(
       SELECT FROM sync_state WHERE key='inventory_history_sync' AND value->>'running'='false'
       AND (value->>'cursor')::timestamptz > a.created_at+interval '1 minute'))) expired
    FROM order_moves m JOIN adjustments a ON a.id=m.adjustment_id AND a.move_event_id=m.event_id
    WHERE m.event_id=$1 ${preview ? '' : 'FOR UPDATE OF m,a'}`,
    [eventId],
  );
  if (!a || a.status !== 'applying' || a.applied_at || a.shopify_group_gid) return 'skip';
  const r = a.receipt;
  if (correction) {
    if (
      a.state !== 'review' ||
      !a.finished_at ||
      r.outcome !== 'unknown' ||
      !a.sent_at ||
      r.orderName !== correction.order ||
      a.order_id !== correction.orderId ||
      a.display_number !== correction.number ||
      r.issues.length !== 1 ||
      r.issues[0] !== '补调结果未确认，先查调整单和两仓流水'
    )
      return 'skip';
  } else if (
    a.state !== 'applying' ||
    a.finished_at ||
    a.send_started_at ||
    r.outcome !== 'verifying' ||
    r.issues.length
  )
    return 'skip';
  const parts = r.lines.filter((l) => l.part && l.moved);
  const ref = a.reference_document_uri;
  if (
    !parts.length ||
    !ref ||
    !ref.endsWith('/adjustments/' + a.id) ||
    r.eventId !== String(eventId) ||
    r.adjustments.length !== 1 ||
    r.adjustments[0] !== a.display_number ||
    ![UK, CN].includes(r.from) ||
    ![UK, CN].includes(r.to) ||
    r.from === r.to
  )
    return 'conflict';
  const groups = await read(
    `
    SELECT id, shopify_group_gid gid, occurred_at, reason, app_shopify_id
    FROM inventory_events
    WHERE reference_document_uri=$1
      AND occurred_at BETWEEN $2::timestamptz - interval '2 seconds' AND $2::timestamptz + interval '15 minutes'
      AND shopify_group_gid LIKE 'gid://shopify/InventoryAdjustmentGroup/%'
    LIMIT 2`,
    [ref, a.created_at],
  );
  const missing = a.expired ? 'timeout' : 'waiting';
  if (!groups.length) return missing;
  const [g] = groups;
  if (
    groups.length !== 1 ||
    !/^gid:\/\/shopify\/InventoryAdjustmentGroup\/[1-9]\d*$/.test(g.gid) ||
    g.reason !== 'correction' ||
    g.app_shopify_id !== '400595615745' ||
    (r.expectedGroup && r.expectedGroup !== g.gid) ||
    (correction && g.gid !== correction.group) ||
    (await read('SELECT 1 FROM adjustments WHERE shopify_group_gid=$1 LIMIT 1', [g.gid])).length
  )
    return 'conflict';
  const lines = await read(
    `SELECT al.item_id,al.location_id,al.delta,al.qty_before,al.qty_after,
     i.shopify_inventory_item_gid item,loc.shopify_gid loc FROM adjustment_lines al
     JOIN items i ON i.id=al.item_id JOIN locations loc ON loc.id=al.location_id
     WHERE al.adjustment_id=$1`,
    [a.id],
  );
  const ledger = await read(
    `SELECT item_id,location_id,state,delta,qty_after,attribution,reference_document_uri
     FROM inventory_ledger WHERE event_id=$1`,
    [g.id],
  );
  if (
    lines.length !== parts.length * 2 ||
    ledger.length > lines.length * 2 ||
    new Set(parts.map((p) => p.item)).size !== parts.length
  )
    return 'conflict';
  for (const part of parts) {
    if (!part.item || !Number.isSafeInteger(part.moved) || part.moved < 1 || part.moved > part.qty)
      return 'conflict';
    const moves = [];
    for (const [loc, delta] of [
      [r.from, part.moved],
      [r.to, -part.moved],
    ]) {
      const plan = lines.filter((l) => l.item === part.item && l.loc === loc);
      const [leg] = plan;
      if (
        plan.length !== 1 ||
        leg.delta !== delta ||
        !Number.isSafeInteger(leg.qty_before) ||
        leg.qty_before + delta !== leg.qty_after
      )
        return 'conflict';
      for (const state of ['available', 'on_hand']) {
        const rows = ledger.filter(
          (l) => l.item_id === leg.item_id && l.location_id === leg.location_id && l.state === state,
        );
        if (!rows.length) return ledger.length < lines.length * 2 ? missing : 'conflict';
        const [entry] = rows;
        if (
          rows.length !== 1 ||
          entry.attribution !== 'shopifyql' ||
          entry.reference_document_uri !== ref ||
          entry.delta !== delta ||
          !Number.isSafeInteger(entry.qty_after) ||
          (state === 'available' && entry.qty_after !== leg.qty_after)
        )
          return 'conflict';
      }
      moves.push({ location: loc === UK ? 'UK' : 'CN', delta, after: leg.qty_after });
    }
    part.moves = moves;
    part.source = 'Stock Track 自动补调';
  }
  if ((await manualRows(client, r)).length) return 'conflict';
  r.verification = {
    source: 'shopifyql',
    group: g.gid,
    ledgerEvent: g.id,
    occurredAt: g.occurred_at,
    checkedAt: new Date().toISOString(),
  };
  if (correction)
    r.verification.previous = { issues: r.issues, finishedAt: a.finished_at, sentAt: a.sent_at };
  r.outcome = 'applied';
  r.issues = [];
  if (preview) return r;
  const adjustment = await client.query(
    `UPDATE adjustments SET status='applied',applied_at=$2,shopify_group_gid=$3,
     apply_error=NULL,updated_at=now() WHERE id=$1 AND move_event_id=$4 AND status='applying' AND applied_at IS NULL
     AND shopify_group_gid IS NULL`,
    [a.id, g.occurred_at, g.gid, eventId],
  );
  const move = await client.query(
    `UPDATE order_moves SET state='complete',receipt=$2,finished_at=now()
     WHERE event_id=$1 AND adjustment_id=$3 AND state=$4`,
    [eventId, r, a.id, a.state],
  );
  if (adjustment.rowCount !== 1 || move.rowCount !== 1) throw Error('Move reconciliation changed');
  return 'verified';
}
