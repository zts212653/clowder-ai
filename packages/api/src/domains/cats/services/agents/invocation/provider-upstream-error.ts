const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const BRACKET_RE = /【([^】]+)】/g;
const GATEWAY_CODE_RE = /^[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\.([45]\d{2})$/;

export interface ProviderUpstreamErrorFields {
  providerErrorCode?: string;
  upstreamCode?: string;
  httpStatus?: number;
  traceId?: string;
}

/** Parse gateway/CLI error text without relying on repository-specific strings. */
export function parseProviderUpstreamError(raw: string, fallbackCode?: string): ProviderUpstreamErrorFields {
  const brackets = [...raw.matchAll(BRACKET_RE)].map((match) => match[1] ?? '');
  const traceId = brackets.find((value) => UUID_RE.test(value)) ?? raw.match(UUID_RE)?.[0];
  const gatewayCode = brackets.find((value) => value !== traceId && GATEWAY_CODE_RE.test(value));
  const gatewayParts = gatewayCode?.split('.');
  const upstreamCode = gatewayParts && gatewayParts.length >= 3 ? gatewayParts.slice(1, -1).join('.') : undefined;
  const statusMatch = gatewayCode ? GATEWAY_CODE_RE.exec(gatewayCode) : raw.match(/\b(?:HTTP\s*)?([45]\d{2})\b/);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  const providerErrorCode = fallbackCode ?? gatewayCode;
  return {
    ...(providerErrorCode ? { providerErrorCode } : {}),
    ...(upstreamCode ? { upstreamCode } : {}),
    ...(status !== undefined && Number.isFinite(status) ? { httpStatus: status } : {}),
    ...(traceId ? { traceId } : {}),
  };
}
