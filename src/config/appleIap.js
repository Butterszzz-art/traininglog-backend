// Apple In-App Purchase configuration, read once at startup.
//
// Verification (src/routes/appleIap.js) needs only the bundle id and, for
// real (production) purchases, the app's numeric Apple ID. The App Store
// Server API key (KEY_ID / ISSUER_ID / PRIVATE_KEY) is only used by tooling
// such as scripts/apple-test-notification.js, so a missing key never turns
// purchases off.
//
//   APPLE_IAP_ENABLED      "false" turns IAP off; "true" turns it on even
//                          without APPLE_APP_ID (sandbox only). Unset: on
//                          when APPLE_APP_ID is set.
//   APPLE_BUNDLE_ID        default org.pocketcoachcoms.app
//   APPLE_APP_ID           numeric App Store app id (App Information → Apple ID)
//   APPLE_IAP_ENV          "production" (default: production first, sandbox
//                          fallback, as App Review buys in the sandbox) or
//                          "sandbox" (sandbox only)
//   APPLE_IAP_KEY_ID, APPLE_IAP_ISSUER_ID, APPLE_IAP_PRIVATE_KEY
//                          App Store Server API key (.p8 contents; literal
//                          "\n" sequences are turned into newlines)
//
// Never throws: a bad or missing value logs one warning and disables what
// depends on it.
'use strict';

const DEFAULT_BUNDLE_ID = 'org.pocketcoachcoms.app';

function clean(value) {
  const v = value == null ? '' : String(value).trim();
  return v || null;
}

function normalizePrivateKey(value) {
  const v = clean(value);
  return v ? v.replace(/\\n/g, '\n') : null;
}

function loadAppleIapConfig(env = process.env) {
  const flag = clean(env.APPLE_IAP_ENABLED);
  const bundleId = clean(env.APPLE_BUNDLE_ID) || DEFAULT_BUNDLE_ID;
  const appAppleId = clean(env.APPLE_APP_ID);
  const rawEnv = (clean(env.APPLE_IAP_ENV) || 'production').toLowerCase();
  const environment = rawEnv === 'sandbox' ? 'sandbox' : 'production';
  const keyId = clean(env.APPLE_IAP_KEY_ID);
  const issuerId = clean(env.APPLE_IAP_ISSUER_ID);
  const privateKey = normalizePrivateKey(env.APPLE_IAP_PRIVATE_KEY);

  const warnings = [];
  if (rawEnv !== 'production' && rawEnv !== 'sandbox') {
    warnings.push(`APPLE_IAP_ENV="${rawEnv}" is not "production" or "sandbox"; using production.`);
  }
  const validAppId = appAppleId && /^\d+$/.test(appAppleId) ? appAppleId : null;
  if (appAppleId && !validAppId) warnings.push('APPLE_APP_ID must be the numeric Apple ID; ignoring it.');

  const enabled = flag === 'false' ? false : flag === 'true' ? true : Boolean(validAppId);
  const missing = [];
  if (!validAppId && environment === 'production') missing.push('APPLE_APP_ID');
  const apiMissing = [];
  if (!keyId) apiMissing.push('APPLE_IAP_KEY_ID');
  if (!issuerId) apiMissing.push('APPLE_IAP_ISSUER_ID');
  if (!privateKey) apiMissing.push('APPLE_IAP_PRIVATE_KEY');

  return {
    enabled,
    bundleId,
    appAppleId: validAppId,
    environment,
    // Production purchases verify only with the app id.
    productionVerifiable: environment === 'production' && Boolean(validAppId),
    apiKey: apiMissing.length ? null : { keyId, issuerId, privateKey },
    missing,
    apiMissing,
    warnings,
  };
}

// One startup line (or none) describing what's off and why.
function describeAppleIapConfig(cfg) {
  const lines = [...cfg.warnings];
  if (!cfg.enabled) {
    lines.push('Apple IAP is OFF (set APPLE_APP_ID, or APPLE_IAP_ENABLED=true for sandbox only).');
  } else if (cfg.missing.length) {
    lines.push(`Apple IAP: sandbox purchases only — missing ${cfg.missing.join(', ')}.`);
  }
  if (cfg.enabled && cfg.apiMissing.length) {
    lines.push(`Apple IAP: App Store Server API tools unavailable — missing ${cfg.apiMissing.join(', ')}.`);
  }
  return lines.length ? '[Apple IAP] ' + lines.join(' ') : null;
}

module.exports = { loadAppleIapConfig, describeAppleIapConfig, normalizePrivateKey, DEFAULT_BUNDLE_ID };
