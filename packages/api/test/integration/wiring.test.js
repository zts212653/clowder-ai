import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyOAuthFile, prepareAgyAccount } from '../../dist/config/agy-account.js';
import { writeCatalogAccount } from '../../dist/config/catalog-accounts.js';
import { stripTrailingCatSignatures } from '../../dist/domains/cats/services/agents/routing/cat-signature-strip.js';
import { prepareWiring } from './registered-fixture-cli.js';

test('registered Claude callbacks require the private credential and close when the exact session turn ends', async (t) => {
  const f = await prepareWiring(t, ['opus']);
  const release = join(f.root, 'release');
  const receipt = await f.register('opus', [
    "const { setTimeout: delay } = require('node:timers/promises');",
    'const callbackFile = process.env.CAT_CAFE_CREDENTIAL_FILE;',
    'const auth = JSON.parse(await fs.readFile(callbackFile, "utf8"));',
    'assert.equal(process.env.CAT_CAFE_INVOCATION_ID, auth.invocationId);',
    'assert.ok(auth.callbackToken);',
    'assert.equal(JSON.stringify([args, process.env]).includes(auth.callbackToken), false);',
    'const configPath = arg("--mcp-config");',
    'const config = JSON.parse(await fs.readFile(configPath, "utf8"));',
    'assert.ok(config.mcpServers["cat-cafe-collab"]);',
    'assert.equal(process.env.CAT_CAFE_API_URL, origin);',
    'const headers = { "x-invocation-id":auth.invocationId, "x-callback-token":auth.callbackToken };',
    'const get = await fetch(origin + "/api/callbacks/pending-mentions", { headers });',
    'const post = await fetch(origin + "/api/callbacks/post-message", {',
    '  method:"POST", headers:{ ...headers, "content-type":"application/json" },',
    '  body:JSON.stringify({ content:"Native CLI callback fixture" }),',
    '});',
    'const sessionId = arg("--resume") ?? arg("--session-id");',
    'const current = { invocationId:auth.invocationId, sessionId, resume:arg("--resume"), callbackFile, configPath,',
    '  get:get.status, mentions:(await get.json()).mentions, post:post.status, postBody:await post.json() };',
    'await fs.writeFile(receipt + ".tmp", JSON.stringify(current));',
    'await fs.rename(receipt + ".tmp", receipt);',
    'const timeout = AbortSignal.timeout(20000);',
    `while (!(await fs.access(${JSON.stringify(release)}).then(() => true, () => false))) {`,
    '  await delay(20, undefined, { signal:timeout });',
    '}',
    'send({ type:"system", subtype:"init", session_id:sessionId });',
    'send({ type:"assistant", message:{ id:"fixture-message", content:[{ type:"text", text:"Native CLI reply" }] } });',
    'send({ type:"result", subtype:"success", result:"Native CLI reply" });',
  ]);
  const prompt = '@opus please check this';
  const messages = f.route(prompt);
  let first;
  let headers;
  try {
    first = await Promise.race([
      receipt(AbortSignal.any([t.signal, AbortSignal.timeout(30000)])),
      messages.then(() => {
        throw new Error('route completed before callback');
      }),
    ]);
    assert.equal(first.get, 200);
    assert.ok(first.mentions.some(({ message }) => message.includes(prompt)));
    assert.equal(first.post, 200, JSON.stringify(first.postBody));
    const { invocationId, callbackToken } = JSON.parse(await readFile(first.callbackFile, 'utf8'));
    assert.equal(invocationId, first.invocationId);
    headers = {
      'x-invocation-id': invocationId,
      'x-callback-token': callbackToken,
      'content-type': 'application/json',
    };
    const stored = f.messageStore.getRecent(10);
    assert.ok(stored.some((message) => !message.catId && message.content === prompt));
    assert.ok(stored.some((message) => message.catId === 'opus' && message.content === 'Native CLI callback fixture'));
    assert.ok(f.broadcasts.some((message) => message.content === 'Native CLI callback fixture'));
    const denied = await fetch(`${f.origin}/api/callbacks/post-message`, {
      method: 'POST',
      headers: { ...headers, 'x-callback-token': 'wrong-fixture-token' },
      body: JSON.stringify({ content: 'Invalid token must not be published' }),
    });
    assert.equal(denied.status, 401);
    await denied.arrayBuffer();
    assert.deepEqual(f.messageStore.getRecent(10), stored);
  } finally {
    await writeFile(release, '');
    await messages;
  }
  assert.ok(
    f.messageStore.getRecent(10).some((message) => message.catId === 'opus' && message.content === 'Native CLI reply'),
  );
  assert.equal((await f.registry.verify(headers['x-invocation-id'], headers['x-callback-token'])).record.catId, 'opus');
  await assert.rejects(readFile(first.callbackFile), { code: 'ENOENT' });
  await assert.rejects(readFile(first.configPath), { code: 'ENOENT' });

  const stored = f.messageStore.getRecent(10);
  const broadcastCount = f.broadcasts.length;
  const late = await fetch(`${f.origin}/api/callbacks/post-message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content: 'Late callback must not be published' }),
  });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).code, 'RICH_BLOCK_INVOCATION_COMPLETE');
  assert.deepEqual(f.messageStore.getRecent(10), stored);
  assert.equal(f.broadcasts.length, broadcastCount);

  const next = '@opus please check the next item';
  await f.route(next);
  const resumed = await receipt();
  assert.notEqual(resumed.invocationId, first.invocationId);
  assert.equal(resumed.resume, first.sessionId);
  assert.equal(resumed.sessionId, first.sessionId);
  assert.equal(resumed.post, 200);
  assert.ok(resumed.mentions.some(({ message }) => message.includes(next)));
  await assert.rejects(readFile(resumed.callbackFile), { code: 'ENOENT' });
});

test('registered Claude and Codex carry independent CLI credentials and preserve serial output on Codex stdin', async (t) => {
  const f = await prepareWiring(t, ['opus', 'codex'], { mcpTransport: 'stdio' });
  const firstBody = 'Claude fixture output, source a711';
  const secondBody = 'Codex fixture output';
  const first = await f.register('opus', [
    'const auth = JSON.parse(await fs.readFile(process.env.CAT_CAFE_CREDENTIAL_FILE, "utf8"));',
    'assert.equal(process.env.CAT_CAFE_INVOCATION_ID, auth.invocationId);',
    'assert.equal(process.env.CAT_CAFE_CALLBACK_TOKEN, undefined);',
    'await fs.writeFile(receipt, JSON.stringify({ invocationId: auth.invocationId, credentialFile: process.env.CAT_CAFE_CREDENTIAL_FILE }));',
    `const text = ${JSON.stringify(firstBody)};`,
    'send({ type:"system", subtype:"init", session_id:arg("--session-id") });',
    'send({ type:"assistant", message:{ id:"claude-fixture", content:[{ type:"text", text }] } });',
    'send({ type:"result", subtype:"success", result:text });',
  ]);
  const second = await f.register(
    'codex',
    [
      'assert.deepEqual(args.slice(-2), ["--", "-"]);',
      'const { codexConfigObjectFromArgs } = await import(codexConfigParser);',
      'const config = codexConfigObjectFromArgs(args);',
      'const collab = config.mcp_servers?.["cat-cafe-collab"];',
      'assert.ok(collab?.enabled, "Codex native MCP must receive the managed server");',
      'assert.ok(collab.args[0].endsWith("exec-mcp.mjs"), "Codex native MCP must use the private descriptor");',
      'assert.equal(collab.env, undefined);',
      'const descriptorPath = collab.args[1];',
      'const descriptor = JSON.parse(await fs.readFile(descriptorPath, "utf8"));',
      'const credentialFile = descriptor.env?.CAT_CAFE_CREDENTIAL_FILE;',
      'assert.ok(credentialFile, "Codex native MCP must receive only the credential file path");',
      'const auth = JSON.parse(await fs.readFile(credentialFile, "utf8"));',
      'assert.equal(process.env.CAT_CAFE_CALLBACK_TOKEN, undefined);',
      'assert.equal(JSON.stringify([args, process.env, descriptor]).includes(auth.callbackToken), false);',
      'const input = Buffer.concat(await Array.fromAsync(process.stdin)).toString("utf8");',
      `assert.equal(JSON.stringify(args).includes(${JSON.stringify(firstBody)}), false);`,
      'const response = await fetch(origin + "/api/callbacks/pending-mentions", {',
      '  headers: { "x-invocation-id": auth.invocationId, "x-callback-token": auth.callbackToken },',
      '});',
      'await response.arrayBuffer();',
      'await fs.writeFile(receipt, JSON.stringify({ invocationId: auth.invocationId, credentialFile, descriptorPath, input, authorized: response.status }));',
      'send({ type:"thread.started", thread_id:"11111111-1111-4111-8111-111111111111" });',
      'send({ type:"turn.started", turn_id:"fixture-codex-turn" });',
      `send({ type:"item.completed", item:{ type:"agent_message", id:"codex-fixture", phase:"final_answer", text:${JSON.stringify(secondBody)} } });`,
      'send({ type:"turn.completed", turn_id:"fixture-codex-turn", usage:{ input_tokens:1, output_tokens:1 } });',
    ],
    { defaultModel: 'gpt-6.1-sol' },
  );

  const messages = await f.route('#execute @opus @codex run the ordered fixture');
  const [claude, codex] = await Promise.all([first(), second()]);
  assert.ok(claude.invocationId);
  assert.ok(codex.invocationId);
  assert.notEqual(claude.invocationId, codex.invocationId);
  assert.equal(codex.authorized, 200);
  assert.ok(codex.input.includes(firstBody));
  assert.ok(codex.input.includes('run the ordered fixture'));
  assert.ok(messages.some((msg) => msg.catId === 'codex' && msg.type === 'text' && msg.content === secondBody));
  assert.deepEqual(
    messages.filter(({ type }) => type === 'done').map(({ catId, isFinal }) => [catId, isFinal]),
    [
      ['opus', false],
      ['codex', true],
    ],
  );
  const stored = f.messageStore.getRecent(10);
  assert.ok(stored.some((msg) => msg.catId === 'opus' && msg.content === firstBody));
  assert.ok(stored.some((msg) => msg.catId === 'codex' && stripTrailingCatSignatures(msg.content) === secondBody));
  await assert.rejects(readFile(claude.credentialFile), { code: 'ENOENT' });
  await assert.rejects(readFile(codex.credentialFile), { code: 'ENOENT' });
  await assert.rejects(readFile(codex.descriptorPath), { code: 'ENOENT' });
});

test('registered AGY receives private shared-HTTP authority and retires its native run configuration', async (t) => {
  const f = await prepareWiring(t, ['gemini']);
  const accountRef = 'agy-11111111-1111-4111-8111-111111111111';
  const agy = prepareAgyAccount(f.root, accountRef);
  await writeFile(
    agyOAuthFile(agy.credentialHome),
    JSON.stringify({
      auth_method: 'consumer',
      id_token_email: 'fixture@example.invalid',
      token: { access_token: 'synthetic', refresh_token: 'synthetic-first', expiry: '2099-01-01T00:00:00Z' },
    }),
    { mode: 0o600 },
  );
  writeCatalogAccount(f.root, accountRef, { clientId: 'google', authType: 'oauth', displayName: 'Fixture AGY', agy });

  const model = 'gemini-4-argon-high';
  const receipt = await f.register(
    'gemini',
    [
      'if (args.includes("--version")) { console.log("AGY 1.0.0"); return; }',
      'assert.ok(args.includes("--sandbox"));',
      'const geminiDir = args.find((item) => item.startsWith("--gemini_dir="));',
      'assert.ok(geminiDir, "AGY native process must use a turn-specific config directory");',
      'const configPath = join(geminiDir.slice("--gemini_dir=".length), "config", "mcp_config.json");',
      'const config = JSON.parse(await fs.readFile(configPath, "utf8"));',
      'const collab = config.mcpServers["cat-cafe-collab"];',
      'assert.equal(collab.command, undefined);',
      'assert.equal(new URL(collab.serverUrl).origin, origin);',
      'assert.equal(new URL(collab.serverUrl).searchParams.get("family"), "collab");',
      'const headers = collab.headers;',
      'assert.ok(headers["x-invocation-id"]);',
      'assert.equal(Object.hasOwn(process.env, "CAT_CAFE_INVOCATION_ID"), false);',
      'assert.ok(headers["x-callback-token"]);',
      'assert.equal(Object.hasOwn(process.env, "CAT_CAFE_CALLBACK_TOKEN"), false);',
      'assert.equal(JSON.stringify([args, process.env]).includes(headers["x-callback-token"]), false);',
      'const response = await fetch(origin + "/api/callbacks/pending-mentions", { headers });',
      'await response.arrayBuffer();',
      'const denied = await fetch(origin + "/api/callbacks/pending-mentions", {',
      '  headers:{ ...headers, "x-callback-token":"wrong-fixture-token" },',
      '});',
      'await denied.arrayBuffer();',
      'await fs.writeFile(receipt, JSON.stringify({ invocationId:headers["x-invocation-id"], configPath,',
      '  authorized:response.status, denied:denied.status }));',
      'const session = "fixture-agy-mcp-session";',
      'send({ event:"init", conversation_id:session, init:{ agent:arg("--agent"), cwd:process.cwd(), permission_mode:"request-review", model:arg("--model") } });',
      'await Array.fromAsync(process.stdin);',
      'send({ event:"result", result:{ conversation_id:session, status:"SUCCESS", response:"AGY fixture output" } });',
    ],
    {
      clientId: 'google',
      defaultModel: model,
      configurationSource: 'managed_account',
      accountRef,
      agyProfile: { enabled: true, carrier: 'native', model, trustedWorkspaces: [f.workspace] },
    },
  );

  await f.route('@gemini check the private transport');
  const launch = await receipt();
  assert.ok(launch.invocationId);
  assert.equal(launch.authorized, 200);
  assert.equal(launch.denied, 401);
  assert.ok(f.messageStore.getRecent(10).some((msg) => msg.catId === 'gemini' && msg.content === 'AGY fixture output'));
  await assert.rejects(readFile(launch.configPath), { code: 'ENOENT' });
});
