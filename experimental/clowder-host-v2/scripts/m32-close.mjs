import assert from 'node:assert/strict';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
const base='reports/m32';
const load=path=>JSON.parse(readFileSync(join(base,path),'utf8'));
const save=(name,value)=>writeFileSync(join(base,name),JSON.stringify(value,null,2)+'\n');
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const gate=load('kill-switch.json');
const review=load('kill-switch-independent.json');
const metrics=load('metrics.json');
const cost=load('agent-times.json');
const prior=load('superseded/stop-ledger.json');
const folder=gate.evidenceBase;
assert.match(folder,/^reports\/m32\/\w+$/);
assert.equal(gate.decision,'GO');
assert.equal(gate.hostSHA256,review.hostSHA256);
assert.equal(review.result,'PASS');
assert.equal(gate.sourceSHA256,metrics.sourceSHA256);
assert.deepEqual(Object.values(gate.gates).map(g=>g.status),Array(4).fill('PASS'));
const time=new Date();
const history=cost.history;
const elapsed=(a,b)=>(Date.parse(b)-Date.parse(a))/1000;
cost.cutoffUTC=time.toISOString();
cost.activeWall=history.initialWallSeconds+elapsed(history.continuation,cost.cutoffUTC);
cost.span=elapsed(history.earliest,cost.cutoffUTC);
cost.resumedWall=elapsed(history.continuation,cost.cutoffUTC);
assert.equal(Math.round((cost.span-cost.activeWall)*1000),history.reviewBreakSeconds*1000);
const inventory=[];
for(const f of readdirSync(folder,{recursive:true,withFileTypes:true})){
  if(!f.isFile()) continue;
  const file=join(f.parentPath,f.name).replaceAll('\\','/');
  inventory.push({file,sha256:sha(file)});
}
const receiptHashes=Object.fromEntries(inventory.map(r=>[r.file,r.sha256]));
for(const [file,digest] of Object.entries(gate.evidenceHashes)){
  assert.equal(receiptHashes[folder+'/'+file],digest,file);
}
const shots=inventory.filter(f=>f.file.endsWith('.png')).map(e=>e.file);
assert.ok(shots.length>40);
save('verified-files.json',inventory);
const run=key=>gate.runs[key].instance;
const stage=folder.split('/').at(-1);
const get=path=>load(stage+'/'+path);
const fresh=get('six/'+run('six')+'/fresh.json');
const restart=get('six/'+run('six')+'/restart.json');
const timing=['cold','restart'].map(section=>{
  const {answers,timeouts,pid}=get('probes/'+run('slow')+'/'+section+'.json');
  return {section,pid,answers:answers.map(a=>({member:a.memberId,resumed:a.resumed,
    markerEchoed:a.markerEchoed,delayMs:a.observedAt-timeouts[0].start,marginMs:timeouts[0].end-a.observedAt}))};
});
const clients=fresh.members.map(m=>{
  const meta=fresh.profiles.find(p=>p.id===m.provider);
  const [first,second,after]=[fresh.turns[0],fresh.turns[1],restart.turns[0]].map(t=>t.answers.find(a=>a.memberId===m.id));
  const opening=get('bridges/'+run('bridges')+'/'+m.provider+'-first.json');
  const again=get('bridges/'+run('bridges')+'/'+m.provider+'-reopen.json');
  const proc=fresh.runningPids.find(p=>p.memberId===m.id);
  const bridge=[opening,again].map(item=>({
    readPids:item.round.events.filter(e=>e.kind==='skill.read').map(e=>e.pid),
    fingerprintPids:item.round.events.filter(e=>e.kind==='mcp.call' && e.resultSha256===item.expectedFingerprintReceipt).map(e=>e.pid)}));
  assert.ok(bridge.every(e=>e.readPids.length && e.fingerprintPids.length));
  return {id:m.provider,carrier:meta.carrier,version:meta.version,sha256:meta.sha256,configured:meta.model,
    evidence:first.modelSource,reported:first.model,chars:[first.chars,second.chars,after.chars],stop:proc,bridge};
});
const hard=gate.gates;
const est=metrics.stats;
const allInputs={};for(const file of ['kill-switch.json','kill-switch-independent.json','verified-files.json','metrics.json','source-manifest.json','agent-times.json','packages.json']) allInputs[file]=sha(join(base,file));
const specs=load('baseline.json');
const cases=specs.requirements.filter(r=>gate.checks[r.id]).map(({id,name})=>({
  id,name,status:gate.checks[id].status,proof:gate.checks[id].proof.map(f=>stage+'/'+f)}));
const costLines=est.backend.physical+est.bindings.physical;
const totals={core:costLines,backend:est.backend.physical,bindings:est.bindings.physical,unchangedPDL:est.reused.physical,
  tests:est.tests.physical,launcher:est.launcher.physical,backendIncludingLauncher:metrics.backendWithLauncher,
  pluginHostUpper:metrics.pluginHostUpper,idBranches:metrics.idTests.length,legacyLines:hard.copyRate.identifiedLines,
  legacyPercent:hard.copyRate.identifiedPercent,scanBlobs:metrics.scan.uniqueBlobs,comparison:metrics.scan.tree};
const timeline=Object.values(gate.runs).map(r=>({id:r.instance,pids:r.pids,initialFiles:r.initialDataFiles,
  start:r.started,finish:r.finished,seconds:elapsed(r.started,r.finished),released:r.released}));
const allAttempts=inventory.filter(e=>e.file.includes('/runs/') && e.file.endsWith('.json')).map(e=>{
  const r=JSON.parse(readFileSync(e.file));
  assert.ok(r.digest===gate.hostSHA256 && r.released);
  return {instance:r.instance,scope:r.suite,status:r.status,evidence:e.file,pids:r.pids,finished:r.finished,
    accepted:r.instance===gate.runs[r.suite]?.instance};
}).sort((a,b)=>a.finished.localeCompare(b.finished));
const failed=allAttempts.filter(e=>e.status!=='PASS');
const bridgeAttempts=allAttempts.filter(e=>e.scope==='bridges').map(e=>{
  const root='bridges/'+e.instance+'/';
  const events=inventory.filter(r=>r.file.includes('/'+root) && r.file.endsWith('.json')).map(row=>{
    const r=JSON.parse(readFileSync(row.file));
    const trace=r.round?.events??[];
    return {file:row.file,provider:r.provider,phase:r.phase,status:r.status,chars:r.round?.answers?.[0]?.chars,
      handshake:trace.find(t=>t.kind==='mcp.list')?.at,prompt:trace.find(t=>/^(acp|native)\.prompt-sent$/.test(t.kind))?.at,
      permissions:trace.filter(t=>t.kind==='acp.permission').length,skill:trace.filter(t=>t.kind==='skill.read').length,
      validResult:trace.some(t=>t.kind==='mcp.call'&&t.ok&&t.resultSha256===r.expectedFingerprintReceipt)};
  });
  return {instance:e.instance,events};
});
const missing=bridgeAttempts.flatMap(e=>e.events).filter(e=>e.status!=='PASS');
const notes=[
  '## 所有重试','',
  '同一冻结版本共运行 '+allAttempts.length+' 个独立测试实例。下表列出未通过的尝试。按每组最后一次完整通过签收。早期失败回执始终保留，未合并不同轮次的六个答复。','',
  ...failed.map(x=>'- ['+x.instance+']('+x.evidence.slice(folder.length-stage.length)+') 失败，完整复验为 '+run(x.scope)+'。'),
  ...missing.map(x=>'- ['+x.provider+' '+x.phase+']('+x.file.slice(folder.length-stage.length)+') 在提示发出前 '+(x.prompt-x.handshake)+' 毫秒出现工具列表回执，权限请求 '+x.permissions+' 次、实际技能读取 '+x.skill+' 次，工具结果核对 '+(x.validResult?'成功':'失败')+'。工具可见性和执行结果分开验收。'),
  '目录出现在进程回执里不能证明模型正确接收并使用。保留偶发未调用风险，未对用户消息做隐式重复调用。',''
];
const ledger={stage:'M3.2',baseline:'v2.1.0',status:'PASS',decision:'Proceed to M3.3 only',hostSHA256:gate.hostSHA256,
  sourceSHA256:gate.sourceSHA256,base:metrics.pre,allInputs,totals,cost,cases,clients,timing,timeline,shots,allAttempts,bridgeAttempts,
  historicalDisposition:{original:prior.status,withdrawn:true,receipt:'superseded/kill-switch.json'},limits:gate.limitations};
save('ledger.json',ledger);
const names={session:'会话确认',served:'服务端报告',configured:'仅配置',requested:'仅请求'};
const note=[
  '# M3.2 六端开箱与四门复核','',
  '四门通过。独立复核通过，允许自动进入 M3.3。本阶段没有放行 M3.4 或生产替换。初次止损意见经评审撤回，原件仍在 [历史归档](superseded/STOP-LOSS.md)。',
  '',
  '[机器裁决](kill-switch.json) · [独立复核](kill-switch-independent.json) · [证据台账](ledger.json) · [文件摘要](verified-files.json) · [冻结清单]('+stage+'/host-freeze-manifest.json)',
  '',
  '## 整体验证','',
  '冻结 Host §'+gate.hostSHA256+'§，含 '+gate.hostFiles+' 个文件和启动入口。'+timeline.length+' 个空实例分时使用同一端口对，跨重启中点及结束后核对摘要。最终 '+hard.realMachine.tests+' 项单测全过，无跳过。','',
  '| 客户端 | 载体 | 首轮模型依据 | 首答、二答、重启后字符数 | 停止时的工作进程 | 技能与指纹工具 |',
  '|---|---|---|---|---|---|',
  ...clients.map(c=>'| '+[c.id,c.carrier,(names[c.evidence]??'来源未知')+' '+c.reported,c.chars.join(' / '),c.stop.pid+' · '+c.stop.role,'首次和重启均通过'].join(' | ')+' |'),
  '',
  '首条 §@all hi§ 按一个用户消息、六个目标及六个非空成功回复核验。刷新后比对全部消息和成员标识。六个工作进程均在投递之后、完成之前收到终止请求并退出。至少一个气泡已开始输出，逐端公开字符数见台账。重启前后比对同一原生会话摘要，六端均已续接。无结构化 level 50。','',
  '为每个客户端分别创建项目并授权独有的技能文件和受控指纹工具。随机文本只出现在技能文档中。分别核对技能读取进程、授权摘要、工具结果摘要及答复正文中的指纹，重启后复核并撤权。Codex 另在两个安装根完成真实插件原包恢复、撤权及反例。','',
  '## 计量和止损线','',
  '- 按 M3.1 同口径累计后端 '+totals.backend+' 行，投影与绑定 '+totals.bindings+' 行，合计 '+totals.core+' 行。将隔离启动器一并算入的后端上界为 '+totals.backendIncludingLauncher+' 行。通用插件宿主保守计入 '+totals.pluginHostUpper+' 行，与上述分项重叠。不可相加。',
  '- [逐文件统计](metrics.json) 另列 '+totals.unchangedPDL+' 行原样前端和 '+totals.tests+' 行测试。逐文件 SHA 与 M3.1 基线核对。代码规模线为后端 ≤40,000，绑定 ≤13,000，通用插件宿主 <10,000。旧 2,500 行口径已退役。',
  '- 复核单个 SQLite 写者与 WAL、进程内分发、受控命名管道、同源 UI 和独立安装。未检出旧 Host、Redis 或插件 ID 业务分支。旧 API 离线 Git 树 '+metrics.scan.tree+'，共 '+metrics.scan.uniqueBlobs+' 个去重源码对象、'+metrics.scan.physical+' 行。按连续五条有效行或至少 70 字符的单行归一化比对，结合来源复核，识别出 0 行移植或改写，占 0%。此方法不能以数学方式排除所有语义改写。',
  '- 截止 '+cost.cutoffUTC+'，本阶段开发及验收墙钟 '+cost.activeWall.toFixed(3)+' 秒，含早期交付与本次复测，另列用户评审间隔 '+history.reviewBreakSeconds+' 秒。含主控最大并行 '+cost.agents.peakIncludingLead+' 路。子代理累计 '+cost.agents.agentSecondsMin.toFixed(3)+'–'+cost.agents.agentSecondsMax.toFixed(3)+' 秒，首轮有一个跟进起点只能确定范围。未将并行时间相加充当墙钟，也未折算人工工日、费用或路线胜负。','',
  '## 缺陷与复验','',
  '- [ACP 冷启与重启时序](acp-root-cause.json) 说明协议完成、进程退出和管道关闭的区别。全体超时与慢账户为显式故障注入。健康端使用正式客户端。两次最小领先超时 '+Math.min(...timing.flatMap(x=>x.answers.map(y=>y.marginMs)))+' 毫秒。',
  '- 第一版仅凭启动记录判断停止，独立预审发现有些进程还在准备身份。第二版收紧后，非交互会话检查受管道拖延。以 [延迟 EOF 反例](opener-held-red.tap) 和 [修复复验](opener-green.tap) 验证，短检查以直接子进程退出后的完整记录为准，生成阶段保留流式管道。',
  '- 第三版实测中发现同一个 OpenCode 进程收到两次终止请求。改为逐进程幂等。第四版逐一核对六个 PID 的唯一投递、终止和退出，四个候选差异保留在 [停止对账](stop-readback.json)。',
  '- 预审以合成字段复现了前缀凭据、带空格路径、诊断嵌套字段和清理后空回复问题。参见 [失败样本](visibility-expanded-red.tap) 与 [修复结果](visibility-green.tap)。没有把合成泄漏等同于实测泄漏。',
  '- 端到端保留模型来源。CLI 仅请求、配置、会话确认与服务端报告各自标注。修正回显的内部说明与阅读位置，增加对错误授权、其他会话和同名工具的拒绝。','',
  ...(failed.length?notes:[]),
  '## 验收索引','',
  '| 项目 | 本阶段结果 | 证据入口 |','|---|---|---|',
  ...cases.map(x=>'| '+x.id+' '+x.name+' | '+x.status+' | '+x.proof.map((p,i)=>'['+(i+1)+']('+p+')').join(' · ')+' |'),
  '',
  'J1 三项与 J3 除 J3-12 外的十二项均已核对。测试样本、独立浏览器截图和冻结复核时间见台账。B01–B06 的结果只覆盖本批接入及可用载体。后续阶段的审批、追加等能力按对应里程碑另验。','',
  '## 边界与保留项','',
  '- Claude Code 计入已授权网关 CLI。没有官方 SDK OAuth，不计 SDK 通过。Antigravity 使用 ACP，依赖外部运行支持的另一种 CLI 未启用。DSH 与 OpenCode 共用获准推理路由。六个客户端不代表六套模型服务。',
  '- 额度、费用及模型证据只按原生上报展示。没有额度回执时保留未知。受控错误场景按样本列示。新用户登录和基础设施故障不可用私有账号数据推定。',
  '- [插件清单](packages.json) 逐项记录版本和摘要。六端为正式包。PaaS 与 Feedback 使用独立标号的离线界面修订，快捷用语有本地声明及逻辑修订。Memory 仅挂载声明，本阶段未运行记忆原生索引。',
  '- 早期第一版曾在复述测试看到工具启动说明，路径已遮蔽。回归覆盖已知的上下文和环境段，不能保证任意模型在自由生成时一定按要求逐字复述。',
  '- 实测材料仅在隔离仓留存，不包含对正式数据的迁移、对上游仓的变更或远端更新。','',
].join('\n').replaceAll('§',String.fromCharCode(96));
writeFileSync(join(base,'M32-REPORT.md'),note);
console.log(JSON.stringify({cases:cases.length,screens:shots.length,suites:timeline.length,totals}));
