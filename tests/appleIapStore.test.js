// STORE-1: Apple IAP go-live — config, prod→sandbox fallback, notification
// idempotency, grace/renewal handling, cross-rail entitlement rule.
// Fake Firestore and fake Apple verifiers (real JWS only come from Apple).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createAppleIapRouter, actionForNotification } = require('../src/routes/appleIap');
const { createApplyEntitlement, otherRailOutranks } = require('../src/applyEntitlement');
const { loadAppleIapConfig, describeAppleIapConfig } = require('../src/config/appleIap');

const NOW = Date.parse('2026-12-01T00:00:00Z');
const DAY = 86400000;
const BUNDLE = 'org.pocketcoachcoms.app';
const silent = { log() {}, warn() {}, error() {} };

// ── Fake Firestore: collections of docs, where/limit/get, create/set ─────────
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
        if (col(name)[id]) { const e = new Error('6 ALREADY_EXISTS: document already exists'); e.code = 6; throw e; }
        col(name)[id] = { ...data };
      },
      collection: sub => collection(`${name}/${id}/${sub}`),
    };
  }
  function collection(name) {
    return {
      doc: id => doc(name, id),
      async get() { return { docs: Object.entries(col(name)).map(([id, d]) => ({ id, data: () => ({ ...d }) })) }; },
      where: (field, _op, value) => ({
        limit: () => ({
          async get() {
            const docs = Object.entries(col(name)).filter(([, d]) => d[field] === value).map(([id]) => ({ id }));
            return { empty: !docs.length, docs };
          },
        }),
      }),
    };
  }
  return { collection, cols, col };
}

// A "JWS" is JSON prefixed with the environment it's from. The production
// verifier refuses sandbox data the way Apple's library does.
function fakeVerifier(env) {
  const decode = jws => {
    const cut = jws.indexOf('|');
    const prefix = jws.slice(0, cut);
    if (prefix === 'bad') throw new Error('signature invalid');
    if (prefix !== env) { const e = new Error('INVALID_ENVIRONMENT'); e.status = 'INVALID_ENVIRONMENT'; throw e; }
    return JSON.parse(jws.slice(cut + 1));
  };
  return {
    verifyAndDecodeTransaction: async j => decode(j),
    verifyAndDecodeNotification: async j => decode(j),
    verifyAndDecodeRenewalInfo: async j => decode(j),
  };
}
const jws = (env, obj) => `${env}|${JSON.stringify(obj)}`;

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

// Router wired to the REAL applyEntitlement (cross-rail rule) over a fake db.
function setup({ users = {} } = {}) {
  const db = fakeDb();
  Object.assign(db.col('users'), JSON.parse(JSON.stringify(users)));
  const mirrors = [];
  const claims = {};
  const applyEntitlement = createApplyEntitlement({
    enabled: true, db,
    auth: { getUser: async uid => ({ customClaims: claims[uid] || {} }), setCustomUserClaims: async (uid, c) => { claims[uid] = c; } },
    entitlements: { mirrorSubscription: async (uid, m) => { mirrors.push({ uid, ...m }); } },
    resolveUid: async u => ({ alice: 'uid_alice' })[String(u).toLowerCase()] || null,
    clock: () => new Date(NOW), log: silent,
  });
  const router = createAppleIapRouter({
    db, enabled: true, verifiers: [fakeVerifier('prod'), fakeVerifier('sandbox')], applyEntitlement,
    resolveUid: async u => ({ alice: 'uid_alice' })[String(u).toLowerCase()] || null,
    authenticate: (req, _res, next) => { req.user = { username: req.headers['x-user'] }; next(); },
    sendError: (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } }),
    sendSuccess: (res, status, data) => res.status(status).json({ success: true, ...data }),
    bundleId: BUNDLE, now: () => NOW, log: silent,
  });
  return { db, router, mirrors, claims, user: () => db.col('users').uid_alice };
}

const TOKEN = '0b8f2c1e-1234-4abc-8def-0123456789ab';
const tx = (over = {}) => ({
  bundleId: BUNDLE, productId: 'com.pocketcoach.app.pro.monthly', appAccountToken: TOKEN,
  originalTransactionId: '2000', expiresDate: NOW + 30 * DAY, environment: 'Sandbox', ...over,
});
const note = (env, type, t, over = {}) => ({
  signedPayload: jws(env, {
    notificationType: type, notificationUUID: over.uuid || `uuid-${type}-${Math.random()}`,
    subtype: over.subtype, data: { environment: env === 'prod' ? 'Production' : 'Sandbox',
      signedTransactionInfo: t ? jws(env, t) : undefined,
      signedRenewalInfo: over.renewal ? jws(env, over.renewal) : undefined },
  }),
});

test('config: boots with no Apple env vars — IAP off, one warning, never throws', () => {
  const cfg = loadAppleIapConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.bundleId, BUNDLE);
  assert.match(describeAppleIapConfig(cfg), /Apple IAP is OFF/);
});

test('config: app id turns IAP on; \\n in the .p8 becomes newlines; sandbox env', () => {
  const cfg = loadAppleIapConfig({
    APPLE_APP_ID: '6740000000', APPLE_IAP_KEY_ID: 'K', APPLE_IAP_ISSUER_ID: 'I',
    APPLE_IAP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.productionVerifiable, true);
  assert.equal(cfg.apiKey.privateKey.split('\n').length, 3);
  assert.equal(describeAppleIapConfig(cfg), null);
  assert.equal(loadAppleIapConfig({ APPLE_IAP_ENABLED: 'true', APPLE_IAP_ENV: 'sandbox' }).environment, 'sandbox');
  assert.equal(loadAppleIapConfig({ APPLE_APP_ID: 'abc' }).enabled, false);
});

test('verify: production build with a sandbox purchase falls back to sandbox and stores the environment', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN } } });
  await withServer(s.router, async call => {
    const r = await call('POST', '/verify', 'Alice', { signedTransaction: jws('sandbox', tx()) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { success: true, active: true, plan: 'pro', kind: 'subscription' });
    assert.equal(s.user().userPlan, 'pro');
    assert.equal(s.user().subSource, 'apple');
    assert.equal(s.user().appleEnvironment, 'Sandbox');
  });
});

test('verify: wrong bundleId is rejected', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN } } });
  await withServer(s.router, async call => {
    const r = await call('POST', '/verify', 'Alice', { signedTransaction: jws('prod', tx({ bundleId: 'com.someone.else' })) });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'iap.verification_failed');
    assert.equal(s.user().userPlan, undefined);
  });
});

test('notifications: duplicate notificationUUID is ignored', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN } } });
  await withServer(s.router, async call => {
    const body = note('prod', 'DID_RENEW', tx({ environment: 'Production' }), { uuid: 'same-uuid' });
    assert.equal((await call('POST', '/notifications', null, body)).status, 200);
    assert.equal(s.mirrors.length, 1);
    assert.equal((await call('POST', '/notifications', null, body)).status, 200);
    assert.equal(s.mirrors.length, 1);
    assert.equal(s.db.col('appleNotifications')['same-uuid'].status, 'granted');
  });
});

test('notifications: EXPIRED does not downgrade a user with an active Stripe subscription', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN, userPlan: 'coach', subStatus: 'active', subSource: 'stripe' } } });
  await withServer(s.router, async call => {
    const r = await call('POST', '/notifications', null, note('prod', 'EXPIRED', tx({ expiresDate: NOW - DAY })));
    assert.equal(r.status, 200);
    assert.equal(s.user().userPlan, 'coach');
    assert.equal(s.user().subSource, 'stripe');
    // still mirrored, so the Apple side is recorded as ended
    assert.deepEqual(s.mirrors.map(m => [m.rail, m.plan]), [['apple', 'free']]);
  });
});

test('notifications: REFUND downgrades immediately (revoked)', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN, userPlan: 'pro', subStatus: 'active', subSource: 'apple' } } });
  await withServer(s.router, async call => {
    const r = await call('POST', '/notifications', null, note('prod', 'REFUND', tx({ revocationDate: NOW - 1 })));
    assert.equal(r.status, 200);
    assert.equal(s.user().userPlan, 'free');
    assert.equal(s.mirrors.at(-1).revoked, true);
    assert.equal(s.claims.uid_alice.tier, 'free');
  });
});

test('notifications: billing failure with grace keeps access until grace end; without grace downgrades', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN, userPlan: 'pro', subStatus: 'active', subSource: 'apple' } } });
  await withServer(s.router, async call => {
    await call('POST', '/notifications', null, note('prod', 'DID_FAIL_TO_RENEW', tx({ expiresDate: NOW - DAY }),
      { subtype: 'GRACE_PERIOD', renewal: { gracePeriodExpiresDate: NOW + 6 * DAY } }));
    assert.equal(s.user().userPlan, 'pro');
    assert.equal(s.user().subStatus, 'in_grace');
    assert.equal(s.user().subCurrentPeriodEnd, new Date(NOW + 6 * DAY).toISOString());
    await call('POST', '/notifications', null, note('prod', 'DID_FAIL_TO_RENEW', tx({ expiresDate: NOW - DAY })));
    assert.equal(s.user().userPlan, 'free');
    assert.equal(s.user().subStatus, 'billing_retry');
  });
});

test('notifications: auto-renew off and a pending downgrade are recorded without changing access', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN, userPlan: 'coach', subStatus: 'active', subSource: 'apple' } } });
  await withServer(s.router, async call => {
    await call('POST', '/notifications', null, note('prod', 'DID_CHANGE_RENEWAL_STATUS', tx(), { subtype: 'AUTO_RENEW_DISABLED' }));
    assert.equal(s.user().appleAutoRenew, false);
    await call('POST', '/notifications', null, note('prod', 'DID_CHANGE_RENEWAL_PREF', tx({ productId: 'com.pocketcoach.app.coach.annual' }),
      { subtype: 'DOWNGRADE', renewal: { autoRenewProductId: 'com.pocketcoach.app.pro.annual' } }));
    assert.equal(s.user().appleRenewalPlan, 'pro');
    assert.equal(s.user().userPlan, 'coach');
    assert.equal(s.mirrors.length, 0);
  });
});

test('notifications: TEST is logged only; bad signatures 400; handler errors still 200', async () => {
  const s = setup({ users: { uid_alice: { appleAccountToken: TOKEN } } });
  await withServer(s.router, async call => {
    assert.equal((await call('POST', '/notifications', null, note('sandbox', 'TEST', null))).status, 200);
    assert.equal((await call('POST', '/notifications', null, { signedPayload: 'bad|{}' })).status, 400);
    const orig = s.db.collection;
    s.db.collection = name => name !== 'users' ? orig(name)
      : { ...orig(name), where: () => ({ limit: () => ({ get: async () => { throw new Error('firestore down'); } }) }) };
    const r = await call('POST', '/notifications', null, note('prod', 'DID_RENEW', tx(), { uuid: 'boom' }));
    assert.equal(r.status, 200);
    assert.equal(s.db.col('appleNotifications').boom.status, 'failed');
  });
});

test('status: no secrets', async () => {
  const s = setup();
  await withServer(s.router, async call => {
    const r = await call('GET', '/status');
    assert.deepEqual(r.body, {
      success: true, enabled: true, environment: 'production', bundleId: BUNDLE,
      productIds: ['com.pocketcoach.app.pro.monthly', 'com.pocketcoach.app.pro.annual',
        'com.pocketcoach.app.pro.annual.offseason', 'com.pocketcoach.app.coach.monthly', 'com.pocketcoach.app.coach.annual',
        'com.pocketcoach.app.coach.founding.monthly', 'com.pocketcoach.app.pass.meet', 'com.pocketcoach.app.pass.prep',
        'com.pocketcoach.app.lifetime'],
    });
  });
});

test('actionForNotification / otherRailOutranks', () => {
  assert.equal(actionForNotification('DID_CHANGE_RENEWAL_PREF', 'UPGRADE').kind, 'grant');
  assert.equal(actionForNotification('PRICE_INCREASE').kind, 'ignore');
  const stripeCoach = { subSource: 'stripe', userPlan: 'coach', subStatus: 'active' };
  assert.equal(otherRailOutranks(stripeCoach, { source: 'apple', plan: 'free', status: 'canceled' }), true);
  assert.equal(otherRailOutranks(stripeCoach, { source: 'apple', plan: 'coach', status: 'active' }), false);
  assert.equal(otherRailOutranks({ ...stripeCoach, subStatus: 'canceled' }, { source: 'apple', plan: 'free', status: 'canceled' }), false);
  assert.equal(otherRailOutranks(stripeCoach, { source: 'stripe', plan: 'free', status: 'canceled' }), false);
  // A Stripe event can't wipe a live Apple plan either — unless it has expired.
  const apple = { subSource: 'apple', userPlan: 'pro', subStatus: 'active', subCurrentPeriodEnd: new Date(NOW + DAY).toISOString() };
  assert.equal(otherRailOutranks(apple, { source: 'stripe', plan: 'free', status: 'canceled' }, new Date(NOW)), true);
  assert.equal(otherRailOutranks(apple, { source: 'stripe', plan: 'free', status: 'canceled' }, new Date(NOW + 2 * DAY)), false);
});
