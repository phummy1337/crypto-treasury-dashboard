// The filing watch may only contact the SEC 7:00-9:00am ET on the week's first trading day.
const test = require('node:test');
const assert = require('node:assert');

const load = () => import('../worker/filing-watch-worker.js');

// every tick of "0,30 11-14 * * mon-tue" on a UTC date, as the ET times that pass
async function passes(date) {
  const { inWindow } = await load();
  const out = [];
  for (let h = 11; h <= 14; h++) for (const m of [0, 30]) {
    const t = Date.parse(`${date}T${h}:${String(m).padStart(2, '0')}:00Z`);
    if (inWindow(t)) out.push(new Date(t).toLocaleTimeString('en-US',
      { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hourCycle: 'h23' }).replace(/^0/, ''));
  }
  return out;
}
const FULL = ['7:00', '7:30', '8:00', '8:30', '9:00'];

test('a Monday gets five checks, in winter and in summer', async () => {
  assert.deepEqual(await passes('2027-01-04'), FULL);
  assert.deepEqual(await passes('2027-07-12'), FULL);
});

test('an ordinary Tuesday gets none', async () => {
  assert.deepEqual(await passes('2027-01-05'), []);
  assert.deepEqual(await passes('2027-07-13'), []);
});

test('the Tuesday after a Monday holiday gets the checks', async () => {
  for (const d of ['2027-01-19', '2027-02-16', '2027-06-01', '2027-07-06', '2027-09-07', '2027-10-12'])
    assert.deepEqual(await passes(d), FULL, d);
});

test('no other day is ever checked', async () => {
  for (const d of ['2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09', '2027-01-10'])
    assert.deepEqual(await passes(d), [], d);
});

test('a tick outside the window makes no request', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  try {
    const worker = (await load()).default;
    const jobs = [];
    const run = iso => worker.scheduled({ scheduledTime: Date.parse(iso) }, {}, { waitUntil: p => jobs.push(p) });
    await run('2027-01-05T13:00:00Z');
    assert.equal(calls, 0);
    await run('2027-01-04T13:00:00Z');
    await Promise.all(jobs);
    assert.equal(calls, 4);          // the live site and three issuers
  } finally { globalThis.fetch = real; }
});
