'use strict';
// One planning thread (threads.js): an arrival city in, its planCities parts out; null ends it.
const { parentPort, workerData } = require('node:worker_threads');
const config = require('../../config/sweep.json');
const { loadFares } = require('./fares');
const { planCities } = require('../../../frontend/app/build.js');

require('node:v8').setFlagsFromString('--expose-gc');
globalThis.collectGarbage = require('node:vm').runInNewContext('gc'); // build.js planParts

const { dataDir, now, checked, lands } = workerData;
const fares = loadFares(dataDir, config, { now, checked: new Map(checked), lands: new Map(lands) });
parentPort.on('message', (x) => {
  if (x == null) { parentPort.close(); return; }
  const t0 = Date.now();
  const part = planCities(fares, { cities: [x] });
  const ms = Date.now() - t0; // telemetry: this city's planning time (threads.js logs the balance)
  const m = process.memoryUsage(); // telemetry: the thread's own heap and native memory (threads.js logs the peaks)
  parentPort.postMessage({ x, ...part, ms, mem: { used: m.heapUsed, total: m.heapTotal, ext: m.external + m.arrayBuffers } });
});
parentPort.postMessage({ ready: true });
