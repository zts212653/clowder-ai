/**
 * The ACP adapter declares an ACP member's effort tiers from the launch the Host will really use:
 * MiniMax Code's own ACP server on a model whose config declares tiers. Every other client running
 * the same models — and every look-alike launch — declares nothing, and the Host never invents a
 * default. (Client-id knowledge lives here, in the adapter; the shared table stays provider-neutral.)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getCliEffortOptionsForProvider } from '@cat-cafe/shared';
import { declaredAcpEffortOptions } from '../../dist/domains/cats/services/agents/providers/acp/declared-effort-options.js';

const TIERS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MCODE_MODELS = ['minimax/MiniMax-M4', 'MiniMax-M3.1-Flash', 'minimax/MiniMax-M4#thinking', 'minimax-m4'];
const MCODE_LAUNCH = {
  command: 'node',
  startupArgs: ['/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', 'acp'],
};

test('declares the five mcode tiers for a launch that runs MiniMax Code itself', () => {
  for (const [label, launch] of [
    ['the packaged cli.js under node', MCODE_LAUNCH],
    ['the mcode binary', { command: 'mcode', startupArgs: ['acp'] }],
    ['the Windows launcher', { command: 'mcode.cmd', startupArgs: ['acp'] }],
    ['the Windows launcher spelled in uppercase', { command: 'MCODE.CMD', startupArgs: ['acp'] }],
    ['the mcode binary by absolute path', { command: '/opt/homebrew/bin/mcode', startupArgs: ['acp'] }],
    [
      'the packaged cli.js executed directly',
      { command: '/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', startupArgs: ['acp'] },
    ],
    [
      'the packaged cli.js after a path-taking node option value',
      {
        command: 'node',
        startupArgs: ['--require', './preload.js', '/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', 'acp'],
      },
    ],
    [
      'the packaged cli.js under a Windows node',
      {
        command: 'C:\\Program Files\\nodejs\\node.exe',
        startupArgs: ['C:\\nvm\\v24\\node_modules\\@minimax-ai\\code\\cli.js', 'acp'],
      },
    ],
    ['a launch with malformed extra arguments', { command: 'mcode', startupArgs: [null, 'acp'] }],
  ]) {
    for (const model of MCODE_MODELS) {
      assert.deepEqual(declaredAcpEffortOptions(launch, model), TIERS, label);
    }
  }
});

test('declares nothing for another client running the same models', () => {
  for (const launch of [
    { command: 'traecli', startupArgs: ['acp', 'serve'] },
    { command: 'codebuddy', startupArgs: ['--acp', '--model', 'minimax-m4'] },
    { command: 'grok', startupArgs: ['agent', '--model', 'minimax-m4', 'stdio'] },
    { command: 'codebuddy', startupArgs: ['--workspace', '/tmp/@minimax-ai/code-notes', 'acp'] },
    { command: 'traecli', startupArgs: ['--workspace', '/tmp/mcode', 'acp'] },
    { command: 'node', startupArgs: ['/tmp/@minimax-ai/code-notes/cli.js', 'acp'] },
    {
      command: 'node',
      startupArgs: ['/tmp/other-acp.js', '--config', '/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', 'acp'],
    },
  ]) {
    for (const model of MCODE_MODELS) {
      assert.equal(declaredAcpEffortOptions(launch, model), null, JSON.stringify(launch));
    }
  }
});

test('declares nothing without the ACP subcommand, without a launch, or for a model that declares none', () => {
  for (const launch of [
    { ...MCODE_LAUNCH, startupArgs: MCODE_LAUNCH.startupArgs.slice(0, 1) },
    { command: '/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', startupArgs: ['serve'] },
    { command: 'mcode', startupArgs: ['serve'] },
    {
      command: 'node',
      startupArgs: ['--require', '/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', 'other.js', 'acp'],
    },
  ]) {
    for (const model of MCODE_MODELS) {
      assert.equal(declaredAcpEffortOptions(launch, model), null, JSON.stringify(launch));
    }
  }
  for (const model of [
    'custom_provider:zhipu-ai-coding-plan/glm-5.4',
    'custom_provider:provider-bf746e/qwen4-max',
    'minimax/MiniMax-M3#none-thinking',
    'minimax/MiniMax-M3.1',
  ]) {
    assert.equal(declaredAcpEffortOptions(MCODE_LAUNCH, model), null, model);
  }
  assert.equal(declaredAcpEffortOptions(undefined, 'minimax/MiniMax-M4'), null);
});

test('the shared capability query lets the declaration win and falls back to the provider table', () => {
  assert.deepEqual(getCliEffortOptionsForProvider('acp', 'minimax/MiniMax-M4', TIERS), TIERS);
  assert.equal(getCliEffortOptionsForProvider('acp', 'minimax/MiniMax-M4'), null);
});
