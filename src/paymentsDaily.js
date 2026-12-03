// Daily payments jobs (PAY2-10), run by functions-entry.js:
//
//   logTopCoachAiSpend   server log only: the 5 coaches using the most AI
//                        credits this month (fair-use watch, PAY2-10 B).
//   sendOffseasonReminders  one push 3 days before a pass ends and one 2 days
//                        after, while the off-season offer is open
//                        (src/offseason.js). Push only (src/push.js); each
//                        reminder goes once per account.
'use strict';

const { createAiMeter } = require('./aiMeter');
const { createOffseason, PASS_SOURCES } = require('./offseason');
const { toDate } = require('./entitlements');

const DAY_MS = 86400000;

async function logTopCoachAiSpend(db, { now = new Date(), log = console, n = 5 } = {}) {
  const meter = createAiMeter({ db, resolvePlan: async () => ({}), sendError: () => {}, clock: () => now, log });
  const top = await meter.topSpenders(n, now);
  const names = await Promise.all(top.map(t => db.collection('users').doc(t.userKey).get()
    .then(s => (s.exists ? s.get('username') || '' : ''), () => '')));
  const lines = top.map((t, i) => `${i + 1}. ${names[i] || t.userKey} (${t.tier}) ${t.credits} credits`);
  log.info(`[AI fair use] Top ${n} coaches by AI credits this month: ${lines.length ? lines.join('; ') : 'none'}`);
  return top;
}

// Pure: which reminder is due for a pass that ends at passEnd ('minus3',
// 'plus2' or null). Late runs still send, inside the offer window.
function dueReminder(passEnd, now, sent = {}) {
  const t = now.getTime() - passEnd.getTime();
  if (t >= -3 * DAY_MS && t < 0 && !sent.minus3) return 'minus3';
  if (t >= 2 * DAY_MS && t <= 7 * DAY_MS && !sent.plus2) return 'plus2';
  return null;
}

const REMINDER_TEXT = {
  minus3: 'Your pass ends in 3 days. Keep your data working in the off-season: Pro annual at the off-season price for the first year.',
  plus2: 'Show’s done. Keep your data working in the off-season: Pro annual at the off-season price for the first year.',
};

async function sendOffseasonReminders(db, { sender, now = new Date(), log = console } = {}) {
  if (!sender || !sender.enabled) return { checked: 0, sent: 0 };
  const offseason = createOffseason({ db, clock: () => now, log });
  // Passes ending between 7 days ago and 3 days from now.
  const snap = await db.collectionGroup('entitlements')
    .where('expiresAt', '>=', new Date(now.getTime() - 7 * DAY_MS))
    .where('expiresAt', '<=', new Date(now.getTime() + 3 * DAY_MS))
    .get();
  const uids = new Set();
  for (const d of snap.docs) {
    if (!PASS_SOURCES.has(d.get('source'))) continue;
    const uid = d.ref.parent.parent && d.ref.parent.parent.id;
    if (uid) uids.add(uid);
  }
  let sent = 0;
  for (const uid of uids) {
    try {
      const e = await offseason.eligibility(uid, now);
      const passEnd = toDate(e.passEnd);
      if (!e.eligible || !passEnd) continue;
      const userRef = db.collection('users').doc(uid);
      const user = await userRef.get();
      const key = dueReminder(passEnd, now, (user.exists && user.get('offseasonReminders')) || {});
      const username = user.exists ? user.get('username') : null;
      if (!key || !username) continue;
      // Recorded first, so a crash never sends the same reminder twice.
      await userRef.set({ offseasonReminders: { [key]: now.toISOString() } }, { merge: true });
      const n = await sender.sendToUsers(db, [String(username).toLowerCase()], {
        body: REMINDER_TEXT[key], threadId: 'offers', data: { type: 'offseason_offer', category: 'offers' },
      });
      sent += n > 0 ? 1 : 0;
    } catch (err) {
      log.warn(`[offseason] reminder for ${uid} failed:`, err.message);
    }
  }
  log.info(`[offseason] reminders: ${sent} sent, ${uids.size} pass holder(s) checked`);
  return { checked: uids.size, sent };
}

module.exports = { logTopCoachAiSpend, sendOffseasonReminders, dueReminder, REMINDER_TEXT };
