// Off-season offer (PAY2-10 D): when a Meet/Prep Pass ends, Pro annual for
// €59 the first year, then the standard annual price.
//
// eligible when ALL hold:
//   - the user has (or had) a Meet or Prep Pass (not refunded/revoked)
//   - now is within 7 days either side of passEnd (the end of their latest
//     pass; stacked passes chain, so that is when Pro actually stops)
//   - no live auto-renewing Pro/Coach subscription on either rail
//   - not Founder Lifetime
//   - the offer hasn't been redeemed before (users/{uid}.offseasonRedeemedAt)
//
// Rails:
//   Stripe  Pro annual + coupon STRIPE_COUPON_OFFSEASON (€20 off once).
//           The server re-checks eligibility when it creates the session;
//           checkout.session.completed marks it redeemed.
//   Apple   com.pocketcoach.app.pro.annual.offseason, whose introductory
//           offer (pay up front, 1 year) carries the first-year price.
//           verify / SUBSCRIBED marks it redeemed.
// The app shows the offer only when eligible; anything missing (no coupon,
// no StoreKit product) falls back to the normal Pro annual.
'use strict';

const { toDate, isActive } = require('./entitlements');

const DAY_MS = 86400000;
const WINDOW_DAYS = 7;
const PASS_SOURCES = new Set(['prep_pass', 'meet_pass']);
const LIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due', 'in_grace']);
const OFFER_ID = 'offseason';

// End of the user's latest pass, or null if they never had one.
function passEndOf(entitlements) {
  let end = null;
  for (const e of entitlements || []) {
    if (!PASS_SOURCES.has(e.source) || e.status === 'revoked') continue;
    const d = toDate(e.expiresAt);
    if (d && (!end || d > end)) end = d;
  }
  return end;
}

// A live store subscription (Pro or Coach) on either rail.
function hasLiveSubscription(entitlements, userDoc, now) {
  const u = userDoc || {};
  if ((u.subSource === 'stripe' || u.subSource === 'apple')
    && (u.userPlan === 'pro' || u.userPlan === 'coach')
    && LIVE_SUB_STATUSES.has(u.subStatus)) return true;
  return (entitlements || []).some(e => (e.source === 'stripe_sub' || e.source === 'apple_sub') && isActive(e, now));
}

function isLifetime(entitlements, userDoc, now) {
  if (userDoc && userDoc.founderLifetime === true) return true;
  return (entitlements || []).some(e => e.source === 'founder_lifetime' && isActive(e, now));
}

// Pure. Returns { eligible, endsAt (ISO|null), passEnd (ISO|null), reason }.
function offseasonEligibility({ entitlements, userDoc, now = new Date() }) {
  const out = (eligible, reason, passEnd) => ({
    eligible,
    endsAt: eligible && passEnd ? new Date(passEnd.getTime() + WINDOW_DAYS * DAY_MS).toISOString() : null,
    passEnd: passEnd ? passEnd.toISOString() : null,
    reason,
  });
  const passEnd = passEndOf(entitlements);
  if (!passEnd) return out(false, 'no_pass', null);
  const diff = now.getTime() - passEnd.getTime();
  if (diff < -WINDOW_DAYS * DAY_MS || diff > WINDOW_DAYS * DAY_MS) return out(false, 'outside_window', passEnd);
  if (userDoc && userDoc.offseasonRedeemedAt) return out(false, 'redeemed', passEnd);
  if (isLifetime(entitlements, userDoc, now)) return out(false, 'lifetime', passEnd);
  if (hasLiveSubscription(entitlements, userDoc, now)) return out(false, 'subscribed', passEnd);
  return out(true, null, passEnd);
}

// Pure: what the Stripe checkout does with an `offer` the app sent.
// `eligible` must come from the server's own eligibility check, never from
// the request. Returns { coupon } (null = no offer asked for) or
// { error: 'offer_invalid' | 'offer_not_eligible' }.
function checkoutOffer({ offer, productKey, couponId, eligible }) {
  if (offer == null || offer === '') return { coupon: null };
  if (offer !== OFFER_ID) return { error: 'offer_invalid' };
  if (productKey !== 'pro-annual' || !couponId || eligible !== true) return { error: 'offer_not_eligible' };
  return { coupon: couponId };
}

function createOffseason({ db, clock = () => new Date(), log = console }) {
  const userRef = uid => db.collection('users').doc(uid);

  async function eligibility(uid, now = clock()) {
    if (!uid) return { eligible: false, endsAt: null, passEnd: null, reason: 'no_account' };
    const [userSnap, entsSnap] = await Promise.all([
      userRef(uid).get(),
      userRef(uid).collection('entitlements').get(),
    ]);
    return offseasonEligibility({
      entitlements: entsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      userDoc: userSnap.exists ? userSnap.data() : {},
      now,
    });
  }

  // Once per account. via: 'stripe' | 'apple'. Never overwrites the first.
  async function markRedeemed(uid, { via, ref = '' } = {}) {
    if (!uid) return false;
    const snap = await userRef(uid).get();
    if (snap.exists && snap.get('offseasonRedeemedAt')) return false;
    await userRef(uid).set({
      offseasonRedeemedAt: clock().toISOString(),
      offseasonRedeemedVia: via || null,
      offseasonRedeemedRef: String(ref || ''),
    }, { merge: true });
    log.log(`[offseason] redeemed by ${uid} via ${via}`);
    return true;
  }

  return { eligibility, markRedeemed };
}

module.exports = {
  createOffseason, offseasonEligibility, checkoutOffer, passEndOf, hasLiveSubscription,
  WINDOW_DAYS, OFFER_ID, PASS_SOURCES,
};
