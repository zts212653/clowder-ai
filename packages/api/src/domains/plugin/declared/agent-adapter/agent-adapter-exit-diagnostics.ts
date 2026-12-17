/**
 * API-side diagnostic line for a native provider's non-zero exit.
 *
 * The launch layer already sanitizes the retained stderr tail before handing it to
 * `recordNativeExitDetail`. Chat still receives that detail as the terminal error, but the
 * backend log must keep an independently searchable hint even when the chat projection was
 * replaced by a classified error.
 *
 * This module deliberately logs only fixed, recognizable clue labels, a short allowlist of
 * public error phrases and standard error codes extracted from the (already sanitized) detail.
 * It never logs the stderr message, prompt, URLs, paths, usernames, identifiers or arbitrary
 * provider output.
 */

import { createModuleLogger } from '../../../../infrastructure/logger.js';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';

const log = createModuleLogger('plugin/native-exit');

const MAX_CLUES = 4;
const MAX_ERROR_CODES = 6;
const MAX_PHRASES = 6;

interface ExitSignature {
  readonly clue: string;
  readonly pattern: RegExp;
}

// Patterns only decide whether a recognized clue is present. The logged value is always the
// fixed `clue`, never the matched text, so arbitrary stderr cannot reach the log.
const EXIT_SIGNATURES: readonly ExitSignature[] = [
  {
    clue: 'login required',
    pattern:
      /please (?:run )?\/login|not logged in|please (?:log|sign) in(?: again)?|authentication required|\bauth login\b|\bloggedIn\s*:\s*false\b/i,
  },
  {
    clue: 'authentication failed',
    pattern: /authentication failed|invalid api key|api key (?:is )?(?:invalid|missing|expired)|unauthorized|\b401\b/i,
  },
  {
    clue: 'enterprise/model restriction',
    pattern:
      /not (?:available|enabled|supported|allowed)[^.\n]{0,80}(?:organization|enterprise|workspace|team|plan)|(?:organization|enterprise|workspace|admin)[^.\n]{0,80}(?:restrict(?:ed|s)?|block(?:ed|s)?|disabl(?:e|ed|es)|not (?:enabled|allowed))[^.\n]{0,80}(?:model|feature)|(?:model|feature)[^.\n]{0,80}(?:restricted|blocked|disabled|not enabled|not allowed)[^.\n]{0,80}(?:organization|enterprise|admin|workspace|plan)/i,
  },
  {
    clue: 'external model restriction',
    pattern:
      /部门已启用外部模型管控|外部模型不可用|external model[^.\n]{0,40}(?:unavailable|not available|disabled|restricted|not allowed)/i,
  },
  {
    clue: 'permission denied',
    pattern: /permission denied|operation not permitted|access denied|\bEACCES\b|\bEPERM\b/i,
  },
  {
    clue: 'extension or plugin load failure',
    pattern:
      /(?:extension|plugin)[^.\n]{0,60}(?:fail(?:ed|ure)?|error|could not|unable to|not found|incompatible)|(?:fail(?:ed|ure)?|unable|could not)[^.\n]{0,40}(?:load|install|activate|resolve)[^.\n]{0,30}(?:extension|plugin)/i,
  },
  {
    clue: 'npm/pnpm failure',
    pattern:
      /npm (?:ERR!|error\b)|ERR_PNPM_|npm (?:failed|failure)|failed to (?:install|resolve)[^.\n]{0,30}(?:package|dependency)/i,
  },
  {
    clue: 'network failure',
    pattern:
      /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|fetch failed|getaddrinfo|network (?:is )?unreachable|TLS handshake|certificate (?:has )?expired|self[- ]signed certificate/i,
  },
  {
    clue: 'invalid CLI configuration',
    pattern:
      /(?:invalid|malformed|failed to parse|unexpected token)[^.\n]{0,40}(?:config|configuration|settings|json|toml)|(?:config|configuration)[^.\n]{0,40}(?:invalid|malformed)/i,
  },
];

const OS_ERROR_CODE =
  /\b(?:EACCES|EPERM|ENOENT|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENOSPC|EMFILE|ENOMEM)\b/g;
// Only trusted, documented Node/system codes may be echoed. Arbitrary `ERR_*` suffixes are
// provider-controlled text and could carry secrets, so they never reach the log.
const TRUSTED_ERROR_CODE =
  /\b(?:ERR_MODULE_NOT_FOUND|ERR_INVALID_ARG_TYPE|ERR_INVALID_ARG_VALUE|ERR_UNSUPPORTED_ESM_URL_SCHEME|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION)\b/g;
const HTTP_STATUS_CODE =
  /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|response code)\s*[:=]?\s*(\d{3})\b|\b(400|401|403|404|408|409|422|429|500|502|503|504|529)\s+(?:Bad Request|Unauthorized|Forbidden|Not Found|Request Timeout|Conflict|Unprocessable(?: Entity)?|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Overloaded)\b/gi;
const KNOWN_HTTP_STATUS = new Set([
  '400',
  '401',
  '403',
  '404',
  '408',
  '409',
  '422',
  '429',
  '500',
  '502',
  '503',
  '504',
  '529',
]);
const SAFE_DETAIL_CODE = /^[a-z][a-z0-9_]{0,63}$/;

interface PublicPhrase {
  readonly phrase: string;
  readonly pattern: RegExp;
}

// Each entry matches one stable, public error phrase; the logged value is still the fixed
// `phrase`, never the surrounding stderr. Case-sensitive matching keeps the emitted text
// identical to the actual public wording, so the fragment stays useful without passthrough.
const PUBLIC_PHRASES: readonly PublicPhrase[] = [
  { phrase: 'Authentication required', pattern: /\bAuthentication required\b/ },
  { phrase: 'Please run /login', pattern: /\bPlease run \/login\b/ },
  { phrase: 'auth login', pattern: /\bauth login\b/ },
  { phrase: 'loggedIn:false', pattern: /\bloggedIn\s*:\s*false\b/ },
  { phrase: '部门已启用外部模型管控，外部模型不可用', pattern: /部门已启用外部模型管控[，,]外部模型不可用/ },
  { phrase: '401 Unauthorized', pattern: /\b401 Unauthorized\b/ },
  { phrase: 'npm ERR! code E401', pattern: /\bnpm ERR! code E401\b/ },
  { phrase: 'npm ERR! code EACCES', pattern: /\bnpm ERR! code EACCES\b/ },
  { phrase: 'Extension not found', pattern: /\bExtension not found\b/ },
  { phrase: 'Permission denied', pattern: /\bPermission denied\b/ },
  { phrase: 'TLS handshake', pattern: /\bTLS handshake\b/ },
  { phrase: 'certificate has expired', pattern: /\bcertificate has expired\b/ },
  { phrase: 'self-signed certificate', pattern: /\bself-signed certificate\b/ },
  { phrase: 'Network is unreachable', pattern: /\bNetwork is unreachable\b/ },
  { phrase: 'socket hang up', pattern: /\bsocket hang up\b/ },
];

export interface NativeExitClues {
  readonly clues: string[];
  readonly phrases: string[];
  readonly errorCodes: string[];
  /** Whether any sanitized stderr evidence existed, without echoing it. */
  readonly stderrPresent: boolean;
  readonly code?: string;
}

export interface NativeExitDiagnosticDetail {
  readonly code?: string;
  readonly message: string;
}

function safeDetailCode(code: string | undefined): string | undefined {
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  return SAFE_DETAIL_CODE.test(trimmed) ? trimmed : undefined;
}

/**
 * Reduce a sanitized native exit detail to fixed clues, public phrase fragments and standard
 * error codes. An unrecognized failure still yields a safe classification plus whether stderr
 * was present, so the backend log is searchable without exposing provider text.
 */
export function summarizeNativeExitDiagnostic(detail: NativeExitDiagnosticDetail): NativeExitClues {
  const message = sanitizeCliStderr(detail.message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const stderrPresent = message.length > 0;

  const clues = stderrPresent
    ? EXIT_SIGNATURES.filter(({ pattern }) => pattern.test(message)).map(({ clue }) => clue)
    : [];
  if (clues.length === 0) clues.push('unclassified CLI exit');

  const phrases = stderrPresent
    ? PUBLIC_PHRASES.filter(({ pattern }) => pattern.test(message)).map(({ phrase }) => phrase)
    : [];

  const errorCodes = new Set<string>();
  for (const match of message.matchAll(OS_ERROR_CODE)) errorCodes.add(match[0]);
  for (const match of message.matchAll(TRUSTED_ERROR_CODE)) errorCodes.add(match[0]);
  for (const match of message.matchAll(HTTP_STATUS_CODE)) {
    const status = match[1] ?? match[2];
    if (status && KNOWN_HTTP_STATUS.has(status)) errorCodes.add(status);
  }

  const code = safeDetailCode(detail.code);
  return {
    clues: [...new Set(clues)].slice(0, MAX_CLUES),
    phrases: [...new Set(phrases)].slice(0, MAX_PHRASES),
    errorCodes: [...errorCodes].slice(0, MAX_ERROR_CODES),
    stderrPresent,
    ...(code === undefined ? {} : { code }),
  };
}

/**
 * Emit one backend diagnostic line for a non-zero native exit.
 * The caller is responsible for calling this at most once per failed turn.
 */
export function logNativeExitDiagnostic(detail: NativeExitDiagnosticDetail): boolean {
  const summary = summarizeNativeExitDiagnostic(detail);
  log.warn({ event: 'native_cli_nonzero_exit', ...summary }, 'Native CLI exited non-zero; sanitized stderr clues');
  return true;
}
