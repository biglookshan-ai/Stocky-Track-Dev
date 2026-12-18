import test from 'node:test';
import assert from 'node:assert/strict';
import { planMove, prepareParts, UK, CN } from '../src/move-plan.js';
import { moveNotice } from '../src/move-notice.js';
import { processMove, runMoves, moveHistory } from '../src/order-moves.js';
import { initDb, pool, q } from '../src/db.js';
import { manualRows } from '../src/move-source.js';
import { applyAdjustment, buildReversalDraft } from '../src/adjustments.js';

const shop = 'cinegearpro.myshopify.com';
const gid = (type, id) => 'gid://shopify/' + type + '/' + id;
const item = (i) => gid('InventoryItem', i);
const variant = (i) => gid('ProductVariant', i);
const before = (min) => new Date(Date.now() - min * 60000).toISOString();
function fixture() {
  const event = {
    id: '103',
    order_id: '42',
    occurred_at: before(5),
    staff_name: 'Manager',
    shopify_group_gid: gid('InventoryAdjustmentGroup', '103'),
  };
  const audit = [];
  function post(id, i, loc, state, delta) {
    const bundle = id === '102',
      move = id === '103';
    audit.push({
      event: id,
      app: bundle ? '1215218' : '1',
      at: move ? event.occurred_at : before(10),
      reason: bundle ? 'correction' : move ? 'fulfillment_location_changed' : 'purchase',
      variant: variant(i),
      item: item(i),
      loc,
      state,
      delta,
      after: 3,
      attribution: 'shopifyql',
    });
  }
  for (const i of [1, 2]) {
    const qty = i === 1 ? 2 : 1;
    for (const state of ['available', 'committed']) {
      const d = state === 'available' ? qty : -qty;
      post('101', i, UK, state, -d);
      post('103', i, UK, state, d);
      post('103', i, CN, state, -d);
    }
  }
  for (const i of [3, 4])
    for (const state of ['available', 'on_hand']) post('102', i, UK, state, i === 3 ? -1 : -2);
  const parts = [3, 4].map((i) => ({
    title: 'Part ' + i,
    variant_id: i,
    quantity_in_bundle: i - 2,
    bundle_variant_id: 2,
    sku: 'P' + i,
  }));
  const lines = [1, 2].map((i) => ({
    title: i === 1 ? 'Gift' : 'Kit',
    id: gid('LineItem', i),
    quantity: 3 - i,
    currentQuantity: 3 - i,
    unfulfilledQuantity: 3 - i,
    requiresShipping: true,
    sku: 'P' + i,
    variant: {
      id: variant(i),
      inventoryItem: { id: item(i), tracked: true },
      barcode: i === 1 ? '123' : 'PK111',
      recipe: i === 1 ? null : { jsonValue: parts.map((x) => ({ ...x, quantity: x.quantity_in_bundle })) },
    },
  }));
  const args = {
    total_quantity: 3,
    origin_location_id: 43451853,
    destination_location_id: 37034445,
    moved_line_item_ids: [1, 2],
    list_item_content: lines.map((p) => ({ sku: p.sku, quantity: p.quantity })),
  };
  const order = {
    id: gid('Order', 42),
    name: '#CGP900000',
    createdAt: before(11),
    displayFulfillmentStatus: 'UNFULFILLED',
    kits: { jsonValue: parts },
    lineItems: { nodes: lines },
    events: {
      nodes: [{ action: 'fulfillment_order_moved', createdAt: event.occurred_at, arguments: [args] }],
    },
  };
  const level = () => ({
    isActive: true,
    updatedAt: before(10),
    quantities: [
      { name: 'available', quantity: 4 },
      { name: 'on_hand', quantity: 5 },
    ],
  });
  const variants = [3, 4].map((i) => ({
    id: variant(i),
    sku: 'P' + i,
    inventoryItem: { id: item(i), tracked: true, uk: level(), cn: level() },
  }));
  const cache = [3, 4].flatMap((i) =>
    [UK, CN].map((loc, j) => ({
      item_id: i,
      item: item(i),
      loc,
      location_id: j + 1,
      available: 4,
      on_hand: 5,
    })),
  );
  return { event, order, audit, args, lines, parts, variants, cache };
}
function plan(f) {
  const r = planMove(f.event, f.order, f.audit);
  return { r, changes: prepareParts(r, f.variants, f.cache) };
}
test('exact debit, gift and legacy kit move only parts with their multipliers', () => {
  const { r, changes } = plan(fixture());
  assert.deepEqual(r.issues, []);
  assert.deepEqual(
    changes.map((c) => [c.itemId, c.delta]),
    [
      [3, 1],
      [3, -1],
      [4, 2],
      [4, -2],
    ],
  );
  assert.equal(r.lines.length, 4);
});
test('moving one gift only shows the whole order and does not move the kit', () => {
  const f = fixture();
  f.audit = f.audit.filter((x) => x.event !== '103' || x.item === item(1));
  for (const row of f.audit.filter((x) => x.event === '103')) row.delta /= 2;
  Object.assign(f.args, {
    total_quantity: 1,
    moved_line_item_ids: [1],
    list_item_content: [{ sku: 'P1', quantity: 1 }],
  });
  const { r, changes } = plan(f);
  assert.deepEqual(r.issues, []);
  assert.equal(changes.length, 0);
  assert.deepEqual(
    r.lines.map((x) => x.moved),
    [1, 0, 0, 0],
  );
  const card = moveNotice(r, { shop }).card;
  assert.match(card.header.title.content, /调仓操作/);
  assert.match(JSON.stringify(card), /无需补调/);
});
test('two seconds of audit rounding tolerated with identical item IDs, quantities and locations', () => {
  const f = fixture();
  f.order.events.nodes[0].createdAt = new Date(+new Date(f.event.occurred_at) + 2000);
  assert.equal(plan(f).changes.length, 4);
});
for (const [label, breakIt] of Object.entries({
  'third warehouse': (f) => (f.audit[1].loc = gid('Location', 55)),
  'missing committed': (f) => f.audit.splice(4, 1),
  'duplicate event line': (f) => f.audit.push(f.audit[1]),
  'missing debit': (f) => f.audit.pop(),
  'wrong bundle app': (f) => (f.audit.at(-1).app = '12'),
  'double debit': (f) => f.audit.push(f.audit.at(-1)),
  'wrong quantity': (f) => (f.parts[1].quantity_in_bundle = 5),
  'unknown kit': (f) => (f.order.kits = null),
  'changed recipe': (f) => (f.lines[1].variant.recipe = null),
  'nested part': (f) => (f.variants[1].recipe = { id: 'nested' }),
  'inactive CN': (f) => (f.variants[0].inventoryItem.cn.isActive = false),
  'newer Shopify update': (f) => (f.variants[1].inventoryItem.uk.updatedAt = before(1)),
  'insufficient CN': (f) => {
    f.variants[1].inventoryItem.cn.quantities[0].quantity = 1;
    f.cache[3].available = 1;
  },
  'cache mismatch': (f) => (f.cache[0].on_hand = 4),
  'non matching SKU': (f) => (f.variants[0].sku = 'x'),
  cancelled: (f) => (f.order.cancelledAt = before(1)),
  'part fulfilled': (f) => (f.lines[1].unfulfilledQuantity = 0),
  'changed assignment': (f) => (f.args.destination_location_id = 43451853),
  'same item twice': (f) => f.lines.push(f.lines[1]),
  'different item ID': (f) => (f.args.moved_line_item_ids = [2, 6]),
  'second transfer': (f) => f.order.events.nodes.push(f.order.events.nodes[0]),
  'adjusted by another app': (f) => f.audit.push({ ...f.audit[0], reason: 'correction' }),
})) {
  test('no write · ' + label, () => {
    const f = fixture();
    breakIt(f);
    const { r, changes } = plan(f);
    assert.equal(changes.length, 0);
    assert.ok(r.issues.length);
    assert.equal(moveNotice(r, { shop }).card.header.template, 'orange');
  });
}

// Run against an empty, isolated test database on a private local socket only.
// Both Shopify writes and Lark delivery are injected fakes.
test('isolated PostgreSQL move lifecycle', { skip: !process.env.MOVE_TEST_SOCKET }, async (t) => {
  const socket = process.env.MOVE_TEST_SOCKET;
  assert.match(socket, /^\/tmp\/[a-zA-Z0-9._/-]+$/);
  process.env.DATABASE_URL =
    'postgresql://localhost:56352/stock_move_test?host=' + encodeURIComponent(socket);
  await initDb();
  t.after(() => pool.end());
  const f = fixture();
  await q("INSERT INTO locations(id,shopify_gid,name) VALUES (1,$1,'UK'),(2,$2,'CN')", [UK, CN]);
  for (const i of [1, 2, 3, 4]) {
    await q('INSERT INTO items(id,sku,shopify_variant_gid,shopify_inventory_item_gid) VALUES ($1,$2,$3,$4)', [
      i,
      'P' + i,
      variant(i),
      item(i),
    ]);
    await q(
      'INSERT INTO current_levels(item_id,location_id,available,on_hand) VALUES ($1,1,4,5),($1,2,4,5)',
      [i],
    );
  }
  for (const a of f.audit) {
    await q(
      `INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,reason,app_shopify_id,
      reference_document_type,reference_document_id,recorded_at) VALUES ($1,$2,$3,$4,$5,'Order','42',$3)
      ON CONFLICT(id) DO NOTHING`,
      [a.event, gid('InventoryAdjustmentGroup', a.event), a.at, a.reason, a.app],
    );
    await q(
      `INSERT INTO inventory_ledger(item_id,location_id,state,delta,qty_after,occurred_at,source_type,attribution,event_id)
      VALUES ($1,$2,$3,$4,$5,$6,'order','shopifyql',$7)`,
      [a.item.split('/').pop(), a.loc === UK ? 1 : 2, a.state, a.delta, a.after, a.at, a.event],
    );
  }
  await q(
    `INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_enabled','{}',now()),
    ('inventory_history_sync',$1,now())`,
    [{ cursor: before(0), running: false }],
  );
  let writes = 0;
  const sent = [];
  const io = {
    ctx: { shop },
    config: { settings: { enabled: true }, webhookUrl: 'fake' },
    readOrder: async () => f.order,
    readLevels: async () => f.variants,
    send: async ({ payload }) => sent.push(payload),
    request: async (_, mutation, { input, idempotencyKey }) => {
      writes++;
      assert.ok(idempotencyKey);
      assert.match(mutation, /@idempotent/);
      assert.deepEqual(
        input.changes.map((x) => x.changeFromQuantity),
        [4, 4, 4, 4],
      );
      return {
        inventoryAdjustQuantities: {
          userErrors: [],
          inventoryAdjustmentGroup: {
            id: gid('InventoryAdjustmentGroup', 104),
            createdAt: new Date(),
            changes: input.changes.map((x) => ({
              name: 'available',
              delta: x.delta,
              item: { id: x.inventoryItemId },
              location: { id: x.locationId },
              quantityAfterChange: 4 + x.delta,
            })),
          },
        },
      };
    },
  };
  await runMoves(io);
  assert.equal(writes, 0);
  assert.equal(sent.length, 0);
  await q("UPDATE sync_state SET ts=now()-interval '1 hour' WHERE key='order_moves_enabled'");
  await Promise.all([runMoves(io), runMoves(io)]);
  await runMoves(io);
  assert.equal(sent.length, 1);
  assert.equal(writes, 1);
  assert.match(sent[0].card.header.title.content, /已完成/);
  const hist = await moveHistory('103');
  assert.equal(hist.moves[0].state, 'complete');
  assert.ok(hist.moves[0].sent_at);
  const adj = hist.moves[0].adjustment_id;
  assert.equal((await q('SELECT * FROM adjustment_lines WHERE adjustment_id=$1', [adj])).rowCount, 4);
  await assert.rejects(() => applyAdjustment({ id: adj, ctx: io.ctx }), /重复提交/);
  await q(
    "INSERT INTO adjustments(number,display_number,notes,status) VALUES (88,'A0088','#CGP900000 转仓','applied')",
  );
  await q(
    'INSERT INTO adjustment_lines(adjustment_id,item_id,location_id,delta) SELECT id,3,2,-1 FROM adjustments WHERE number=88',
  );
  assert.equal((await moveHistory('103')).manual.length, 1);
  assert.equal(await processMove(io.ctx, f.event, io), undefined);
  await assert.rejects(() => buildReversalDraft({ adjustmentId: adj }), /双仓/);
  await t.test('manual entries take precedence over an automatic adjustment', async () => {
    assert.deepEqual(
      (await manualRows(pool, hist.moves[0].receipt)).map((a) => a.display_number),
      ['A0088'],
    );
  });
  async function resetCase() {
    await q('DELETE FROM adjustment_participants');
    await q('DELETE FROM adjustment_lines');
    await q('UPDATE order_moves SET adjustment_id=NULL');
    await q('DELETE FROM adjustments');
    await q('DELETE FROM order_moves');
    await q('UPDATE current_levels SET available=4,on_hand=5');
    sent.length = 0;
    writes = 0;
  }
  await t.test('manual correction found before mutation blocks even if stock would match', async () => {
    await resetCase();
    await q(
      "INSERT INTO adjustments(number,display_number,notes,status) VALUES (88,'A0088','#CGP900000转仓','applied')",
    );
    await q(
      'INSERT INTO adjustment_lines(adjustment_id,item_id,location_id,delta) SELECT id,3,2,-1 FROM adjustments WHERE number=88',
    );
    await runMoves(io);
    await runMoves(io);
    assert.equal(writes, 0);
    assert.equal(sent.length, 1);
    assert.match(JSON.stringify(sent[0].card), /A0088/);
  });
  for (const failure of ['network', 'partial response', 'stale quantity']) {
    await t.test('manual review and no retry on ' + failure, async () => {
      await resetCase();
      const fail = {
        ...io,
        request: async () => {
          writes++;
          if (failure === 'network') throw Error('lost response');
          if (failure === 'partial response')
            return {
              inventoryAdjustQuantities: { inventoryAdjustmentGroup: { id: 'partial', changes: [] } },
            };
          return {
            inventoryAdjustQuantities: { userErrors: [{ code: 'STALE_QUANTITY', message: 'changed' }] },
          };
        },
      };
      await runMoves(fail);
      await runMoves(io);
      assert.equal(writes, 1);
      assert.equal(sent.length, 1);
      assert.match(sent[0].card.header.title.content, /待核对/);
      assert.doesNotMatch(JSON.stringify(sent[0].card), /Stock Track 自动补调/);
      const row = (await moveHistory(103)).moves[0];
      assert.equal(row.state, 'review');
      await assert.rejects(() => applyAdjustment({ id: row.adjustment_id, ctx: io.ctx }), /重复提交/);
    });
  }
  await t.test('order changes between reads', async () => {
    await resetCase();
    let reads = 0;
    await runMoves({
      ...io,
      readOrder: async () => (++reads === 1 ? f.order : { ...f.order, cancelledAt: before(1) }),
    });
    assert.equal(writes, 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0].card.header.title.content, /待核对/);
  });
  await t.test('Lark timeout never repeats inventory writes or duplicate alerts', async () => {
    await resetCase();
    let attempts = 0;
    await runMoves({
      ...io,
      send: async () => {
        attempts++;
        throw Error('timeout');
      },
    });
    await runMoves(io);
    assert.equal(writes, 1);
    assert.equal(attempts, 1);
    assert.equal(sent.length, 0);
    assert.ok((await moveHistory(103)).moves[0].send_error);
  });
  await t.test('interrupted process does not resubmit to Shopify', async () => {
    await q("UPDATE order_moves SET state='applying',finished_at=NULL,send_started_at=NULL,send_error=NULL");
    await runMoves(io);
    assert.equal(writes, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].card.header.title.content, /待核对/);
  });
});
