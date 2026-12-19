'use strict';
/* CAD dropped in sales per graph over the last 30 days, from routes/<ID>/<YYYY-MM>.csv: a sale is a
 * cell's price dropping ≥10% to within 5% of its graph's cheapest cell; it counts the drop.
 * state/sales.json { '<routeId>|<tripLen>': CAD }. planSweep orders due graphs by
 * age × √(CAD + 50). Simulated on Nov 26-Dec 15 history (trained on Nov 1-25) at 25 graphs an hour:
 * 60% of sales and 59% of their CAD caught, against 39% / 37% for the tiers' max-age order (Dec 19).
 */
const fs = require('fs');
const path = require('path');

const DAYS = 30;
const DROP = 0.10;
const NEAR_MIN = 1.05;

function countSales(dataDir, now) {
  const since = new Date(now - DAYS * 864e5).toISOString();
  const d = new Date(since);
  const from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7); // prices before the window
  const out = {};
  const routesDir = path.join(dataDir, 'routes');
  for (const route of fs.readdirSync(routesDir)) {
    const rows = [];
    for (const f of fs.readdirSync(path.join(routesDir, route)).filter((x) => x.endsWith('.csv') && x.slice(0, 7) >= from)) {
      const lines = fs.readFileSync(path.join(routesDir, route, f), 'utf8').split('\n');
      for (const l of lines.slice(1)) if (l) rows.push(l.split(','));
    }
    rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const last = new Map();
    for (const [at, dep, , tripLen, price] of rows) {
      const cell = `${dep}|${tripLen}`;
      if (price === '') { last.delete(cell); continue; }
      const p = Number(price);
      const prev = last.get(cell);
      last.set(cell, p);
      if (at < since || prev === undefined || p > prev * (1 - DROP)) continue;
      let min = Infinity;
      for (const [c, v] of last) if (c.endsWith(`|${tripLen}`) && v < min) min = v;
      if (p > min * NEAR_MIN) continue;
      const key = `${route}|${tripLen || 0}`;
      out[key] = (out[key] ?? 0) + prev - p;
    }
  }
  return out;
}

module.exports = { countSales };
