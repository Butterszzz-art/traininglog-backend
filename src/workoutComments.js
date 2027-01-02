// Comments under one logged workout, between a client and their coach.
//
// Storage (server-only, see firestore.rules):
//   workoutComments/{id}  { coachUid, clientUid, workoutId, workoutDate,
//                           workoutTitle, author: 'coach'|'client', authorName,
//                           text, createdAt }
//   roster.awaitingWorkoutReplies  [{ workoutId, date, title }], newest first:
//                           the client wrote last, so the coach's turn
//
// workoutId is the id the coach sees on GET /api/coach/workout-log and the
// client's app keeps on the workout. A first comment needs the client to share
// their full workouts; an existing thread stays open to both after that.
//
// Routes (createRouters):
//   client  GET  /api/client/workout-comments     every thread, and canStart
//           POST /api/client/workout-comments     { workoutId, date, title?, text, coachUid? }
//   coach   GET  /api/coach/clients/:clientUid/workout-comments
//           POST /api/coach/clients/:clientUid/workout-comments        { workoutId, date, title?, text }
//           POST /api/coach/clients/:clientUid/workout-comments/done   { workoutId }  no reply needed
// Comments are deleted when the coach ↔ client link ends and with either account.
'use strict';

const express = require('express');
const { cleanComment, isoDate } = require('./checkInComments');

const COMMENTS = 'workoutComments';
const MAX_ALL = 300;
const MAX_AWAITING = 24;

const line = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const byTime = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''));

function workoutRef(body) {
  const b = body && typeof body === 'object' ? body : {};
  const workoutId = typeof b.workoutId === 'string' || typeof b.workoutId === 'number' ? String(b.workoutId).trim() : '';
  const date = isoDate(typeof b.date === 'string' ? b.date.slice(0, 10) : '');
  if (!workoutId || workoutId.length > 160 || !date) return null;
  return { workoutId, date, title: line(b.title, 120) };
}

const awaiting = value => (Array.isArray(value) ? value : []).map(workoutRef).filter(Boolean);
const withoutWorkout = (list, workoutId) => awaiting(list).filter(x => x.workoutId !== workoutId);
const withWorkout = (list, ref) => [ref, ...withoutWorkout(list, ref.workoutId)]
  .sort((a, b) => b.date.localeCompare(a.date)).slice(0, MAX_AWAITING);

const out = (id, d) => ({
  id, coachUid: d.coachUid, workoutId: d.workoutId, workoutDate: d.workoutDate, workoutTitle: d.workoutTitle || '',
  author: d.author === 'coach' ? 'coach' : 'client', authorName: d.authorName || '', text: d.text || '', createdAt: d.createdAt,
});

async function listComments(db, { clientUid, coachUids }) {
  const allow = new Set(coachUids);
  const snap = await db.collection(COMMENTS).where('clientUid', '==', clientUid).get();
  return snap.docs.filter(d => allow.has(d.get('coachUid'))).map(d => out(d.id, d.data() || {})).sort(byTime).slice(-MAX_ALL);
}

// One coach ↔ client pair (unlink), or everything for a client or for a
// coach (account deletion).
async function deleteWorkoutComments(db, { coachUid, clientUid }) {
  let docs;
  if (clientUid) {
    docs = (await db.collection(COMMENTS).where('clientUid', '==', clientUid).get()).docs;
    if (coachUid) docs = docs.filter(d => d.get('coachUid') === coachUid);
  } else if (coachUid) {
    docs = (await db.collection(COMMENTS).where('coachUid', '==', coachUid).get()).docs;
  } else return 0;
  await Promise.all(docs.map(d => d.ref.delete()));
  return docs.length;
}

// deps.logsAllowed(clientUid) → does the client share their full workouts?
function createRouters({
  db, sendError, sendSuccess, resolveCallerUid,
  logsAllowed = async () => false,
  usernameForUid = async () => '',
  notifyComment = async () => {}, notifyReply = async () => {},
  now = () => new Date(),
}) {
  const roster = (coachUid, clientUid) => db.collection(`coaches/${coachUid}/clients`).doc(clientUid);
  const route = (where, message, handler) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const uid = await resolveCallerUid(req.user);
      if (!uid) return sendError(res, 409, 'coach.not_migrated', 'Your account needs to complete migration first. Contact support.');
      return await handler(req, res, uid);
    } catch (err) {
      console.error(`${where} failed:`, err && err.message);
      return sendError(res, 500, 'workout_comments.server_error', message);
    }
  };
  // Reads { workoutId, date, title, text }; answers the request when it's not valid.
  const input = (req, res) => {
    const ref = workoutRef(req.body);
    if (!ref) { sendError(res, 422, 'workout_comments.invalid_workout', 'Say which workout this is about.'); return null; }
    const text = cleanComment(req.body.text);
    if (!text) { sendError(res, 422, 'workout_comments.empty', 'Write a comment first.'); return null; }
    return { ref, text };
  };
  const mayWrite = async (pair, workoutId) => await logsAllowed(pair.clientUid)
    || (await listComments(db, { clientUid: pair.clientUid, coachUids: [pair.coachUid] })).some(c => c.workoutId === workoutId);
  const add = async (pair, ref, author, authorName, text) => {
    const doc = {
      ...pair, workoutId: ref.workoutId, workoutDate: ref.date, workoutTitle: ref.title,
      author, authorName: String(authorName || '').slice(0, 40), text, createdAt: now().toISOString(),
    };
    const docRef = db.collection(COMMENTS).doc();
    await docRef.set(doc);
    return out(docRef.id, doc);
  };

  // ── Client (mounted at /api/client/workout-comments) ──
  const client = express.Router();
  const activeCoaches = async uid => (await db.collection(`users/${uid}/coachInvites`).where('status', '==', 'active').get())
    .docs.map(d => ({ uid: d.id, username: d.get('coachUsername') || '' }));

  client.get('/', route('GET /api/client/workout-comments', 'Could not load the comments.', async (req, res, uid) => {
    const coaches = await activeCoaches(uid);
    if (!coaches.length) return sendSuccess(res, 200, { comments: [], coaches, canStart: false });
    const [comments, canStart] = await Promise.all([listComments(db, { clientUid: uid, coachUids: coaches.map(c => c.uid) }), logsAllowed(uid)]);
    return sendSuccess(res, 200, { comments, coaches, canStart });
  }));

  client.post('/', route('POST /api/client/workout-comments', 'Could not send your comment.', async (req, res, uid) => {
    const got = input(req, res);
    if (!got) return undefined;
    const coaches = await activeCoaches(uid);
    if (!coaches.length) return sendError(res, 409, 'workout_comments.no_coach', 'You are not linked to a coach.');
    const wanted = typeof req.body.coachUid === 'string' ? req.body.coachUid : '';
    const coach = wanted ? coaches.find(c => c.uid === wanted) : coaches.length === 1 ? coaches[0] : null;
    if (!coach) return sendError(res, 422, 'workout_comments.pick_coach', 'Choose which coach to write to.');
    const pair = { coachUid: coach.uid, clientUid: uid };
    if (!await mayWrite(pair, got.ref.workoutId)) return sendError(res, 403, 'coach.workout_log_not_shared', 'Turn on Full workouts in Your Coach first, so your coach can see this workout.');
    const comment = await add(pair, got.ref, 'client', req.user.username, got.text);
    const ref = roster(coach.uid, uid);
    const snap = await ref.get();
    if (snap.exists) await ref.set({ awaitingWorkoutReplies: withWorkout(snap.get('awaitingWorkoutReplies'), got.ref) }, { merge: true });
    await notifyReply({ coachUsername: coach.username || await usernameForUid(coach.uid), clientUsername: req.user.username, clientUid: uid, ...got.ref });
    return sendSuccess(res, 201, { comment });
  }));

  // ── Coach (mounted at /api/coach/clients/:clientUid) ──
  const coach = express.Router({ mergeParams: true });
  const linked = async (req, res, coachUid) => {
    const clientUid = String(req.params.clientUid || '').trim();
    if (!clientUid || clientUid.includes('/')) { sendError(res, 422, 'coach.missing_client_id', 'clientUid is required.'); return null; }
    const ref = roster(coachUid, clientUid);
    const snap = await ref.get();
    if (!snap.exists || (snap.get('status') || 'active') !== 'active') { sendError(res, 404, 'coach.not_linked', 'This client is not linked to your roster.'); return null; }
    return { pair: { coachUid, clientUid }, ref, snap };
  };

  coach.get('/workout-comments', route('GET /api/coach/clients/:id/workout-comments', 'Could not load the comments.', async (req, res, uid) => {
    const l = await linked(req, res, uid);
    if (!l) return undefined;
    return sendSuccess(res, 200, {
      comments: await listComments(db, { clientUid: l.pair.clientUid, coachUids: [uid] }),
      awaiting: awaiting(l.snap.get('awaitingWorkoutReplies')),
    });
  }));

  coach.post('/workout-comments', route('POST /api/coach/clients/:id/workout-comments', 'Could not send the comment.', async (req, res, uid) => {
    const l = await linked(req, res, uid);
    if (!l) return undefined;
    const got = input(req, res);
    if (!got) return undefined;
    if (!await mayWrite(l.pair, got.ref.workoutId)) return sendError(res, 403, 'coach.workout_log_not_shared', 'This client hasn’t shared their full workout log with you.');
    const comment = await add(l.pair, got.ref, 'coach', req.user.username, got.text);
    const left = withoutWorkout(l.snap.get('awaitingWorkoutReplies'), got.ref.workoutId);
    await l.ref.set({ awaitingWorkoutReplies: left }, { merge: true });
    await notifyComment({ coachUsername: req.user.username, clientUsername: l.snap.get('athleteDisplayName') || await usernameForUid(l.pair.clientUid), ...got.ref });
    return sendSuccess(res, 201, { comment, awaiting: left });
  }));

  coach.post('/workout-comments/done', route('POST /api/coach/clients/:id/workout-comments/done', 'Could not save that.', async (req, res, uid) => {
    const l = await linked(req, res, uid);
    if (!l) return undefined;
    const left = withoutWorkout(l.snap.get('awaitingWorkoutReplies'), String((req.body && req.body.workoutId) || ''));
    await l.ref.set({ awaitingWorkoutReplies: left }, { merge: true });
    return sendSuccess(res, 200, { awaiting: left });
  }));

  return { client, coach };
}

module.exports = { COMMENTS, awaiting, deleteWorkoutComments, createRouters };
