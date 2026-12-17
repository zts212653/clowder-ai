import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { planAgyAccountBinding } from '../config/agy-account-binding.js';
import { toAllCatConfigs } from '../config/cat-config-loader.js';
import { reconcileCatRegistry } from '../config/cat-registry-reconciliation.js';
import { planClaudeAccountBinding } from '../config/claude-account-binding.js';
import { planCodexAccountBinding } from '../config/codex-account-binding.js';
import { configEventBus, createChangeSetId } from '../config/config-event-bus.js';
import { readLocalAccountSelection } from '../config/local-account-selection.js';
import {
  bindRuntimeAgyAccounts,
  bindRuntimeClaudeAccounts,
  bindRuntimeCodexAccounts,
  readRuntimeAccountMembers,
  withRuntimeCatMutationLock,
} from '../config/runtime-cat-catalog.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { resolveUserId } from '../utils/request-identity.js';
import { resolveAccountProjectRoot } from './accounts-project-root.js';
import type { AgentRoleWrite } from './agent-adapters/member-role-routes.js';

const schema = z
  .object({
    projectPath: z.string().optional(),
    catId: z.string().min(1).optional(),
    scope: z.enum(['cat', 'family', 'local']),
    includeOverrides: z.boolean().optional(),
    expectedNativeIdentity: z
      .object({ userId: z.string().min(1), workspaceId: z.string().min(1) })
      .strict()
      .optional(),
    previewToken: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export function registerCodexBindingRoutes(app: FastifyInstance, agentRoleWrite?: AgentRoleWrite): void {
  for (const tool of ['codex', 'claude', 'agy'] as const) {
    const client = tool === 'codex' ? 'openai' : tool === 'agy' ? 'google' : 'anthropic';
    app.get(`/api/accounts/${tool}/members`, async (request, reply) => {
      if (!resolveUserId(request)) return reply.code(401).send({ error: 'Identity required' });
      const query = z.object({ projectPath: z.string().optional() }).safeParse(request.query);
      if (!query.success) return reply.code(400).send({ error: 'Invalid query' });
      const root = await resolveAccountProjectRoot(query.data.projectPath);
      if (!root) return reply.code(400).send({ error: 'Invalid project path' });
      const selection = readLocalAccountSelection(readRuntimeAccountMembers(resolveActiveProjectRoot()), client);
      return {
        members: selection.members,
        selection,
      };
    });
    for (const action of ['preview', 'commit'] as const) {
      app.post(`/api/accounts/:profileId/${tool}/binding/${action}`, async (request, reply) => {
        const operator = resolveUserId(request);
        if (!operator) return reply.code(401).send({ error: 'Identity required' });
        const parsed = schema.safeParse(request.body);
        if (!parsed.success || (tool !== 'codex' && parsed.data.expectedNativeIdentity))
          return reply.code(400).send({ error: 'Invalid binding request' });
        const root = await resolveAccountProjectRoot(parsed.data.projectPath);
        if (!root) return reply.code(400).send({ error: 'Invalid project path' });
        const { profileId } = request.params as { profileId: string };
        const selection = {
          accountRef: profileId,
          catId: parsed.data.catId,
          scope: parsed.data.scope,
          includeOverrides: parsed.data.includeOverrides,
          expectedNativeIdentity: parsed.data.expectedNativeIdentity,
        };
        try {
          // Account persistence follows the workspace; member mutations follow /api/cats.
          const memberRoot = resolveActiveProjectRoot();
          const catalog = readRuntimeAccountMembers(memberRoot);
          const preview =
            tool === 'codex'
              ? planCodexAccountBinding(root, catalog, selection)
              : tool === 'agy'
                ? planAgyAccountBinding(root, catalog, selection)
                : planClaudeAccountBinding(root, catalog, selection);
          if (action === 'commit') {
            if (!parsed.data.previewToken) return reply.code(400).send({ error: 'Binding preview required' });
            const bind =
              tool === 'codex'
                ? bindRuntimeCodexAccounts
                : tool === 'agy'
                  ? bindRuntimeAgyAccounts
                  : bindRuntimeClaudeAccounts;
            if (agentRoleWrite) {
              if (parsed.data.previewToken !== preview.previewToken)
                return reply.code(409).send({ error: 'Binding preview changed; please review it again' });
              await withRuntimeCatMutationLock(memberRoot, async () => {
                const saved = readRuntimeAccountMembers(memberRoot);
                const summarize =
                  tool === 'codex'
                    ? planCodexAccountBinding
                    : tool === 'agy'
                      ? planAgyAccountBinding
                      : planClaudeAccountBinding;
                if (summarize(root, saved, selection).previewToken !== parsed.data.previewToken)
                  throw new Error('Binding preview changed; please review it again');
                await agentRoleWrite(request, reply, operator, {
                  kind: 'bind',
                  client,
                  scope: selection.scope,
                  accountRef: selection.accountRef,
                  targetIds: preview.targets.map((target) => target.catId),
                });
              });
            } else bind(memberRoot, selection, parsed.data.previewToken, root);
            reconcileCatRegistry(memberRoot, new Set(Object.keys(toAllCatConfigs(catalog))));
            await configEventBus.emitChangeAsync({
              source: 'cat-config',
              scope: 'file',
              changedKeys: preview.targets.map((target) => target.catId),
              changeSetId: createChangeSetId(),
              timestamp: Date.now(),
            });
          }
          return {
            ...preview,
            ...(action === 'commit'
              ? {
                  selection: readLocalAccountSelection(readRuntimeAccountMembers(memberRoot), client),
                }
              : {}),
          };
        } catch (error) {
          const status =
            error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
              ? error.statusCode
              : 409;
          return reply.code(status).send({ error: error instanceof Error ? error.message : 'Binding unavailable' });
        }
      });
    }
  }
}
