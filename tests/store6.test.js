// STORE-6: Prep Pass, Meet Pass, Founder Lifetime and Founding Coach as
// Apple products, sharing grant logic and caps with Stripe (src/grants.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createAppleIapRouter, actionForNotification, catalogFor, PRODUCT_PLAN_MAP } = require('../src/routes/appleIap');
const { createApplyEntitlement } = require('../src/applyEntitlement');
const { createGrants, passWindow, relayPasses } = require('../src/grants');
const { createStripePurchases } = require('../src/stripePurchases');
const { pickEffective } = require('../src/entitlements');

const NOW = Date.parse('2026-12-01T00:00:00Z');
const DAY = 86400000;
const WEEK = 7 * DAY;
const BUNDLE = 'org.pocketcoachcoms.app';
const TOKEN = '0b8f2c1e-1234-4abc-8def-0123456789ab';
const MEET = 'com.pocketcoach.app.pass.meet';
const PREP = 'com.pocketcoach.app.pass.prep';
const LIFETIME = 'com.pocketcoach.app.lifetime';
const FOUNDING = 'com.pocketcoach.app.coach.founding.monthly';

function quietLog() {
  const warns = [];
  return { warns, log() {}, warn: (...a) => warns.push(a.join(' ')), error() {} };
}

// ── Fake Firestore (docs, subcollections, where, create/set/delete) ──────────
function fakeDb() {
  const cols = {};
  const col = name => (cols[name] = cols[name] || {});
  function doc(name, id) {
    return {
      id,
      async get() {
        const d = col(name)[id];
        return { id, exists: !!d, get: f => d?.[f], data: () => d && { ...d } };
      },
      async set(data, opts) { col(name)[id] = opts?.merge ? { ...(col(name)[id] || {}), ...data } : { ...data }; },
      async create(data) {
        if (col(name)[id]) { const e = new Error('already exists'); e.code = 6; throw e; }
        col(name)[id] = { ...data };
      },
      async delete() { delete col(name)[id]; },
      collection: sub => collection(`${name}/${id}/${sub}`),
    };
  }
  function collection(name) {
    const query = pred => ({
      async get() {
        const docs = Object.entries(col(name)).filter(([, d]) => pred(d)).map(([id, d]) => ({ id, data: () => ({ ...d }) }));
        return { empty: !docs.length, docs };
      },
    });
    return {
      doc: id => doc(name, id),
      async get() { return { docs: Object.entries(col(name)).map(([id, d]) => ({ id, data: () => ({ ...d }) })) }; },
      where: (field, _op, value) => {
        const q = query(d => d[field] === value);
        return { ...q, limit: () => q };
      },
    };
  }
  return { collection, cols, col };
}

const jws = (env, obj) => `${env}|${JSON.stringify(obj)}`;
function fakeVerifier(env) {
  const decode = j => {
    const cut = j.indexOf('|');
    if (j.slice(0, cut) !== env) throw new Error('INVALID_ENVIRONMENT');
    return JSON.parse(j.slice(cut + 1));
  };
  return { verifyAndDecodeTransaction: async j => decode(j), verifyAndDecodeNotification: async j => decode(j), verifyAndDecodeRenewalInfo: async j => decode(j) };
}

async function withServer(router, fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/iap/apple', router);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const { port } = server.address();
  const call = (method, path, user, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: '/api/iap/apple' + path,
      headers: { 'x-user': user || '', 'content-type': 'application/json', ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}) },
    }, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch { /* text */ } resolve({ status: res.statusCode, body: b }); });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  try { await fn(call); } finally { server.close(); }
}

function setup({ users = { uid_alice: { appleAccountToken: TOKEN } }, now = NOW } = {}) {
  const db = fakeDb();
  Object.assign(db.col('users'), JSON.parse(JSON.stringify(users)));
  const log = quietLog();
  let clockMs = now;
  const clock = () => new Date(clockMs);
  const grants = createGrants({ db, clock, log });
  const mirrors = [];
  const applyEntitlement = createApplyEntitlement({
    enabled: true, db,
    auth: { getUser: async () => ({ customClaims: {} }), setCustomUserClaims: async () => {} },
    entitlements: { mirrorSubscription: async (uid, m) => { mirrors.push({ uid, ...m }); } },
    resolveUid: async () => 'uid_alice', clock, log,
  });
  const router = createAppleIapRouter({
    db, enabled: true, verifiers: [fakeVerifier('prod')], applyEntitlement,
    resolveUid: async u => ({ alice: 'uid_alice', bob: 'uid_bob' })[String(u).toLowerCase()] || null,
    authenticate: (req, _res, next) => { req.user = { username: req.headers['x-user'] }; next(); },
    sendError: (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } }),
    sendSuccess: (res, status, data) => res.status(status).json({ success: true, ...data }),
    bundleId: BUNDLE, now: () => clockMs, grants, log,
  });
  const ents = () => db.col('users/uid_alice/entitlements');
  return {
    db, router, grants, log, mirrors, ents, setNow: ms => { clockMs = ms; },
    user: () => db.col('users').uid_alice,
    purchases: () => db.col('users/uid_alice/purchases'),
    counter: id => db.col('offerCounters')[id],
  };
}

let txSeq = 5000;
const otx = (productId, over = {}) => {
  const id = String(++txSeq);
  return { bundleId: BUNDLE, productId, appAccountToken: TOKEN, transactionId: id, originalTransactionId: id, purchaseDate: NOW, environment: 'Production', ...over };
};
const verify = (call, t, user = 'alice') => call('POST', '/verify', user, { signedTransaction: jws('prod', t) });
const note = (type, t) => ({
  signedPayload: jws('prod', {
    notificationType: type, notificationUUID: `uuid-${type}-${Math.random()}`,
    data: { environment: 'Production', signedTransactionInfo: jws('prod', t) },
  }),
});

test('catalog: every STORE-6 product with its kind, weeks and cap', () => {
  assert.deepEqual(PRODUCT_PLAN_MAP[MEET], { plan: 'pro', kind: 'pass', passWeeks: 8, source: 'meet_pass', product: 'meet-pass' });
  assert.equal(PRODUCT_PLAN_MAP[PREP].passWeeks, 16);
  assert.equal(PRODUCT_PLAN_MAP[LIFETIME].cap, 100);
  assert.equal(PRODUCT_PLAN_MAP[LIFETIME].kind, 'lifetime');
  assert.deepEqual(
    { plan: PRODUCT_PLAN_MAP[FOUNDING].plan, kind: PRODUCT_PLAN_MAP[FOUNDING].kind, cap: PRODUCT_PLAN_MAP[FOUNDING].cap },
    { plan: 'coach', kind: 'subscription', cap: 50 },
  );
  const cat = catalogFor();
  assert.deepEqual(cat.passes, [MEET, PREP]);
  assert.deepEqual(cat.lifetime, [LIFETIME]);
  assert.equal(cat.subscriptions.length, 6);
  assert.equal(actionForNotification('ONE_TIME_CHARGE').kind, 'grant');
});

test('Meet Pass: 8 weeks of Pro, keyed by transactionId; the same transaction twice adds no time', async () => {
  const s = setup();
  await withServer(s.router, async call => {
    const t = otx(MEET);
    const r = await verify(call, t);
    assert.equal(r.status, 200);
    assert.equal(r.body.active, true);
    assert.equal(r.body.accessUntil, new Date(NOW + 8 * WEEK).toISOString());
    const e = s.ents()[`pass_apple_${t.transactionId}`];
    assert.equal(e.source, 'meet_pass');
    assert.equal(e.rail, 'apple');
    assert.equal(s.purchases()[t.transactionId].status, 'granted');
    assert.equal(s.purchases()[t.transactionId].kind, 'pass');
    // Restore / retry / ONE_TIME_CHARGE for the same transaction.
    const again = await verify(call, t);
    assert.equal(again.body.accessUntil, new Date(NOW + 8 * WEEK).toISOString());
    await call('POST', '/notifications', null, note('ONE_TIME_CHARGE', t));
    assert.equal(Object.keys(s.ents()).length, 1);
    // Apple subscriptions untouched.
    assert.equal(s.user().userPlan, undefined);
    assert.equal(s.mirrors.length, 0);
  });
});

test('two different Meet Pass purchases → 16 weeks in total', async () => {
  const s = setup();
  await withServer(s.router, async call => {
    await verify(call, otx(MEET));
    const r = await verify(call, otx(MEET));
    assert.equal(r.body.kind, 'pass');
    assert.equal(r.body.accessUntil, new Date(NOW + 16 * WEEK).toISOString());
  });
});

test('passes stack: start = max(now, current pass end), across both rails', async () => {
  const s = setup();
  // A Stripe Prep Pass already running (16 weeks from 2 weeks ago).
  s.ents().pass_cs_1 = {
    plan: 'pro', source: 'prep_pass', status: 'active', weeks: 16, rail: 'stripe',
    startsAt: new Date(NOW - 2 * WEEK), expiresAt: new Date(NOW + 14 * WEEK), purchasedAt: new Date(NOW - 2 * WEEK),
  };
  await withServer(s.router, async call => {
    const r = await verify(call, otx(MEET));
    assert.equal(r.body.accessUntil, new Date(NOW + 22 * WEEK).toISOString());
    const r2 = await verify(call, otx(PREP));
    assert.equal(r2.body.accessUntil, new Date(NOW + 38 * WEEK).toISOString());
  });
  // And a Stripe pass bought after the Apple ones goes after them too.
  const stripe = createStripePurchases({ db: s.db, grants: s.grants, clock: () => new Date(NOW), log: s.log });
  const out = await stripe.grantOneOff({ uid: 'uid_alice', productKey: 'meet-pass', sessionId: 'cs_2' });
  assert.equal(out.expiresAt.toISOString(), new Date(NOW + 46 * WEEK).toISOString());
});

test('a late restore of an old pass starts at its purchase date, not today', async () => {
  const s = setup();
  await withServer(s.router, async call => {
    const r = await verify(call, otx(MEET, { purchaseDate: NOW - 10 * WEEK }));
    assert.equal(r.body.active, false);
    assert.equal(r.body.accessUntil, new Date(NOW - 2 * WEEK).toISOString());
  });
});

test('pass bought from another account is refused', async () => {
  const s = setup();
  await withServer(s.router, async call => {
    const r = await verify(call, otx(MEET, { appAccountToken: 'other' }));
    assert.equal(r.status, 403);
    assert.equal(Object.keys(s.ents()).length, 0);
  });
});

test('REFUND of a pass: only that pass goes, later passes move up, subscription untouched', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN, userPlan: 'pro', subStatus: 'active', subSource: 'apple' } } });
  await withServer(s.router, async call => {
    const a = otx(MEET), b = otx(PREP, { purchaseDate: NOW + 1000 });
    await verify(call, a);
    s.setNow(NOW + 1000);
    await verify(call, b);
    assert.equal(s.ents()[`pass_apple_${b.transactionId}`].expiresAt.toISOString(), new Date(NOW + 24 * WEEK).toISOString());
    const r = await call('POST', '/notifications', null, note('REFUND', { ...a, revocationDate: NOW + 2000 }));
    assert.equal(r.status, 200);
    assert.equal(s.ents()[`pass_apple_${a.transactionId}`].status, 'revoked');
    const moved = s.ents()[`pass_apple_${b.transactionId}`];
    assert.equal(moved.startsAt.toISOString(), new Date(NOW + 1000).toISOString());
    assert.equal(moved.expiresAt.toISOString(), new Date(NOW + 1000 + 16 * WEEK).toISOString());
    assert.equal(s.purchases()[a.transactionId].status, 'revoked');
    assert.equal(s.user().userPlan, 'pro');
    assert.equal(s.mirrors.length, 0);
  });
});

test('relayPasses: pure chain rebuild in purchase order', () => {
  const t0 = new Date(NOW);
  const ents = [
    { id: 'a', source: 'meet_pass', status: 'revoked', weeks: 8, purchasedAt: t0, startsAt: t0, expiresAt: new Date(NOW + 8 * WEEK) },
    { id: 'b', source: 'meet_pass', status: 'active', weeks: 8, purchasedAt: new Date(NOW + DAY), startsAt: new Date(NOW + 8 * WEEK), expiresAt: new Date(NOW + 16 * WEEK) },
    { id: 'c', source: 'prep_pass', status: 'active', weeks: 16, purchasedAt: new Date(NOW + 2 * DAY), startsAt: new Date(NOW + 16 * WEEK), expiresAt: new Date(NOW + 32 * WEEK) },
    { id: 's', source: 'stripe_sub', status: 'active' },
  ];
  assert.deepEqual(relayPasses(ents).map(c => [c.id, c.startsAt.getTime(), c.expiresAt.getTime()]), [
    ['b', NOW + DAY, NOW + DAY + 8 * WEEK],
    ['c', NOW + DAY + 8 * WEEK, NOW + DAY + 24 * WEEK],
  ]);
  assert.equal(passWindow([], 8, t0).expiresAt.getTime(), NOW + 8 * WEEK);
});

test('Lifetime: Pro forever, counted once per originalTransactionId; REFUND takes it back', async () => {
  const s = setup();
  await withServer(s.router, async call => {
    const t = otx(LIFETIME);
    const r = await verify(call, t);
    assert.deepEqual({ active: r.body.active, plan: r.body.plan, kind: r.body.kind }, { active: true, plan: 'pro', kind: 'lifetime' });
    assert.equal(s.ents().founder_lifetime.status, 'active');
    assert.equal(s.ents().founder_lifetime.expiresAt, null);
    assert.equal(s.user().founderLifetime, true);
    assert.equal(s.counter('lifetime').count, 1);
    await verify(call, t); // restore
    await call('POST', '/notifications', null, note('ONE_TIME_CHARGE', t));
    assert.equal(s.counter('lifetime').count, 1);
    await call('POST', '/notifications', null, note('REFUND', { ...t, revocationDate: NOW }));
    assert.equal(s.ents().founder_lifetime.status, 'revoked');
    assert.equal(s.user().founderLifetime, false);
    // A refunded slot isn't given back.
    assert.equal(s.counter('lifetime').count, 1);
  });
});

test('caps: the 100th Lifetime marks it sold out; the 101st is still granted with a warning', async () => {
  const s = setup();
  s.db.col('offerCounters').lifetime = { count: 99, cap: 100, soldOut: false };
  await withServer(s.router, async call => {
    await verify(call, otx(LIFETIME));
    assert.deepEqual({ ...s.counter('lifetime'), updatedAt: undefined }, { count: 100, cap: 100, soldOut: true, updatedAt: undefined });
    s.db.col('users').uid_alice.founderLifetime = false;
    s.ents().founder_lifetime.status = 'revoked';
    const r = await verify(call, otx(LIFETIME));
    assert.equal(r.body.active, true);
    assert.equal(s.counter('lifetime').count, 101);
    assert.ok(s.log.warns.some(w => /past its cap/.test(w)));
  });
});

test('caps are shared: an Apple sale counts toward the web sold-out flag and vice versa', async () => {
  const s = setup();
  const stripe = createStripePurchases({ db: s.db, grants: s.grants, clock: () => new Date(NOW), log: s.log });
  assert.equal(await stripe.isSoldOut('founding-coach'), false);
  s.db.col('offerCounters')['founding-coach'] = { count: 49, cap: 50 };
  await withServer(s.router, async call => {
    const t = otx(FOUNDING, { expiresDate: NOW + 30 * DAY });
    const r = await verify(call, t);
    assert.equal(r.body.plan, 'coach');
    assert.equal(s.user().appleProduct, 'founding-coach');
    assert.equal(s.user().userPlan, 'coach');
    // SUBSCRIBED for the same purchase: not counted twice.
    await call('POST', '/notifications', null, note('SUBSCRIBED', t));
    assert.equal(s.counter('founding-coach').count, 50);
  });
  assert.equal(await stripe.isSoldOut('founding-coach'), true);
  // Stripe Lifetime counts on the same counter as Apple's.
  await stripe.grantOneOff({ uid: 'uid_bob', productKey: 'lifetime', sessionId: 'cs_life' });
  await stripe.grantOneOff({ uid: 'uid_bob', productKey: 'lifetime', sessionId: 'cs_life' });
  assert.equal(s.counter('lifetime').count, 1);
  // Legacy count still applies with no counter.
  delete s.db.col('offerCounters').lifetime;
  for (let i = 0; i < 100; i++) s.db.col('users')[`u${i}`] = { founderLifetime: true };
  assert.equal(await stripe.isSoldOut('lifetime'), true);
});

test('a counter failure never blocks the purchase', async () => {
  const s = setup();
  s.grants.claimSlot = async () => { throw new Error('firestore down'); };
  await withServer(s.router, async call => {
    const r = await verify(call, otx(LIFETIME));
    assert.equal(r.status, 200);
    assert.equal(r.body.active, true);
  });
});

test('the 4 core subscriptions are unchanged: no counters, no purchases records', async () => {
  const s = setup();
  await withServer(s.router, async call => {
    for (const id of ['com.pocketcoach.app.pro.monthly', 'com.pocketcoach.app.pro.annual', 'com.pocketcoach.app.coach.monthly', 'com.pocketcoach.app.coach.annual']) {
      const r = await verify(call, otx(id, { expiresDate: NOW + 30 * DAY }));
      assert.equal(r.body.active, true);
      assert.equal(s.user().appleProduct, null);
    }
  });
  assert.equal(s.db.cols.offerCounters, undefined);
  assert.deepEqual(s.purchases(), {});
  assert.equal(s.mirrors.length, 4);
});

test('Lifetime + Coach subscription ending → Pro (Lifetime)', () => {
  const ents = [
    { id: 'founder_lifetime', plan: 'pro', source: 'founder_lifetime', status: 'active', expiresAt: null },
    { id: 'apple_sub', plan: 'coach', source: 'apple_sub', status: 'active' },
  ];
  assert.equal(pickEffective(ents, new Date(NOW)).plan, 'coach');
  ents[1].status = 'canceled';
  const eff = pickEffective(ents, new Date(NOW));
  assert.deepEqual([eff.plan, eff.source], ['pro', 'founder_lifetime']);
});
