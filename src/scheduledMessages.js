// Scheduled coach messages (FEAT-6). A coach writes a message now and picks
// when it goes out; at that time the sender delivers it through the same
// function as POST /api/coach/clients/:clientUid/notes (sendNote, passed in
// from server.js), so a scheduled message is a normal coach note in the
// thread, with the same push.
//
// Collection `scheduledMessages`, one doc per message:
//   { id, coachId, coachUsername, clientId, text, sendAt (UTC ISO), tz (IANA),
//     anchor: 'checkin' | 'session' | 'custom', repeatWeekly,
//     status: 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed',
//     createdAt, sentAt, noteId, seriesId }
//
// Delivery is at most once: a transaction moves the doc scheduled → sending
// before the note is written, so two overlapping runs (or a run racing
// "Send now") can't both send it. A doc stuck in `sending` (the process died
// mid-send) is marked `failed` after STUCK_MS rather than retried, because
// the note may already have gone out.
const express = require('express');

const COLLECTION = 'scheduledMessages';
const TEXT_MAX = 2000;
const MAX_AHEAD_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_SCHEDULED_PER_COACH = 50;
const ANCHORS = new Set(['checkin', 'session', 'custom']);
const STUCK_MS = 10 * 60 * 1000;
const WEEK_DAYS = 7;

// ── Time zones ───────────────────────────────────────────────────────────────

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0);
    return true;
  } catch (_) {
    return false;
  }
}

// Wall-clock parts of `date` in `tz`.
function localParts(date, tz) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const out = {};
  for (const p of fmt.formatToParts(date)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return { year: out.year, month: out.month, day: out.day, hour: out.hour % 24, minute: out.minute, second: out.second };
}

// Offset of `tz` from UTC at instant `ms`, in ms (Amsterdam summer → +2h).
function offsetAt(ms, tz) {
  const p = localParts(new Date(ms), tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// The UTC instant for a wall-clock time in `tz`. A time that doesn't exist
// (the hour skipped when clocks go forward) lands just after the gap.
function zonedToUtc({ year, month, day, hour, minute, second = 0 }, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  let ms = guess - offsetAt(guess, tz);
  const second2 = guess - offsetAt(ms, tz);
  if (second2 !== ms) ms = Math.max(ms, second2);
  return new Date(ms);
}

// Same local time in `tz`, 7 days later. Across a DST change this is 167 or
// 169 hours later in UTC, so "Thursday 07:00" stays 07:00 for the client.
function nextWeekSameLocal(sendAtIso, tz) {
  const zone = isValidTimeZone(tz) ? tz : 'UTC';
  const p = localParts(new Date(sendAtIso), zone);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + WEEK_DAYS));
  return zonedToUtc({
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: p.hour, minute: p.minute, second: p.second,
  }, zone).toISOString();
}

// ── Validation ───────────────────────────────────────────────────────────────

function cleanText(v) {
  return typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : '';
}

function err(status, code, message) {
  return { error: { status, code, message } };
}

function checkText(raw) {
  const text = cleanText(raw);
  if (!text) return err(422, 'scheduled.empty', 'Write a message first.');
  if (text.length > TEXT_MAX) return err(422, 'scheduled.too_long', `Messages are limited to ${TEXT_MAX} characters.`);
  return { value: text };
}

function checkSendAt(raw, now) {
  const ms = typeof raw === 'string' || typeof raw === 'number' ? Date.parse(typeof raw === 'number' ? new Date(raw).toISOString() : raw) : NaN;
  if (!Number.isFinite(ms)) return err(422, 'scheduled.invalid_time', 'Pick a valid date and time.');
  const nowMs = now.getTime();
  if (ms <= nowMs) return err(422, 'scheduled.in_past', 'Pick a time in the future.');
  if (ms - nowMs > MAX_AHEAD_MS) return err(422, 'scheduled.too_far', 'Messages can be scheduled up to 60 days ahead.');
  return { value: new Date(ms).toISOString() };
}

// Body of POST …/messages/scheduled → the fields to store, or { error }.
function validateCreate(body, now = new Date()) {
  const b = body && typeof body === 'object' ? body : {};
  const text = checkText(b.text);
  if (text.error) return text;
  const sendAt = checkSendAt(b.sendAt, now);
  if (sendAt.error) return sendAt;
  const tz = b.tz == null || b.tz === '' ? 'UTC' : b.tz;
  if (!isValidTimeZone(tz)) return err(422, 'scheduled.invalid_tz', 'Unknown time zone.');
  const anchor = b.anchor == null || b.anchor === '' ? 'custom' : b.anchor;
  if (!ANCHORS.has(anchor)) return err(422, 'scheduled.invalid_anchor', 'anchor must be checkin, session or custom.');
  return { value: { text: text.value, sendAt: sendAt.value, tz, anchor, repeatWeekly: b.repeatWeekly === true } };
}

// Body of PATCH → the changed fields, or { error }.
function validateUpdate(body, now = new Date()) {
  const b = body && typeof body === 'object' ? body : {};
  const out = {};
  if ('text' in b) {
    const t = checkText(b.text);
    if (t.error) return t;
    out.text = t.value;
  }
  if ('sendAt' in b) {
    const s = checkSendAt(b.sendAt, now);
    if (s.error) return s;
    out.sendAt = s.value;
  }
  if ('repeatWeekly' in b) out.repeatWeekly = b.repeatWeekly === true;
  if ('tz' in b) {
    if (!isValidTimeZone(b.tz)) return err(422, 'scheduled.invalid_tz', 'Unknown time zone.');
    out.tz = b.tz;
  }
  if ('anchor' in b) {
    if (!ANCHORS.has(b.anchor)) return err(422, 'scheduled.invalid_anchor', 'anchor must be checkin, session or custom.');
    out.anchor = b.anchor;
  }
  if (!Object.keys(out).length) return err(422, 'scheduled.nothing_to_change', 'Nothing to change.');
  return { value: out };
}

// What the API returns for one doc.
function publicShape(id, d) {
  return {
    id,
    clientId: d.clientId,
    text: d.text,
    sendAt: d.sendAt,
    tz: d.tz,
    anchor: d.anchor || 'custom',
    repeatWeekly: !!d.repeatWeekly,
    status: d.status,
    createdAt: d.createdAt || null,
    sentAt: d.sentAt || null,
  };
}

// ── Service ──────────────────────────────────────────────────────────────────

// sendNote({ coachUid, clientUid, coachUsername, text }) → { noteId }; the
// same function the notes route uses. It throws when the client is no longer
// on the roster.
function createScheduledMessages({ db, sendNote, now = () => new Date(), log = console }) {
  const col = () => db.collection(COLLECTION);

  async function countScheduled(coachUid) {
    const snap = await col().where('coachId', '==', coachUid).where('status', '==', 'scheduled').get();
    return snap.size != null ? snap.size : snap.docs.length;
  }

  async function create({ coachUid, coachUsername, clientUid, body }) {
    const v = validateCreate(body, now());
    if (v.error) return v;
    if (await countScheduled(coachUid) >= MAX_SCHEDULED_PER_COACH) {
      return err(429, 'scheduled.limit', `You can have up to ${MAX_SCHEDULED_PER_COACH} scheduled messages. Send or cancel some first.`);
    }
    const ref = col().doc();
    const doc = {
      id: ref.id, coachId: coachUid, coachUsername: coachUsername || '', clientId: clientUid,
      ...v.value, status: 'scheduled', createdAt: now().toISOString(), sentAt: null, seriesId: ref.id,
    };
    await ref.set(doc);
    return { value: publicShape(ref.id, doc) };
  }

  async function listForClient({ coachUid, clientUid }) {
    const snap = await col().where('coachId', '==', coachUid).where('clientId', '==', clientUid).get();
    return snap.docs
      .map(d => d.data())
      .filter(d => d.status === 'scheduled')
      .sort((a, b) => String(a.sendAt).localeCompare(String(b.sendAt)))
      .map(d => publicShape(d.id, d));
  }

  // The doc if it belongs to coachUid; never says whether another coach's
  // id exists.
  async function owned(coachUid, id) {
    if (typeof id !== 'string' || !id || id.includes('/')) return null;
    const snap = await col().doc(id).get();
    if (!snap.exists || snap.get('coachId') !== coachUid) return null;
    return snap;
  }

  async function update({ coachUid, id, body }) {
    const snap = await owned(coachUid, id);
    if (!snap) return err(404, 'scheduled.not_found', 'That scheduled message was not found.');
    if (snap.get('status') !== 'scheduled') return err(409, 'scheduled.not_editable', 'This message has already been sent or cancelled.');
    const v = validateUpdate(body, now());
    if (v.error) return v;
    const ref = col().doc(id);
    const ok = await db.runTransaction(async tx => {
      const cur = await tx.get(ref);
      if (!cur.exists || cur.get('status') !== 'scheduled') return false;
      tx.set(ref, { ...v.value, updatedAt: now().toISOString() }, { merge: true });
      return true;
    });
    if (!ok) return err(409, 'scheduled.not_editable', 'This message has already been sent or cancelled.');
    const after = await ref.get();
    return { value: publicShape(id, after.data()) };
  }

  async function cancel({ coachUid, id }) {
    const snap = await owned(coachUid, id);
    if (!snap) return err(404, 'scheduled.not_found', 'That scheduled message was not found.');
    const ref = col().doc(id);
    const ok = await db.runTransaction(async tx => {
      const cur = await tx.get(ref);
      if (!cur.exists || cur.get('status') !== 'scheduled') return false;
      tx.set(ref, { status: 'cancelled', cancelledAt: now().toISOString() }, { merge: true });
      return true;
    });
    if (!ok) return err(409, 'scheduled.not_editable', 'This message has already been sent or cancelled.');
    return { value: { id, status: 'cancelled' } };
  }

  // Claim → send → mark sent (and queue next week's copy). Returns
  // 'sent' | 'skipped' | 'failed'.
  async function deliver(id) {
    const ref = col().doc(id);
    const claimed = await db.runTransaction(async tx => {
      const cur = await tx.get(ref);
      if (!cur.exists || cur.get('status') !== 'scheduled') return null;
      tx.set(ref, { status: 'sending', claimedAt: now().toISOString() }, { merge: true });
      return cur.data();
    });
    if (!claimed) return 'skipped';

    let noteId = null;
    try {
      const out = await sendNote({
        coachUid: claimed.coachId, clientUid: claimed.clientId,
        coachUsername: claimed.coachUsername, text: claimed.text,
      });
      noteId = out && out.noteId ? out.noteId : null;
    } catch (e) {
      log.error && log.error(`[Scheduled messages] ${id} failed:`, e && e.message ? e.message : e);
      await ref.set({ status: 'failed', failedAt: now().toISOString(), error: String(e && e.message ? e.message : e).slice(0, 200) }, { merge: true });
      return 'failed';
    }

    const sentAt = now().toISOString();
    await db.runTransaction(async tx => {
      let nextRef = null;
      let nextSnap = null;
      let nextAt = null;
      if (claimed.repeatWeekly) {
        nextAt = nextWeekSameLocal(claimed.sendAt, claimed.tz);
        // Deterministic id: a retried transaction can't queue two copies.
        nextRef = col().doc(`${id}-w`);
        nextSnap = await tx.get(nextRef);
      }
      tx.set(ref, { status: 'sent', sentAt, noteId }, { merge: true });
      if (nextRef && !nextSnap.exists) {
        tx.set(nextRef, {
          id: nextRef.id, coachId: claimed.coachId, coachUsername: claimed.coachUsername || '', clientId: claimed.clientId,
          text: claimed.text, sendAt: nextAt, tz: claimed.tz, anchor: claimed.anchor || 'custom', repeatWeekly: true,
          status: 'scheduled', createdAt: sentAt, sentAt: null, seriesId: claimed.seriesId || id,
        });
      }
    });
    return 'sent';
  }

  async function sendNow({ coachUid, id }) {
    const snap = await owned(coachUid, id);
    if (!snap) return err(404, 'scheduled.not_found', 'That scheduled message was not found.');
    if (snap.get('status') !== 'scheduled') return err(409, 'scheduled.not_editable', 'This message has already been sent or cancelled.');
    const result = await deliver(id);
    if (result === 'skipped') return err(409, 'scheduled.not_editable', 'This message has already been sent or cancelled.');
    if (result === 'failed') return err(409, 'scheduled.send_failed', 'Could not send this message. Is the client still on your roster?');
    const after = await col().doc(id).get();
    return { value: publicShape(id, after.data()) };
  }

  // Every minute: send what's due, and give up on sends that never finished.
  async function runDue({ limit = 200 } = {}) {
    const nowIso = now().toISOString();
    const due = await col().where('status', '==', 'scheduled').where('sendAt', '<=', nowIso).limit(limit).get();
    const counts = { sent: 0, skipped: 0, failed: 0, stuck: 0 };
    for (const d of due.docs) {
      const r = await deliver(d.id);
      counts[r] += 1;
    }
    const sending = await col().where('status', '==', 'sending').limit(limit).get();
    const cutoff = now().getTime() - STUCK_MS;
    for (const d of sending.docs) {
      const at = Date.parse(d.get('claimedAt') || '');
      if (Number.isFinite(at) && at > cutoff) continue;
      await col().doc(d.id).set({ status: 'failed', failedAt: nowIso, error: 'interrupted' }, { merge: true });
      counts.stuck += 1;
    }
    return counts;
  }

  return { create, listForClient, update, cancel, sendNow, deliver, runDue };
}

// ── Routes (mounted at /api/coach, after authenticateToken + requireCoachPlan) ─

// `guard`: middleware run before each route here (auth, plan, rate limit).
// It is attached per route, not with router.use, so mounting this router at
// /api/coach doesn't put those checks on every other /api/coach path.
function createRouter({ db, service, sendError, sendSuccess, resolveCallerUid, clientTimeZone, guard = [] }) {
  const router = express.Router();

  const reply = (res, out, status = 200, key = 'message') => {
    if (out.error) return sendError(res, out.error.status, out.error.code, out.error.message);
    return sendSuccess(res, status, { [key]: out.value });
  };
  const fail = (res, where, e) => {
    console.error(`${where} failed:`, e);
    return sendError(res, 500, 'scheduled.server_error', 'Something went wrong with scheduled messages.');
  };
  const coachOf = async (req, res) => {
    const uid = await resolveCallerUid(req.user);
    if (!uid) { sendError(res, 409, 'coach.not_migrated', 'Your account needs to complete migration first. Contact support.'); return null; }
    return uid;
  };
  // Same ownership rule as the coach's message thread: an active roster
  // link, or a client the coach set up who has no account yet ('managed',
  // src/managedClients.js), who reads the note once they connect.
  const linkedClient = async (req, res, coachUid) => {
    const clientUid = String(req.params.clientId || '').trim();
    if (!clientUid || clientUid.includes('/')) { sendError(res, 422, 'coach.missing_client_id', 'clientId is required.'); return null; }
    const snap = await db.collection(`coaches/${coachUid}/clients`).doc(clientUid).get();
    if (!snap.exists || !['active', 'managed'].includes(snap.get('status') || 'active')) {
      sendError(res, 404, 'coach.not_linked', 'This client is not linked to your roster.');
      return null;
    }
    return clientUid;
  };

  router.post('/clients/:clientId/messages/scheduled', ...guard, async (req, res) => {
    try {
      const coachUid = await coachOf(req, res);
      if (!coachUid) return;
      const clientUid = await linkedClient(req, res, coachUid);
      if (!clientUid) return;
      const out = await service.create({ coachUid, coachUsername: req.user.username, clientUid, body: req.body });
      return reply(res, out, 201);
    } catch (e) { return fail(res, 'POST scheduled message', e); }
  });

  router.get('/clients/:clientId/messages/scheduled', ...guard, async (req, res) => {
    try {
      const coachUid = await coachOf(req, res);
      if (!coachUid) return;
      const clientUid = await linkedClient(req, res, coachUid);
      if (!clientUid) return;
      const [messages, clientTz] = await Promise.all([
        service.listForClient({ coachUid, clientUid }),
        clientTimeZone ? clientTimeZone(clientUid).catch(() => null) : null,
      ]);
      return sendSuccess(res, 200, { messages, clientTz: clientTz || null });
    } catch (e) { return fail(res, 'GET scheduled messages', e); }
  });

  router.patch('/messages/scheduled/:id', ...guard, async (req, res) => {
    try {
      const coachUid = await coachOf(req, res);
      if (!coachUid) return;
      return reply(res, await service.update({ coachUid, id: req.params.id, body: req.body }));
    } catch (e) { return fail(res, 'PATCH scheduled message', e); }
  });

  router.post('/messages/scheduled/:id/send-now', ...guard, async (req, res) => {
    try {
      const coachUid = await coachOf(req, res);
      if (!coachUid) return;
      return reply(res, await service.sendNow({ coachUid, id: req.params.id }));
    } catch (e) { return fail(res, 'POST scheduled send-now', e); }
  });

  router.delete('/messages/scheduled/:id', ...guard, async (req, res) => {
    try {
      const coachUid = await coachOf(req, res);
      if (!coachUid) return;
      return reply(res, await service.cancel({ coachUid, id: req.params.id }));
    } catch (e) { return fail(res, 'DELETE scheduled message', e); }
  });

  return router;
}

module.exports = {
  COLLECTION, TEXT_MAX, MAX_SCHEDULED_PER_COACH, STUCK_MS,
  isValidTimeZone, localParts, zonedToUtc, nextWeekSameLocal,
  validateCreate, validateUpdate, publicShape,
  createScheduledMessages, createRouter,
};
