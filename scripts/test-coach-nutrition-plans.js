// Tests for coach nutrition plans (src/routes/coachNutritionPlans.js) against
// an in-memory stand-in for Firestore. All users are made up.
// Run: node scripts/test-coach-nutrition-plans.js
'use strict';

const path = require('path');
const express = require('express');
const { createCoachNutritionPlansRouter, currentTargets } = require(path.join(__dirname, '..', 'src', 'routes', 'coachNutritionPlans'));
const Model = require(path.join(__dirname, '..', 'src', 'nutrition', 'planModel'));

const results = [];
const check = (label, cond) => results.push({ label, pass: !!cond });

function fakeDb() {
  const docs = new Map();
  const clone = v => JSON.parse(JSON.stringify(v));
  function docRef(p) {
    return {
      id: p.split('/').pop(),
      get: async () => snap(p, docs.get(p)),
      set: async (data, opts) => { docs.set(p, opts && opts.merge ? { ...(docs.get(p) || {}), ...clone(data) } : clone(data)); },
      delete: async () => { docs.delete(p); },
    };
  }
  const snap = (p, data) => ({
    id: p.split('/').pop(), exists: data !== undefined, ref: docRef(p),
    data: () => (data === undefined ? undefined : clone(data)),
    get: f => (data == null ? undefined : data[f]),
  });
  const coll = (p, filters = []) => ({
    doc: id => docRef(`${p}/${id}`),
    where: (f, _op, v) => coll(p, [...filters, [f, v]]),
    get: async () => ({
      docs: [...docs.entries()]
        .filter(([k]) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/'))
        .filter(([, d]) => filters.every(([f, v]) => d[f] === v))
        .map(([k, d]) => snap(k, d)),
    }),
  });
  return { docs, collection: coll };
}

const sendError = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });
const sendSuccess = (res, status, data = {}) => res.status(status).json({ success: true, ...data });

(async () => {
  const db = fakeDb();
  const notified = [];
  const touched = [];
  const users = { coach: { uid: 'c1', username: 'coach_a' }, other: { uid: 'c2', username: 'coach_b' } };
  db.docs.set('coaches/c1/clients/u1', { athleteDisplayName: 'client_a', status: 'active', macroPlan: { days: { training: { protein: 1, carbs: 1, fat: 1 } } } });
  db.docs.set('coaches/c1/clients/u2', { athleteDisplayName: 'client_b', status: 'pending' });

  const clock = Date.UTC(2027, 0, 20, 9, 0, 0); // Wed 20 Jan 2027
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = users[req.get('x-user')]; next(); });
  app.use('/api/coach/nutrition-plans', createCoachNutritionPlansRouter({
    db, sendError, sendSuccess, resolveCallerUid: async u => u?.uid || null, now: () => new Date(clock),
    notify: async x => { notified.push(x); return 'notified'; },
    touch: async (c, list) => { touched.push([c, ...list]); },
  }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, user, body) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };

  try {
    const example = Model.example();
    let r = await call('PUT', '/api/coach/nutrition-plans/np_a', 'coach', { ...example, forName: 'New client (prospect)', clientUid: 'u1', pushedAt: 'x' });
    check('a plan is saved without a client', r.status === 200 && r.body.plan.id === 'np_a' && r.body.plan.weeks.length === 17 && r.body.plan.forName === 'New client (prospect)');
    check('the body cannot assign it', r.body.plan.clientUid === '' && r.body.plan.pushedAt === '');
    r = await call('PUT', '/api/coach/nutrition-plans/np_b', 'coach', { name: 'Empty', weeks: [] });
    check('a plan needs a week', r.status === 422);
    r = await call('PUT', '/api/coach/nutrition-plans/bad id', 'coach', example);
    check('a bad id is refused', r.status === 422);
    r = await call('GET', '/api/coach/nutrition-plans', 'other');
    check('another coach sees none of them', r.body.plans.length === 0);

    r = await call('POST', '/api/coach/nutrition-plans/np_a/assign', 'coach', { clientUid: 'ghost' });
    check('only roster clients can get it', r.status === 404);
    r = await call('POST', '/api/coach/nutrition-plans/np_a/assign', 'coach', { clientUid: 'u1', startDate: '2027-13-01' });
    check('a bad start date is refused', r.status === 422);

    r = await call('POST', '/api/coach/nutrition-plans/np_a/assign', 'coach', { clientUid: 'u1', startDate: '2027-01-04', message: 'Start Monday' });
    const asn = db.docs.get('users/u1/coachAssignment/c1');
    const roster = db.docs.get('coaches/c1/clients/u1');
    check('assigning sends a dated snapshot to the client', r.status === 200 && asn.nutritionPlan.planId === 'np_a' && asn.nutritionPlan.weeks[0].from === '2027-01-04' && asn.coachUsername === 'coach_a');
    check('the roster carries it and a summary', roster.nutritionPlan.weeks.length === 17 && /17 weeks from 2027-01-04/.test(roster.nutritionPlanSummary));
    check("today's targets fill macroTargets (week 3, 2400 − 300)", roster.macroTargets.calories === 2100 && asn.macroTargets.calories === 2100);
    check('the client is notified with the message', notified.length === 1 && notified[0].announce.kind === 'nutrition' && notified[0].announce.message === 'Start Monday' && asn.nutritionAnnouncement.key === notified[0].announce.key);
    check('the plan records its client', r.body.plan.clientUid === 'u1' && r.body.plan.clientName === 'client_a' && r.body.plan.startDate === '2027-01-04' && r.body.delivery === 'notified');
    check('coaching activity is recorded', touched.length === 1 && touched[0].join() === 'c1,u1');

    // Editing and pushing keeps the client in step, without a notification.
    const edited = { ...example, settings: { ...example.settings, maintenanceKcal: 2500 }, push: true };
    r = await call('PUT', '/api/coach/nutrition-plans/np_a', 'coach', edited);
    check('save + push updates the client quietly', r.body.pushed === true && db.docs.get('users/u1/coachAssignment/c1').nutritionPlan.weeks[2].kcal === 2200 && notified.length === 1);
    check('the assignment survives a save', r.body.plan.clientUid === 'u1' && r.body.plan.startDate === '2027-01-04');

    // A second plan for the same client replaces the first.
    await call('PUT', '/api/coach/nutrition-plans/np_c', 'coach', Model.blank('Maintenance block'));
    r = await call('POST', '/api/coach/nutrition-plans/np_c/assign', 'coach', { clientUid: 'u1', quiet: true });
    check('a quiet assign does not notify', r.status === 200 && notified.length === 1);
    check('the default start is the next Monday', r.body.plan.startDate === '2027-01-25');
    check('the client now has the new plan', db.docs.get('users/u1/coachAssignment/c1').nutritionPlan.planId === 'np_c');
    check('the old plan lets go of the client', db.docs.get('coaches/c1/nutritionPlans/np_a').clientUid === '');

    // Pending clients can hold a plan; they are not notified.
    r = await call('POST', '/api/coach/nutrition-plans/np_a/assign', 'coach', { clientUid: 'u2' });
    check('a pending client gets it without a notification', r.status === 200 && r.body.delivery === 'not_linked' && notified.length === 1 && db.docs.get('users/u2/coachAssignment/c1').nutritionPlan.planId === 'np_a');

    r = await call('POST', '/api/coach/nutrition-plans/np_c/unassign', 'coach');
    check('unassigning clears the client', r.status === 200 && db.docs.get('users/u1/coachAssignment/c1').nutritionPlan === null && r.body.plan.clientUid === '');
    r = await call('DELETE', '/api/coach/nutrition-plans/np_a', 'coach');
    check('deleting an assigned plan clears its client', r.status === 200 && db.docs.get('users/u2/coachAssignment/c1').nutritionPlan === null && !db.docs.has('coaches/c1/nutritionPlans/np_a'));

    // A plan with a nonsense kcal can't be sent.
    await call('PUT', '/api/coach/nutrition-plans/np_low', 'coach', { ...example, settings: { ...example.settings, maintenanceKcal: 900 } });
    r = await call('POST', '/api/coach/nutrition-plans/np_low/assign', 'coach', { clientUid: 'u1' });
    check('a plan with problems is refused', r.status === 422 && r.body.error.code === 'nutrition_plans.problems');

    // Training / rest split: the snapshot carries both days and the weekday pattern.
    const split = Model.example();
    split.phases.find(ph => ph.id === 'ph_rec').restKcalLess = 400;
    await call('PUT', '/api/coach/nutrition-plans/np_split', 'coach', split);
    r = await call('POST', '/api/coach/nutrition-plans/np_split/assign', 'coach', { clientUid: 'u1', startDate: '2027-01-04', quiet: true });
    const w3 = db.docs.get('users/u1/coachAssignment/c1').nutritionPlan.weeks[2];
    check('a split week sends training and rest days', r.status === 200 && w3.avgKcal === 2100 && w3.rest && w3.kcal - w3.rest.kcal === 400);
    check('the weekday pattern goes with it', db.docs.get('users/u1/coachAssignment/c1').nutritionPlan.schedule.wed === 'rest');
    check("macroTargets use this week's training day", db.docs.get('users/u1/coachAssignment/c1').macroTargets.calories === w3.kcal);

    check('currentTargets falls back to the next week with numbers', currentTargets({ weeks: [{ from: '2027-01-04', to: '2027-01-10', kcal: null }, { from: '2027-01-11', to: '2027-01-17', kcal: 2000, protein: 150, carbs: 200, fat: 60 }] }, '2027-01-05').calories === 2000);
  } finally {
    server.close();
  }

  const failed = results.filter(r => !r.pass);
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'} - ${r.label}`);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
