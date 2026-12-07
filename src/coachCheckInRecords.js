// The coach's own record of each check-in: what was discussed and decided,
// written from the client file's Overview. Private to the coach, never sent
// to the client (a coach who wants the client to see it sends a note too).
//
// Storage (server-only, see firestore.rules: no client rule matches):
//   coaches/{coachUid}/clients/{clientUid}/checkInRecords/{id}
//     { date: 'YYYY-MM-DD', text, context: { program, nutrition, bodyweight, food },
//       createdAt, updatedAt }
// It sits under the roster doc, so it goes with the link (recursiveDelete in
// unlinkCoachClient / client leave / account deletion).
//
// Routes (createRouter, mounted at /api/coach/clients/:clientUid):
//   GET    /checkin-records          newest first, up to 100
//   POST   /checkin-records          { date, text, context? }
//   PUT    /checkin-records/:id      { date?, text?, context? }
//   DELETE /checkin-records/:id
'use strict';

const express = require('express');

const RECORDS = 'checkInRecords';
const MAX_TEXT = 4000;
const MAX_CONTEXT = 300;
const MAX_LIST = 100;
const CONTEXT_KEYS = ['program', 'nutrition', 'bodyweight', 'food'];

function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const t = Date.parse(value + 'T00:00:00Z');
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== value ? null : value;
}

// Plain text; line breaks kept (at most two in a row).
function cleanText(value, max = MAX_TEXT) {
  if (typeof value !== 'string') return '';
  const s = value.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return Array.from(s).slice(0, max).join('');
}

// What the plan looked like when the record was written (one line each).
function cleanContext(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const k of CONTEXT_KEYS) {
    const v = cleanText(value[k], MAX_CONTEXT).replace(/\n/g, ' ');
    if (v) out[k] = v;
  }
  return out;
}

/** Body → fields to store, or { error }. `partial` for an edit (only what was sent). */
function parseRecord(body, { partial = false } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const out = {};
  if (!partial || b.date !== undefined) {
    const date = isoDate(b.date);
    if (!date) return { error: 'invalid_date' };
    out.date = date;
  }
  if (!partial || b.text !== undefined) {
    const text = cleanText(b.text);
    if (!text) return { error: 'empty' };
    out.text = text;
  }
  if (!partial || b.context !== undefined) out.context = cleanContext(b.context);
  return { record: out };
}

function toIso(ts) {
  if (!ts) return null;
  if (typeof ts.toDate === 'function') return ts.toDate().toISOString();
  if (ts instanceof Date) return ts.toISOString();
  return typeof ts === 'string' ? ts : null;
}

function recordOut(id, d) {
  return {
    id, date: d.date, text: d.text, context: d.context || {},
    createdAt: toIso(d.createdAt), updatedAt: toIso(d.updatedAt),
  };
}

// Newest check-in first; same date → newest written first.
const byNewest = (a, b) => String(b.date).localeCompare(String(a.date)) || String(b.createdAt || '').localeCompare(String(a.createdAt || ''));

const ERRORS = {
  invalid_date: [422, 'records.invalid_date', 'Date must be YYYY-MM-DD.'],
  empty: [422, 'records.empty', 'Write something first.'],
};

function createRouter({ db, sendError, sendSuccess, resolveCallerUid, now = () => new Date() }) {
  const router = express.Router({ mergeParams: true });
  const fail = (res, where, err, message) => {
    console.error(`${where} failed:`, err && err.message);
    return sendError(res, 500, 'records.server_error', message);
  };
  const bad = (res, code) => sendError(res, ...ERRORS[code]);

  // The coach's roster entry for this client (active or pending: a coach can
  // record a first call before the client accepts).
  const linked = async (req, res) => {
    const coachUid = await resolveCallerUid(req.user);
    if (!coachUid) { sendError(res, 409, 'coach.not_migrated', 'Your account needs to complete migration first. Contact support.'); return null; }
    const clientUid = String(req.params.clientUid || '').trim();
    if (!clientUid || clientUid.includes('/')) { sendError(res, 422, 'coach.missing_client_id', 'clientUid is required.'); return null; }
    const ref = db.collection(`coaches/${coachUid}/clients`).doc(clientUid);
    const snap = await ref.get();
    if (!snap.exists) { sendError(res, 404, 'coach.not_linked', 'This client is not linked to your roster.'); return null; }
    return { coachUid, clientUid, records: ref.collection(RECORDS) };
  };

  const idOr422 = (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) { sendError(res, 422, 'records.invalid_id', 'Unknown record.'); return null; }
    return id;
  };

  router.get('/checkin-records', async (req, res) => {
    try {
      const l = await linked(req, res);
      if (!l) return;
      const snap = await l.records.orderBy('date', 'desc').limit(MAX_LIST).get();
      const records = snap.docs.map(d => recordOut(d.id, d.data())).sort(byNewest);
      return sendSuccess(res, 200, { records });
    } catch (err) { return fail(res, 'GET /api/coach/clients/:id/checkin-records', err, 'Could not load your check-in records.'); }
  });

  router.post('/checkin-records', async (req, res) => {
    try {
      const l = await linked(req, res);
      if (!l) return;
      const parsed = parseRecord(req.body);
      if (parsed.error) return bad(res, parsed.error);
      const at = now();
      const data = { ...parsed.record, createdAt: at, updatedAt: at };
      const ref = l.records.doc();
      await ref.set(data);
      return sendSuccess(res, 201, { record: recordOut(ref.id, data) });
    } catch (err) { return fail(res, 'POST /api/coach/clients/:id/checkin-records', err, 'Could not save the record.'); }
  });

  router.put('/checkin-records/:id', async (req, res) => {
    try {
      const l = await linked(req, res);
      if (!l) return;
      const id = idOr422(req, res);
      if (!id) return;
      const parsed = parseRecord(req.body, { partial: true });
      if (parsed.error) return bad(res, parsed.error);
      const ref = l.records.doc(id);
      const snap = await ref.get();
      if (!snap.exists) return sendError(res, 404, 'records.not_found', 'That record no longer exists.');
      const data = { ...snap.data(), ...parsed.record, updatedAt: now() };
      await ref.set(data);
      return sendSuccess(res, 200, { record: recordOut(id, data) });
    } catch (err) { return fail(res, 'PUT /api/coach/clients/:id/checkin-records/:rid', err, 'Could not save the record.'); }
  });

  router.delete('/checkin-records/:id', async (req, res) => {
    try {
      const l = await linked(req, res);
      if (!l) return;
      const id = idOr422(req, res);
      if (!id) return;
      await l.records.doc(id).delete();
      return sendSuccess(res, 200, { id, deleted: true });
    } catch (err) { return fail(res, 'DELETE /api/coach/clients/:id/checkin-records/:rid', err, 'Could not delete the record.'); }
  });

  return router;
}

module.exports = { RECORDS, MAX_TEXT, isoDate, cleanText, cleanContext, parseRecord, recordOut, byNewest, createRouter };
