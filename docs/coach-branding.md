# Coach branding

A coach on the Coach plan can brand Pocket Coach for their clients: name,
logo, accent colour and welcome text. Clients linked to that coach see the
app, web app, intake form and invite page in the coach's brand. There is
still one app, one backend and one App Store listing.

## Flag

`COACH_BRANDING_COACHES` (functions environment) is an allow-list of coach
uids, comma-separated. `*` allows every coach. **Empty or unset = off**, which
is the default.

With the flag off:

- `/api/coach/brand` and `/api/brand/*` answer 404 (before auth, as if the
  routes did not exist);
- `GET /api/user/plan` has no `brand` key, so the response is byte-for-byte
  what it was before branding;
- no tenant tag is read or written, and every social route runs its original
  code path.

Emptying the list is the kill switch. Tenant tags already in Firestore stay
but are ignored, because every check goes through `flag.enabledFor(tenant)`.

## Data model (server-only, denied in `firestore.rules`)

| Path | Fields |
|---|---|
| `coachBrands/{coachUid}` | `brandId`, `displayName`, `accentColor`, `welcomeText`, `slug` or null, `logo: { version, mime, bytes }` or null, `createdAt`, `updatedAt` |
| `brandLogos/{brandId}` | `coachUid`, `mime`, `data` (base64), `bytes`, `version` |
| `brandSlugs/{slug}` | `coachUid`, `createdAt` (claimed with `create()`, so unique) |
| `socialTenants/{profileKey}` | `tenant` (coach uid), `uid`, `updatedAt` |
| `users/{uid}.tenant` | mirror for the volume leaderboard query |
| `exerciseBests/{lift}__{key}.tenant` | mirror for the exercise board query |
| `groups/{id}.tenant` | set when a tenant member creates a group |

`brandId` is random and names the brand in public logo URLs, so a coach's
uid is never exposed. Validation (`src/coachBrand.js validateBrand`):

- `displayName` 1–40 characters, `welcomeText` up to 280;
- `accentColor` `#rrggbb` with at least 4.5:1 contrast against the app's
  ground `#050807` (WCAG AA for text);
- `slug` 3–40 lowercase letters, digits and single hyphens, not reserved;
- `logo` PNG, JPEG or WebP data URL, checked on the file signature, at most
  300 KB and 512×512 px (read from the image header). The coach dashboard
  resizes on a canvas before upload; the server does not resize, so no
  native image library is needed.

## Routes (`src/routes/brand.js`)

| Route | Who | Notes |
|---|---|---|
| `GET /api/coach/brand` | Coach plan, allow-listed | The caller's own brand, or `null` |
| `PUT /api/coach/brand` | Coach plan, allow-listed | Body: `displayName`, `accentColor`, `welcomeText?`, `slug?`, `logo?` (data URL; `null` removes, omitted keeps) |
| `DELETE /api/coach/brand` | Coach plan, allow-listed | Removes brand, logo and slug |
| `GET /api/brand/:slug` | Public | `{ displayName, accentColor, welcomeText, slug, logoPath }` |
| `GET /api/brand/logo/:brandId?v=N` | Public | Image bytes; `immutable` cache when `v` matches |

The coach routes always use the uid from the caller's own token; nothing in
the request can point them at another coach.

`POST /api/intake` takes an optional `brand` (slug). The intake page sends it
only when `?c=<slug>` loaded a brand, and the lead then goes to that coach's
leads instead of `INTAKE_COACH_USERNAME`. A slug that doesn't resolve (flag
off, brand removed, coach off the Coach plan) is refused with 404 rather than
sent to the default coach.

`GET /api/user/plan` adds `brand: { displayName, accentColor, welcomeText,
slug, logoPath, role: 'coach' | 'client' }` or `brand: null` (flag on only).
The lookup has a 1 s timeout; a failure leaves the key out, so the app keeps
the brand it cached rather than flashing back to the default look.

## Who sees a brand (`resolveFor`)

1. A coach on the Coach plan, allow-listed, who has saved a brand, sees their
   own (`role: 'coach'`).
2. A client sees the brand of, in order: the coach whose code they redeemed
   (`coach_code` entitlement `active`), then any coach with an active invite
   link, newest first. The coach must be allow-listed, still on the Coach
   plan, and have a brand (`role: 'client'`).
3. Paused (coach plan lapsed), revoked and unlinked clients get `null`.

## Tenant scoping (`src/socialTenant.js`)

A client with `role: 'client'` gets `tenant = coachUid`. The tag is synced on
every plan read, and right after a code is redeemed, a client leaves, a coach
unlinks a client, or a coach saves or removes their brand.

| Feature | Branded client | Everyone else |
|---|---|---|
| Feed | Friends in the same tenant only | Friends without a tenant only |
| Friends list, requests, accept | Same tenant only; others look like "no user found" | Can't add branded clients |
| Groups (discover, join, invite, posts) | Only the tenant's groups | Only groups without a tenant |
| Exercise board | Tenant only (indexed query) | Public board, branded clients included |
| Volume leaderboard | Tenant only (indexed query) | Public board, branded clients included |
| "Passed you" notifications | Within the tenant | Within the public board |

Relationships (friends, feed, groups) are scoped both ways so a coach's
community stays private. The public boards still list branded clients so
the boards unbranded users see do not change as coaches turn branding on.

Indexes (`firestore.indexes.json`): `exerciseBests (lift, tenant, bestE1rm
desc)`, `users (tenant, totalVolume desc)`, `groups (tenant, lastActivityAt
desc)`. Deploy them before turning the flag on.

## Rollout

Ship in phases so the first launch is never at risk: backend first with the
flag empty, then allow-list one coach, then the dashboard (web), then the app
build that applies the theme. See the PR for the checklist.

## Tests

- `tests/coachBrand.test.js`: validation, logo checks, slugs, storage, who
  sees which brand, tenant tags.
- `scripts/test-coach-brand-routes.js`: HTTP through `server.js`, with the
  flag off (nothing changes) and on (routes, plan field, cross-coach access,
  paused, revoked and removed, leaderboard).
- `scripts/test-social-tenants.js`: feed, friends, groups and exercise board
  scoping, with the flag on and off.
