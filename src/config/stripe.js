// Stripe configuration (web + Android payments), read once at startup.
//
//   STRIPE_SECRET_KEY            sk_test_… or sk_live_… — Stripe is off without it
//   STRIPE_WEBHOOK_SECRET        whsec_… for POST /api/stripe/webhook
//   STRIPE_PRICE_PRO_MONTHLY     price_… (EUR). The older names
//   STRIPE_PRICE_PRO_ANNUAL        STRIPE_PRO_MONTHLY_PRICE_ID etc. still work.
//   STRIPE_PRICE_COACH_MONTHLY
//   STRIPE_PRICE_COACH_ANNUAL
//   STRIPE_PRICE_FOUNDING_COACH_MONTHLY   Coach plan, capped at 50 live subs
//   STRIPE_PRICE_PREP_PASS       one-off: 16 weeks of Pro
//   STRIPE_PRICE_MEET_PASS       one-off: 8 weeks of Pro
//   STRIPE_PRICE_LIFETIME        one-off: Founder Lifetime Pro, capped at 100.
//                                The price itself (currently €199) lives in
//                                Stripe; the app shows what Stripe returns.
//   STRIPE_COUPON_OFFSEASON      coupon id: €20 off once, Pro annual only
//                                (off-season offer after a pass, src/offseason.js).
//                                Unset: the offer is never shown.
//   STRIPE_AUTOMATIC_TAX         "true" turns on Stripe Tax (default "false")
//   PUBLIC_APP_URL               default https://pocketcoachcoms.org (APP_URL also read)
//
// Prices carry their own currency: create them in EUR in the Stripe
// Dashboard. A product whose price is missing reports unavailable; nothing
// here throws.
'use strict';

const DEFAULT_APP_URL = 'https://pocketcoachcoms.org';

// Every product we sell through Stripe. key = what the app sends as `product`
// (or `plan-billing` for the four standard subscriptions).
const PRODUCTS = {
  'pro-monthly':   { mode: 'subscription', plan: 'pro',   billing: 'monthly', env: ['STRIPE_PRICE_PRO_MONTHLY', 'STRIPE_PRO_MONTHLY_PRICE_ID'] },
  'pro-annual':    { mode: 'subscription', plan: 'pro',   billing: 'annual',  env: ['STRIPE_PRICE_PRO_ANNUAL', 'STRIPE_PRO_ANNUAL_PRICE_ID'] },
  'coach-monthly': { mode: 'subscription', plan: 'coach', billing: 'monthly', env: ['STRIPE_PRICE_COACH_MONTHLY', 'STRIPE_COACH_MONTHLY_PRICE_ID'] },
  'coach-annual':  { mode: 'subscription', plan: 'coach', billing: 'annual',  env: ['STRIPE_PRICE_COACH_ANNUAL', 'STRIPE_COACH_ANNUAL_PRICE_ID'] },
  'founding-coach': { mode: 'subscription', plan: 'coach', billing: 'monthly', env: ['STRIPE_PRICE_FOUNDING_COACH_MONTHLY'], cap: 50 },
  'prep-pass':     { mode: 'payment', plan: 'pro', source: 'prep_pass', weeks: 16, env: ['STRIPE_PRICE_PREP_PASS'] },
  'meet-pass':     { mode: 'payment', plan: 'pro', source: 'meet_pass', weeks: 8,  env: ['STRIPE_PRICE_MEET_PASS'] },
  'lifetime':      { mode: 'payment', plan: 'pro', source: 'founder_lifetime', env: ['STRIPE_PRICE_LIFETIME'], cap: 100 },
};

function clean(v) {
  const s = v == null ? '' : String(v).trim();
  return s || null;
}

function loadStripeConfig(env = process.env) {
  const secretKey = clean(env.STRIPE_SECRET_KEY);
  const webhookSecret = clean(env.STRIPE_WEBHOOK_SECRET);
  const mode = !secretKey ? null : secretKey.startsWith('sk_live_') || secretKey.startsWith('rk_live_') ? 'live' : 'test';
  const prices = {};
  const missingPrices = [];
  for (const [key, p] of Object.entries(PRODUCTS)) {
    const name = p.env.find(n => clean(env[n]));
    prices[key] = name ? clean(env[name]) : null;
    if (!name) missingPrices.push(p.env[0]);
  }
  const appUrl = (clean(env.PUBLIC_APP_URL) || clean(env.APP_URL) || DEFAULT_APP_URL).replace(/\/+$/, '');
  return {
    enabled: Boolean(secretKey),
    secretKey,
    webhookSecret,
    mode,
    prices,
    missingPrices,
    coupons: { offseason: clean(env.STRIPE_COUPON_OFFSEASON) },
    automaticTax: clean(env.STRIPE_AUTOMATIC_TAX) === 'true',
    appUrl,
  };
}

function describeStripeConfig(cfg) {
  if (!cfg.enabled) return '[Stripe] OFF — STRIPE_SECRET_KEY is not set; web/Android upgrades are disabled.';
  const parts = [`[Stripe] ${cfg.mode.toUpperCase()} mode.`];
  if (!cfg.webhookSecret) parts.push('STRIPE_WEBHOOK_SECRET missing — purchases will not reach accounts.');
  if (cfg.missingPrices.length) parts.push(`Unavailable (no price): ${cfg.missingPrices.join(', ')}.`);
  if (cfg.automaticTax) parts.push('Automatic tax on.');
  if (!cfg.coupons || !cfg.coupons.offseason) parts.push('No STRIPE_COUPON_OFFSEASON: off-season offer off.');
  return parts.join(' ');
}

// 'pro' + 'annual' → 'pro-annual'; an explicit product key wins.
function productKeyFor({ product, plan, billing }) {
  if (product && PRODUCTS[product]) return product;
  if (product) return null;
  const key = `${plan}-${billing || 'monthly'}`;
  return PRODUCTS[key] ? key : null;
}

module.exports = { PRODUCTS, loadStripeConfig, describeStripeConfig, productKeyFor, DEFAULT_APP_URL };
