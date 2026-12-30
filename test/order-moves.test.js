import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { planMove, prepareParts, UK, CN } from '../src/move-plan.js';
import { moveNotice } from '../src/move-notice.js';
import { runHistorySync } from '../src/inventory-history.js';
import { needsMoveScan, processMove, runMoves, moveHistory } from '../src/order-moves.js';
import { initDb, pool, q, getState, setState } from '../src/db.js';
import { manualRows, reconcileMove } from '../src/move-source.js';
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
test('component transfers use signed balances and preserve the exact moved quantity', () => {
  for (const from of [-9, -1, 0, 1, 20]) {
    for (const to of [-9, -1, 0, 1, 20]) {
      const f = fixture();
      for (const [i, v] of f.variants.entries()) {
        for (const [j, key] of ['uk', 'cn'].entries()) {
          const n = j === 0 ? from : to;
          const level = v.inventoryItem[key];
          level.quantities[0].quantity = n;
          level.quantities[1].quantity = n + i;
          Object.assign(f.cache[2 * i + j], { available: n, on_hand: n + i });
        }
      }
      const { r, changes } = plan(f);
      assert.deepEqual(r.issues, []);
      assert.deepEqual(
        changes.map((x) => x.after),
        [from + 1, to - 1, from + 2, to - 2],
      );
      assert.deepEqual(
        changes.map((x) => x.item),
        [item(3), item(3), item(4), item(4)],
      );
      assert.equal(
        changes.reduce((sum, c) => sum + c.delta, 0),
        0,
      );
    }
  }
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
  assert.match(card.header.title.content, /Warehouse move/);
  assert.match(JSON.stringify(card), /No Stock Track adjustment required/);
});
function editedGift() {
  const f = fixture();
  f.event.edited_moves = true;
  const at = before(5.25);
  for (const a of f.audit.filter((a) => a.item === item(1) && a.event === '101')) {
    Object.assign(a, { event: '105', at, app: '1830279', reason: 'order_edited' });
  }
  return f;
}
test('verified post-purchase addition leaves exactly the two component pairs', () => {
  const f = editedGift();
  const result = plan(f);
  assert.deepEqual(result.r.issues, []);
  assert.deepEqual(result.r.addedSkus, ['P1']);
  assert.deepEqual(result.changes, plan(fixture()).changes);
  assert.match(JSON.stringify(moveNotice(result.r, { shop })), /Added items verified/);
});
for (const [label, invalidate] of Object.entries({
  'before activation': (f) => delete f.event.edited_moves,
  'missing IDs on kit move': (f) => (f.args.moved_line_item_ids = []),
  'edited kit': (f) => {
    for (const a of f.audit.filter((x) => x.event === '101')) a.reason = 'order_edited';
  },
  'another app': (f) => (f.audit[0].app = 'unknown'),
  'changed SKU used twice': (f) => (f.lines[0].sku = f.lines[1].sku),
  'edited component': (f) => (f.parts[0].sku = f.lines[0].sku),
  'partial edit': (f) => (f.audit[0].delta = -1),
  'missing commitment': (f) => {
    f.audit = f.audit.filter((a) => a.event !== '105' || a.state !== 'committed');
  },
  'same item originally purchased': (f) => f.audit.push({ ...f.audit[0], event: '101', reason: 'purchase' }),
  'released units': (f) => f.audit.filter((a) => a.event === '105').forEach((a) => (a.delta *= -1)),
  'wrong origin': (f) => f.audit.filter((a) => a.event === '105').forEach((a) => (a.loc = CN)),
  'later edit': (f) => f.audit.filter((a) => a.event === '105').forEach((a) => (a.at = before(4))),
  'other change': (f) => f.audit.push({ ...f.audit[0], event: '107', reason: 'order_cancelled' }),
  'unverified source': (f) => (f.audit[0].attribution = 'pending'),
  'bad count after edit': (f) => (f.audit.find((a) => a.event === '105' && a.state === 'committed').after = 0),
  'missing variant': (f) => (f.audit[0].variant = variant(3)),
})) {
  test('no new adjustment for edited orders · ' + label, () => {
    const f = editedGift();
    invalidate(f);
    const { r, changes } = plan(f);
    assert.ok(r.issues.length);
    assert.deepEqual(changes, []);
  });
}
test('empty timeline IDs explain only a fully matched add-on, never an ambiguous transfer', () => {
  const f = editedGift();
  f.audit = f.audit.filter((x) => x.event !== '103' || x.item === item(1));
  Object.assign(f.args, {
    moved_line_item_ids: [],
    total_quantity: 2,
    list_item_content: [{ sku: 'P1', quantity: 2 }],
  });
  const { r, changes } = plan(f);
  assert.deepEqual(r.issues, []);
  assert.equal(r.separateOnly, true);
  assert.deepEqual(changes, []);
  assert.match(JSON.stringify(moveNotice(r, { shop })), /Only the added items moved/);
  for (const bad of [
    { sku: 'P2', quantity: 2 },
    { sku: 'P1', quantity: 1 },
  ]) {
    f.args.list_item_content = [bad];
    assert.ok(plan(f).r.issues.length);
  }
  f.args.list_item_content = [{ sku: 'P1', quantity: 2 }];
  f.args.moved_line_item_ids = [2];
  assert.ok(plan(f).r.issues.length);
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
  'component debit from a different warehouse': (f) => {
    for (const row of f.audit.filter((x) => x.event === '102')) row.loc = CN;
  },
  'debit pair from unrelated events': (f) => (f.audit.at(-1).event = '333'),
  'kit purchase paired to a different variant': (f) =>
    (f.audit.find((x) => x.event === '101' && x.item === item(2)).variant = variant(55)),
  'wrong quantity': (f) => (f.parts[1].quantity_in_bundle = 5),
  'unknown kit': (f) => (f.order.kits = null),
  'changed recipe': (f) => (f.lines[1].variant.recipe = null),
  'nested part': (f) => (f.variants[1].recipe = { id: 'nested' }),
  'inactive CN': (f) => (f.variants[0].inventoryItem.cn.isActive = false),
  'newer Shopify update': (f) => (f.variants[1].inventoryItem.uk.updatedAt = before(1)),
  'missing actual balance': (f) => {
    f.variants[1].inventoryItem.cn.quantities[0].quantity = null;
    f.cache[3].available = null;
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

// Kit A contains P3 x 1 and P4 x 2. Kit B contains P3 x 3.
// Shopify also moves two standalone P3 units on separate lines.
function mixedFixture() {
  const f = fixture();
  f.event.mixed_moves = true;
  f.event.bidirectional = true;
  f.event.signed_moves = true;
  const { lines, parts, audit, args } = f;
  const b = structuredClone(lines[1]);
  const recipe = { ...parts[0], bundle_variant_id: 5, quantity_in_bundle: 3 };
  parts.push(recipe);
  Object.assign(b, { id: gid('LineItem', 5), sku: 'P5', title: 'Kit B' });
  Object.assign(b.variant, {
    id: variant(5),
    inventoryItem: { id: item(5), tracked: true },
    barcode: 'PK555',
    recipe: { jsonValue: [{ ...recipe, quantity: 3 }] },
  });
  lines.push(b);
  audit.push(
    ...audit.filter((a) => a.item === item(2)).map((a) => ({ ...a, item: item(5), variant: variant(5) })),
  );
  for (const a of audit.filter((a) => a.event === '102' && a.item === item(3))) a.delta = -4;
  const direct = lines[0];
  Object.assign(direct, {
    quantity: 1,
    currentQuantity: 1,
    unfulfilledQuantity: 1,
    title: 'Part 3',
    sku: 'P3',
  });
  Object.assign(direct.variant, { id: variant(3), inventoryItem: { id: item(3), tracked: true } });
  lines.push({ ...direct, id: gid('LineItem', 6) });
  for (const a of audit.filter((a) => a.item === item(1))) {
    Object.assign(a, { item: item(3), variant: variant(3) });
    if (a.event === '103' && a.state === 'available') a.after = 4;
  }
  for (const key of ['uk', 'cn']) f.variants[0].inventoryItem[key].updatedAt = f.event.occurred_at;
  args.moved_line_item_ids = [1, 2, 5, 6];
  args.list_item_content = lines.map((p) => ({ sku: p.sku, quantity: p.quantity }));
  args.total_quantity = 4;
  return f;
}
test('two kits, a standalone component and a gift of the same variant reconcile once per location', () => {
  const f = mixedFixture();
  const { r, changes } = plan(f);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(
    changes.map((x) => [x.itemId, x.delta, x.after]),
    [
      [3, 4, 8],
      [3, -4, 0],
      [4, 2, 6],
      [4, -2, 2],
    ],
  );
  assert.deepEqual(r.lines[0].selected, ['1', '4']);
  assert.equal(r.lines[0].moved, 2);
  assert.equal(r.lines.filter((x) => x.part).length, 2);
  const text = JSON.stringify(moveNotice(r, { shop }));
  for (const word of [
    'Shared component P3',
    'P2 1 × 1 + P5 1 × 3 = 4 units',
    'Separate item P3',
    'Repeated item P3',
    'Order lines 4 · Units 4 · Moved 4',
  ])
    assert.ok(text.includes(word), word);
});
test('separate matched kit debit events and coalesced timeline entry', () => {
  const f = mixedFixture();
  const rows = f.audit.filter((a) => a.event === '102' && a.item === item(3));
  for (const a of rows) a.delta = -1;
  f.audit.push(...rows.map((a) => ({ ...a, event: '108', delta: -3 })));
  f.args.list_item_content.pop();
  f.args.list_item_content[0].quantity = 2;
  const { r, changes } = plan(f);
  assert.deepEqual(r.issues, []);
  assert.equal(changes.length, 4);
});
test('split Shopify balance rows must form one contiguous transfer', () => {
  const f = mixedFixture();
  for (const row of f.audit.filter((a) => a.item === item(3) && a.event === '103')) {
    row.delta /= 2;
    f.audit.push({ ...row, after: row.after - row.delta });
  }
  assert.equal(plan(f).changes.length, 4);
  f.audit.at(-1).after += 3;
  assert.equal(plan(f).changes.length, 0);
});
test('original kit ordered twice on separate lines, only second instance moved', () => {
  const f = fixture();
  f.event.mixed_moves = true;
  f.lines.push({ ...f.lines[1], id: gid('LineItem', 7) });
  f.args.moved_line_item_ids[1] = 7;
  for (const row of f.audit) if (row.event !== '103' && row.item !== item(1)) row.delta *= 2;
  f.parts.push(...structuredClone(f.parts));
  const { r, changes } = plan(f);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.lines[1].selected, ['3']);
  assert.deepEqual(
    changes.map((x) => x.delta),
    [1, -1, 2, -2],
  );
  f.parts.at(-1).quantity_in_bundle++;
  assert.equal(plan(f).changes.length, 0);
});
test('long card keeps exception reasons and all types of mixed rows before truncation', () => {
  const { r } = plan(mixedFixture());
  r.issues.push(
    '订单已部分发货，请核对剩余未发数量',
    '发现关联的人工调整，已停止自动补调',
    '调仓流水与订单商品不匹配',
  );
  r.outcome = 'stopped';
  r.notes = Array(100).fill(r.notes).flat();
  r.lines = Array(80).fill(r.lines).flat();
  const card = moveNotice(r, { shop }).card;
  const text = JSON.stringify(card);
  for (const message of [
    'Partially fulfilled',
    'manual adjustment',
    'does not match',
    'did not submit',
    'Shared component',
    'Separate item',
    'Repeated item',
    'full record',
  ])
    assert.ok(text.includes(message));
  assert.ok(card.elements.length <= 50);
  assert.ok(Buffer.byteLength(text) < 26000);
});
for (const [label, change] of Object.entries({
  'late pre-launch event': (f) => (f.event.mixed_moves = false),
  'duplicated timeline ID': (f) => (f.args.moved_line_item_ids[3] = 1),
  'wrong variant posting': (f) =>
    (f.audit.find((a) => a.event === '103' && a.item === item(3)).variant = variant(100)),
  'standalone purchase not confirmed': (f) =>
    (f.audit = f.audit.filter((a) => !(a.event === '101' && a.item === item(3)))),
  'partial legacy debit': (f) =>
    f.audit.filter((a) => a.event === '102' && a.item === item(3)).forEach((a) => (a.delta = -3)),
  'same SKU different variant': (f) => (f.lines[3].variant = { ...f.lines[3].variant, id: variant(91) }),
  'shared component SKU differs': (f) => (f.parts.at(-1).sku = 'unknown'),
  'post-move level missing': (f) => (f.variants[0].inventoryItem.cn.updatedAt = before(8)),
  'post-move balance stale': (f) =>
    f.audit.find((a) => a.event === '103' && a.item === item(3) && a.state === 'available').after++,
  'still in fulfillment': (f) => (f.order.displayFulfillmentStatus = 'PARTIALLY_FULFILLED'),
  'unexpected duplicate adjustment': (f) => f.audit.push({ ...f.audit.find((a) => a.event === '102') }),
  'different product in timeline': (f) => (f.args.list_item_content[0].sku = 'P5'),
  'nested mixed kit': (f) => (f.variants[0].recipe = { id: 'nested' }),
})) {
  test('mixed receipt stops all component changes · ' + label, () => {
    const f = mixedFixture();
    change(f);
    const { r, changes } = plan(f);
    assert.deepEqual(changes, []);
    assert.ok(r.issues.length);
    const card = moveNotice({ ...r, outcome: 'stopped' }, { shop }).card;
    assert.equal(card.header.template, 'orange');
    assert.match(JSON.stringify(card), /did not submit/);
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
  assert.match(sent[0].card.header.title.content, /Completed/);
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
  async function diagnostics() {
    const sql = await readFile(new URL('../docs/diagnostics/order-moves.sql', import.meta.url), 'utf8');
    const results = await pool.query(sql);
    assert.equal(results.at(-1).command, 'ROLLBACK');
    return results.find((r) => r.command === 'SELECT').rows.map((r) => r.json_build_object);
  }
  await t.test('on-demand log reports an older slow move without customer or receipt fields', async () => {
    const rows = await diagnostics();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].order, '#CGP900000');
    assert.equal(rows[0].completed_in_120s, false);
    assert.equal(rows[0].notification, 'accepted');
    assert.ok(rows[0].seconds.move_to_notification >= 300);
    assert.doesNotMatch(JSON.stringify(rows), /Manager|receipt|sku|lines|staff|webhook/i);
  });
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
    // Don't leave an orphaned manual event from the previous simulated run.
    await q('DELETE FROM inventory_ledger WHERE event_id IS NULL OR event_id NOT IN (101,102,103)');
    await q('DELETE FROM inventory_events WHERE id NOT IN (101,102,103)');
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
  // Mirrors a real transfer: the mutation succeeds but quantityAfterChange
  // is null, and ShopifyQL evidence arrives later than inventory webhooks.
  for (const mode of [
    'late',
    'lost response',
    'double group',
    'wrong on hand',
    'wrong reference',
    'incomplete sync',
    'interrupted',
    'wrong item',
    'wrong after',
    'wrong group',
    'wrong app',
    'missing on_hand',
    'correction',
  ]) {
    await t.test('deferred ledger verification · ' + mode, async () => {
      await resetCase();
      const pending = {
        ...io,
        request: async (...args) => {
          const response = await io.request(...args);
          if (mode === 'lost response') throw Error('remote timeout');
          for (const change of response.inventoryAdjustQuantities.inventoryAdjustmentGroup.changes)
            change.quantityAfterChange = null;
          return response;
        },
      };
      await runMoves(pending);
      await runMoves(pending);
      assert.equal(sent.length, 0);
      const [row] = (await moveHistory(103)).moves;
      assert.equal(row.state, 'applying');
      assert.equal(row.receipt.verificationReason, mode === 'lost response' ? 'unknown' : 'missing_balance');
      assert.equal(writes, 1);
      if (mode === 'interrupted')
        await q("update order_moves set receipt=receipt-'outcome'-'expectedGroup'-'adjustments'");
      const [a] = (await q('SELECT * FROM adjustments WHERE id=$1', [row.adjustment_id])).rows;
      const group = gid('InventoryAdjustmentGroup', mode === 'wrong group' ? 999 : 104);
      await q(
        `INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,reason,app_shopify_id,reference_document_uri)
       VALUES(950,$1,now(),'correction',$2,$3)`,
        [group, mode === 'wrong app' ? '1' : '400595615745', a.reference_document_uri],
      );
      async function historyState(state) {
        await q(
          `INSERT INTO inventory_ledger(item_id,location_id,state,delta,qty_after,occurred_at,source_type,attribution,event_id,reference_document_uri)
          SELECT item_id,location_id,$2,delta,qty_after+CASE WHEN $2='on_hand' THEN 1 ELSE 0 END,now(),'external_app','shopifyql',950,$3
          FROM adjustment_lines WHERE adjustment_id=$1`,
          [a.id, state, a.reference_document_uri],
        );
      }
      if (mode === 'incomplete sync') {
        await q("update adjustments set created_at=now()-interval '6 minutes'");
        await q(
          "update sync_state set value=jsonb_set(value,'{running}','true') where key='inventory_history_sync'",
        );
        await runMoves(pending);
        assert.equal(sent.length, 0);
        await q(
          "update sync_state set value=jsonb_set(value,'{running}','false') where key='inventory_history_sync'",
        );
      }
      if (mode === 'double group')
        await q(
          `INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,reason,app_shopify_id,reference_document_uri)
       VALUES(951,$1,now(),'correction','400595615745',$2)`,
          [gid('InventoryAdjustmentGroup', 505), a.reference_document_uri],
        );
      if (mode === 'late') {
        await historyState('available');
        await runMoves(pending);
        assert.equal(sent.length, 0);
        await historyState('on_hand');
      } else {
        await historyState('available');
        if (mode !== 'missing on_hand') await historyState('on_hand');
      }
      if (mode === 'wrong on hand')
        await q("update inventory_ledger set delta=-delta where event_id=950 and state='on_hand'");
      if (mode === 'wrong reference')
        await q(
          "update inventory_ledger set reference_document_uri='other' where event_id=950 and location_id=2",
        );
      if (mode === 'wrong item')
        await q('UPDATE inventory_ledger SET item_id=1 WHERE event_id=950 AND item_id=3');
      if (mode === 'wrong after')
        await q('UPDATE inventory_ledger SET qty_after=3 WHERE event_id=950 AND location_id=1');
      if (mode === 'missing on_hand')
        await q("UPDATE adjustments SET created_at=now()-interval '16 minutes'");
      // Unrelated subsequent receipts must never be overwritten by the reconciliation.
      await q('UPDATE current_levels SET available=19,on_hand=23 WHERE item_id=3');
      if (mode === 'correction') {
        await q(
          "UPDATE order_moves SET state='review',finished_at=now(),sent_at=now(),send_started_at=now(),receipt=$1",
          [
            {
              ...row.receipt,
              outcome: 'unknown',
              expectedGroup: null,
              issues: ['补调结果未确认，先查调整单和两仓流水'],
            },
          ],
        );
        const client = await pool.connect();
        try {
          const correction = { order: row.receipt.orderName, orderId: '42', group, number: a.display_number };
          assert.equal(
            await reconcileMove(client, 103, { correction: { ...correction, orderId: 'unrelated' } }),
            'skip',
          );
          await client.query('BEGIN');
          assert.equal(await reconcileMove(client, 103, { correction }), 'verified');
          await client.query('COMMIT');
          assert.equal(await reconcileMove(client, 103, { correction }), 'skip');
          const [log] = await diagnostics();
          assert.equal(log.revised_or_out_of_sequence, true);
          assert.equal(log.completed_in_120s, null);
          assert.equal(log.seconds.move_to_notification, null);
        } finally {
          client.release();
        }
      }
      await Promise.all([runMoves(io), runMoves(io)]);
      await runMoves(io);
      assert.equal(writes, 1);
      assert.equal(sent.length, mode === 'correction' ? 0 : 1);
      assert.doesNotMatch(JSON.stringify(sent), /\p{Script=Han}/u);
      const done = (await moveHistory(103)).moves[0];
      const text = JSON.stringify(moveNotice(done.receipt, { shop }));
      assert.doesNotMatch(text, /\p{Script=Han}/u);
      if (['late', 'incomplete sync', 'lost response', 'interrupted', 'correction'].includes(mode)) {
        assert.equal(done.state, 'complete', JSON.stringify(done.receipt.issues));
        assert.equal(done.receipt.verification.group, group);
        assert.match(text, /Verified against Shopify history/);
        assert.deepEqual(
          done.receipt.lines.filter((x) => x.part).flatMap((x) => x.moves.map((m) => m.delta)),
          [1, -1, 2, -2],
        );
        assert.equal(
          (await q('select status from adjustments where id=$1', [a.id])).rows[0].status,
          'applied',
        );
        assert.equal((await q('select * from inventory_ledger where event_id=950')).rowCount, 8);
        assert.equal(
          (await q('select * from current_levels where item_id=3 and available=19 and on_hand=23')).rowCount,
          2,
        );
        if (mode === 'correction') assert.match(text, /Verified complete. No manual adjustment needed/);
      } else {
        assert.equal(done.state, 'review');
        assert.match(text, /Needs review/);
        assert.doesNotMatch(text, /Components adjusted by Stock Track/);
      }
    });
  }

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
      if (failure !== 'stale quantity') {
        assert.equal(sent.length, 0);
        await q("UPDATE adjustments SET created_at=now()-interval '17 minutes' WHERE status='applying'");
      }
      await runMoves(io);
      assert.equal(writes, 1);
      assert.equal(sent.length, 1);
      assert.match(sent[0].card.header.title.content, /Needs review/);
      assert.doesNotMatch(JSON.stringify(sent[0].card), /Components adjusted by Stock Track/);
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
    assert.match(sent[0].card.header.title.content, /Needs review/);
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
    assert.match(sent[0].card.header.title.content, /Needs review/);
  });

  // Two different orders placed before a pair of warehouse moves 30s apart.
  // Only component 3 is shared. Simulate a missing immediate balance, then
  // ShopifyQL and webhook projections arriving on separate scheduler ticks.
  for (const mode of [
    'queue',
    'immediate',
    'timeout',
    'manual',
    'changed',
    'cancelled',
    'stale',
    'wrong physical',
    'rejected prior',
    'old policy',
    'late manual',
    'third order',
    'unrelated',
    'duplicate group',
    'out of order',
    'missing ledger',
    'late timeout',
    'same second',
  ]) {
    await t.test('shared component across orders · ' + mode, async () => {
      await resetCase();
      await q('UPDATE inventory_events SET occurred_at=$1 WHERE id=103', [f.event.occurred_at]);
      await q(
        "INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_queue_enabled','{}',now()-interval '1 hour') ON CONFLICT(key) DO UPDATE SET ts=excluded.ts",
      );
      if (mode === 'old policy')
        await q("UPDATE sync_state SET ts=now() WHERE key='order_moves_queue_enabled'");
      await q(
        "INSERT INTO items(id,sku,shopify_variant_gid,shopify_inventory_item_gid) VALUES (5,'P5',$1,$2) ON CONFLICT DO NOTHING",
        [variant(5), item(5)],
      );
      await q(
        'INSERT INTO current_levels(item_id,location_id,available,on_hand) VALUES (5,1,4,5),(5,2,4,5) ON CONFLICT DO NOTHING',
      );
      const other = structuredClone(f.order);
      other.id = gid('Order', 43);
      other.name = '#CGP900001';
      other.kits.jsonValue[1].variant_id = 5;
      other.kits.jsonValue[1].sku = 'P5';
      other.lineItems.nodes[1].variant.recipe.jsonValue[1].variant_id = 5;
      other.lineItems.nodes[1].variant.recipe.jsonValue[1].sku = 'P5';
      other.events.nodes[0].createdAt = new Date(
        Date.parse(f.event.occurred_at) + (mode === 'same second' ? 0 : 30000),
      ).toISOString();
      if (mode === 'unrelated') {
        await q(
          "INSERT INTO items(id,sku,shopify_variant_gid,shopify_inventory_item_gid) VALUES (6,'P6',$1,$2) ON CONFLICT DO NOTHING",
          [variant(6), item(6)],
        );
        await q(
          'INSERT INTO current_levels(item_id,location_id,available,on_hand) VALUES (6,1,4,5),(6,2,4,5) ON CONFLICT DO NOTHING',
        );
        for (const a of [other.kits.jsonValue[0], other.lineItems.nodes[1].variant.recipe.jsonValue[0]]) {
          a.variant_id = 6;
          a.sku = 'P6';
        }
      }
      const orders = { 42: f.order, 43: other };
      if (mode === 'third order') {
        orders['44'] = structuredClone(other);
        orders['44'].id = gid('Order', 44);
        orders['44'].name = '#CGP900002';
        orders['44'].events.nodes[0].createdAt = new Date(
          Date.parse(f.event.occurred_at) + 31000,
        ).toISOString();
      }
      for (const oid of Object.keys(orders).slice(1)) {
        const offset = (Number(oid) - 42) * 100;
        await q(
          `INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,reason,app_shopify_id,reference_document_type,reference_document_id,recorded_at)
          SELECT id+$1,'gid://shopify/InventoryAdjustmentGroup/'||(id+$1),CASE WHEN id=103 THEN $2 ELSE occurred_at END,reason,app_shopify_id,'Order',$3,recorded_at
          FROM inventory_events WHERE id IN (101,102,103)`,
          [offset, orders[oid].events.nodes[0].createdAt, oid],
        );
        await q(
          `INSERT INTO inventory_ledger(item_id,location_id,state,delta,qty_after,occurred_at,source_type,attribution,event_id)
          SELECT CASE WHEN item_id=4 THEN 5 ELSE item_id END,location_id,state,delta,qty_after,
          CASE WHEN event_id=103 THEN $2 ELSE occurred_at END,'order','shopifyql',event_id+$1
          FROM inventory_ledger WHERE event_id IN (101,102,103)`,
          [offset, orders[oid].events.nodes[0].createdAt],
        );
      }
      if (mode === 'unrelated')
        await q('UPDATE inventory_ledger SET item_id=6 WHERE event_id=202 AND item_id=3');
      const levels = structuredClone(f.variants);
      const extra = structuredClone(levels[1]);
      extra.id = variant(5);
      extra.sku = 'P5';
      extra.inventoryItem.id = item(5);
      levels.push(extra);
      if (mode === 'unrelated') {
        const part = structuredClone(levels[0]);
        part.id = variant(6);
        part.sku = 'P6';
        part.inventoryItem.id = item(6);
        levels.push(part);
      }
      const changes = [];
      const api = {
        ...io,
        readOrder: async (_, id) => orders[id],
        readLevels: async () => levels,
        request: async (_, mutation, { input, idempotencyKey }) => {
          writes++;
          changes.push({ key: idempotencyKey, lines: input.changes });
          return {
            inventoryAdjustQuantities: {
              userErrors: [],
              inventoryAdjustmentGroup: {
                id: gid('InventoryAdjustmentGroup', 800 + writes),
                createdAt: new Date(),
                changes: input.changes.map((c) => ({
                  name: 'available',
                  item: { id: c.inventoryItemId },
                  location: { id: c.locationId },
                  delta: c.delta,
                  quantityAfterChange:
                    mode === 'immediate' || writes > 1 ? c.changeFromQuantity + c.delta : null,
                })),
              },
            },
          };
        },
      };
      await runMoves(api);
      if (mode === 'unrelated') {
        assert.equal(writes, 2);
        assert.equal((await moveHistory(103)).moves[0].state, 'applying');
        assert.equal((await moveHistory(203)).moves[0].state, 'complete');
        return;
      }
      assert.equal(writes, 1);
      const second = async () => (await moveHistory(203)).moves[0];
      if (mode === 'old policy') {
        assert.equal((await second()).state, 'review');
        return;
      }
      assert.equal(
        (await second()).receipt.outcome,
        'queued',
        JSON.stringify((await second()).receipt.issues),
      );
      assert.equal((await second()).adjustment_id, null);
      await runMoves(api);
      assert.equal(writes, 1);
      if (mode === 'timeout') {
        await q(
          `UPDATE order_moves SET receipt=jsonb_set(receipt,'{queuedAt}',to_jsonb(now()-interval '16 minutes')) WHERE event_id=203`,
        );
        await runMoves(api);
        await runMoves(api);
        assert.equal((await second()).state, 'review');
        assert.equal(sent.length, 1);
        assert.match(JSON.stringify(sent[0]), /timed out/);
        assert.equal(writes, 1);
        return;
      }
      async function sync(number, immediate) {
        const a = (await q('SELECT * FROM adjustments WHERE number=$1', [number])).rows[0];
        const group = gid('InventoryAdjustmentGroup', 800 + number);
        if (!immediate)
          await q(
            `INSERT INTO inventory_events(shopify_group_gid,occurred_at,reason,app_shopify_id,reference_document_uri)
            VALUES ($1,now(),'correction','400595615745',$2)`,
            [group, a.reference_document_uri],
          );
        const e = (await q('SELECT * FROM inventory_events WHERE shopify_group_gid=$1', [group])).rows[0];
        const timestamp = new Date(+e.occurred_at + 3000);
        if (immediate)
          await q("UPDATE inventory_ledger SET attribution='shopifyql' WHERE event_id=$1", [e.id]);
        for (const c of changes[number - 1].lines) {
          const level = levels.find((x) => x.inventoryItem.id === c.inventoryItemId).inventoryItem[
            c.locationId === UK ? 'uk' : 'cn'
          ];
          level.updatedAt = timestamp;
          for (const v of level.quantities) v.quantity += c.delta;
          await q('UPDATE current_levels SET available=$3,on_hand=$4 WHERE item_id=$1 AND location_id=$2', [
            c.inventoryItemId.split('/').pop(),
            c.locationId === UK ? 1 : 2,
            level.quantities[0].quantity,
            level.quantities[1].quantity,
          ]);
        }
        for (const state of immediate ? ['on_hand'] : ['available', 'on_hand'])
          await q(
            `INSERT INTO inventory_ledger(item_id,location_id,state,delta,qty_after,occurred_at,source_type,attribution,event_id,reference_document_uri)
            SELECT item_id,location_id,$2,delta,qty_after+CASE WHEN $2='on_hand' THEN 1 ELSE 0 END,$3,'external_app','shopifyql',$4,$5
            FROM adjustment_lines WHERE adjustment_id=$1`,
            [a.id, state, timestamp, e.id, a.reference_document_uri],
          );
        return e;
      }
      const e = await sync(1, mode === 'immediate');
      const manual = () =>
        q(`INSERT INTO inventory_ledger(item_id,location_id,state,delta,qty_after,occurred_at,source_type,attribution)
        VALUES(3,1,'available',1,6,now(),'admin_manual','shopifyql')`);
      if (mode === 'manual') await manual();
      if (mode === 'late timeout')
        await q(
          "UPDATE order_moves SET receipt=jsonb_set(receipt,'{queuedAt}',to_jsonb(now()-interval '16 minutes')) WHERE event_id=203",
        );
      if (mode === 'out of order') await q('UPDATE inventory_events SET occurred_at=now() WHERE id=103');
      if (mode === 'duplicate group')
        await q(
          "INSERT INTO inventory_events(shopify_group_gid,occurred_at,reason,app_shopify_id,reference_document_uri) VALUES($1,now(),'correction','400595615745',$2)",
          [gid('InventoryAdjustmentGroup', 998), e.reference_document_uri],
        );
      if (mode === 'missing ledger')
        await q("DELETE FROM inventory_ledger WHERE event_id=$1 AND state='on_hand'", [e.id]);
      if (mode === 'late manual') {
        let call = 0;
        api.readOrder = async (_, id) => {
          if (++call === 2) await manual();
          return orders[id];
        };
      }
      if (mode === 'cancelled') other.cancelledAt = before(0);
      if (mode === 'rejected prior')
        await q("UPDATE inventory_ledger SET delta=delta+1 WHERE event_id=$1 AND state='on_hand'", [e.id]);
      if (mode === 'wrong physical')
        await q("UPDATE inventory_ledger SET qty_after=999 WHERE event_id=$1 AND state='on_hand'", [e.id]);
      if (mode === 'stale') await q('UPDATE current_levels SET available=4 WHERE item_id=3');
      if (mode === 'changed') levels[0].inventoryItem.uk.updatedAt = new Date(+e.occurred_at + 20000);
      await Promise.all([runMoves(api), runMoves(api)]);
      if (['changed', 'wrong physical', 'stale', 'missing ledger'].includes(mode)) {
        assert.equal((await second()).receipt.outcome, 'queued');
        assert.equal(writes, 1);
        if (mode !== 'stale') return;
        await q(
          'UPDATE current_levels SET available=CASE WHEN location_id=1 THEN 5 ELSE 3 END WHERE item_id=3',
        );
      }
      await runMoves(api);
      if (
        [
          'manual',
          'cancelled',
          'rejected prior',
          'late manual',
          'late timeout',
          'duplicate group',
          'out of order',
        ].includes(mode)
      ) {
        assert.equal(writes, 1);
        assert.equal((await second()).state, 'review');
        return;
      }
      assert.equal(writes, 2, JSON.stringify((await second()).receipt.issues));
      assert.equal((await second()).state, 'complete');
      assert.equal(sent.length, 2);
      assert.notEqual(changes[0].key, changes[1].key);
      assert.deepEqual(
        changes[1].lines.map((c) => [c.inventoryItemId, c.changeFromQuantity, c.delta]),
        [
          [item(3), 5, 1],
          [item(3), 3, -1],
          [item(5), 4, 2],
          [item(5), 4, -2],
        ],
      );
      if (mode === 'third order') {
        assert.equal((await moveHistory(303)).moves[0].receipt.outcome, 'queued');
        await sync(2, true);
        await runMoves(api);
        await runMoves(api);
        assert.equal(writes, 3, JSON.stringify((await moveHistory(303)).moves[0].receipt));
        assert.equal(sent.length, 3);
        assert.deepEqual(
          changes[2].lines.map((c) => c.changeFromQuantity),
          [6, 2, 6, 2],
        );
      }
    });
  }
  await q("DELETE FROM sync_state WHERE key='order_moves_queue_enabled'");

  await t.test(
    'new moves only · provisional wake, delayed evidence, verified once through short import',
    async (testCtx) => {
      await resetCase();
      const at = before(0.5);
      const order = structuredClone(f.order);
      order.events.nodes[0].createdAt = at;
      const pending = {
        ...io,
        readOrder: async () => order,
        request: async (...args) => {
          const response = await io.request(...args);
          for (const c of response.inventoryAdjustQuantities.inventoryAdjustmentGroup.changes)
            c.quantityAfterChange = null;
          return response;
        },
      };
      await q('UPDATE inventory_events SET occurred_at=$1,recorded_at=now() WHERE id=103', [at]);
      await q('UPDATE inventory_ledger SET occurred_at=$1 WHERE event_id=103', [at]);
      await q(
        `INSERT INTO sync_state(key,value,ts) VALUES ('order_moves_queue_enabled','{}',now()-interval '1 hour'),('order_moves_fast_enabled','{}',now())`,
      );
      const full = await getState('inventory_history_sync');
      const scan = { start: before(15), cursor: before(0), running: false };
      await setState('inventory_move_history', scan);
      assert.equal(await needsMoveScan(), false);
      await runMoves(pending);
      assert.equal(writes, 0);
      await q("UPDATE sync_state SET ts=now()-interval '1 hour' WHERE key='order_moves_fast_enabled'");
      await q("UPDATE inventory_events SET reason='other' WHERE id=103");
      await q("UPDATE inventory_ledger SET attribution='pending' WHERE event_id=103 AND state='available'");
      assert.equal(await needsMoveScan(), true);
      await runMoves(pending);
      assert.equal((await q('SELECT FROM order_moves WHERE event_id=103')).rowCount, 0);
      await q("UPDATE inventory_ledger SET attribution='shopifyql' WHERE event_id=103");
      await q("UPDATE inventory_events SET reason='fulfillment_location_changed' WHERE id=103");
      assert.equal(await needsMoveScan(), true);
      const [unclaimed] = await diagnostics();
      assert.equal(unclaimed.state, 'unclaimed');
      assert.equal(unclaimed.completed_in_120s, null);
      assert.equal(unclaimed.seconds.worker_wait, null);
      for (const invalid of [{ running: true }, { start: before(0.1) }, { cursor: at }]) {
        await setState('inventory_move_history', { ...scan, ...invalid });
        await runMoves(pending);
        assert.equal((await q('SELECT FROM order_moves WHERE event_id=103')).rowCount, 0);
      }
      await q('UPDATE inventory_events SET reference_document_id=NULL WHERE id=102');
      await setState('inventory_move_history', scan);
      await runMoves(pending);
      const waiting = (await moveHistory(103)).moves[0];
      assert.equal(waiting.receipt.waitingHistory, true, JSON.stringify(waiting.receipt.issues));
      assert.equal(writes, 0);
      assert.equal(sent.length, 0);
      await q("UPDATE inventory_events SET reference_document_id='42' WHERE id=102");
      await setState('inventory_move_history', scan);
      await Promise.all([runMoves(pending), runMoves(pending)]);
      assert.equal(writes, 1);
      assert.equal(sent.length, 0);
      assert.equal((await moveHistory(103)).moves[0].receipt.outcome, 'verifying');
      const lines = (
        await q(
          'SELECT l.*,a.reference_document_uri FROM adjustment_lines l JOIN adjustments a ON a.id=l.adjustment_id',
        )
      ).rows;
      const changes = lines.flatMap((l) =>
        ['available', 'on_hand'].map((name) => ({
          item: { id: item(l.item_id) },
          location: { id: Number(l.location_id) === 1 ? UK : CN },
          name,
          delta: l.delta,
          quantityAfterChange: l.qty_after + (name === 'on_hand' ? 1 : 0),
        })),
      );
      const second = before(0);
      const rows = changes.map((c, i) => ({
        second,
        inventory_adjustment_group_id: '104',
        inventory_adjustment_id: String(500 + i),
        inventory_item_id: c.item.id.split('/').pop(),
        inventory_location_id: c.location.id.split('/').pop(),
        inventory_state: c.name,
        inventory_adjustment_change: c.delta,
        inventory_change_reason: 'correction',
        inventory_app_id: '400595615745',
        reference_document_uri: lines[0].reference_document_uri,
      }));
      testCtx.mock.method(globalThis, 'fetch', async (_, opts) => {
        const { query } = JSON.parse(opts.body);
        return Response.json({
          data: query.includes('shopifyqlQuery')
            ? { shopifyqlQuery: { tableData: { rows }, parseErrors: [] } }
            : { nodes: [{ id: gid('InventoryAdjustmentGroup', 104), changes }] },
        });
      });
      const result = await runHistorySync(io.ctx, { recentMoves: true });
      assert.equal(result.mode, 'moves');
      assert.equal(Date.parse(result.cursor) - Date.parse(result.start), 900000);
      assert.deepEqual(await getState('inventory_history_sync'), full);
      await runMoves(pending);
      await runMoves(pending);
      const done = (await moveHistory(103)).moves[0];
      assert.equal(done.state, 'complete', JSON.stringify(done.receipt.issues));
      assert.equal(writes, 1);
      assert.equal(sent.length, 1);
      assert.match(sent[0].card.header.title.content, /Completed/);
      assert.equal(await needsMoveScan(), false);
      assert.ok(+new Date(done.sent_at) - Date.parse(at) < 120000);
      const [log] = await diagnostics();
      assert.equal(log.fast_policy, true);
      assert.equal(log.completed_in_120s, true);
      assert.equal(log.verification, 'shopifyql');
      assert.ok(log.seconds.move_to_notification >= 30 && log.seconds.move_to_notification < 120);
      await q(
        "DELETE FROM sync_state WHERE key IN ('order_moves_queue_enabled','order_moves_fast_enabled','inventory_move_history')",
      );
    },
  );

  // Each journey starts with a two-unit gift and a kit containing 1 + 2 parts.
  // The fake Shopify endpoint applies exactly the quantities requested. Persist
  // the simulated webhook's on_hand values separately from the response.
  async function journey({ initial = UK, kits = 1, mixed = false } = {}) {
    await resetCase();
    await q('DELETE FROM inventory_ledger');
    await q('DELETE FROM inventory_events');
    await q(`INSERT INTO sync_state(key,value,ts)
      VALUES ('order_moves_bidirectional_enabled','{}',now()-interval '1 hour'),
        ('order_moves_signed_enabled','{}',now()-interval '1 hour'),('order_moves_mixed_enabled','{}',now()-interval '1 hour')
      ON CONFLICT(key) DO UPDATE SET ts=excluded.ts`);
    const sample = mixed ? mixedFixture() : fixture();
    if (mixed)
      await q(
        "INSERT INTO items(id,sku,shopify_variant_gid,shopify_inventory_item_gid) VALUES (5,'P5',$1,$2) ON CONFLICT(id) DO NOTHING",
        [variant(5), item(5)],
      );
    const { order, variants, audit, lines } = sample;
    order.createdAt = before(56);
    order.events.nodes = [];
    Object.assign(lines[1], { quantity: kits, currentQuantity: kits, unfulfilledQuantity: kits });
    for (const v of variants) {
      for (const k of ['uk', 'cn']) v.inventoryItem[k].updatedAt = before(54);
    }
    async function post(id, at, rows) {
      await q(
        `INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,reason,app_shopify_id,
        reference_document_type,reference_document_id,recorded_at)
        VALUES ($1,$2,$3,$4,$5,'Order','42',$3)`,
        [id, gid('InventoryAdjustmentGroup', id), at, rows[0].reason, rows[0].app],
      );
      for (const a of rows)
        await q(
          `INSERT INTO inventory_ledger(item_id,location_id,state,delta,qty_after,occurred_at,source_type,attribution,event_id)
        VALUES ($1,$2,$3,$4,$5,$6,'order','shopifyql',$7)`,
          [a.item.split('/').pop(), a.loc === UK ? 1 : 2, a.state, a.delta, a.after, at, id],
        );
    }
    for (const id of ['101', '102']) {
      const rows = audit
        .filter((a) => a.event === id)
        .map((a) => ({ ...a, loc: initial, delta: a.item === item(1) ? a.delta : a.delta * kits }));
      await post(id, before(id === '101' ? 55 : 54), rows);
    }
    const requests = [];
    let at,
      step = 0;
    const client = {
      ...io,
      readOrder: async () => order,
      readLevels: async () => variants,
      request: async (_, mutation, { input, idempotencyKey }) => {
        const appliedAt = new Date(+new Date(at) + 4 * 60000);
        requests.push({ idempotencyKey, changes: input.changes });
        const changes = input.changes.map((c) => {
          const part = variants.find((x) => x.inventoryItem.id === c.inventoryItemId);
          const level = part.inventoryItem[c.locationId === UK ? 'uk' : 'cn'];
          assert.equal(level.quantities[0].quantity, c.changeFromQuantity);
          for (const x of level.quantities) x.quantity += c.delta;
          level.updatedAt = appliedAt;
          return {
            name: 'available',
            item: { id: c.inventoryItemId },
            location: { id: c.locationId },
            delta: c.delta,
            quantityAfterChange: level.quantities[0].quantity,
          };
        });
        return {
          inventoryAdjustQuantities: {
            userErrors: [],
            inventoryAdjustmentGroup: {
              id: gid('InventoryAdjustmentGroup', 5000 + step),
              createdAt: appliedAt,
              changes,
            },
          },
        };
      },
    };
    const levelSummary = () =>
      variants.map((v) => ['uk', 'cn'].map((k) => v.inventoryItem[k].quantities[0].quantity));
    async function move(from, { gift = 2, kit = 1, run = true } = {}) {
      step++;
      at = before(50 - step * 8);
      const id = String(102 + step);
      const to = from === UK ? CN : UK;
      const moved = mixed ? [1, kit, 1, 1] : [gift, kit];
      const args = {
        total_quantity: moved.reduce((a, b) => a + b, 0),
        origin_location_id: Number(from.split('/').pop()),
        destination_location_id: Number(to.split('/').pop()),
        moved_line_item_ids: [],
        list_item_content: [],
      };
      const rows = [];
      for (const [index, n] of moved.entries()) {
        if (!n) continue;
        args.moved_line_item_ids.push(Number(lines[index].id.split('/').pop()));
        args.list_item_content.push({ sku: lines[index].sku, quantity: n });
        if (mixed && index === 3) continue;
        for (const loc of [from, to])
          for (const state of ['available', 'committed']) {
            const units = mixed && index === 0 ? 2 : n;
            const delta = (state === 'available' ? 1 : -1) * (loc === from ? units : -units);
            let after = 5 + delta;
            if (mixed && index === 0 && state === 'available') {
              // The standalone commitment moves before the kit debit.
              const level = variants[0].inventoryItem[loc === UK ? 'uk' : 'cn'];
              after = level.quantities[0].quantity += delta;
              level.updatedAt = at;
              await q('UPDATE current_levels SET available=$1 WHERE item_id=3 AND location_id=$2', [
                after,
                loc === UK ? 1 : 2,
              ]);
            }
            rows.push({
              item: lines[index].variant.inventoryItem.id,
              loc,
              state,
              delta,
              after,
              reason: 'fulfillment_location_changed',
              app: '1',
            });
          }
      }
      order.events.nodes.unshift({ action: 'fulfillment_order_moved', createdAt: at, arguments: [args] });
      await post(id, at, rows);
      if (!run) return;
      await Promise.all([runMoves(client), runMoves(client)]);
      await runMoves(client);
      for (const [i, v] of variants.entries()) {
        for (const [j, k] of ['uk', 'cn'].entries()) {
          const [av, oh] = v.inventoryItem[k].quantities;
          const updated = await q(
            'UPDATE current_levels SET on_hand=$3 WHERE item_id=$1 AND location_id=$2 RETURNING available',
            [3 + i, 1 + j, oh.quantity],
          );
          assert.equal(updated.rows[0].available, av.quantity);
        }
      }
      return (await moveHistory(id)).moves.at(-1);
    }
    return { order, variants, requests, client, move, levelSummary };
  }

  async function addedGiftJourney(active = true) {
    const j = await journey();
    await q(
      "INSERT INTO sync_state(key,value,ts) VALUES('order_moves_edits_enabled','{}',$1) ON CONFLICT(key) DO UPDATE SET ts=excluded.ts",
      [before(active ? 60 : 1)],
    );
    await q(
      `INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,reason,app_shopify_id,
      reference_document_type,reference_document_id,recorded_at) VALUES
      (4999,'gid://shopify/InventoryAdjustmentGroup/4999',$1,'order_edited','1830279','Order','42',$1)`,
      [before(43)],
    );
    await q('UPDATE inventory_ledger SET event_id=4999,occurred_at=$1 WHERE event_id=101 AND item_id=1', [
      before(43),
    ]);
    return j;
  }
  await t.test('no retroactive edit permissions for a delayed old move', async () => {
    const j = await addedGiftJourney(false);
    assert.equal((await j.move(UK)).state, 'review');
    assert.equal(j.requests.length, 0);
  });
  await t.test('add-on plus kit moves once and can return without extra deductions', async () => {
    const j = await addedGiftJourney();
    const initial = j.levelSummary();
    for (const from of [UK, CN]) {
      const result = await j.move(from);
      assert.deepEqual(result.receipt.issues, []);
      assert.equal(result.state, 'complete');
      assert.equal(j.requests.at(-1).changes.length, 4);
    }
    assert.equal(j.requests.length, 2);
    assert.deepEqual(j.levelSummary(), initial);
  });
  for (const manualItem of [null, 1, 3]) {
    await t.test('add-on only without IDs and manual adjustment on item ' + manualItem, async () => {
      const j = await addedGiftJourney();
      if (manualItem) {
        await q(
          "INSERT INTO adjustments(number,display_number,notes,status) VALUES(88,'A0088','#CGP900000','applied')",
        );
        await q(
          'INSERT INTO adjustment_lines(adjustment_id,item_id,location_id,delta) SELECT id,$1,2,-1 FROM adjustments WHERE number=88',
          [manualItem],
        );
      }
      await j.move(UK, { kit: 0, run: false });
      j.order.events.nodes[0].arguments[0].moved_line_item_ids = [];
      await runMoves(j.client);
      await runMoves(j.client);
      assert.equal(j.requests.length, 0);
      assert.equal(sent.length, 1);
      const card = JSON.stringify(sent[0].card);
      assert.match(card, /Only the added items moved/);
      assert.match(card, manualItem === 1 ? /possible duplicate deduction/ : /Completed/);
      if (manualItem) assert.match(card, /A0088/);
    });
  }
  await q("DELETE FROM sync_state WHERE key='order_moves_edits_enabled'");
  async function setPart(j, idx, warehouse, available, onHand = available) {
    const level = j.variants[idx].inventoryItem[warehouse === UK ? 'uk' : 'cn'];
    level.quantities[0].quantity = available;
    level.quantities[1].quantity = onHand;
    await q('UPDATE current_levels SET available=$3,on_hand=$4 WHERE item_id=$1 AND location_id=$2', [
      idx + 3,
      warehouse === UK ? 1 : 2,
      available,
      onHand,
    ]);
  }

  for (const initial of [UK, CN])
    await t.test('signed moves and returns through zero · ' + initial, async () => {
      const other = initial === UK ? CN : UK;
      const j = await journey({ initial, kits: 2 });
      await setPart(j, 0, initial, -3, 0);
      await setPart(j, 0, other, -2, 0);
      await setPart(j, 1, initial, -4, -4);
      await setPart(j, 1, other, 0, 0);
      const balances = () =>
        structuredClone(
          j.variants.map((v) =>
            ['uk', 'cn'].map((k) => v.inventoryItem[k].quantities.map((q) => q.quantity)),
          ),
        );
      const baseline = balances();
      const first = await j.move(initial, { kit: 2 });
      assert.equal(first.state, 'complete', JSON.stringify(first.receipt.issues));
      assert.deepEqual(
        j.requests[0].changes.map((c) => [c.inventoryItemId, c.locationId, c.changeFromQuantity, c.delta]),
        [
          [item(3), initial, -3, 2],
          [item(3), other, -2, -2],
          [item(4), initial, -4, 4],
          [item(4), other, 0, -4],
        ],
      );
      assert.deepEqual(
        first.receipt.lines.filter((x) => x.part).flatMap((x) => x.moves.map((m) => m.after)),
        [-1, -4, 0, -4],
      );
      assert.match(JSON.stringify(sent[0]), /0 → -4/);
      assert.equal((await j.move(other, { kit: 2 })).state, 'complete');
      assert.deepEqual(balances(), baseline);
      assert.equal(j.requests.length, 2);
      assert.equal(sent.length, 2);
      assert.equal((await q('SELECT count(*)::int n FROM adjustment_lines WHERE qty_after<0')).rows[0].n, 6);
    });

  for (const initial of [UK, CN])
    await t.test('mixed order grouped once through a full return · ' + initial, async () => {
      const j = await journey({ mixed: true, initial });
      await setPart(j, 0, initial, -3, 1);
      const other = initial === UK ? CN : UK;
      await setPart(j, 0, other, 0, 0);
      const start = j.levelSummary();
      const result = await j.move(initial);
      assert.equal(result.state, 'complete', JSON.stringify(result.receipt.issues));
      assert.equal(result.receipt.outcome, 'applied');
      assert.deepEqual(
        j.requests[0].changes.map((x) => [x.inventoryItemId, x.locationId, x.changeFromQuantity, x.delta]),
        [
          [item(3), initial, -1, 4],
          [item(3), other, -2, -4],
          [item(4), initial, 4, 2],
          [item(4), other, 4, -2],
        ],
      );
      const card = JSON.stringify(sent[0]);
      for (const label of [
        'Shared component',
        'Repeated item',
        'Separate item',
        'Handled by Shopify',
        'Components adjusted by Stock Track',
        '-2 → -6',
      ])
        assert.ok(card.includes(label), label);
      assert.equal((await j.move(other)).state, 'complete');
      assert.deepEqual(j.levelSummary(), start);
      assert.equal(j.requests.length, 2);
      assert.equal(sent.length, 2);
    });
  for (const [label, breakIt] of Object.entries({
    启用前: async () => q("update sync_state set ts=now() where key='order_moves_mixed_enabled'"),
    部分发货: async (j) => (j.order.displayFulfillmentStatus = 'PARTIALLY_FULFILLED'),
    人工调整: async () => {
      await q(
        "INSERT INTO adjustments(number,display_number,notes,status) VALUES (91,'A0091','#CGP900000 调仓','applied')",
      );
      await q(
        'INSERT INTO adjustment_lines(adjustment_id,item_id,location_id,delta) SELECT id,3,2,-1 FROM adjustments WHERE number=91',
      );
    },
    组件扣减: async () =>
      q("delete from inventory_ledger where event_id=102 and item_id=3 and state='on_hand'"),
  }))
    await t.test('mixed card warns without mutation · ' + label, async () => {
      const j = await journey({ mixed: true });
      await breakIt(j);
      const row = await j.move(UK);
      assert.equal(row.state, 'review');
      assert.equal(row.receipt.outcome, 'stopped');
      assert.equal(j.requests.length, 0);
      assert.equal(sent.length, 1);
      const card = JSON.stringify(sent[0]);
      for (const word of [
        'Needs review',
        'did not submit',
        'Shared component',
        'Separate item',
        'Repeated item',
        {
          启用前: 'predates',
          部分发货: 'Partially fulfilled',
          人工调整: 'manual adjustment',
          组件扣减: 'deduction',
        }[label],
      ])
        assert.ok(card.includes(word), word);
      if (label === '人工调整') assert.match(card, /A0091/);
      if (label === '组件扣减') assert.match(card, /P3 · The original Bundles.app/);
    });
  await t.test('shared kit return verifies the allocation as well as the total', async () => {
    const j = await journey({ mixed: true });
    assert.equal((await j.move(UK)).state, 'complete');
    await q("UPDATE order_moves SET receipt=jsonb_set(receipt,'{lines,2,terms,0,per}','2')");
    assert.equal((await j.move(CN)).state, 'review');
    assert.equal(j.requests.length, 1);
    assert.match(JSON.stringify(sent[1]), /Previous move/);
  });
  await t.test('one scarce component does not block the other or double charge a gift', async () => {
    const j = await journey();
    await setPart(j, 1, CN, 1, 1);
    assert.equal((await j.move(UK)).state, 'complete');
    assert.deepEqual(j.levelSummary(), [
      [5, 3],
      [6, -1],
    ]);
    assert.equal(j.requests[0].changes.length, 4);
    // Goods received into CN later have no adjustment event for this order.
    await setPart(j, 1, CN, 0, 0);
    await q(`INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,reason,reference_document_type,reference_document_id)
      VALUES (904,'gid://shopify/InventoryAdjustmentGroup/904',now()-interval '36 minutes','shipment_received','Inventory::Transfer','42')`);
    await runMoves(j.client);
    await runMoves(j.client);
    assert.equal(j.requests.length, 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(j.levelSummary(), [
      [5, 3],
      [6, 0],
    ]);
    assert.equal((await j.move(CN)).state, 'complete');
    assert.deepEqual(j.levelSummary(), [
      [4, 4],
      [4, 2],
    ]);
  });

  await t.test(
    'legacy insufficient events remain untouched even after signed policy is enabled',
    async () => {
      const j = await journey();
      await setPart(j, 1, CN, 1, 1);
      await q("UPDATE sync_state SET ts=now() WHERE key='order_moves_signed_enabled'");
      const rec = await j.move(UK);
      assert.equal(rec.state, 'review');
      assert.match(rec.receipt.issues.join(), /启用前/);
      await q("UPDATE sync_state SET ts=now()-interval '1 hour' WHERE key='order_moves_signed_enabled'");
      await runMoves(j.client);
      assert.equal(j.requests.length, 0);
      assert.equal(sent.length, 1);
    },
  );

  await t.test('insufficient UK on return still applies exactly the original quantity', async () => {
    const j = await journey();
    await j.move(UK);
    await setPart(j, 1, UK, 1, 1);
    assert.equal((await j.move(CN)).state, 'complete');
    assert.deepEqual(j.levelSummary(), [
      [4, 4],
      [-1, 4],
    ]);
    assert.equal(j.requests.length, 2);
  });

  for (const initial of [UK, CN])
    await t.test('four moves restore both warehouses twice, starting ' + initial, async () => {
      const j = await journey({ initial });
      const other = initial === UK ? CN : UK;
      for (const [i, from] of [initial, other, initial, other].entries()) {
        const { state, receipt } = await j.move(from);
        assert.equal(state, 'complete', JSON.stringify(receipt.issues));
        assert.equal(receipt.sequence, i + 1);
        assert.equal(j.requests.length, i + 1);
        assert.equal(sent.length, i + 1);
        assert.deepEqual(
          j.requests[i].changes.map((c) => [c.locationId, c.delta]),
          [
            [from, 1],
            [receipt.to, -1],
            [from, 2],
            [receipt.to, -2],
          ],
        );
        assert.deepEqual(
          j.levelSummary(),
          i % 2
            ? [
                [4, 4],
                [4, 4],
              ]
            : initial === UK
              ? [
                  [5, 3],
                  [6, 2],
                ]
              : [
                  [3, 5],
                  [2, 6],
                ],
        );
        if (i > 0) assert.ok(JSON.stringify(sent[i]).includes('Previous adjustment'));
      }
      assert.equal(new Set(j.requests.map((x) => x.idempotencyKey)).size, 4);
      assert.equal((await moveHistory(103)).moves.length, 4);
    });
  await t.test('partial kit transfers use the per-kit balance, independent of gifts', async () => {
    const j = await journey({ kits: 2 });
    assert.equal((await j.move(UK, { kit: 0 })).state, 'complete');
    assert.equal(j.requests.length, 0);
    for (const from of [UK, UK, CN]) {
      const result = await j.move(from, { gift: 0 });
      assert.equal(result.state, 'complete', JSON.stringify(result.receipt.issues));
    }
    assert.deepEqual(j.levelSummary(), [
      [5, 3],
      [6, 2],
    ]);
    assert.equal((await j.move(CN, { gift: 2 })).state, 'complete');
    assert.deepEqual(j.levelSummary(), [
      [4, 4],
      [4, 4],
    ]);
    assert.equal(j.requests.length, 4);
    assert.equal(sent.length, 5);
  });
  await t.test('no extra movement when only the gift is sent back', async () => {
    const j = await journey();
    await j.move(UK);
    assert.equal((await j.move(CN, { kit: 0 })).state, 'complete');
    assert.equal(j.requests.length, 1);
    assert.match(JSON.stringify(sent[1]), /No Stock Track adjustment required/);
    assert.equal((await j.move(CN, { gift: 0 })).state, 'complete');
    assert.deepEqual(j.levelSummary(), [
      [4, 4],
      [4, 4],
    ]);
  });
  await t.test('same kit cannot be released twice from the same origin', async () => {
    const j = await journey();
    await j.move(UK);
    const result = await j.move(UK);
    assert.equal(result.state, 'review');
    assert.match(result.receipt.issues.join(), /超出/);
    assert.equal(j.requests.length, 1);
  });
  await t.test('reverse changes before rollout do not run retrospectively', async () => {
    const j = await journey({ initial: CN });
    await q("UPDATE sync_state SET ts=now() WHERE key='order_moves_bidirectional_enabled'");
    const result = await j.move(CN);
    assert.equal(result.state, 'review');
    assert.equal(j.requests.length, 0);
  });
  await t.test('new return can verify an older one-way Stock Track receipt', async () => {
    const j = await journey();
    await q(
      "UPDATE sync_state SET ts=now()-interval '38 minutes' WHERE key='order_moves_bidirectional_enabled'",
    );
    assert.equal((await j.move(UK)).state, 'complete');
    await q("UPDATE order_moves SET receipt=receipt-'sequence'-'from'-'to'");
    assert.equal((await j.move(CN)).state, 'complete');
    assert.deepEqual(j.levelSummary(), [
      [4, 4],
      [4, 4],
    ]);
  });
  await t.test('two moves before the first receipt go to review without applying either', async () => {
    const j = await journey();
    await j.move(UK, { run: false });
    await j.move(CN);
    assert.deepEqual(
      (await moveHistory(103)).moves.map((x) => x.state),
      ['review', 'review'],
    );
    assert.equal(j.requests.length, 0);
    assert.equal(sent.length, 2);
  });
  for (const [reason, change] of Object.entries({
    'previous result uncertain': async () => q("UPDATE order_moves SET state='review'"),
    'previous status changed': async () => q("UPDATE adjustments SET status='archived'"),
    'missing link': async () => q('UPDATE order_moves SET adjustment_id=NULL'),
    'previous quantity changed': async () => q('UPDATE adjustment_lines SET delta=-delta'),
    'missing Shopify confirmation': async () =>
      q('DELETE FROM inventory_ledger WHERE event_id NOT IN(101,102,103)'),
    'receipt contains an incorrect leg': async () =>
      q(`UPDATE order_moves SET receipt=jsonb_set(receipt,'{lines,2,moves,0,delta}','999')`),
    'changed order timeline': async (j) => {
      j.order.events.nodes[0].arguments[0].total_quantity = 1;
    },
    'manual adjustment between moves': async () => {
      await q(
        "INSERT INTO adjustments(number,display_number,status,applied_at) VALUES (89,'A0089','applied',now()-interval '36 minutes')",
      );
      await q(
        'INSERT INTO adjustment_lines(adjustment_id,item_id,location_id,delta) SELECT id,3,2,1 FROM adjustments WHERE number=89',
      );
    },
    'manual stock correction in Shopify': async () => {
      await q(`INSERT INTO inventory_events(id,shopify_group_gid,occurred_at,source_type,reason)
        VALUES(166,'shopify-manual-fake',now()-interval '36 minutes','admin_manual','correction')`);
      await q(`INSERT INTO inventory_ledger(item_id,location_id,state,delta,occurred_at,source_type,attribution,event_id)
        VALUES(4,1,'available',1,now()-interval '36 minutes','admin_manual','shopifyql',166)`);
    },
    'on hand changed after querying Shopify': async (j) => {
      let reads = 0;
      j.client.readOrder = async () => {
        if (++reads === 2)
          await q('UPDATE current_levels SET on_hand=on_hand+1 WHERE item_id=4 AND location_id=1');
        return j.order;
      };
    },
    'order now partially fulfilled': async (j) => {
      j.order.displayFulfillmentStatus = 'PARTIALLY_FULFILLED';
    },
    'history changes before reservation': async (j) => {
      j.client.readLevels = async () => {
        await q("UPDATE order_moves SET state='review' WHERE event_id=103");
        return j.variants;
      };
    },
  }))
    await t.test('return blocked · ' + reason, async () => {
      const j = await journey();
      assert.equal((await j.move(UK)).state, 'complete');
      await change(j);
      assert.equal((await j.move(CN)).state, 'review');
      assert.equal(j.requests.length, 1);
      assert.equal(sent.length, 2);
    });
});
