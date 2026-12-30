import { pool, q, withLock } from './db.js';
import { offlineCtx, idempotencyKey } from './shopify.js';
import { applyAdjustment } from './adjustments.js';
import { newAdjustmentDisplayNumber } from './adjustment-core.js';
import { loadLarkConfig } from './lark-settings.js';
import { postLarkMessage } from './lark-adjustment-notifier.js';
import {
  reconcileMove,
  readPrior,
  readAudit,
  readCached,
  readLevels,
  readOrder,
  manualRows,
} from './move-source.js';
import { historyReadDelay, runHistorySync } from './inventory-history.js';
import { UK, CN, baseReceipt, planMove, prepareParts, issue } from './move-plan.js';
import { sharedMoves, matchesShared } from './move-queue.js';
import { moveNotice } from './move-notice.js';

const shop = 'cinegearpro.myshopify.com';
const eligible = `
  SELECT e.id, e.shopify_group_gid, e.occurred_at, e.reference_document_id order_id, e.staff_name,e.app_name,
    EXISTS (SELECT 1 FROM sync_state WHERE key='order_moves_queue_enabled'
      AND e.occurred_at > ts) AS queue_enabled,
    EXISTS (SELECT 1 FROM sync_state WHERE key='order_moves_edits_enabled'
      AND e.occurred_at > ts) AS edited_moves,
    queued.receipt->>'queuedAt' AS queued_at,
    fast.key IS NOT NULL AND e.occurred_at > now()-interval '110 seconds' AS early,
    EXISTS (SELECT 1 FROM sync_state WHERE key='order_moves_bidirectional_enabled'
      AND e.occurred_at > ts) AS bidirectional,
    EXISTS (SELECT 1 FROM sync_state WHERE key='order_moves_signed_enabled'
      AND e.occurred_at > ts) AS signed_moves,
    EXISTS (SELECT 1 FROM sync_state WHERE key='order_moves_mixed_enabled'
      AND e.occurred_at > ts) AS mixed_moves
  FROM inventory_events e
  LEFT JOIN sync_state fast ON fast.key='order_moves_fast_enabled' AND e.occurred_at > fast.ts
  LEFT JOIN order_moves queued ON queued.group_gid=e.shopify_group_gid
  WHERE e.reason='fulfillment_location_changed' AND e.reference_document_type='Order'
    AND e.shopify_group_gid ~ '^gid://shopify/InventoryAdjustmentGroup/[0-9]+$'
    AND e.reference_document_id ~ '^[0-9]+$'
    AND e.occurred_at > (SELECT ts FROM sync_state WHERE key='order_moves_enabled')
    AND (
      (fast.key IS NOT NULL AND e.occurred_at < now()-interval '12 seconds'
       AND EXISTS (SELECT FROM sync_state h
         WHERE h.key IN ('inventory_move_history','inventory_history_sync')
           AND h.value->>'running'='false' AND h.ts >= e.recorded_at
           AND (h.value->>'start')::timestamptz <= e.occurred_at
           AND (h.value->>'cursor')::timestamptz >= e.occurred_at+interval '10 seconds'))
      OR (e.occurred_at < now()-interval '3 minutes'
        AND e.recorded_at < now()-interval '45 seconds'
        AND EXISTS (SELECT FROM sync_state WHERE key='inventory_history_sync'
          AND value->>'running'='false' AND (value->>'cursor')::timestamptz > e.occurred_at+interval '1 minute'))
    )
    AND (queued.event_id IS NULL OR
      (queued.state='working' AND queued.receipt->>'outcome'='queued' AND queued.adjustment_id IS NULL
      AND queued.finished_at IS NULL AND queued.event_id=e.id AND queued.order_id=e.reference_document_id))
    AND (fast.key IS NULL OR queued.event_id IS NULL
      OR (queued.receipt->>'checkedAt')::timestamptz < now()-interval '16 seconds'
      OR EXISTS (SELECT FROM sync_state h WHERE h.key IN ('inventory_move_history','inventory_history_sync')
        AND h.value->>'running'='false' AND h.ts > (queued.receipt->>'checkedAt')::timestamptz))
    AND NOT EXISTS (SELECT 1 FROM order_moves m WHERE m.order_id=e.reference_document_id
      AND m.finished_at IS NULL AND (m.state='applying' OR
        (m.state='working' AND m.event_id<>e.id AND m.receipt->>'outcome'='queued')))
  ORDER BY COALESCE((queued.receipt->>'checkedAt')::timestamptz,e.occurred_at),e.id LIMIT 10`;

// Allocate the regular Stock Track number and both warehouse legs atomically,
// already locked for application. No editable draft, no second Lark card.
async function reserve(r, changes, history, event, proof) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('inventory-adjustment-number'))");
    const claim = await client.query(
      `UPDATE order_moves SET state='applying',receipt=$2
      WHERE event_id=$1 AND state='working' AND adjustment_id IS NULL RETURNING order_id`,
      [r.eventId, r],
    );
    if (!claim.rowCount) throw Error('Move already claimed');
    const stored = await readPrior(claim.rows[0].order_id, r.eventId, client);
    if (JSON.stringify(stored) !== JSON.stringify(history)) {
      issue(r, '上次调仓记录发生变化，需核对上次补调');
      throw Error('Move history changed');
    }
    if (proof) {
      const fresh = await sharedMoves(
        client,
        event,
        r.lines.filter((l) => l.part && l.moved),
      );
      if (
        !fresh.balances ||
        JSON.stringify(fresh.ids) !== JSON.stringify(proof.ids) ||
        JSON.stringify([...fresh.balances]) !== JSON.stringify([...proof.balances])
      ) {
        issue(r, '共用组件的调仓流水发生变化，请核对两仓');
        throw Error('Shared adjustment changed');
      }
    }
    const conflict = await client.query(
      `
      SELECT 1 FROM adjustment_lines l JOIN adjustments a ON a.id=l.adjustment_id
      WHERE l.item_id=ANY($1::int[]) AND (a.status='applying' OR (a.applied_at >= $2 AND NOT (a.id=ANY($4::int[])))
        OR (a.move_event_id IS NULL AND a.applied_at >= $3)) LIMIT 1`,
      [changes.map((c) => c.itemId), r.at, history[0]?.occurred_at ?? r.at, proof?.ids ?? []],
    );
    // Manual corrections made in Shopify or another app have no Stock Track
    // adjustment number. Check both warehouses, excluding verified prior legs.
    const edited = await client.query(
      `SELECT 1 FROM inventory_ledger l JOIN inventory_events e ON e.id=l.event_id
       WHERE l.item_id=ANY($1::int[]) AND l.location_id=ANY($2::int[])
         AND l.state IN ('available','on_hand') AND l.occurred_at >= $3
         AND (e.source_type IN ('admin_manual','stocktake','adjustment')
           OR (e.source_type='external_app' AND e.reason IN ('manual_adjustment','correction')))
         AND NOT EXISTS (SELECT 1 FROM adjustments a WHERE a.shopify_group_gid=e.shopify_group_gid
            AND a.move_event_id IS NOT NULL AND a.status='applied') LIMIT 1`,
      [changes.map((c) => c.itemId), changes.map((c) => c.locationId), history[0]?.occurred_at ?? r.at],
    );
    const manual = await manualRows(client, r);
    addManualReferences(r, manual);
    if (conflict.rowCount || edited.rowCount || manual.length) {
      issue(r, '组件有其他调整或处理中记录，请核对两仓流水');
      throw Error('Existing adjustment');
    }
    const {
      rows: [{ n }],
    } = await client.query('SELECT COALESCE(max(number),0)::int+1 n FROM adjustments');
    const number = newAdjustmentDisplayNumber(n);
    const notes = '调仓操作 · ' + r.orderName + ' · ' + r.route + ' · Stock Track · #' + r.eventId;
    const {
      rows: [a],
    } = await client.query(
      `INSERT INTO adjustments
      (number,display_number,reason_id,notes,status,idempotency_key,move_event_id)
      VALUES ($1,$2,(SELECT id FROM adjustment_reasons WHERE name='调仓操作'),$3,'applying',$4,$5)
      RETURNING id`,
      [n, number, notes, idempotencyKey(), r.eventId],
    );
    await client.query(
      `INSERT INTO adjustment_participants(adjustment_id,role,display_name_snapshot)
      VALUES ($1,'recorded_by','Stock Track'), ($1,'handled_by','Stock Track')`,
      [a.id],
    );
    for (const c of changes) {
      const line = await client.query(
        `INSERT INTO adjustment_lines
        (adjustment_id,item_id,location_id,qty_before,delta,qty_after)
        SELECT $1,item_id,location_id,$4,$5,$6 FROM current_levels
        WHERE item_id=$2 AND location_id=$3 AND available=$4 AND on_hand=$7 RETURNING id`,
        [a.id, c.itemId, c.locationId, c.before, c.delta, c.after, c.onHand],
      );
      if (!line.rowCount) {
        issue(r, '提交前组件库存发生变化，请重新核对两仓余额');
        throw Error('Stock changed');
      }
    }
    await client.query('UPDATE order_moves SET adjustment_id=$2 WHERE event_id=$1', [r.eventId, a.id]);
    await client.query('COMMIT');
    return { id: a.id, number };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function addManualReferences(r, manual) {
  if (!manual.length) return;
  r.adjustments = [...new Set(manual.map((x) => x.display_number + ' (' + x.status + ')'))];
  issue(r, '发现关联的人工调整，已停止自动补调');
}
async function finish(r) {
  if (!r.outcome) r.outcome = r.issues.length ? 'stopped' : 'not_needed';
  await q(
    `UPDATE order_moves SET state=$2,receipt=$3,finished_at=now()
    WHERE event_id=$1 AND finished_at IS NULL`,
    [r.eventId, r.issues.length ? 'review' : 'complete', r],
  );
}
function fallbackLines(r, audit) {
  if (r.lines.length) return;
  for (const a of audit.filter((x) => x.event === r.eventId && x.state === 'available' && x.delta > 0)) {
    const changes = audit.filter(
      (x) => x.event === r.eventId && x.item === a.item && x.state === 'available',
    );
    r.lines.push({
      no: String(r.lines.length + 1),
      title: a.title,
      sku: a.sku,
      barcode: a.barcode,
      qty: a.delta,
      moved: null,
      source: '仅调仓流水 · 待核对',
      moves: changes.map((x) => ({
        location: x.loc.split('/').pop(),
        delta: x.delta,
        after: x.after,
      })),
    });
  }
}

// Only pre-submission work can wait. An allocated number, even with a lost
// response, is never reclaimable by this path.
async function deferMove(event, r) {
  const now = new Date().toISOString();
  const queuedAt = event.queued_at || now;
  Object.assign(r, { outcome: 'queued', queuedAt, checkedAt: now });
  const claim = await q(
    `UPDATE order_moves m SET receipt=$2
    WHERE event_id=$1 AND state='working' AND adjustment_id IS NULL AND finished_at IS NULL
      AND NOT EXISTS (SELECT FROM adjustments a WHERE a.move_event_id=m.event_id)`,
    [event.id, r],
  );
  if (!claim.rowCount) throw Error('Move already submitted');
  return r;
}

export async function processMove(ctx, event, io = {}) {
  if (ctx.shop !== shop) throw Error('Unexpected shop');
  let r = baseReceipt(event);
  const claim = await q(
    `INSERT INTO order_moves(event_id,group_gid,order_id,state,receipt)
     VALUES ($1,$2,$3,'working',$4) ON CONFLICT (event_id) DO UPDATE SET receipt=excluded.receipt
     WHERE $5 AND order_moves.state='working' AND order_moves.receipt->>'outcome'='queued'
       AND order_moves.receipt->>'queuedAt'=$6 AND order_moves.adjustment_id IS NULL
       AND order_moves.order_id=excluded.order_id AND order_moves.group_gid=excluded.group_gid
       AND order_moves.finished_at IS NULL AND order_moves.send_started_at IS NULL
       AND NOT EXISTS (SELECT FROM adjustments WHERE move_event_id=$1)
     RETURNING event_id`,
    [event.id, event.shopify_group_gid, event.order_id, r, event.queue_enabled === true, event.queued_at],
  );
  if (!claim.rowCount) return;
  let audit = [];
  try {
    audit = await readAudit(event.order_id);
    const getOrder = io.readOrder || readOrder;
    const order = await getOrder(ctx, event.order_id);
    const history = await readPrior(event.order_id, event.id);
    r = planMove(event, order, audit, history);
    fallbackLines(r, audit);
    const parts = r.lines.filter((l) => l.part && l.moved);
    if (/^#CGP\d+$/.test(r.orderName)) {
      const manual = await manualRows(pool, r);
      if (parts.length || r.issues.length) addManualReferences(r, manual);
      else if (
        r.addedSkus?.length &&
        manual.some((a) => !a.item || r.lines.some((l) => l.moved && l.item === a.item))
      ) {
        r.adjustments = [...new Set(manual.map((a) => a.display_number + ' (' + a.status + ')'))];
        issue(r, '追加商品已有人工调整，请检查是否重复扣减');
      } else if (manual.length)
        r.notes.push(
          '关联人工调整 · ' +
            [...new Set(manual.map((a) => a.display_number))].join('、') +
            '，本次仅移动独立行',
        );
    }
    // Shopify sometimes publishes only one side of an order or the bundle
    // purchase first. Wait for those rows without reserving any adjustment.
    if (
      event.early &&
      event.queue_enabled &&
      r.issues.length &&
      r.issues.every((reason) =>
        [
          '订单行重复或两仓占用流水不完整',
          '订单时间线与调仓流水不唯一或不一致',
          '套装原始订单占用不匹配',
          '未确认 Bundles.app 在原发货仓的组件扣减',
          '未核实另售组件的 Shopify 原始占用',
          '调仓仓库不完整或不属于 UK 与 CN',
          '调仓流水与订单商品不匹配',
        ].includes(reason),
      )
    ) {
      r.waitingHistory = true;
      return await deferMove(event, r);
    }
    if (parts.length) {
      if (Date.now() - new Date(r.at) > 3600000 || +new Date(r.at) > Date.now())
        issue(r, '调仓超过一小时或时间异常');
      if (!r.issues.length) {
        const proof = event.queue_enabled ? await sharedMoves(pool, event, parts) : null;
        if (proof?.wait) return await deferMove(event, r);
        if (proof?.conflict) {
          issue(r, '共用组件存在未核实或其他库存调整，请核对两仓');
          await finish(r);
          return r;
        }
        const levels = await (io.readLevels || readLevels)(
          ctx,
          parts.map((l) => l.variantId),
        );
        const cached = await readCached(parts.map((l) => l.item));
        if (proof?.ids.length) {
          // Require both live levels and the local projection to catch up.
          for (const part of parts) {
            const v = levels.find((x) => x?.id === part.variantId);
            for (const loc of [r.from, r.to]) {
              const verified = proof.balances.get(part.item + ':' + loc);
              if (!verified) continue;
              const level = loc === UK ? v?.inventoryItem?.uk : v?.inventoryItem?.cn;
              const row = cached.find((x) => x.item === part.item && x.loc === loc);
              if (!matchesShared(verified, level, row)) return await deferMove(event, r);
            }
          }
          r.verifiedPriorAdjustments = proof.ids;
        }
        const changes = prepareParts(r, levels, cached, proof?.balances);
        // A late arrival from before rollout keeps its original write policy.
        if (
          event.signed_moves !== true &&
          changes.some((c) => c.delta < 0 && (c.after < 0 || c.onHand + c.delta < 0))
        )
          issue(r, '负库存调仓功能启用前的记录，请核对原流水');
        if (changes.length === 2 * parts.length && !r.issues.length) {
          // Re-read after level queries. A later move/cancellation/edit must veto the write.
          const latest = await getOrder(ctx, event.order_id);
          if (
            !latest ||
            JSON.stringify(latest) !== JSON.stringify(order) ||
            JSON.stringify(await readAudit(event.order_id)) !== JSON.stringify(audit)
          ) {
            issue(r, '核对期间订单或调仓流水有更新，请检查最后一次改仓');
            throw Error('Order changed');
          }
          const adjustment = await reserve(r, changes, history, event, proof);
          r.adjustments.push(adjustment.number);
          r.outcome = 'unknown';
          const result = await applyAdjustment({
            id: adjustment.id,
            ctx,
            moveEventId: r.eventId,
            request: io.request,
          });
          if (result.adjustment.status !== 'applied') throw Error('Unconfirmed adjustment');
          r.outcome = 'applied';
          for (const part of parts) {
            part.source = 'Stock Track 自动补调';
            part.moves = changes
              .filter((x) => x.item === part.item)
              .map(({ location, delta, after }) => ({ location, delta, after }));
          }
        }
      }
    }
  } catch (error) {
    fallbackLines(r, audit);
    if (error.failureKind === 'rejected') r.outcome = 'rejected';
    if (r.outcome === 'unknown' && !r.issues.length) {
      r.outcome = 'verifying';
      r.expectedGroup = error.expectedGroup || null;
      r.verificationReason = error.missingAfter ? 'missing_balance' : error.failureKind || 'unconfirmed';
      const pending = await q(
        `UPDATE order_moves m SET receipt=$2 FROM adjustments a
        WHERE m.event_id=$1 AND m.state='applying' AND m.finished_at IS NULL AND m.adjustment_id=a.id
          AND a.status='applying' AND a.move_event_id=m.event_id AND a.reference_document_uri IS NOT NULL`,
        [event.id, r],
      );
      if (pending.rowCount) return r;
      r.outcome = 'unknown';
    }
    issue(
      r,
      error.failureKind === 'rejected'
        ? 'Shopify 拒绝补调，库存未确认'
        : r.outcome === 'unknown'
          ? '补调结果未确认，先查调整单和两仓流水'
          : '无法完成核对，未执行自动补调',
    );
    console.error('[order-move]', event.id, error.failureKind || error.code || 'verify');
  }
  await finish(r);
  return r;
}

async function notify(config, send) {
  const pending = await q(`SELECT event_id,receipt FROM order_moves WHERE finished_at IS NOT NULL
    AND send_started_at IS NULL ORDER BY event_id LIMIT 15`);
  for (const row of pending.rows) {
    const payload = moveNotice(row.receipt, { shop, handle: process.env.SHOPIFY_APP_HANDLE });
    // A group webhook has no idempotency key. Never resend on ambiguous timeout.
    const claimed = await q(
      'UPDATE order_moves SET send_started_at=now() WHERE event_id=$1 AND send_started_at IS NULL',
      [row.event_id],
    );
    if (!claimed.rowCount) continue;
    try {
      await send({ webhookUrl: config.webhookUrl, secret: config.secret, payload });
      const result = await q(
        `UPDATE order_moves m SET sent_at=now()
        FROM inventory_events e WHERE m.event_id=$1 AND m.event_id=e.id
        RETURNING ceil(extract(epoch FROM (m.sent_at-e.occurred_at)))::int AS seconds`,
        [row.event_id],
      );
      console.log(
        '[order-move] notified',
        row.event_id,
        row.receipt.outcome,
        result.rows[0]?.seconds,
        'seconds',
      );
    } catch {
      await q("UPDATE order_moves SET send_error='Lark delivery unconfirmed' WHERE event_id=$1", [
        row.event_id,
      ]);
      console.error('[order-move] check Lark delivery', row.event_id);
    }
  }
}

// This pass runs under the scheduler lock. A pending receipt is never eligible
// for another mutation. Only its matching ledger can confirm it.
async function verifyPending() {
  const pending = await q(`SELECT event_id,receipt FROM order_moves WHERE state='applying'
    AND finished_at IS NULL AND receipt->>'outcome'='verifying' ORDER BY event_id`);
  for (const row of pending.rows) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const result = await reconcileMove(db, row.event_id);
      if (result !== 'waiting' && result !== 'verified') {
        const r = row.receipt;
        r.outcome = 'unknown';
        issue(
          r,
          result === 'timeout'
            ? '等待 Shopify 流水超时，请先核实调整单'
            : '调整单与 Shopify 流水不一致，请核对两仓',
        );
        await db.query(
          `UPDATE order_moves SET state='review',receipt=$2,finished_at=now()
          WHERE event_id=$1 AND state='applying' AND finished_at IS NULL AND receipt->>'outcome'='verifying'`,
          [row.event_id, r],
        );
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      console.error('[order-move] verification failed', row.event_id, error.code || 'check');
    } finally {
      db.release();
    }
  }
}
export async function runMoves(io = {}) {
  return withLock('stock-track-order-moves', 0, async () => {
    const ctx = io.ctx || (await offlineCtx());
    if (ctx.shop !== shop) throw Error('Unexpected shop');
    // The advisory lock is held for this entire pass. Any in-flight rows found
    // here survived a crash. Do not reissue the mutation, even on pod restart.
    const stranded =
      await q(`SELECT m.receipt,a.display_number,a.status,a.reference_document_uri FROM order_moves m
      LEFT JOIN adjustments a ON a.id=m.adjustment_id WHERE finished_at IS NULL AND m.receipt->>'outcome' IS DISTINCT FROM 'verifying'
      AND NOT (m.state='working' AND m.adjustment_id IS NULL AND COALESCE(m.receipt->>'outcome','')='queued')`);
    for (const { receipt, display_number, status, reference_document_uri } of stranded.rows) {
      if (display_number && status === 'applying' && reference_document_uri && !receipt.issues.length) {
        receipt.adjustments = [display_number];
        receipt.outcome = 'verifying';
        receipt.verificationReason = 'interrupted';
        await q(
          "UPDATE order_moves SET receipt=$2 WHERE event_id=$1 AND state='applying' AND finished_at IS NULL",
          [receipt.eventId, receipt],
        );
        continue;
      }
      if (display_number) {
        receipt.adjustments = [display_number];
        receipt.outcome = 'unknown';
      }
      issue(receipt, '任务中断，需检查实际流水，请勿重复扣减');
      await finish(receipt);
    }
    await verifyPending();
    // Expire waiting orders even if the ShopifyQL cursor has stopped. Only
    // unsubmitted requests are eligible, never an ambiguous in-flight write.
    const expired = await q(`SELECT receipt FROM order_moves m
      WHERE state='working' AND adjustment_id IS NULL AND finished_at IS NULL
      AND receipt->>'outcome'='queued' AND (receipt->>'queuedAt')::timestamptz <= now()-interval '15 minutes'
      AND NOT EXISTS (SELECT FROM adjustments a WHERE a.move_event_id=m.event_id)`);
    for (const { receipt } of expired.rows) {
      if (!receipt.waitingHistory) issue(receipt, '共用组件的调仓流水未能及时核实，请核对两仓');
      receipt.outcome = 'stopped';
      await finish(receipt);
    }
    const config = io.config || (await loadLarkConfig());
    if (!config.settings.enabled || !config.webhookUrl) return;
    // Do not make already verified moves wait behind another order's API calls.
    const send = io.send || postLarkMessage;
    await notify(config, send);
    for (const event of (await q(eligible)).rows) {
      const receipt = await processMove(ctx, event, io);
      if (receipt && !['queued', 'verifying'].includes(receipt.outcome)) await notify(config, send);
    }
  });
}

// A pair of level changes is a wake-up signal only. A webhook can never
// create an order_moves row, authorize a write or confirm an adjustment.
export async function needsMoveScan() {
  const {
    rows: [row],
  } = await q(
    `
    SELECT EXISTS (
      SELECT FROM inventory_ledger l JOIN locations o ON o.id=l.location_id
      WHERE l.occurred_at > GREATEST(s.ts,now()-interval '3 minutes')
        AND l.state='available' AND o.shopify_gid IN ($1,$2)
      GROUP BY l.item_id
      HAVING count(DISTINCT o.shopify_gid)=2 AND bool_or(l.attribution IN ('pending','matched'))
    ) OR EXISTS (
      SELECT FROM inventory_events e LEFT JOIN order_moves m ON m.event_id=e.id
      WHERE e.reason='fulfillment_location_changed' AND e.reference_document_type='Order'
        AND e.occurred_at > s.ts AND e.occurred_at > now()-interval '1 hour'
        AND m.finished_at IS NULL
    ) AS hot
    FROM sync_state s WHERE s.key='order_moves_fast_enabled'`,
    [UK, CN],
  );
  return row?.hot === true;
}

// The same advisory lock as regular history prevents a move seeing half an
// import. A busy lock does not consume either the scan or the next dispatch.
export function moveScheduler({
  now = Date.now,
  hot = needsMoveScan,
  readDelay = historyReadDelay,
  sync = async () => runHistorySync(await offlineCtx(), { recentMoves: true }),
  dispatch = runMoves,
  lock = withLock,
} = {}) {
  let nextIdle = 0,
    nextScan = 0,
    busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const active = await hot();
      if (!active && now() < nextIdle) return;
      await lock('shopify-heavy', 0, async () => {
        // Allow a little scheduling drift. queryWindow waits out the exact
        // remainder before contacting Shopify, including across regular scans.
        if (active && now() + 500 >= nextScan && readDelay() <= 500) {
          nextScan = now() + 16000;
          try {
            await sync();
          } catch (err) {
            // Existing verified receipts and timeouts must still progress.
            console.error('[order-move] history', err.code || 'unavailable');
          }
        }
        await dispatch();
        nextIdle = now() + 60000;
      });
    } finally {
      busy = false;
    }
  };
}

export async function startMoves() {
  if (process.env.STOCK_TRACK_ORDER_MOVES !== 'enabled' || process.env.SHOP !== shop) return;
  await q(
    "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_enabled','{}',now()) ON CONFLICT DO NOTHING",
  );
  await q(
    "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_bidirectional_enabled','{}',now()) ON CONFLICT DO NOTHING",
  );
  await q(
    "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_signed_enabled','{}',now()) ON CONFLICT DO NOTHING",
  );
  await q(
    "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_mixed_enabled','{}',now()) ON CONFLICT DO NOTHING",
  );
  await q(
    "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_queue_enabled','{}',now()) ON CONFLICT DO NOTHING",
  );
  await q(
    "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_fast_enabled','{}',now()) ON CONFLICT DO NOTHING",
  );
  await q(
    "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_edits_enabled','{}',now()) ON CONFLICT DO NOTHING",
  );
  const run = moveScheduler();
  const tick = () => run().catch((e) => console.error('[order-move] scheduler', e.code || 'unavailable'));
  console.log('[order-move] enabled for new events');
  setInterval(tick, 4000);
  await tick();
}

export async function moveHistory(eventId) {
  const result = await q(
    `SELECT m.event_id,m.receipt,m.state,m.sent_at,m.send_error,m.adjustment_id
    FROM order_moves m WHERE m.order_id=(SELECT order_id FROM order_moves WHERE event_id=$1)
    ORDER BY (m.receipt->>'at')::timestamptz,m.event_id`,
    [eventId],
  );
  if (!result.rowCount) return null;
  return { moves: result.rows, manual: await manualRows(pool, result.rows[0].receipt) };
}
