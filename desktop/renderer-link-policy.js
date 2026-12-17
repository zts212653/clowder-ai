// Desktop popup policy. Electron-created child windows stay denied; this
// predicate decides whether the URL may be handed to the system browser.

const DESKTOP_VERSION_PARAM = '__clowder_desktop_version';

function createVersionedRendererUrl(appUrl, version) {
  if (typeof version !== 'string' || version.length === 0) {
    throw new TypeError('Desktop renderer version is required');
  }
  const url = new URL(appUrl);
  url.searchParams.set(DESKTOP_VERSION_PARAM, version);
  return url.href;
}

function createRendererLinkOrigins({ appOrigin, apiOrigin, previewGatewayPort }) {
  const origins = new Set([appOrigin, apiOrigin]);
  if (!Number.isInteger(previewGatewayPort) || previewGatewayPort < 1 || previewGatewayPort > 65535) {
    return origins;
  }
  origins.add(new URL(`http://localhost:${previewGatewayPort}`).origin);
  return origins;
}

async function resolveRendererLinkOrigins({ appOrigin, apiOrigin, loadPreviewGatewayStatus }) {
  const status = await loadPreviewGatewayStatus();
  return createRendererLinkOrigins({
    appOrigin,
    apiOrigin,
    previewGatewayPort: status?.available === true ? status.gatewayPort : Number.NaN,
  });
}

function isAllowedRendererLink(url, allowedHttpOrigins = new Set()) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && allowedHttpOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}

// Auth popups are opened only for an explicit, short-lived grant registered by the
// capability that owns the flow. The generic desktop layer never knows capability
// window names, callback origins or destinations.
const AUTH_POPUP_GRANT_TTL_MS = 60_000;
const MAX_AUTH_POPUP_GRANTS = 32;

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function requireOrigin(value, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be an origin URL`);
  const origin = originOf(value);
  if (!origin || !/^https?:$/.test(new URL(origin).protocol)) {
    throw new TypeError(`${label} must be an HTTP(S) origin`);
  }
  return origin;
}

function normalizeDestinations(values) {
  if (!Array.isArray(values) || values.length === 0 || values.length > 8) {
    throw new TypeError('destinations must contain 1-8 HTTPS origins');
  }
  return values.map((value) => {
    const origin = requireOrigin(value, 'destination');
    if (!origin.startsWith('https://')) throw new TypeError('destination must be HTTPS');
    return origin;
  });
}

function createAuthPopupGrantStore({ now = () => Date.now(), ttlMs = AUTH_POPUP_GRANT_TTL_MS } = {}) {
  const grants = new Map();
  let sequence = 0;

  function prune(current) {
    for (const [id, grant] of grants) if (grant.expiresAt <= current) grants.delete(id);
  }

  function register(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid auth popup grant');
    const windowName = input.windowName;
    if (typeof windowName !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(windowName))
      throw new TypeError('windowName must be a short opaque name');
    const grant = Object.freeze({
      id: `auth-popup-${++sequence}`,
      windowName,
      openerOrigin: requireOrigin(input.openerOrigin, 'openerOrigin'),
      callbackOrigin: requireOrigin(input.callbackOrigin, 'callbackOrigin'),
      destinations: new Set(normalizeDestinations(input.destinations)),
      expiresAt: now() + ttlMs,
    });
    prune(now());
    while (grants.size >= MAX_AUTH_POPUP_GRANTS) grants.delete(grants.keys().next().value);
    grants.set(grant.id, grant);
    return { id: grant.id, expiresAt: grant.expiresAt };
  }

  function revoke(id) {
    return typeof id === 'string' ? grants.delete(id) : false;
  }

  /** Consume the single grant whose opener and window name match this popup request. */
  function takeForOpen(details) {
    if (!details || details.url !== 'about:blank' || typeof details.frameName !== 'string') return undefined;
    const openerOrigin = originOf(details.referrer?.url);
    if (!openerOrigin) return undefined;
    const current = now();
    prune(current);
    for (const [id, grant] of grants) {
      if (grant.windowName !== details.frameName || grant.openerOrigin !== openerOrigin) continue;
      grants.delete(id);
      return grant;
    }
    return undefined;
  }

  return { register, revoke, takeForOpen, activeCount: () => grants.size };
}

/** An auth popup may reach only its registered callback origin and destinations. */
function isAllowedAuthPopupNavigation(url, grant) {
  try {
    const parsed = new URL(url);
    if (parsed.href === 'about:blank') return true;
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.origin === grant.callbackOrigin) return true;
    return parsed.protocol === 'https:' && grant.destinations.has(parsed.origin);
  } catch {
    return false;
  }
}

function isAllowedRendererDownload(url, apiOrigin) {
  if (typeof url !== 'string' || typeof apiOrigin !== 'string') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return parsed.origin === new URL(apiOrigin).origin && parsed.pathname.startsWith('/uploads/');
  } catch {
    return false;
  }
}

module.exports = {
  createAuthPopupGrantStore,
  createRendererLinkOrigins,
  createVersionedRendererUrl,
  isAllowedAuthPopupNavigation,
  isAllowedRendererLink,
  isAllowedRendererDownload,
  resolveRendererLinkOrigins,
};
