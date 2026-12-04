const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { renderEmail, createResendSender, createAuthEmailRouter, maskEmail } = require('../src/authEmail');

const LINK = 'https://pocketcoach-280c4.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=abc&apiKey=k';

test('renderEmail: reset email has subject, button link, greeting and plain text', () => {
  const { subject, html, text } = renderEmail('passwordReset', { link: LINK, name: 'gael' });
  assert.equal(subject, 'Reset your Pocket Coach password');
  assert.match(html, /Hi gael,/);
  assert.ok(html.includes(LINK.replace(/&/g, '&amp;')), 'link is HTML-escaped in the href');
  assert.match(html, /Choose a new password/);
  assert.match(text, /Choose a new password: https:\/\/pocketcoach/);
  assert.doesNotMatch(html, /undefined/);
});

test('renderEmail: escapes names and falls back to a neutral greeting', () => {
  assert.match(renderEmail('verifyEmail', { link: LINK, name: '<b>x</b>' }).html, /Hi &lt;b&gt;x&lt;\/b&gt;,/);
  assert.match(renderEmail('verifyEmail', { link: LINK }).html, /Hi there,/);
  assert.throws(() => renderEmail('nope', { link: LINK }));
});

test('maskEmail hides most of the local part', () => {
  assert.equal(maskEmail('armanbahali@gmail.com'), 'ar••••••••i@gmail.com');
  assert.equal(maskEmail('abc@x.io'), 'a••@x.io');
  assert.equal(maskEmail('a@x.io'), 'a•@x.io');
  assert.equal(maskEmail('nope'), '');
});

test('createResendSender posts from/reply_to/html/text and surfaces API errors', async () => {
  assert.equal(createResendSender({}), null);
  const calls = [];
  const ok = createResendSender({ apiKey: 'k', fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization }); return { ok: true }; } });
  await ok({ to: 'a@b.co', subject: 's', html: '<p>h</p>', text: 't' });
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].auth, 'Bearer k');
  assert.equal(calls[0].body.from, 'Pocket Coach <armanbahali@pocketcoachcoms.org>');
  assert.equal(calls[0].body.reply_to, 'armanbahali@pocketcoachcoms.org');
  assert.deepEqual(calls[0].body.to, ['a@b.co']);

  const bad = createResendSender({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ message: 'domain not verified' }) }) });
  await assert.rejects(bad({ to: 'a@b.co', subject: 's', html: '', text: '' }), /Resend HTTP 403: domain not verified/);
});

// ── Routes ─────────────────────────────────────────────────────────────────

function fakeDeps({ sendEmail } = {}) {
  const users = { u1: { uid: 'u1', email: 'gael@example.com', customClaims: { username: 'gael' } } };
  const sent = [];
  const fbAuth = {
    async getUser(uid) { return users[uid]; },
    async getUserByEmail(email) {
      const u = Object.values(users).find(x => x.email === email);
      if (!u) { const e = new Error('no user'); e.code = 'auth/user-not-found'; throw e; }
      return u;
    },
    async generatePasswordResetLink(email) { return `${LINK}&for=${email}`; },
    async generateEmailVerificationLink(email) { return `https://x/verify?for=${email}`; },
    async verifyIdToken(token) {
      if (token === 'unverified') return { uid: 'u1', email: 'gael@example.com', email_verified: false, username: 'gael' };
      if (token === 'verified') return { uid: 'u1', email: 'gael@example.com', email_verified: true };
      throw new Error('bad token');
    },
  };
  const db = { collection: () => ({ doc: id => ({ get: async () => ({ exists: id === 'gael', get: () => 'u1' }) }) }) };
  return {
    sent,
    deps: {
      express, fbAuth, db, firebaseEnabled: true, log: { error() {} },
      sendEmail: sendEmail === undefined ? async msg => { sent.push(msg); } : sendEmail,
      sendError: (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } }),
      sendSuccess: (res, status, data) => res.status(status).json({ success: true, ...data }),
    },
  };
}

async function withServer(deps, fn) {
  const app = express();
  app.use(express.json());
  app.use('/auth/email', createAuthEmailRouter(deps));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/auth/email`;
  const post = async (path, body, token) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body || {}),
    });
    return { status: res.status, data: await res.json() };
  };
  try { await fn(post); } finally { server.close(); }
}

test('password-reset by username sends a branded email to the account address', async () => {
  const { deps, sent } = fakeDeps();
  await withServer(deps, async post => {
    const r = await post('/password-reset', { usernameOrEmail: 'Gael' });
    assert.equal(r.status, 200);
    assert.equal(r.data.email, 'ga•l@example.com');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'gael@example.com');
    assert.equal(sent[0].subject, 'Reset your Pocket Coach password');
    assert.match(sent[0].html, /Hi gael,/);
    assert.match(sent[0].text, /for=gael@example\.com/);
  });
});

test('password-reset: unknown username 404s, unknown email looks sent but sends nothing', async () => {
  const { deps, sent } = fakeDeps();
  await withServer(deps, async post => {
    assert.equal((await post('/password-reset', { usernameOrEmail: 'nobody' })).status, 404);
    const r = await post('/password-reset', { usernameOrEmail: 'stranger@example.com' });
    assert.equal(r.status, 200);
    assert.equal(r.data.sent, true);
    assert.equal(sent.length, 0);
    assert.equal((await post('/password-reset', { usernameOrEmail: '' })).status, 422);
  });
});

test('password-reset: 503 email.unavailable without a sender, 502 when sending fails', async () => {
  await withServer(fakeDeps({ sendEmail: null }).deps, async post => {
    const r = await post('/password-reset', { usernameOrEmail: 'gael' });
    assert.equal(r.status, 503);
    assert.equal(r.data.error.code, 'email.unavailable');
  });
  await withServer(fakeDeps({ sendEmail: async () => { throw new Error('boom'); } }).deps, async post => {
    const r = await post('/password-reset', { usernameOrEmail: 'gael@example.com' });
    assert.equal(r.status, 502);
    assert.equal(r.data.error.code, 'email.send_failed');
  });
});

test('verification: needs a token, sends to unverified users, skips verified ones', async () => {
  const { deps, sent } = fakeDeps();
  await withServer(deps, async post => {
    assert.equal((await post('/verification')).status, 401);
    assert.equal((await post('/verification', {}, 'garbage')).status, 401);

    const done = await post('/verification', {}, 'verified');
    assert.equal(done.data.alreadyVerified, true);
    assert.equal(sent.length, 0);

    const r = await post('/verification', {}, 'unverified');
    assert.equal(r.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, 'Confirm your email for Pocket Coach');
    assert.match(sent[0].html, /Confirm email address/);
  });
});
