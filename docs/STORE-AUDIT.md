# STORE audit — payments go-live + App Store launch

Audited 2026-12-02 against `origin/main` of both repos
(backend `33790bf`, app `d5d22e1`). Read-only; no source changed.

## 0. Corrections to the prompt pack

| Pack says | Reality |
|---|---|
| Repo `traininglog-backend-sync` | The backend repo is `traininglog-backend`. |
| Backend runs on **Render**; set env vars in the Render dashboard; `.env` is not deployed | Backend runs on **Firebase Cloud Functions** (`pocketcoach-280c4`, function `api`). The tracked `.env` **is** deployed with the function. Secrets use `firebase functions:secrets:set` and must be listed in `functions-entry.js`. |
| Notification URL `https://<render-url>/api/iap/apple/notifications` | `https://us-central1-pocketcoach-280c4.cloudfunctions.net/api/api/iap/apple/notifications` (same base for `/api/stripe/webhook`). |
| Remove hardcoded GBP from the backend | Backend has no amounts or currency at all: prices come from Stripe price IDs. **GBP lives in the app** (`index.html` `UPGRADE_PLANS`, `pricing.html`). |
| Build from scratch | Most of the IAP and Stripe stack already exists (PRs #68/#69, #153). The STORE work is gap-filling. |

## 1. Apple IAP backend

- **Route file:** `src/routes/appleIap.js`, mounted at `/api/iap/apple` in `server.js` (~line 808).
  - `GET /account-token` (auth): returns or creates `users/{uid}.appleAccountToken` (lower-case UUID v4).
  - `POST /verify` (auth): `{ signedTransaction }` → `{ active, plan }`.
  - `POST /notifications` (no auth): App Store Server Notifications V2.
- **PRODUCT_PLAN_MAP:** exactly `com.pocketcoach.app.pro.monthly`, `.pro.annual`, `.coach.monthly`, `.coach.annual` ✅
- **Env vars read:**
  - `APPLE_IAP_ENABLED`: must be `"true"`. There is no default, so IAP is off without it. **It is not in the tracked `.env`, so IAP is OFF in production today.**
  - `APPLE_BUNDLE_ID`: defaults to `org.pocketcoachcoms.app`.
  - `APPLE_APP_ID`: no default. Without it only the Sandbox verifier exists, so production purchases fail.
  - Not read: `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID`, `APPLE_IAP_PRIVATE_KEY`, `APPLE_IAP_ENV`. They are only needed for the App Store Server API, for example to request a test notification.
- **Verification:** uses `@apple/app-store-server-library` `SignedDataVerifier` with the bundled `certs/AppleRootCA-G3.cer`. Only that one root is bundled. The pack also asks for `AppleIncRootCertificate.cer`, which is not there. It does real chain verification, not a manual JWS decode, and checks online revocation (`enableOnlineChecks=true`).
- **Environments:** tries Production first, then Sandbox (`verifyWithAny`), for both `/verify` and `/notifications` ✅. The environment is **not stored** on the user or purchase record.
- **Bundle ID:** `SignedDataVerifier` itself rejects a bundleId mismatch. Unknown productIds are rejected with `iap.unknown_product` ✅. An `appAccountToken` that doesn't belong to the caller gets 403 `iap.account_mismatch` ✅.
- **Notifications:**
  - The route exists. Mapping:
    - `REFUND` and `REVOKE` → revoked.
    - `EXPIRED` and `GRACE_PERIOD_EXPIRED` → free.
    - `DID_FAIL_TO_RENEW` → past_due, no matter the subtype.
    - Everything else → active.
  - **Gaps:**
    - No idempotency (`notificationUUID` is not stored).
    - `TEST` notifications are not special-cased. They carry no transaction, so they return 200 anyway.
    - `DID_CHANGE_RENEWAL_PREF` and `DID_CHANGE_RENEWAL_STATUS` aren't recorded (autoRenew / pending plan).
    - `DID_FAIL_TO_RENEW` without the GRACE_PERIOD subtype doesn't downgrade.
    - A processing error returns **500**, so Apple retries; the pack wants 200.
    - Returns 503 when disabled.
- **appAccountToken → user:** `uidForTransaction` queries `users where appleAccountToken == token`, then falls back to `appleOriginalTransactionId`.
- **applyEntitlement():** in `server.js` (~line 1208).
  - Writes `userPlan`, `subStatus`, `subCurrentPeriodEnd`, `billingCycle`, `subSource`, plus `stripeCustomerId` / `appleOriginalTransactionId` / `extraFields`.
  - Mirrors the change into `users/{uid}/entitlements/{stripe_sub|apple_sub}`, syncs Client Pro for the roster, and sets the custom claim `tier`.
- **Cross-rail:**
  - `GET /api/user/plan` already resolves the **highest active entitlement** across the mirror docs (`src/entitlements.js`), so an Apple expiry doesn't remove access while the `stripe_sub` mirror is active.
  - **But** `applyEntitlement` still overwrites the user-doc fields (`userPlan: 'free'`, `subSource: 'apple'`). Billing screens and the `tier` claim then show the wrong rail.

## 2. Stripe backend

- **Routes** (all in `server.js`):
  - `POST /api/stripe/webhook` (~line 331).
  - `POST /api/stripe/create-checkout-session` (~line 676).
  - `GET /api/stripe/portal` (~line 775).
- **Env vars:**
  - `STRIPE_SECRET_KEY`: Stripe is off without it.
  - `STRIPE_WEBHOOK_SECRET`.
  - `STRIPE_PRO_MONTHLY_PRICE_ID`, `STRIPE_PRO_ANNUAL_PRICE_ID`, `STRIPE_COACH_MONTHLY_PRICE_ID`, `STRIPE_COACH_ANNUAL_PRICE_ID`.
  - `APP_URL`: defaults to `https://pocketcoachcoms.org`.
  - None of these is in the tracked `.env`, and none is a declared Firebase secret. **Stripe is effectively OFF in production today.**
  - The pack's names (`STRIPE_PRICE_PRO_MONTHLY`, …, `PUBLIC_APP_URL`) differ from these.
- **Price IDs:** env-driven. No price IDs or currency are hardcoded; the currency is whatever the Stripe Price is.
- **Webhook:**
  - Checks the signature with `express.raw` mounted before `express.json` ✅.
  - Events handled: `checkout.session.completed`, `customer.subscription.created/updated/deleted`, `invoice.payment_failed`. Not handled: `invoice.paid`.
  - **No idempotency.** Errors → 500 (Stripe retries).
  - Disabled → 503.
- **Checkout:**
  - Subscriptions only; `payment_method_types: ['card']`.
  - Requires the EU withdrawal waiver.
  - Swaps the price on a live subscription instead of starting a second one.
  - One trial per account.
  - Metadata holds `username`, not uid.
  - No `billing_address_collection`, `tax_id_collection` or `automatic_tax`.
- **Passes, Lifetime, Founding Coach:**
  - The entitlement *sources* exist (`prep_pass`, `meet_pass`, `founder_lifetime` in `src/entitlements.js`), and the app can display them (`src/js/plan-source.js`).
  - **No purchase path exists anywhere:** no prices, checkout modes or webhook handling. Founding Coach has no source or plan at all.
- **`GET /api/payments/config`:** does not exist.

## 3. Frontend (TrainingLog-mobile)

- **Purchase, restore and manage triggers:**
  - `src/js/payments.js`:
    - `purchase()` (line ~200)
    - `purchaseViaApple()` (~166)
    - `restore()` (~218)
    - `manage()` (~270), which opens `manageSubscriptions` on iOS
  - `index.html`:
    - `openCheckout` 5230
    - `continueCheckout` ~5275
    - `checkoutWithStripe` 5288
    - `openUpgradeModal` 5387
    - `openManageBilling` 5456
    - `renderSubscriptionPanel` 5480
  - `src/js/settings.js:1259` (manage billing).
  - `src/js/client-pro.js:81` (manage).
  - 7 more `openUpgradeModal(` call sites in `src/js`.
- **iOS paywall surfaces:**
  - The upgrade sheet (`openUpgradeModal`), the plan sheet (`openCheckout`), and locked-feature cards (Pro/Coach only).
  - None of them shows passes, Lifetime, Founding Coach, Stripe or web prices on iOS: `planPrice` uses StoreKit `priceString`, and the "Save up to 22%" chip and Stripe note are hidden on iOS ✅.
  - The app never sells passes or Lifetime on any platform, so an `isOfferVisible` helper has nothing to gate yet.
- **Restore Purchases:**
  - On iOS, visible in both sheets.
  - In Settings → Account → Plan (`src/html/settings.html:260`, `#subRestoreBtn`, unhidden on iOS by `renderSubscriptionPanel`) ✅.
- **3.1.2 disclosures** (`subscriptionTermsHtml`, shown in the `openCheckout` sheet):
  - Shown: plan name, billed price per period, trial text when eligible, auto-renew + 24-hour + manage/cancel wording, Terms + Privacy links ✅.
  - Small gap: the first sheet (`openUpgradeModal`) has links but no renewal statement. The full statement only appears on the second sheet, which is still before purchase, so it's acceptable.
- **Unavailable state:**
  - If StoreKit returns no products, cards say "Price unavailable right now".
  - `openCheckout` then shows a toast instead of a dead button ✅.
  - The pack wants the wording "Subscriptions are temporarily unavailable".
- **Missing:**
  - Fetching a payments config.
  - Plan refresh on app `resume`: only `visibilitychange` after `manage()`.
  - Plan refresh after returning from Stripe: `payment-success.html` has its own flow.
  - Web "Upgrades coming soon" when Stripe is disabled.
- **Web currency:** GBP is hardcoded in `index.html` (`UPGRADE_PLANS`, ~5320/5335, and `planPrice` 5172) and `pricing.html` (455–632). It must become EUR.
- **Legal placeholders:** none. `grep -E "\[[A-Z][A-Z _]+\]"` on `terms.html` and `privacy.html` returns nothing. Both pages also have:
  - no operator identity (trade name, KvK, address);
  - the contact `armanbahali@gmail.com`;
  - "Last updated" set to Oct 2 and Nov 9 2026.
  - `privacy.html` already names the Autoriteit Persoonsgegevens.
- **"beta" wording:** none user-visible.

## 4. Build

- `codemagic.yaml` `ios-app-store`:
  - Sets `CFBundleVersion` with `agvtool new-version -all "$BUILD_NUMBER"`, plus the Live Activity extension plist.
  - `$BUILD_NUMBER` is **Codemagic's own per-workflow counter**, not the latest TestFlight build + 1. It increments, but it can collide or fall behind if builds were uploaded from elsewhere.
  - The marketing version lives in `vars.APP_VERSION: "1.0.0"`.
  - `submit_to_app_store: false`.
- **Info.plist:** there is no committed `ios/` folder. The keys are added by the `ios_native` script in `codemagic.yaml`:
  - Camera, Microphone, SpeechRecognition, PhotoLibrary, PhotoLibraryAdd, HealthShare, HealthUpdate.
  - `ITSAppUsesNonExemptEncryption=false`.

## Gaps vs STORE-1..5

| Item | Present? | Notes |
|---|---|---|
| IAP config module + startup warning | ❌ | Env is read inline in `server.js`; it says nothing when off |
| `APPLE_IAP_ENABLED` / `APPLE_APP_ID` set in prod | ❌ | Not in `.env`, so IAP is off in production |
| SignedDataVerifier + prod→sandbox fallback | ✅ | Stores no environment |
| Both Apple roots bundled | ⚠️ | G3 only |
| bundleId / productId / account-token checks | ✅ | |
| Notification idempotency (`notificationUUID`) | ❌ | |
| Renewal-pref / renewal-status / TEST / grace handling | ❌ | |
| Notification errors → 200 | ❌ | Returns 500 today |
| Cross-rail "highest entitlement" | ⚠️ | The resolver does it; `applyEntitlement` clobbers user-doc fields |
| `GET /api/iap/apple/status` | ❌ | |
| Test-notification script | ❌ | Needs Key ID / Issuer / .p8 |
| Stripe config module, pack env names | ❌ | Old names in use |
| Stripe keys / prices set in prod | ❌ | None configured |
| Stripe test/live log | ❌ | |
| Billing address, tax ID, automatic tax | ❌ | |
| Passes, Lifetime, Founding Coach checkout + caps | ❌ | Entitlement sources exist; no purchase path |
| Webhook idempotency, `invoice.paid` | ❌ | |
| `GET /api/payments/config` | ❌ | |
| App: payments config fetch + cache | ❌ | |
| App: iOS shows 4 subs only, StoreKit prices | ✅ | |
| App: `isOfferVisible` helper | ❌ | Nothing to gate yet |
| App: 3.1.2 disclosure + Terms/Privacy | ✅ | On the plan sheet |
| App: Restore in paywall + Settings | ✅ | |
| App: resume → plan refresh | ❌ | |
| App: web EUR prices | ❌ | GBP hardcoded |
| App: "Upgrades coming soon" when Stripe is off | ❌ | |
| Legal: operator / KvK / address | ❌ | No placeholders either |
| Legal: platform-split billing terms | ⚠️ | Partly there (section 4 + Apple refund link) |
| Legal: Apple/Stripe as processors | ? | Checked in STORE-4 |
| Build: build number from TestFlight + 1 | ❌ | Uses `$BUILD_NUMBER` |
| `APP-REVIEW-NOTES.md` / `RELEASE-CHECKLIST.md` | ❌ | `APP-STORE-SUBMISSION.md` exists in the app repo |
| Info.plist purpose strings + encryption flag | ✅ | Set in `codemagic.yaml` |
