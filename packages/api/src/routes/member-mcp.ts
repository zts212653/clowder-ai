/**
 * Member MCP gateway route — /api/member-mcp/mcp (F306 Phase B).
 *
 * Hosts the member gateway inside the API process so ACP members (iCode) can
 * reach the canonical cat-cafe tools over Streamable HTTP — iCode rejects
 * client-injected stdio MCP servers. Requests authenticate against the live
 * F298 invocation registry, so credentials die with their invocation and every
 * turn carries fresh ones. Identity comes from the verified record, never the
 * request body; the tool surface comes from the member's own config plus
 * capability gating.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createMemberGatewayHandler,
  type MemberToolFamily,
  type ToolsetEnv,
} from '@cat-cafe/mcp-server/dist/member-gateway.js';
import { ALWAYS_VISIBLE_TOOL_NAMES } from '@cat-cafe/mcp-server/dist/server-toolsets.js';
import type { SharedInvocationContext } from '@cat-cafe/mcp-server/dist/shared-invocation-context.js';
import type { AgentAdapterMcpSchemaDelivery } from '@clowder-ai/agent-contract';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';

export { resolveConfiguredMemberMcpFamilies as resolveMemberToolFamiliesForCat } from '../config/capabilities/member-mcp-families.js';

import type { InvocationRecord, VerifyResult } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { toolExecutionPolicyAllowedToolNames } from '../domains/cats/services/agents/invocation/tool-execution-policy.js';
import { measureMemberMcpToolList } from '../domains/cats/services/agents/invocation/tool-surface-telemetry.js';

function resolveMemberMcpToolSurface(schemaDelivery?: AgentAdapterMcpSchemaDelivery, requestedFamily?: string) {
  if (process.env.CAT_CAFE_MEMBER_TOOL_SURFACE === 'core') return 'core';
  if (requestedFamily) return 'family';
  return schemaDelivery === 'host-core' ? 'core' : 'default';
}

export const MEMBER_MCP_ROUTE_PATH = '/api/member-mcp/mcp';

/**
 * Project the invocation's durable tool policy onto the toolset filter.
 * The API process env is not member policy: a host-level READONLY/profile or
 * inherited agent-key material must not change a member's surface. Desktop and
 * agent-key surfaces are not carriers of the member gateway, so they stay off.
 * `allowedToolNames` carries the exact canonical policy: read_only denies every
 * tool, and callback_allowlist / plugin_native cannot be represented here and
 * fail closed.
 */
export function toolsetEnvFromInvocation(
  record: InvocationRecord,
  surface = resolveMemberMcpToolSurface(),
): ToolsetEnv {
  const allowedToolNames = toolExecutionPolicyAllowedToolNames(record.toolExecutionPolicy);
  const visibleToolNames =
    surface === 'core'
      ? ALWAYS_VISIBLE_TOOL_NAMES.filter((name) => allowedToolNames?.includes(name) ?? true)
      : undefined;
  return {
    watcher: record.toolExecutionPolicy?.mode === 'watcher',
    hasAgentKey: false,
    agentKeyUnion: false,
    allowedToolNames,
    ...(visibleToolNames ? { visibleToolNames } : {}),
  };
}

export interface MemberMcpRouteDeps {
  contributions?: () => ToolsetEnv['contribution'];
  registry: { verify(invocationId: string, callbackToken: string): Promise<VerifyResult> };
  resolveMcpSchemaDelivery?(catId: string): AgentAdapterMcpSchemaDelivery | undefined;
  resolveMemberToolFamilies(input: {
    catId: string;
    sharedContext?: SharedInvocationContext;
  }): Promise<readonly MemberToolFamily[]>;
  /** API base URL the tool handlers must callback to (loopback, this process). */
  apiBaseUrl: string;
  log: Pick<FastifyBaseLogger, 'warn'> & Partial<Pick<FastifyBaseLogger, 'info'>>;
  deploymentId?: string;
}

export function registerMemberMcpRoutes(app: FastifyInstance, deps: MemberMcpRouteDeps): void {
  type RequestScope = {
    family?: string;
    verified?: {
      catId: string;
      schemaDelivery: AgentAdapterMcpSchemaDelivery | undefined;
      surface: ReturnType<typeof resolveMemberMcpToolSurface>;
    };
  };
  const requestScope = new AsyncLocalStorage<RequestScope>();
  const gateway = createMemberGatewayHandler({
    verify: async ({ invocationId, callbackToken }) => {
      const result = await deps.registry.verify(invocationId, callbackToken);
      if (!result.ok) return { ok: false, reason: result.reason };
      const record = result.record;
      if (record.sharedMcpContext && deps.deploymentId && record.sharedMcpContext.deploymentId !== deps.deploymentId)
        return { ok: false, reason: 'deployment_mismatch' };
      const scope = requestScope.getStore();
      const schemaDelivery = deps.resolveMcpSchemaDelivery?.(record.catId);
      const surface = resolveMemberMcpToolSurface(schemaDelivery, scope?.family);
      if (scope) scope.verified = { catId: record.catId, schemaDelivery, surface };
      return {
        ok: true,
        context: {
          invocationId,
          callbackToken,
          catId: record.catId,
          threadId: record.threadId,
          userId: record.userId,
          apiBaseUrl: deps.apiBaseUrl,
          toolsetEnv: { ...toolsetEnvFromInvocation(record, surface), contribution: deps.contributions?.() },
          ...(record.sharedMcpContext ? { sharedContext: record.sharedMcpContext } : {}),
        },
      };
    },
    resolveFamilies: deps.resolveMemberToolFamilies,
    log: deps.log,
  });

  app.post(MEMBER_MCP_ROUTE_PATH, { bodyLimit: 1024 * 1024 }, async (request, reply) => {
    const body = request.body as { method?: unknown } | null | undefined;
    const scope: RequestScope = {
      family: new URL(request.url, deps.apiBaseUrl).searchParams.get('family') || undefined,
    };
    const chunks: Buffer[] = [];
    if (deps.log.info && body?.method === 'tools/list') {
      const capture = <T extends (...args: never[]) => unknown>(send: T): T =>
        ((...args: unknown[]) => {
          const chunk = args[0];
          if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
          else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
          return Reflect.apply(send, reply.raw, args);
        }) as unknown as T;
      reply.raw.write = capture(reply.raw.write);
      reply.raw.end = capture(reply.raw.end);
    }
    // The MCP transport owns the raw response (streamable HTTP framing).
    reply.hijack();
    await requestScope.run(scope, () => gateway(request.raw, reply.raw, request.body));
    if (scope.verified && reply.raw.statusCode === 200 && chunks.length) {
      const measured = measureMemberMcpToolList(Buffer.concat(chunks).toString('utf8'));
      if (measured)
        deps.log.info?.(
          { ...scope.verified, ...(scope.family ? { family: scope.family } : {}), ...measured },
          'member MCP schemas advertised',
        );
    }
  });

  app.get(MEMBER_MCP_ROUTE_PATH, async (_request, reply) => {
    // Stateless gateway: no server-initiated SSE stream is offered.
    return reply.status(405).header('allow', 'POST').send({ error: 'method_not_allowed' });
  });
}
