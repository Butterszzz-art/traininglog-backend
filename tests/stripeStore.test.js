// STORE-2: Stripe live mode — env config, checkout params, passes, caps,
// webhook idempotency, and the webhook's signature check on the real app.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadStripeConfig, describeStripeConfig, productKeyFor } = require('../src/config/stripe');
const { checkoutSessionParams, passWindow, createStripePurchases } = require('../src/stripePurchases');

const NOW = new Date('2026-12-01T00:00:00Z');
const DAY = 86400000;
const silent = { log() {}, warn() {}, error() {} };

function fakeDb() {
  const cols = {};
  const col = name => (cols[name] = cols[name] || {});
  function doc(name, id) {
    return {
      async get() { const d = col(name)[id]; return { exists: !!d, data: () => d && { ...d }, get: f => d?.[f] }; },
      async set(data, opts) { col(name)[id] = opts?.merge ? { ...(col(name)[id] || {}), ...data } : { ...data }; },
      async create(data) { if (col(name)[id]) { const e = new Error('already exists'); e.code = 6; throw e; } col(name)[id] = { ...data }; },
      async delete() { delete col(name)[id]; },
      collection: sub => collection(`${name}/${id}/${sub}`),
    };
  }
  function collection(name) {
    const all = () => Object.entries(col(name)).map(([id, d]) => ({ id, data: () => ({ ...d }) }));
    return {
      doc: id => doc(name, id),
      async get() { return { docs: all() }; },
      where: (f, _op, v) => ({ async get() { return { docs: all().filter(d => d.data()[f] === v) }; } }),
    };
  }
  return { collection, col };
}

test('config: boots with no Stripe env — disabled, one warning', () => {
  const cfg = loadStripeConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.appUrl, 'https://pocketcoachcoms.org');
  assert.match(describeStripeConfig(cfg), /OFF/);
  assert.equal(Object.values(cfg.prices).every(p => p === null), true);
});

test('config: test vs live, new names win, old names still work, missing price → unavailable', () => {
  const cfg = loadStripeConfig({
    STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_PRICE_PRO_MONTHLY: 'price_new', STRIPE_PRO_MONTHLY_PRICE_ID: 'price_old',
    STRIPE_COACH_ANNUAL_PRICE_ID: 'price_coach_old', PUBLIC_APP_URL: 'https://example.org/', STRIPE_AUTOMATIC_TAX: 'true',
  });
  assert.equal(cfg.mode, 'live');
  assert.equal(cfg.prices['pro-monthly'], 'price_new');
  assert.equal(cfg.prices['coach-annual'], 'price_coach_old');
  assert.equal(cfg.prices['prep-pass'], null);
  assert.equal(cfg.appUrl, 'https://example.org');
  assert.equal(cfg.automaticTax, true);
  assert.equal(loadStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_x' }).mode, 'test');
  assert.match(describeStripeConfig(cfg), /LIVE mode.*STRIPE_WEBHOOK_SECRET missing/);
});

test('productKeyFor', () => {
  assert.equal(productKeyFor({ plan: 'pro', billing: 'annual' }), 'pro-annual');
  assert.equal(productKeyFor({ plan: 'coach' }), 'coach-monthly');
  assert.equal(productKeyFor({ product: 'prep-pass' }), 'prep-pass');
  assert.equal(productKeyFor({ product: 'nope', plan: 'pro' }), null);
  assert.equal(productKeyFor({ plan: 'gold', billing: 'monthly' }), null);
});

test('checkout params: subscription — EU billing address, VAT ids, tax flag, metadata on session and subscription', () => {
  const cfg = loadStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_x' });
  const p = checkoutSessionParams({ cfg, productKey: 'coach-annual', priceId: 'price_c', username: 'ann', uid: 'u1', trialDays: 7, nowIso: 'T' });
  assert.equal(p.mode, 'subscription');
  assert.equal(p.billing_address_collection, 'required');
  assert.deepEqual(p.tax_id_collection, { enabled: true });
  assert.deepEqual(p.automatic_tax, { enabled: false });
  assert.equal(p.success_url, 'https://pocketcoachcoms.org/payment-success.html?plan=coach&product=coach-annual');
  assert.equal(p.cancel_url, 'https://pocketcoachcoms.org/#pricing');
  assert.equal(p.metadata.uid, 'u1');
  assert.equal(p.metadata.productType, 'subscription');
  assert.equal(p.subscription_data.metadata.plan, 'coach');
  assert.equal(p.subscription_data.metadata.billing, 'annual');
  assert.equal(p.subscription_data.trial_period_days, 7);
  assert.equal(p.customer, undefined);
});

test('checkout params: one-off pass — payment mode, invoice, customer_update for saved customers', () => {
  const cfg = loadStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_AUTOMATIC_TAX: 'true' });
  const p = checkoutSessionParams({ cfg, productKey: 'prep-pass', priceId: 'price_p', username: 'ann', uid: 'u1', customerId: 'cus_1' });
  assert.equal(p.mode, 'payment');
  assert.equal(p.subscription_data, undefined);
  assert.deepEqual(p.invoice_creation, { enabled: true });
  assert.deepEqual(p.automatic_tax, { enabled: true });
  assert.equal(p.customer, 'cus_1');
  assert.deepEqual(p.customer_update, { name: 'auto', address: 'auto' });
  assert.equal(p.metadata.productType, 'one_off');
  assert.equal(p.metadata.product, 'prep-pass');
});

test('passWindow: starts now, or extends the latest active pass', () => {
  assert.deepEqual(passWindow([], 8, NOW), { startsAt: NOW, expiresAt: new Date(NOW.getTime() + 56 * DAY) });
  const existing = [
    { source: 'prep_pass', status: 'active', expiresAt: new Date(NOW.getTime() + 10 * DAY) },
    { source: 'meet_pass', status: 'expired', expiresAt: new Date(NOW.getTime() + 99 * DAY) },
    { source: 'stripe_sub', status: 'active', expiresAt: null },
  ];
  const w = passWindow(existing, 16, NOW);
  assert.equal(w.startsAt.getTime(), NOW.getTime() + 10 * DAY);
  assert.equal(w.expiresAt.getTime(), NOW.getTime() + (10 + 112) * DAY);
});

test('grantOneOff: Prep Pass 16 weeks, second pass stacks, same session is a no-op; Lifetime sets the flag', async () => {
  const db = fakeDb();
  const sp = createStripePurchases({ db, clock: () => NOW, log: silent });
  await sp.grantOneOff({ uid: 'u1', productKey: 'prep-pass', sessionId: 'cs_1' });
  const ents = () => db.col('users/u1/entitlements');
  assert.equal(ents().pass_cs_1.expiresAt.getTime(), NOW.getTime() + 112 * DAY);
  await sp.grantOneOff({ uid: 'u1', productKey: 'meet-pass', sessionId: 'cs_2' });
  assert.equal(ents().pass_cs_2.startsAt.getTime(), NOW.getTime() + 112 * DAY);
  assert.equal(ents().pass_cs_2.expiresAt.getTime(), NOW.getTime() + 168 * DAY);
  const again = await sp.grantOneOff({ uid: 'u1', productKey: 'prep-pass', sessionId: 'cs_1' });
  assert.equal(again.duplicate, true);
  assert.equal(Object.keys(ents()).length, 2);
  await sp.grantOneOff({ uid: 'u1', productKey: 'lifetime', sessionId: 'cs_3' });
  assert.equal(ents().founder_lifetime.expiresAt, null);
  assert.equal(db.col('users').u1.founderLifetime, true);
  await assert.rejects(() => sp.grantOneOff({ uid: 'u1', productKey: 'pro-monthly', sessionId: 'x' }), /Not a one-off/);
});

test('caps: Founding Coach sold out at 50 live subs; Lifetime at 100', async () => {
  const db = fakeDb();
  for (let i = 0; i < 50; i++) db.col('users')['c' + i] = { stripeProduct: 'founding-coach', subStatus: i < 49 ? 'active' : 'canceled' };
  const sp = createStripePurchases({ db, clock: () => NOW, log: silent });
  assert.equal(await sp.countHolders('founding-coach'), 49);
  assert.equal(await sp.isSoldOut('founding-coach'), false);
  db.col('users').c49.subStatus = 'trialing';
  assert.equal(await sp.isSoldOut('founding-coach'), true);
  for (let i = 0; i < 100; i++) db.col('users')['l' + i] = { founderLifetime: true };
  assert.equal(await sp.isSoldOut('lifetime'), true);
  assert.equal(await sp.isSoldOut('pro-monthly'), false);
});

test('webhook idempotency: an event is processed once; a released event can be retried', async () => {
  const db = fakeDb();
  const sp = createStripePurchases({ db, clock: () => NOW, log: silent });
  const ev = { id: 'evt_1', type: 'invoice.paid' };
  assert.equal(await sp.claimEvent(ev), true);
  assert.equal(await sp.claimEvent(ev), false);
  await sp.releaseEvent(ev);
  assert.equal(await sp.claimEvent(ev), true);
});

test('webhook on the real app: bad signature → 400', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_dummy';
  const origLog = console.log; const origWarn = console.warn; const origErr = console.error;
  console.log = console.warn = console.error = () => {};
  let app;
  try { app = require('../server'); } finally { console.log = origLog; console.warn = origWarn; console.error = origErr; }
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/stripe/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=bad' },
      body: JSON.stringify({ id: 'evt_x', type: 'invoice.paid' }),
    });
    assert.equal(res.status, 400);
    const cfg = await (await fetch(`http://127.0.0.1:${server.address().port}/api/payments/config`)).json();
    assert.equal(cfg.stripe.enabled, true);
    assert.equal(cfg.stripe.mode, 'test');
    assert.equal(typeof cfg.stripe.products.pro.monthly.available, 'boolean');
    assert.equal(cfg.stripe.products.lifetime.soldOut === true || cfg.stripe.products.lifetime.soldOut === false, true);
    assert.equal(typeof cfg.apple.enabled, 'boolean');
    assert.equal(JSON.stringify(cfg).includes('sk_test'), false);
  } finally {
    server.close();
  }
});
