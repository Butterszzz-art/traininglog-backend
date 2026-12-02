// Asks Apple to send a TEST App Store Server Notification to the URL set in
// App Store Connect (App Information → App Store Server Notifications), then
// prints its delivery status. The backend logs "[Apple IAP] TEST notification
// received" when it arrives.
//
// Needs the App Store Server API key (Users and Access → Integrations →
// In-App Purchase): APPLE_IAP_KEY_ID, APPLE_IAP_ISSUER_ID and
// APPLE_IAP_PRIVATE_KEY (the .p8 contents), plus APPLE_BUNDLE_ID.
//
//   node scripts/apple-test-notification.js            # sandbox URL
//   node scripts/apple-test-notification.js production # production URL
//
// Reads ./.env if present; values already in the environment win.
'use strict';

const fs = require('fs');
const path = require('path');
const { loadAppleIapConfig } = require('../src/config/appleIap');

function loadDotEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

async function main() {
  loadDotEnv();
  const cfg = loadAppleIapConfig();
  if (!cfg.apiKey) {
    console.error(`Missing ${cfg.apiMissing.join(', ')}. See IAP-SETUP.md.`);
    process.exit(1);
  }
  const { AppStoreServerAPIClient, Environment } = require('@apple/app-store-server-library');
  const target = (process.argv[2] || 'sandbox').toLowerCase() === 'production' ? Environment.PRODUCTION : Environment.SANDBOX;
  const client = new AppStoreServerAPIClient(cfg.apiKey.privateKey, cfg.apiKey.keyId, cfg.apiKey.issuerId, cfg.bundleId, target);

  const { testNotificationToken } = await client.requestTestNotification();
  console.log(`Requested a ${target} TEST notification (token ${testNotificationToken}). Checking delivery…`);
  for (let i = 0; i < 6; i++) {
    await new Promise(r => setTimeout(r, 5000));
    try {
      const status = await client.getTestNotificationStatus(testNotificationToken);
      const attempt = (status.sendAttempts || []).at(-1);
      if (attempt) {
        console.log(`Delivery: ${attempt.sendAttemptResult} at ${new Date(attempt.attemptDate).toISOString()}`);
        if (attempt.sendAttemptResult === 'SUCCESS') return;
      }
    } catch (err) {
      console.log('Status not ready yet:', err.message);
    }
  }
  console.log('No successful delivery yet. Check the URL in App Store Connect and the function logs.');
  process.exitCode = 1;
}

main().catch(err => {
  console.error('Test notification failed:', err.apiError || err.message || err);
  process.exit(1);
});
