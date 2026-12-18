#!/usr/bin/env node
/**
 * Which part of our browser setup gets GetCalendarGraph refused (HTTP 200, ErrorResponse code 13)?
 * Headed Chrome still saw ~60% refused on Dec 18 2026, ~10% before Dec 16. Each variant gets its own
 * browser; variants take turns route by route so a time-of-day swing hits them alike. Replies are read
 * with page.on('response'), the same for every variant, so the RECORDER init script can be left out.
 *   node scraper/bin/graph-setup-probe.js [rounds] [variant,...]
 */
const { chromium } = require('playwright');
const { pageUrl, HEADERS } = require('../src/gflights/page');
const { parseBatchExecute } = require('../src/gflights/batchexecute');
const { RECORDER, openBrowser, addDays } = require('../src/gflights/browser');

const ROUTES = [['YVR', 'ICN', 'Y'], ['YVR', 'HKG', 'J'], ['YVR', 'NRT', 'Y'], ['YVR', 'BKK', 'J']];
const SCROLLS = 3;

// openBrowser's setup (no-AutomationControlled flag, en-CA, Vancouver time, SOCS cookie) with the UA
// override and the RECORDER script each optional.
async function make({ ua, recorder }) {
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined, headless: process.env.HEADED !== '1', args: ['--disable-blink-features=AutomationControlled'] });
  const major = browser.version().split('.')[0];
  const ctx = await browser.newContext({
    locale: 'en-CA', timezoneId: 'America/Vancouver', viewport: { width: 1280, height: 900 },
    userAgent: ua ? `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` : undefined,
  });
  await ctx.addCookies([{ name: 'SOCS', value: /SOCS=([^;]+)/.exec(HEADERS.cookie)[1], domain: '.google.com', path: '/' }]);
  if (recorder) await ctx.addInitScript(RECORDER);
  return { browser, ctx };
}

const VARIANTS = {
  ours: () => openBrowser(),
  no_ua: () => make({ ua: false, recorder: true }),
  no_recorder: () => make({ ua: true, recorder: false }),
  plain: () => make({ ua: false, recorder: false }),
};

async function graph(ctx, [from, to, cabin], tally) {
  const page = await ctx.newPage();
  const seen = [];
  page.on('response', async (r) => {
    if (!r.url().includes('FlightsFrontendService/GetCalendarGraph')) return;
    const t = await r.text().catch(() => null);
    seen.push(t == null ? 'unreadable' : parseBatchExecute(t).some((p) => p != null) ? 'ok' : 'rejected');
  });
  const waitReply = async (n, ms) => { for (let i = 0; i < ms / 250 && seen.length < n; i++) await page.waitForTimeout(250); return seen.length >= n; };
  try {
    const out = addDays(new Date().toISOString().slice(0, 10), 30);
    await page.goto(pageUrl({ from, to, out, ret: addDays(out, 14), cabin }), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const btn = page.getByRole('button', { name: 'Price graph' }).first();
    await btn.waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1500);
    await btn.click();
    if (!(await waitReply(1, 15_000))) { await page.keyboard.press('Escape').catch(() => {}); await btn.click(); await waitReply(1, 15_000); }
    const fwd = page.getByRole('button', { name: 'Scroll forward' });
    for (let i = 0; i < SCROLLS; i++) {
      const n = seen.length + 1;
      await page.waitForTimeout(1000 + Math.random() * 1500);
      await fwd.click({ timeout: 10_000 });
      await waitReply(n, 12_000);
    }
  } catch (e) {
    tally.errors.push(`${from}-${to} ${cabin}: ${e.message.split('\n')[0].slice(0, 120)}`);
  } finally {
    await page.close().catch(() => {});
  }
  for (const s of seen) tally[s] = (tally[s] ?? 0) + 1;
  return seen.join(' ');
}

(async () => {
  const rounds = Number(process.argv[2] ?? 2);
  const names = process.argv[3] ? process.argv[3].split(',') : Object.keys(VARIANTS);
  const open = {};
  const tallies = {};
  for (const n of names) { open[n] = await VARIANTS[n](); tallies[n] = { ok: 0, rejected: 0, errors: [] }; }
  console.log(`headed=${process.env.HEADED === '1'}; ${rounds} rounds of ${ROUTES.length} routes, graph open + ${SCROLLS} scrolls each`);
  for (let r = 0; r < rounds; r++) {
    for (const route of ROUTES) {
      for (const n of names) {
        const got = await graph(open[n].ctx, route, tallies[n]);
        console.log(`round ${r + 1} ${route.join('-').padEnd(10)} ${n.padEnd(12)} ${got || 'no reply'}`);
      }
    }
  }
  console.log('\n## GetCalendarGraph replies by variant');
  for (const n of names) {
    const t = tallies[n];
    const total = t.ok + t.rejected;
    console.log(`${n.padEnd(12)} ok ${t.ok} / rejected ${t.rejected}${t.unreadable ? ` / unreadable ${t.unreadable}` : ''} (${Math.round((100 * t.ok) / total)}% ok)${t.errors.length ? `; errors: ${t.errors.join('; ')}` : ''}`);
  }
  for (const n of names) await open[n].browser.close();
})();
