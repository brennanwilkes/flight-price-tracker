'use strict';
/* Trip planning on every CPU: planCities (build.js) per arrival city on worker threads, the parts
 * joined in fares.cities order (finishTrips), so the trips are the same as one thread's.
 *
 * Fares carry functions, so each thread loads its own from the same files and inputs (fares.js).
 */
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { buildTrips, finishTrips } = require('../../../frontend/app/build.js');

// Each thread's heap: one arrival city's planning at a time, its kept trips handed back after each.
const THREAD_HEAP_MB = Number(process.env.THREAD_HEAP_MB) || 3072;

// A part arrives by structured clone, which keeps shared objects shared but gives every string
// (month, dates, cities) its own copy, 716k trips x ~20 strings; planning had shared them. One
// string per value again, for the whole build.
const strings = new Map();
const same = (s) => { let v = strings.get(s); if (v === undefined) strings.set(s, (v = s)); return v; };
function internStrings(part) {
  const seen = new Set();
  const fix = (o) => {
    if (seen.has(o)) return;
    seen.add(o);
    for (const k in o) if (typeof o[k] === 'string') o[k] = same(o[k]);
  };
  const walk = (t) => {
    if (seen.has(t)) return;
    fix(t);
    for (const x of t.tickets ?? []) fix(x);
  };
  for (const list of part.top.values()) for (const t of list) walk(t);
  for (const t of part.safe.values()) walk(t);
}

/**
 * buildTrips(fares) on `threads` threads. load: what fares came from, { dataDir, now, checked,
 * lands } (loadFares' inputs). One thread, or none to spare: buildTrips here.
 */
async function buildTripsThreaded(fares, load, threads = os.availableParallelism()) {
  if (threads < 2) return buildTrips(fares);
  const queue = [...fares.cities];
  const parts = new Map();
  const peak = { used: 0, total: 0, ext: 0 };
  const workerData = { dataDir: load.dataDir, now: load.now, checked: [...load.checked], lands: [...(load.lands ?? [])] };
  await Promise.all(Array.from({ length: Math.min(threads, queue.length) }, () => new Promise((done, fail) => {
    const w = new Worker(path.join(__dirname, 'threads-worker.js'), { workerData, resourceLimits: { maxOldGenerationSizeMb: THREAD_HEAP_MB } });
    w.on('message', (m) => {
      if (m.x) {
        internStrings(m);
        parts.set(m.x, m);
        for (const k of ['used', 'total', 'ext']) peak[k] = Math.max(peak[k], m.mem?.[k] ?? 0);
      }
      w.postMessage(queue.shift() ?? null);
    });
    w.on('error', fail);
    w.on('exit', (code) => (code === 0 ? done() : fail(new Error(`planning thread exited ${code}`))));
  })));
  const mb = (n) => Math.round(n / 2 ** 20);
  console.log(`planning threads: ${Math.min(threads, queue.length || fares.cities.length)} of heap limit ${THREAD_HEAP_MB} MB; peaks after a city: heap used ${mb(peak.used)} MB, heap total ${mb(peak.total)} MB, external ${mb(peak.ext)} MB`);
  return finishTrips(...fares.cities.filter((x) => parts.has(x)).map((x) => parts.get(x)));
}

module.exports = { buildTripsThreaded };
