import { parse, stringify } from '../.vendor-plugins-src/node_modules/smol-toml/dist/index.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import assert from 'node:assert/strict';

const {CODEX_HOME:codex,KIMI_CODE_HOME:kimi,SPIKE_MODEL:model,SPIKE_CLIENT_ROOT:base}=process.env;
assert.ok(resolve(base).startsWith(resolve('.tmp')+sep+'clients-'));
assert.equal(codex,join(base,'.codex'));
assert.equal(kimi,join(base,'.kimi-code'));
for(const folder of [codex,join(kimi,'credentials'),join(base,'Roaming'),join(base,'Local')])mkdirSync(folder,{recursive:true});
const supplied=path=>{
  const config=join(path,'config.toml');
  assert.ok(existsSync(config),'Set up an isolated test client profile first');
  return parse(readFileSync(config,'utf8'));
};
const native=supplied(codex);
const config={
  model:native.model,model_reasoning_effort:'low',cli_auth_credentials_store:'file',
  sandbox_mode:'read-only',approval_policy:'never',web_search:'disabled',check_for_update_on_startup:false,
  features:{shell_tool:false,hooks:false,plugins:false,apps:false}
};
writeFileSync(join(codex,'config.toml'),stringify(config));
const source=supplied(kimi);
const route=source.models[model];
const provider=source.providers[route.provider];
const url=new URL(provider.base_url);
assert.equal(url.protocol,'https:');
assert.equal(url.hostname,process.env.SPIKE_ACP_HOST,'Set SPIKE_ACP_HOST to the approved provider hostname');
const settings={builtin_product_skills:false,merge_all_available_skills:false,auto_session_title:false,telemetry:false,tools:{enabled:['select_tools','mcp__clowder__*']},mcp:{default_deferred:false},default_model:model,models:{[model]:route},providers:{[route.provider]:provider}};
if(provider.oauth)assert.ok(existsSync(join(kimi,'credentials','kimi-code.json')),'Sign in to the isolated test profile first');
writeFileSync(join(kimi,'config.toml'),stringify(settings));
console.log('Isolated test profiles ready');
