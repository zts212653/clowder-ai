import { webPort as configuredPort } from '../src/port.mjs';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, stringify } from 'smol-toml';
import { parse as parseYaml, stringify as yaml } from 'yaml';
import { parseEnv } from 'node:util';
import assert from 'node:assert/strict';

const [instance,distribution='.',flavor='full']=process.argv.slice(2);
const root=realpathSync('.');
const tmp=join(root,'.tmp');
const data=join(root,'local-data',instance);
const bundle=realpathSync(distribution);
assert.match(instance,/^m3[23]-[a-zA-Z0-9_-]+$/);
assert.ok(bundle===root || bundle.startsWith(root+sep));
assert.equal(realpathSync(process.env.TEMP),tmp);
assert.equal(root,realpathSync(process.env.SPIKE_ROOT));
const user=join(tmp,'native-input');
const dsh=join(user,'.dsh');
const clientRoot=join(tmp,'profiles-'+instance);
const entries={};
const profiles={};
const read=file=>readFileSync(file,'utf8');
const json=file=>JSON.parse(read(file));
const write=(file,body)=>writeFileSync(file,body,{mode:0o600});
const dir=path=>{
  mkdirSync(path,{recursive:true});
  assert.equal(realpathSync(path),path);
  return path;
};
const prepare=(command,carrier,exe,account='native')=>{
  const home=dir(join(clientRoot,command,account));
  const env={APPDATA:dir(join(home,'Roaming')),LOCALAPPDATA:dir(join(home,'Local')),
    XDG_DATA_HOME:dir(join(home,'.local/share')),XDG_CONFIG_HOME:dir(join(home,'.config')),
    XDG_STATE_HOME:dir(join(home,'.local/state')),XDG_CACHE_HOME:dir(join(home,'.cache'))};
  if(exe?.[0] && existsSync(exe[0])) entries[command]=exe;
  profiles[command]??={};
  return profiles[command][account]={home,carrier,env,label:account};
};
const copyAuth=(name,home)=>{
  const from=join(user,name);
  const to=join(home,name);
  dir(dirname(to));
  if(!existsSync(to) && existsSync(from)) copyFileSync(from,to);
  return existsSync(to);
};
function gateway(raw) {
  const u=new URL(raw);
  assert.ok(u.protocol==='http:' && u.hostname==='127.0.0.1' && u.port && !u.search && !u.hash && !u.username && !u.password,
    'Gateway does not match the approved local endpoint');
}
function prepareNative() {
  // Only use explicitly prepared test profiles. Do not fall back to the system profile.
  assert.equal(realpathSync(user),user);
  const binary=process.env.SPIKE_CODEX_EXE;
  for(const account of ['native',...(['carriers','workflow'].includes(flavor)?['server']:[])]){
    const codex=prepare('codex',account==='server'?'app_server':'cli',[binary],account);
    codex.env.CODEX_HOME=codex.env.CODEX_SQLITE_HOME=dir(join(codex.home,'.codex'));
    const settings=parse(read(join(user,'.codex/config.toml')));
    codex.model=settings.model;
    codex.effort='low';
    const linked=copyAuth('.codex/auth.json',codex.home);
    const auth=account==='server' && linked ? json(join(codex.env.CODEX_HOME,'auth.json')) : null;
    const workspace=auth?.auth_mode==='chatgpt' && auth.tokens?.account_id;
    const binding=workspace ? {model_provider:'openai',forced_login_method:'chatgpt',
      forced_chatgpt_workspace_id:workspace,mcp_servers:{}} : {};
    if(account==='server' && !workspace) codex.requireSelection=true;
    write(join(codex.env.CODEX_HOME,'config.toml'),stringify({...binding,model:codex.model,model_reasoning_effort:codex.effort,
      cli_auth_credentials_store:'file',sandbox_mode:'read-only',approval_policy:'never',web_search:'disabled',
      check_for_update_on_startup:false,features:{shell_tool:false,hooks:false,plugins:false,apps:false}}));
  }
  const claude=prepare('claude','cli',[process.env.SPIKE_CLAUDE_EXE]);
  claude.env.CLAUDE_CONFIG_DIR=dir(join(claude.home,'.claude'));
  const current=json(join(user,'.claude/settings.json'));
  gateway(current.env.ANTHROPIC_BASE_URL);
  process.env.ANTHROPIC_API_KEY=current.env.ANTHROPIC_AUTH_TOKEN||current.env.ANTHROPIC_API_KEY||'';
  process.env.ANTHROPIC_BASE_URL=current.env.ANTHROPIC_BASE_URL;
  Object.assign(claude,{accountMode:'api_key',credentialEnv:['ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL'],
    model:current.model,label:'Gateway CLI'});
  const agy=prepare('agy','acp',[process.env.SPIKE_AGY_EXE,'acp']);
  const conf='.gemini/antigravity-cli/settings.json';
  const settings=json(join(user,conf));
  dir(dirname(join(agy.home,conf)));
  write(join(agy.home,conf),JSON.stringify({model:settings.model}));
  for(const file of ['installation_id','antigravity-cli/installation_id','jetski-standalone-oauth-token'])
    copyAuth('.gemini/'+file,agy.home);
  agy.model=process.env.SPIKE_AGY_MODEL || settings.model;
  agy.effort='high';
  const repo=realpathSync(process.env.SPIKE_DSH_REPO);
  const loader=join(repo,'node_modules/tsx/dist/cli.mjs');
  const harness=prepare('dsh','acp',[process.execPath,loader,'--tsconfig',join(repo,'tsconfig.base.json'),join(repo,'apps/cli/src/bin.ts'),'--profile','acp']);
  const home=harness.env.DSH_HOME=dir(join(harness.home,'隔离环境','.dsh'));
  const profile=dir(join(home,'profiles/acp'));
  const source=parseYaml(read(join(dsh,'profiles/acp/cordis.patch.yml')));
  const selection=source.find(x=>x.id==='agent-default-model');
  const {provider,model}=selection.config;
  const route=source.find(x=>x.id==='llm-pi-ai').config.providers[provider];
  gateway(route.baseURL);
  assert.match(route.apiKeyEnv,/^[A-Z][A-Z0-9_]*$/);
  assert.equal(route.apiKeyEnv,process.env.SPIKE_DSH_KEY_NAME);
  const key=parseEnv(read(join(dsh,'.env')))[route.apiKeyEnv];
  assert.ok(key && !/[\r\n]/.test(key),'Missing DSH gateway config');
  write(join(home,'.env'),route.apiKeyEnv+'='+key+'\n');
  const config={providers:{[provider]:route}};
  write(join(home,'settings.yaml'),yaml({'llm-pi-ai':config}));
  write(join(profile,'cordis.patch.yml'),yaml([{id:'llm-pi-ai',config},selection]));
  harness.model=JSON.stringify([provider,model]);
  const alternate=flavor==='alternate';
  const kimi=prepare('kimi',alternate?'cli':'acp',[process.env.SPIKE_KIMI_EXE,...(alternate?[]:['acp'])]);
  const kh=kimi.env.KIMI_CODE_HOME=kimi.env.KIMI_HOME=dir(join(kimi.home,'.kimi-code'));
  const original=parse(read(join(user,'.kimi-code/config.toml')));
  const chosen=process.env.SPIKE_KIMI_MODEL||original.default_model;
  const routeModel=original.models[chosen];
  const kit=original.providers[routeModel.provider];
  const url=new URL(kit.base_url);
  assert.ok(url.protocol==='https:' && url.hostname===process.env.SPIKE_ACP_HOST);
  if(kit.oauth) copyAuth('.kimi-code/credentials/kimi-code.json',kimi.home);
  write(join(kh,'config.toml'),stringify({builtin_product_skills:false,merge_all_available_skills:false,
    auto_session_title:false,telemetry:false,tools:{enabled:alternate?['select_tools']:['select_tools','mcp__clowder__*']},
    mcp:{default_deferred:false},default_model:chosen,models:{[chosen]:routeModel},providers:{[routeModel.provider]:kit}}));
  kimi.model=chosen;
  const open=prepare('opencode',alternate?'cli':'acp',[process.env.SPIKE_OPENCODE_EXE]);
  const op=dir(join(open.env.XDG_CONFIG_HOME,'opencode'));
  const openId=process.env.SPIKE_OPENCODE_MODEL;
  assert.ok(route.models.some(m=>m.id===openId) && route.api==='openai-completions');
  assert.ok(process.env.CLOWDER_OPENCODE_API_KEY,'Supply an isolated OpenCode credential');
  gateway(process.env.CLOWDER_OPENCODE_ENDPOINT);
  assert.equal(process.env.CLOWDER_OPENCODE_ENDPOINT,route.baseURL);
  Object.assign(open,{accountMode:'api_key',credentialEnv:['CLOWDER_OPENCODE_API_KEY','CLOWDER_OPENCODE_ENDPOINT'],
    model:provider+'/'+openId,label:'OpenCode Go · Gateway'});
  write(join(op,'opencode.json'),JSON.stringify({autoupdate:false,share:'disabled',model:open.model,small_model:open.model,
    permission:{'*':'deny','clowder_*':'allow'},provider:{[provider]:{npm:'@ai-sdk/openai-compatible',
      models:{[openId]:{name:openId}},options:{apiKey:'{env:CLOWDER_OPENCODE_API_KEY}',baseURL:'{env:CLOWDER_OPENCODE_ENDPOINT}'}}}}));
  if(flavor==='setup') open.requireSelection=true;
}
const mock=[process.execPath,join(root,'test/mock-slow-stdio.mjs')];
if(flavor==='timeout'){
  for(const name of ['codex','claude','agy','dsh','kimi','opencode']){
    const account=prepare(name,['codex','claude'].includes(name)?'cli':'acp',mock);
    if(name==='dsh') account.env.DSH_HOME=dir(join(account.home,'.dsh'));
  }
} else if(!['none','panels','empty'].includes(flavor)) prepareNative();
if(flavor==='slow'){
  const native=entries.agy;
  prepare('agy','acp',mock,'slow');
  entries.agy={native,slow:mock};
}
process.env.SPIKE_PROBE_MS=flavor==='slow'?'120000':flavor==='timeout'?'3500':'55000';
const base=dir(join(clientRoot,'host'));
for(const name of Object.keys(process.env)){
  if(/^(CODEX_|GITHUB_|OPENAI_|GH_|DSH_|KIMI_|CLAUDE_|AGY_|OPENCODE_)/.test(name)) delete process.env[name];
}
Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,
  SPIKE_WEB_PORT:String(configuredPort()),SPIKE_DATA:data,SPIKE_PROFILES_JSON:JSON.stringify(profiles),SPIKE_EXEC_JSON:JSON.stringify(entries),
  SPIKE_MCP_CATALOG:join(bundle,'scripts','m32-mcp')});
delete process.env.SPIKE_CATALOG;
if(flavor!=='none') process.env.SPIKE_CATALOG=join(root,'packages-local',
  ['full','carriers','alternate'].includes(flavor)?'m32':'m32-'+flavor);
const preflight={pid:process.pid,instance,at:new Date().toISOString(),flavor,dataExists:existsSync(data),
  native:Object.fromEntries(Object.entries(profiles).map(([name,accounts])=>[name,{executable:!!entries[name],
    accounts:Object.values(accounts).map(({carrier,label,model,effort})=>({carrier,label,model,effort}))}]))};
console.log(JSON.stringify(preflight));
await import(pathToFileURL(join(bundle,'src/host/index.mjs')).href);
