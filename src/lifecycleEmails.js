// Customer lifecycle emails, on the same branded layout and Resend sender as
// the account emails (src/emailLayout.js, src/authEmail.js):
//
//   welcome         once, after /auth/signup-complete (transactional)
//   weekly recap    Mondays, last Monday–Sunday            (opt-in: weeklyRecap)
//   we miss you     instead of the recap after 4+ idle weeks,
//                   at most once a month, 3 times in a row  (opt-in: reminders)
//   monthly summary 1st of the month, last month vs the one before
//                                                           (opt-in: monthlySummary)
//   new client      to a coach when a client joins          (coachAlerts, default on)
//
// Not here on purpose: payment receipts. Stripe Checkout already emails
// receipts/invoices (invoice_creation in src/stripePurchases.js, Stripe's
// own subscription emails) and Apple sends its own for in-app purchases.
//
// Idempotency: every send first creates users/{uid}/emailLog/{key} with
// create(), which fails when the doc exists, so a retried or doubled
// scheduler run never sends the same email twice. Keys: welcome,
// weekly-<monday>, monthly-<yyyy-mm>, reengage-<yyyy-mm>,
// coach-client-<clientUid>. A failed send deletes its claim so the next run
// can try again. The log goes with the account (recursiveDelete of users/{uid}).
//
// Without RESEND_API_KEY nothing is sent: each email is logged instead (like
// src/moderationEmail.js), and the emailLog records status 'logged'.
'use strict';

const L = require('./emailLayout');
const prefs = require('./emailPrefs');
const S = require('./lifecycleStats');
const { loadFactorIndex } = require('./cableRatio');
const { readStoredWorkout } = require('../workoutFormat');

const DEFAULT_APP_URL = L.SITE_URL;
const IDLE_DAYS = 28;              // "no activity for 4+ weeks"
const REENGAGE_GAP_DAYS = 30;      // at most once a month
const REENGAGE_MAX_IN_A_ROW = 3;   // then stop until they come back
const HISTORY_DAYS = 182;          // workouts read per user, for PRs + streak
const FOOTER_REASON = {
  weeklyRecap: 'You get this weekly recap because you turned it on in Pocket Coach.',
  monthlySummary: 'You get this monthly summary because you turned it on in Pocket Coach.',
  reminders: 'You get occasional reminders because you turned them on in Pocket Coach.',
  coachAlerts: 'You get this because you coach on Pocket Coach.',
};

// ── Formatting ─────────────────────────────────────────────────────────────

const intFmt = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });
const oneFmt = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
const fromKg = (kg, unit) => (unit === 'lb' ? kg / S.LB_TO_KG : kg);
const fmtWeight = (kg, unit) => `${intFmt.format(Math.round(fromKg(kg, unit)))} ${unit}`;
const fmtBody = (kg, unit) => `${oneFmt.format(fromKg(kg, unit))} ${unit}`;

function fmtChange(now, before) {
  if (!(before > 0)) return null;
  const pct = Math.round(((now - before) / before) * 100);
  return pct === 0 ? '±0%' : `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`;
}

function fmtSigned(kg, unit) {
  const v = fromKg(kg, unit);
  if (Math.abs(v) < 0.05) return `±0.0 ${unit}`;
  return `${v > 0 ? '+' : '−'}${oneFmt.format(Math.abs(v))} ${unit}`;
}

function fmtDay(key, opts = { day: 'numeric', month: 'short' }) {
  const [y, m, d] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
}

const fmtMonth = key => fmtDay(`${key}-01`, { month: 'long', year: 'numeric' });
const greetingFor = name => (name ? `Hi ${name},` : 'Hi there,');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ── Renderers (pure) ───────────────────────────────────────────────────────

function renderWelcome({ name, appUrl = DEFAULT_APP_URL } = {}) {
  const subject = 'Welcome to Pocket Coach';
  const steps = [
    { title: 'Log your first workout', text: 'Open the Log tab, add an exercise and your sets. Your history, PRs and progress charts build from there.' },
    { title: 'Set your goal and macros', text: 'Pick your goal and let Pocket Coach work out daily calories and macros — adjust them any time.' },
    { title: 'Connect with your coach', text: 'Got a coach? Enter their coach code (or accept their invite) so they can see your training and send you plans.' },
  ];
  const html = L.renderLayout({
    title: subject,
    preheader: 'Three quick steps to get the most out of your first week.',
    heading: 'Welcome to Pocket Coach',
    greeting: greetingFor(name),
    blocks: [
      L.paragraph("Thanks for signing up. Here's how to get going in a couple of minutes:"),
      L.list(steps, { numbered: true }),
      L.button('Open Pocket Coach', appUrl),
      L.divider(),
      L.smallText('Stuck on anything? Reply to this email — a real person reads it.', { margin: '0' }),
    ].join('\n        '),
    footerNote: null,
  });
  const text = [
    'Welcome to Pocket Coach', '', greetingFor(name), '',
    "Thanks for signing up. Here's how to get going in a couple of minutes:", '',
    ...steps.map((s, i) => `${i + 1}. ${s.title} — ${s.text}`), '',
    `Open Pocket Coach: ${appUrl}`, '',
    'Stuck on anything? Reply to this email — a real person reads it.',
  ].join('\n') + '\n' + L.textFooter();
  return { subject, html, text };
}

function renderWeeklyRecap({ name, stats: s, unsubscribeUrl, appUrl = DEFAULT_APP_URL }) {
  const range = `${fmtDay(s.week.start)} – ${fmtDay(s.week.end)}`;
  const nudge = S.weeklyNudge(s);
  const subject = s.sessions > 0
    ? `Your week: ${plural(s.sessions, 'workout')}${s.prCount ? `, ${plural(s.prCount, 'PR')}` : ''}`
    : 'Your weekly recap';
  const stats = [
    { label: 'Workouts', value: String(s.sessions), note: s.prevSessions ? `${s.sessions >= s.prevSessions ? '+' : '−'}${Math.abs(s.sessions - s.prevSessions)} vs prev` : null },
    { label: 'Volume', value: fmtWeight(s.volumeKg, s.unit), note: fmtChange(s.volumeKg, s.prevVolumeKg) },
    { label: 'PRs', value: String(s.prCount) },
    { label: 'Week streak', value: String(s.streakWeeks) },
  ].map(st => (s.sessions === 0 ? { ...st, note: null } // no "−100%" on a quiet week
    : st.note && st.note.startsWith('−') ? { ...st, noteColor: '#9a5b1f' } : st));

  const blocks = [
    L.paragraph(`Here's your training for ${range}.`),
    L.statGrid(stats),
    L.callout(nudge),
  ];
  const liftRows = (s.prs.length ? s.prs : s.topLifts).slice(0, 3).map(l => ({
    label: l.exercise,
    value: `${fmtWeight(l.kg, l.unit)} × ${l.reps}`,
    note: l.isPR ? 'PR' : null,
  }));
  if (liftRows.length) {
    blocks.push(L.subheading(s.prs.length ? 'New personal records' : 'Top lifts'), L.keyValueRows(liftRows));
  }
  blocks.push(L.button(s.sessions > 0 ? 'See the full recap' : 'Plan this week', appUrl, { margin: '0 0 8px' }));

  const html = L.renderLayout({
    title: subject,
    preheader: `${range}: ${plural(s.sessions, 'workout')}, ${fmtWeight(s.volumeKg, s.unit)} lifted. ${nudge}`,
    heading: 'Your week in review',
    greeting: greetingFor(name),
    blocks: blocks.join('\n        '),
    unsubscribeUrl,
    footerReason: FOOTER_REASON.weeklyRecap,
  });
  const text = [
    'Your week in review', range, '', greetingFor(name), '',
    `Workouts: ${s.sessions}${s.prevSessions ? ` (week before: ${s.prevSessions})` : ''}`,
    `Volume: ${fmtWeight(s.volumeKg, s.unit)}`,
    `PRs: ${s.prCount}`,
    `Week streak: ${s.streakWeeks}`, '',
    nudge, '',
    ...(liftRows.length ? [s.prs.length ? 'New personal records:' : 'Top lifts:', ...liftRows.map(r => `- ${r.label}: ${r.value}${r.note ? ' (PR)' : ''}`), ''] : []),
    `Open Pocket Coach: ${appUrl}`,
  ].join('\n') + '\n' + L.textFooter({ unsubscribeUrl, footerReason: FOOTER_REASON.weeklyRecap });
  return { subject, html, text };
}

function renderReengagement({ name, lastWorkoutDay, unsubscribeUrl, appUrl = DEFAULT_APP_URL }) {
  const subject = 'We miss you at Pocket Coach';
  const since = lastWorkoutDay ? `Your last workout was on ${fmtDay(lastWorkoutDay, { day: 'numeric', month: 'long' })}.` : "It's been a while since your last workout.";
  const ideas = [
    'Do one short session — 20 minutes, a few exercises you like.',
    "Repeat a workout you've done before: open History and tap it to load it again.",
    "Got a coach? Send them a message — they'll help you restart.",
  ];
  const html = L.renderLayout({
    title: subject,
    preheader: 'Getting back into it is easier than it feels. One short session is enough.',
    heading: 'Ready for a fresh start?',
    greeting: greetingFor(name),
    blocks: [
      L.paragraph(`${since} Life gets busy — that's normal. Picking it back up is easier than it feels:`),
      L.list(ideas),
      L.button('Log a workout', appUrl),
      L.smallText("Your history, PRs and settings are all still there whenever you're ready.", { margin: '0' }),
    ].join('\n        '),
    unsubscribeUrl,
    footerReason: FOOTER_REASON.reminders,
  });
  const text = [
    'Ready for a fresh start?', '', greetingFor(name), '',
    `${since} Life gets busy — that's normal. Picking it back up is easier than it feels:`, '',
    ...ideas.map(i => `- ${i}`), '',
    `Log a workout: ${appUrl}`, '',
    "Your history, PRs and settings are all still there whenever you're ready.",
  ].join('\n') + '\n' + L.textFooter({ unsubscribeUrl, footerReason: FOOTER_REASON.reminders });
  return { subject, html, text };
}

function renderMonthlySummary({ name, stats: s, unsubscribeUrl, appUrl = DEFAULT_APP_URL }) {
  const monthName = fmtMonth(s.month.key);
  const prevName = fmtDay(`${s.prevMonth.key}-01`, { month: 'long' });
  const unit = s.current.sets ? s.current.unit : s.previous.unit;
  const subject = `Your ${fmtDay(`${s.month.key}-01`, { month: 'long' })} in numbers`;
  const rows = [
    { label: 'Workouts', value: String(s.current.sessions), note: fmtChange(s.current.sessions, s.previous.sessions) },
    { label: 'Total volume', value: fmtWeight(s.current.volumeKg, unit), note: fmtChange(s.current.volumeKg, s.previous.volumeKg) },
    { label: 'Sets', value: intFmt.format(s.current.sets), note: fmtChange(s.current.sets, s.previous.sets) },
    { label: 'Personal records', value: String(s.prCount) },
  ];
  const blocks = [
    L.paragraph(`Here's how ${monthName} went, compared with ${prevName}.`),
    L.statGrid([
      { label: 'Workouts', value: String(s.current.sessions) },
      { label: 'Volume', value: fmtWeight(s.current.volumeKg, unit) },
      { label: 'PRs', value: String(s.prCount) },
    ]),
    L.subheading(`${monthName} vs ${prevName}`),
    L.keyValueRows(rows.map(r => ({ label: r.label, value: r.value, note: r.note ? `${r.note}` : null }))),
  ];
  const bw = s.bodyweight;
  let bwLine = null;
  if (bw) {
    bwLine = `Average ${fmtBody(bw.avgKg, unit)} over ${plural(bw.entries, 'weigh-in')}`
      + (bw.changeKg != null ? ` (${fmtSigned(bw.changeKg, unit)} ${bw.prevAvgKg != null ? `vs ${prevName}` : 'over the month'})` : '') + '.';
    blocks.push(L.subheading('Bodyweight'), L.paragraph(bwLine));
  }
  if (s.prs.length) {
    blocks.push(L.subheading('Personal records'), L.keyValueRows(s.prs.slice(0, 5).map(l => ({ label: l.exercise, value: `${fmtWeight(l.kg, l.unit)} × ${l.reps}`, note: 'PR' }))));
  }
  blocks.push(L.button('Open Pocket Coach', appUrl, { margin: '0 0 8px' }));

  const html = L.renderLayout({
    title: subject,
    preheader: `${monthName}: ${plural(s.current.sessions, 'workout')}, ${fmtWeight(s.current.volumeKg, unit)} lifted, ${plural(s.prCount, 'PR')}.`,
    heading: `${monthName} summary`,
    greeting: greetingFor(name),
    blocks: blocks.join('\n        '),
    unsubscribeUrl,
    footerReason: FOOTER_REASON.monthlySummary,
  });
  const text = [
    `${monthName} summary`, '', greetingFor(name), '',
    `Here's how ${monthName} went, compared with ${prevName}.`, '',
    ...rows.map(r => `${r.label}: ${r.value}${r.note ? ` (${r.note} vs ${prevName})` : ''}`),
    ...(bwLine ? ['', `Bodyweight: ${bwLine}`] : []),
    ...(s.prs.length ? ['', 'Personal records:', ...s.prs.slice(0, 5).map(l => `- ${l.exercise}: ${fmtWeight(l.kg, l.unit)} × ${l.reps}`)] : []),
    '', `Open Pocket Coach: ${appUrl}`,
  ].join('\n') + '\n' + L.textFooter({ unsubscribeUrl, footerReason: FOOTER_REASON.monthlySummary });
  return { subject, html, text };
}

function renderCoachNewClient({ coachName, clientName, via, unsubscribeUrl, coachUrl = `${L.SITE_URL}/coach/` }) {
  const subject = `${clientName} joined you on Pocket Coach`;
  const how = via === 'coach_code' ? 'used your coach code' : via === 'connect_code' ? 'connected the client file you set up' : 'accepted your invite';
  const next = [
    'Check their intake and recent training on their client page.',
    'Assign a program and set their macro targets.',
    'Send a quick hello so they know you’re there.',
  ];
  const html = L.renderLayout({
    title: subject,
    preheader: `${clientName} ${how}. Here's what to do next.`,
    heading: 'You have a new client',
    greeting: greetingFor(coachName),
    blocks: [
      L.paragraph(`${clientName} just ${how} and is now linked to you on Pocket Coach.`),
      L.list(next, { numbered: true }),
      L.button('Open your dashboard', coachUrl),
    ].join('\n        '),
    unsubscribeUrl,
    footerReason: FOOTER_REASON.coachAlerts,
  });
  const text = [
    'You have a new client', '', greetingFor(coachName), '',
    `${clientName} just ${how} and is now linked to you on Pocket Coach.`, '',
    ...next.map((n, i) => `${i + 1}. ${n}`), '',
    `Open your dashboard: ${coachUrl}`,
  ].join('\n') + '\n' + L.textFooter({ unsubscribeUrl, footerReason: FOOTER_REASON.coachAlerts });
  return { subject, html, text };
}

// The page /email/unsubscribe answers with (a browser page, same look).
function renderUnsubscribePage({ state, label, token }) {
  const formButton = (text, scope, primary) => `<form method="post" action="unsubscribe?t=${encodeURIComponent(token)}" style="margin:0 0 12px;">
          ${scope ? `<input type="hidden" name="scope" value="${L.escapeHtml(scope)}">` : ''}
          <button type="submit" style="cursor:pointer;padding:14px 24px;font-family:${L.FONT};font-size:16px;font-weight:600;border-radius:10px;${primary ? `background:${L.BRAND};color:#ffffff;border:0;` : `background:#ffffff;color:${L.BRAND};border:1px solid ${L.BRAND};`}">${L.escapeHtml(text)}</button>
        </form>`;
  const pages = {
    confirm: {
      heading: 'Unsubscribe?',
      blocks: [
        L.paragraph(`Stop getting ${label}?`),
        formButton('Unsubscribe', null, true),
        label !== prefs.LABELS.all ? formButton('Unsubscribe from all optional emails', 'all', false) : '',
        L.smallText("You'll still get account emails such as password resets.", { margin: '12px 0 0' }),
      ],
    },
    done: {
      heading: "You're unsubscribed",
      blocks: [
        L.paragraph(`You won't get ${label} any more.`),
        L.smallText('Changed your mind? Turn them back on in the app under Settings › Reminders.', { margin: '0' }),
      ],
    },
    invalid: {
      heading: 'Link not valid',
      blocks: [L.paragraph('This unsubscribe link is broken or incomplete. You can turn emails off in the app under Settings › Reminders, or reply to any of our emails and we’ll do it for you.')],
    },
    error: {
      heading: 'Something went wrong',
      blocks: [L.paragraph('We couldn’t update your email settings just now. Please try the link again in a minute.')],
    },
  };
  const p = pages[state] || pages.invalid;
  return L.renderLayout({ title: `${p.heading} · Pocket Coach`, preheader: '', heading: p.heading, blocks: p.blocks.filter(Boolean).join('\n        '), footerNote: null });
}

// ── Data source (Firestore + Firebase Auth) ────────────────────────────────

const USER_FIELDS = ['username', 'email', 'emailPrefs', 'consents', 'createdAt', 'emailState', 'isCoach'];

function toDate(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function createFirestoreSource({ db, FieldValue, fbAuth }) {
  const logRef = (uid, key) => db.collection('users').doc(uid).collection('emailLog').doc(key);
  return {
    async *listUsers({ pageSize = 300 } = {}) {
      let last = null;
      for (;;) {
        let q = db.collection('users').orderBy('__name__').select(...USER_FIELDS).limit(pageSize);
        if (last) q = q.startAfter(last);
        const snap = await q.get();
        if (snap.empty) return;
        yield snap.docs.map(d => ({ uid: d.id, data: d.data() }));
        if (snap.size < pageSize) return;
        last = snap.docs[snap.docs.length - 1];
      }
    },
    async getUser(uid) {
      const snap = await db.collection('users').doc(uid).get();
      return snap.exists ? snap.data() : null;
    },
    // Firebase Auth is the source of truth for the address and whether it's
    // verified (users/{uid}.email is a signup-time copy).
    async authInfo(uids) {
      const out = new Map();
      for (let i = 0; i < uids.length; i += 100) {
        const { users } = await fbAuth.getUsers(uids.slice(i, i + 100).map(uid => ({ uid })));
        for (const u of users) out.set(u.uid, { email: u.email || null, emailVerified: !!u.emailVerified, disabled: !!u.disabled, displayName: u.displayName || null });
      }
      return out;
    },
    // Workout docs store `date` as an ISO timestamp; the string range is a
    // day early on purpose (time zones), and stats filter by day key.
    async workoutsSince(uid, dayKey) {
      const snap = await db.collection(`users/${uid}/workouts`).where('date', '>=', S.addDays(dayKey, -1)).get();
      return snap.docs.map(d => {
        const data = d.data();
        let workout = null;
        try { workout = readStoredWorkout(data.workout, data.workoutFormat); } catch { workout = data.workout; }
        return { date: data.date, workout };
      });
    },
    // Factor index for 2:1 cable machines (null when there are none).
    async machineFactors(uid) {
      return loadFactorIndex(db, uid);
    },
    async bodyweight(uid) {
      const snap = await db.collection(`users/${uid}/syncItems`).where('store', '==', 'bodyweightLog').get();
      const out = [];
      for (const d of snap.docs) {
        const v = d.data();
        if (v.deleted || typeof v.data !== 'string') continue;
        try { out.push(JSON.parse(v.data)); } catch { /* skip bad item */ }
      }
      return out;
    },
    async claim(uid, key, meta) {
      try {
        await logRef(uid, key).create({ ...meta, status: 'sending', createdAt: FieldValue.serverTimestamp() });
        return true;
      } catch (err) {
        if (err.code === 6 || err.code === 'already-exists' || /ALREADY_EXISTS/.test(err.message)) return false;
        throw err;
      }
    },
    finish: (uid, key, status) => logRef(uid, key).set({ status, sentAt: FieldValue.serverTimestamp() }, { merge: true }),
    release: (uid, key) => logRef(uid, key).delete(),
    updateUser: (uid, patch) => db.collection('users').doc(uid).set(patch, { merge: true }),
  };
}

// ── Mailer ─────────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {object} o.source        createFirestoreSource(...) or a fake
 * @param {Function|null} o.sendEmail  createResendSender(...) or null to log only
 * @param {string} [o.from]        LIFECYCLE_EMAIL_FROM
 * @param {string} o.apiBase       public base URL of this API (unsubscribe links)
 * @param {string} o.secret        HMAC secret for unsubscribe tokens
 */
function createLifecycleMailer({ source, sendEmail, from, apiBase, secret, appUrl = DEFAULT_APP_URL, log = console, now = () => new Date(), concurrency = 4 }) {
  const deliver = sendEmail || (async msg => { log.info(`[email:log-only] to=${msg.to} subject="${msg.subject}"`); });
  const logOnly = !sendEmail;

  function unsubscribe(uid, category) {
    if (!secret || !apiBase) return null;
    const url = prefs.unsubscribeUrl(apiBase, secret, uid, category);
    return { url, headers: prefs.listUnsubscribeHeaders(url) };
  }

  // Claim → send → mark. Returns 'sent' | 'logged' | 'duplicate' | 'failed'.
  async function sendOnce(uid, key, kind, message) {
    if (!(await source.claim(uid, key, { kind }))) return 'duplicate';
    try {
      await deliver({ ...message, ...(from ? { from } : {}), tags: [{ name: 'category', value: kind }] });
    } catch (err) {
      log.error(`[email] ${kind} to ${uid} failed:`, err.message);
      try { await source.release(uid, key); } catch (e) { log.error('[email] release failed:', e.message); }
      return 'failed';
    }
    const status = logOnly ? 'logged' : 'sent';
    try { await source.finish(uid, key, status); } catch (e) { log.error('[email] emailLog update failed:', e.message); }
    return status;
  }

  // Marketing emails go out only with a working unsubscribe link.
  function marketingMessage(uid, category, to, render) {
    const unsub = unsubscribe(uid, category);
    if (!unsub) return null;
    return { to, ...render(unsub.url), headers: unsub.headers };
  }

  async function sendWelcome({ uid, email, username }) {
    if (!uid || !email) return 'skipped';
    return sendOnce(uid, 'welcome', 'welcome', { to: email, ...renderWelcome({ name: username, appUrl }) });
  }

  async function sendCoachNewClient({ coachUid, clientUid, clientUsername, via }) {
    if (!coachUid || !clientUid) return 'skipped';
    const coach = await source.getUser(coachUid);
    if (!coach || !prefs.allows(coach, 'coachAlerts')) return 'skipped';
    const info = (await source.authInfo([coachUid])).get(coachUid);
    if (!info?.email || info.disabled) return 'skipped';
    const msg = marketingMessage(coachUid, 'coachAlerts', info.email, url => renderCoachNewClient({
      coachName: coach.username, clientName: clientUsername || 'A new client', via, unsubscribeUrl: url,
    }));
    if (!msg) return 'skipped';
    return sendOnce(coachUid, `coach-client-${clientUid}`, 'coach_new_client', msg);
  }

  async function forEachEligibleUser(wants, fn) {
    const counts = { users: 0, sent: 0, logged: 0, duplicate: 0, failed: 0, skipped: 0 };
    const bump = r => { counts[r in counts ? r : 'skipped']++; };
    for await (const page of source.listUsers()) {
      const candidates = page.filter(u => wants(prefs.resolvePrefs(u.data)));
      counts.users += page.length;
      counts.skipped += page.length - candidates.length;
      if (!candidates.length) continue;
      const auth = await source.authInfo(candidates.map(u => u.uid));
      const queue = candidates.slice();
      const worker = async () => {
        for (let u = queue.shift(); u; u = queue.shift()) {
          const info = auth.get(u.uid);
          if (!info?.email || !info.emailVerified || info.disabled) { bump('skipped'); continue; }
          try { bump(await fn(u, info)); } catch (err) {
            log.error(`[email] user ${u.uid} failed:`, err.message);
            bump('failed');
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
    }
    return counts;
  }

  // Monday job: last week's recap, or a "we miss you" after 4+ idle weeks.
  async function runWeekly() {
    const today = S.dayKeyFor(now());
    const week = S.previousWeek(now());
    return forEachEligibleUser(p => p.weeklyRecap || p.reminders, async ({ uid, data }, info) => {
      const p = prefs.resolvePrefs(data);
      const name = data.username || info.displayName;
      const workouts = S.normalizeWorkouts(await source.workoutsSince(uid, S.addDays(week.start, -HISTORY_DAYS)));
      const lastDay = S.lastWorkoutDay(workouts);
      const created = toDate(data.createdAt);
      const createdDay = created ? S.dayKeyFor(created) : null;
      const idleFrom = lastDay || createdDay;
      const idle = !idleFrom || idleFrom <= S.addDays(today, -IDLE_DAYS);
      const state = data.emailState || {};

      if (!idle) {
        if (state.reengageCount) await source.updateUser(uid, { emailState: { reengageCount: 0 } });
        if (!p.weeklyRecap || !workouts.length) return 'skipped';
        const factors = source.machineFactors ? await source.machineFactors(uid) : null;
        const stats = S.buildWeeklyStats({ workouts, week, factors });
        const msg = marketingMessage(uid, 'weeklyRecap', info.email, url => renderWeeklyRecap({ name, stats, unsubscribeUrl: url, appUrl }));
        return msg ? sendOnce(uid, `weekly-${week.start}`, 'weekly_recap', msg) : 'skipped';
      }

      // Idle 4+ weeks: no recap. A reminder at most once a month, and
      // only a few in a row so we don't nag people who've moved on.
      if (!p.reminders) return 'skipped';
      if (!createdDay || createdDay > S.addDays(today, -IDLE_DAYS)) return 'skipped';
      if ((state.reengageCount || 0) >= REENGAGE_MAX_IN_A_ROW) return 'skipped';
      const lastSent = toDate(state.lastReengageAt);
      if (lastSent && S.dayKeyFor(lastSent) > S.addDays(today, -REENGAGE_GAP_DAYS)) return 'skipped';
      const msg = marketingMessage(uid, 'reminders', info.email, url => renderReengagement({ name, lastWorkoutDay: lastDay, unsubscribeUrl: url, appUrl }));
      if (!msg) return 'skipped';
      const result = await sendOnce(uid, `reengage-${today.slice(0, 7)}`, 'reengagement', msg);
      if (result === 'sent' || result === 'logged') {
        await source.updateUser(uid, { emailState: { lastReengageAt: now().toISOString(), reengageCount: (state.reengageCount || 0) + 1 } });
      }
      return result;
    });
  }

  // 1st-of-the-month job: last month vs the month before.
  async function runMonthly() {
    const { month, prevMonth } = S.previousMonths(now());
    return forEachEligibleUser(p => p.monthlySummary, async ({ uid, data }, info) => {
      const workouts = S.normalizeWorkouts(await source.workoutsSince(uid, S.addDays(prevMonth.start, -HISTORY_DAYS)));
      const bodyweight = S.normalizeBodyweight(await source.bodyweight(uid));
      const factors = source.machineFactors ? await source.machineFactors(uid) : null;
      const stats = S.buildMonthlyStats({ workouts, bodyweight, month, prevMonth, factors });
      if (!stats.current.sessions && !stats.previous.sessions && !stats.bodyweight) return 'skipped';
      const name = data.username || info.displayName;
      const msg = marketingMessage(uid, 'monthlySummary', info.email, url => renderMonthlySummary({ name, stats, unsubscribeUrl: url, appUrl }));
      return msg ? sendOnce(uid, `monthly-${month.key}`, 'monthly_summary', msg) : 'skipped';
    });
  }

  return { sendWelcome, sendCoachNewClient, runWeekly, runMonthly, sendOnce };
}

// Wiring shared by server.js and functions-entry.js.
function lifecycleConfigFromEnv(env = process.env) {
  return {
    from: env.LIFECYCLE_EMAIL_FROM || env.AUTH_EMAIL_FROM || undefined,
    apiBase: env.PUBLIC_API_URL || 'https://us-central1-pocketcoach-280c4.cloudfunctions.net/api',
    secret: env.EMAIL_UNSUBSCRIBE_SECRET || env.JWT_SECRET || '',
    appUrl: env.LIFECYCLE_APP_URL || DEFAULT_APP_URL,
  };
}

module.exports = {
  renderWelcome, renderWeeklyRecap, renderReengagement, renderMonthlySummary, renderCoachNewClient, renderUnsubscribePage,
  createFirestoreSource, createLifecycleMailer, lifecycleConfigFromEnv,
  IDLE_DAYS, REENGAGE_GAP_DAYS, REENGAGE_MAX_IN_A_ROW,
};
