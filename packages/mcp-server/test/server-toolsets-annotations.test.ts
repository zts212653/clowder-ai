import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ALWAYS_VISIBLE_TOOL_NAMES,
  buildAudioTools,
  buildCollabTools,
  buildLimbTools,
  buildMemoryTools,
  buildSignalTools,
  CANONICAL_TOOL_REGISTRY,
  EXPLICIT_TOOL_ANNOTATIONS,
  registerSessionToolset,
} from '../src/server-toolsets.js';

/**
 * F247 R8 P1-1 regression: explicit MCP tool annotation table guard.
 *
 * 砚砚 R8 finding (2026-06-22): early `inferAnnotations()` used prefix heuristics that
 * mis-bucketed 7 mutating tools as read-only (workspace_navigate / preview_open /
 * signal_summarize / generate_document / bootcamp_env_check / review_distillation
 * all callbackPost mutate the Hub backend) and bucketed library_dry_run as destructive
 * despite its non-persisting contract.
 *
 * This file locks in the corrected explicit table so a future refactor can't silently
 * regress annotation semantics — `cross-cutting metadata that ChatGPT consumes`.
 */

describe('F247 R8 P1-1: EXPLICIT_TOOL_ANNOTATIONS regression guard', () => {
  it('leaves Claude native tool discovery in control with or without the DSH core projection', async () => {
    for (const env of [{}, { visibleToolNames: ALWAYS_VISIBLE_TOOL_NAMES }]) {
      const server = new McpServer({ name: 'tool-delivery-test', version: '1' });
      const client = new Client({ name: 'tool-delivery-test-client', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      registerSessionToolset(server, ['collab', 'memory'], env);
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        const { tools } = await client.listTools();
        assert.ok(tools.some((tool) => tool.name === 'cat_cafe_post_message'));
        let markedAlwaysLoad = 0;
        for (const tool of tools) {
          const definition = CANONICAL_TOOL_REGISTRY.find((candidate) => candidate.name === tool.name);
          assert.ok(definition, `${tool.name} must come from the canonical registry`);
          const alwaysVisible = definition.policy.schemaDelivery.policy === 'always-visible';
          if (alwaysVisible) markedAlwaysLoad += 1;
          assert.equal(
            tool._meta?.['anthropic/alwaysLoad'],
            alwaysVisible ? true : undefined,
            `${tool.name}: only an always-visible canonical tool may opt out of native deferred discovery`,
          );
        }
        assert.ok(markedAlwaysLoad > 0, 'at least one always-visible tool must be marked always-load');
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  it('projects the declared-tool bridge into the host-core (clean session) surface', () => {
    for (const name of ['plugin_list_tools', 'plugin_call']) {
      assert.equal(
        ALWAYS_VISIBLE_TOOL_NAMES.includes(name),
        true,
        `${name} must be projected by the always-visible core surface`,
      );
    }
  });

  it('derives every SDK annotation from the canonical governance contract', () => {
    assert.equal(Object.keys(EXPLICIT_TOOL_ANNOTATIONS).length, CANONICAL_TOOL_REGISTRY.length);
    for (const definition of CANONICAL_TOOL_REGISTRY) {
      assert.equal(
        EXPLICIT_TOOL_ANNOTATIONS[definition.name],
        definition.annotations,
        `${definition.name} annotations must be the canonical derived object`,
      );
    }
  });

  describe('cloud-pro-phase0 13 whitelist', () => {
    const cloudProPhase0Whitelist = [
      // 7 collab
      'cat_cafe_get_thread_cats',
      'cat_cafe_post_message',
      'cat_cafe_cross_post_message',
      'cat_cafe_get_thread_context',
      'cat_cafe_get_workflow_sop',
      'cat_cafe_get_message',
      'cat_cafe_list_threads',
      // 3 memory (graph and recent are search_evidence groups since F332 F2)
      'cat_cafe_search_evidence',
      'cat_cafe_list_session_chain',
      'cat_cafe_read_session_digest',
      // 1 authenticated current-persona profile
      'cat_cafe_read_memory',
    ];

    for (const name of cloudProPhase0Whitelist) {
      it(`${name} has explicit annotation`, () => {
        assert.ok(EXPLICIT_TOOL_ANNOTATIONS[name], `${name} must be in explicit table`);
        const ann = EXPLICIT_TOOL_ANNOTATIONS[name];
        assert.equal(typeof ann.readOnlyHint, 'boolean');
        assert.equal(typeof ann.destructiveHint, 'boolean');
        assert.equal(typeof ann.openWorldHint, 'boolean');
      });
    }

    it('read tools (11/13) all have readOnlyHint=true', () => {
      const reads = [
        'cat_cafe_get_thread_cats',
        'cat_cafe_get_thread_context',
        'cat_cafe_get_workflow_sop',
        'cat_cafe_get_message',
        'cat_cafe_list_threads',
        'cat_cafe_search_evidence',
        'cat_cafe_list_session_chain',
        'cat_cafe_read_session_digest',
        'cat_cafe_read_memory',
      ];
      for (const r of reads) {
        assert.equal(EXPLICIT_TOOL_ANNOTATIONS[r].readOnlyHint, true, `${r} must be readOnlyHint=true`);
        assert.equal(EXPLICIT_TOOL_ANNOTATIONS[r].destructiveHint, false, `${r} read tool must not be destructive`);
      }
    });

    it('write tools (2/13) are non-destructive', () => {
      for (const w of ['cat_cafe_post_message', 'cat_cafe_cross_post_message']) {
        assert.equal(EXPLICIT_TOOL_ANNOTATIONS[w].readOnlyHint, false);
        assert.equal(EXPLICIT_TOOL_ANNOTATIONS[w].destructiveHint, false);
      }
    });

    it('search_evidence is openWorld (hits remote knowledge stores)', () => {
      assert.equal(EXPLICIT_TOOL_ANNOTATIONS.cat_cafe_search_evidence.openWorldHint, true);
    });

    it('read tools NOT hitting remote are openWorld=false', () => {
      for (const r of ['cat_cafe_list_threads', 'cat_cafe_read_session_digest', 'cat_cafe_read_memory']) {
        assert.equal(EXPLICIT_TOOL_ANNOTATIONS[r].openWorldHint, false, `${r} should not be openWorld`);
      }
    });
  });

  describe('R8 P1-1 regression: 7 previously misclassified tools (no silent regression)', () => {
    const mutatingToolsMisclassifiedBefore = [
      // Were prefix-matched into read-only branch, must now be write
      'cat_cafe_workspace_navigate',
      'cat_cafe_preview_open',
      'signal_summarize',
      'cat_cafe_generate_document',
      'cat_cafe_bootcamp_env_check',
      // review_distillation was retired 2026-11-09 (memory entry subtraction).
    ];

    for (const name of mutatingToolsMisclassifiedBefore) {
      it(`${name} is NOT marked read-only (write tool with side effects)`, () => {
        const ann = EXPLICIT_TOOL_ANNOTATIONS[name];
        assert.ok(ann, `${name} must be in explicit table`);
        assert.equal(
          ann.readOnlyHint,
          false,
          `${name} is write/mutating per source code review — must not be readOnlyHint=true`,
        );
        assert.equal(ann.destructiveHint, false, `${name} is non-destructive write — must not be destructiveHint=true`);
      });
    }

    // library_dry_run moved into the owner library page's create flow on 2026-11-10.
  });

  describe('destructive tool flagging (must require user confirm in ChatGPT)', () => {
    const destructiveTools = [
      'cat_cafe_shell_exec',
      // library_archive moved to the owner library page on 2026-11-09.
      'cat_cafe_library_rebuild',
      'signal_delete_article',
      // R8.2 砚砚 finding: unregister/unlink tools must be destructive
      'signal_link_thread', // action=unlink branch DELETEs association (max-risk path)
    ];

    for (const name of destructiveTools) {
      it(`${name} has destructiveHint=true`, () => {
        const ann = EXPLICIT_TOOL_ANNOTATIONS[name];
        assert.ok(ann, `${name} must be in explicit table`);
        assert.equal(ann.destructiveHint, true, `${name} causes irreversible data loss — must be destructiveHint=true`);
        assert.equal(ann.readOnlyHint, false, `${name} destructive cannot be read-only`);
      });
    }
  });

  it('F246 Wave 1 marks schedule removal as a non-destructive proposal write', () => {
    const ann = EXPLICIT_TOOL_ANNOTATIONS.cat_cafe_remove_scheduled_task;
    assert.ok(ann);
    assert.equal(ann.readOnlyHint, false);
    assert.equal(
      ann.destructiveHint,
      false,
      'verified cat removal creates an Approval Hub proposal and cannot delete before operator approval',
    );
  });

  it('parameter updates retain the owner approval write boundary', () => {
    const ann = EXPLICIT_TOOL_ANNOTATIONS.cat_cafe_update_scheduled_task_params;
    assert.ok(ann);
    assert.equal(ann.readOnlyHint, false);
    assert.equal(ann.destructiveHint, false);
    assert.equal(ann.openWorldHint, false);
  });

  describe('F197 PR#1058 P1-1: limb_invoke_tool max-risk annotation', () => {
    /**
     * Upstream review P1: limb_invoke_tool routes to plugin commands that
     * include destructive ops (delete_draft, delete_material) AND open-world
     * external API calls (WeChat). Max-risk rule requires both
     * destructiveHint=true AND openWorldHint=true.
     */
    it('limb_invoke_tool has destructiveHint=true (routes to delete commands)', () => {
      const ann = EXPLICIT_TOOL_ANNOTATIONS.limb_invoke_tool;
      assert.ok(ann, 'limb_invoke_tool must be in explicit table');
      assert.equal(ann.destructiveHint, true, 'routes to delete_draft/delete_material — must be destructive');
    });

    it('limb_invoke_tool has openWorldHint=true (routes to external APIs)', () => {
      const ann = EXPLICIT_TOOL_ANNOTATIONS.limb_invoke_tool;
      assert.equal(ann.openWorldHint, true, 'routes to WeChat API calls — must be openWorld');
    });

    it('limb_invoke_tool is not read-only', () => {
      const ann = EXPLICIT_TOOL_ANNOTATIONS.limb_invoke_tool;
      assert.equal(ann.readOnlyHint, false, 'destructive+openWorld tool cannot be read-only');
    });
  });

  describe('R8.2: explicit table covers ALL registered tools (no silent fallback)', () => {
    /**
     * 砚砚 R8.2 review extra build: pin the table 1:1 against actually-registered tools.
     * Future new tool will fall through to `A_WRITE_SAFE` (most conservative) silently
     * without surfacing in code review. This test forces every new tool to be added
     * explicitly to EXPLICIT_TOOL_ANNOTATIONS.
     */

    const registeredToolNames = new Set<string>([
      ...buildCollabTools().map((t) => t.name),
      ...buildMemoryTools().map((t) => t.name),
      ...buildSignalTools().map((t) => t.name),
      ...buildLimbTools().map((t) => t.name),
      ...buildAudioTools().map((t) => t.name),
      // The watcher's ticketed surface draws these from the registry without a cat mount.
      ...CANONICAL_TOOL_REGISTRY.filter((t) => t.policy.runtimeProfiles.includes('watcher')).map((t) => t.name),
    ]);

    it('every registered tool has an explicit annotation entry', () => {
      const missing: string[] = [];
      for (const name of registeredToolNames) {
        if (!EXPLICIT_TOOL_ANNOTATIONS[name]) missing.push(name);
      }
      assert.deepEqual(
        missing,
        [],
        `${missing.length} tool(s) missing explicit annotation — add them to EXPLICIT_TOOL_ANNOTATIONS rather than relying on A_WRITE_SAFE fallback: ${missing.join(', ')}`,
      );
    });

    it('no entry in EXPLICIT_TOOL_ANNOTATIONS is dead (referencing a removed tool)', () => {
      const extra: string[] = [];
      for (const name of Object.keys(EXPLICIT_TOOL_ANNOTATIONS)) {
        if (!registeredToolNames.has(name)) extra.push(name);
      }
      assert.deepEqual(
        extra,
        [],
        `${extra.length} explicit annotation entry has no registered tool — clean up: ${extra.join(', ')}`,
      );
    });
  });

  describe('schema invariants', () => {
    it('every entry has exactly 3 keys with boolean values', () => {
      for (const [name, ann] of Object.entries(EXPLICIT_TOOL_ANNOTATIONS)) {
        const keys = Object.keys(ann).sort();
        assert.deepEqual(
          keys,
          ['destructiveHint', 'openWorldHint', 'readOnlyHint'],
          `${name} must have exactly the 3 annotation keys`,
        );
        for (const k of keys) {
          assert.equal(typeof ann[k as keyof typeof ann], 'boolean', `${name}.${k} must be boolean`);
        }
      }
    });

    it('read-only tool cannot be destructive (invariant)', () => {
      for (const [name, ann] of Object.entries(EXPLICIT_TOOL_ANNOTATIONS)) {
        if (ann.readOnlyHint) {
          assert.equal(ann.destructiveHint, false, `${name}: readOnlyHint=true implies destructiveHint=false`);
        }
      }
    });
  });
});
