import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadCatConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { freezeExecutionAccountBinding } from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { openRegisteredNativeMemberRuntime } from './helpers/registered-native-member.mjs';

const [label, carrier, l0Path, outputDirectory] = process.argv.slice(2);
if (
  !['before', 'after'].includes(label) ||
  !['exec_json', 'app_server'].includes(carrier) ||
  !l0Path ||
  !outputDirectory
) {
  throw new Error(
    'Usage: node f293-codex-token-probe.mjs before|after exec_json|app_server frozen-l0.md output-directory',
  );
}
const prompt = '这是启动 token 对照实验。不要调用任何工具，也不要读取文件。只回复：喵。';
const l0 = readFileSync(l0Path, 'utf8');
const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), 120_000);
const catId = 'codex61-sol';
const selected = toAllCatConfigs(loadCatConfig())[catId];
assert.equal(selected?.clientId, 'openai', 'Configured Codex probe member required');
const config = {
  ...selected,
  carrier: carrier === 'exec_json' ? 'cli' : 'app_server',
  agentProvider:
    carrier === 'exec_json' ? 'plugin:official.agent-codex/codex' : 'plugin:official.agent-codex/codex-app-server',
  defaultModel: 'gpt-6.1-sol',
};
const workspace = process.cwd();
const account = freezeExecutionAccountBinding({
  catId,
  catConfig: config,
  workspace: { workingDirectory: workspace, workingProjectRoot: workspace, usesDefaultWorkspace: true },
});
mkdirSync(outputDirectory, { recursive: true });
let registered;
const result = {
  label,
  carrier,
  catId: 'codex61-sol',
  model: 'gpt-6.1-sol',
  prompt,
  cwd: process.cwd(),
  l0Sha256: createHash('sha256').update(l0).digest('hex'),
  usage: null,
  sessionId: null,
  response: '',
  errors: [],
};
try {
  registered = await openRegisteredNativeMemberRuntime({
    projectRoot: resolve(outputDirectory),
    configRoot: process.env.CAT_CAFE_CONFIG_ROOT ?? workspace,
    configs: { [catId]: config },
    signal: controller.signal,
    resolveInstructions: async () => l0,
  });
  const service = await registered.tryGetService(catId);
  assert.ok(service, 'Bundled Codex role is unavailable');
  for await (const event of service.invoke(prompt, {
    workingDirectory: workspace,
    executionAccount: account.executionAccount,
    codexAccountLaunch: account.codexAccountLaunch,
    signal: controller.signal,
    callbackEnv: { CODEX_AUTH_MODE: 'oauth' },
  })) {
    if (event.metadata?.usage) result.usage = event.metadata.usage;
    if (event.type === 'session_init') result.sessionId = event.sessionId;
    if (event.type === 'text') result.response += event.content;
    if (event.type === 'error') result.errors.push(event.error);
  }
} finally {
  clearTimeout(timeout);
  await registered?.close();
}
writeFileSync(resolve(outputDirectory, `${label}-${carrier}.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result));
if (!result.usage?.inputTokens || result.errors.length) process.exitCode = 1;
