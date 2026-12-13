const { compareSemver, parseVersion } = require('./update-checker');
const { getInstallType } = require('./update-downloader');

function describeClient({ app, userDataRoot, platform, arch, slots }) {
  const shellVersion = app.getVersion();
  const installed = app.isPackaged && getInstallType(app.getAppPath(), userDataRoot) === 'installer';
  const state = slots?.read();
  const runtimeVersion = state?.version || shellVersion;
  return {
    appVersion: runtimeVersion,
    shellVersion,
    runtimeVersion,
    platform,
    arch,
    installKind: installed ? 'installed' : app.isPackaged ? 'portable' : 'dev',
    capabilities: {
      fastRuntime: Boolean(installed && state && !state.pendingTrial),
      fullInstaller: Boolean(installed && platform === 'win32' && !state?.pendingTrial),
    },
    failedVersions: state?.failedVersions ?? [],
  };
}

const githubAssets = ['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'];
const MAX_MANIFEST_BYTES = 512 * 1024;

function isPrivateUpdateHost(hostname) {
  return /^(?:localhost|\[::1\]|(?:127|10)\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(
    hostname,
  );
}

async function readManifest(url, headers, redirects, fetch) {
  const signal = AbortSignal.timeout(20_000);
  for (let hop = 0; hop <= 4; hop++) {
    const response = await fetch(url.href, {
      headers,
      signal,
      redirect: 'manual',
      cache: 'no-store',
      credentials: 'omit',
    });
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      await response.body?.cancel();
      const next = new URL(response.headers.get('location'), url);
      if (next.username || next.password || !redirects.includes(next.origin))
        throw new Error('Untrusted manifest redirect');
      if (next.origin !== url.origin) headers = {};
      url = next;
      continue;
    }
    if (response.status !== 200 || Number(response.headers.get('content-length')) > MAX_MANIFEST_BYTES) {
      await response.body?.cancel();
      throw new Error('Update manifest unavailable');
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_MANIFEST_BYTES) throw new Error('Update manifest too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  throw new Error('Too many update manifest redirects');
}

// The package selects a release. Desktop re-reads its exact, independently
// authorized manifest before granting any write to the staging directory.
async function authorizeUpdate({ plan, source }, info, fetch) {
  const version = plan.target.targetVersion;
  const parsed = parseVersion(version);
  if (!parsed || version.startsWith('v') || compareSemver(version, info.runtimeVersion) <= 0) {
    throw new Error('Invalid release version');
  }
  const generic = source.source === 'generic-manifest';
  if (!generic && source.source && source.source !== 'github-releases') throw new Error('Unknown update source');
  const configured = new URL(generic ? source.manifestUrl : source.githubBase || 'https://api.github.com');
  const url = new URL(plan.manifestUrl);
  if (
    configured.username ||
    configured.password ||
    configured.hash ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  ) {
    throw new Error('Invalid manifest location');
  }
  const github = !generic && configured.origin === 'https://api.github.com';
  const origin = github ? 'https://github.com' : configured.origin;
  const allowedOrigins = github ? [origin, ...githubAssets] : [origin];
  const allowInsecureOrigins = [];
  if (configured.protocol !== 'https:') {
    if (
      configured.protocol !== 'http:' ||
      configured.origin !== source.allowInsecureOrigin?.trim().replace(/\/$/, '') ||
      !isPrivateUpdateHost(configured.hostname)
    )
      throw new Error('Explicit local source trust required');
    allowInsecureOrigins.push(origin);
  }
  const headers = generic && source.headers ? JSON.parse(source.headers) : {};
  if (
    !headers ||
    typeof headers !== 'object' ||
    Array.isArray(headers) ||
    Object.keys(headers).length > 32 ||
    Object.entries(headers).some(
      ([key, value]) =>
        !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(key) ||
        /^(host|content-length|transfer-encoding|connection|proxy-authorization|cookie|range|if-range|upgrade|te|trailer|keep-alive|proxy-connection)$/i.test(
          key,
        ) ||
        typeof value !== 'string' ||
        value.length > 8192 ||
        /[\r\n\0]/.test(value),
    )
  )
    throw new Error('Invalid update headers');
  if (
    Object.keys(headers).length &&
    configured.protocol === 'http:' &&
    !/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(configured.hostname)
  ) {
    throw new Error('LAN update credentials require HTTPS');
  }
  if (url.origin !== origin) throw new Error('Unexpected manifest source');
  if (generic) {
    if (configured.href !== url.href) throw new Error('Unexpected manifest URL');
  } else {
    const owner = source.owner || 'zts212653';
    const repo = source.repo || 'clowder-ai';
    if (![owner, repo].every((name) => /^[\w-][\w.-]{0,99}$/.test(name))) throw new Error('Invalid release repository');
    const prefix = '/' + owner + '/' + repo + '/releases/download/';
    if (![version, 'v' + version].some((tag) => url.pathname === prefix + tag + '/update-manifest.json')) {
      throw new Error('Unexpected release manifest');
    }
  }

  const manifest = await readManifest(url, headers, github ? githubAssets : [origin], fetch);
  if (
    manifest.version !== version ||
    !['stable', 'beta'].includes(manifest.channel) ||
    (source.channel !== 'beta' && (manifest.channel !== 'stable' || parsed.prerelease)) ||
    !Number.isFinite(Date.parse(manifest.publishedAt)) ||
    typeof manifest.releaseNotes !== 'string'
  )
    throw new Error('Unexpected release identity');
  function bind(target, fast) {
    const track = fast ? 'fastRuntime' : 'fullInstaller';
    const asset = manifest[track]?.[info.platform + '-' + info.arch];
    if (
      !asset ||
      !info.capabilities[track] ||
      target.kind !== (fast ? 'fast-runtime' : 'full-installer') ||
      target.shellVersion !== info.shellVersion ||
      target.targetVersion !== version ||
      target.assetName !== asset.assetName ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      target.size !== asset.size ||
      typeof asset.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(asset.sha256) ||
      (!fast && info.platform === 'win32' && !/\.exe$/i.test(asset.assetName)) ||
      target.sha256 !== asset.sha256.toLowerCase() ||
      new URL(asset.url).href !== target.url ||
      new URL(asset.url).origin !== origin ||
      (fast &&
        (target.entry !== asset.entry ||
          target.minShellVersion !== asset.minShellVersion ||
          target.maxShellVersion !== asset.maxShellVersion))
    )
      throw new Error('Update target does not match authorized manifest');
    if (!generic && new URL(asset.url).href !== new URL(encodeURIComponent(asset.assetName), url).href) {
      throw new Error('Asset is outside the selected release');
    }
    return target;
  }
  const fast = plan.target.kind === 'fast-runtime';
  if (fast && info.capabilities.fullInstaller && !plan.fallback) {
    throw new Error('Missing full installer fallback');
  }
  return {
    target: bind(plan.target, fast),
    fallback: fast && plan.fallback ? bind(plan.fallback, false) : null,
    policy: { allowedOrigins, allowInsecureOrigins, headers },
  };
}

module.exports = { describeClient, authorizeUpdate, isPrivateUpdateHost, MAX_MANIFEST_BYTES };
