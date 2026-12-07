/* Coach nutrition plans (pocketcoach.nutritionPlan/1): pure model.
 *
 * ONE FILE, TWO REPOS. This exact file is src/js/nutrition-plan-model.js in
 * TrainingLog-mobile and src/nutrition/planModel.js in traininglog-backend
 * (the server normalizes saved plans and builds the client's snapshot with
 * it). Edit it in the app and copy it over with
 *   node scripts/sync-nutrition-plan-model.js ../TrainingLog-mobile/src/js/nutrition-plan-model.js
 *
 * A plan is a coach's week-by-week nutrition schedule, built like a
 * spreadsheet: a few inputs (body weight, maintenance, fat per kg), a set of
 * phase types that say how each week's numbers follow from those inputs
 * (kcal = log only / maintenance ± offset / a fixed number; protein and fat
 * in g per kg; the weight change to aim for), then one row per week picking
 * a phase, with optional overrides, the program block it lines up with and a
 * note. Adjustment rules ("when / situation / action") sit beside it.
 *
 * Training / rest days: a phase (or one week) can give rest days fewer kcal
 * than training days. The week's kcal stays the daily average over the week;
 * training days get more and rest days less so the average holds, with the
 * same protein and fat, so only carbs move. The plan's training weekdays say
 * how many training days a week there are and, unless the client picks their
 * own days, which ones (the phone's Macros tab follows that pattern).
 *
 * Plans live in the coach's library (coaches/{uid}/nutritionPlans) with or
 * without a client, so a coach can build one before the client has the app
 * and assign it later. Assigning sends a snapshot (toSnapshot) to the client:
 * dated weeks with final numbers, which the phone turns into date-ranged
 * macro phases (toMacroPhases) so its Macros tab changes targets by itself.
 *
 *   NutritionPlanModel.blank(name) / example() → plan
 *   NutritionPlanModel.normalize(plan) → plan (defaults filled, ids fixed)
 *   NutritionPlanModel.computeWeeks(plan) → [{ week, phase, kcal, protein, carbs, fat, goal, bodyweightKg, ... }]
 *   NutritionPlanModel.toSnapshot(plan, startDate) → what the client gets
 *   NutritionPlanModel.toMacroPhases(snapshot) → [{ from, to, days: { training }, note, ... }]
 *   NutritionPlanModel.weekFor(snapshot, isoDate) → the snapshot week holding that date, or null
 */
(function (root) {
  'use strict';

  const SCHEMA = 'pocketcoach.nutritionPlan/1';
  const MAX_WEEKS = 104;
  const MAX_PHASES = 12;
  const MAX_RULES = 40;
  const KCAL_MODES = ['log', 'offset', 'fixed'];
  const GOAL_MODES = ['measure', 'stable', 'range', 'text'];
  const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const DEFAULT_TRAINING_DAYS = ['mon', 'tue', 'thu', 'fri'];
  const COLORS = ['#7c8a99', '#c0563f', '#d39b3a', '#4f8a6b', '#4f6fa8', '#8a5fa8', '#b0607e', '#5a9aa8'];

  const num = (v, min, max) => {
    if (v === '' || v == null) return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(min, n));
  };
  const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const round1 = n => Math.round(n * 10) / 10;

  function uid(prefix) {
    return prefix + Math.random().toString(36).slice(2, 8);
  }

  // ── Dates (UTC calendar days) ───────────────────────────────────────
  function isIso(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(s + 'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }
  function addDays(iso, days) {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  /** The Monday on or after `iso` (or today). */
  function nextMonday(iso) {
    const base = isIso(iso) ? iso : new Date().toISOString().slice(0, 10);
    const wd = new Date(base + 'T00:00:00Z').getUTCDay(); // 0 = Sun
    return addDays(base, (8 - wd) % 7);
  }

  // ── Phase types ─────────────────────────────────────────────────────
  function phase(p, i) {
    const x = p && typeof p === 'object' ? p : {};
    const kcalMode = KCAL_MODES.includes(x.kcalMode) ? x.kcalMode : 'offset';
    const goalMode = GOAL_MODES.includes(x.goalMode) ? x.goalMode : 'stable';
    return {
      id: typeof x.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(x.id) ? x.id : uid('ph_'),
      name: text(x.name, 40) || 'Phase ' + (i + 1),
      color: typeof x.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(x.color) ? x.color : COLORS[i % COLORS.length],
      kcalMode,
      // offset: kcal added to maintenance (negative = deficit). fixed: kcal per day.
      kcalValue: num(x.kcalValue, kcalMode === 'fixed' ? 0 : -3000, kcalMode === 'fixed' ? 10000 : 3000) ?? 0,
      proteinPerKg: num(x.proteinPerKg, 0, 5) ?? 1.8,
      fatPerKg: num(x.fatPerKg, 0, 5), // null = the plan's default
      goalMode,
      // range: weekly change as % of body weight (negative = loss).
      goalMin: num(x.goalMin, -3, 3),
      goalMax: num(x.goalMax, -3, 3),
      // stable: how much drift per week still counts as stable (kg).
      goalTolerance: num(x.goalTolerance, 0, 5) ?? 0.2,
      goalText: text(x.goalText, 80),
      // Rest days get this many kcal less than training days (0 = same every day).
      restKcalLess: num(x.restKcalLess, 0, 2000) ?? 0,
    };
  }

  /** The default phase types: a starting point coaches edit or delete. */
  function defaultPhases() {
    return [
      { id: 'ph_log', name: 'Baseline log', kcalMode: 'log', proteinPerKg: 2.1, goalMode: 'measure' },
      { id: 'ph_cut', name: 'Deficit', kcalMode: 'offset', kcalValue: -300, proteinPerKg: 2.1, goalMode: 'range', goalMin: -0.5, goalMax: -0.3 },
      { id: 'ph_mtn', name: 'Maintenance', kcalMode: 'offset', kcalValue: 0, proteinPerKg: 1.8, goalMode: 'stable', goalTolerance: 0.2 },
      { id: 'ph_bld', name: 'Surplus', kcalMode: 'offset', kcalValue: 250, proteinPerKg: 1.8, goalMode: 'range', goalMin: 0.25, goalMax: 0.25 },
    ].map(phase);
  }

  // ── Plan ────────────────────────────────────────────────────────────
  function settings(s) {
    const x = s && typeof s === 'object' ? s : {};
    return {
      bodyweightKg: num(x.bodyweightKg, 30, 300) ?? 80,
      maintenanceKcal: num(x.maintenanceKcal, 800, 8000) ?? 2400,
      fatPerKg: num(x.fatPerKg, 0.3, 3) ?? 0.8,
      trainingWeekdays: Array.isArray(x.trainingWeekdays)
        ? WEEKDAYS.filter(d => x.trainingWeekdays.includes(d))
        : DEFAULT_TRAINING_DAYS.slice(),
      // true = the client marks training days themselves in the Macros tab.
      clientPicksDays: x.clientPicksDays === true,
    };
  }

  function week(w, phaseIds, fallbackPhase) {
    const x = w && typeof w === 'object' ? w : {};
    return {
      phaseId: phaseIds.has(x.phaseId) ? x.phaseId : fallbackPhase,
      bodyweightKg: num(x.bodyweightKg, 30, 300), // null = carry the last one forward
      kcal: num(x.kcal, 0, 10000),                // overrides (null = from the phase)
      protein: num(x.protein, 0, 1000),
      fat: num(x.fat, 0, 1000),
      restKcalLess: num(x.restKcalLess, 0, 2000), // null = from the phase
      block: text(x.block, 60),
      note: text(x.note, 300),
    };
  }

  function rule(r) {
    const x = r && typeof r === 'object' ? r : {};
    return { when: text(x.when, 60), situation: text(x.situation, 200), action: text(x.action, 300) };
  }

  function normalize(input) {
    const p = input && typeof input === 'object' ? input : {};
    const phases = (Array.isArray(p.phases) && p.phases.length ? p.phases : defaultPhases()).slice(0, MAX_PHASES).map(phase);
    // Ids must be unique (a pasted or duplicated phase can repeat one).
    const seen = new Set();
    phases.forEach(ph => { if (seen.has(ph.id)) ph.id = uid('ph_'); seen.add(ph.id); });
    const ids = new Set(phases.map(ph => ph.id));
    const weeks = (Array.isArray(p.weeks) ? p.weeks : []).slice(0, MAX_WEEKS).map(w => week(w, ids, phases[0].id));
    return {
      schema: SCHEMA,
      id: typeof p.id === 'string' ? p.id : '',
      name: text(p.name, 80) || 'Nutrition plan',
      forName: text(p.forName, 80),
      leadId: typeof p.leadId === 'string' ? p.leadId.slice(0, 128) : '',
      notes: text(p.notes, 1000),
      settings: settings(p.settings),
      phases,
      weeks,
      rules: (Array.isArray(p.rules) ? p.rules : []).slice(0, MAX_RULES).map(rule).filter(r => r.when || r.situation || r.action),
      shareRules: p.shareRules === true,
      startDate: isIso(p.startDate) ? p.startDate : '',
      clientUid: typeof p.clientUid === 'string' ? p.clientUid : '',
      clientName: text(p.clientName, 80),
      assignedAt: typeof p.assignedAt === 'string' ? p.assignedAt : '',
      pushedAt: typeof p.pushedAt === 'string' ? p.pushedAt : '',
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : '',
    };
  }

  function blank(name) {
    const phases = defaultPhases();
    return normalize({ name: name || 'New nutrition plan', phases, weeks: Array.from({ length: 8 }, () => ({ phaseId: phases[2].id })) });
  }

  /**
   * A worked example: two weeks of logging to find maintenance, a small
   * deficit (recomposition) with a travel week, straight back to maintenance,
   * then a slow surplus — with the rules a coach would follow along the way.
   */
  function example() {
    const phases = [
      { id: 'ph_log', name: 'Baseline log', kcalMode: 'log', proteinPerKg: 2.1, goalMode: 'measure' },
      { id: 'ph_rec', name: 'Recomp', kcalMode: 'offset', kcalValue: -300, proteinPerKg: 2.1, goalMode: 'range', goalMin: -0.5, goalMax: -0.3 },
      { id: 'ph_trv', name: 'Recomp: travel', kcalMode: 'offset', kcalValue: 0, proteinPerKg: 2.1, goalMode: 'stable', goalTolerance: 0.2 },
      { id: 'ph_mtn', name: 'Maintenance', kcalMode: 'offset', kcalValue: 0, proteinPerKg: 1.8, goalMode: 'stable', goalTolerance: 0.2 },
      { id: 'ph_sur', name: 'Surplus', kcalMode: 'offset', kcalValue: 250, proteinPerKg: 1.8, goalMode: 'range', goalMin: 0.25, goalMax: 0.25 },
    ];
    const W = (phaseId, block, note) => ({ phaseId, block, note: note || '' });
    return normalize({
      name: 'Recomp → maintenance → surplus (17 weeks)',
      notes: 'Maintenance starts as the app estimate; replace it with the 2-week logged average at the end of week 2. Update body weight every 4 weeks.',
      settings: { bodyweightKg: 80, maintenanceKcal: 2400, fatPerKg: 0.8 },
      phases,
      weeks: [
        W('ph_log', 'Standardisation 1', 'Log food and weigh in daily. Hit protein from day 1.'),
        W('ph_log', 'Standardisation 1', 'End of this week: set maintenance from the logged average.'),
        W('ph_rec', 'Standardisation 1'),
        W('ph_rec', 'Standardisation 1', 'Heaviest week of the block.'),
        W('ph_rec', 'Volumising 1', 'Volume ramp starts.'),
        W('ph_rec', 'Volumising 1'),
        W('ph_rec', 'Volumising 1 (overreach)', 'Finishers only if last week’s reps held.'),
        W('ph_trv', 'Deload / travel', 'Eat around maintenance while travelling; protein first.'),
        W('ph_mtn', 'Standardisation 2', 'Straight to maintenance. No slow reverse diet.'),
        W('ph_mtn', 'Standardisation 2'),
        W('ph_mtn', 'Standardisation 2', 'Beat week 4 loads.'),
        W('ph_mtn', 'Deload / travel'),
        W('ph_sur', 'Volumising 2', 'Update body weight first.'),
        W('ph_sur', 'Volumising 2'),
        W('ph_sur', 'Volumising 2 (overreach)'),
        W('ph_sur', 'Deload / travel', 'Keep eating; protein first.'),
        W('ph_sur', 'Re-entry + test', 'AMRAP test on main lifts.'),
      ],
      rules: [
        { when: 'End of week 2', situation: 'Weight stable on logged intake', action: 'Logged average = maintenance. Enter it in the plan inputs.' },
        { when: 'End of week 2', situation: 'Weight dropping more than 0.5%/wk', action: 'Already in a big deficit: set maintenance so the deficit is moderate (~300 kcal).' },
        { when: 'Recomp', situation: 'Losing faster than 0.5%/wk for 2 weeks', action: 'Add 100-150 kcal/day.' },
        { when: 'Recomp', situation: 'Losing under 0.3%/wk and waist not shrinking', action: 'Remove 100-150 kcal/day.' },
        { when: 'Start of maintenance', situation: 'Coming out of the deficit', action: 'Go straight to maintenance in one step.' },
        { when: 'Surplus', situation: 'Gaining faster than 0.5%/wk (2-week average)', action: 'Remove 100 kcal/day.' },
        { when: 'Surplus', situation: 'No gain after 2 weeks', action: 'Add 100-150 kcal/day.' },
        { when: 'Every week', situation: 'Tracking', action: 'Daily morning weigh-in (judge the weekly average), waist, photos, logged lifts.' },
      ],
    });
  }

  // ── Computation ─────────────────────────────────────────────────────
  const signed = n => (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(n).toFixed(2);

  /** The weight-change goal for a phase at a body weight, as a short line. */
  function goalLine(ph, bw) {
    if (ph.goalMode === 'measure') return 'Measure the trend';
    if (ph.goalMode === 'text') return ph.goalText || '';
    if (ph.goalMode === 'stable') return 'Stable (within ' + round1(ph.goalTolerance) + ' kg/wk)';
    const a = ph.goalMin == null ? ph.goalMax : ph.goalMin;
    const b = ph.goalMax == null ? ph.goalMin : ph.goalMax;
    if (a == null) return '';
    const lo = Math.min(a, b) * bw / 100;
    const hi = Math.max(a, b) * bw / 100;
    if (Math.abs(hi - lo) < 0.005) return signed(lo) + ' kg/wk';
    // Losses read from the smaller loss to the bigger one.
    return hi <= 0 ? signed(hi) + ' to ' + signed(lo) + ' kg/wk' : signed(lo) + ' to ' + signed(hi) + ' kg/wk';
  }

  /** The weekly change range in kg (min, max), or null when the phase has no numeric goal. */
  function goalRangeKg(ph, bw) {
    if (ph.goalMode === 'stable') return { min: -ph.goalTolerance, max: ph.goalTolerance };
    if (ph.goalMode !== 'range') return null;
    const a = ph.goalMin == null ? ph.goalMax : ph.goalMin;
    const b = ph.goalMax == null ? ph.goalMin : ph.goalMax;
    if (a == null) return null;
    const r2 = n => Math.round(n * 100) / 100;
    return { min: r2(Math.min(a, b) * bw / 100), max: r2(Math.max(a, b) * bw / 100) };
  }

  /**
   * One row per week with the final numbers. Overrides win over the phase;
   * a week's body weight carries forward to later weeks until another week
   * sets one. Carbs fill the kcal left after protein and fat (null on a
   * log-only week, which has no kcal target).
   */
  /** One day's macros: protein and fat as given (fat trimmed if needed), carbs fill the kcal. */
  function dayMacros(kcal, protein, fat) {
    let f = fat;
    if (protein * 4 + f * 9 > kcal) f = Math.max(0, Math.floor((kcal - protein * 4) / 9));
    return { kcal, protein, carbs: Math.max(0, Math.round((kcal - protein * 4 - f * 9) / 4)), fat: f };
  }

  /** Training days per week for the split (the plan's weekdays; 4 if none are set). */
  function trainingDayCount(settings) {
    const n = (settings.trainingWeekdays || []).length;
    return n >= 1 && n <= 7 ? n : 4;
  }

  /** Training and rest kcal around a weekly average, rest days `less` kcal lower. */
  function splitKcal(avg, less, trainingDays) {
    if (!less || trainingDays >= 7) return { training: avg, rest: null };
    const training = Math.round(avg + less * (7 - trainingDays) / 7);
    return { training, rest: Math.max(0, training - Math.round(less)) };
  }

  function computeWeeks(input) {
    const plan = normalize(input);
    const byId = new Map(plan.phases.map(ph => [ph.id, ph]));
    const trainingDays = trainingDayCount(plan.settings);
    let bw = plan.settings.bodyweightKg;
    return plan.weeks.map((w, i) => {
      const ph = byId.get(w.phaseId) || plan.phases[0];
      if (w.bodyweightKg != null) bw = w.bodyweightKg;
      const logOnly = ph.kcalMode === 'log' && w.kcal == null;
      const phaseKcal = ph.kcalMode === 'fixed' ? ph.kcalValue : ph.kcalMode === 'offset' ? plan.settings.maintenanceKcal + ph.kcalValue : null;
      const kcal = w.kcal != null ? Math.round(w.kcal) : phaseKcal == null ? null : Math.round(phaseKcal);
      const protein = w.protein != null ? Math.round(w.protein) : Math.round(bw * ph.proteinPerKg);
      const fatPerKg = ph.fatPerKg != null ? ph.fatPerKg : plan.settings.fatPerKg;
      const fat = w.fat != null ? Math.round(w.fat) : Math.round(bw * fatPerKg);
      const restKcalLess = w.restKcalLess != null ? Math.round(w.restKcalLess) : Math.round(ph.restKcalLess || 0);
      let training = null;
      let rest = null;
      if (kcal != null) {
        const k = splitKcal(kcal, restKcalLess, trainingDays);
        // Same fat on both days: the lower day decides if it has to be trimmed.
        const lowest = k.rest == null ? k.training : k.rest;
        const dayFat = dayMacros(lowest, protein, fat).fat;
        training = dayMacros(k.training, protein, dayFat);
        rest = k.rest == null ? null : dayMacros(k.rest, protein, dayFat);
      }
      return {
        week: i + 1,
        phaseId: ph.id,
        phase: ph.name,
        color: ph.color,
        logOnly,
        kcal, // the daily average over the week
        protein,
        // Training day (= every day without a split); rest day only with a split.
        training,
        rest,
        restKcalLess: kcal == null ? 0 : restKcalLess,
        carbs: training ? training.carbs : null,
        fat: training ? training.fat : null,
        bodyweightKg: round1(bw),
        goal: goalLine(ph, bw),
        goalRange: goalRangeKg(ph, bw),
        block: w.block,
        note: w.note,
        overridden: { kcal: w.kcal != null, protein: w.protein != null, fat: w.fat != null, bodyweightKg: w.bodyweightKg != null, restKcalLess: w.restKcalLess != null },
      };
    });
  }

  /** Phase blocks for a timeline bar: consecutive weeks with the same phase. */
  function phaseRuns(input) {
    const rows = computeWeeks(input);
    const runs = [];
    rows.forEach(r => {
      const last = runs[runs.length - 1];
      if (last && last.phaseId === r.phaseId) { last.weeks++; last.to = r.week; } else runs.push({ phaseId: r.phaseId, phase: r.phase, color: r.color, from: r.week, to: r.week, weeks: 1 });
    });
    return runs;
  }

  /** Problems that should stop a push, as readable lines. */
  function problems(input) {
    const plan = normalize(input);
    const out = [];
    if (!plan.weeks.length) out.push('Add at least one week.');
    computeWeeks(plan).forEach(r => {
      const low = r.rest ? r.rest.kcal : r.kcal;
      if (low != null && low < 1000) out.push('Week ' + r.week + ': ' + low + ' kcal' + (r.rest ? ' on rest days' : '') + ' is very low. Check the inputs.');
      if (low != null && r.protein * 4 > low) out.push('Week ' + r.week + ': protein alone is more than the ' + (r.rest ? 'rest-day ' : '') + 'kcal target.');
    });
    return out;
  }

  /**
   * What the client receives: dated weeks with final numbers, plus the rules
   * when the coach shares them. `startDate` is the plan's first day (a
   * Monday is usual but not required).
   */
  function toSnapshot(input, startDate) {
    const plan = normalize(input);
    const start = isIso(startDate) ? startDate : (plan.startDate || nextMonday());
    const rows = computeWeeks(plan);
    const days = plan.settings.trainingWeekdays;
    // Which weekdays are training days, for the phone; only when some week
    // has a split and the coach picked the days.
    const schedule = rows.some(r => r.rest) && !plan.settings.clientPicksDays && days.length
      ? Object.fromEntries(WEEKDAYS.map(d => [d, days.includes(d) ? 'training' : 'rest']))
      : null;
    return {
      schema: SCHEMA,
      planId: plan.id,
      name: plan.name,
      startDate: start,
      note: plan.notes,
      schedule,
      weeks: rows.map(r => ({
        week: r.week,
        from: addDays(start, (r.week - 1) * 7),
        to: addDays(start, r.week * 7 - 1),
        phase: r.phase,
        color: r.color,
        logOnly: r.logOnly,
        // Training-day numbers (every day when there's no split), so an app
        // that only knows one target per week still gets a sensible one.
        kcal: r.training ? r.training.kcal : null,
        protein: r.protein,
        carbs: r.carbs,
        fat: r.fat,
        avgKcal: r.kcal,
        rest: r.rest ? { kcal: r.rest.kcal, protein: r.rest.protein, carbs: r.rest.carbs, fat: r.rest.fat } : null,
        bodyweightKg: r.bodyweightKg,
        goal: r.goal,
        block: r.block,
        note: r.note,
      })),
      rules: plan.shareRules ? plan.rules : [],
    };
  }

  /** The snapshot week holding `iso`, or null (before the start / after the end). */
  function weekFor(snapshot, iso) {
    const weeks = snapshot && Array.isArray(snapshot.weeks) ? snapshot.weeks : [];
    return weeks.find(w => w.from <= iso && iso <= w.to) || null;
  }

  /**
   * Date-ranged macro phases for the phone's Macros tab (same shape as
   * PlanToday.macroPhases): one per week with a kcal target. A log-only week
   * gets no range, so the client's own targets apply while they log.
   */
  function toMacroPhases(snapshot) {
    const weeks = snapshot && Array.isArray(snapshot.weeks) ? snapshot.weeks : [];
    const schedule = snapshot && snapshot.schedule ? snapshot.schedule : null;
    return weeks.filter(w => !w.logOnly && w.kcal != null && w.carbs != null && w.fat != null).map(w => {
      const days = { training: { protein: w.protein, carbs: w.carbs, fat: w.fat, calories: w.kcal } };
      if (w.rest) days.rest = { protein: w.rest.protein, carbs: w.rest.carbs, fat: w.rest.fat, calories: w.rest.kcal };
      return {
        from: w.from,
        to: w.to,
        type: 'nutrition',
        phaseId: 'w' + w.week,
        phaseName: w.phase,
        week: w.week,
        days,
        // The weekday pattern only matters in weeks that have a rest day.
        schedule: w.rest ? schedule : null,
        note: w.note || '',
      };
    });
  }

  const api = {
    SCHEMA, MAX_WEEKS, MAX_PHASES, MAX_RULES, KCAL_MODES, GOAL_MODES, COLORS, WEEKDAYS,
    blank, example, normalize, defaultPhases, phase, computeWeeks, phaseRuns, problems,
    goalLine, splitKcal, trainingDayCount, toSnapshot, weekFor, toMacroPhases, nextMonday, addDays, isIso, uid,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.NutritionPlanModel = api;
})(typeof window !== 'undefined' ? window : globalThis);
