'use strict';
/* Adaptive pacing for the booking and search runners (bin/booking-runner.js, bin/search-runner.js).
 *
 * Fixed gaps and slot counts were guesses: at 1/gap pages a second the gap, not CPU or Google, was
 * the limit (Dec 4: booking machine load 1.4 of 4, search 1.95 cores). The Pacer is AIMD: it starts
 * at the configured gap and slots, shortens the gap by 8% (or adds a slot, when the slots rather
 * than the gap hold the rate down) every `interval` ms while pages succeed, CPU is under `maxCpu`
 * cores and page time hasn't degraded; it multiplies the gap by 1.5 (and drops an added slot) on
 * signs of limiting: a window's error rate, rejected-reply share, pages listing nothing that listed
 * before, page time well above its best, CPU saturated, or a signal() from the runner (a held page,
 * a short canary). Gap stays in [minGap, maxGap], slots in [baseSlots, maxSlots].
 *
 * Pure of I/O: time comes from `now()`, CPU and load are passed to tick(), so it's tested without
 * a clock (tests/pacer.test.js). Runners: `await pacer.start()` before a page (waits for a slot and
 * the gap), `pacer.release()` after it, `pacer.record({...})` with its outcome, `pacer.tick({cpu,
 * load})` every ~15 s, `pacer.minuteLine(...)` each minute, `pacer.summary()` at the end.
 */
const median = (a) => { if (!a.length) return null; const v = [...a].sort((x, y) => x - y); return v[Math.floor((v.length - 1) / 2)]; };

const DEFAULTS = {
  gap: 1000, slots: 4, minGap: 400, maxGap: 3000, maxSlots: 8,
  maxCpu: 3.0, // cores busy: no speeding up above this
  hardCpu: 3.7, // cores busy: back off above this (of 4)
  interval: 15_000, minPages: 5,
  speedUp: 0.92, backOff: 1.5, cooldown: 4, spacing: 20_000,
  errLimit: 0.25, rejectLimit: 0.6, softLimit: 0.3,
  slowHold: 1.4, slowBackoff: 2.0,
  // Page time is judged against the median of the last `basePages` pages (not the best window's:
  // search pages, mostly Google's reply wait, vary 3-18 s, and one quick window pinned the search
  // runner at the 3 s ceiling all run, Dec 4 1:05 pm), and only in windows of `slowPages` or more.
  basePages: 400, slowPages: 10,
  // The error rate over the last `ratePages` pages (judged from `rateMin`), not one 15 s window's: at
  // ~0.5 search pages a second a window held ~7 pages, and 2 rejected searches read as 28% (13 back-offs
  // a run, Dec 4 2:05 pm, the runner below its old fixed pace).
  ratePages: 40, rateMin: 20,
};

class Pacer {
  constructor(opts = {}, now = Date.now) {
    this.o = { ...DEFAULTS, ...opts };
    this.now = now;
    this.gap = Math.min(this.o.maxGap, Math.max(this.o.minGap, this.o.gap));
    this.baseSlots = this.o.slots;
    this.slots = this.o.slots;
    this.maxSlots = Math.max(this.o.maxSlots, this.o.slots);
    this.active = 0; this.waiters = []; this.next = 0;
    this.lastTick = now(); this.lastBackoff = -Infinity; this.cooldown = 0; this.base = null; this.recent = []; this.outcomes = [];
    this.win = this._fresh(); this.min = { ...this._fresh(), at: now() };
    this.stat = { gaps: [], floorMs: 0, ms: 0, slotMs: 0, backoffs: {}, speedUps: 0, slotAdds: 0, maxSlotsSeen: this.slots, pages: 0, errors: 0, rejects: 0 };
  }

  _fresh() { return { pages: 0, errors: 0, ms: [], rejects: 0, replies: 0, soft: 0 }; }

  /** Waits for a free slot, then until the gap since the last page start has passed. */
  async start() {
    if (this.active < this.slots) this.active++;
    else await new Promise((r) => this.waiters.push(r));
    const t = this.now();
    const at = Math.max(t, this.next);
    this.next = at + this.gap;
    if (at > t) await new Promise((r) => setTimeout(r, at - t));
  }

  release() { this.active = Math.max(0, this.active - 1); this._drain(); }

  _drain() { while (this.waiters.length && this.active < this.slots) { this.active++; this.waiters.shift()(); } }

  /** A page's outcome: ok, its wall ms, rejected replies it met, soft (listed nothing that listed before). */
  record({ ok = true, ms = 0, rejected = 0, soft = false } = {}) {
    this.outcomes.push(ok ? 0 : 1); if (this.outcomes.length > this.o.ratePages) this.outcomes.shift();
    for (const w of [this.win, this.min]) {
      w.pages++; if (!ok) w.errors++; w.ms.push(ms); w.rejects += rejected; w.replies += rejected + (ok ? 1 : 0); if (soft) w.soft++;
    }
    this.stat.pages++; if (!ok) this.stat.errors++; this.stat.rejects += rejected;
  }

  /** Reply counts from a source that tallies them apart from pages (the search runner's "more flights"). */
  addReplies(ok, rejected) {
    for (const w of [this.win, this.min]) { w.replies += ok + rejected; w.rejects += rejected; }
    this.stat.rejects += rejected;
  }

  /** A sign of limiting from the runner (held page, short canary): backs off now (at most once a `spacing`). */
  signal(reason) { return this._backoff(reason); }

  _backoff(reason) {
    this.stat.backoffs[reason] = (this.stat.backoffs[reason] ?? 0) + 1;
    const t = this.now();
    if (t - this.lastBackoff < this.o.spacing) return false;
    this.lastBackoff = t;
    this.gap = Math.min(this.o.maxGap, Math.round(this.gap * this.o.backOff));
    if (this.slots > this.baseSlots) this.slots--;
    this.cooldown = this.o.cooldown;
    return true;
  }

  /** One control step over the window since the last tick: { cpu: cores busy, load, heldMs }. Returns the action taken. */
  tick({ cpu = 0, heldMs = 0 } = {}) {
    const o = this.o;
    const t = this.now();
    const dt = Math.max(1, t - this.lastTick); this.lastTick = t;
    const w = this.win; this.win = this._fresh();
    this.stat.slotMs += this.slots * dt;
    this.stat.gaps.push([this.gap, dt]); this.stat.ms += dt; if (this.gap <= o.minGap) this.stat.floorMs += dt;
    const n = w.pages, med = median(w.ms);
    // The baseline: the median of the pages before this window (so a slow window can't lift it to itself).
    const base = this.recent.length >= o.minPages ? median(this.recent) : null;
    for (const x of w.ms) { this.recent.push(x); if (this.recent.length > o.basePages) this.recent.shift(); }
    this.base = base;
    const judged = n >= Math.max(o.minPages, o.slowPages);
    const rate = n / (dt / 1000);
    let why = null;
    const oc = this.outcomes;
    const errRate = oc.length >= o.rateMin ? oc.reduce((a, b) => a + b, 0) / oc.length : null;
    // Backs off only on a window with errors of its own (the last 40 still hold the ones backed off for).
    if (errRate != null && errRate >= o.errLimit && w.errors > 0) why = 'errors';
    else if (w.replies >= 10 && w.rejects / w.replies >= o.rejectLimit) why = 'rejects';
    else if (n >= o.minPages && w.soft / n >= o.softLimit) why = 'empty lists';
    else if (judged && this.base != null && med > o.slowBackoff * this.base) why = 'slow pages';
    else if (cpu > o.hardCpu) why = 'cpu';
    if (why) return this._backoff(why) ? `back off: ${why}` : `signal: ${why}`;
    if (this.cooldown > 0) { this.cooldown--; return 'cooldown'; }
    // Speeds up under half the error limit (a quarter held the search runner at its 3 s ceiling all
    // run on its ~10% of queries Google rejects at any pace, Dec 4 4:05 pm).
    const ok = n >= o.minPages && (errRate ?? w.errors / n) < o.errLimit / 2 && cpu < o.maxCpu && heldMs < 0.1 * dt
      && (!judged || this.base == null || med <= o.slowHold * this.base) && (w.replies < 10 || w.rejects / w.replies < o.rejectLimit / 2);
    if (!ok) return 'hold';
    // Rate under 80% of 1/gap: the slots, not the gap, hold it down.
    const slotLimited = rate < 0.8 * 1000 / this.gap;
    if (slotLimited && this.slots < this.maxSlots) { this.slots++; this.stat.slotAdds++; this.stat.maxSlotsSeen = Math.max(this.stat.maxSlotsSeen, this.slots); this._drain(); return 'add slot'; }
    if (this.gap > o.minGap) { this.gap = Math.max(o.minGap, Math.round(this.gap * o.speedUp)); this.stat.speedUps++; return 'shorter gap'; }
    return 'at floor';
  }

  /** The minute's line: gap, slots, pages a second, load, rejects. Resets the minute. */
  minuteLine({ load = 0, cpu = 0, cpus = 0 } = {}) {
    const m = this.min; const t = this.now();
    const secs = Math.max(1, (t - m.at) / 1000);
    const line = `pace: gap ${this.gap} ms, ${this.slots} slots, ${(m.pages / secs).toFixed(2)} pages/s (${m.errors} errors), load ${load.toFixed(1)}${cpus ? ` of ${cpus}` : ''}, cpu ${cpu.toFixed(1)} cores, ${m.rejects} rejected replies of ${m.replies}, page ${m.ms.length ? (median(m.ms) / 1000).toFixed(1) : '-'} s median`;
    this.min = { ...this._fresh(), at: t };
    return line;
  }

  /** Slots allowed, averaged over the ticks so far. */
  avgSlots() { return this.stat.ms ? this.stat.slotMs / this.stat.ms : this.slots; }

  /** Gaps weighted by the time held. */
  gapStats() {
    const g = [...this.stat.gaps].sort((a, b) => a[0] - b[0]);
    if (!g.length) return { min: this.gap, median: this.gap, max: this.gap };
    const total = g.reduce((s, x) => s + x[1], 0);
    let acc = 0, med = g[0][0];
    for (const [v, d] of g) { acc += d; if (acc >= total / 2) { med = v; break; } }
    return { min: g[0][0], median: med, max: g.at(-1)[0] };
  }

  summary() {
    const s = this.stat, g = this.gapStats();
    const back = Object.entries(s.backoffs).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n}× ${k}`).join(', ') || 'none';
    return `pace summary: gap min ${g.min} / median ${g.median} / max ${g.max} ms (start ${this.o.gap}, floor ${this.o.minGap}), ${Math.round(100 * s.floorMs / Math.max(1, s.ms))}% of the run at the floor, slots ${this.baseSlots} → ${this.slots} (most ${s.maxSlotsSeen} of ${this.maxSlots}), ${s.speedUps} gap cuts, ${s.slotAdds} slots added, back-offs: ${back}`;
  }
}

/** Cores busy since the last call (from os.cpus() times), for the Pacer's tick. */
function cpuMeter(os = require('node:os')) {
  const read = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); a.total += t; a.idle += c.times.idle; return a; }, { total: 0, idle: 0 });
  let last = read();
  return () => {
    const cur = read(); const d = cur.total - last.total, i = cur.idle - last.idle; last = cur;
    return d > 0 ? (os.cpus().length * (d - i)) / d : 0;
  };
}

/** Pacer options from the runner's argv: --gap-min, --gap-max, --slots-max, --max-cpu (defaults per runner). */
function pacerOpts(arg, { gap, slots, maxSlots, minGap = 400, maxGap = 3000, errLimit = DEFAULTS.errLimit }, cpus = require('node:os').cpus().length) {
  return {
    gap, slots, maxSlots: Number(arg('slots-max', maxSlots)), minGap: Number(arg('gap-min', minGap)), maxGap: Number(arg('gap-max', maxGap)),
    maxCpu: Number(arg('max-cpu', 0.75 * cpus)), hardCpu: 0.93 * cpus, errLimit: Number(arg('err-limit', errLimit)),
  };
}

module.exports = { Pacer, cpuMeter, pacerOpts, median, DEFAULTS };
