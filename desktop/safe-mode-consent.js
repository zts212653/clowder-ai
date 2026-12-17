// One-launch consent for desktop safe mode.
//
// Safe mode is an explicit user decision: the startup-failure dialog writes a
// marker here and the next launch consumes it exactly once. The marker lives in
// its own file and is never a persistent setting; the file is deleted on read
// so a later ordinary launch cannot silently inherit safe mode. Safe mode does
// not touch user data and does not change Redis or storage semantics. Passing
// `--safe-mode` on the command line is an explicit request for that launch and
// does not require a marker file.
const fs = require('node:fs');
const path = require('node:path');

const SAFE_MODE_FILE = 'startup-safe-mode.once';
const SAFE_MODE_ARG = '--safe-mode';

function safeModeConsentPath(userDataRoot) {
  return path.join(userDataRoot, SAFE_MODE_FILE);
}

function requestSafeModeOnce(userDataRoot) {
  fs.mkdirSync(userDataRoot, { recursive: true });
  fs.writeFileSync(
    safeModeConsentPath(userDataRoot),
    `${JSON.stringify({ scope: 'single-launch', mode: 'safe', requestedAt: new Date().toISOString() })}\n`,
  );
}

/** Best effort: an unreadable consent must stay invalid even if it survives. */
function neutralizeConsent(file) {
  try {
    fs.truncateSync(file, 0);
  } catch {}
}

/**
 * Returns true only when a valid one-launch consent existed AND was consumed.
 * Single use is the whole contract: when the file cannot be removed, this
 * launch must not be authorized, otherwise every later startup would silently
 * inherit the same consent instead of asking again.
 */
function consumeSafeModeConsent(userDataRoot) {
  const file = safeModeConsentPath(userDataRoot);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    neutralizeConsent(file);
    return false;
  }
  if (fs.existsSync(file)) {
    neutralizeConsent(file);
    return false;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed?.scope === 'single-launch' && (parsed.mode === undefined || parsed.mode === 'safe');
  } catch {
    return false;
  }
}

/** Drop a request that must never take effect (or that was already satisfied). */
function discardSafeModeConsent(userDataRoot) {
  const file = safeModeConsentPath(userDataRoot);
  try {
    fs.rmSync(file, { force: true });
  } catch {
    neutralizeConsent(file);
  }
  if (fs.existsSync(file)) neutralizeConsent(file);
}

function safeModeRequestedFromArgv(argv = process.argv) {
  if (!Array.isArray(argv)) return false;
  return argv.some((arg) => {
    if (typeof arg !== 'string') return false;
    if (arg === SAFE_MODE_ARG) return true;
    if (!arg.startsWith(`${SAFE_MODE_ARG}=`)) return false;
    const value = arg.slice(SAFE_MODE_ARG.length + 1).toLowerCase();
    return value === '1' || value === 'true';
  });
}

/**
 * Resolve this launch's safe-mode request: an explicit `--safe-mode` argument
 * wins without a file, otherwise a one-launch marker is consumed. A successful
 * argument-based request still discards any leftover marker so it cannot also
 * authorize a later ordinary launch.
 */
function consumeSafeModeRequest(userDataRoot, argv = process.argv) {
  if (safeModeRequestedFromArgv(argv)) {
    discardSafeModeConsent(userDataRoot);
    return true;
  }
  return consumeSafeModeConsent(userDataRoot);
}

module.exports = {
  requestSafeModeOnce,
  consumeSafeModeConsent,
  consumeSafeModeRequest,
  safeModeRequestedFromArgv,
  discardSafeModeConsent,
  safeModeConsentPath,
  consentPath: safeModeConsentPath,
  SAFE_MODE_FILE,
};
