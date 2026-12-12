import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acpLaunchConstructionSource } from '../dist/domains/cats/services/agents/providers/acp/configuration/acp-construction-source.js';
import { probeRuntimeCatalog } from '../dist/routes/runtime-catalog-probe.js';

test('runtime catalog keeps the native default while selecting a member model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-catalog-default-'));
  try {
    const native = [
      {
        id: 'model',
        category: 'model',
        currentValue: '["gateway","text-model"]',
        options: [
          { value: '["gateway","text-model"]', name: 'text-model' },
          { value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' },
        ],
      },
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'high', name: 'high' },
          { value: 'low', name: 'low' },
        ],
      },
    ];
    const script = [
      "const readline=require('node:readline');",
      'const input=readline.createInterface({input:process.stdin});',
      `const native=${JSON.stringify(native)};`,
      "const send=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));",
      "input.on('line',(line)=>{const m=JSON.parse(line);",
      "if(m.method==='initialize') send(m.id,{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:false}}});",
      "else if(m.method==='session/new') send(m.id,{sessionId:'s1',configOptions:native});",
      "else if(m.method==='session/set_config_option'){const updated=native.map((o)=>o.id===m.params.configId?{...o,currentValue:m.params.value}:o);send(m.id,{configOptions:updated});}",
      '});',
    ].join('\n');
    const target = '["deepseek-official","deepseek-flash"]';
    const result = await probeRuntimeCatalog({
      kind: 'acp',
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      model: target,
    });
    assert.equal(result.defaultModel, '["gateway","text-model"]');
    assert.equal(result.selectedModel, target);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ordinary ACP launch preserves raw profile args and distinguishes a changed profile', () => {
  const config = { command: 'dsh', startupArgs: ['--profile', 'acp'], transport: 'stdio' };
  assert.deepEqual(acpLaunchConstructionSource({ ...config, mcpWhitelist: ['tools'] }), config);
  assert.notDeepEqual(
    acpLaunchConstructionSource({ ...config, startupArgs: ['--profile', 'other'] }),
    acpLaunchConstructionSource(config),
  );
});
