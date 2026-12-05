'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Pacer, pacerOpts } = require('../scraper/src/pacer');

// A Pacer on a fake clock; `feed(n, ms)` records n good pages, `step()` advances 15 s and ticks.
function rig(opts = {}) {
  let t = 1_000_000;
  const p = new Pacer({ gap: 1000, slots: 4, maxSlots: 8, ...opts }, () => t);
  const feed = (n, ms = 2400, extra = {}) => { for (let i = 0; i < n; i++) p.record({ ok: true, ms, ...extra }); };
  const step = (sample = {}, pages = 15, ms = 2400, extra = {}) => { feed(pages, ms, extra); t += 15_000; return p.tick({ cpu: 1.5, ...sample }); };
  return { p, feed, step, advance: (ms) => { t += ms; } };
}

test('shortens the gap while pages succeed, to the floor', () => {
  const { p, step } = rig();
  assert.strictEqual(step(), 'shorter gap');
  assert.strictEqual(p.gap, 920);
  for (let i = 0; i < 40; i++) step();
  assert.strictEqual(p.gap, 400);
  assert.strictEqual(step(), 'at floor');
});

test('adds slots, not gap cuts, when the slots hold the rate down', () => {
  const { p, step } = rig({ gap: 400, minGap: 400 });
  // 15 pages in 15 s = 1/s against 2.5/s the gap allows: slot-limited
  assert.strictEqual(step(), 'add slot');
  assert.strictEqual(p.slots, 5);
  for (let i = 0; i < 10; i++) step();
  assert.strictEqual(p.slots, 8);
  assert.strictEqual(step(), 'at floor');
});

test('errors back off multiplicatively with a cooldown', () => {
  const { p, step, feed } = rig();
  step(); step(); // 846
  const before = p.gap;
  for (let i = 0; i < 12; i++) p.record({ ok: false, ms: 30000 });
  assert.strictEqual(step({}, 9), 'back off: errors'); // 12 of the last 40
  assert.strictEqual(p.gap, Math.round(before * 1.5));
  const g = p.gap;
  for (let i = 0; i < 4; i++) assert.strictEqual(step(), 'cooldown');
  assert.strictEqual(p.gap, g);
  assert.strictEqual(step(), 'shorter gap');
  void feed;
});

test('gap never passes maxGap, and an added slot is dropped on back-off but not below the start', () => {
  const { p, advance } = rig({ gap: 2500, maxGap: 3000, slots: 4 });
  p.slots = 6;
  assert.ok(p.signal('held')); assert.strictEqual(p.gap, 3000); assert.strictEqual(p.slots, 5);
  advance(25_000);
  assert.ok(p.signal('canary short')); assert.strictEqual(p.gap, 3000); assert.strictEqual(p.slots, 4);
  advance(25_000);
  p.signal('held'); assert.strictEqual(p.slots, 4);
});

test('signals within the spacing are counted but back off once', () => {
  const { p } = rig();
  assert.ok(p.signal('held'));
  assert.ok(!p.signal('canary short'));
  assert.strictEqual(p.gap, 1500);
  assert.deepStrictEqual(p.stat.backoffs, { held: 1, 'canary short': 1 });
});

test('cpu: no speed-up above maxCpu, back off above hardCpu', () => {
  const { p, step } = rig({ maxCpu: 3, hardCpu: 3.7 });
  assert.strictEqual(step({ cpu: 3.2 }), 'hold');
  assert.strictEqual(p.gap, 1000);
  assert.strictEqual(step({ cpu: 3.9 }), 'back off: cpu');
  assert.strictEqual(p.gap, 1500);
});

test('page time well above its best holds, then backs off', () => {
  const { p, step } = rig();
  step(); // base 2.4 s
  assert.strictEqual(step({}, 15, 3600), 'hold'); // 1.5x
  assert.strictEqual(step({}, 15, 5200), 'back off: slow pages'); // 2.17x
  assert.ok(p.gap > 920);
});

test('a few errors in a small window are judged over the last 40 pages (search, Dec 4)', () => {
  const { p, step } = rig();
  for (let i = 0; i < 4; i++) step({}, 10);
  for (let i = 0; i < 2; i++) p.record({ ok: false, ms: 9000 }); // 2 of a 7-page window: 28%
  assert.ok(!/errors/.test(step({}, 5)));
  assert.strictEqual(p.stat.backoffs.errors, undefined);
});

test('a steady ~13% of rejected searches under a 40% limit still speeds up (search, Dec 4 4:05 pm)', () => {
  const { p, step } = rig({ errLimit: 0.4 });
  const go = () => { for (let i = 0; i < 2; i++) p.record({ ok: false, ms: 9000 }); return step({}, 13); };
  for (let i = 0; i < 3; i++) go();
  assert.match(go(), /shorter gap|add slot/);
  assert.strictEqual(p.stat.backoffs.errors, undefined);
});

test('one quick window does not make normal pages "slow" (search pages, Dec 4)', () => {
  const { p, step } = rig();
  for (let i = 0; i < 6; i++) step({}, 12, 8000); // normal: 8 s pages
  step({}, 12, 3000); // a quick window
  for (let i = 0; i < 10; i++) assert.ok(!/slow/.test(step({}, 12, 9000)), 'normal pages after a quick window');
  assert.strictEqual(p.stat.backoffs['slow pages'], undefined);
});

test('a window of few pages is not judged slow', () => {
  const { step } = rig();
  for (let i = 0; i < 4; i++) step({}, 12, 2000);
  assert.ok(!/slow/.test(step({}, 6, 9000)));
});

test('rejected replies at 60% or more back off; half that holds', () => {
  const a = rig(); a.p.addReplies(0, 30);
  assert.strictEqual(a.step(), 'back off: rejects');
  const b = rig(); b.p.addReplies(5, 15); // 43%: over half of the limit
  assert.strictEqual(b.step(), 'hold');
  const c = rig(); c.p.addReplies(30, 2);
  assert.strictEqual(c.step(), 'shorter gap');
});

test('pages listing nothing that listed before back off', () => {
  const { p, step } = rig();
  assert.strictEqual(step({}, 15, 2400, { soft: true }), 'back off: empty lists');
  assert.strictEqual(p.gap, 1500);
});

test('too few pages, or time held for the short list, never speed up', () => {
  const { step } = rig();
  assert.strictEqual(step({}, 3), 'hold');
  assert.strictEqual(step({ heldMs: 5000 }), 'hold');
});

test('slots: start() waits for a free one and spaces starts by the gap', async () => {
  const p = new Pacer({ gap: 20, slots: 2, maxSlots: 3, minGap: 10 });
  const t0 = Date.now(); const starts = [];
  const worker = async () => { await p.start(); starts.push(Date.now() - t0); await new Promise((r) => setTimeout(r, 100)); p.release(); };
  await Promise.all([worker(), worker(), worker()]);
  assert.ok(starts[1] - starts[0] >= 15);
  assert.ok(starts[2] >= 90, `third waited for a slot: ${starts[2]}`); // slot freed after ~100 ms
  assert.strictEqual(p.active, 0);
});

test('a slot added while a page waits lets it start', async () => {
  const p = new Pacer({ gap: 10, slots: 1, maxSlots: 2, minGap: 10 });
  await p.start();
  let started = false;
  const w = p.start().then(() => { started = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!started);
  p.slots = 2; p._drain();
  await w; assert.ok(started);
});

test('summary and minute line report the pace', () => {
  const { p, step } = rig();
  for (let i = 0; i < 4; i++) step();
  p.signal('held');
  const line = p.minuteLine({ load: 1.4, cpu: 1.2, cpus: 4 });
  assert.match(line, /^pace: gap \d+ ms, 4 slots, [\d.]+ pages\/s \(0 errors\), load 1\.4 of 4/);
  const s = p.summary();
  assert.match(s, /gap min \d+ \/ median \d+ \/ max \d+ ms/);
  assert.match(s, /1× held/);
  assert.strictEqual(p.avgSlots(), 4);
});

test('pacerOpts reads the flags with per-runner defaults', () => {
  const argv = { 'gap-min': '500', 'slots-max': '10' };
  const arg = (k, d) => argv[k] ?? d;
  const o = pacerOpts(arg, { gap: 1000, slots: 4, maxSlots: 8 }, 4);
  assert.deepStrictEqual([o.gap, o.slots, o.maxSlots, o.minGap, o.maxGap, o.maxCpu], [1000, 4, 10, 500, 3000, 3]);
});

test('fixed pace (min = max gap, slots = max) never moves', () => {
  const { p, step } = rig({ minGap: 1000, maxGap: 1000, maxSlots: 4 });
  for (let i = 0; i < 10; i++) step();
  p.signal('held');
  assert.deepStrictEqual([p.gap, p.slots], [1000, 4]);
});
