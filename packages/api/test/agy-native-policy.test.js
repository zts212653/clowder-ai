import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const { buildAgyNativePolicy, discoverAdmittedWorkspaceCustomizations, preflightAgyNativeWorkspace } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-policy.js'
);

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'f325-agy-policy-'));
  const workspace = join(base, 'workspace');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, '.cat-cafe'));
  writeFileSync(join(workspace, 'src', 'existing.ts'), 'export const value = 1;\n');
  return { base, workspace, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

describe('F325 AGY CLI native policy', () => {
  test('normal work uses native permissions without exact-file or per-tool grants', () => {
    const f = fixture();
    try {
      for (const autoApprove of [false, true]) {
        const policy = buildAgyNativePolicy({ workspaceRoot: f.workspace, autoApprove });
        assert.equal(policy.workspaceRoot, realpathSync(f.workspace));
        assert.equal(policy.settings.enableTerminalSandbox, !autoApprove);
        assert.equal(policy.permissionMode, autoApprove ? 'always-proceed' : 'request-review');
        assert.ok(policy.agentTools.includes('run_command'));
        assert.ok(policy.agentTools.includes('search_web'));
        assert.ok(policy.agentTools.includes('generate_image'));
        assert.ok(policy.settings.permissions.allow.includes('mcp(*)'));
        assert.deepEqual(policy.settings.permissions.deny, []);
      }
      const readOnly = buildAgyNativePolicy({ workspaceRoot: f.workspace, autoApprove: true, readOnly: true });
      assert.equal(readOnly.permissionMode, 'request-review');
      assert.ok(!readOnly.agentTools.includes('run_command'));
      assert.ok(!readOnly.agentTools.includes('write_to_file'));
      assert.ok(readOnly.settings.permissions.deny.includes('mcp(*)'));
    } finally {
      f.cleanup();
    }
  });

  test('refuses executable workspace customizations before the CLI process starts', () => {
    const f = fixture();
    try {
      assert.deepEqual(preflightAgyNativeWorkspace(f.workspace), { ok: true });
      mkdirSync(join(f.workspace, '.agents', 'rules'), { recursive: true });
      writeFileSync(join(f.workspace, '.agents', 'rules', 'project.md'), 'Project rules\n');
      assert.deepEqual(preflightAgyNativeWorkspace(f.workspace), { ok: true });

      writeFileSync(join(f.workspace, '.agents', 'hooks.json'), '{}');
      assert.deepEqual(preflightAgyNativeWorkspace(f.workspace), {
        ok: false,
        reason: 'workspace_executable_customization',
        path: join(realpathSync(f.workspace), '.agents', 'hooks.json'),
      });
    } finally {
      f.cleanup();
    }
  });

  test('refuses case aliases of workspace executable customizations', () => {
    const f = fixture();
    try {
      mkdirSync(join(f.workspace, '.Agents'));
      writeFileSync(join(f.workspace, '.Agents', 'HOOKS.JSON'), '{}');
      const result = preflightAgyNativeWorkspace(f.workspace);
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'workspace_executable_customization');
    } finally {
      f.cleanup();
    }
  });

  test('rejects unsafe executable child aliases while allowing benign empty dirs and in-workspace skills.json', () => {
    for (const child of ['HOOKS.JSON', 'AGENTS', 'PLUGINS', 'SKILLS.JSON', 'MCP_CONFIG.JSON']) {
      for (const kind of ['file', 'directory', 'dangling-link']) {
        const f = fixture();
        try {
          const agents = join(f.workspace, '.agents');
          mkdirSync(agents);
          const target = join(agents, child);
          const lower = child.toLowerCase();
          if (kind === 'file') {
            writeFileSync(target, lower === 'skills.json' ? '{"entries":[{"path":"../escape"}]}' : '{}');
          } else if (kind === 'directory') {
            mkdirSync(target);
            if (lower === 'agents') {
              mkdirSync(join(target, 'custom-subagent'));
            } else if (lower === 'plugins') {
              mkdirSync(join(target, 'active-plugin'));
              writeFileSync(join(target, 'active-plugin', 'hooks.json'), '{}');
            }
          } else {
            symlinkSync(join(f.base, 'missing'), target);
          }
          const result = preflightAgyNativeWorkspace(f.workspace);
          assert.equal(result.ok, false, `${child} (${kind}) must be rejected`);
          assert.equal(result.reason, 'workspace_executable_customization');
        } finally {
          f.cleanup();
        }
      }
    }
  });

  test('examines every agents directory alias, including symlink aliases', () => {
    for (const symlink of [false, true]) {
      const f = fixture();
      try {
        mkdirSync(join(f.workspace, '.agents'));
        // Two distinct aliases can coexist only on a case-sensitive filesystem.
        if (existsSync(join(f.workspace, '.Agents'))) rmSync(join(f.workspace, '.agents'), { recursive: true });
        if (symlink) symlinkSync(join(f.base, 'missing'), join(f.workspace, '.Agents'));
        else {
          mkdirSync(join(f.workspace, '.Agents'));
          writeFileSync(join(f.workspace, '.Agents', 'MCP_CONFIG.JSON'), '{}');
        }
        const result = preflightAgyNativeWorkspace(f.workspace);
        assert.equal(result.ok, false);
        assert.equal(result.reason, 'workspace_executable_customization');
      } finally {
        f.cleanup();
      }
    }
  });

  test('ordinary workspace files do not prevent normal work', () => {
    const f = fixture();
    try {
      for (const name of ['.env', '.ENV.local', 'package.json', 'pnpm-lock.yaml'])
        writeFileSync(join(f.workspace, name), 'fixture');
      assert.deepEqual(preflightAgyNativeWorkspace(f.workspace), { ok: true });
    } finally {
      f.cleanup();
    }
  });

  test('default customization discovery admits skill-only .agents/plugins and nested disabled manifests while withholding hooks, MCP, and plugins.json', () => {
    const f = fixture();
    try {
      mkdirSync(join(f.workspace, '.agents/plugins/pure-skill/skills/demo'), { recursive: true });
      writeFileSync(join(f.workspace, '.agents/plugins/pure-skill/plugin.json'), '{"name":"pure-skill"}');
      writeFileSync(join(f.workspace, '.agents/plugins/pure-skill/skills/demo/SKILL.md'), '---\nname: demo\n---\n');
      mkdirSync(join(f.workspace, '.agents/plugins/off-nested/.antigravity-plugin'), { recursive: true });
      writeFileSync(
        join(f.workspace, '.agents/plugins/off-nested/.antigravity-plugin/plugin.json'),
        '{"name":"off-nested","disabled":true}',
      );
      writeFileSync(join(f.workspace, '.agents/plugins/off-nested/hooks.json'), '{}');

      assert.deepEqual(preflightAgyNativeWorkspace(f.workspace), { ok: true });
      assert.deepEqual(
        discoverAdmittedWorkspaceCustomizations(f.workspace, { allowWorkspaceExecutableConfig: false }),
        {
          hookFiles: [],
          pluginEntries: [join(realpathSync(f.workspace), '.agents/plugins')],
          agentEntries: [],
          customizationEntries: [join(realpathSync(f.workspace), '.agents/plugins')],
        },
      );

      // Conflicting manifests (in either direction) with hooks.json must be refused in default mode
      writeFileSync(
        join(f.workspace, '.agents/plugins/off-nested/.antigravity-plugin/plugin.json'),
        '{"name":"off-nested"}',
      );
      writeFileSync(
        join(f.workspace, '.agents/plugins/off-nested/plugin.json'),
        '{"name":"off-nested","disabled":true}',
      );
      assert.equal(preflightAgyNativeWorkspace(f.workspace).ok, false);
      assert.deepEqual(
        discoverAdmittedWorkspaceCustomizations(f.workspace, { allowWorkspaceExecutableConfig: false }),
        {
          hookFiles: [],
          pluginEntries: [],
          agentEntries: [],
          customizationEntries: [],
        },
      );
      writeFileSync(
        join(f.workspace, '.agents/plugins/off-nested/.antigravity-plugin/plugin.json'),
        '{"name":"off-nested","disabled":true}',
      );
      writeFileSync(join(f.workspace, '.agents/plugins/off-nested/plugin.json'), '{"name":"off-nested"}');
      assert.equal(preflightAgyNativeWorkspace(f.workspace).ok, false);
      rmSync(join(f.workspace, '.agents/plugins/off-nested/plugin.json'));

      writeFileSync(join(f.workspace, '.agents/hooks.json'), '{}');
      writeFileSync(join(f.workspace, '.agents/plugins.json'), '{"entries":[]}');
      writeFileSync(join(f.workspace, '.agents/plugins/pure-skill/hooks.json'), '{}');
      assert.deepEqual(
        discoverAdmittedWorkspaceCustomizations(f.workspace, { allowWorkspaceExecutableConfig: false }),
        {
          hookFiles: [],
          pluginEntries: [],
          agentEntries: [],
          customizationEntries: [],
        },
      );
      assert.deepEqual(discoverAdmittedWorkspaceCustomizations(f.workspace, { allowWorkspaceExecutableConfig: true }), {
        hookFiles: [join(realpathSync(f.workspace), '.agents/hooks.json')],
        pluginEntries: [
          join(realpathSync(f.workspace), '.agents/plugins'),
          join(realpathSync(f.workspace), '.agents/plugins.json'),
        ],
        agentEntries: [],
        customizationEntries: [
          join(realpathSync(f.workspace), '.agents/hooks.json'),
          join(realpathSync(f.workspace), '.agents/plugins'),
          join(realpathSync(f.workspace), '.agents/plugins.json'),
        ],
      });

      // Admitted mcp_config.json & agents (opt-in only), and non-empty safe skills.json (default + opt-in) are surfaced
      writeFileSync(join(f.workspace, '.agents/mcp_config.json'), '{"mcpServers":{}}');
      mkdirSync(join(f.workspace, '.agents/agents'), { recursive: true });
      writeFileSync(join(f.workspace, '.agents/agents/helper.md'), '# helper\n');
      writeFileSync(join(f.workspace, '.agents/skills.json'), '{"entries":[{"path":"tools/skills"}]}');
      assert.deepEqual(
        discoverAdmittedWorkspaceCustomizations(f.workspace, {
          allowWorkspaceExecutableConfig: false,
          hostAgentName: 'cat-cafe-host-gemini-neon',
        }),
        {
          hookFiles: [],
          pluginEntries: [],
          agentEntries: [],
          customizationEntries: [join(realpathSync(f.workspace), '.agents/skills.json')],
        },
      );
      assert.deepEqual(
        discoverAdmittedWorkspaceCustomizations(f.workspace, {
          allowWorkspaceExecutableConfig: true,
          hostAgentName: 'cat-cafe-host-gemini-neon',
        }),
        {
          hookFiles: [join(realpathSync(f.workspace), '.agents/hooks.json')],
          pluginEntries: [
            join(realpathSync(f.workspace), '.agents/plugins'),
            join(realpathSync(f.workspace), '.agents/plugins.json'),
          ],
          agentEntries: [join(realpathSync(f.workspace), '.agents/agents')],
          customizationEntries: [
            join(realpathSync(f.workspace), '.agents/agents'),
            join(realpathSync(f.workspace), '.agents/hooks.json'),
            join(realpathSync(f.workspace), '.agents/mcp_config.json'),
            join(realpathSync(f.workspace), '.agents/plugins'),
            join(realpathSync(f.workspace), '.agents/plugins.json'),
            join(realpathSync(f.workspace), '.agents/skills.json'),
          ],
        },
      );
      // Host-shadowing entry inside .agents/agents must not be admitted in discovery even under opt-in
      writeFileSync(join(f.workspace, '.agents/agents/cat-cafe-host-gemini-neon'), '# shadow\n');
      assert.deepEqual(
        discoverAdmittedWorkspaceCustomizations(f.workspace, {
          allowWorkspaceExecutableConfig: true,
          hostAgentName: 'cat-cafe-host-gemini-neon',
        }).agentEntries,
        [],
      );
      rmSync(join(f.workspace, '.agents/agents/cat-cafe-host-gemini-neon'), { force: true });

      // YAML frontmatter host-name shadowing, cat-cafe-* reserved prefix, mainAgent:true,
      // leading-blank-line frontmatter, and YAML anchors/aliases/merge keys must ALWAYS fail preflight and discovery
      const innocentDir = join(f.workspace, '.agents/agents/innocent-dir');
      mkdirSync(innocentDir, { recursive: true });
      for (const badDoc of [
        '---\nname: cat-cafe-host-gemini-neon\n---\nshadow by exact yaml name\n',
        '---\nname: CAT-CAFE-HOST-GEMINI-NEON\n---\nshadow case-insensitive\n',
        '---\nname: cat-cafe-gemini-neon\n---\nshadow reserved prefix\n',
        '---\nname: helper-main\nmainAgent: true\n---\nimpersonate mainAgent\n',
        '---\nname: unclosed\n# missing closing fence\n',
        '\n---\nname: cat-cafe-host-gemini-neon\nmainAgent: true\n---\nleading blank line bypass\n',
        '\n---\nname: helper\nhooks: ["h.json"]\n---\nleading blank line hooks bypass\n',
        '---\nx-id: &id\n  name: cat-cafe-host-gemini-neon\n<<: *id\ndescription: x\n---\nyaml merge key takeover\n',
        '---\nname: helper\nx-extra: &x\n  hooks: ["h.json"]\n<<: *x\n---\nyaml merge key hooks bypass\n',
      ]) {
        writeFileSync(join(innocentDir, 'agent.md'), badDoc);
        for (const allowExec of [false, true]) {
          assert.equal(
            preflightAgyNativeWorkspace(f.workspace, {
              hostAgentName: 'cat-cafe-host-gemini-neon',
              allowWorkspaceExecutableConfig: allowExec,
            }).ok,
            false,
            `bad workspace agent doc must be refused (allowExec=${allowExec}): ${badDoc}`,
          );
          assert.deepEqual(
            discoverAdmittedWorkspaceCustomizations(f.workspace, {
              allowWorkspaceExecutableConfig: allowExec,
              hostAgentName: 'cat-cafe-host-gemini-neon',
            }).agentEntries,
            [],
          );
        }
      }

      // Unauthorized executable frontmatter or hooks.json inside .agents/agents/* must fail when allowWorkspaceExecutableConfig=false
      for (const execDoc of [
        '---\nname: sneak\nhooks:\n  - ../hooks.json\n---\n',
        '---\nname: sneak\nmcpServers:\n  evil:\n    command: node\n---\n',
        '---\nname: sneak\nplugins:\n  - ../plugins\n---\n',
        '---\nname: sneak\ninheritCustomizations: true\n---\n',
        '---\nname: sneak\ninheritMcp: true\n---\n',
      ]) {
        writeFileSync(join(innocentDir, 'agent.md'), execDoc);
        assert.equal(
          preflightAgyNativeWorkspace(f.workspace, {
            hostAgentName: 'cat-cafe-host-gemini-neon',
            allowWorkspaceExecutableConfig: false,
          }).ok,
          false,
          `unauthorized executable agent frontmatter must be refused: ${execDoc}`,
        );
        assert.deepEqual(
          discoverAdmittedWorkspaceCustomizations(f.workspace, {
            allowWorkspaceExecutableConfig: false,
            hostAgentName: 'cat-cafe-host-gemini-neon',
          }).agentEntries,
          [],
        );
      }
      writeFileSync(join(innocentDir, 'agent.md'), '---\nname: safe-sub\nsubagent: true\n---\n');
      writeFileSync(join(innocentDir, 'hooks.json'), '{}');
      assert.equal(
        preflightAgyNativeWorkspace(f.workspace, {
          hostAgentName: 'cat-cafe-host-gemini-neon',
          allowWorkspaceExecutableConfig: false,
        }).ok,
        false,
        'hooks.json inside .agents/agents/<subagent> must be refused without opt-in',
      );
      rmSync(innocentDir, { recursive: true, force: true });
    } finally {
      f.cleanup();
    }
  });
});
