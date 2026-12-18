#!/usr/bin/env node
/**
 * Which part of our browser setup gets GetCalendarGraph refused (HTTP 200, ErrorResponse code 13)?
 * Headed Chrome still saw ~60% refused on Dec 18 2026, ~10% before Dec 16. Round 1 (Dec 18 17:00 UTC):
 * UA override / RECORDER made no difference (13-25% ok each), and the first graph request of nearly
 * every page was refused; the variants now also vary what a page sees before the click. Each variant gets its own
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

// What happens on the page before each click. 'none': click once the button shows (+1.5 s), as the sweep does.
const humanize = async (page, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await page.mouse.move(100 + Math.random() * 1000, 100 + Math.random() * 700, { steps: 8 + Math.floor(Math.random() * 12) });
    if (Math.random() < 0.3) await page.mouse.wheel(0, (Math.random() - 0.5) * 400);
    await page.waitForTimeout(300 + Math.random() * 700);
  }
};
const PREP = {
  none: async () => {},
  wait: async (page) => page.waitForTimeout(12_000),
  mouse: async (page) => humanize(page, 12_000),
};
// Before a click: the mouse travels to the button (Playwright's click jumps straight there otherwise).
const approach = async (page, locator) => {
  const box = await locator.boundingBox();
  if (box) await page.mouse.move(box.x + box.width * (0.3 + Math.random() * 0.4), box.y + box.height * (0.3 + Math.random() * 0.4), { steps: 15 });
};

const VARIANTS = {
  ours: { open: () => openBrowser(), prep: 'none' },
  plain: { open: () => make({ ua: false, recorder: false }), prep: 'none' },
  ours_wait: { open: () => openBrowser(), prep: 'wait' },
  ours_mouse: { open: () => openBrowser(), prep: 'mouse' },
};

async function graph(ctx, prep, [from, to, cabin], tally) {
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
    await PREP[prep](page);
    if (prep === 'mouse') await approach(page, btn);
    await btn.click();
    if (!(await waitReply(1, 15_000))) { await page.keyboard.press('Escape').catch(() => {}); await btn.click(); await waitReply(1, 15_000); }
    const fwd = page.getByRole('button', { name: 'Scroll forward' });
    for (let i = 0; i < SCROLLS; i++) {
      const n = seen.length + 1;
      await page.waitForTimeout(1000 + Math.random() * 1500);
      if (prep === 'mouse') { await humanize(page, 2_000); await approach(page, fwd); }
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
  for (const n of names) { open[n] = await VARIANTS[n].open(); tallies[n] = { ok: 0, rejected: 0, errors: [] }; }
  console.log(`headed=${process.env.HEADED === '1'}; ${rounds} rounds of ${ROUTES.length} routes, graph open + ${SCROLLS} scrolls each`);
  for (let r = 0; r < rounds; r++) {
    for (const route of ROUTES) {
      for (const n of names) {
        const got = await graph(open[n].ctx, VARIANTS[n].prep, route, tallies[n]);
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
