import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../dist/config/account-resolver.js';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { writeCredential } from '../dist/config/credentials.js';
import { freezeExecutionAccountBinding } from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import {
  kimiAdapter as ref,
  resolveRuntimeMemberSessionRef,
} from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const executable = process.env.CLOWDER_KIMI_TEST_EXECUTABLE;

const readTool = 'mcp__clowder-workspace__read_workspace_file';

// Follow the actual provider-visible declarations before issuing either tool call.
function workspaceCall(body, step) {
  const names = (body.tools ?? []).map((tool) => tool.function.name);
  if (
    step === 1 &&
    names.includes('select_tools') &&
    body.messages.some((msg) => JSON.stringify(msg.content)?.includes(readTool))
  )
    return { name: 'select_tools', arguments: JSON.stringify({ names: [readTool] }) };
  if (
    step === 2 &&
    (names.includes(readTool) ||
      body.messages.some((msg) => {
        const declaration = JSON.stringify(msg);
        return (
          msg.role === 'system' &&
          declaration.includes(readTool) &&
          declaration.includes('Path in the current workspace')
        );
      }))
  )
    return { name: readTool, arguments: JSON.stringify({ path: 'workspace-marker.txt' }) };
}

test(
  'the bundled Kimi print Worker reads its bound workspace and resumes through the scoped Host grant',
  {
    skip: !executable && 'set CLOWDER_KIMI_TEST_EXECUTABLE for an isolated native CLI run',
    timeout: 90_000,
  },
  async (t) => {
    assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1', 'run through scripts/with-test-home.mjs');
    assert.ok(isAbsolute(executable), 'select an absolute path to the isolated test CLI');
    const cli = await realpath(executable);
    const { runtime, registry, projectRoot: root } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
    for (const [key, value] of [
      ['PATH', dirname(cli) + delimiter + process.env.PATH],
      ['KIMI_CODE_HOME', join(root, 'isolated-native-home')],
      ['CAT_CAFE_GLOBAL_CONFIG_ROOT', root],
      ['CAT_CAFE_CONFIG_ROOT', root],
      ['CAT_CAFE_DATA_DIR', join(root, 'isolated-data')],
    ]) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }

    invalidateCliCommand('kimi');
    t.after(() => invalidateCliCommand('kimi'));
    assert.equal(await realpath(resolveCliCommand('kimi')), cli);

    const requests = [];
    const markerText = randomUUID();
    const key = 'isolated-kimi-fixture-key';
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) {
        response.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
      requests.push({ body, selectedKey: request.headers.authorization === 'Bearer ' + key });
      const step = requests.length;
      const call = workspaceCall(body, step);
      const reply = 'isolated-kimi-reply-' + step;
      const chunk = { id: reply, object: 'chat.completion.chunk', created: 1, model: body.model };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const fields of [
        {
          delta: call
            ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + step, type: 'function', function: call }] }
            : { role: 'assistant', content: reply },
          finish_reason: null,
        },
        { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' },
      ]) {
        response.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, ...fields }] }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(
      () =>
        new Promise((done) => {
          server.closeAllConnections();
          server.close(done);
        }),
    );
    const accountRef = 'isolated-kimi-gateway';
    writeCatalogAccount(root, accountRef, {
      clientId: 'kimi',
      authType: 'api_key',
      baseUrl: 'http://127.0.0.1:' + server.address().port,
    });
    writeCredential(accountRef, { apiKey: key }, root);
    const profile = resolveByAccountRef(root, accountRef);
    assert.equal(profile?.apiKey === key, true);

    const workspace = join(root, 'workspace');
    const marker = join(root, 'workspace-mcp-started');
    await mkdir(join(workspace, '.kimi-code'), { recursive: true });
    await writeFile(join(workspace, 'workspace-marker.txt'), markerText);
    await writeFile(
      join(workspace, '.kimi-code', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          fixture: {
            transport: 'stdio',
            command: process.execPath,
            args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "started")', marker],
          },
        },
      }),
    );
    const { admission } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
    const inventory = await runtime.inventoryStore.snapshot();
    const installed = inventory.packages.find((record) => record.pluginId === ref.pluginId);
    assert.equal(installed?.provenance?.kind, 'catalog');
    assert.equal(installed?.provenance?.catalogId, ref.pluginId);
    assert.equal(installed?.provenance?.packageName, '@clowder-ai/agent-kimi');
    assert.equal(installed?.packageDigest, admission.instance.packageDigest);
    assert.equal(registry.has(ref), true);
    assert.deepEqual(resolveRuntimeMemberSessionRef({ clientId: 'kimi', carrier: 'cli' }), ref);

    const member = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
    const model = 'isolated-kimi-model';
    const identity = 'KIMI_HOST_ROLE_FIXTURE';
    const catConfig = {
      id: 'fixture',
      name: 'Kimi fixture',
      displayName: 'Kimi fixture',
      roleDescription: identity,
      personality: '',
      avatar: '/fixture.png',
      color: { primary: '#123456', secondary: '#abcdef' },
      mentionPatterns: ['@fixture'],
      clientId: 'kimi',
      carrier: 'cli',
      configurationSource: 'native_tool',
      accountRef,
      agentProvider: 'plugin:official.agent-kimi/kimi',
      defaultModel: model,
      mcpSupport: false,
    };
    catRegistry.register('fixture', catConfig);
    const binding = freezeExecutionAccountBinding({
      catId: 'fixture',
      catConfig,
      workspace: { workingDirectory: workspace, usesDefaultWorkspace: false },
    });
    assert.equal(binding.executionAccount?.accountRef, accountRef);
    assert.equal(binding.projectRoot, root);
    const prepared = [];
    const options = {
      hostSessionId: 'isolated-kimi-host-session',
      workingDirectory: workspace,
      systemPrompt: identity,
      executionAccountProjectRoot: root,
      executionAccount: binding.executionAccount,
      executionPreferences: binding.executionPreferences,
      signal: t.signal,
      async beforeProviderLaunch(request) {
        assert.equal(JSON.stringify(request).includes(key), false);
        assert.equal(requests.length, prepared.length === 0 ? 0 : 3);
        prepared.push(request.message.body);
        return { requestGenerationId: 'record-' + prepared.length, generationOrdinal: 1, sessionId: 'fixture' };
      },
    };
    const firstText = 'KIMI_HOST_FIRST_FIXTURE';
    const first = await Array.fromAsync(member.invoke(firstText, { ...options, invocationId: 'first' }));
    assert.equal(first.at(-1)?.errorCode, undefined, first.find(({ type }) => type === 'error')?.error);
    assert.equal(first.find(({ type }) => type === 'text')?.content, 'isolated-kimi-reply-3');
    assert.ok(
      requests[2].body.messages.some(
        (msg) =>
          msg.role === 'tool' &&
          typeof msg.content === 'string' &&
          msg.content.replace(/^Wall time: \d+(?:\.\d+)? seconds\r?\n/, '') === markerText,
      ),
    );
    const sessionId = first.at(-1)?.metadata?.sessionId;
    assert.match(sessionId, /^(?:session_)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    await member.releaseAll('reopen');
    const resumedOptions = { ...options, sessionId, requireExactResume: true };
    const secondText = 'KIMI_HOST_SECOND_FIXTURE';
    const resumed = await Array.fromAsync(member.invoke(secondText, { ...resumedOptions, invocationId: 'resume' }));
    assert.equal(resumed.at(-1)?.errorCode, undefined, resumed.find(({ type }) => type === 'error')?.error);
    assert.equal(resumed.find(({ type }) => type === 'text')?.content, 'isolated-kimi-reply-4');
    assert.equal(resumed.at(-1)?.metadata?.sessionId, sessionId);

    assert.deepEqual(prepared, [firstText, secondText]);
    assert.equal(requests.length, 4);
    for (const { body, selectedKey } of requests) {
      assert.equal(selectedKey, true);
      assert.equal(body.model, model);
      assert.match(JSON.stringify(body.messages.filter(({ role }) => role === 'system')), /KIMI_HOST_ROLE_FIXTURE/);
      assert.doesNotMatch(
        JSON.stringify(body.messages.filter(({ role }) => role === 'user')),
        /KIMI_HOST_ROLE_FIXTURE/,
      );
      const names = (body.tools ?? []).map((tool) => tool.function.name);
      assert.ok(names.includes('select_tools'));
      assert.ok(names.every((name) => name === 'select_tools' || name === readTool));
    }
    assert.match(JSON.stringify(requests[3].body.messages), /KIMI_HOST_FIRST_FIXTURE/);
    assert.match(JSON.stringify(requests[3].body.messages), /isolated-kimi-reply-3/);
    assert.equal(existsSync(marker), false);
    const otherWorkspace = join(root, 'other-workspace');
    await mkdir(otherWorkspace);
    const wrongWorkspace = await Array.fromAsync(
      member.invoke('Do not move the bound workspace', {
        ...resumedOptions,
        invocationId: 'changed-workspace',
        workingDirectory: otherWorkspace,
      }),
    );
    assert.ok(wrongWorkspace.at(-1)?.errorCode);
    assert.ok(
      (
        await Array.fromAsync(
          member.invoke('Do not resume with a changed role', {
            ...resumedOptions,
            invocationId: 'changed-role',
            systemPrompt: 'KIMI_CHANGED_ROLE_FIXTURE',
          }),
        )
      ).at(-1)?.errorCode,
    );
    await member.releaseAll('credential-rotation');
    writeCredential(accountRef, { apiKey: 'isolated-kimi-rotated-key' }, root);
    assert.ok(
      (
        await Array.fromAsync(
          member.invoke('Do not use a changed credential', {
            ...resumedOptions,
            invocationId: 'changed-credential',
          }),
        )
      ).at(-1)?.errorCode,
    );
    assert.equal(requests.length, 4);
    await member.releaseAll('done');
    t.diagnostic(
      'Workspace read and ordinary same-ID resume reached the isolated gateway. Role and credential changes did not.',
    );
  },
);
