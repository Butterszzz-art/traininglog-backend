// Apple In-App Purchase — the iOS payment rail (Stripe stays for web/Android).
//
// Apple Guideline 3.1.1: digital subscriptions sold inside the iOS app must
// use StoreKit. The app (src/js/payments.js in TrainingLog-mobile) buys with
// @capgo/native-purchases, then sends the StoreKit 2 signed transaction here.
// Both rails converge on applyEntitlement() in server.js.
//
// Routes (mounted at /api/iap/apple):
//   GET  /account-token   (auth)  the UUID the app passes to StoreKit as
//                                 appAccountToken — Apple requires a UUID, and
//                                 Firebase uids aren't, so each user gets one
//                                 stored as users/{uid}.appleAccountToken
//   POST /verify          (auth)  { signedTransaction } right after a purchase
//                                 or restore; grants the plan immediately
//   POST /notifications   (none)  App Store Server Notifications V2 — renewals,
//                                 expiries, refunds; idempotent on
//                                 appleNotifications/{notificationUUID}
//   GET  /status          (none)  { enabled, environment, bundleId, productIds }
//
// Verification: every JWS is checked up to Apple Root CA - G3 by Apple's own
// library. Production AND sandbox are accepted (production first) — App
// Review and TestFlight always buy in the sandbox, so a production-only
// backend fails review.
const express = require('express');
const crypto = require('crypto');

// The off-season product (PAY2-10 D) is Pro annual at the same level in the
// same group; its introductory offer (pay up front, 1 year) is the
// first-year price. Buying it marks the off-season offer redeemed.
const PRODUCT_PLAN_MAP = {
  'com.pocketcoach.app.pro.monthly':   { plan: 'pro',   billingCycle: 'monthly', kind: 'subscription' },
  'com.pocketcoach.app.pro.annual':    { plan: 'pro',   billingCycle: 'annual',  kind: 'subscription' },
  'com.pocketcoach.app.pro.annual.offseason': { plan: 'pro', billingCycle: 'annual', kind: 'subscription', offer: 'offseason' },
  'com.pocketcoach.app.coach.monthly': { plan: 'coach', billingCycle: 'monthly', kind: 'subscription' },
  'com.pocketcoach.app.coach.annual':  { plan: 'coach', billingCycle: 'annual',  kind: 'subscription' },
};

// Builds one SignedDataVerifier per environment we accept, production first.
// Production needs the app's numeric Apple ID (App Store Connect → App
// Information → Apple ID), so until APPLE_APP_ID is set only sandbox
// purchases verify. environment 'sandbox' (APPLE_IAP_ENV) skips production.
function createAppleVerifiers({ SignedDataVerifier, Environment, rootCertificates, bundleId, appAppleId, environment = 'production' }) {
  const verifiers = [];
  if (appAppleId && environment !== 'sandbox') {
    verifiers.push(new SignedDataVerifier(rootCertificates, true, Environment.PRODUCTION, bundleId, Number(appAppleId)));
  }
  verifiers.push(new SignedDataVerifier(rootCertificates, true, Environment.SANDBOX, bundleId));
  return verifiers;
}

// Tries each verifier in turn (production first); the first that accepts the
// JWS wins. A production verifier refuses sandbox data with an environment
// error, so App Review's sandbox purchases fall through to the sandbox one.
// Throws the last error if none accept it.
async function verifyWithAny(verifiers, method, jws) {
  let lastErr = new Error('No Apple verifiers configured');
  for (const verifier of verifiers) {
    try {
      return await verifier[method](jws);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// What an App Store Server Notification V2 means for access:
//   grant      the transaction's plan, until its expiresDate
//   grace      billing failed but Apple's grace period keeps access
//   downgrade  back to free (revoked: refunded/revoked, ends at once)
//   record     no access change; store auto-renew / next-plan state
//   ignore     nothing to do (TEST, price notices, …)
const GRANT_TYPES = new Set(['SUBSCRIBED', 'DID_RENEW', 'OFFER_REDEEMED', 'RENEWAL_EXTENDED']);
function actionForNotification(notificationType, subtype) {
  if (GRANT_TYPES.has(notificationType)) return { kind: 'grant' };
  if (notificationType === 'DID_CHANGE_RENEWAL_PREF') {
    // UPGRADE takes effect immediately (the transaction is the new product);
    // a downgrade waits for the next renewal.
    return subtype === 'UPGRADE' ? { kind: 'grant' } : { kind: 'record', what: 'renewal_pref' };
  }
  if (notificationType === 'DID_CHANGE_RENEWAL_STATUS') return { kind: 'record', what: 'renewal_status' };
  if (notificationType === 'DID_FAIL_TO_RENEW') {
    return subtype === 'GRACE_PERIOD' ? { kind: 'grace' } : { kind: 'downgrade', status: 'billing_retry' };
  }
  if (notificationType === 'EXPIRED' || notificationType === 'GRACE_PERIOD_EXPIRED') {
    return { kind: 'downgrade', status: 'canceled' };
  }
  if (notificationType === 'REFUND' || notificationType === 'REVOKE') {
    return { kind: 'downgrade', status: 'canceled', revoked: true };
  }
  return { kind: 'ignore' };
}

// Older shape, kept for callers/tests: the entitlement change for a type.
function entitlementFromNotification(notificationType, subtype) {
  const a = actionForNotification(notificationType, subtype);
  if (a.kind === 'downgrade') return { plan: 'free', status: a.status, ...(a.revoked ? { revoked: true } : {}) };
  if (a.kind === 'grace') return { status: 'in_grace' };
  return { status: 'active' };
}

function isTransactionActive(tx, nowMs) {
  if (tx.revocationDate) return false;
  return !tx.expiresDate || Number(tx.expiresDate) > nowMs;
}

function isoOrNull(ms) {
  return ms ? new Date(Number(ms)).toISOString() : null;
}

function createAppleIapRouter({
  db, enabled, verifiers, applyEntitlement, resolveUid, authenticate, sendError, sendSuccess,
  bundleId = null, environment = 'production',
  productPlanMap = PRODUCT_PLAN_MAP, now = () => Date.now(), randomUUID = () => crypto.randomUUID(),
  markOfferRedeemed = async () => {}, log = console,
}) {
  const router = express.Router();
  const users = () => db.collection('users');
  const ready = () => enabled && verifiers.length > 0;

  // An offer product (off-season) was bought: record it. Never fails the
  // purchase itself.
  async function redeemOffer(uid, mapped, tx) {
    if (!mapped.offer) return;
    try {
      await markOfferRedeemed({ uid, offer: mapped.offer, via: 'apple', ref: String(tx.originalTransactionId || '') });
    } catch (err) {
      log.warn('[Apple IAP] could not mark offer redeemed:', err.message);
    }
  }

  async function callerUid(req) {
    return req.user?.uid || (await resolveUid(req.user?.username)) || null;
  }

  async function uidForTransaction(tx) {
    if (tx.appAccountToken) {
      const snap = await users().where('appleAccountToken', '==', String(tx.appAccountToken).toLowerCase()).limit(1).get();
      if (!snap.empty) return snap.docs[0].id;
    }
    if (tx.originalTransactionId) {
      const snap = await users().where('appleOriginalTransactionId', '==', String(tx.originalTransactionId)).limit(1).get();
      if (!snap.empty) return snap.docs[0].id;
    }
    return null;
  }

  // The signature check already pins the bundle; this makes the rule explicit
  // and catches a misconfigured verifier.
  function wrongBundle(tx) {
    return Boolean(bundleId && tx && tx.bundleId && tx.bundleId !== bundleId);
  }

  // GET /status — no secrets; for the app and for debugging.
  router.get('/status', (_req, res) => sendSuccess(res, 200, {
    enabled: ready(),
    environment,
    bundleId,
    productIds: Object.keys(productPlanMap),
  }));

  // GET /account-token — creates the user's token on first use.
  router.get('/account-token', authenticate, async (req, res) => {
    if (!ready()) return sendError(res, 503, 'iap.apple_disabled', 'In-app purchases aren’t available yet.');
    try {
      const uid = await callerUid(req);
      if (!uid) return sendError(res, 400, 'iap.no_account', 'No account found for this session.');
      const ref = users().doc(uid);
      const snap = await ref.get();
      let token = snap.exists ? snap.get('appleAccountToken') : null;
      if (!token) {
        token = randomUUID().toLowerCase();
        await ref.set({ appleAccountToken: token }, { merge: true });
      }
      return sendSuccess(res, 200, { appAccountToken: token });
    } catch (err) {
      log.error('[Apple IAP] account-token failed:', err.message);
      return sendError(res, 500, 'iap.server_error', 'Could not start the purchase.');
    }
  });

  // POST /verify — { signedTransaction }. Only grants access for a live
  // transaction bought by THIS account (its appAccountToken), so one person
  // can't share a receipt to unlock someone else's account.
  router.post('/verify', authenticate, async (req, res) => {
    if (!ready()) return sendError(res, 503, 'iap.apple_disabled', 'In-app purchases aren’t available yet.');
    const { signedTransaction } = req.body || {};
    if (!signedTransaction) return sendError(res, 400, 'iap.missing_transaction', 'signedTransaction is required.');

    let tx;
    try {
      tx = await verifyWithAny(verifiers, 'verifyAndDecodeTransaction', signedTransaction);
    } catch (err) {
      log.error('[Apple IAP] Transaction verification failed:', err.message);
      return sendError(res, 400, 'iap.verification_failed', 'Could not verify the purchase with Apple.');
    }
    if (wrongBundle(tx)) {
      log.error(`[Apple IAP] Transaction for bundle "${tx.bundleId}" refused.`);
      return sendError(res, 400, 'iap.verification_failed', 'Could not verify the purchase with Apple.');
    }

    try {
      const mapped = productPlanMap[tx.productId];
      if (!mapped) return sendError(res, 400, 'iap.unknown_product', 'Unrecognized product.');

      const uid = await callerUid(req);
      if (!uid) return sendError(res, 400, 'iap.no_account', 'No account found for this session.');
      const snap = await users().doc(uid).get();
      const token = snap.exists ? snap.get('appleAccountToken') : null;
      if (!token || String(tx.appAccountToken || '').toLowerCase() !== token) {
        return sendError(res, 403, 'iap.account_mismatch',
          'This subscription was bought from a different Pocket Coach account. Sign in to that account to use it.');
      }

      if (!isTransactionActive(tx, now())) {
        return sendSuccess(res, 200, { active: false, plan: snap.get('userPlan') || 'free' });
      }

      await applyEntitlement({
        uid, plan: mapped.plan, status: 'active', billingCycle: mapped.billingCycle,
        periodEnd: isoOrNull(tx.expiresDate),
        source: 'apple', sourceCustomerId: String(tx.originalTransactionId || ''),
        extraFields: { appleEnvironment: tx.environment || null },
      });
      await redeemOffer(uid, mapped, tx);
      return sendSuccess(res, 200, { active: true, plan: mapped.plan });
    } catch (err) {
      log.error('[Apple IAP] verify failed:', err.message);
      return sendError(res, 500, 'iap.server_error', 'Could not apply the purchase.');
    }
  });

  // Marks a notification seen. false when it was seen before (Apple resends
  // until it gets a 2xx, and may send the same one twice).
  async function claimNotification(uuid, meta) {
    if (!uuid) return true;
    const ref = db.collection('appleNotifications').doc(String(uuid));
    try {
      await ref.create({ ...meta, receivedAt: new Date(now()).toISOString(), status: 'processing' });
      return true;
    } catch (err) {
      if (err && (err.code === 6 || err.code === 'already-exists' || /already exists/i.test(err.message || ''))) return false;
      throw err;
    }
  }

  function finishNotification(uuid, fields) {
    if (!uuid) return Promise.resolve();
    return db.collection('appleNotifications').doc(String(uuid)).set(fields, { merge: true })
      .catch(err => log.warn('[Apple IAP] could not record notification result:', err.message));
  }

  async function handleNotification(notification, tx, renewal) {
    const type = notification.notificationType;
    const subtype = notification.subtype || null;
    const action = actionForNotification(type, subtype);
    if (action.kind === 'ignore') {
      log.log(`[Apple IAP] ${type}${subtype ? '/' + subtype : ''}: nothing to do.`);
      return 'ignored';
    }
    if (!tx || !tx.productId) return 'no_transaction';
    if (wrongBundle(tx)) {
      log.error(`[Apple IAP] ${type} for bundle "${tx.bundleId}" ignored.`);
      return 'wrong_bundle';
    }
    const mapped = productPlanMap[tx.productId];
    if (!mapped) {
      log.warn(`[Apple IAP] Unrecognized productId "${tx.productId}".`);
      return 'unknown_product';
    }
    const uid = await uidForTransaction(tx);
    if (!uid) {
      log.warn(`[Apple IAP] ${type}: no account for transaction ${tx.originalTransactionId}.`);
      return 'no_account';
    }
    const environment = tx.environment || notification.data?.environment || null;
    const base = { uid, billingCycle: mapped.billingCycle, source: 'apple', sourceCustomerId: String(tx.originalTransactionId || '') };

    if (action.kind === 'record') {
      const fields = { appleEnvironment: environment };
      if (action.what === 'renewal_status') {
        fields.appleAutoRenew = subtype ? subtype === 'AUTO_RENEW_ENABLED' : renewal ? renewal.autoRenewStatus === 1 : null;
      } else {
        const next = renewal && productPlanMap[renewal.autoRenewProductId];
        fields.appleRenewalPlan = next ? next.plan : null;
        fields.appleRenewalBillingCycle = next ? next.billingCycle : null;
      }
      await users().doc(uid).set(fields, { merge: true });
      return 'recorded';
    }

    if (action.kind === 'grant') {
      if (!isTransactionActive(tx, now())) return 'inactive';
      await applyEntitlement({
        ...base, plan: mapped.plan, status: 'active', periodEnd: isoOrNull(tx.expiresDate),
        extraFields: { appleEnvironment: environment, appleRenewalPlan: null, appleRenewalBillingCycle: null },
      });
      if (type === 'SUBSCRIBED') await redeemOffer(uid, mapped, tx);
      return 'granted';
    }

    if (action.kind === 'grace') {
      const graceEnd = Number((renewal && renewal.gracePeriodExpiresDate) || tx.expiresDate || 0);
      if (graceEnd && graceEnd <= now()) {
        await applyEntitlement({ ...base, plan: 'free', status: 'billing_retry', extraFields: { appleEnvironment: environment } });
        return 'downgraded';
      }
      await applyEntitlement({
        ...base, plan: mapped.plan, status: 'in_grace', periodEnd: isoOrNull(graceEnd),
        extraFields: { appleEnvironment: environment },
      });
      return 'grace';
    }

    // downgrade
    await applyEntitlement({
      ...base, plan: 'free', status: action.status, revoked: action.revoked === true,
      extraFields: { appleEnvironment: environment },
    });
    return 'downgraded';
  }

  // POST /notifications — App Store Server Notifications V2. 400 only when the
  // signature fails; every verified payload gets 200 (errors are logged and
  // recorded on appleNotifications/{uuid}) so Apple doesn't keep resending.
  router.post('/notifications', async (req, res) => {
    if (!ready()) {
      log.warn('[Apple IAP] Notification received but IAP is not enabled/configured — ignoring.');
      return res.status(503).send('Apple IAP not configured');
    }
    const signedPayload = req.body?.signedPayload;
    if (!signedPayload) return res.status(400).send('Missing signedPayload');

    let notification;
    let tx = null;
    let renewal = null;
    try {
      notification = await verifyWithAny(verifiers, 'verifyAndDecodeNotification', signedPayload);
      const data = notification.data || {};
      if (data.signedTransactionInfo) {
        tx = await verifyWithAny(verifiers, 'verifyAndDecodeTransaction', data.signedTransactionInfo);
      }
      if (data.signedRenewalInfo) {
        renewal = await verifyWithAny(verifiers, 'verifyAndDecodeRenewalInfo', data.signedRenewalInfo);
      }
    } catch (err) {
      log.error('[Apple IAP] Notification verification failed:', err.message);
      return res.status(400).send('Invalid notification');
    }

    const type = notification.notificationType;
    const uuid = notification.notificationUUID || null;
    if (type === 'TEST') {
      log.log(`[Apple IAP] TEST notification received (${notification.data?.environment || 'unknown'} environment).`);
      return res.status(200).send();
    }

    try {
      const fresh = await claimNotification(uuid, {
        type, subtype: notification.subtype || null,
        environment: notification.data?.environment || null,
        originalTransactionId: tx ? String(tx.originalTransactionId || '') : null,
      });
      if (!fresh) {
        log.log(`[Apple IAP] Duplicate notification ${uuid} (${type}) ignored.`);
        return res.status(200).send();
      }
      const result = await handleNotification(notification, tx, renewal);
      await finishNotification(uuid, { status: result });
    } catch (err) {
      log.error(`[Apple IAP] Failed handling ${type}:`, err.message);
      await finishNotification(uuid, { status: 'failed', error: String(err.message || err).slice(0, 500) });
    }
    return res.status(200).send();
  });

  return router;
}

module.exports = {
  createAppleIapRouter, createAppleVerifiers, verifyWithAny, entitlementFromNotification,
  actionForNotification, isTransactionActive, PRODUCT_PLAN_MAP,
};
