import test from 'node:test';
import assert from 'node:assert/strict';
import { moveScheduler } from '../src/order-moves.js';

const unlocked = async (name, _, fn) => {
  assert.equal(name, 'shopify-heavy');
  await fn();
};

// A simulated clock, not Shopify response-time measurements. Allow 8s for
// webhooks, 5s per short import, 4s for order/level checks and 1s to notify.
for (const [lag, blockedUntil, expected] of [
  [20, 0, true],
  [30, 0, true],
  [40, 0, true],
  [45, 16, true],
  [130, 0, false],
]) {
  test('two delayed reports · ' + lag + 's each · initial pacing ' + blockedUntil + 's', async (t) => {
    let sec = 0,
      availableAt = blockedUntil,
      submitted,
      sent,
      reports = 0;
    const reads = [];
    const tick = moveScheduler({
      now: () => sec * 1000,
      hot: async () => sec >= 8 && !sent,
      readDelay: () => Math.max(0, availableAt - sec) * 1000,
      lock: unlocked,
      sync: async () => {
        reads.push(sec);
        availableAt = sec + 16;
        if (sec >= lag) reports = 1;
        if (submitted && sec >= submitted + lag) reports = 2;
        sec += 5;
      },
      dispatch: async () => {
        if (reports === 1 && !submitted) {
          sec += 4;
          submitted = sec;
        }
        if (reports === 2 && !sent) {
          sec += 1;
          sent = sec;
        }
      },
    });
    for (let tickAt = 0; tickAt <= 360; tickAt += 4) {
      if (tickAt < sec) continue;
      sec = tickAt;
      await tick();
      if (sec < lag) assert.equal(submitted, undefined);
      if (sec < submitted + lag) assert.equal(sent, undefined);
    }
    t.diagnostic(JSON.stringify({ lag, blockedUntil, reads, submitted, sent }));
    assert.ok(sent && sent >= submitted + lag);
    assert.equal(sent < 120, expected);
    assert.ok(reads.every((s, i) => s >= blockedUntil && (!i || s - reads[i - 1] >= 16)));
  });
}

test('a competing import, busy tick and failed scan do not duplicate work or swallow a wake', async (t) => {
  let clock = 0,
    active = false,
    held = true,
    reads = 0,
    runs = 0;
  t.mock.method(console, 'error', () => {});
  const tick = moveScheduler({
    now: () => clock,
    hot: async () => active,
    readDelay: () => 0,
    lock: async (...args) => {
      if (!held) await unlocked(...args);
    },
    sync: async () => {
      reads++;
      await tick();
      if (reads === 1) throw Error('delayed');
    },
    dispatch: async () => {
      runs++;
    },
  });
  await tick();
  assert.equal(runs, 0);
  held = false;
  await Promise.all([tick(), tick()]);
  clock = 4000;
  await tick();
  assert.equal(runs, 1);
  active = true;
  await tick();
  assert.equal(reads, 1);
  assert.equal(runs, 2);
  clock = 16000;
  await tick();
  assert.equal(reads, 1);
  clock = 20000;
  await tick();
  assert.equal(reads, 2);
  active = false;
  clock = 79999;
  await tick();
  assert.equal(runs, 4);
  clock = 80000;
  await tick();
  assert.equal(runs, 5);
});
