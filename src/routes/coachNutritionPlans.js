// Coach nutrition plans: week-by-week nutrition schedules in the coach's
// library (pocketcoach.nutritionPlan/1, src/nutrition/planModel.js).
//
// A plan exists with or without a client, so a coach can build one before the
// client has the app (optionally labelled with who it is for, or linked to a
// prospect) and assign it once they're on the roster. Assigning computes a
// dated snapshot on the server and writes it to the client's roster entry and
// to their coachAssignment mirror, where the phone turns it into date-ranged
// macro targets that switch by themselves every week.
//
// Storage (under the coach, removed with the coach's account):
//   coaches/{coachUid}/nutritionPlans/{id}  { ...plan, clientUid, clientName,
//     startDate, assignedAt, pushedAt, updatedAt }
//   coaches/{coachUid}/clients/{clientUid}  + users/{clientUid}/coachAssignment/{coachUid}
//     { nutritionPlan: snapshot | null, nutritionPlanSummary, macroTargets }
//
// Routes (/api/coach/nutrition-plans):
//   GET    /                    { plans }
//   PUT    /:id                 plan body → { plan }; push: true also re-sends it to the assigned client
//   DELETE /:id                 removes it (and takes it off the client it was assigned to)
//   POST   /:id/assign          { clientUid, startDate?, message?, quiet? } → { plan, snapshot, delivery }
//   POST   /:id/unassign        → { plan }
'use strict';

const express = require('express');
const Model = require('../nutrition/planModel');

const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_PLANS = 300;
// Fields only the server sets: who the plan is assigned to and when.
const ASSIGNMENT_KEYS = ['clientUid', 'clientName', 'assignedAt', 'pushedAt'];

const todayIso = now => now().toISOString().slice(0, 10);

/** The stored doc for a plan body (assignment fields come from `stored`). */
function toDoc(body, stored, nowIso) {
  const plan = Model.normalize(body);
  const doc = { ...plan, updatedAt: nowIso };
  delete doc.id;
  ASSIGNMENT_KEYS.forEach(k => { doc[k] = (stored && stored[k]) || ''; });
  // An assigned plan's start date changes only through assign.
  if (doc.clientUid) doc.startDate = stored.startDate || doc.startDate;
  return doc;
}

/** Today's targets for older app versions and the roster: the week holding today, else the first with numbers. */
function currentTargets(snapshot, today) {
  const weeks = snapshot.weeks.filter(w => w.kcal != null && w.carbs != null && w.fat != null);
  const w = weeks.find(x => x.from <= today && today <= x.to) || weeks.find(x => x.from > today) || null;
  return w ? { calories: w.kcal, protein: w.protein, carbs: w.carbs, fat: w.fat } : null;
}

function summaryOf(snapshot) {
  const n = snapshot.weeks.length;
  return `${snapshot.name} · ${n} week${n === 1 ? '' : 's'} from ${snapshot.startDate}`.slice(0, 200);
}

/**
 * deps.notify({ coachUid, coachUsername, clientUid, roster, announce }) → 'notified' | 'muted' | 'not_linked'
 * deps.touch(coachUid, [clientUid]) records coaching activity (optional).
 */
function createCoachNutritionPlansRouter({ db, sendError, sendSuccess, resolveCallerUid, notify = async () => 'muted', touch = async () => {}, now = () => new Date() }) {
  const router = express.Router();

  const uidOf = async (req, res) => {
    const uid = await resolveCallerUid(req.user);
    if (!uid) sendError(res, 409, 'coach.not_migrated', 'Your account needs to complete migration first. Contact support.');
    return uid;
  };
  const fail = (res, where, err, message) => {
    console.error(`${where} failed:`, err && err.message);
    return sendError(res, 500, 'nutrition_plans.server_error', message);
  };
  const plans = uid => db.collection(`coaches/${uid}/nutritionPlans`);
  const out = (id, data) => ({ ...data, id });

  // Writes (or clears) the client's copy on both docs.
  async function writeClient(coachUid, coachUsername, clientUid, snapshot) {
    const fields = snapshot
      ? { nutritionPlan: snapshot, nutritionPlanSummary: summaryOf(snapshot) }
      : { nutritionPlan: null, nutritionPlanSummary: '' };
    if (snapshot) {
      const targets = currentTargets(snapshot, todayIso(now));
      if (targets) fields.macroTargets = targets;
    }
    const at = now().toISOString();
    await db.collection(`coaches/${coachUid}/clients`).doc(clientUid).set({ ...fields, updatedAt: at }, { merge: true });
    await db.collection(`users/${clientUid}/coachAssignment`).doc(coachUid).set({ coachUsername, ...fields, updatedAt: at }, { merge: true });
    return fields;
  }

  // Takes the plan off its client, but only if that client still has this plan.
  async function clearClient(coachUid, coachUsername, planId, clientUid) {
    if (!clientUid) return;
    const roster = await db.collection(`coaches/${coachUid}/clients`).doc(clientUid).get();
    if (!roster.exists) return;
    const current = roster.get('nutritionPlan');
    if (current && current.planId === planId) await writeClient(coachUid, coachUsername, clientUid, null);
  }

  router.get('/', async (req, res) => {
    try {
      const uid = await uidOf(req, res);
      if (!uid) return undefined;
      const snap = await plans(uid).get();
      const list = snap.docs.map(d => out(d.id, d.data()))
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      return sendSuccess(res, 200, { plans: list });
    } catch (err) { return fail(res, 'GET /api/coach/nutrition-plans', err, 'Could not load your nutrition plans.'); }
  });

  router.put('/:id', async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!ID_RE.test(id)) return sendError(res, 422, 'nutrition_plans.invalid_id', 'Invalid plan id.');
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (!Array.isArray(body.weeks) || !body.weeks.length) return sendError(res, 422, 'nutrition_plans.invalid', 'Add at least one week.');
      const uid = await uidOf(req, res);
      if (!uid) return undefined;
      const ref = plans(uid).doc(id);
      const existing = await ref.get();
      if (!existing.exists && (await plans(uid).get()).docs.length >= MAX_PLANS) {
        return sendError(res, 409, 'nutrition_plans.too_many', `You have ${MAX_PLANS} nutrition plans. Remove one first.`);
      }
      const stored = existing.exists ? existing.data() : null;
      const doc = toDoc({ ...body, id }, stored, now().toISOString());
      let pushed = false;
      if (body.push === true && doc.clientUid) {
        const roster = await db.collection(`coaches/${uid}/clients`).doc(doc.clientUid).get();
        if (roster.exists) {
          await writeClient(uid, req.user.username, doc.clientUid, Model.toSnapshot({ ...doc, id }, doc.startDate));
          doc.pushedAt = doc.updatedAt;
          pushed = true;
        }
      }
      await ref.set(doc);
      return sendSuccess(res, 200, { plan: out(id, doc), pushed });
    } catch (err) { return fail(res, 'PUT /api/coach/nutrition-plans/:id', err, 'Could not save the plan.'); }
  });

  router.delete('/:id', async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!ID_RE.test(id)) return sendError(res, 404, 'nutrition_plans.not_found', 'Plan not found.');
      const uid = await uidOf(req, res);
      if (!uid) return undefined;
      const ref = plans(uid).doc(id);
      const snap = await ref.get();
      if (snap.exists) await clearClient(uid, req.user.username, id, snap.get('clientUid'));
      await ref.delete();
      return sendSuccess(res, 200, { deleted: id });
    } catch (err) { return fail(res, 'DELETE /api/coach/nutrition-plans/:id', err, 'Could not delete the plan.'); }
  });

  router.post('/:id/assign', async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!ID_RE.test(id)) return sendError(res, 404, 'nutrition_plans.not_found', 'Plan not found.');
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const clientUid = typeof body.clientUid === 'string' ? body.clientUid.trim() : '';
      if (!clientUid || clientUid.includes('/')) return sendError(res, 422, 'nutrition_plans.missing_client', 'Pick a client.');
      if (body.startDate != null && body.startDate !== '' && !Model.isIso(body.startDate)) {
        return sendError(res, 422, 'nutrition_plans.invalid_start', 'The start date must be a date (YYYY-MM-DD).');
      }
      const uid = await uidOf(req, res);
      if (!uid) return undefined;
      const ref = plans(uid).doc(id);
      const snap = await ref.get();
      if (!snap.exists) return sendError(res, 404, 'nutrition_plans.not_found', 'Plan not found.');
      const roster = await db.collection(`coaches/${uid}/clients`).doc(clientUid).get();
      if (!roster.exists) return sendError(res, 404, 'coach.not_linked', 'This client is not on your roster.');

      const stored = snap.data();
      const startDate = body.startDate || stored.startDate || Model.nextMonday(todayIso(now));
      const plan = Model.normalize({ ...stored, id, startDate });
      const problems = Model.problems(plan);
      if (problems.length) return sendError(res, 422, 'nutrition_plans.problems', problems[0]);
      const snapshot = Model.toSnapshot(plan, startDate);

      // One library plan per client and one client per library plan: the
      // plan's previous client and the client's previous plan let go.
      if (stored.clientUid && stored.clientUid !== clientUid) await clearClient(uid, req.user.username, id, stored.clientUid);
      const others = await plans(uid).where('clientUid', '==', clientUid).get();
      await Promise.all(others.docs.filter(d => d.id !== id).map(d => d.ref.set({ clientUid: '', clientName: '', assignedAt: '', pushedAt: '' }, { merge: true })));

      await writeClient(uid, req.user.username, clientUid, snapshot);
      const at = now().toISOString();
      const clientName = String(roster.get('athleteDisplayName') || roster.get('clientName') || roster.get('clientUsername') || '').slice(0, 80);
      const update = {
        clientUid, clientName, startDate,
        assignedAt: stored.clientUid === clientUid && stored.assignedAt ? stored.assignedAt : at,
        pushedAt: at,
      };
      await ref.set(update, { merge: true });

      let delivery = roster.get('status') === 'active' ? 'muted' : 'not_linked';
      if (body.quiet !== true && delivery === 'muted') {
        const message = typeof body.message === 'string' ? body.message.trim().slice(0, 500) : '';
        const key = `nutrition:${id}:${Date.parse(at).toString(36)}`;
        // The phone's "New from your coach" sheet reads this.
        await db.collection(`users/${clientUid}/coachAssignment`).doc(uid).set({
          nutritionAnnouncement: { planId: id, name: snapshot.name, message, at, key },
        }, { merge: true });
        delivery = await notify({
          coachUid: uid, coachUsername: req.user.username, clientUid, roster,
          announce: { kind: 'nutrition', name: snapshot.name, message, key },
        }) || delivery;
      }
      await touch(uid, [clientUid]);
      return sendSuccess(res, 200, { plan: out(id, { ...stored, ...update }), snapshot, delivery });
    } catch (err) { return fail(res, 'POST /api/coach/nutrition-plans/:id/assign', err, 'Could not send the plan.'); }
  });

  router.post('/:id/unassign', async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!ID_RE.test(id)) return sendError(res, 404, 'nutrition_plans.not_found', 'Plan not found.');
      const uid = await uidOf(req, res);
      if (!uid) return undefined;
      const ref = plans(uid).doc(id);
      const snap = await ref.get();
      if (!snap.exists) return sendError(res, 404, 'nutrition_plans.not_found', 'Plan not found.');
      await clearClient(uid, req.user.username, id, snap.get('clientUid'));
      const update = { clientUid: '', clientName: '', assignedAt: '', pushedAt: '' };
      await ref.set(update, { merge: true });
      return sendSuccess(res, 200, { plan: out(id, { ...snap.data(), ...update }) });
    } catch (err) { return fail(res, 'POST /api/coach/nutrition-plans/:id/unassign', err, 'Could not take the plan off the client.'); }
  });

  return router;
}

module.exports = { createCoachNutritionPlansRouter, toDoc, currentTargets, summaryOf, MAX_PLANS };
