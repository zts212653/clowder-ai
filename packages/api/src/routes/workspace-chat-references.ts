import { chatReferenceBatchSchema } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { createChatGitHubReader } from '../domains/workspace/chat-github-references.js';
import { chatRepository, resolveChatProject } from '../domains/workspace/chat-reference-project.js';
import { readChatReference } from '../domains/workspace/chat-reference-reader.js';
import { listWorkspaceRootEntries } from '../domains/workspace/workspace-security.js';
import { workspaceDirectHuman } from './workspace-direct-human.js';

/** One batch spans messages/threads; project paths are resolved from the authenticated thread store. */
export function registerWorkspaceChatReferences(
  app: FastifyInstance,
  user: (request: FastifyRequest) => string | null,
  threads?: Pick<IThreadStore, 'get'>,
) {
  const github = createChatGitHubReader();
  const repositoryQuery = z.object({ threadId: z.string().min(1).max(200) }).strict();
  app.get('/api/workspace/chat-repository', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const userId = workspaceDirectHuman(request, user);
    if (!userId) return reply.code(401).send({ error: 'identity_required' });
    const parsed = repositoryQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_repository_query' });
    const thread = await threads?.get(parsed.data.threadId);
    if (!thread || thread.createdBy !== userId) return reply.code(404).send({ error: 'thread_not_found' });
    let entries: Awaited<ReturnType<typeof listWorkspaceRootEntries>>;
    try {
      entries = await listWorkspaceRootEntries();
    } catch {
      return reply.code(503).send({ error: 'workspace_unavailable' });
    }
    const project = await resolveChatProject(thread.projectPath ?? null, entries);
    const repository = project ? await chatRepository(project) : null;
    return { repository: repository?.repo ?? null };
  });
  app.post('/api/workspace/chat-references', { bodyLimit: 64 * 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const userId = workspaceDirectHuman(request, user);
    if (!userId) return reply.code(401).send({ error: 'identity_required' });
    const parsed = chatReferenceBatchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_reference_batch' });
    let entries: Awaited<ReturnType<typeof listWorkspaceRootEntries>>;
    try {
      entries = await listWorkspaceRootEntries();
    } catch {
      return reply.code(503).send({ error: 'workspace_unavailable' });
    }
    const groups = [];
    for (const group of parsed.data.groups) {
      const thread = await threads?.get(group.threadId);
      const readable = thread?.createdBy === userId;
      const results: Awaited<ReturnType<typeof readChatReference>>[] = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, group.references.length) }, async () => {
          while (next < group.references.length) {
            const index = next++;
            results[index] = readable
              ? await readChatReference(group.references[index], thread.projectPath, entries, github).catch(() => null)
              : null;
          }
        }),
      );
      groups.push({
        threadId: group.threadId,
        results: group.references.map((reference, index) => ({ reference, target: results[index] })),
      });
    }
    return { groups };
  });
}
