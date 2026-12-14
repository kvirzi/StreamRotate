// Formats a Stripe subscription item's price for display, from Stripe's own
// data rather than hardcoded strings, so emails always match what was charged.

export interface PriceLike {
  unit_amount: number | null;
  currency: string;
  recurring: { interval: 'day' | 'week' | 'month' | 'year'; interval_count: number } | null;
}

// Currencies Stripe expresses in whole units (no cents).
// https://docs.stripe.com/currencies#zero-decimal
const ZERO_DECIMAL = new Set([
  'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf',
  'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf',
]);

export function formatStripePrice(price: PriceLike | null | undefined, quantity = 1): string {
  if (!price || price.unit_amount == null || !price.currency) return 'amount unavailable';
  const currency = price.currency.toLowerCase();
  const major = (price.unit_amount * quantity) / (ZERO_DECIMAL.has(currency) ? 1 : 100);
  const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(major);
  if (!price.recurring) return amount;
  const { interval, interval_count: n } = price.recurring;
  return n === 1 ? `${amount}/${interval}` : `${amount} every ${n} ${interval}s`;
}

export function planLabel(price: PriceLike | null | undefined): string {
  const r = price?.recurring;
  if (r?.interval === 'year' && r.interval_count === 1) return 'Annual Pro';
  if (r?.interval === 'month' && r.interval_count === 1) return 'Monthly Pro';
  return 'Pro';
}
