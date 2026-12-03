// Stripe one-off purchases (Prep Pass, Meet Pass, Founder Lifetime), sold-out
// caps (Founding Coach, Lifetime), webhook idempotency and checkout-session
// parameters. Subscriptions themselves still go through applyEntitlement().
//
// Passes and Lifetime are entitlement docs (src/entitlements.js), so they
// count toward the same "highest active entitlement" as both subscription
// rails: users/{uid}/entitlements/pass_<checkoutSessionId> and
// users/{uid}/entitlements/founder_lifetime.
'use strict';

const { PRODUCTS } = require('./config/stripe');
const { toDate } = require('./entitlements');

const DAY_MS = 86400000;
const LIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due']);
const PASS_SOURCES = new Set(['prep_pass', 'meet_pass']);

// A new pass starts now, or when the user's latest pass ends, so buying a
// second pass extends access instead of overlapping it.
function passWindow(entitlements, weeks, now = new Date()) {
  let start = now;
  for (const e of entitlements || []) {
    if (!PASS_SOURCES.has(e.source) || e.status !== 'active') continue;
    const end = toDate(e.expiresAt);
    if (end && end > start) start = end;
  }
  return { startsAt: start, expiresAt: new Date(start.getTime() + weeks * 7 * DAY_MS) };
}

// Stripe Checkout Session parameters for one product.
// coupon + offer: a server-checked discount (the off-season offer puts
// STRIPE_COUPON_OFFSEASON on Pro annual); `offer` is recorded in metadata so
// the webhook can mark it redeemed.
function checkoutSessionParams({
  cfg, productKey, priceId, username, uid, customerId = null, trialDays = 0, termsVersion = null, nowIso = new Date().toISOString(),
  coupon = null, offer = null,
}) {
  const product = PRODUCTS[productKey];
  const meta = {
    username, uid: uid || '', plan: product.plan, billing: product.billing || '',
    product: productKey, productType: product.mode === 'payment' ? 'one_off' : 'subscription',
    ...(offer ? { offer } : {}),
  };
  const params = {
    mode: product.mode,
    payment_method_types: ['card'],
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${cfg.appUrl}/payment-success.html?plan=${encodeURIComponent(product.plan)}&product=${encodeURIComponent(productKey)}`,
    cancel_url: `${cfg.appUrl}/#pricing`,
    // EU VAT evidence + VAT ids for coaches.
    billing_address_collection: 'required',
    tax_id_collection: { enabled: true },
    automatic_tax: { enabled: cfg.automaticTax === true },
    metadata: meta,
  };
  if (coupon) params.discounts = [{ coupon }];
  if (customerId) {
    params.customer = customerId;
    // Required by Stripe when collecting tax ids / address for a saved customer.
    params.customer_update = { name: 'auto', address: 'auto' };
  }
  if (product.mode === 'subscription') {
    params.subscription_data = {
      ...(trialDays > 0 ? { trial_period_days: trialDays } : {}),
      metadata: { ...meta, withdrawalWaiverAcceptedAt: nowIso, ...(termsVersion ? { termsVersion } : {}) },
    };
  } else {
    // A receipt/invoice for one-off purchases (VAT records).
    params.invoice_creation = { enabled: true };
    if (!customerId) params.customer_creation = 'always';
    params.payment_intent_data = {
      metadata: { ...meta, withdrawalWaiverAcceptedAt: nowIso, ...(termsVersion ? { termsVersion } : {}) },
    };
  }
  return params;
}

function createStripePurchases({ db, clock = () => new Date(), log = console }) {
  const users = () => db.collection('users');
  const ents = uid => users().doc(uid).collection('entitlements');

  // Live holders of a capped product.
  async function countHolders(productKey) {
    if (productKey === 'founding-coach') {
      const snap = await users().where('stripeProduct', '==', 'founding-coach').get();
      return snap.docs.filter(d => LIVE_SUB_STATUSES.has((d.data() || {}).subStatus)).length;
    }
    if (productKey === 'lifetime') {
      const snap = await users().where('founderLifetime', '==', true).get();
      return snap.docs.length;
    }
    return 0;
  }

  async function isSoldOut(productKey) {
    const cap = PRODUCTS[productKey] && PRODUCTS[productKey].cap;
    if (!cap) return false;
    return (await countHolders(productKey)) >= cap;
  }

  // Grants a paid one-off product. Idempotent per checkout session.
  async function grantOneOff({ uid, productKey, sessionId }) {
    const product = PRODUCTS[productKey];
    if (!product || product.mode !== 'payment') throw new Error(`Not a one-off product: ${productKey}`);
    const now = clock();
    if (product.source === 'founder_lifetime') {
      await ents(uid).doc('founder_lifetime').set({
        plan: product.plan, source: 'founder_lifetime', startsAt: now, expiresAt: null,
        status: 'active', ref: String(sessionId || ''), createdAt: now,
      }, { merge: true });
      await users().doc(uid).set({ founderLifetime: true }, { merge: true });
      return { granted: 'founder_lifetime' };
    }
    const id = `pass_${sessionId}`;
    const existing = await ents(uid).doc(id).get();
    if (existing.exists) return { granted: product.source, duplicate: true };
    const all = (await ents(uid).get()).docs.map(d => ({ id: d.id, ...d.data() }));
    const { startsAt, expiresAt } = passWindow(all, product.weeks, now);
    await ents(uid).doc(id).set({
      plan: product.plan, source: product.source, startsAt, expiresAt,
      status: 'active', ref: String(sessionId || ''), createdAt: now,
    });
    log.log(`[Stripe] ${product.source} for ${uid}: ${startsAt.toISOString()} → ${expiresAt.toISOString()}`);
    return { granted: product.source, startsAt, expiresAt };
  }

  // Webhook idempotency: true the first time an event id is seen.
  async function claimEvent(event) {
    const ref = db.collection('stripeEvents').doc(String(event.id));
    try {
      await ref.create({ type: event.type, receivedAt: clock().toISOString() });
      return true;
    } catch (err) {
      if (err && (err.code === 6 || err.code === 'already-exists' || /already exists/i.test(err.message || ''))) return false;
      throw err;
    }
  }

  // A failed event is released so Stripe's retry processes it again.
  function releaseEvent(event) {
    return db.collection('stripeEvents').doc(String(event.id)).delete()
      .catch(err => log.warn('[Stripe] could not release event', event.id, err.message));
  }

  return { countHolders, isSoldOut, grantOneOff, claimEvent, releaseEvent };
}

module.exports = { createStripePurchases, checkoutSessionParams, passWindow, LIVE_SUB_STATUSES };
