import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatStripePrice, planLabel, PriceLike } from '../src/lib/priceFormat';

const monthly: PriceLike = { unit_amount: 299, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } };
const annual: PriceLike = { unit_amount: 1999, currency: 'usd', recurring: { interval: 'year', interval_count: 1 } };

test('formats the real StreamRotate prices from Stripe price data', () => {
  assert.equal(formatStripePrice(monthly), '$2.99/month');
  assert.equal(formatStripePrice(annual), '$19.99/year');
  assert.equal(planLabel(monthly), 'Monthly Pro');
  assert.equal(planLabel(annual), 'Annual Pro');
});

test('other currencies, zero-decimal currencies, quantity and intervals', () => {
  assert.equal(formatStripePrice({ ...monthly, currency: 'eur' }), '€2.99/month');
  assert.equal(formatStripePrice({ unit_amount: 500, currency: 'jpy', recurring: { interval: 'month', interval_count: 1 } }), '¥500/month');
  assert.equal(formatStripePrice(monthly, 2), '$5.98/month');
  assert.equal(formatStripePrice({ ...monthly, recurring: { interval: 'month', interval_count: 3 } }), '$2.99 every 3 months');
  assert.equal(formatStripePrice({ ...monthly, recurring: null }), '$2.99');
  assert.equal(planLabel({ ...monthly, recurring: { interval: 'month', interval_count: 3 } }), 'Pro');
});

test('missing data never throws', () => {
  assert.equal(formatStripePrice(undefined), 'amount unavailable');
  assert.equal(formatStripePrice({ ...monthly, unit_amount: null }), 'amount unavailable');
  assert.equal(planLabel(undefined), 'Pro');
});
