// Generates tests/parity-fixture.json from the ORIGINAL Express code, so the
// Deno port can be checked for byte-identical email HTML and unsubscribe
// tokens. Run from backend/ (needs its node_modules):
//   cd backend && npx tsx ../supabase/functions/tests/make-parity-fixture.ts
import { writeFileSync } from 'fs';
process.env.SUPABASE_URL ||= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'x';
process.env.SUPABASE_ANON_KEY ||= 'x';
process.env.WEBHOOK_SECRET = 'parity-test-secret';

(async () => {
const { buildBillingReminderEmail } = await import('../../../backend/src/lib/email');
const { unsubscribeToken, daysUntilBilling } = await import('../../../backend/src/lib/reminders');
const { catalogCancelUrl, catalogSignupUrl } = await import('../../../backend/src/lib/serviceCatalog');

const items = [
  { name: 'Netflix', cost_monthly: 15.49, days: 3, renewalLabel: 'Thu, Dec 3', cancel_url: 'https://www.netflix.com/cancelplan' },
  { name: 'Max & <Friends>', cost_monthly: 9.99, days: 1, renewalLabel: 'Tue, Dec 1', cancel_url: null },
];
const nextUp = { serviceName: 'Hulu', signupUrl: 'https://www.hulu.com/welcome', shows: ['The Bear', 'Shōgun "S2"'], active: false };
const cases = [
  { items, nextUp, unsub: 'https://example.test/api/notify/unsubscribe?u=1&t=2' },
  { items: [items[0]], nextUp: null, unsub: 'https://example.test/u' },
  { items: [{ ...items[0], days: 0 }], nextUp: { ...nextUp, active: true }, unsub: 'https://example.test/u' },
];
const fixture = {
  emails: cases.map((c) => ({ input: c, output: buildBillingReminderEmail(c.items as any, c.nextUp as any, c.unsub) })),
  tokens: ['29e763e9-d691-4b02-a289-676eb13bc20d', 'user-2'].map((u) => ({ userId: u, token: unsubscribeToken(u) })),
  days: [1, 2, 15, 28, 29, 30, 31].map((d) => ({ billingDate: d, today: '2026-11-30T12:00:00Z', result: (() => {
    const RealDate = Date; // daysUntilBilling uses new Date(); pin "today"
    (globalThis as any).Date = class extends RealDate { constructor(...a: any[]) { super(...(a.length ? a : ['2026-11-30T12:00:00Z']) as []); } };
    try { return daysUntilBilling(d); } finally { (globalThis as any).Date = RealDate; }
  })() })),
  catalog: ['Netflix', 'Disney+', 'HBO Max', 'Apple TV+', 'Unknown Svc'].map((n) => ({ name: n, cancel: catalogCancelUrl(n), signup: catalogSignupUrl(n) })),
};
writeFileSync(require('path').join(__dirname, 'parity-fixture.json'), JSON.stringify(fixture, null, 2) + '\n');
console.log('wrote parity-fixture.json');
})();
