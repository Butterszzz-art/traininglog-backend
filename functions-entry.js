// Cloud Functions entry point. This is the "main" file Firebase looks for
// when deploying this whole directory as the `default` functions codebase
// (see ../firebase.json's `source: "traininglog-backend-sync"`). It doesn't
// contain any app logic itself — it just wraps the existing Express app
// (server.js, unchanged) as a single HTTPS function. server.js already
// guards its own app.listen() call (only runs via `node server.js` directly),
// so requiring it here does not also try to bind a port.
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');

// Secrets set via `firebase functions:secrets:set <NAME>` aren't visible to
// the function (or to the CLI's own local "discovery" pass, which is what
// was crashing on the missing JWT_SECRET) until they're declared here and
// passed to onRequest below — that's what actually populates
// process.env.<NAME> at runtime, so server.js's existing process.env reads
// need no changes. Payment secrets are opt-in: see PAYMENT_SECRETS below.
const jwtSecret = defineSecret('JWT_SECRET');
// AI provider keys (src/coach/client.js). ANTHROPIC_API_KEY, when set, is
// used alone (Claude for every AI route); Ollama Cloud, Groq and OpenRouter
// are only used without it. A declared secret that doesn't exist fails the
// deploy, so set it first:  firebase functions:secrets:set ANTHROPIC_API_KEY
const anthropicApiKey = defineSecret('ANTHROPIC_API_KEY');
const ollamaApiKey = defineSecret('OLLAMA_API_KEY');
const groqApiKey = defineSecret('GROQ_API_KEY');
const openRouterApiKey = defineSecret('OPENROUTER_API_KEY');
const intakeCoachUsername = defineSecret('INTAKE_COACH_USERNAME');
const googleHealthClientId = defineSecret('GOOGLE_HEALTH_CLIENT_ID');
const googleHealthClientSecret = defineSecret('GOOGLE_HEALTH_CLIENT_SECRET');
const googleHealthRedirectUri = defineSecret('GOOGLE_HEALTH_REDIRECT_URI');
// Resend API key for emailing report and block alerts (src/moderationEmail.js).
const resendApiKey = defineSecret('RESEND_API_KEY');
// USDA FoodData Central key for food search (src/routes/food.js). Free from
// https://fdc.nal.usda.gov/api-key-signup — set it before deploying.
const usdaApiKey = defineSecret('USDA_API_KEY');
// APNs .p8 key for iPhone push notifications (src/push.js). APNS_KEY_ID and
// APNS_TEAM_ID are plain settings in .env.
const apnsKey = defineSecret('APNS_KEY');

// Payment secrets (src/config/stripe.js, src/config/appleIap.js). A declared
// secret that doesn't exist fails the deploy, so they're opt-in: set each one
// (`firebase functions:secrets:set STRIPE_SECRET_KEY`, …) and list its name in
// PAYMENT_SECRETS in .env, e.g.
//   PAYMENT_SECRETS=STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET,APPLE_IAP_PRIVATE_KEY
const OPTIONAL_PAYMENT_SECRETS = new Set(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APPLE_IAP_PRIVATE_KEY']);
const paymentSecrets = String(process.env.PAYMENT_SECRETS || '')
  .split(',').map(s => s.trim()).filter(n => OPTIONAL_PAYMENT_SECRETS.has(n))
  .map(n => defineSecret(n));

const app = require('./server');

// All routes (POST /api/intake, /login, /coach/*, etc.) are served under
// this one function via Express's own internal routing — Firebase Hosting
// (once set up) or direct callers hit this same URL for every path.
exports.api = onRequest({
  // The default 60s cuts off the streaming AI coach (POST /api/ai/coach),
  // which can run several model rounds with tool lookups in one request, and
  // program import (POST /api/ai/coach/import-program), where free models
  // can take minutes to write out a month of training.
  timeoutSeconds: 540,
  secrets: [
    jwtSecret, anthropicApiKey, ollamaApiKey, groqApiKey, openRouterApiKey, intakeCoachUsername,
    googleHealthClientId, googleHealthClientSecret, googleHealthRedirectUri,
    resendApiKey, usdaApiKey, apnsKey, ...paymentSecrets
  ]
}, app);

// Daily: delete intake leads older than 12 months that never became a
// client (the retention period stated in privacy.html). Needs the Cloud
// Scheduler API, which `firebase deploy` offers to enable on first deploy.
const { db, firebaseEnabled } = require('./firebaseAdmin');
const { purgeStaleLeads } = require('./src/leadRetention');

exports.purgeStaleLeads = onSchedule({ schedule: 'every day 03:30', timeZone: 'Europe/Amsterdam' }, async () => {
  if (!firebaseEnabled) return;
  const { deleted, cutoff } = await purgeStaleLeads(db);
  console.info(`[Lead retention] Deleted ${deleted} lead(s) created before ${cutoff.toISOString()}`);
});

// Daily: coaches who switched on the check-in reminder automation
// (src/coachAutomations.js). Clients past their check-in frequency get the
// "asked you for a check-in" notification, once per missed check-in.
const { runCheckInReminders } = require('./src/coachAutomations');
const coachNotifications = require('./src/coachNotifications');

exports.coachCheckInReminders = onSchedule({ schedule: 'every day 09:00', timeZone: 'Europe/Amsterdam', secrets: [apnsKey] }, async () => {
  if (!firebaseEnabled) return;
  const { coaches, reminded } = await runCheckInReminders(db, { notify: args => coachNotifications.notifyCheckInRequest(db, args) });
  console.info(`[Automations] Check-in reminders: ${reminded} client(s) across ${coaches} coach(es)`);
});

// Daily payments jobs (src/paymentsDaily.js, PAY2-10): the top 5 coaches by
// AI credits this month go to the server log (fair-use watch), and pass
// holders get the off-season reminders (3 days before and 2 days after their
// pass ends) while the offer is open.
const paymentsDaily = require('./src/paymentsDaily');
const push = require('./src/push');

exports.paymentsDaily = onSchedule({ schedule: 'every day 08:15', timeZone: 'Europe/Amsterdam', secrets: [apnsKey] }, async () => {
  if (!firebaseEnabled) return;
  try { await paymentsDaily.logTopCoachAiSpend(db); } catch (err) { console.error('[AI fair use] summary failed:', err.message); }
  try { await paymentsDaily.sendOffseasonReminders(db, { sender: push.getSender() }); } catch (err) { console.error('[offseason] reminders failed:', err.message); }
});
