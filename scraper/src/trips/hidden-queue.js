'use strict';
// A hidden cell is a trip whose return search was never made (details.js unlistedWhy). Its
// outstanding search is the one that shows it, so the search runner takes those first.
const SELECTED = ',"selected":['; // as details.js: a return search's key is its outbound's key + this + the pick

/**
 * Marks each queued search `hidden` when it is a search of a hidden cell's trip: the build's
 * `sigs` (cell id → its tickets' fareKeys, comma-joined) against `fareKeys` (outbound search key →
 * fareKey; a return search's key starts with its outbound's).
 */
function markHidden(list, sigs, fareKeys) {
  const hid = new Set();
  for (const sig of Object.values(sigs ?? {})) for (const k of String(sig).split(',')) hid.add(k);
  for (const s of list) {
    s.hidden = s.keys.some((k) => {
      const i = k.indexOf(SELECTED);
      return hid.has(fareKeys?.get?.(i < 0 ? k : k.slice(0, i)));
    });
  }
  return list.filter((s) => s.hidden).length;
}

/** The queue with hidden cells' searches first, each group in its own order. */
const hiddenFirst = (queue) => [...queue.filter((s) => s.hidden), ...queue.filter((s) => !s.hidden)];

const TRIED_HOURS = 24;
/**
 * The queue as plain pages can make it (search-runner.js --plain): each search under its plain key only (a
 * plain page isn't the full list), none leaving past `lastDay` (nothing is inlined). Hidden cells' first;
 * those a page listed nothing for under TRIED_HOURS ago (`tried`: key → ISO time) last, whoever's they
 * are: some routes never inline, and left in place they would fill the head of every run.
 */
function plainQueue(queue, tried, now, lastDay) {
  const rests = (s) => tried[s.keys[0]] !== undefined && now - Date.parse(tried[s.keys[0]]) < TRIED_HOURS * 3600e3;
  const able = queue.map((s) => ({ ...s, keys: s.keys.filter((k) => !k.startsWith('full ')) })).filter((s) => s.keys.length && s.q.out <= lastDay);
  return [...hiddenFirst(able.filter((s) => !rests(s))), ...able.filter(rests)];
}

module.exports = { markHidden, hiddenFirst, plainQueue };
