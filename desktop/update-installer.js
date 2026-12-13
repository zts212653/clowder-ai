// F273: Desktop In-App Update — install execution layer
//
// Separated from update-manager.js for file-size compliance (350 line limit).
// HTTP transport: Electron `net` module with system proxy support.
// Resume: Range + If-Range; discard partial on ETag mismatch (spec §2).
// Spawn: platform-specific installer launch (Windows UAC / macOS open).

const fs = require('node:fs');
const {
  attachRedirectDiagnostics,
  diagnoseProxy,
  safeErrorMessage,
  safeHost,
} = require('./update-network-diagnostics');

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

const GITHUB_OWNER = 'zts212653';
const GITHUB_REPO = 'clowder-ai';
const RELEASES_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases?per_page=10`;

/**
 * Fetch releases from GitHub API.
 * Returns { data, etag } on 200, 'not-modified' on 304, null on error.
 *
 * Callers MUST distinguish 304 from error. Before release metadata can
 * authorize an installer, a 304 must be followed by an unconditional fetch:
 * same-user-writable persistent cache data is never an execution authority.
 *
 * @param {object} net — Electron net module
 * @param {string} appVersion — for User-Agent
 * @param {string|null} etag — If-None-Match
 * @returns {Promise<{ data: Array, etag: string|null } | 'not-modified' | null>}
 */
function fetchReleases(net, appVersion, etag, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let request = null;
    const settle = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (request && typeof request.abort === 'function') request.abort();
      resolve(val);
    };
    try {
      request = net.request(RELEASES_URL);
      request.setHeader('Accept', 'application/vnd.github+json');
      request.setHeader('User-Agent', `ClowderAI/${appVersion}`);
      if (etag) request.setHeader('If-None-Match', etag);

      let body = '';
      request.on('response', (response) => {
        if (settled) {
          response.destroy();
          return;
        }
        if (response.statusCode === 304) {
          settle('not-modified');
          return;
        }
        if (response.statusCode !== 200) {
          settle(null);
          return;
        }
        const newEtag = response.headers.etag || null;
        response.on('data', (chunk) => {
          body += chunk.toString();
        });
        response.on('end', () => {
          try {
            settle({ data: JSON.parse(body), etag: newEtag });
          } catch {
            settle(null);
          }
        });
        response.on('error', () => settle(null));
        response.on('aborted', () => settle(null));
      });
      request.on('error', () => settle(null));
      // 30s timeout — feed fetch should be fast; prevents permanent hang
      timer = setTimeout(() => settle(null), timeoutMs || 30_000);
      request.end();
    } catch {
      settle(null);
    }
  });
}

/**
 * Download a release asset with progress and resume support.
 *
 * Resume logic (spec §2):
 *   - Save ETag from first response in {dest}.meta
 *   - On retry: send Range + If-Range
 *   - If server returns 200 (not 206): discard partial, restart
 *   - If ETag changed: discard partial, restart
 *
 * @param {object} net — Electron net module
 * @param {{ name: string, size: number, browser_download_url?: string }} asset
 * @param {string} destPath — target file path
 * @param {string} appVersion — for User-Agent
 * @param {Function} setProgressBar — (0..1 | -1)
 * @param {Function} dbg — logger
 */
async function downloadAsset(net, asset, destPath, appVersion, setProgressBar, dbg, timeoutOrOptions) {
  const options = typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions || {};
  const url =
    asset.browser_download_url || `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/download/${asset.name}`;
  const authorizeRedirect = typeof options.authorizeRedirect === 'function' ? options.authorizeRedirect : null;
  const customHeaders =
    options.headers && typeof options.headers === 'object' && !Array.isArray(options.headers)
      ? Object.entries(options.headers)
      : [];
  const initialOrigin = safeOrigin(url);
  // Validate the initial URL before any network I/O. Redirect hops are checked
  // below; every hop must pass the same policy.
  if (authorizeRedirect) authorizeRedirect(url);
  // Without an authorization callback a cross-origin hop would carry custom
  // headers past the trusted origin. Refuse the combination instead.
  if (customHeaders.length > 0 && !authorizeRedirect) {
    throw new Error('Custom request headers require redirect authorization');
  }
  await diagnoseProxy(options.session, url, dbg);

  return new Promise((resolve, reject) => {
    const metaPath = `${destPath}.meta`;
    let existingSize = 0;
    let savedEtag = null;

    // Check for partial download
    try {
      existingSize = fs.statSync(destPath).size;
      savedEtag = JSON.parse(fs.readFileSync(metaPath, 'utf-8')).etag;
    } catch {
      existingSize = 0;
    }
    // Discard full-sized invalid partial — prevents 416 loop when download completed
    // but integrity check failed (corrupt file at full size)
    if (existingSize > 0 && existingSize >= asset.size) {
      dbg('Full-sized invalid partial — discarding for clean download');
      try {
        fs.unlinkSync(destPath);
      } catch {}
      try {
        fs.unlinkSync(metaPath);
      } catch {}
      existingSize = 0;
      savedEtag = null;
    }

    // State tracked at Promise scope so timeout, request-error, response-error,
    // and aborted handlers all share a single settle+cleanup path.
    let settled = false;
    let dlTimeout = null;
    let activeResponse = null;
    let activeWs = null;
    let request = null;
    let phase = 'request';
    let receivedBytes = 0;
    const settle = (fn, val) => {
      if (settled) return;
      settled = true;
      if (fn === reject) {
        dbg(`Download failed phase=${phase} bytes=${receivedBytes}: ${safeErrorMessage(val)}`);
      }
      if (dlTimeout) clearTimeout(dlTimeout);
      // Unified cleanup: cancel request, destroy response, close writer
      if (activeResponse) {
        activeResponse.destroy();
        activeResponse = null;
      }
      if (activeWs) {
        activeWs.end();
        activeWs = null;
      }
      if (typeof request?.abort === 'function') request.abort();
      fn(val);
    };

    try {
      // Electron's only controllable redirect mode: the 'redirect' event is
      // emitted and followRedirect() must run synchronously inside the handler.
      request = net.request(authorizeRedirect ? { url, redirect: 'manual' } : url);
    } catch (error) {
      settle(reject, error);
      return;
    }
    request.setHeader('User-Agent', `ClowderAI/${appVersion}`);
    for (const [name, value] of customHeaders) request.setHeader(name, value);
    if (existingSize > 0 && savedEtag) {
      request.setHeader('Range', `bytes=${existingSize}-`);
      request.setHeader('If-Range', savedEtag);
    }
    if (authorizeRedirect) {
      // A guarded download owns the redirect decision: every hop is authorized
      // before it is followed and custom headers never cross origins.
      request.on('redirect', (statusCode, method, redirectUrl) => {
        const safeMethod = String(method || 'GET')
          .replace(/[^A-Z]/gi, '')
          .slice(0, 12);
        dbg(`Redirect ${Number(statusCode) || 0} ${safeMethod || 'GET'} -> ${safeHost(redirectUrl)}`);
        try {
          authorizeRedirect(redirectUrl);
        } catch (error) {
          dbg(`Redirect blocked -> ${safeHost(redirectUrl)}: ${safeErrorMessage(error)}`);
          settle(reject, error);
          return;
        }
        if (customHeaders.length > 0 && safeOrigin(redirectUrl) !== initialOrigin) {
          // removeHeader() is unusable once a request has been sent, so a
          // cross-origin hop would leak the custom headers. Never follow it.
          settle(reject, new Error('Cross-origin redirect would expose custom request headers'));
          return;
        }
        // Electron cancels a redirect when a listener exists unless it is
        // followed synchronously from inside this event.
        try {
          request.followRedirect();
        } catch (error) {
          settle(reject, error);
        }
      });
    } else {
      attachRedirectDiagnostics(request, dbg);
    }

    request.on('response', (response) => {
      // Guard: discard late response arriving after timeout/error settled the Promise.
      // Without this, a stalled-then-recovered connection creates a write stream
      // that races with the caller's retry.
      if (settled) {
        response.destroy();
        return;
      }
      activeResponse = response;
      phase = 'response';
      if (response.url && authorizeRedirect) {
        try {
          authorizeRedirect(response.url);
        } catch (error) {
          settle(reject, error);
          return;
        }
      }
      dbg(`Download response: status=${response.statusCode} host=${safeHost(response.url || url)}`);
      const isResume = response.statusCode === 206;
      if (response.statusCode !== 200 && !isResume) {
        settle(reject, new Error(`HTTP ${response.statusCode}`));
        return;
      }
      const declaredLength = Number(response.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > asset.size) {
        settle(reject, new Error('Response exceeds the expected update size'));
        return;
      }
      if (!isResume && existingSize > 0) {
        dbg('Resume rejected — restarting download');
        existingSize = 0;
      }
      if (isResume) {
        const cr = String(response.headers['content-range'] ?? '');
        const m = cr.match(/bytes (\d+)-/);
        if (!m || Number(m[1]) !== existingSize) {
          dbg(`Content-Range mismatch (expected start=${existingSize}, got "${cr}") — discarding partial`);
          try {
            fs.unlinkSync(destPath);
          } catch {}
          try {
            fs.unlinkSync(metaPath);
          } catch {}
          response.destroy();
          settle(reject, new Error(`Content-Range mismatch: expected start=${existingSize}, got "${cr}"`));
          return;
        }
      }
      const serverEtag = response.headers.etag?.toString() || null;
      if (isResume && savedEtag && serverEtag && serverEtag !== savedEtag) {
        dbg('ETag mismatch on 206 — discarding partial');
        try {
          fs.unlinkSync(destPath);
        } catch {}
        try {
          fs.unlinkSync(metaPath);
        } catch {}
        response.destroy();
        settle(reject, new Error('ETag mismatch on resume'));
        return;
      }
      if (serverEtag) {
        try {
          fs.writeFileSync(metaPath, JSON.stringify({ etag: serverEtag }), 'utf-8');
        } catch {}
      }

      let downloaded = existingSize;
      const ws = fs.createWriteStream(destPath, { flags: isResume ? 'a' : 'w' });
      activeWs = ws;
      phase = 'stream';

      ws.on('error', (err) => settle(reject, err));

      response.on('data', (chunk) => {
        if (settled) return;
        receivedBytes += chunk.length;
        downloaded += chunk.length;
        if (asset.size > 0 && downloaded > asset.size) {
          settle(reject, new Error('Response exceeds the expected update size'));
          return;
        }
        setProgressBar(asset.size > 0 ? downloaded / asset.size : -1);
        if (!ws.write(chunk)) {
          response.pause();
          ws.once('drain', () => response.resume());
        }
      });

      response.on('end', () => {
        ws.end(() => {
          try {
            fs.unlinkSync(metaPath);
          } catch {}
          settle(resolve, undefined);
        });
      });

      response.on('error', (err) => settle(reject, err));
      response.on('aborted', () => settle(reject, new Error('Download aborted')));
    });

    // 30-minute overall timeout covers both connection and download phases.
    // Without this, a stalled connection (no response, no error) blocks forever.
    dlTimeout = setTimeout(
      () => {
        dbg('Download timeout (30 min)');
        settle(reject, new Error('Download timeout (30 minutes)'));
      },
      options.timeoutMs || 30 * 60 * 1000,
    );

    request.on('error', (err) => settle(reject, err));
    try {
      request.end();
    } catch (error) {
      settle(reject, error);
    }
  });
}

/**
 * Spawn the installer with proper elevation.
 * Resolves when the launcher confirms the process started; rejects on failure.
 *
 * Windows: spawn Inno directly; it self-elevates via PrivilegesRequired=admin.
 * macOS: Finder opens the DMG via `open`.
 *
 * @param {Function} spawn — child_process.spawn (injectable for testing)
 * @param {string} platform — 'win32' | 'darwin'
 * @param {Function} dbg — logger
 * @param {string} installerPath — path to .exe or .dmg
 * @param {string|null} logPath — Inno Setup log path (Windows only)
 */
function spawnInstaller(spawn, platform, dbg, installerPath, logPath) {
  return new Promise((resolve, reject) => {
    if (platform === 'win32') {
      const innoArgs = ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-'];
      if (logPath) innoArgs.push(`/LOG=${logPath}`);
      // Keep every switch in a distinct argv slot. Inno handles UAC itself, preserving
      // the original-user token used by the post-install restart.
      const child = spawn(installerPath, innoArgs, { stdio: 'ignore' });
      child.on('error', (err) => {
        dbg(`Install spawn error: ${err.message}`);
        reject(err);
      });
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          const msg = `Installer launch failed (exit code ${code} — UAC declined?)`;
          dbg(msg);
          reject(new Error(msg));
        }
      });
    } else {
      const child = spawn('open', [installerPath], { stdio: 'ignore' });
      child.on('error', (err) => {
        dbg(`Install spawn error: ${err.message}`);
        reject(err);
      });
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`DMG open failed (exit code ${code})`));
        }
      });
    }
  });
}

module.exports = { fetchReleases, downloadAsset, spawnInstaller };
