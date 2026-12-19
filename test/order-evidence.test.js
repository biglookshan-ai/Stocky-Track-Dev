import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proveDebits, evidenceRoute } from '../src/order-evidence.js';
import { UK, CN } from '../src/move-plan.js';

const pair = (item, event, at, reason, loc, delta, after, app = 'Shopify') => {
  const common = { item, variant: 'v' + item, event, at, reason, app, loc, attribution: 'shopifyql' };
  return [
    { ...common, state: 'available', delta, after },
    {
      ...common,
      state: app === '1215218' ? 'on_hand' : 'committed',
      delta: app === '1215218' ? delta : -delta,
      after: Math.max(0, after),
    },
  ];
};
const purchase = () => [
  ...pair('kit', '1', 100, 'purchase', UK, -1, 0),
  ...pair('motor', '2', 200, 'correction', UK, -1, 0, '1215218'),
];
const move = () => [
  ...purchase(),
  ...pair('kit', '3', 300, 'fulfillment_location_changed', UK, 1, 1),
  ...pair('kit', '3', 300, 'fulfillment_location_changed', CN, -1, 0),
];
const adjustment = (loc, delta) => ({
  item: 'motor',
  variant: 'vmotor',
  loc,
  at: 400,
  delta,
  after: delta,
  before: 0,
  move: '3',
  move_status: 'complete',
  status: 'applied',
  event: '4',
  available: true,
  physical: true,
});
const legs = () => [adjustment(UK, 1), adjustment(CN, -1)];
test('one component deducted at checkout, with a separate purchased copy', () => {
  const res = proveDebits([...purchase(), ...pair('motor', '1', 100, 'purchase', UK, -1, 1)], []);
  assert.deepEqual(res.components, [{ item: 'motor', variant: 'vmotor', loc: UK, qty: 1, after: 0 }]);
  assert.equal(res.parents.length, 2);
});
test('only confirm both sides of the same warehouse move, including approved manual corrections', () => {
  for (const manual of [true, false]) {
    const a = legs();
    if (manual) a.forEach((x) => (x.move = null));
    const res = proveDebits(move(), a);
    assert.deepEqual(res.components, [{ item: 'motor', variant: 'vmotor', loc: CN, qty: 1, after: -1 }]);
    assert.deepEqual(res.parents, [{ item: 'kit', variant: 'vkit', loc: CN, qty: 1 }]);
  }
});
test('reject stale, unmatched, incomplete, reversed and unrelated ledger entries', () => {
  for (const change of [
    (a) => a.pop(),
    (a) => (a[1].after = 3),
    (a) => (a[0].move = 'other'),
    (a) => (a[0].available = false),
    (a) => (a[1].reversed = true),
    (a) => (a[0].physical = false),
    (a) => (a[0].move_status = 'applying'),
    (a) => (a[1].status = 'applying'),
    (a) => (a[0].at = 299),
    (a) => (a[0].item = 'another'),
    (a) => a.push(...legs()),
  ]) {
    const a = legs();
    change(a);
    assert.equal(proveDebits(move(), a), null);
  }
  for (const change of [
    (a) => a.pop(),
    (a) => (a[2].app = 'wrong'),
    (a) => (a[2].delta = -2),
    (a) => (a[2].attribution = 'pending'),
    (a) => (a[2].at = 1),
    (a) => (a[2].loc = CN),
    (a) => (a[0].state = 'incoming'),
  ]) {
    const a = purchase();
    change(a);
    assert.equal(proveDebits(a, []), null);
  }
});
test('count a UK to CN to UK move once and return the actual final UK debit', () => {
  const both = [
    ...move(),
    ...pair('kit', '5', 500, 'fulfillment_location_changed', CN, 1, 1),
    ...pair('kit', '5', 500, 'fulfillment_location_changed', UK, -1, 0),
  ];
  const reversed = legs().map((x) => ({ ...x, move: '5', event: '6', at: 600, loc: x.loc === UK ? CN : UK }));
  assert.deepEqual(proveDebits(both, [...legs(), ...reversed]).components, [
    { item: 'motor', variant: 'vmotor', loc: UK, qty: 1, after: -1 },
  ]);
});
test('no ledger access on missing or invalid service credential or order', async () => {
  const run = evidenceRoute(() => {
    throw Error('unexpected call');
  });
  const res = { set() {}, sendStatus: (code) => code };
  const key = 'fake'.repeat(10);
  process.env.STOCK_EVIDENCE_KEY = key;
  try {
    for (const authorization of [undefined, 'bad', 'Bearer ' + 'wrong'.repeat(8)]) {
      assert.equal(await run({ headers: { authorization } }, res), 404);
    }
    assert.equal(
      await run({ headers: { authorization: 'Bearer ' + key }, params: { id: 'abc', name: 'CGP1' } }, res),
      400,
    );
  } finally {
    delete process.env.STOCK_EVIDENCE_KEY;
  }
});
