const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const Module = require('node:module');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-redis-history-'));
const candidate = process.argv[2];
const profile = path.join(root, 'existing-profile');
const legacy = path.join(root, 'original-shared-redis');
fs.mkdirSync(path.join(profile, 'data', 'redis'), {recursive:true});
fs.mkdirSync(legacy);
const witness = path.join(legacy, 'synthetic-old-conversation');
fs.writeFileSync(witness, 'previously used session fixture');
const hash = () => crypto.createHash('sha256').update(fs.readFileSync(witness)).digest('hex');
const before = hash();
function loadManager(revision) {
  let source = execFileSync('git', ['show', revision+':desktop/service-manager.js'], {cwd:candidate,encoding:'utf8'});
  const declaration = 'const USER_DATA_DIR = resolveUserDataDir();';
  assert.equal(source.split(declaration).length, 2);
  // Inject only a synthetic selected ordinary profile. The startup/Redis/recovery methods are unchanged.
  source = source.replace(declaration, 'const USER_DATA_DIR = '+JSON.stringify(profile)+';');
  const filename = path.join(candidate,'desktop','service-manager.js');
  const instance = new Module(filename, module);
  instance.filename = filename; instance.paths = Module._nodeModulePaths(path.dirname(filename));
  instance._compile(source, filename);
  return instance.exports;
}
const baseline = '63f6641a30847963fcecb016f04fd3e1b6c4a535';
const sourceHead = 'dde402c07a1f705e44e9c363f46fcc9344b01241';
assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:candidate,encoding:'utf8'}).trim(),sourceHead,'checkout must be the exact source candidate');
const server = net.createServer(socket => socket.on('data', chunk => {
  const input = chunk.toString();
  if(input==='PING\r\n') socket.write('+PONG\r\n');
  else if(input==='CONFIG GET dir\r\n') socket.write('*2\r\n$3\r\ndir\r\n$'+Buffer.byteLength(legacy)+'\r\n'+legacy+'\r\n');
  else socket.end('-ERR unexpected fixture request\r\n');
}));
(async () => {
 try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previousPort = server.address().port;
  assert.notEqual(previousPort, 6399);
  const options={frontendPort:43171,apiPort:43172,redisPort:previousPort};
  const Old=loadManager(baseline), Current=loadManager(sourceHead);
  const old=new Old(candidate,options);
  let previousSpawn=false;old._startProcess=()=>{previousSpawn=true;};
  await old._startRedis(profile);assert.equal(previousSpawn,false);
  const current=new Current(candidate,options);
  let failure;try {await current._startRedis(profile);}catch(error){failure=error;}
  assert.equal(failure?.code,'DESKTOP_PORT_CONFLICT');
  const {createNativeStartupRecovery}=require(path.join(candidate,'desktop/startup-state'));
  const {withRecoveryPorts}=require(path.join(candidate,'desktop/startup-port-recovery'));
  let args, prompts=0;
  const recovery=createNativeStartupRecovery({runtime:options,userDataRoot:profile,app:{relaunch:x=>{args=x.args;},exit(){}},dialog:{showMessageBox(){prompts++;throw Error('Unexpected prompt');}},shell:{}});
  assert.equal(await recovery.showFailure(failure.message,failure,true),'relaunch');
  assert.equal(prompts,0);
  const moved=withRecoveryPorts(options,args);
  let launched;
  const next=new Current(candidate,{...moved,recoveredPorts:true});
  next._commandExists=async()=>true;
  next._startProcess=(name,command,arguments_)=>{launched={name,command,arguments:arguments_};next.procs.redis={pid:12345};};
  next._waitForPortWithFallback=async()=>true;
  const actualProbe=next._probeRedisListener;
  next._probeRedisListener=async(...arguments_)=>launched&&arguments_[0]===moved.redisPort?'owned':actualProbe(...arguments_);
  await next._startRedis(profile);
  const selectedDirectory=launched.arguments[launched.arguments.indexOf('--dir')+1];
  assert.equal(selectedDirectory,path.join(profile,'data','redis'));
  assert.notEqual(selectedDirectory,legacy);
  assert.deepEqual(fs.readdirSync(selectedDirectory),[]);
  assert.equal(hash(),before);
  console.log(JSON.stringify({baseline,sourceHead,ordinaryUnmarked:true,baselineReusedExistingRedis:!previousSpawn,candidateConflict:failure.code,automaticPromptCount:prompts,oldPort:previousPort,newPort:moved.redisPort,originalRedisDirectory:legacy,replacementRedisDirectory:selectedDirectory,replacementDirectoryEmpty:true,originalWitnessPreserved:true,boundary:'Production Redis selection/probe/recovery methods with a synthetic ordinary profile and RESP listener; replacement child spawn/readiness stubbed; no real database or Redis process, no6399 connection.'}));
 }finally{await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});

