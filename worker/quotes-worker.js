/**
 * treasurytracker quote relay — Cloudflare Worker
 *
 * WHY THIS EXISTS
 * Two problems the browser cannot solve on its own:
 *   1. strategy.com can sit on a pre-close last trade after the bell (on
 *      2026-09-18 it still showed 150.52 at 5:20pm against a 153.92 close), and
 *      it covers only MSTR and STRC.
 *   2. The strategytracker feed republishes yesterday's close for the first
 *      ~30-45 minutes of each session, which is where ASST gets stuck, and SATA
 *      has no browser-reachable quote source at all. Neither feed carries DFDV
 *      or CHAD, and DFDV's own dashboard API sends no CORS header either.
 *
 * This used to relay Cboe, which published an explicit `close` alongside the
 * delayed last trade. Cboe began refusing it around 2026-10-28 — 403 from this
 * Worker, from a laptop and from GitHub's runners alike — so every symbol came
 * back empty while the Worker itself looked healthy. Yahoo's chart endpoint
 * serves the same few numbers and answers the Cloudflare edge, so the upstream
 * is Yahoo now.
 *
 * It carries no separate settled-close field: `regularMarketPrice` IS the close
 * once the session ends, so `close` and `last` are the same number here. The
 * page already prefers `close` only after 16:00 ET, which stays correct.
 *
 * NOT AN OPEN PROXY. The symbol list is hardcoded and the upstream is a single
 * fixed host. A caller cannot ask it to fetch anything else. That distinction
 * matters here: routing through a public CORS relay is what got an earlier
 * domain flagged by reputation scanners.
 *
 * Deploy:
 *   wrangler deploy
 * Then point the frontend's QUOTE_RELAY at the deployed URL.
 */

const UPSTREAM = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const SYMBOLS = ['MSTR', 'STRC', 'ASST', 'SATA', 'SATS', 'DFDV', 'CHAD'];   // allowlist — do not make dynamic
const ALLOWED_ORIGINS = [
  'https://treasurytracker.net',
  'https://www.treasurytracker.net',
  'http://localhost:4173',                              // local dev
];
const EDGE_TTL = 30;      // seconds; Yahoo is real-time, not 15-min delayed

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Vary': 'Origin',
    'Cache-Control': `public, max-age=${EDGE_TTL}`,
    'Content-Type': 'application/json; charset=utf-8',
  };
}

const etDate = sec => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(sec * 1000);

// The close of the session before the one being quoted, from the daily bars. Not
// meta.chartPreviousClose: that is the close before the whole 5-day range, a week back,
// and it showed ASST up 32% on a 7% day (2026-12-28).
export function previousClose(result) {
  const session = result?.meta?.regularMarketTime;
  const closes = result?.indicators?.quote?.[0]?.close || [];
  if (!session) return null;
  const today = etDate(session);
  let prev = null;
  (result.timestamp || []).forEach((t, i) => {
    if (closes[i] > 0 && etDate(t) < today) prev = closes[i];
  });
  return prev && Math.round(prev * 1e4) / 1e4;
}

async function quote(sym, ctx) {
  const url = UPSTREAM + encodeURIComponent(sym) + '?interval=1d&range=5d';
  const req = new Request(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    cf: { cacheTtl: EDGE_TTL, cacheEverything: true },
  });
  const r = await fetch(req);
  if (!r.ok) return null;
  const res = (await r.json())?.chart?.result?.[0];
  const m = res?.meta;
  if (!m || !(m.regularMarketPrice > 0)) return null;
  const px = m.regularMarketPrice;
  return {
    // Yahoo has no separate settled-close field: once the session is over this
    // price IS the close, which is the only time the page reads `close`
    close: px,
    last: px,
    prevClose: previousClose(res),     // null when unknown: the page then keeps its own change
    // seconds since the epoch upstream; ISO here, as the old shape promised
    lastTradeTime: m.regularMarketTime
      ? new Date(m.regularMarketTime * 1000).toISOString()
      : null,
    volume: m.regularMarketVolume ?? null,
  };
}

// ?history=DFDV: two years of daily [date, close, volume] for one allowlisted symbol. For
// refresh_data.py, since Nasdaq's API stopped answering it (2026-12-15).
export function dailyRows(result) {
  const q = result?.indicators?.quote?.[0] || {};
  return (result?.timestamp || [])
    .map((t, i) => [etDate(t), q.close?.[i] > 0 ? Math.round(q.close[i] * 1e4) / 1e4 : null, q.volume?.[i] || 0])
    .filter(row => row[1]);
}

async function history(sym) {
  const r = await fetch(UPSTREAM + encodeURIComponent(sym) + '?interval=1d&range=2y', {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!r.ok) return null;
  return dailyRows((await r.json())?.chart?.result?.[0]);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: { ...corsHeaders(origin), 'Access-Control-Allow-Methods': 'GET, OPTIONS' },
      });
    }
    if (request.method !== 'GET') {
      return new Response('method not allowed', { status: 405, headers: corsHeaders(origin) });
    }

    const want = new URL(request.url).searchParams.get('history');
    if (want !== null) {
      if (!SYMBOLS.includes(want)) {
        return new Response('unknown symbol\n', { status: 400, headers: corsHeaders(origin) });
      }
      const rows = await history(want).catch(() => null);
      return new Response(JSON.stringify({ symbol: want, rows: rows || [] }),
        { status: rows?.length ? 200 : 502, headers: corsHeaders(origin) });
    }

    const out = {};
    const results = await Promise.all(SYMBOLS.map(s => quote(s, ctx).catch(() => null)));
    SYMBOLS.forEach((s, i) => { if (results[i]) out[s] = results[i]; });

    return new Response(JSON.stringify({
      source: 'yahoo',
      delayedMinutes: 0,
      fetchedAt: new Date().toISOString(),
      quotes: out,
    }), { headers: corsHeaders(origin) });
  },
};
