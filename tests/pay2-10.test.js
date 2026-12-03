// PAY2-10 profit fixes: Client Pro seats (A), coach AI fair use (B),
// Founder Lifetime at Pro limits (C), off-season offer after a pass (D).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');

const { createClientPro, countSeats, rosterBadge } = require('../src/clientPro');
const { createEntitlements, pickEffective } = require('../src/entitlements');
const { createAiMeter, tierFor, decide, quotaExceededBody } = require('../src/aiMeter');
const { wantedStatus } = require('../src/coachCode');
const { seatLimitFor } = require('../src/config/clientProSeats');
const LIMITS = require('../src/config/aiLimits');
const { offseasonEligibility, checkoutOffer, createOffseason } = require('../src/offseason');
const { checkoutSessionParams } = require('../src/stripePurchases');
const { dueReminder } = require('../src/paymentsDaily');
const { PRODUCT_PLAN_MAP } = require('../src/routes/appleIap');

const DAY = 86400000;
const T0 = new Date('2026-10-01T12:00:00Z');
const F = LIMITS.FEATURES;

// In-memory Firestore: docs keyed by full path; collection().get() lists
// direct children; runTransaction runs the callback against the same store.
function fakeDb(data = {}) {
  const store = new Map(Object.entries(data));
  const snapOf = p => ({ exists: store.has(p), data: () => store.get(p), get: k => (store.get(p) || {})[k] });
  const docRef = p => ({
    async get() { return snapOf(p); },
    async set(v, o) { store.set(p, o && o.merge ? { ...(store.get(p) || {}), ...v } : v); },
    async delete() { store.delete(p); },
    collection: n => colRef(`${p}/${n}`),
    _path: p,
  });
  const colRef = p => ({
    doc: id => docRef(`${p}/${id}`),
    async get() {
      const pre = p + '/';
      return { docs: [...store.entries()].filter(([k]) => k.startsWith(pre) && !k.slice(pre.length).includes('/'))
        .map(([k, v]) => ({ id: k.slice(pre.length), data: () => v, get: f => v[f] })) };
    },
  });
  return {
    store,
    collection: colRef,
    async runTransaction(fn) {
      return fn({ get: ref => ref.get(), set: (ref, v, o) => ref.set(v, o) });
    },
  };
}

// ─────────────────────────── A. Client Pro seats ───────────────────────────

// One coach "c1" with n accepted clients a1..an.
function roster(n, extra = {}) {
  const data = { ...extra };
  for (let i = 1; i <= n; i++) {
    data[`users/a${i}`] = data[`users/a${i}`] || {};
    data[`users/a${i}/coachInvites/c1`] = { coachUsername: 'coachcarl', status: 'active' };
    data[`coaches/c1/clients/a${i}`] = { status: 'active', acceptedAt: T0 };
  }
  return fakeDb(data);
}

function seatSetup(db, { coachPlan = true, limit = 10 } = {}) {
  const plan = { has: coachPlan };
  const svc = createClientPro({
    db, clock: () => T0, coachHasCoachPlan: async () => plan.has, seatLimit: async () => limit, log: { warn() {} },
  });
  const ents = createEntitlements({ db, clock: () => T0, log: { warn() {} } });
  return { svc, plan, effective: uid => ents.resolveEffectivePlan(uid, T0) };
}

test('seat limit config: 10 on Coach, env override, unlimited on Business', () => {
  assert.equal(seatLimitFor('coach', {}), 10);
  assert.equal(seatLimitFor('coach', { CLIENT_PRO_SEATS_COACH: '25' }), 25);
  assert.equal(seatLimitFor('coach', { CLIENT_PRO_SEATS_COACH: 'abc' }), 10);
  assert.equal(seatLimitFor('coachBusiness', {}), null);
});

test('10 Client Pro grants succeed; the 11th is seat_limit, still linked with Client access; unlinking frees a seat', async () => {
  const db = roster(11);
  const { svc, effective } = seatSetup(db);
  // The coach decides every seat (no seat was decided at accept yet).
  for (let i = 1; i <= 11; i++) db.store.set(`coaches/c1/clients/a${i}`, { ...db.store.get(`coaches/c1/clients/a${i}`), clientProSeat: false, clientProSeatReason: 'coach_revoked' });

  for (let i = 1; i <= 10; i++) {
    const r = await svc.setSeat('c1', `a${i}`, true);
    assert.equal(r.granted, true, `grant ${i}`);
    assert.deepEqual(r.seats, { used: i, limit: 10 });
    assert.equal((await effective(`a${i}`)).plan, 'pro');
  }
  const eleventh = await svc.setSeat('c1', 'a11', true);
  assert.deepEqual(eleventh, { granted: false, reason: 'seat_limit', seats: { used: 10, limit: 10 } });
  // Still linked, Client access: no Pro, roster badge "client".
  assert.equal(db.store.get('coaches/c1/clients/a11').status, 'active');
  assert.equal((await effective('a11')).plan, 'free');
  await svc.sync('a11');
  assert.equal(db.store.get('coaches/c1/clients/a11').clientPro, 'client');
  // The seat count is stored on the coach doc, counted from the roster.
  assert.equal(db.store.get('coaches/c1').clientProSeats.used, 10);

  // Unlink a3 (the route deletes the roster doc): the seat is free at once,
  // but nobody is promoted automatically.
  db.store.delete('coaches/c1/clients/a3');
  db.store.set('users/a3/coachInvites/c1', { status: 'removed' });
  await svc.sync('a3');
  assert.equal((await effective('a3')).plan, 'free');
  assert.deepEqual(await svc.seats('c1'), { used: 9, limit: 10 });
  await svc.sync('a11');
  assert.equal((await effective('a11')).plan, 'free', 'no automatic promotion');
  // The coach chooses who gets it.
  assert.equal((await svc.setSeat('c1', 'a11', true)).granted, true);
  assert.equal((await effective('a11')).plan, 'pro');
});

test('revoking a client’s Pro frees the seat immediately', async () => {
  const db = roster(2);
  const { svc, effective } = seatSetup(db, { limit: 1 });
  await svc.sync('a1'); // first accepted client: seat auto-assigned while one is free
  await svc.sync('a2'); // roster full
  assert.equal((await effective('a1')).plan, 'pro');
  assert.equal((await effective('a2')).plan, 'free');
  assert.equal(db.store.get('coaches/c1/clients/a2').clientProSeatReason, 'seat_limit');

  const r = await svc.setSeat('c1', 'a1', false);
  assert.deepEqual(r, { granted: false, reason: 'coach_revoked', seats: { used: 0, limit: 1 } });
  assert.equal((await effective('a1')).plan, 'free');
  assert.equal(db.store.get('users/a1/entitlements/coach_client_c1').revokedReason, 'coach_revoked');
  assert.equal((await svc.setSeat('c1', 'a2', true)).granted, true);
});

test('a client who pays for Pro themselves doesn’t use a seat', async () => {
  const db = roster(2, {
    'users/a1': { userPlan: 'pro', subSource: 'stripe', subStatus: 'active' },
  });
  const { svc } = seatSetup(db, { limit: 1 });
  await svc.sync('a1');
  assert.equal(db.store.get('coaches/c1/clients/a1').clientPro, 'own_pro');
  assert.equal(db.store.get('coaches/c1/clients/a1').clientOwnPro, true);
  await svc.sync('a2');
  assert.equal(db.store.get('coaches/c1/clients/a2').clientPro, 'active', 'seat still free for a2');
  // The coach may still give a1 a seat: it costs nothing while they pay.
  assert.equal((await svc.setSeat('c1', 'a1', true)).granted, true);
  assert.deepEqual(await svc.seats('c1'), { used: 1, limit: 1 });
  // They stop paying with the roster full: no seat, Client access.
  db.store.set('users/a1', { userPlan: 'free', subSource: 'stripe', subStatus: 'canceled' });
  await svc.sync('a1');
  assert.equal(db.store.get('coaches/c1/clients/a1').clientProSeat, false);
  assert.equal(db.store.get('coaches/c1/clients/a1').clientPro, 'client');
});

test('coach plan ends → every Client Pro grant from that coach ends', async () => {
  const db = roster(3);
  const { svc, plan, effective } = seatSetup(db);
  for (const c of ['a1', 'a2', 'a3']) await svc.sync(c);
  for (const c of ['a1', 'a2', 'a3']) assert.equal((await effective(c)).plan, 'pro');
  plan.has = false;
  await svc.syncRoster('c1');
  for (const c of ['a1', 'a2', 'a3']) {
    assert.equal((await effective(c)).plan, 'free');
    assert.equal(db.store.get(`users/${c}/entitlements/coach_client_c1`).revokedReason, 'coach_plan_lapsed');
  }
  // Seats are kept, so Pro comes back when the coach resubscribes.
  plan.has = true;
  await svc.syncRoster('c1');
  for (const c of ['a1', 'a2', 'a3']) assert.equal((await effective(c)).plan, 'pro');
});

test('seat helpers and badges', () => {
  assert.equal(countSeats([
    { id: 'a', status: 'active', clientProSeat: true },
    { id: 'b', status: 'active', clientProSeat: true, clientOwnPro: true },
    { id: 'c', status: 'pending', clientProSeat: true },
    { id: 'd', status: 'active', clientProSeat: false },
  ]), 1);
  assert.equal(rosterBadge({ eligible: true }), 'active');
  assert.equal(rosterBadge({ eligible: false, reason: 'seat_limit' }), 'client');
  assert.equal(rosterBadge({ eligible: false, reason: 'coach_revoked' }), 'client');
  assert.equal(rosterBadge({ eligible: false, reason: 'inactive' }), 'paused_inactive');
  assert.equal(rosterBadge({ eligible: false, reason: 'no_seat' }, true), 'own_pro');
  // A coach code can't get round the seat cap.
  assert.equal(wantedStatus({ linked: true, coachHasPlan: true, hasSeat: false }), 'paused');
  assert.equal(wantedStatus({ linked: true, coachHasPlan: true }), 'active');
});

// ───────────────────────────── B. Coach AI fair use ─────────────────────────

test('coach allowance: 400 credits, env override, Business unlimited', () => {
  assert.equal(LIMITS.coach.monthly, 400);
  assert.equal(LIMITS.coachMonthly({ AI_COACH_MONTHLY_CREDITS: '250' }), 250);
  assert.equal(LIMITS.coachMonthly({}), 400);
  assert.equal(decide({ tier: 'coachBusiness', feature: F['/coach-draft-message'], usage: { total: 10000, byFeature: { 'coach-draft-message': 9999 } } }).ok, true);
  // Founding Coach is the Coach plan.
  assert.equal(tierFor('coach', 'stripe_sub'), 'coach');
});

test('coach at 400/400: AI blocked with the reset date, roster/programs/messages still work', async () => {
  const db = fakeDb({ 'aiUsage/c1_2026-10': { total: 400, byFeature: { 'coach-draft-message': 120 } } });
  const meter = createAiMeter({
    db, sendError: (res, s, code, message) => res.status(s).json({ success: false, error: { code, message } }),
    clock: () => new Date('2026-10-20T10:00:00Z'),
    resolvePlan: async () => ({ plan: 'coach', source: 'stripe_sub', userKey: 'c1' }),
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: 'coachcarl' }; next(); });
  const ai = express.Router();
  ai.post('/coach-draft-message', (_req, res) => res.json({ draft: 'hi' }));
  ai.post('/generate-program', (_req, res) => res.json({ ok: true }));
  app.use('/api/ai', meter.meterAi(), ai);
  // Non-AI coach functions are never metered.
  app.get('/api/coach/clients', (_req, res) => res.json({ success: true, clients: [] }));
  app.put('/api/coach/clients/:id/program', (_req, res) => res.json({ success: true }));
  app.post('/api/coach/clients/:id/notes', (_req, res) => res.json({ success: true }));
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const p of ['/api/ai/coach-draft-message', '/api/ai/generate-program']) {
      const res = await fetch(base + p, { method: 'POST' });
      assert.equal(res.status, 403);
      const { error } = await res.json();
      assert.equal(error.code, 'ai.quota_exceeded');
      assert.equal(error.tier, 'coach');
      assert.equal(error.resetsAt, '2026-11-01T00:00:00.000Z');
      assert.equal(error.message, 'Monthly AI allowance reached. Resets on 1 Nov. Unlimited AI comes with Coach Business.');
    }
    assert.equal((await fetch(base + '/api/coach/clients')).status, 200);
    assert.equal((await fetch(base + '/api/coach/clients/a1/program', { method: 'PUT' })).status, 200);
    assert.equal((await fetch(base + '/api/coach/clients/a1/notes', { method: 'POST' })).status, 200);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('a Client Pro client’s AI never counts against the coach', async () => {
  const db = fakeDb();
  const now = new Date('2026-10-20T10:00:00Z');
  const meter = createAiMeter({ db, resolvePlan: async () => ({}), sendError() {}, clock: () => now });
  assert.equal(tierFor('pro', 'coach_client'), 'coach_client');
  for (let i = 0; i < 5; i++) await meter.consume('a1', 'coach_client', F['/macro-advice'], now);
  await meter.consume('c1', 'coach', F['/coach-draft-message'], now);
  assert.equal((await meter.getUsage('c1', 'coach')).used, 1);
  assert.equal((await meter.getUsage('a1', 'pro', 'coach_client')).used, 5);
  assert.equal((await meter.getUsage('a1', 'pro', 'coach_client')).limit, LIMITS.coach_client.monthly);
});

test('quota body: coaches get the Business wording, others unchanged', () => {
  const at = new Date('2026-12-01T00:00:00Z');
  assert.deepEqual(quotaExceededBody('pro', at).error, { code: 'ai.quota_exceeded', message: 'Monthly AI limit reached.', resetsAt: at.toISOString() });
  assert.match(quotaExceededBody('coach', at).error.message, /Resets on 1 Dec\. Unlimited AI comes with Coach Business\.$/);
});

test('top coaches by AI spend: current month, coach tiers only, top 5', async () => {
  const now = new Date('2026-10-20T10:00:00Z');
  const docs = [];
  for (let i = 1; i <= 7; i++) docs.push({ id: `c${i}_2026-10`, data: { total: i * 10, tier: 'coach', month: '2026-10' } });
  docs.push({ id: 'p1_2026-10', data: { total: 999, tier: 'pro', month: '2026-10' } });
  docs.push({ id: 'c9_2026-09', data: { total: 999, tier: 'coach', month: '2026-09' } });
  const db = {
    collection: () => {
      const filters = [];
      const q = {
        where(f, op, v) { filters.push([f, op, v]); return q; },
        async get() {
          const hit = docs.filter(d => filters.every(([f, op, v]) => (op === 'in' ? v.includes(d.data[f]) : d.data[f] === v)));
          return { docs: hit.map(d => ({ id: d.id, data: () => d.data })) };
        },
      };
      return q;
    },
  };
  const meter = createAiMeter({ db, resolvePlan: async () => ({}), sendError() {}, clock: () => now });
  const top = await meter.topSpenders(5);
  assert.deepEqual(top.map(t => [t.userKey, t.credits]), [['c7', 70], ['c6', 60], ['c5', 50], ['c4', 40], ['c3', 30]]);
});

// ─────────────────────────────── C. Lifetime ────────────────────────────────

test('Founder Lifetime resolves to Pro with the Pro AI allowance (not unlimited)', () => {
  const eff = pickEffective([{ id: 'founder_lifetime', plan: 'pro', source: 'founder_lifetime', expiresAt: null, status: 'active' }], T0);
  assert.equal(eff.plan, 'pro');
  assert.equal(tierFor(eff.plan, eff.source), 'pro');
  assert.equal(LIMITS[tierFor(eff.plan, eff.source)].monthly, LIMITS.pro.monthly);
  assert.ok(Number.isFinite(LIMITS.pro.monthly));
});

test('no hardcoded 149 Lifetime price left in code, copy, tests or docs', () => {
  const root = path.join(__dirname, '..');
  const skip = new Set(['node_modules', '.git', 'certs', 'data']);
  const hits = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (skip.has(name)) continue;
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(js|md|json|html)$/.test(name) && p !== __filename) {
        const text = fs.readFileSync(p, 'utf8');
        if (/€\s?149|149\s?(€|EUR|eur)|\b14900\b/.test(text)) hits.push(path.relative(root, p));
      }
    }
  })(root);
  assert.deepEqual(hits, []);
});

// ───────────────────────────── D. Off-season offer ──────────────────────────

const PASS_END = new Date('2026-11-15T09:00:00Z');
const pass = (over = {}) => ({ id: 'pass_cs1', plan: 'pro', source: 'meet_pass', startsAt: new Date(PASS_END - 56 * DAY), expiresAt: PASS_END, status: 'active', ...over });
const at = d => new Date(PASS_END.getTime() + d * DAY);

test('eligibility window: −8d no, −7d yes, +7d yes, +8d no', () => {
  const e = now => offseasonEligibility({ entitlements: [pass()], userDoc: {}, now });
  assert.equal(e(at(-8)).eligible, false);
  assert.equal(e(at(-7)).eligible, true);
  assert.equal(e(at(0)).eligible, true);
  assert.equal(e(at(7)).eligible, true);
  assert.equal(e(at(8)).eligible, false);
  assert.equal(e(at(-7)).endsAt, at(7).toISOString());
  // An expired pass still counts ("has or had"); a refunded one doesn't.
  assert.equal(offseasonEligibility({ entitlements: [pass({ status: 'expired' })], userDoc: {}, now: at(3) }).eligible, true);
  assert.equal(offseasonEligibility({ entitlements: [pass({ status: 'revoked' })], userDoc: {}, now: at(3) }).eligible, false);
  // Stacked passes: the window follows the latest end.
  const later = pass({ id: 'pass_cs2', source: 'prep_pass', startsAt: PASS_END, expiresAt: at(112) });
  assert.equal(offseasonEligibility({ entitlements: [pass(), later], userDoc: {}, now: at(3) }).eligible, false);
  assert.equal(offseasonEligibility({ entitlements: [], userDoc: {}, now: at(0) }).reason, 'no_pass');
});

test('not eligible with a live subscription, Lifetime, or after redeeming', () => {
  const now = at(2);
  const e = (userDoc, extra = []) => offseasonEligibility({ entitlements: [pass(), ...extra], userDoc, now });
  assert.equal(e({ userPlan: 'pro', subSource: 'stripe', subStatus: 'active' }).reason, 'subscribed');
  assert.equal(e({ userPlan: 'coach', subSource: 'apple', subStatus: 'in_grace' }).reason, 'subscribed');
  assert.equal(e({}, [{ id: 'apple_sub', plan: 'pro', source: 'apple_sub', status: 'active', expiresAt: null }]).reason, 'subscribed');
  assert.equal(e({ userPlan: 'pro', subSource: 'stripe', subStatus: 'canceled' }).eligible, true);
  assert.equal(e({ founderLifetime: true }).reason, 'lifetime');
  assert.equal(e({ offseasonRedeemedAt: '2026-11-16T00:00:00Z' }).reason, 'redeemed');
});

test('second redemption blocked: marked once, then never eligible again', async () => {
  const db = fakeDb({ 'users/u1': {}, 'users/u1/entitlements/pass_cs1': pass() });
  const svc = createOffseason({ db, clock: () => at(1), log: { log() {} } });
  assert.equal((await svc.eligibility('u1')).eligible, true);
  assert.equal(await svc.markRedeemed('u1', { via: 'stripe', ref: 'cs_x' }), true);
  assert.equal(await svc.markRedeemed('u1', { via: 'apple', ref: 'tx' }), false);
  assert.equal(db.store.get('users/u1').offseasonRedeemedVia, 'stripe');
  const again = await svc.eligibility('u1');
  assert.equal(again.eligible, false);
  assert.equal(again.reason, 'redeemed');
  assert.deepEqual(checkoutOffer({ offer: 'offseason', productKey: 'pro-annual', couponId: 'OFFSEASON', eligible: again.eligible }), { error: 'offer_not_eligible' });
});

test('Stripe session endpoint: a forged client-side eligible flag is rejected', () => {
  // The endpoint passes only its own eligibility result; anything the app
  // claims (eligible: true in the body) is never read.
  const serverSays = offseasonEligibility({ entitlements: [pass()], userDoc: {}, now: at(9) });
  assert.equal(serverSays.eligible, false);
  assert.deepEqual(checkoutOffer({ offer: 'offseason', productKey: 'pro-annual', couponId: 'OFFSEASON', eligible: serverSays.eligible }), { error: 'offer_not_eligible' });
  // Wrong product, missing coupon, unknown offer.
  assert.deepEqual(checkoutOffer({ offer: 'offseason', productKey: 'pro-monthly', couponId: 'OFFSEASON', eligible: true }), { error: 'offer_not_eligible' });
  assert.deepEqual(checkoutOffer({ offer: 'offseason', productKey: 'pro-annual', couponId: null, eligible: true }), { error: 'offer_not_eligible' });
  assert.deepEqual(checkoutOffer({ offer: 'free-forever', productKey: 'pro-annual', couponId: 'OFFSEASON', eligible: true }), { error: 'offer_invalid' });
  // No offer asked for: normal checkout.
  assert.deepEqual(checkoutOffer({ offer: undefined, productKey: 'pro-annual', couponId: 'OFFSEASON', eligible: false }), { coupon: null });
  // Eligible: the coupon goes on the session, and the offer in metadata.
  const ok = checkoutOffer({ offer: 'offseason', productKey: 'pro-annual', couponId: 'OFFSEASON', eligible: true });
  const params = checkoutSessionParams({
    cfg: { appUrl: 'https://x', automaticTax: false }, productKey: 'pro-annual', priceId: 'price_annual',
    username: 'ann', uid: 'u1', coupon: ok.coupon, offer: 'offseason',
  });
  assert.deepEqual(params.discounts, [{ coupon: 'OFFSEASON' }]);
  assert.equal(params.metadata.offer, 'offseason');
  assert.equal(params.subscription_data.metadata.offer, 'offseason');
  const plain = checkoutSessionParams({ cfg: { appUrl: 'https://x' }, productKey: 'pro-annual', priceId: 'p', username: 'ann', uid: 'u1' });
  assert.equal(plain.discounts, undefined);
  assert.equal(plain.metadata.offer, undefined);
});

test('Apple off-season product maps to Pro annual subscription', () => {
  assert.deepEqual(PRODUCT_PLAN_MAP['com.pocketcoach.app.pro.annual.offseason'],
    { plan: 'pro', billingCycle: 'annual', kind: 'subscription', offer: 'offseason' });
});

test('reminders: once at passEnd − 3d and once at passEnd + 2d', () => {
  assert.equal(dueReminder(PASS_END, at(-4)), null);
  assert.equal(dueReminder(PASS_END, at(-3)), 'minus3');
  assert.equal(dueReminder(PASS_END, at(-2), { minus3: 'x' }), null);
  assert.equal(dueReminder(PASS_END, at(1), { minus3: 'x' }), null);
  assert.equal(dueReminder(PASS_END, at(2), { minus3: 'x' }), 'plus2');
  assert.equal(dueReminder(PASS_END, at(3), { minus3: 'x', plus2: 'y' }), null);
  assert.equal(dueReminder(PASS_END, at(8)), null);
});
