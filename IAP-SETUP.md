# Payments: Apple IAP (iOS) + Stripe (web/Android)

The backend runs as the Firebase function `api` (project `pocketcoach-280c4`).
Base URL for everything below:

```
https://us-central1-pocketcoach-280c4.cloudfunctions.net/api
```

**Where settings live.** Plain settings go in the tracked `.env`, which is deployed with the function. Secrets go in Secret Manager: `firebase functions:secrets:set NAME`. List each secret's name in `PAYMENT_SECRETS` in `.env` so `functions-entry.js` binds it; a secret that's declared but not set fails the deploy. Deploy only from a clean `origin/main` worktree.

**One source of truth.** Both rails write through `applyEntitlement()` (`src/applyEntitlement.js`). Each change is mirrored into `users/{uid}/entitlements`, and `GET /api/user/plan` resolves the **highest active entitlement** across Stripe, Apple, passes and lifetime. A change from one store never overwrites the user-doc plan while the other store holds a live, higher plan. So an Apple `EXPIRED` doesn't downgrade a paying Stripe subscriber, and the reverse holds too.

## 1. Apple In-App Purchase

Code: `src/config/appleIap.js`, `src/routes/appleIap.js` (tests: `tests/appleIapStore.test.js`, `scripts/test-apple-iap.js`).

| Variable | Where | Notes |
|---|---|---|
| `APPLE_APP_ID` | `.env` | Numeric Apple ID (App Store Connect → App Information). **Turns IAP on.** Without it only sandbox purchases verify. |
| `APPLE_BUNDLE_ID` | `.env` | Default `org.pocketcoachcoms.app` |
| `APPLE_IAP_ENV` | `.env` | `production` (default: production first, sandbox fallback) or `sandbox` |
| `APPLE_IAP_ENABLED` | `.env` | Optional: `true` forces IAP on (sandbox only, without an app id); `false` forces it off |
| `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID` | `.env` | In-App Purchase key (Users and Access → Integrations). Only used by tools such as the test-notification script. |
| `APPLE_IAP_PRIVATE_KEY` | secret | The `.p8` contents. Literal `\n` sequences are fine. |

The server never crashes on missing values: it logs one `[Apple IAP]` line saying what is off.

**Sandbox fallback.** App Review tests the production build with **sandbox** purchases. `/verify` and `/notifications` try the production verifier first and fall back to sandbox. The environment is stored as `users/{uid}.appleEnvironment`.

### Endpoints (`/api/iap/apple`)
- `GET /status`: `{ enabled, environment, bundleId, productIds }`. Contains no secrets.
- `GET /account-token` (auth): the UUID passed to StoreKit as `appAccountToken`.
- `POST /verify` (auth): `{ signedTransaction }` → `{ active, plan }`. It rejects:
  - another bundle
  - an unknown product
  - a token belonging to another account
- `POST /notifications`: App Store Server Notifications V2.
  - **Idempotency:** each notification is stored in `appleNotifications/{notificationUUID}`, with its result in `status`.
  - **Response:** 200 for every verified payload, even if processing failed (the error is recorded on that doc); 400 only when the signature check fails.
  - **How each notification type is handled:**

| Notification | Effect |
|---|---|
| `SUBSCRIBED`, `DID_RENEW`, `OFFER_REDEEMED`, `RENEWAL_EXTENDED`, `DID_CHANGE_RENEWAL_PREF/UPGRADE` | Grants the plan until `expiresDate` |
| `DID_CHANGE_RENEWAL_PREF` (downgrade) | Records `appleRenewalPlan` / `appleRenewalBillingCycle` |
| `DID_CHANGE_RENEWAL_STATUS` | Records `appleAutoRenew` |
| `DID_FAIL_TO_RENEW/GRACE_PERIOD` | Keeps the plan (`subStatus: in_grace`) until the grace period ends |
| `DID_FAIL_TO_RENEW` (no subtype) | Downgrades to free (`billing_retry`); a later `DID_RENEW` restores it |
| `EXPIRED`, `GRACE_PERIOD_EXPIRED` | Downgrades to free |
| `REFUND`, `REVOKE` | Downgrades immediately (revoked) |
| `TEST` | Logged only |
| anything else | Logged, 200 |

### App Store Connect
1. Business: sign the **Paid Apps Agreement**, add bank and tax details, enrol in the **Small Business Program**, and set the **DSA trader** status.
2. Subscriptions: create one group, "Pocket Coach", containing `com.pocketcoach.app.pro.monthly`, `.pro.annual`, `.coach.monthly`, `.coach.annual` and `.coach.founding.monthly` (Founding Coach, at the same level as Coach monthly). Rank Coach above Pro.
3. App Information → **App Store Server Notifications**: set Version 2, with both Production and Sandbox pointing at:
   `https://us-central1-pocketcoach-280c4.cloudfunctions.net/api/api/iap/apple/notifications`
4. Set `APPLE_APP_ID` in `.env` and deploy.

### Send a TEST notification
```
node scripts/apple-test-notification.js            # sandbox URL
node scripts/apple-test-notification.js production # production URL
```
This needs `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID`, `APPLE_IAP_PRIVATE_KEY` and `APPLE_BUNDLE_ID` in your shell or `.env`. The script prints Apple's delivery result. The function log shows `[Apple IAP] TEST notification received`.

## 2. Stripe

Code: `src/config/stripe.js`, `src/stripePurchases.js`, and the routes in `server.js` (tests: `tests/stripeStore.test.js`, `tests/stripeBilling.test.js`).

| Variable | Where | Notes |
|---|---|---|
| `STRIPE_SECRET_KEY` | secret | `sk_test_…` or `sk_live_…`. Startup logs TEST/LIVE. Missing → Stripe is off and the app shows "Upgrades coming soon". |
| `STRIPE_WEBHOOK_SECRET` | secret | Signing secret of the webhook endpoint |
| `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_PRO_ANNUAL` | `.env` | EUR prices. The older `STRIPE_PRO_MONTHLY_PRICE_ID`-style names still work. |
| `STRIPE_PRICE_COACH_MONTHLY`, `STRIPE_PRICE_COACH_ANNUAL` | `.env` | |
| `STRIPE_PRICE_FOUNDING_COACH_MONTHLY` | `.env` | Coach plan, sold out at 50 live subscriptions |
| `STRIPE_PRICE_PREP_PASS` / `STRIPE_PRICE_MEET_PASS` | `.env` | One-off purchases: 16 / 8 weeks of Pro, extending any pass already held |
| `STRIPE_PRICE_LIFETIME` | `.env` | One-off Founder Lifetime (Pro, with the Pro AI allowance), sold out at 100. The price itself lives in Stripe (€199 since PAY2-10); the app shows what Stripe returns. |
| `STRIPE_COUPON_OFFSEASON` | `.env` | Coupon id: €20 off once, Pro annual only. The off-season offer after a pass (`src/offseason.js`). Unset → the offer is never shown. |
| `STRIPE_AUTOMATIC_TAX` | `.env` | `true` once Stripe Tax is set up (default `false`) |
| `PUBLIC_APP_URL` | `.env` | Default `https://pocketcoachcoms.org` |

Test mode and live mode have separate prices. Swap the price IDs together with the key.

### Endpoints
- `POST /api/stripe/create-checkout-session` (auth):
  - **Request body:**
    - `{ plan, billing }` for a subscription, or `{ product: 'founding-coach' | 'prep-pass' | 'meet-pass' | 'lifetime' }`.
    - Optional `offer: 'offseason'` with Pro annual. The server checks eligibility itself and adds `discounts: [{ coupon: STRIPE_COUPON_OFFSEASON }]`; `offer: 'offseason'` goes in the metadata, and `checkout.session.completed` marks the offer redeemed (`users/{uid}.offseasonRedeemedAt`).
    - The EU withdrawal waiver is required.
  - **Errors:**
    - `409 { code: 'sold_out' }` when a capped product is full.
    - `400 { code: 'unavailable' }` when the product has no price.
    - `409 { code: 'offer_not_eligible' }` when the off-season offer was asked for but the account isn't eligible (or the coupon isn't set); `400 { code: 'offer_invalid' }` for an unknown offer.
  - **Session settings:**
    - Billing address required.
    - Tax-ID collection on.
    - `automatic_tax` follows `STRIPE_AUTOMATIC_TAX`.
    - Metadata `{ username, uid, plan, billing, product, productType }` goes on both the session and the subscription.
- `GET /api/stripe/portal` (auth): the billing portal.
- `POST /api/stripe/webhook`: the raw body is verified with `STRIPE_WEBHOOK_SECRET`.
  - Idempotent via `stripeEvents/{event.id}`. A failed event is released so Stripe's retry runs it again.
  - Handles `checkout.session.completed` (subscriptions and one-off purchases), `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid` and `invoice.payment_failed`.
- `GET /api/payments/config` (public; send the token for per-account offers): what the app may sell, with each price's amount and currency read from Stripe (cached 10 min). Signed in, it adds `offers.offseason: { eligible, endsAt }` and is not cached. `stripe.coupons.offseason` is `{ amountOff, percentOff, currency }` or null. `GET /api/user/plan` sends the same `offers`.
  ```json
  { "stripe": { "enabled": true, "mode": "test",
                "products": { "pro": { "monthly": { "available": true, "price": { "amount": 999, "currency": "eur", "interval": "month" } }, "annual": { … } },
                              "coach": { … }, "foundingCoach": { "available": true, "soldOut": false },
                              "prepPass": { … }, "meetPass": { … }, "lifetime": { "available": true, "soldOut": false } } },
    "apple": { "enabled": true } }
  ```

### Stripe Dashboard
1. Finish account verification (sole proprietor, KvK, ID, IBAN).
2. Create the products and prices **in EUR**, in both test and live mode. Note every `price_…`.
3. Developers → Webhooks → add the endpoint `https://us-central1-pocketcoach-280c4.cloudfunctions.net/api/api/stripe/webhook` with these events:
   - `checkout.session.completed`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `invoice.paid`
   - `invoice.payment_failed`

   Store its signing secret: `firebase functions:secrets:set STRIPE_WEBHOOK_SECRET`.
4. Run `firebase functions:secrets:set STRIPE_SECRET_KEY`.
5. Add `PAYMENT_SECRETS=STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET` (plus `APPLE_IAP_PRIVATE_KEY` if set) to `.env`, then deploy.
6. Local test: run `stripe listen --forward-to localhost:PORT/api/stripe/webhook`, then `stripe trigger checkout.session.completed`.

## 3. Off-season offer (PAY2-10)
After a Meet or Prep Pass: Pro annual for €59 the first year (then €79), from 7 days before to 7 days after the pass ends, once per account, for users with no live Pro/Coach subscription and no Lifetime (`src/offseason.js`).
- **Stripe:** Pro annual + the `OFFSEASON` coupon (€20 off once).
- **Apple:** `com.pocketcoach.app.pro.annual.offseason`, in the same group at the same level as Pro annual, standard price €79 with an introductory offer: Pay Up Front, 1 year, €59. A separate product because pass holders never had a subscription in the group (so promotional and win-back offers don't reach them), and Pro annual's one introductory offer is its free trial. The app offers it only when Apple's intro offer will apply. `verify` and `SUBSCRIBED` mark the offer redeemed.
- **Reminders:** the daily `paymentsDaily` function pushes once 3 days before and once 2 days after the pass ends. It also logs the top 5 coaches by AI credits this month.
- Missing coupon or StoreKit product → the app quietly shows the normal Pro annual.

## 4. Passes, Lifetime and Founding Coach on both rails (STORE-6)
| Product id | Apple type | Grants |
|---|---|---|
| `com.pocketcoach.app.pass.meet` | Non-Renewing Subscription | Pro for 8 weeks |
| `com.pocketcoach.app.pass.prep` | Non-Renewing Subscription | Pro for 16 weeks |
| `com.pocketcoach.app.lifetime` | Non-Consumable | Pro forever (cap 100) |
| `com.pocketcoach.app.coach.founding.monthly` | Auto-Renewable, in the "Pocket Coach" group | Coach (cap 50) |

- **One grant module for both rails** (`src/grants.js`). A pass starts at `max(now, end of the user's latest pass)`, so passes stack across Stripe and Apple. Apple passes are `users/{uid}/entitlements/pass_apple_<transactionId>`; Stripe passes are `pass_<checkoutSessionId>`. Granting the same purchase again (restore, retry, `ONE_TIME_CHARGE` after `verify`) adds no time. A late restore of an old pass starts at its purchase date. Every Apple one-time purchase is also recorded at `users/{uid}/purchases/{transactionId}`.
- **Refunds:** `REFUND`/`REVOKE` on a pass revokes only that pass and lays the remaining passes out again in purchase order. On Lifetime it revokes `founder_lifetime`. A live subscription on either rail is never touched.
- **Caps:** `offerCounters/{offerId}` (`lifetime`, `founding-coach`) `{ count, cap, soldOut }`, shared by both rails. A purchase is counted once, by Apple `originalTransactionId` or Stripe session/subscription id (`offerCounters/{offerId}/claims/{key}`), in a transaction. Past the cap the purchase is still granted, the offer stays sold out and a warning is logged. A refund doesn't give the slot back. The web's sold-out check also counts live holders on the user docs, as before.
- `GET /api/payments/config` → `apple.products`: `{ meetPass, prepPass, lifetime, foundingCoach }`, each with `available`, `productId` and (capped ones) the shared `soldOut`. `GET /api/user/plan` adds `subscription.founding`, `founderLifetime` and `passUntil` (end of all stacked pass time).
- Lifetime + Coach: when the Coach subscription ends, the effective plan falls back to Pro (Lifetime).

## 5. Not handled
- Cancelling an Apple subscription from our side isn't possible, because Apple is the merchant of record. `DELETE /account` only cancels Stripe.
