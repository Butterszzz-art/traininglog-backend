// Which optional emails a user gets, and the one-click unsubscribe links in
// them.
//
// Stored on users/{uid}.emailPrefs:
//   { weeklyRecap, monthlySummary, reminders, coachAlerts,   // booleans
//     updatedAt, source }    // source: 'signup' | 'settings' | 'unsubscribe'
//
// Consent (EU / NL users, ePrivacy + GDPR): the weekly recap, the monthly
// summary and "we miss you" reminders are opt-in. A category the user never
// set is OFF unless they ticked the marketing box at signup
// (users/{uid}.consents.marketingEmails === true, recorded by
// /auth/signup-complete). Coach alerts ("a new client joined") are service
// emails about the coach's own account, so they default ON but can still be
// switched off. The welcome email is transactional and always sent once.
//
// Unsubscribe tokens are HMAC-signed and never expire (a link in a year-old
// email must still work): `<uid b64url>.<category>.<sig>`. They only switch
// emails off, so a leaked token can't do more than that.
'use strict';

const crypto = require('crypto');

const MARKETING = ['weeklyRecap', 'monthlySummary', 'reminders'];
const CATEGORIES = [...MARKETING, 'coachAlerts'];
const DEFAULT_ON = new Set(['coachAlerts']);
const LABELS = {
  weeklyRecap: 'weekly recap emails',
  monthlySummary: 'monthly summary emails',
  reminders: 'reminder emails',
  coachAlerts: 'new-client emails',
  all: 'all optional Pocket Coach emails',
};

/** Effective preferences for a users/{uid} doc's data. */
function resolvePrefs(userData = {}) {
  const stored = userData.emailPrefs && typeof userData.emailPrefs === 'object' ? userData.emailPrefs : {};
  const optedInAtSignup = userData.consents?.marketingEmails === true;
  const out = {};
  for (const c of CATEGORIES) {
    if (typeof stored[c] === 'boolean') out[c] = stored[c];
    else out[c] = DEFAULT_ON.has(c) || (MARKETING.includes(c) && optedInAtSignup);
  }
  return out;
}

function allows(userData, category) {
  return resolvePrefs(userData)[category] === true;
}

// Only known booleans survive; anything else in the body is ignored.
function sanitizePatch(body) {
  const patch = {};
  for (const c of CATEGORIES) if (typeof body?.[c] === 'boolean') patch[c] = body[c];
  return patch;
}

// ── Signed unsubscribe tokens ──────────────────────────────────────────────

const b64url = buf => Buffer.from(buf).toString('base64url');

function sign(secret, uid, category) {
  return crypto.createHmac('sha256', secret).update(`email-unsub:v1:${uid}:${category}`).digest('base64url').slice(0, 32);
}

function createUnsubscribeToken(secret, uid, category) {
  if (!secret) throw new Error('Unsubscribe secret missing');
  if (category !== 'all' && !CATEGORIES.includes(category)) throw new Error(`Unknown email category: ${category}`);
  return `${b64url(uid)}.${category}.${sign(secret, uid, category)}`;
}

function verifyUnsubscribeToken(secret, token) {
  if (!secret || typeof token !== 'string' || token.length > 400) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [uidPart, category, sig] = parts;
  if (category !== 'all' && !CATEGORIES.includes(category)) return null;
  let uid;
  try { uid = Buffer.from(uidPart, 'base64url').toString('utf8'); } catch { return null; }
  if (!uid || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return null;
  const expected = sign(secret, uid, category);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { uid, category };
}

function unsubscribeUrl(apiBase, secret, uid, category) {
  return `${String(apiBase).replace(/\/+$/, '')}/email/unsubscribe?t=${encodeURIComponent(createUnsubscribeToken(secret, uid, category))}`;
}

// RFC 8058 one-click headers: mail apps POST "List-Unsubscribe=One-Click"
// to the URL. The mailto fallback is for clients that don't do one-click.
function listUnsubscribeHeaders(url, mailto) {
  const parts = [`<${url}>`];
  if (mailto) parts.push(`<mailto:${mailto}?subject=unsubscribe>`);
  return { 'List-Unsubscribe': parts.join(', '), 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

async function applyUnsubscribe(db, FieldValue, { uid, category }) {
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) return false; // deleted account: nothing left to email
  const off = category === 'all' ? Object.fromEntries(CATEGORIES.map(c => [c, false])) : { [category]: false };
  await ref.set({ emailPrefs: { ...off, updatedAt: FieldValue.serverTimestamp(), source: 'unsubscribe' } }, { merge: true });
  return true;
}

// ── Routes ─────────────────────────────────────────────────────────────────

// Mounted at /email (public, token-authenticated):
//   GET  /unsubscribe?t=…   confirm page; changes nothing (link scanners
//                           and prefetchers open GET links)
//   POST /unsubscribe?t=…   one-click (RFC 8058) or the page's button;
//                           body scope=all widens it to every category
function createUnsubscribeRouter({ express, db, FieldValue, secret, renderPage, log = console }) {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: '2kb' }));

  // helmet()'s default CSP blocks the logo (img-src 'self'); this page only
  // needs inline styles, the logo and posting back to itself.
  const CSP = "default-src 'none'; img-src https://pocketcoachcoms.org; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
  const page = (res, status, opts) => res.status(status).type('html')
    .set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'X-Robots-Tag': 'noindex' })
    .send(renderPage(opts));

  router.get('/unsubscribe', (req, res) => {
    const parsed = verifyUnsubscribeToken(secret, String(req.query.t || ''));
    if (!parsed) return page(res, 400, { state: 'invalid' });
    return page(res, 200, { state: 'confirm', category: parsed.category, token: String(req.query.t), label: LABELS[parsed.category] });
  });

  router.post('/unsubscribe', async (req, res) => {
    const token = String(req.query.t || req.body?.t || '');
    const parsed = verifyUnsubscribeToken(secret, token);
    if (!parsed) return page(res, 400, { state: 'invalid' });
    const category = req.body?.scope === 'all' ? 'all' : parsed.category;
    try {
      await applyUnsubscribe(db, FieldValue, { uid: parsed.uid, category });
      log.info?.(`[email] unsubscribed ${parsed.uid} from ${category}`);
      return page(res, 200, { state: 'done', category, label: LABELS[category], token });
    } catch (err) {
      log.error('[email] unsubscribe failed:', err.message);
      return page(res, 500, { state: 'error' });
    }
  });

  return router;
}

// Mounted at /api/email-preferences behind authenticateToken:
//   GET  → { prefs }
//   PUT  { weeklyRecap?, monthlySummary?, reminders?, coachAlerts? } → { prefs }
function createPreferencesRouter({ express, db, FieldValue, resolveUid, sendError, sendSuccess, log = console }) {
  const router = express.Router();

  async function uidOr404(req, res) {
    const uid = await resolveUid(req.user);
    if (!uid) { sendError(res, 409, 'email.not_migrated', 'Email settings need a migrated account.'); return null; }
    return uid;
  }

  router.get('/', async (req, res) => {
    try {
      const uid = await uidOr404(req, res); if (!uid) return;
      const snap = await db.collection('users').doc(uid).get();
      return sendSuccess(res, 200, { prefs: resolvePrefs(snap.exists ? snap.data() : {}) });
    } catch (err) {
      log.error('[email] GET preferences failed:', err.message);
      return sendError(res, 500, 'email.server_error', 'Could not load email settings.');
    }
  });

  router.put('/', async (req, res) => {
    const patch = sanitizePatch(req.body);
    if (!Object.keys(patch).length) return sendError(res, 422, 'email.invalid_payload', 'Nothing to update.');
    try {
      const uid = await uidOr404(req, res); if (!uid) return;
      const ref = db.collection('users').doc(uid);
      // Write every category so the stored record is the user's explicit
      // choice from now on, not a mix of choices and defaults.
      const current = resolvePrefs((await ref.get()).data() || {});
      const next = { ...current, ...patch };
      await ref.set({ emailPrefs: { ...next, updatedAt: FieldValue.serverTimestamp(), source: 'settings' } }, { merge: true });
      return sendSuccess(res, 200, { prefs: next });
    } catch (err) {
      log.error('[email] PUT preferences failed:', err.message);
      return sendError(res, 500, 'email.server_error', 'Could not save email settings.');
    }
  });

  return router;
}

module.exports = {
  MARKETING, CATEGORIES, LABELS,
  resolvePrefs, allows, sanitizePatch,
  createUnsubscribeToken, verifyUnsubscribeToken, unsubscribeUrl, listUnsubscribeHeaders, applyUnsubscribe,
  createUnsubscribeRouter, createPreferencesRouter,
};
