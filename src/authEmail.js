// Branded account emails (password reset, email verification) sent by us
// instead of Firebase Auth's built-in mailer.
//
// Why: Firebase locks template edits on this project ("Email template
// updates are currently unavailable"), so its emails are stuck on the plain
// default text from noreply@pocketcoach-280c4.firebaseapp.com. The Admin SDK
// still mints the same one-time links (generatePasswordResetLink /
// generateEmailVerificationLink); we wrap them in our own message and send it
// through Resend from the pocketcoachcoms.org domain.
//
// Config (all optional; without RESEND_API_KEY the routes answer 503
// email.unavailable and the app falls back to Firebase's own emails):
//   RESEND_API_KEY            secret, already declared for moderation alerts
//   AUTH_EMAIL_FROM           sender, default "Pocket Coach <armanbahali@pocketcoachcoms.org>"
//   AUTH_EMAIL_REPLY_TO       reply-to, default the sender address
//   AUTH_EMAIL_CONTINUE_URL   where Firebase's action page sends people after
//                             they finish (must be an authorized domain)
const { renderLayout, textFooter, escapeHtml, paragraph, button, smallText, divider, BRAND } = require('./emailLayout');

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'Pocket Coach <armanbahali@pocketcoachcoms.org>';
// Same rule as server.js's USERNAME_RE.
const USERNAME_RE = /^[a-zA-Z0-9_.-]{2,64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// "armanbahali@gmail.com" -> "ar•••••••i@gmail.com": enough for someone to
// recognise their own inbox without handing the full address to anyone who
// types a username.
function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '';
  if (local.length <= 3) return `${local[0]}${'•'.repeat(local.length - 1 || 1)}@${domain}`;
  return `${local.slice(0, 2)}${'•'.repeat(Math.min(local.length - 3, 8))}${local.slice(-1)}@${domain}`;
}

const COPY = {
  passwordReset: {
    subject: 'Reset your Pocket Coach password',
    preheader: 'Use this link to choose a new password. It expires in 1 hour.',
    heading: 'Reset your password',
    intro: 'We got a request to reset the password for your Pocket Coach account. Tap the button below to choose a new one.',
    button: 'Choose a new password',
    expiry: 'This link expires in 1 hour and can only be used once.',
    ignore: "Didn't ask for this? You can safely ignore this email. Your password won't change.",
  },
  verifyEmail: {
    subject: 'Confirm your email for Pocket Coach',
    preheader: 'One tap to confirm your email and finish setting up your account.',
    heading: 'Confirm your email',
    intro: 'Welcome to Pocket Coach! Confirm your email address so you can sign in, sync your training and get help if you ever lose access.',
    button: 'Confirm email address',
    expiry: 'This link expires in 3 days.',
    ignore: "Didn't create a Pocket Coach account? You can ignore this email and nothing will happen.",
  },
};

function renderEmail(kind, { link, name } = {}) {
  const c = COPY[kind];
  if (!c) throw new Error(`Unknown email kind: ${kind}`);
  const safeLink = escapeHtml(link);
  const blocks = [
    paragraph(c.intro, { margin: '0 0 28px' }),
    button(c.button, link, { margin: '0 0 28px' }),
    smallText(c.expiry, { margin: '0 0 20px' }),
    paragraph('Button not working? Paste this link into your browser:', { size: 13, color: '#7a847e', margin: '0 0 6px' }),
    `<p style="margin:0 0 24px;font-size:13px;line-height:1.5;word-break:break-all;"><a href="${safeLink}" style="color:${BRAND};">${safeLink}</a></p>`,
    divider(),
    smallText(c.ignore, { margin: '0' }),
  ].join('\n        ');

  const html = renderLayout({
    title: c.subject,
    preheader: c.preheader,
    heading: c.heading,
    greeting: name ? `Hi ${name},` : 'Hi there,',
    blocks,
  });

  const text = [
    c.heading,
    '',
    name ? `Hi ${name},` : 'Hi there,',
    '',
    c.intro,
    '',
    `${c.button}: ${link}`,
    '',
    c.expiry,
    '',
    c.ignore,
  ].join('\n') + '\n' + textFooter();

  return { subject: c.subject, html, text };
}

// Sends through Resend's HTTP API. Each message may override `from` and add
// `headers` (List-Unsubscribe for lifecycle emails) and `tags`.
function createResendSender({ apiKey, from = DEFAULT_FROM, replyTo, fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey) return null;
  const sender = from || DEFAULT_FROM;
  const reply = replyTo || (sender.match(/<([^>]+)>/)?.[1] ?? sender);
  return async function sendEmail({ to, subject, html, text, from: fromOverride, headers, tags }) {
    const body = { from: fromOverride || sender, to: [to], reply_to: reply, subject, html, text };
    if (headers && Object.keys(headers).length) body.headers = headers;
    if (Array.isArray(tags) && tags.length) body.tags = tags;
    const res = await fetchImpl(RESEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json())?.message || ''; } catch { /* non-JSON */ }
      throw new Error(`Resend HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
  };
}

// Routes, mounted at /auth/email:
//   POST /password-reset  { usernameOrEmail }  public
//   POST /verification    Bearer Firebase ID token (unverified is fine)
function createAuthEmailRouter({ express, fbAuth, db, firebaseEnabled, sendEmail, sendError, sendSuccess, continueUrl, log = console }) {
  const router = express.Router();
  const actionSettings = continueUrl ? { url: continueUrl } : undefined;

  function ready(res) {
    if (!firebaseEnabled) { sendError(res, 503, 'auth.firebase_disabled', 'Firebase auth is not configured.'); return false; }
    if (!sendEmail) { sendError(res, 503, 'email.unavailable', 'Email sending is not configured.'); return false; }
    return true;
  }

  async function nameFor(user) {
    return user?.customClaims?.username || user?.displayName || '';
  }

  router.post('/password-reset', async (req, res) => {
    if (!ready(res)) return;
    const input = typeof req.body?.usernameOrEmail === 'string' ? req.body.usernameOrEmail.trim() : '';
    if (!input) return sendError(res, 422, 'auth.missing_identifier', 'Enter your username or email.');

    let user = null;
    try {
      if (input.includes('@')) {
        if (!EMAIL_RE.test(input)) return sendError(res, 422, 'auth.invalid_email', 'That email address doesn’t look right.');
        try { user = await fbAuth.getUserByEmail(input); } catch (err) {
          if (err.code !== 'auth/user-not-found') throw err;
        }
        // Unknown email: answer the same as a known one so this can't be
        // used to test which addresses have accounts.
        if (!user) return sendSuccess(res, 200, { sent: true, email: maskEmail(input) });
      } else {
        // Usernames already resolve publicly (POST /auth/email-for-username),
        // so an unknown one gets the same 404 the app has always shown.
        if (!USERNAME_RE.test(input)) return sendError(res, 404, 'auth.unknown_username', 'No account found for that username.');
        const snap = await db.collection('usernames').doc(input.toLowerCase()).get();
        if (!snap.exists) return sendError(res, 404, 'auth.unknown_username', 'No account found for that username.');
        user = await fbAuth.getUser(snap.get('uid'));
        if (!user?.email) return sendError(res, 404, 'auth.unknown_username', 'No account found for that username.');
      }

      const link = await fbAuth.generatePasswordResetLink(user.email, actionSettings);
      await sendEmail({ to: user.email, ...renderEmail('passwordReset', { link, name: await nameFor(user) }) });
      return sendSuccess(res, 200, { sent: true, email: maskEmail(user.email) });
    } catch (err) {
      log.error('[auth-email] password reset failed:', err.message);
      return sendError(res, 502, 'email.send_failed', 'Could not send the reset email. Try again in a minute.');
    }
  });

  router.post('/verification', async (req, res) => {
    if (!ready(res)) return;
    const token = (req.headers.authorization || '').split(' ')[1];
    if (!token) return sendError(res, 401, 'auth.missing_token', 'Authorization token is required.');

    let decoded;
    try { decoded = await fbAuth.verifyIdToken(token); } catch {
      return sendError(res, 401, 'auth.invalid_token', 'Token invalid or expired. Please re-authenticate.');
    }
    if (!decoded.email) return sendError(res, 422, 'auth.no_email', 'This account has no email address.');
    if (decoded.email_verified) return sendSuccess(res, 200, { sent: false, alreadyVerified: true });

    try {
      const user = await fbAuth.getUser(decoded.uid);
      const link = await fbAuth.generateEmailVerificationLink(decoded.email, actionSettings);
      const name = decoded.username || await nameFor(user);
      await sendEmail({ to: decoded.email, ...renderEmail('verifyEmail', { link, name }) });
      return sendSuccess(res, 200, { sent: true, email: maskEmail(decoded.email) });
    } catch (err) {
      log.error('[auth-email] verification failed:', err.message);
      return sendError(res, 502, 'email.send_failed', 'Could not send the verification email. Try again in a minute.');
    }
  });

  return router;
}

module.exports = { renderEmail, createResendSender, createAuthEmailRouter, maskEmail, DEFAULT_FROM, EMAIL_RE };
