import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { spawnCli } from '../dist/utils/cli-spawn.js';

test(
  'real AGY single background command ends without PostToolUse and stays unconfirmed, not failed',
  {
    timeout: 60000,
    skip: !resolveCliCommand('agy'),
  },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-background-wire-')));
    let server;
    t.after(async () => {
      server?.closeAllConnections?.();
      if (server?.listening) await new Promise((done) => server.close(done));
      rmSync(root, { recursive: true, force: true });
    });
    const workspace = join(root, 'work');
    mkdirSync(workspace);
    let launched = false;
    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      let parts = [{ text: 'BACKGROUND-LAUNCHED' }];
      if (body.tools && !launched) {
        launched = true;
        parts = [
          {
            functionCall: {
              name: 'run_command',
              args: {
                CommandLine: 'sleep 3',
                WaitMsBeforeAsync: 500,
                IsDaemon: true,
                toolSummary: 'Start an isolated short-lived background command',
              },
            },
          },
        ];
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
          usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 5, totalTokenCount: 30 },
        })}\n\n`,
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const service = new AgyNativeAgentService({
      catId: 'gemini-carbon',
      command: resolveCliCommand('agy'),
      l0CompilerFn: async () => '# Identity\nBackground receipt wire fixture.',
      profile: {
        enabled: true,
        carrier: 'native',
        autoApprove: true,
        model: 'gemini-4-carbon-high',
        profileId: 'gemini-carbon',
        homeRoot: join(root, 'profiles'),
        trustedWorkspaces: [workspace],
      },
    });
    const events = [];
    for await (const event of service.invoke('Launch the background command, then reply immediately.', {
      workingDirectory: workspace,
      spawnCliOverride: async function* (launch) {
        const settings = launch.args[launch.args.indexOf('--settings') + 1];
        const original = readFileSync(settings, 'utf8');
        writeFileSync(settings, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }));
        try {
          yield* spawnCli({
            ...launch,
            timeoutMs: 30000,
            env: {
              ...launch.env,
              AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
              GEMINI_API_KEY: 'fake-wire-key',
              GOOGLE_GEMINI_BASE_URL: baseUrl,
              HTTP_PROXY: 'http://127.0.0.1:9',
              HTTPS_PROXY: 'http://127.0.0.1:9',
              ALL_PROXY: 'http://127.0.0.1:9',
              NO_PROXY: '127.0.0.1,localhost',
            },
          });
        } finally {
          writeFileSync(settings, original);
        }
      },
    }))
      events.push(event);
    const binding = events.find((event) => event.nativeSessionBinding)?.nativeSessionBinding;
    assert.ok(binding, JSON.stringify(events));
    const db = new DatabaseSync(join(binding.profileHome, '.gemini/config/.cat-cafe-command-ledger.sqlite'), {
      readOnly: true,
    });
    let approved;
    try {
      approved = db.prepare('SELECT command_json, task_id FROM approved_commands').all();
    } finally {
      db.close();
    }
    assert.equal(approved.length, 1, 'the only run_command never triggers a later hydration hook');
    assert.equal(approved[0].task_id, null, 'projection must not write back a transcript binding');
    const result = events.find((event) => event.type === 'tool_result');
    assert.equal(result?.toolResultStatus, 'unknown', JSON.stringify(events));
    assert.match(result.content, /background.*task/i);
    const diagnostic = events.at(-1)?.metadata?.diagnostics?.agyNative;
    assert.equal(diagnostic.toolResultsConfirmed, false);
    assert.equal(diagnostic.backgroundCommands.length, 1);
    assert.equal(
      events.some((event) => event.semanticEvent?.message?.includes('Native tool results unconfirmed')),
      false,
    );
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
      JSON.stringify(events),
    );
  },
);
