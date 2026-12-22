const test = require('node:test');
const assert = require('node:assert');
const { shopDay, endOfShopDay } = require('./shopTime');

test('shopDay is the Phnom Penh calendar day', () => {
  assert.strictEqual(shopDay(new Date('2026-12-22T00:00:00Z')), '2026-12-22'); // 07:00 there
  assert.strictEqual(shopDay(new Date('2026-12-22T16:59:59Z')), '2026-12-22'); // 23:59:59 there
  assert.strictEqual(shopDay(new Date('2026-12-22T17:00:00Z')), '2026-12-23'); // midnight there
  assert.strictEqual(shopDay(new Date('2026-12-31T20:00:00Z')), '2027-01-01'); // year change
});

test('endOfShopDay is the next local midnight, as a UTC instant', () => {
  assert.strictEqual(endOfShopDay(new Date('2026-12-22T03:00:00Z')), '2026-12-22T17:00:00.000Z');
  assert.strictEqual(endOfShopDay(new Date('2026-12-22T17:00:00Z')), '2026-12-23T17:00:00.000Z');
  assert.strictEqual(endOfShopDay(new Date('2026-02-28T16:59:59Z')), '2026-02-28T17:00:00.000Z');
});

test('the instant it returns is the first moment of the next shop day', () => {
  const end = new Date(endOfShopDay(new Date('2026-12-22T03:00:00Z')));
  assert.strictEqual(shopDay(new Date(end.getTime() - 1)), '2026-12-22');
  assert.strictEqual(shopDay(end), '2026-12-23');
});
