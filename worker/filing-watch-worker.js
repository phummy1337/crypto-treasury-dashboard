/**
 * treasurytracker filing watch — Cloudflare Worker
 *
 * WHY THIS EXISTS
 * GitHub treats scheduled workflows as best-effort and silently sheds them under
 * load. Measured on this repo: the refresh cron asked for runs every Monday
 * morning — when Strategy and Strive both file their weekly 8-Ks — and GitHub
 * dropped every one of them on 2026-09-14 and again 2026-09-19..21. The site
 * then sits a filing behind until someone notices the staleness banner.
 *
 * Cloudflare's cron triggers actually fire. So the schedule lives here, and
 * GitHub Actions becomes a thing we *call* rather than something we hope runs.
 *
 * WHAT IT DOES
 * On each tick: ask EDGAR for the newest 8-K for each issuer, ask the live site
 * which filing it has ingested (the filingWatch watermark refresh_data.py
 * stamps), and fire workflow_dispatch only when EDGAR is ahead. No new filing,
 * no run — so this costs almost nothing and cannot spam Actions minutes.
 *
 * SETUP
 *   1. GitHub → fine-grained PAT, repo phummy1337/crypto-treasury-dashboard only,
 *      permission: Actions = Read and write. Nothing else.
 *   2. cd worker && wrangler secret put GH_TOKEN      (paste the PAT)
 *   3. wrangler deploy --config wrangler.filing-watch.toml
 *
 * Manual check (no dispatch):        curl https://<worker-url>/
 * Manual check and force a refresh:  curl https://<worker-url>/?dispatch=1
 */

const REPO = 'phummy1337/crypto-treasury-dashboard';
const WORKFLOW = 'refresh.yml';
const DATA_URL = 'https://treasurytracker.net/data.json';
const CIKS = { MSTR: '0001050446', ASST: '0001920406', DFDV: '0001805526' };
// SEC's fair-access policy wants a descriptive UA with contact info
const SEC_UA = 'treasurytracker filing-watch pete@defidevcorp.com';

async function newestFiling(cik) {
  const r = await fetch(`https://data.sec.gov/submissions/CIK${cik}.json`, {
    headers: { 'User-Agent': SEC_UA, 'Accept': 'application/json' },
    cf: { cacheTtl: 60, cacheEverything: true },
  });
  if (!r.ok) return null;
  const f = (await r.json()).filings?.recent;
  if (!f) return null;
  let newest = null;
  for (let i = 0; i < f.form.length; i++) {
    if (f.form[i] === '8-K' && (!newest || f.filingDate[i] > newest)) newest = f.filingDate[i];
  }
  return newest;
}

async function ingested() {
  // filingWatch is stamped by refresh_data.py's record_filing_watermark()
  const r = await fetch(DATA_URL, { cache: 'no-store' });
  if (!r.ok) return {};
  const d = await r.json();
  const out = {};
  for (const tk of Object.keys(CIKS)) {
    out[tk] = d.companies?.[tk]?.filingWatch?.ingested || null;
  }
  return out;
}

async function dispatch(env) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.GH_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'treasurytracker-filing-watch',
    },
    body: JSON.stringify({ ref: 'main' }),
  });
  return { ok: r.ok, status: r.status, body: r.ok ? '' : await r.text() };
}

async function check(env, { force = false } = {}) {
  const tks = Object.keys(CIKS);
  const [have, ...newest] = await Promise.all([ingested(), ...tks.map(tk => newestFiling(CIKS[tk]))]);
  const edgar = Object.fromEntries(tks.map((tk, i) => [tk, newest[i]]));
  const behind = Object.keys(CIKS).filter(
    tk => edgar[tk] && have[tk] && edgar[tk] > have[tk]
  );
  const result = { checkedAt: new Date().toISOString(), edgar, ingested: have, behind,
    tokenSet: Boolean(env.GH_TOKEN), dispatched: false };
  if (behind.length || force) {
    const d = await dispatch(env);
    result.dispatched = d.ok;
    if (!d.ok) result.error = `${d.status} ${d.body}`.slice(0, 300);
  }
  return result;
}

// A federal holiday observed on this Monday (month 1-12)? Either the market or EDGAR is
// closed then, so the week's filings come on Tuesday.
function mondayHoliday(month, day) {
  const nth = Math.ceil(day / 7);
  if (month === 1 && nth === 3) return true;                 // MLK Day
  if (month === 2 && nth === 3) return true;                 // Presidents' Day
  if (month === 5 && day > 24) return true;                  // Memorial Day
  if (month === 9 && nth === 1) return true;                 // Labor Day
  if (month === 10 && nth === 2) return true;                // Columbus Day (market open, EDGAR shut)
  // fixed dates, falling on the Monday or on the Sunday before it
  return [[1, 1], [6, 19], [7, 4], [11, 11], [12, 25]]
    .some(([m, d]) => month === m && (day === d || day === d + 1));
}

// 7:00-9:00am ET on Monday, or on Tuesday when Monday is a holiday. Worked out in ET here
// because the cron is UTC-only and has to span both EST and EDT.
export function inWindow(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(ms).map(x => [x.type, x.value]));
  const mins = +p.hour * 60 + +p.minute;
  if (mins < 7 * 60 || mins > 9 * 60) return false;
  if (p.weekday === 'Mon') return true;                      // on a holiday it just finds nothing
  if (p.weekday !== 'Tue') return false;
  const mon = new Date(Date.UTC(+p.year, +p.month - 1, +p.day - 1));
  return mondayHoliday(mon.getUTCMonth() + 1, mon.getUTCDate());
}

export default {
  // Cron ticks — see wrangler.filing-watch.toml for the schedule
  async scheduled(event, env, ctx) {
    if (!inWindow(event.scheduledTime)) return;
    ctx.waitUntil(check(env).then(r => console.log(JSON.stringify(r))));
  },
  // Manual probe: GET reports status; ?dispatch=1&key=<WATCH_KEY> forces a run.
  // The force path starts a CI run, and this worker's name sits in a public repo,
  // so its URL is effectively derivable — gate the override on a shared key and
  // leave the plain probe open and read-only.
  async fetch(request, env) {
    const url = new URL(request.url);
    const force = url.searchParams.get('dispatch') === '1';
    if (force && (!env.WATCH_KEY || url.searchParams.get('key') !== env.WATCH_KEY)) {
      return new Response('forbidden\n', { status: 403 });
    }
    const r = await check(env, { force });
    return new Response(JSON.stringify(r, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  },
};
