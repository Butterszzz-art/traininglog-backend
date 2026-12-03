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
const { createGrants, passWindow } = require('./grants');

const LIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due']);

// Pass windows, lifetime and caps live in src/grants.js, shared with Apple.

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

function createStripePurchases({ db, clock = () => new Date(), log = console, grants = null }) {
  const users = () => db.collection('users');
  const g = grants || createGrants({ db, clock, log });

  // Live holders of a capped product, counted from the user docs. Kept as the
  // fallback for offers sold before offerCounters existed.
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

  // Sold out on either count: the shared counter (both rails) or the live
  // holders on the user docs.
  async function isSoldOut(productKey) {
    const cap = PRODUCTS[productKey] && PRODUCTS[productKey].cap;
    if (!cap) return false;
    try {
      if (await g.counterSoldOut(productKey)) return true;
    } catch (err) {
      log.warn(`[Stripe] offer counter for ${productKey} unreadable:`, err.message);
    }
    return (await countHolders(productKey)) >= cap;
  }

  // Counts a capped purchase on the shared counter. Never fails the grant.
  async function claimSlot(productKey, purchaseKey) {
    try {
      return await g.claimSlot(productKey, purchaseKey);
    } catch (err) {
      log.warn(`[Stripe] could not count ${productKey} purchase ${purchaseKey}:`, err.message);
      return null;
    }
  }

  // Grants a paid one-off product. Idempotent per checkout session.
  async function grantOneOff({ uid, productKey, sessionId }) {
    const product = PRODUCTS[productKey];
    if (!product || product.mode !== 'payment') throw new Error(`Not a one-off product: ${productKey}`);
    if (product.source === 'founder_lifetime') {
      const out = await g.grantLifetime(uid, { rail: 'stripe', ref: sessionId });
      await claimSlot('lifetime', `stripe_${sessionId}`);
      return out;
    }
    const out = await g.grantPass(uid, {
      source: product.source, weeks: product.weeks, id: `pass_${sessionId}`, rail: 'stripe', ref: sessionId,
    });
    const { accessUntil, ...rest } = out;
    return rest;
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

  return { countHolders, isSoldOut, claimSlot, grantOneOff, claimEvent, releaseEvent };
}

module.exports = { createStripePurchases, checkoutSessionParams, passWindow, LIVE_SUB_STATUSES };
