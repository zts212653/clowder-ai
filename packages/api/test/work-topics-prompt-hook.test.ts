import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AssemblerInput } from '@cat-cafe/shared';
import { HookRegistry } from '../src/domains/prompt-hooks/HookRegistry.js';
import { D22Resolver } from '../src/domains/prompt-hooks/resolvers/d22-work-topic.js';
import { getResolver } from '../src/domains/prompt-hooks/resolvers/index.js';
import { formatWorkTopicAgentContext } from '../src/domains/work-topics/work-topic-agent-context.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function assemblerInput(workTopicContext: AssemblerInput['workTopicContext']): AssemblerInput {
  return { workTopicContext } as unknown as AssemblerInput;
}

describe('D22 work topic prompt hook', () => {
  it('registers a D22 manifest with an existing template and resolver', () => {
    const registry = new HookRegistry(
      join(repoRoot, 'assets', 'prompt-hooks'),
      join(repoRoot, 'assets', 'prompt-templates'),
    );
    const hooks = registry.scan();
    const manifest = hooks.find((hook) => hook.id === 'D22');
    assert.ok(manifest, 'D22 manifest is missing');
    assert.equal(manifest.stage, 'per-turn');
    assert.equal(manifest.disableable, true);
    assert.equal(manifest.safetyTier, 'readonly');
    const hook = registry.getHook('D22');
    assert.ok(hook);
    assert.ok(existsSync(hook.templatePath));
    assert.match(readFileSync(hook.templatePath, 'utf8'), /\{\{WORK_TOPIC_CONTEXT\}\}/);
    // Per-turn order must stay unique so the registry cannot silently drop the hook.
    const orders = hooks.filter((candidate) => candidate.stage === 'per-turn').map((candidate) => candidate.order);
    assert.equal(new Set(orders).size, orders.length);
    assert.ok(getResolver('D22'), 'D22 resolver is not registered in the resolver map');
  });

  it('skips when the conversation has no owning work topic', () => {
    const result = new D22Resolver().resolve(assemblerInput(null));
    assert.equal(result.status, 'skipped');
  });

  it('fires a bounded read-only block when a context is present', () => {
    const result = new D22Resolver().resolve(
      assemblerInput({
        topicId: 'wtopic_test',
        title: '双仓交付',
        objective: '把 Host 和插件仓的交付收口',
        currentThreadWorkingDirectory: '/repo/host',
        boundDirectories: [
          { label: 'host', path: '/repo/host', isCurrentCwd: true },
          { label: 'plugin', path: '/repo/plugin', isCurrentCwd: false },
        ],
      }),
    );
    assert.equal(result.status, 'fired');
    const block = result.status === 'fired' ? result.vars.WORK_TOPIC_CONTEXT : '';
    assert.match(block, /双仓交付/);
    assert.match(block, /\/repo\/plugin/);
    assert.match(block, /唯一执行工作目录为 \/repo\/host/);
  });

  it('never invents a directory when the cwd is not frozen', () => {
    const block = formatWorkTopicAgentContext({
      topicId: 'wtopic_test',
      title: 'legacy',
      currentThreadWorkingDirectory: null,
      boundDirectories: [{ label: 'a', path: '/repo/a', isCurrentCwd: false }],
    });
    assert.match(block, /未冻结/);
    assert.doesNotMatch(block, /工作目录：default/);
    assert.doesNotMatch(block, /唯一执行工作目录为 null/);
  });
});
