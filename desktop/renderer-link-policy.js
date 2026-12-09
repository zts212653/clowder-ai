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

// The Collective client opens a real child window for the GitHub App manifest flow and
// the Human OAuth flow: both submit a form into that window and rely on its opener.
const AUTH_POPUP_WINDOW_NAMES = new Set(['collective-provider-setup', 'collective-human-auth']);
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function isLoopbackOrigin(origin) {
  try {
    const url = new URL(origin);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (LOOPBACK_HOSTNAMES.has(url.hostname) || url.hostname.endsWith('.localhost'))
    );
  } catch {
    return false;
  }
}

/** Only the named Collective auth windows may be created, and only from trusted local content. */
function isTrustedAuthPopup(details, { appOrigin, linkOrigins }) {
  if (!details || details.url !== 'about:blank' || !AUTH_POPUP_WINDOW_NAMES.has(details.frameName)) return false;
  const origin = originOf(details.referrer?.url);
  if (!origin) return false;
  // The Collective Service is a plugin-owned loopback listener on a runtime-chosen port,
  // so the shell cannot know that exact origin up front. Trust loopback only for these two
  // named windows; the child stays sandboxed and its navigation is restricted below.
  return origin === originOf(appOrigin) || linkOrigins.has(origin) || isLoopbackOrigin(origin);
}

/** An auth popup may reach GitHub and the local callback origin; it is not a general browser. */
function isAllowedAuthPopupNavigation(url, { openerOrigin, linkOrigins }) {
  try {
    const parsed = new URL(url);
    if (parsed.href === 'about:blank') return true;
    if (parsed.protocol === 'https:') {
      return parsed.hostname === 'github.com' || parsed.hostname.endsWith('.github.com');
    }
    if (parsed.protocol !== 'http:') return false;
    return parsed.origin === openerOrigin || linkOrigins.has(parsed.origin) || isLoopbackOrigin(parsed.origin);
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
  createRendererLinkOrigins,
  createVersionedRendererUrl,
  isAllowedAuthPopupNavigation,
  isAllowedRendererLink,
  isAllowedRendererDownload,
  isTrustedAuthPopup,
  resolveRendererLinkOrigins,
};
