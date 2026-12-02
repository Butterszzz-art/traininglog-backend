// Branding routes (docs/coach-branding.md).
//
//   GET    /api/coach/brand          the caller's own brand (Coach plan)
//   PUT    /api/coach/brand          create or replace it
//   DELETE /api/coach/brand          remove it
//   GET    /api/brand/logo/:brandId  public logo bytes, long-cached by ?v=
//   GET    /api/brand/:slug          public brand for intake and invite pages
//
// Every coach route works on the uid from the caller's own token, never one
// from the request, so a coach can only ever see or change their own brand.
// With the flag off (or the coach not on the allow-list) the coach routes
// answer 404, the same as a server that has no branding at all.
const express = require('express');
const { validateBrand, publicBrand, ERROR_MESSAGES } = require('../coachBrand');

// What the coach's own settings screen needs: the public fields plus whether
// a logo is set.
function ownerShape(doc) {
  if (!doc) return null;
  return { ...publicBrand(doc), hasLogo: !!doc.logo, updatedAt: doc.updatedAt || null };
}

function createCoachBrandRouter({ brands, flag, resolveCallerUid, sendError, sendSuccess, onChange = async () => {} }) {
  const router = express.Router();

  router.use(async (req, res, next) => {
    try {
      const uid = await resolveCallerUid(req.user);
      if (!uid || !flag.enabledFor(uid)) return sendError(res, 404, 'brand.not_available', 'Branding is not available for this account.');
      req.coachUid = uid;
      return next();
    } catch (err) {
      console.error('[brand] caller lookup failed:', err.message);
      return sendError(res, 500, 'brand.server_error', 'Could not load your brand.');
    }
  });

  router.get('/', async (req, res) => {
    try {
      return sendSuccess(res, 200, { brand: ownerShape(await brands.get(req.coachUid)) });
    } catch (err) {
      console.error('GET /api/coach/brand failed:', err);
      return sendError(res, 500, 'brand.server_error', 'Could not load your brand.');
    }
  });

  router.put('/', async (req, res) => {
    const parsed = validateBrand(req.body);
    if (parsed.error) return sendError(res, 422, `brand.${parsed.error}`, ERROR_MESSAGES[parsed.error], { field: parsed.field });
    try {
      const saved = await brands.save(req.coachUid, parsed.brand);
      if (saved.error) return sendError(res, 409, `brand.${saved.error}`, ERROR_MESSAGES[saved.error], { field: saved.field });
      onChange(req.coachUid).catch(err => console.error('[brand] client refresh failed:', err.message));
      return sendSuccess(res, 200, { brand: ownerShape(saved.brand) });
    } catch (err) {
      console.error('PUT /api/coach/brand failed:', err);
      return sendError(res, 500, 'brand.server_error', 'Could not save your brand.');
    }
  });

  router.delete('/', async (req, res) => {
    try {
      await brands.remove(req.coachUid);
      onChange(req.coachUid).catch(err => console.error('[brand] client refresh failed:', err.message));
      return sendSuccess(res, 200, { brand: null });
    } catch (err) {
      console.error('DELETE /api/coach/brand failed:', err);
      return sendError(res, 500, 'brand.server_error', 'Could not remove your brand.');
    }
  });

  return router;
}

function createPublicBrandRouter({ brands, sendError, sendSuccess }) {
  const router = express.Router();

  router.get('/logo/:brandId', async (req, res) => {
    try {
      const logo = await brands.readLogo(req.params.brandId);
      if (!logo) return sendError(res, 404, 'brand.not_found', 'No such logo.');
      const pinned = String(req.query.v || '') === String(logo.version);
      res.set('Content-Type', logo.mime);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cross-Origin-Resource-Policy', 'cross-origin');
      res.set('Cache-Control', pinned ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
      return res.status(200).send(Buffer.from(logo.data, 'base64'));
    } catch (err) {
      console.error('GET /api/brand/logo failed:', err);
      return sendError(res, 500, 'brand.server_error', 'Could not load the logo.');
    }
  });

  router.get('/:slug', async (req, res) => {
    try {
      const found = await brands.bySlug(req.params.slug);
      if (!found) return sendError(res, 404, 'brand.not_found', 'No brand with that link.');
      res.set('Cache-Control', 'public, max-age=300');
      return sendSuccess(res, 200, { brand: publicBrand(found.brand) });
    } catch (err) {
      console.error('GET /api/brand/:slug failed:', err);
      return sendError(res, 500, 'brand.server_error', 'Could not load the brand.');
    }
  });

  return router;
}

module.exports = { createCoachBrandRouter, createPublicBrandRouter, ownerShape };
