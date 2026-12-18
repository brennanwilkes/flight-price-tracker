#!/usr/bin/env node
/**
 * Which part of our browser setup gets GetCalendarGraph refused (HTTP 200, ErrorResponse code 13)?
 * Headed Chrome still saw ~60% refused on Dec 18 2026, ~10% before Dec 16. Round 1 (Dec 18 17:00 UTC):
 * UA override / RECORDER made no difference (13-25% ok each), and the first graph request of nearly
 * every page was refused. Round 2: 12 s idle or mouse movement before the click made no difference
 * (6-19% ok each), and a person's Brave loads the same graph fine. Round 3 varies how the browser is
 * launched: Playwright's incognito-like context vs a normal profile, Playwright's ~35 switches vs a
 * Chrome we start ourselves and attach to over CDP, and a warm-up visit first. Each variant gets its own
 * browser; variants take turns route by route so a time-of-day swing hits them alike. Replies are read
 * with page.on('response'), the same for every variant, so the RECORDER init script can be left out.
 *   node scraper/bin/graph-setup-probe.js [rounds] [variant,...]
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

// A normal profile (not newContext's incognito-like one), still with Playwright's switches.
async function persistent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-persist-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: process.env.PW_CHANNEL || undefined, headless: process.env.HEADED !== '1', args: ['--disable-blink-features=AutomationControlled'], locale: 'en-CA', timezoneId: 'America/Vancouver', viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: 'SOCS', value: /SOCS=([^;]+)/.exec(HEADERS.cookie)[1], domain: '.google.com', path: '/' }]);
  return { browser: ctx, ctx };
}

// Chrome started as a plain process (none of Playwright's switches, its default profile context),
// Playwright attached over CDP afterwards.
async function vanilla() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-vanilla-'));
  const bin = process.env.CHROME_BIN || '/usr/bin/google-chrome';
  const args = [`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', '--lang=en-CA', '--disable-blink-features=AutomationControlled', ...(process.env.HEADED === '1' ? [] : ['--headless=new']), 'about:blank'];
  const child = spawn(bin, args, { env: { ...process.env, TZ: 'America/Vancouver' }, stdio: 'ignore' });
  const portFile = path.join(dir, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 200));
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const ctx = browser.contexts()[0];
  await ctx.addCookies([{ name: 'SOCS', value: /SOCS=([^;]+)/.exec(HEADERS.cookie)[1], domain: '.google.com', path: '/' }]);
  return { browser: { close: async () => { await browser.close().catch(() => {}); child.kill(); } }, ctx };
}

// A few ordinary Google pages before any graph, lingering on each.
async function warm(ctx) {
  const page = await ctx.newPage();
  for (const url of ['https://www.google.com/', 'https://www.google.com/travel/flights?hl=en&gl=CA&curr=CAD', 'https://www.google.com/travel/explore?hl=en&gl=CA']) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await humanize(page, 6_000).catch(() => {});
  }
  await page.close();
}

// What a page tells a script about the browser: the usual automation tells.
async function tells(ctx) {
  const page = await ctx.newPage();
  await page.goto('https://www.google.com/travel/flights?hl=en', { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
  const t = await page.evaluate(async () => {
    const gl = document.createElement('canvas').getContext('webgl');
    const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
    const q = await navigator.storage?.estimate?.();
    return { webdriver: navigator.webdriver, renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null, quotaGB: q ? Math.round(q.quota / 1e9) : null, plugins: navigator.plugins.length, ua: navigator.userAgent.replace(/^.*\) /, '') };
  }).catch((e) => ({ error: e.message.slice(0, 80) }));
  await page.close();
  return JSON.stringify(t);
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
  persistent: { open: persistent, prep: 'none' },
  vanilla: { open: vanilla, prep: 'none' },
  vanilla_warm: { open: async () => { const b = await vanilla(); await warm(b.ctx); return b; }, prep: 'mouse' },
  plain: { open: () => make({ ua: false, recorder: false }), prep: 'none' },
  ours_wait: { open: () => openBrowser(), prep: 'wait' },
  ours_mouse: { open: () => openBrowser(), prep: 'mouse' },
};
const DEFAULT = ['ours', 'persistent', 'vanilla', 'vanilla_warm'];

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
  const names = process.argv[3] ? process.argv[3].split(',') : DEFAULT;
  const open = {};
  const tallies = {};
  for (const n of [...names]) {
    try { open[n] = await VARIANTS[n].open(); } catch (e) { console.log(`${n}: failed to start, left out: ${e.message.split('\n')[0]}`); names.splice(names.indexOf(n), 1); continue; }
    tallies[n] = { ok: 0, rejected: 0, errors: [] };
    console.log(`${n.padEnd(12)} ${await tells(open[n].ctx)}`);
  }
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
