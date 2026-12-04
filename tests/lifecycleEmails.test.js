const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const S = require('../src/lifecycleStats');
const P = require('../src/emailPrefs');
const E = require('../src/lifecycleEmails');

const SECRET = 'test-secret';
const API = 'https://api.example.test/api';

// ── Fixtures ───────────────────────────────────────────────────────────────

const entry = (exercise, reps, weights, extra = {}) => ({ exercise, repsArray: reps, weightsArray: weights, ...extra });
const workoutDoc = (day, log) => ({ date: `${day}T09:00:00.000Z`, workout: { date: `${day}T09:00:00.000Z`, log } });

// "Now" = Monday 7 Dec 2026, 08:00 Amsterdam. Last week = 30 Nov – 6 Dec.
const NOW = new Date('2026-12-07T07:00:00Z');

const HISTORY = [
  workoutDoc('2026-11-10', [entry('Bench Press', [5, 5], [80, 80])]),
  workoutDoc('2026-11-17', [entry('Bench Press', [5], [82.5])]),
  workoutDoc('2026-11-24', [entry('Squat', [5], [100])]),
  workoutDoc('2026-12-01', [entry('Bench Press', [5, 5], [85, 85]), entry('Squat', [5, 5], [100, 100], { skippedArray: [false, true] })]),
  workoutDoc('2026-12-03', [entry('Deadlift', [3], [300], { unit: 'lb' })]),
];

// ── Stats ──────────────────────────────────────────────────────────────────

test('dayKeyFor uses Amsterdam days and keeps plain date keys', () => {
  assert.equal(S.dayKeyFor('2026-11-30T23:30:00.000Z'), '2026-12-01'); // already Tuesday in NL
  assert.equal(S.dayKeyFor('2026-06-30T22:30:00.000Z'), '2026-07-01'); // summer time
  assert.equal(S.dayKeyFor('2026-12-01'), '2026-12-01');
  assert.equal(S.dayKeyFor('nope'), null);
});

test('previousWeek / previousMonths', () => {
  assert.deepEqual(S.previousWeek(NOW), { start: '2026-11-30', end: '2026-12-06' });
  assert.deepEqual(S.previousWeek(new Date('2026-12-06T12:00:00Z')), { start: '2026-11-23', end: '2026-11-29' }); // a Sunday
  const { month, prevMonth } = S.previousMonths(new Date('2027-01-01T08:00:00Z'));
  assert.deepEqual(month, { start: '2026-12-01', end: '2026-12-31', key: '2026-12' });
  assert.deepEqual(prevMonth, { start: '2026-11-01', end: '2026-11-30', key: '2026-11' });
  assert.equal(S.previousMonths(new Date('2027-03-01T08:00:00Z')).month.end, '2027-02-28');
});

test('weekly stats: sessions, volume (lb → kg, skipped sets out), PRs and streak', () => {
  const workouts = S.normalizeWorkouts(HISTORY);
  const s = S.buildWeeklyStats({ workouts, week: S.previousWeek(NOW) });
  assert.equal(s.sessions, 2);
  assert.equal(s.sets, 4); // 2 bench + 1 squat (1 skipped) + 1 deadlift
  const expected = 85 * 5 * 2 + 100 * 5 + 300 * S.LB_TO_KG * 3;
  assert.ok(Math.abs(s.volumeKg - expected) < 1e-6);
  assert.equal(s.unit, 'kg');
  assert.deepEqual(s.prs.map(p => p.exercise), ['Bench Press']); // squat equal, deadlift has no history
  assert.equal(s.streakWeeks, 4);
  assert.equal(s.prevSessions, 1);
  assert.match(S.weeklyNudge(s), /personal record on Bench Press/);
});

test('weekly stats: empty week gives zeros and a gentle nudge', () => {
  const s = S.buildWeeklyStats({ workouts: S.normalizeWorkouts(HISTORY.slice(0, 3)), week: S.previousWeek(NOW) });
  assert.equal(s.sessions, 0);
  assert.equal(s.streakWeeks, 0);
  assert.equal(s.prCount, 0);
  assert.match(S.weeklyNudge(s), /Quiet week/);
});

test('monthly stats compare months and read the bodyweight trend', () => {
  const workouts = S.normalizeWorkouts(HISTORY);
  const bodyweight = S.normalizeBodyweight([
    { date: '2026-10-05', weight: 80 }, { date: '2026-10-25', weight: 81 },
    { date: '2026-11-03', weightKg: 80.2 }, { date: '2026-11-28', weight: 176.4, unit: 'lb' },
    { date: 'bad', weight: 90 }, { date: '2026-11-10', weight: 0 },
  ]);
  const { month, prevMonth } = S.previousMonths(new Date('2026-12-01T08:00:00Z'));
  const m = S.buildMonthlyStats({ workouts, bodyweight, month, prevMonth });
  assert.equal(m.current.sessions, 3);
  assert.equal(m.previous.sessions, 0);
  assert.equal(m.bodyweight.entries, 2);
  assert.ok(Math.abs(m.bodyweight.prevAvgKg - 80.5) < 1e-9);
  assert.ok(Math.abs(m.bodyweight.avgKg - (80.2 + 176.4 * S.LB_TO_KG) / 2) < 1e-9);
  assert.ok(m.bodyweight.changeKg < 0.1 && m.bodyweight.changeKg > -0.5);
});

// ── Preferences + tokens ───────────────────────────────────────────────────

test('resolvePrefs: marketing is opt-in, coach alerts default on, explicit choices win', () => {
  assert.deepEqual(P.resolvePrefs({}), { weeklyRecap: false, monthlySummary: false, reminders: false, coachAlerts: true });
  assert.deepEqual(P.resolvePrefs({ consents: { marketingEmails: true } }), { weeklyRecap: true, monthlySummary: true, reminders: true, coachAlerts: true });
  assert.equal(P.resolvePrefs({ consents: { marketingEmails: true }, emailPrefs: { weeklyRecap: false } }).weeklyRecap, false);
  assert.equal(P.resolvePrefs({ emailPrefs: { monthlySummary: true, coachAlerts: false } }).coachAlerts, false);
  assert.deepEqual(P.sanitizePatch({ weeklyRecap: true, reminders: 'yes', admin: true }), { weeklyRecap: true });
});

test('unsubscribe tokens round-trip and reject tampering', () => {
  const t = P.createUnsubscribeToken(SECRET, 'uid_123', 'weeklyRecap');
  assert.deepEqual(P.verifyUnsubscribeToken(SECRET, t), { uid: 'uid_123', category: 'weeklyRecap' });
  assert.equal(P.verifyUnsubscribeToken('other', t), null);
  assert.equal(P.verifyUnsubscribeToken(SECRET, t.replace('weeklyRecap', 'monthlySummary')), null);
  const otherUid = P.createUnsubscribeToken(SECRET, 'uid_999', 'weeklyRecap').split('.')[0];
  assert.equal(P.verifyUnsubscribeToken(SECRET, [otherUid, ...t.split('.').slice(1)].join('.')), null);
  assert.equal(P.verifyUnsubscribeToken(SECRET, 'a.b'), null);
  assert.throws(() => P.createUnsubscribeToken(SECRET, 'u', 'nope'));
  const url = P.unsubscribeUrl(`${API}/`, SECRET, 'uid_123', 'all');
  assert.ok(url.startsWith(`${API}/email/unsubscribe?t=`));
  assert.deepEqual(P.listUnsubscribeHeaders(url), { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
});

// ── Renderers ──────────────────────────────────────────────────────────────

test('welcome email: greeting, three steps, app link, no unsubscribe (transactional)', () => {
  const { subject, html, text } = E.renderWelcome({ name: 'gael' });
  assert.equal(subject, 'Welcome to Pocket Coach');
  assert.match(html, /Hi gael,/);
  for (const step of ['Log your first workout', 'Set your goal and macros', 'Connect with your coach']) {
    assert.ok(html.includes(step) && text.includes(step), step);
  }
  assert.match(html, /icon-192\.png/);
  assert.match(html, /#2d7d5b/);
  assert.doesNotMatch(html, /Unsubscribe|undefined|null/);
});

test('weekly recap email: stats, PR rows, escaping and unsubscribe link', () => {
  const stats = S.buildWeeklyStats({ workouts: S.normalizeWorkouts(HISTORY), week: S.previousWeek(NOW) });
  stats.prs[0].exercise = '<Bench>';
  const unsub = `${API}/email/unsubscribe?t=abc`;
  const { subject, html, text } = E.renderWeeklyRecap({ name: 'a&b', stats, unsubscribeUrl: unsub });
  assert.equal(subject, 'Your week: 2 workouts, 1 PR');
  assert.match(html, /Hi a&amp;b,/);
  assert.match(html, /&lt;Bench&gt;/);
  assert.doesNotMatch(html, /<Bench>/);
  assert.match(html, /30 Nov – 6 Dec/);
  assert.ok(html.includes(unsub) && text.includes(`Unsubscribe: ${unsub}`));
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('monthly, re-engagement, coach and unsubscribe-page renderers', () => {
  const workouts = S.normalizeWorkouts(HISTORY);
  const { month, prevMonth } = S.previousMonths(new Date('2026-12-01T08:00:00Z'));
  const stats = S.buildMonthlyStats({ workouts, bodyweight: S.normalizeBodyweight([{ date: '2026-11-03', weight: 80 }, { date: '2026-11-28', weight: 79 }]), month, prevMonth });
  const m = E.renderMonthlySummary({ name: 'gael', stats, unsubscribeUrl: 'https://u' });
  assert.equal(m.subject, 'Your November in numbers');
  assert.match(m.html, /November 2026 summary/);
  assert.match(m.html, /Average 79\.5 kg over 2 weigh-ins \(−1\.0 kg over the month\)/);
  assert.doesNotMatch(m.html, /undefined|NaN/);

  const r = E.renderReengagement({ name: 'gael', lastWorkoutDay: '2026-10-02', unsubscribeUrl: 'https://u' });
  assert.match(r.html, /last workout was on 2 October/);
  const c = E.renderCoachNewClient({ coachName: 'coachy', clientName: 'gael', via: 'coach_code', unsubscribeUrl: 'https://u' });
  assert.equal(c.subject, 'gael joined you on Pocket Coach');
  assert.match(c.html, /used your coach code/);

  const confirm = E.renderUnsubscribePage({ state: 'confirm', label: P.LABELS.weeklyRecap, token: 'x.y.z' });
  assert.match(confirm, /method="post" action="unsubscribe\?t=x\.y\.z"/);
  assert.match(confirm, /name="scope" value="all"/);
  assert.match(E.renderUnsubscribePage({ state: 'done', label: P.LABELS.all, token: 't' }), /You won&#39;t get all optional/);
  assert.match(E.renderUnsubscribePage({ state: 'bogus' }), /Link not valid/);
});

// ── Fakes ──────────────────────────────────────────────────────────────────

// Just enough Firestore for users/{uid} reads and merged writes.
function fakeUsersDb(users = {}) {
  const deepMerge = (a, b) => {
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' ? deepMerge(out[k], v) : v;
    return out;
  };
  return {
    users,
    collection: () => ({
      doc: uid => ({
        get: async () => ({ exists: uid in users, data: () => users[uid] }),
        set: async (data, opts) => { users[uid] = opts?.merge ? deepMerge(users[uid] || {}, data) : data; },
      }),
    }),
  };
}
const FieldValue = { serverTimestamp: () => 'TS' };

function fakeSource({ users = [], workouts = {}, bodyweight = {}, auth = {} } = {}) {
  const log = new Map();
  const reads = [];
  const byUid = Object.fromEntries(users.map(u => [u.uid, u.data]));
  return {
    log, reads, byUid,
    async *listUsers() { yield users.map(u => ({ uid: u.uid, data: byUid[u.uid] })); },
    getUser: async uid => byUid[uid] || null,
    authInfo: async uids => new Map(uids.map(uid => [uid, auth[uid] ?? { email: `${uid}@example.test`, emailVerified: true, disabled: false }])),
    workoutsSince: async (uid, since) => { reads.push(['workouts', uid, since]); return workouts[uid] || []; },
    bodyweight: async uid => bodyweight[uid] || [],
    claim: async (uid, key, meta) => { const k = `${uid}/${key}`; if (log.has(k)) return false; log.set(k, { ...meta, status: 'sending' }); return true; },
    finish: async (uid, key, status) => { log.get(`${uid}/${key}`).status = status; },
    release: async (uid, key) => { log.delete(`${uid}/${key}`); },
    updateUser: async (uid, patch) => { byUid[uid] = { ...byUid[uid], ...patch, emailState: { ...(byUid[uid]?.emailState || {}), ...(patch.emailState || {}) } }; },
  };
}

const quietLog = { info() {}, warn() {}, error() {} };
function mailer(source, extra = {}) {
  const sent = [];
  const m = E.createLifecycleMailer({
    source, apiBase: API, secret: SECRET, log: quietLog, now: () => NOW,
    sendEmail: async msg => { sent.push(msg); }, ...extra,
  });
  return { m, sent };
}

// ── Mailer: welcome + idempotency ──────────────────────────────────────────

test('welcome is sent once; a failed send releases its claim so a retry works', async () => {
  const source = fakeSource();
  const { m, sent } = mailer(source);
  assert.equal(await m.sendWelcome({ uid: 'u1', email: 'u1@x.test', username: 'u1' }), 'sent');
  assert.equal(await m.sendWelcome({ uid: 'u1', email: 'u1@x.test', username: 'u1' }), 'duplicate');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers, undefined, 'transactional: no List-Unsubscribe');
  assert.deepEqual(sent[0].tags, [{ name: 'category', value: 'welcome' }]);
  assert.equal(source.log.get('u1/welcome').status, 'sent');

  let fail = true;
  const flaky = E.createLifecycleMailer({ source, apiBase: API, secret: SECRET, log: quietLog, sendEmail: async () => { if (fail) throw new Error('Resend HTTP 500'); } });
  assert.equal(await flaky.sendWelcome({ uid: 'u2', email: 'u2@x.test' }), 'failed');
  assert.equal(source.log.has('u2/welcome'), false);
  fail = false;
  assert.equal(await flaky.sendWelcome({ uid: 'u2', email: 'u2@x.test' }), 'sent');
});

test('without an API key emails are logged, not sent, and still recorded', async () => {
  const source = fakeSource();
  const lines = [];
  const m = E.createLifecycleMailer({ source, sendEmail: null, apiBase: API, secret: SECRET, log: { ...quietLog, info: l => lines.push(l) } });
  assert.equal(await m.sendWelcome({ uid: 'u1', email: 'u1@x.test' }), 'logged');
  assert.match(lines[0], /\[email:log-only\] to=u1@x\.test subject="Welcome to Pocket Coach"/);
  assert.equal(source.log.get('u1/welcome').status, 'logged');
});

// ── Mailer: weekly run ─────────────────────────────────────────────────────

const OLD = '2026-01-01T00:00:00.000Z';

test('weekly run: opted-in active users get one recap; others are skipped without reading data', async () => {
  const source = fakeSource({
    users: [
      { uid: 'in', data: { username: 'gael', createdAt: OLD, emailPrefs: { weeklyRecap: true } } },
      { uid: 'consent', data: { username: 'sam', createdAt: OLD, consents: { marketingEmails: true } } },
      { uid: 'none', data: { username: 'nobody', createdAt: OLD } },
      { uid: 'unverified', data: { username: 'unv', createdAt: OLD, emailPrefs: { weeklyRecap: true } } },
    ],
    workouts: { in: HISTORY, consent: HISTORY, unverified: HISTORY },
    auth: { unverified: { email: 'x@x.test', emailVerified: false } },
  });
  const { m, sent } = mailer(source);
  const counts = await m.runWeekly();
  assert.equal(counts.sent, 2);
  assert.deepEqual(sent.map(s => s.to).sort(), ['consent@example.test', 'in@example.test']);
  assert.ok(!source.reads.some(r => r[1] === 'none' || r[1] === 'unverified'), 'no reads for skipped users');
  const msg = sent.find(s => s.to === 'in@example.test');
  assert.equal(msg.subject, 'Your week: 2 workouts, 1 PR');
  assert.match(msg.headers['List-Unsubscribe'], /^<https:\/\/api\.example\.test\/api\/email\/unsubscribe\?t=/);
  assert.equal(msg.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  const token = decodeURIComponent(msg.headers['List-Unsubscribe'].match(/t=([^>]+)>/)[1]);
  assert.deepEqual(P.verifyUnsubscribeToken(SECRET, token), { uid: 'in', category: 'weeklyRecap' });
  assert.ok(source.log.has('in/weekly-2026-11-30'));

  // A doubled scheduler run sends nothing new.
  const again = await m.runWeekly();
  assert.equal(again.sent, 0);
  assert.equal(again.duplicate, 2);
  assert.equal(sent.length, 2);
});

test('weekly run: 4+ idle weeks → one "we miss you" a month, capped, never a recap', async () => {
  const idleWorkouts = [workoutDoc('2026-10-01', [entry('Squat', [5], [100])])];
  const source = fakeSource({
    users: [
      { uid: 'idle', data: { username: 'idle', createdAt: OLD, emailPrefs: { weeklyRecap: true, reminders: true } } },
      { uid: 'idleNoReminders', data: { createdAt: OLD, emailPrefs: { weeklyRecap: true } } },
      { uid: 'recentlyNudged', data: { createdAt: OLD, emailPrefs: { reminders: true }, emailState: { lastReengageAt: '2026-11-20T08:00:00.000Z', reengageCount: 1 } } },
      { uid: 'capped', data: { createdAt: OLD, emailPrefs: { reminders: true }, emailState: { lastReengageAt: '2026-08-01T08:00:00.000Z', reengageCount: 3 } } },
      { uid: 'newbie', data: { createdAt: '2026-12-01T00:00:00.000Z', emailPrefs: { weeklyRecap: true, reminders: true } } },
    ],
    workouts: { idle: idleWorkouts, idleNoReminders: idleWorkouts },
  });
  const { m, sent } = mailer(source);
  await m.runWeekly();
  assert.deepEqual(sent.map(s => [s.to, s.subject]), [['idle@example.test', 'We miss you at Pocket Coach']]);
  assert.match(sent[0].html, /last workout was on 1 October/);
  assert.match(sent[0].headers['List-Unsubscribe'], /unsubscribe\?t=/);
  assert.equal(source.byUid.idle.emailState.reengageCount, 1);
  assert.ok(source.log.has('idle/reengage-2026-12'));

  // Next Monday: still idle, but nudged a week ago → nothing.
  const later = E.createLifecycleMailer({ source, apiBase: API, secret: SECRET, log: quietLog, now: () => new Date('2026-12-14T07:00:00Z'), sendEmail: async msg => sent.push(msg) });
  await later.runWeekly();
  assert.equal(sent.length, 1);
});

test('weekly run: coming back resets the reminder counter; no secret means no marketing email', async () => {
  const source = fakeSource({
    users: [{ uid: 'back', data: { createdAt: OLD, emailPrefs: { weeklyRecap: true, reminders: true }, emailState: { reengageCount: 2 } } }],
    workouts: { back: HISTORY },
  });
  const { m, sent } = mailer(source, { secret: '' });
  const counts = await m.runWeekly();
  assert.equal(sent.length, 0, 'never send marketing without a working unsubscribe link');
  assert.equal(counts.skipped, 1);
  assert.equal(source.byUid.back.emailState.reengageCount, 0);
});

// ── Mailer: monthly run + coach email ──────────────────────────────────────

test('monthly run: summary with bodyweight for opted-in users, once per month', async () => {
  const source = fakeSource({
    users: [
      { uid: 'm1', data: { username: 'gael', createdAt: OLD, emailPrefs: { monthlySummary: true } } },
      { uid: 'empty', data: { createdAt: OLD, emailPrefs: { monthlySummary: true } } },
    ],
    workouts: { m1: HISTORY },
    bodyweight: { m1: [{ date: '2026-10-10', weight: 81 }, { date: '2026-11-10', weight: 80 }] },
  });
  const { m, sent } = mailer(source, { now: () => new Date('2026-12-01T08:00:00Z') });
  const counts = await m.runMonthly();
  assert.equal(counts.sent, 1);
  assert.equal(counts.skipped, 1);
  assert.equal(sent[0].subject, 'Your November in numbers');
  assert.match(sent[0].html, /Average 80\.0 kg over 1 weigh-in \(−1\.0 kg vs October\)/);
  assert.ok(source.log.has('m1/monthly-2026-11'));
  assert.equal((await m.runMonthly()).duplicate, 1);
});

test('coach new-client email respects coachAlerts and is sent once per client', async () => {
  const source = fakeSource({ users: [
    { uid: 'coach', data: { username: 'coachy', isCoach: true } },
    { uid: 'quietCoach', data: { username: 'q', emailPrefs: { coachAlerts: false } } },
  ] });
  const { m, sent } = mailer(source);
  assert.equal(await m.sendCoachNewClient({ coachUid: 'coach', clientUid: 'c1', clientUsername: 'gael', via: 'coach_code' }), 'sent');
  assert.equal(await m.sendCoachNewClient({ coachUid: 'coach', clientUid: 'c1', clientUsername: 'gael' }), 'duplicate');
  assert.equal(await m.sendCoachNewClient({ coachUid: 'quietCoach', clientUid: 'c1', clientUsername: 'gael' }), 'skipped');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'gael joined you on Pocket Coach');
  assert.match(sent[0].headers['List-Unsubscribe'], /unsubscribe/);
});

test('firestore source: claim uses create() and treats ALREADY_EXISTS as a duplicate', async () => {
  const docs = new Map();
  const ref = path => ({
    create: async data => { if (docs.has(path)) { const e = new Error('6 ALREADY_EXISTS: Document already exists'); e.code = 6; throw e; } docs.set(path, data); },
    set: async data => docs.set(path, { ...docs.get(path), ...data }),
    delete: async () => docs.delete(path),
  });
  const db = { collection: () => ({ doc: uid => ({ collection: () => ({ doc: key => ref(`${uid}/${key}`) }) }) }) };
  const src = E.createFirestoreSource({ db, FieldValue, fbAuth: {} });
  assert.equal(await src.claim('u', 'welcome', { kind: 'welcome' }), true);
  assert.equal(await src.claim('u', 'welcome', { kind: 'welcome' }), false);
  await src.release('u', 'welcome');
  assert.equal(await src.claim('u', 'welcome', { kind: 'welcome' }), true);
});

// ── Routes ─────────────────────────────────────────────────────────────────

function serve(app) {
  return new Promise(resolve => {
    const server = http.createServer(app).listen(0, () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('unsubscribe routes: GET only confirms, POST (one-click or form) switches off', async () => {
  const db = fakeUsersDb({ u1: { username: 'gael', emailPrefs: { weeklyRecap: true, monthlySummary: true, reminders: true } } });
  const app = express();
  app.use('/email', P.createUnsubscribeRouter({ express, db, FieldValue, secret: SECRET, renderPage: E.renderUnsubscribePage, log: quietLog }));
  const { server, base } = await serve(app);
  try {
    const t = encodeURIComponent(P.createUnsubscribeToken(SECRET, 'u1', 'weeklyRecap'));
    const get = await fetch(`${base}/email/unsubscribe?t=${t}`);
    assert.equal(get.status, 200);
    assert.match(get.headers.get('content-security-policy'), /img-src https:\/\/pocketcoachcoms\.org/);
    assert.match(await get.text(), /Stop getting weekly recap emails\?/);
    assert.equal(db.users.u1.emailPrefs.weeklyRecap, true, 'GET changes nothing');

    // RFC 8058 one-click, as Gmail sends it.
    const one = await fetch(`${base}/email/unsubscribe?t=${t}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    assert.equal(one.status, 200);
    assert.equal(db.users.u1.emailPrefs.weeklyRecap, false);
    assert.equal(db.users.u1.emailPrefs.monthlySummary, true);
    assert.equal(db.users.u1.emailPrefs.source, 'unsubscribe');

    const all = await fetch(`${base}/email/unsubscribe?t=${t}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'scope=all' });
    assert.match(await all.text(), /all optional Pocket Coach emails/);
    assert.deepEqual(P.resolvePrefs(db.users.u1), { weeklyRecap: false, monthlySummary: false, reminders: false, coachAlerts: false });

    const bad = await fetch(`${base}/email/unsubscribe?t=nope`, { method: 'POST' });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test('preferences routes: GET resolves defaults, PUT saves the full explicit set', async () => {
  const db = fakeUsersDb({ u1: { consents: { marketingEmails: false } } });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: 'gael' }; next(); });
  const sendError = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });
  const sendSuccess = (res, status, data) => res.status(status).json({ success: true, data });
  app.use('/api/email-preferences', P.createPreferencesRouter({ express, db, FieldValue, resolveUid: async () => 'u1', sendError, sendSuccess, log: quietLog }));
  const { server, base } = await serve(app);
  try {
    const got = await (await fetch(`${base}/api/email-preferences`)).json();
    assert.deepEqual(got.data.prefs, { weeklyRecap: false, monthlySummary: false, reminders: false, coachAlerts: true });
    const put = await fetch(`${base}/api/email-preferences`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ weeklyRecap: true, junk: 1 }) });
    assert.deepEqual((await put.json()).data.prefs, { weeklyRecap: true, monthlySummary: false, reminders: false, coachAlerts: true });
    assert.equal(db.users.u1.emailPrefs.source, 'settings');
    assert.equal(db.users.u1.emailPrefs.monthlySummary, false);
    const empty = await fetch(`${base}/api/email-preferences`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(empty.status, 422);
  } finally { server.close(); }
});
