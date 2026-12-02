// The one write path for subscription changes from both stores (Stripe on the
// web, Apple on iOS). server.js's applyEntitlement() delegates here.
//
// Writes the subscription fields on users/{uid} (userPlan, subStatus,
// subCurrentPeriodEnd, billingCycle, subSource), mirrors the change into
// users/{uid}/entitlements/{stripe_sub|apple_sub} (src/entitlements.js), syncs
// Client Pro and sets the `tier` custom claim.
//
// Two rails, one source of truth: access is the HIGHEST active entitlement
// across both (entitlements.resolveEffectivePlan). So a change from one store
// never overwrites the user-doc fields while the OTHER store holds a live,
// higher plan: an Apple EXPIRED must not show a paying Stripe subscriber as
// free (and vice versa). The change is still mirrored, so it counts the moment
// the other subscription ends.
'use strict';

const { PLAN_RANK } = require('./entitlements');

// Statuses that no longer give access. billing_retry: Apple billing failed
// with no grace period.
const ENDED_STATUSES = new Set(['canceled', 'incomplete_expired', 'unpaid', 'billing_retry']);

function rankOf(plan, status) {
  if (ENDED_STATUSES.has(status)) return 0;
  return PLAN_RANK[plan] || 0;
}

// True when users/{uid} currently holds a live subscription from the other
// store whose plan outranks the incoming change.
function otherRailOutranks(userDoc, { source, plan, status }, now = new Date()) {
  const u = userDoc || {};
  if (!u.subSource || u.subSource === source) return false;
  if (u.subSource !== 'stripe' && u.subSource !== 'apple') return false;
  const existingRank = rankOf(u.userPlan, u.subStatus);
  if (!existingRank) return false;
  // An Apple subscription carries its expiry; past it, it's over even if the
  // EXPIRED notification hasn't arrived yet.
  if (u.subSource === 'apple' && u.subCurrentPeriodEnd) {
    const end = new Date(u.subCurrentPeriodEnd);
    if (!isNaN(end.getTime()) && end <= now) return false;
  }
  return existingRank > rankOf(plan, status);
}

function createApplyEntitlement({
  enabled, db, auth, entitlements, resolveUid, syncRoster = async () => {}, clock = () => new Date(), log = console,
}) {
  return async function applyEntitlement({
    username, uid, plan, status, periodEnd = null, billingCycle = null, source,
    sourceCustomerId = null, revoked = false, extraFields = null,
  }) {
    if (!enabled) return false;
    let resolvedUid = uid || null;
    try {
      if (!resolvedUid && username) resolvedUid = await resolveUid(username);
      if (!resolvedUid) {
        log.warn(`[applyEntitlement] No Firestore uid for ${username ? `username "${username}"` : `uid "${uid}"`} — cannot apply entitlement.`);
        return false;
      }

      const ref = db.collection('users').doc(resolvedUid);
      const snap = await ref.get();
      const userDoc = snap.exists ? snap.data() : {};
      const keepOther = otherRailOutranks(userDoc, { source, plan, status }, clock());

      // Store-specific ids are always recorded; the plan fields only when this
      // rail is the one that decides them.
      const fields = {};
      if (source === 'stripe' && sourceCustomerId) fields.stripeCustomerId = sourceCustomerId;
      if (source === 'apple' && sourceCustomerId) fields.appleOriginalTransactionId = sourceCustomerId;
      if (!keepOther) {
        Object.assign(fields, {
          userPlan: plan,
          subStatus: status,
          subCurrentPeriodEnd: periodEnd,
          billingCycle,
          subSource: source, // 'stripe' | 'apple'
        });
      } else {
        log.log(`[applyEntitlement] ${source} ${plan}/${status} for ${resolvedUid} recorded; live ${userDoc.subSource} ${userDoc.userPlan} kept.`);
      }
      // e.g. stripeSubscriptionId, stripeTrialUsedAt, appleEnvironment.
      if (extraFields) Object.assign(fields, extraFields);
      await ref.set(fields, { merge: true });

      // The user-doc fields stay the source of truth for subscriptions, so a
      // failed mirror is logged, not fatal.
      try {
        await entitlements.mirrorSubscription(resolvedUid, { plan, status, rail: source, ref: sourceCustomerId || '', revoked });
      } catch (err) {
        log.error('[applyEntitlement] entitlement mirror failed:', err.message);
      }
      if (keepOther) return true;

      // A coach's plan starting or ending changes their clients' Client Pro.
      Promise.resolve(syncRoster(resolvedUid))
        .catch(err => log.error('[applyEntitlement] Client Pro roster sync failed:', err.message));

      const { customClaims = {} } = await auth.getUser(resolvedUid);
      await auth.setCustomUserClaims(resolvedUid, { ...customClaims, tier: plan });
      return true;
    } catch (err) {
      log.error('[applyEntitlement] Failed:', err.message);
      return false;
    }
  };
}

module.exports = { createApplyEntitlement, otherRailOutranks, ENDED_STATUSES };
