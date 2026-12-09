import type { FastifyRequest } from 'fastify';

function withoutReadId(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { readRequestId: _readRequestId, callbackToken: _credential, ...parameters } = value as Record<string, unknown>;
  return parameters;
}

export function memoryDirectReadRequestSemantics(request: FastifyRequest) {
  return {
    method: request.method,
    route: request.routeOptions.url,
    params: request.params,
    body: withoutReadId(request.body),
    query: withoutReadId(request.query),
  };
}
