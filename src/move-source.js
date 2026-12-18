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
    i.sku,i.barcode,loc.name,al.qty_before,al.delta,al.qty_after,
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
