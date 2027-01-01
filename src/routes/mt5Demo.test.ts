import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HEARTBEAT_TTL_MS,
  checkRateLimit,
  generateBridgeToken,
  hashBridgeToken,
  isFeedFresh,
  safeEqualTokenHash,
  validateMt5Candles,
  validateMt5Positions,
  validateMt5Symbols,
} from './mt5Demo.ts';

test('generateBridgeToken and hashBridgeToken support constant-time verification', () => {
  const token = generateBridgeToken();
  assert.ok(token.startsWith('apex_mt5_demo_'));
  assert.equal(token.length, 'apex_mt5_demo_'.length + 48);

  const hash = hashBridgeToken(token);
  const wrongHash = hashBridgeToken(`${token}x`);
  assert.equal(safeEqualTokenHash(hash, hash), true);
  assert.equal(safeEqualTokenHash(hash, wrongHash), false);
  assert.equal(safeEqualTokenHash(hash, 'not-hex'), false);
});

test('validateMt5Candles rejects null/string coercion, negative values, and sorts/deduplicates by time', () => {
  const input = {
    M5: [
      { time: null, open: null, high: null, low: null, close: null, volume: null },
      { time: '100', open: '2000', high: '2010', low: '1990', close: '2005', volume: '10' },
      { time: 200, open: 2000, high: 1995, low: 1990, close: 2005, volume: 10 }, // invalid high
      { time: 200, open: -1, high: 2010, low: -2, close: 2005, volume: 10 }, // negative
      { time: 300, open: 2010, high: 2020, low: 2005, close: 2015, volume: 5 },
      { time: 100, open: 2000, high: 2008, low: 1998, close: 2004, volume: 12 },
      { time: 100, open: 2000, high: 2012, low: 1998, close: 2011, volume: 18 }, // duplicate time, latest wins
    ],
    H1: [],
  };

  const out = validateMt5Candles(input);
  assert.equal(out.M5.length, 2);
  assert.equal(out.M5[0].time, 100);
  assert.equal(out.M5[0].close, 2011);
  assert.equal(out.M5[0].volume, 18);
  assert.equal(out.M5[1].time, 300);
  assert.equal(out.H1.length, 0);
  assert.equal(out.M1.length, 0);
});

test('validateMt5Symbols validates keys, numeric ranges, and bid<=ask', () => {
  const out = validateMt5Symbols(
    {
      'XAU/USD': { bid: 2650.1, ask: 2650.4, spreadPoints: 30 },
      BAD_ASK: { bid: 2651, ask: 2650, spreadPoints: 10 },
      'invalid symbol!': { bid: 1, ask: 2, spreadPoints: 1 },
      'EUR/USD': { bid: '1.1', ask: '1.2', spreadPoints: 1 },
    },
    123456
  );

  assert.deepEqual(Object.keys(out), ['XAU/USD']);
  assert.equal(out['XAU/USD'].bid, 2650.1);
  assert.equal(out['XAU/USD'].timestamp, 123456);
});

test('validateMt5Positions filters invalid rows and keeps only allowlisted fields', () => {
  const out = validateMt5Positions([
    {
      id: 'pos-1',
      symbol: 'XAU/USD',
      side: 'LONG',
      lots: 0.1,
      entryPrice: 2650,
      stopLoss: 2640,
      takeProfit: 2670,
      openTime: 1000,
      injectedSecret: 'should-be-stripped',
    },
    { id: 'bad', symbol: 'XAU/USD', side: 'INVALID', lots: 1, entryPrice: 100 },
  ]);

  assert.equal(out.length, 1);
  assert.equal('injectedSecret' in out[0], false);
  assert.equal(out[0].symbol, 'XAU/USD');
});

test('checkRateLimit enforces max requests per window and resets after expiry', () => {
  const buckets = new Map();
  assert.equal(checkRateLimit(buckets, 'k1', 2, 10_000, 1000).allowed, true);
  assert.equal(checkRateLimit(buckets, 'k1', 2, 10_000, 2000).allowed, true);
  const blocked = checkRateLimit(buckets, 'k1', 2, 10_000, 3000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
  assert.equal(checkRateLimit(buckets, 'k1', 2, 10_000, 11_001).allowed, true);
});

test('isFeedFresh enforces HEARTBEAT_TTL_MS staleness boundary', () => {
  const now = 100_000;
  assert.equal(isFeedFresh(null, now), false);
  assert.equal(isFeedFresh(now - HEARTBEAT_TTL_MS, now), true);
  assert.equal(isFeedFresh(now - HEARTBEAT_TTL_MS - 1, now), false);
});
