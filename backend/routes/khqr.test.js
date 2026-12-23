// Payment regression for the axios override on bakong-khqr (see docs/dependency-overrides.md).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { buildKHQR, isValidKHQR } = require('../khqr');

test('bakong-khqr uses the pinned axios line, and we still ship the SDK version we tested', () => {
  const sdkDir = path.dirname(require.resolve('bakong-khqr'));
  const axiosPkg = require(require.resolve('axios/package.json', { paths: [sdkDir] }));
  assert.match(axiosPkg.version, /^0\.36\./);
  assert.strictEqual(require('bakong-khqr/package.json').version, '1.0.20');
});

test('KHQR strings pass the National Bank validator, in USD and KHR, with the booking reference inside', () => {
  const usd = buildKHQR({ amount: 18.4, currency: 'USD', billNumber: 'BK-1001' });
  const khr = buildKHQR({ amount: 75000, currency: 'KHR', billNumber: 'BK-1002' });
  assert.ok(isValidKHQR(usd));
  assert.ok(isValidKHQR(khr));
  assert.ok(usd.includes('18.4') && usd.includes('BK-1001'));
  assert.ok(khr.includes('75000') && khr.includes('BK-1002'));
  assert.ok(!isValidKHQR(usd.slice(0, -4) + '0000')); // a damaged checksum is refused
});
