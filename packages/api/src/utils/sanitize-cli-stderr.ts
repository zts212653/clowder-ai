/**
 * F212 Phase A — Sanitize raw CLI stderr / stream error text before exposing to users or logs.
 *
 * Order matters: structured blobs (JWT/PEM) before token regex, specific tokens before generic,
 * known path redactions before high-entropy fallback (temp HOME paths can look token-like),
 * high-entropy fallback last.
 *
 * KD-2 contract: this function does NOT truncate. Callers truncate AFTER calling sanitize.
 * That way mid-token truncation cannot bypass the blacklist (AC-A3).
 */

import { getPathPatterns, SANITIZER_PATTERNS } from './cli-error-patterns.js';

export interface CliStderrSanitizerOptions {
  /**
   * Extra HOME roots used by a child CLI process. Some providers run with an
   * isolated HOME/profile that differs from the API process HOME; redact those
   * roots with the same user-friendly marker as process.env.HOME.
   */
  additionalHomePaths?: readonly string[];
}

export interface SanitizedStderrExcerptOptions extends CliStderrSanitizerOptions {
  /** Which side of the sanitized diagnostic remains visible. */
  edge: 'head' | 'tail';
  /** Maximum number of UTF-16 code units returned to the caller. */
  maxLength: number;
}

/**
 * Rough Shannon-style entropy estimate (unique chars over total).
 * High-entropy threshold tuned empirically: a 32-char string with ≥50% unique chars
 * is very likely a token, not English prose.
 */
function looksHighEntropy(s: string): boolean {
  if (s.length < 32) return false;
  const unique = new Set(s).size;
  return unique / s.length >= 0.5 && unique >= 16;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildHomePathPattern(homePath: string): RegExp | null {
  const trimmed = homePath.trim().replace(/[\\/]+$/, '');
  if (trimmed.length <= 1) return null;
  return new RegExp(`${escapeRegex(trimmed)}(?=[\\\\/:\\s'"]|$)`, 'g');
}

export function sanitizeCliStderr(input: string, options: CliStderrSanitizerOptions = {}): string {
  if (!input) return '';

  // 1. Normalize token homoglyphs (e.g. ｓ → s), retaining Chinese question punctuation.
  // A prose ？ must not become a URL query delimiter; provider tokens do not use it.
  let out = input
    .split('？')
    .map((segment) => segment.normalize('NFKC'))
    .join('？');

  // 2. Control sequences (clean output noise, not security-critical but improves readability)
  out = out.replace(SANITIZER_PATTERNS.ansiCsi, '');
  out = out.replace(SANITIZER_PATTERNS.osc, '');

  // 2b. Node's permission-model boilerplate is Host runtime noise, never the CLI's real failure.
  // Strip it before the failure excerpt is built so warnings cannot occupy the diagnostic budget
  // or leak into the assistant bubble (DEF-007: Kimi provider host inherited --allow-*).
  out = out.replace(
    /\(node:\d+\) SecurityWarning: The flag --[a-z-]+ must be used with extreme caution\. It could invalidate the permission model\.\s*/g,
    '',
  );
  out = out.replace(/\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\s*/g, '');

  // 3. Structured secret blobs (JWT/PEM — must come before piecewise token regex)
  out = out.replace(SANITIZER_PATTERNS.jwt, '[JWT_REDACTED]');
  out = out.replace(SANITIZER_PATTERNS.pem, '[PEM_REDACTED]');

  // 4. Cookie headers (before URL query — `Set-Cookie: foo=bar; ...` could contain `=` mistaken as KV)
  out = out.replace(SANITIZER_PATTERNS.cookieHeader, (_match, name: string) => `${name}: [COOKIE_REDACTED]`);

  // 5. URL userinfo / query / fragment strings
  out = out.replace(SANITIZER_PATTERNS.urlUserinfo, '$1$2[CREDENTIALS_REDACTED]@');
  out = out.replace(SANITIZER_PATTERNS.urlQuery, (candidate) => {
    const parts = [];
    let start = 0;
    let question = candidate.indexOf('?');
    while (question >= 0) {
      const prefix = candidate.slice(start, question);
      parts.push(candidate.slice(start, question + 1));
      start = question + 1;
      if (/[/.]/.test(prefix) || /:\d+$/.test(prefix) || /(?:^|[()])localhost$/i.test(prefix)) {
        const closing = candidate.indexOf(')', start);
        const end = closing < 0 ? candidate.length : closing;
        if (end > start) {
          parts.push('[QUERY_REDACTED]');
          start = end;
        }
      }
      question = candidate.indexOf('?', start);
    }
    parts.push(candidate.slice(start));
    return parts.join('');
  });
  out = out.replace(SANITIZER_PATTERNS.urlFragment, '$1[FRAGMENT_REDACTED]');

  // 6. Provider tokens (specific first to avoid generic pattern eating prefix)
  out = out.replace(SANITIZER_PATTERNS.openaiAnthropic, '[TOKEN_REDACTED]');
  out = out.replace(SANITIZER_PATTERNS.githubPat, '[TOKEN_REDACTED]');
  out = out.replace(SANITIZER_PATTERNS.githubClassic, '[TOKEN_REDACTED]');
  out = out.replace(SANITIZER_PATTERNS.npmToken, '[TOKEN_REDACTED]');
  out = out.replace(SANITIZER_PATTERNS.googleAIza, '[TOKEN_REDACTED]');
  out = out.replace(SANITIZER_PATTERNS.bearer, 'Bearer [TOKEN_REDACTED]');

  // 7. Generic key=value pattern: `"api_key": "xxx"`, `token=xxx`, `password: xxx`
  //    Preserve the key name + delimiter, redact the value.
  out = out.replace(
    SANITIZER_PATTERNS.genericTokenKv,
    (_full, key: string, delim: string) => `${key}${delim}[TOKEN_REDACTED]`,
  );

  // 8. Paths before high-entropy fallback. Test sandboxes often use random HOME
  //    segments; if entropy runs first, HOME paths become opaque [REDACTED]
  //    instead of the user-friendly ~/ form.
  const paths = getPathPatterns();
  if (paths.homeUnix) out = out.replace(paths.homeUnix, '~');
  if (paths.userProfileWin) out = out.replace(paths.userProfileWin, '~');
  for (const homePath of options.additionalHomePaths ?? []) {
    const pattern = buildHomePathPattern(homePath);
    if (pattern) out = out.replace(pattern, '~');
  }
  out = out.replace(SANITIZER_PATTERNS.winUserPath, '~');
  out = out.replace(SANITIZER_PATTERNS.tmpPath, '/tmp/[REDACTED]');

  // 9. High-entropy fallback (last-resort for anything that survived above)
  out = out.replace(SANITIZER_PATTERNS.highEntropy, (m: string) => (looksHighEntropy(m) ? '[REDACTED]' : m));

  return out;
}

/**
 * Produce a bounded user-visible diagnostic without allowing truncation to
 * split a secret before the sanitizer sees its identifying prefix.
 */
export function excerptSanitizedStderr(input: string, options: SanitizedStderrExcerptOptions): string {
  const { edge, maxLength, additionalHomePaths } = options;
  const sanitized = sanitizeCliStderr(input, { additionalHomePaths }).trim();
  return edge === 'head' ? sanitized.slice(0, maxLength) : sanitized.slice(-maxLength);
}
