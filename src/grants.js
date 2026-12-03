// One-off and capped grants shared by BOTH payment rails (STORE-6), so web
// (Stripe) and iOS (Apple) can't drift apart:
//
//   Passes (Meet 8 weeks, Prep 16 weeks of Pro)
//     users/{uid}/entitlements/{id}  source 'meet_pass' | 'prep_pass'
//       Stripe id: pass_<checkoutSessionId>   Apple id: pass_apple_<transactionId>
//     A new pass starts now, or when the user's latest pass ends, so buying
//     another adds time instead of overlapping. The same purchase granted
//     twice (restore, retry, webhook + verify) adds time once: the doc id is
//     the purchase.
//     Refunding a pass recomputes the chain from the passes that remain, in
//     purchase order, so the other passes keep their weeks.
//   Founder Lifetime (Pro forever)
//     users/{uid}/entitlements/founder_lifetime + users/{uid}.founderLifetime
//   Caps (Founder Lifetime 100, Founding Coach 50)
//     offerCounters/{offerId} { count, cap, soldOut }, one counter per offer
//     for both rails. claimSlot() counts a purchase the first time it is
//     seen (offerCounters/{offerId}/claims/{purchaseKey}). Past the cap the
//     purchase is still granted (the user has paid); the offer is marked
//     sold out and a warning logged.
'use strict';

const { toDate } = require('./entitlements');

const DAY_MS = 86400000;
const WEEK_MS = 7 * DAY_MS;
const PASS_SOURCES = new Set(['prep_pass', 'meet_pass']);
const CAPS = { lifetime: 100, 'founding-coach': 50 };

// Pure: when a new pass of `weeks` starts and ends, after the user's passes.
function passWindow(entitlements, weeks, now = new Date()) {
  let start = now;
  for (const e of entitlements || []) {
    if (!PASS_SOURCES.has(e.source) || e.status !== 'active') continue;
    const end = toDate(e.expiresAt);
    if (end && end > start) start = end;
  }
  return { startsAt: start, expiresAt: new Date(start.getTime() + weeks * WEEK_MS) };
}

function passWeeksOf(e) {
  if (Number(e.weeks) > 0) return Number(e.weeks);
  const s = toDate(e.startsAt), x = toDate(e.expiresAt);
  return s && x ? Math.round((x - s) / WEEK_MS) : 0;
}

// Pure: lays the remaining (not revoked) passes end to end again, in purchase
// order. Each starts at max(its purchase time, the previous pass's end).
// Returns [{ id, startsAt, expiresAt }] for every pass that should change.
function relayPasses(entitlements) {
  const passes = (entitlements || [])
    .filter(e => PASS_SOURCES.has(e.source) && e.status !== 'revoked')
    .sort((a, b) => (toDate(a.purchasedAt || a.createdAt) || 0) - (toDate(b.purchasedAt || b.createdAt) || 0));
  const changes = [];
  let prevEnd = null;
  for (const p of passes) {
    const bought = toDate(p.purchasedAt || p.createdAt) || toDate(p.startsAt);
    const start = prevEnd && prevEnd > bought ? prevEnd : bought;
    const end = new Date(start.getTime() + passWeeksOf(p) * WEEK_MS);
    const s0 = toDate(p.startsAt), e0 = toDate(p.expiresAt);
    if (!s0 || !e0 || s0.getTime() !== start.getTime() || e0.getTime() !== end.getTime()) {
      changes.push({ id: p.id, startsAt: start, expiresAt: end });
    }
    prevEnd = end;
  }
  return changes;
}

function createGrants({ db, clock = () => new Date(), log = console }) {
  const users = () => db.collection('users');
  const ents = uid => users().doc(uid).collection('entitlements');
  const counterRef = offerId => db.collection('offerCounters').doc(offerId);
  const listEnts = async uid => (await ents(uid).get()).docs.map(d => ({ id: d.id, ...d.data() }));

  // Grants one pass. Idempotent per entitlement id. Returns
  // { granted, duplicate?, startsAt, expiresAt, accessUntil }.
  async function grantPass(uid, { source, weeks, id, rail, ref = '', transactionId = null, purchasedAt = null }) {
    if (!PASS_SOURCES.has(source) || !(weeks > 0)) throw new Error(`Not a pass: ${source}`);
    const now = clock();
    const existing = await ents(uid).doc(id).get();
    if (existing.exists) {
      const d = existing.data();
      return { granted: source, duplicate: true, startsAt: toDate(d.startsAt), expiresAt: toDate(d.expiresAt), accessUntil: await accessUntil(uid) };
    }
    // A late grant (a restore of an old purchase) starts at its purchase
    // date, so it never turns into fresh weeks.
    const base = purchasedAt && purchasedAt < now ? purchasedAt : now;
    const all = await listEnts(uid);
    const { startsAt, expiresAt } = passWindow(all, weeks, base);
    await ents(uid).doc(id).set({
      plan: 'pro', source, startsAt, expiresAt, weeks, status: 'active',
      ref: String(ref || ''), rail, transactionId: transactionId ? String(transactionId) : null,
      purchasedAt: purchasedAt || now, createdAt: now,
    });
    log.log(`[grants] ${source} (${rail}) for ${uid}: ${startsAt.toISOString()} → ${expiresAt.toISOString()}`);
    return { granted: source, startsAt, expiresAt, accessUntil: await accessUntil(uid) };
  }

  // End of the user's pass time (null when they have none running).
  async function accessUntil(uid) {
    let end = null;
    for (const e of await listEnts(uid)) {
      if (!PASS_SOURCES.has(e.source) || e.status !== 'active') continue;
      const x = toDate(e.expiresAt);
      if (x && (!end || x > end)) end = x;
    }
    return end;
  }

  // Refund/revoke of one pass: it's revoked, the rest are laid out again.
  async function revokePass(uid, id, reason = 'refunded') {
    const snap = await ents(uid).doc(id).get();
    if (!snap.exists) return { revoked: false };
    const now = clock();
    await ents(uid).doc(id).set({ status: 'revoked', revokedAt: now, revokedReason: reason }, { merge: true });
    const changes = relayPasses(await listEnts(uid));
    for (const c of changes) {
      await ents(uid).doc(c.id).set({ startsAt: c.startsAt, expiresAt: c.expiresAt }, { merge: true });
    }
    log.log(`[grants] pass ${id} for ${uid} revoked (${reason}); ${changes.length} pass(es) moved`);
    return { revoked: true, accessUntil: await accessUntil(uid) };
  }

  async function grantLifetime(uid, { rail, ref = '', transactionId = null }) {
    const now = clock();
    const existing = await ents(uid).doc('founder_lifetime').get();
    if (existing.exists && existing.data().status === 'active') return { granted: 'founder_lifetime', duplicate: true };
    await ents(uid).doc('founder_lifetime').set({
      plan: 'pro', source: 'founder_lifetime', startsAt: now, expiresAt: null, status: 'active',
      ref: String(ref || ''), rail, transactionId: transactionId ? String(transactionId) : null,
      createdAt: existing.exists && existing.data().createdAt ? existing.data().createdAt : now,
      revokedAt: null, revokedReason: null,
    }, { merge: true });
    await users().doc(uid).set({ founderLifetime: true, founderLifetimeRail: rail }, { merge: true });
    return { granted: 'founder_lifetime' };
  }

  async function revokeLifetime(uid, reason = 'refunded') {
    const now = clock();
    await ents(uid).doc('founder_lifetime').set({ status: 'revoked', revokedAt: now, revokedReason: reason }, { merge: true });
    await users().doc(uid).set({ founderLifetime: false }, { merge: true });
    log.log(`[grants] lifetime for ${uid} revoked (${reason})`);
    return { revoked: true };
  }

  // Counts a capped purchase once (purchaseKey: 'apple_<originalTransactionId>'
  // or 'stripe_<id>'). Returns { counted, count, cap, soldOut }.
  async function claimSlot(offerId, purchaseKey) {
    const cap = CAPS[offerId];
    if (!cap) return { counted: false, count: 0, cap: null, soldOut: false };
    const ref = counterRef(offerId);
    const claimRef = ref.collection('claims').doc(String(purchaseKey));
    const step = async (get, set) => {
      const [c, claim] = await Promise.all([get(ref), get(claimRef)]);
      const count = c.exists ? Number(c.data().count) || 0 : 0;
      if (claim.exists) return { counted: false, count, cap, soldOut: count >= cap };
      const next = count + 1;
      set(claimRef, { at: clock().toISOString() });
      set(ref, { count: next, cap, soldOut: next >= cap, updatedAt: clock().toISOString() });
      return { counted: true, count: next, cap, soldOut: next >= cap };
    };
    const result = typeof db.runTransaction === 'function'
      ? await db.runTransaction(tx => step(r => tx.get(r), (r, v) => tx.set(r, v, { merge: true })))
      : await (async () => {
        const writes = [];
        const out = await step(r => r.get(), (r, v) => writes.push([r, v]));
        for (const [r, v] of writes) await r.set(v, { merge: true });
        return out;
      })();
    if (result.counted && result.count > cap) {
      log.warn(`[grants] ${offerId} is past its cap (${result.count}/${cap}); purchase ${purchaseKey} still granted.`);
    }
    return result;
  }

  // Sold out per the shared counter (null when there is no counter yet).
  async function counterSoldOut(offerId) {
    if (!CAPS[offerId]) return false;
    const snap = await counterRef(offerId).get();
    if (!snap.exists) return null;
    return (Number(snap.data().count) || 0) >= CAPS[offerId];
  }

  return { grantPass, revokePass, grantLifetime, revokeLifetime, accessUntil, claimSlot, counterSoldOut };
}

module.exports = { createGrants, passWindow, relayPasses, PASS_SOURCES, CAPS, WEEK_MS };
