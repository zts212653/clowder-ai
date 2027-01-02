import { dshAuthHint } from "./dshAuth.ts";

const NON_AUTH_CLASSIFIED_PREFIX_RE =
  /^(?:[^\n：:]{1,40}（)?(?:上游临时波动|上游繁忙或限流|模型配置或上下文受限|模型配置不可用|上下文已超模型上限|配额或额度已用尽|CLI 不可用或权限受限|模型拒绝响应|模型空回复中断|输出达到单次上限截断|未配置有效 API Key|订阅无效或已过期)(?:[（：），)]|$)/;

export function isAccountIneligible(text: string): boolean {
  return /账号需验证或不具备使用资格|account must be verified|verify-account|does not have an eligible google ai ultra plan/i.test(text);
}

export function extractAccountVerifyUrl(text: string): string {
  if (!isAccountIneligible(text)) return "";
  let fallback = "";
  for (const [raw] of text.matchAll(/\bhttps:\/\/[^\s<>"'，。；）]+/gi)) {
    const link = raw.replace(/[.,;:)\]]+$/, "");
    if (!/verify/i.test(link)) continue;
    try {
      const url = new URL(link);
      if (url.protocol !== "https:") continue;
      if (!/\/docs\//i.test(url.pathname)) return url.href;
      fallback ||= url.href;
    } catch {
      // Ignore malformed links in CLI diagnostics.
    }
  }
  return fallback;
}

const AUTH_CJK_RE =
  /登录或鉴权失效|登录凭证|登录已过期|重新登录|鉴权失效|鉴权失败|未登录|未授权|身份认证失败|认证失败|认证已过期/;

const AUTH_ENGLISH_RE =
  /\b(?:not signed in|not logged in|not authenticated|signed out|sign-in (?:has )?expired|authentication required|authentication failed|authentication_error|auth token is invalid|invalid api key|invalid_api_key|invalid token|invalid_grant|token has been expired or revoked|http 401|status 401|code:?\s*401|403 forbidden|unauthorized|unauthenticated)\b/i;

const ACP_SERVER_STARTED_LINE_RE = /^\[acp\]\s+server started:\s+\S+$/i;

function stripDiagnosticNoiseLines(raw: string): string {
  const lines = raw.split(/\r?\n/);
  if (lines.length <= 1) return raw;
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (
      ACP_SERVER_STARTED_LINE_RE.test(trimmed) ||
      lower.includes("setting the node_tls_reject_unauthorized environment variable") ||
      (lower.includes("--trace-warnings") && lower.includes("to show where the warning was created"))
    ) {
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/**
 * Reports whether an error message or topic statusNote indicates an actual
 * CLI login/authentication failure, avoiding false positives on env var names
 * like NODE_TLS_REJECT_UNAUTHORIZED or benign diagnostic stderr lines.
 */
export function isAuthErrorText(text: string): boolean {
  const raw = text.trim();
  if (!raw) return false;
  if (/登录或鉴权失效/.test(raw)) return true;
  if (NON_AUTH_CLASSIFIED_PREFIX_RE.test(raw)) return false;

  const cleaned = stripDiagnosticNoiseLines(raw) || raw;
  if (AUTH_CJK_RE.test(cleaned)) return true;
  return isAccountIneligible(cleaned) || AUTH_ENGLISH_RE.test(cleaned);
}

export function harnessAuthReason(adapter: string, name: string, error: string, L: (zh: string, en: string) => string) {
  if (isAccountIneligible(error)) return L("账号需验证或不具备使用资格", "Account verification or eligibility required");
  if (adapter === "deepseek") return dshAuthHint(error, L);
  return L(`${name} 未登录或登录已过期`, `${name} is not signed in or credentials expired`);
}
