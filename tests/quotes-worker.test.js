// The relay's previous close must be the prior session's, not the one before the 5-day range.
const test = require('node:test');
const assert = require('node:assert');

const at = iso => Date.parse(iso) / 1000;
const bars = (rows, quoted) => ({
  meta: { regularMarketTime: at(quoted), chartPreviousClose: 9.18 },
  timestamp: rows.map(r => at(r[0])),
  indicators: { quote: [{ close: rows.map(r => r[1]) }] },
});
const WEEK = [['2026-12-21T14:30:00Z', 9.4], ['2026-12-22T14:30:00Z', 10.8],
  ['2026-12-23T14:30:00Z', 11.32], ['2026-12-24T14:30:00Z', 12.15]];

test('the previous close is the prior session, over a holiday and a weekend too', async () => {
  const { previousClose } = await import('../worker/quotes-worker.js');
  assert.equal(previousClose(bars(WEEK, '2026-12-24T18:00:01Z')), 11.32);
  assert.equal(previousClose(bars([...WEEK, ['2026-12-28T14:30:00Z', 11.9]], '2026-12-28T15:00:00Z')), 12.15);
});

test('a missing bar is skipped, and no history gives null rather than a wrong figure', async () => {
  const { previousClose } = await import('../worker/quotes-worker.js');
  assert.equal(previousClose(bars([...WEEK.slice(0, 3), ['2026-12-24T14:30:00Z', null]], '2026-12-28T15:00:00Z')), 11.32);
  assert.equal(previousClose(bars([], '2026-12-28T15:00:00Z')), null);
});
