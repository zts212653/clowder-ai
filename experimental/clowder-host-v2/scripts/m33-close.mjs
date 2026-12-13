import assert from 'node:assert/strict';
import {readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {execFileSync} from 'node:child_process';
import {sha} from './m33-evidence.mjs';

const base='reports/m33';
const bytes=path=>readFileSync(join(base,path));
const read=path=>JSON.parse(bytes(path));
const json=(file,object)=>writeFileSync(join(base,file),JSON.stringify(object,null,2)+'\n');
const hash=path=>sha(bytes(path));
const input=read('closeout-input.json');
const {candidate,qa,blind,qaFile,blindFile,issues}=input;
const reviewed=read(qaFile);
const user=bytes(blindFile).toString('utf8');
const primary=read(candidate+'/host-freeze-manifest.json');
const {productCommit,rebuildFile}=input;
assert.match(productCommit,/^[a-f0-9]{40}$/);
const git=(...args)=>execFileSync('git',['--no-optional-locks',...args],{encoding:'utf8'}).trim();
const replica=read(rebuildFile);
assert.equal(git('rev-parse',productCommit+'^{tree}'),replica.gitTree);
assert.equal(git('diff','--name-only',productCommit,'--','src','scripts','test','package.json','package-lock.json','README.md','.gitattributes','env.ps1'),'');
assert.ok(replica.status==='PASS'&&replica.freshCopy&&replica.sourceMismatches===0);
assert.equal(replica.bundleFiles,primary.fileCount);
assert.equal(replica.verified.before,primary.sha256);
assert.equal(replica.verified.after,primary.sha256);
assert.deepEqual(replica.verified.changed,[]);
const gate=read('../m32/kill-switch.json');
const old=read('../m32/ledger.json');
const independent=read('../m32/kill-switch-independent.json');
const budget=read('metrics.json');
const actual=read('source-manifest.json');
assert.equal(replica.sourceFiles,budget.details.length);
const b=read('baseline.json');
const release=read('shutdown.json');
assert.equal(independent.killSwitchSHA256,hash('../m32/kill-switch.json'));
assert.ok(gate.result==='PASS'&&independent.result==='PASS'&&gate.allowM33&&!gate.allowM34);
assert.match(process.env.V2_M32_REV || '',/^[a-f0-9]{40}$/);
assert.equal(b.commit,process.env.V2_M32_REV);
assert.ok(release.released&&release.listening.length===0&&release.remainingBrowserProfiles.length===0);
assert.equal(actual.sourceSHA256,budget.sourceSHA256);
for(const item of budget.details)assert.equal(sha(readFileSync(item.file)),item.sha256,item.file);
assert.equal(sha(readFileSync(primary.wrapper.path)),primary.wrapper.sha256);
for(const item of primary.files)assert.equal(sha(readFileSync(join(primary.bundle,item.path))),item.sha256,item.path);
const verification=key=>{
  const v=read(key+'/verification.json');
  assert.ok(v.status==='PASS'&&v.automatedOnly&&v.tests>=190&&v.screens.length>0);
  assert.equal(v.hostSHA256,primary.sha256);
  assert.equal(v.version,key);
  for(const [path,claimed] of Object.entries(v.hashes))assert.equal(hash(key+'/'+path),claimed,path);
  return v;
};
const main=verification(candidate);
const audit=verification(qa);
assert.equal(main.tests,audit.tests);
assert.deepEqual(Object.keys(main.checks).sort(),Object.keys(audit.checks).sort());
assert.deepEqual(main.controls,audit.controls);
assert.equal(new Set(audit.controls).size,36);
assert.equal(Object.keys(audit.runs).length,31);
assert.ok(audit.runs.followup && main.runs.followup);
assert.ok(Object.keys(main.runs).every(key=>main.runs[key]!==audit.runs[key]));
const signoff=read('blind-review-index.json');
assert.equal(signoff.summarySHA256,hash(blindFile));
assert.ok(user.includes(signoff.decision));
assert.equal(signoff.decision,'GO');
assert.ok(/(?:^|[^A-Za-z-])GO(?:$|[^A-Za-z-])/u.test(user),'Missing affirmative blind verdict');
const past=input.previousRounds.map(({version,qaFile,blindFile,blindIndex})=>{
  const before=read(qaFile);
  const visitor=read(blindIndex);
  const seal=read(version+'/host-freeze-manifest.json');
  assert.equal(before.hostSHA256,seal.sha256);
  assert.equal(visitor.summarySHA256,hash(blindFile));
  for(const shot of visitor.screens)assert.equal(hash(shot.path),shot.sha256);
  return {version,hostSHA256:seal.sha256,qaFile,blindFile,blindIndex,qa:before.status??before.verdict??before.result,
    blind:visitor.decision,blocking:visitor.blocking};
});
assert.ok(past.length>=1&&past.length<=2);
assert.equal(signoff.blocking,0);
assert.ok(signoff.screens.length>0&&signoff.screens.length<=35);
for(const file of signoff.screens)assert.equal(hash(file.path),file.sha256);
assert.equal(reviewed.status??reviewed.result??reviewed.verdict,'PASS');
assert.equal(reviewed.hostSHA256,primary.sha256);
assert.ok(!issues.some(e=>['P0','P1'].includes(e.priority)));
const totals={backend:budget.stats.backend.physical,projectionAndBindings:budget.stats.bindings.physical,
  kernelIncludingProjections:budget.kernel,reusedPDL:budget.stats.reused.physical,
  launch:budget.stats.launcher.physical,upperBackend:budget.backendWithLauncher,
  pluginHostUpper:budget.pluginHostUpper,tests:budget.stats.tests.physical,
  hardcodedIdBranches:budget.idTests.length,apiCandidates:budget.scan.candidates.length,
  apiCopiedOrAdapted:0,apiRate:0,reviewedBlobs:budget.scan.uniqueBlobs,reviewedLines:budget.scan.physical,
  scanAlgorithm:budget.scan.algorithm,legacyTree:budget.scan.tree,dbOpen:budget.dbOpen};
totals.core=totals.backend+totals.projectionAndBindings;
totals.deltaSinceM32=totals.core-old.totals.core;
assert.ok(totals.upperBackend<=40000&&totals.projectionAndBindings<=13000&&totals.pluginHostUpper<10000);
assert.ok(totals.apiCandidates+totals.hardcodedIdBranches===0&&totals.dbOpen.length===1&&totals.reusedPDL===59627);
const timed=read('agent-times.json');
const elapsed=(a,b)=>Math.round(Date.parse(b)-Date.parse(a))/1000;
const {continuation,earliest,reviewBreakSeconds}=timed.history;
timed.cutoffUTC=new Date().toISOString();
timed.span=elapsed(earliest,timed.cutoffUTC);
timed.activeWall=(timed.span*1000-reviewBreakSeconds*1000)/1000;
timed.resumed=elapsed(continuation,timed.cutoffUTC);
timed.m33Wall=elapsed(b.startedUTC,timed.cutoffUTC);
timed.m32ToCommit=(elapsed(earliest,b.startedUTC)*1000-reviewBreakSeconds*1000)/1000;
timed.m33Agents=timed.agents.spans.filter(j=>j.start>=b.startedUTC);
timed.m33AgentSeconds=timed.m33Agents.reduce((s,j)=>s+Math.round(j.seconds*1000),0)/1000;
const attrs={};
const getFiles=folder=>readdirSync(folder,{recursive:true,withFileTypes:true}).filter(d=>d.isFile())
  .map(d=>relative(base,join(d.parentPath,d.name)).replaceAll('\\','/')).sort();
const excluded=new Set(['ledger.json','verified-files.json','M33-REPORT.md']);
for(const f of getFiles(base))if(!excluded.has(f))attrs[f]=hash(f);
for(const f of ['kill-switch.json','kill-switch-independent.json','ledger.json','M32-REPORT.md'])attrs['../m32/'+f]=hash('../m32/'+f);
json('verified-files.json',attrs);
const takes=Object.keys(attrs).filter(f=>f.includes('/digest/')&&f.endsWith('.json')&&
  [candidate,qa,blind].includes(f.split('/')[0])).map(f=>read(f));
assert.ok(takes.length>=130&&takes.every(r=>r.before===primary.sha256&&r.after===primary.sha256&&r.status==='PASS'&&!r.changed.length));
const checks={};
const names=Object.fromEntries([...b.requirements,...old.cases].map(i=>[i.id,i.name]));
for(const id of Object.keys(audit.checks).sort()){
  const self=main.checks[id],probe=audit.checks[id];
  assert.equal(self.status,'PASS');
  assert.equal(probe.status,'PASS');
  const selfFiles=self.proof.map(n=>candidate+'/'+n),qaFiles=probe.proof.map(n=>qa+'/'+n);
  assert.ok([...selfFiles,...qaFiles].every(f=>attrs[f]));
  checks[id]={name:names[id]??id,self:self.status,selfFiles,independent:probe.status,qaFiles,observations:probe.measured};
}
const clients=v=>{
  const get=f=>read(v.version+'/'+f);
  const fresh=get('six/'+v.runs.six+'/fresh.json');
  const restart=get('six/'+v.runs.six+'/restart.json');
  const probes=['cold','restart'].map(phase=>{
    const p=get('probes/'+v.runs.slow+'/'+phase+'.json');
    return {phase,pid:p.pid,answers:p.answers.map(a=>({member:a.memberId,resumed:a.resumed,echo:a.markerEchoed,
      delayMs:a.observedAt-p.timeouts[0].start,marginMs:p.timeouts[0].end-a.observedAt}))};
  });
  const seats=fresh.members.map(m=>{
    const p=fresh.profiles.find(p=>p.id===m.provider);
    const replies=[fresh.turns[0],fresh.turns[1],restart.turns[0]].map(t=>t.answers.find(a=>a.memberId===m.id));
    const stop=fresh.runningPids.find(e=>e.memberId===m.id);
    const bridges=['first','reopen'].map(key=>{
      const bridge=get('bridges/'+v.runs.bridges+'/'+m.provider+'-'+key+'.json');
      const traces=bridge.round.events;
      const skill=traces.filter(e=>e.kind==='skill.read'&&e.name==='stamp-'+m.provider);
      const verified=traces.filter(e=>e.kind==='mcp.call'&&e.resultSha256===bridge.expectedFingerprintReceipt&&e.ok);
      assert.ok(skill.length&&verified.length);
      return {phase:key,skill:skill.map(e=>e.pid),mcp:verified.map(e=>e.pid)};
    });
    return {provider:m.provider,carrier:p.carrier,version:p.version,sha256:p.sha256,chars:replies.map(a=>a.chars),
      evidence:replies.map(r=>r.modelSource),stop,bridges};
  });
  return {seats,probes,firstPid:fresh.pid,nextPid:restart.pid,level50:fresh.level50+restart.level50};
};
const earlier=Object.keys(attrs).filter(p=>/^rc\d+\/runs\/[^/]+\.json$/.test(p)&&!p.startsWith(candidate+'/'))
  .map(file=>({file,...read(file)})).filter(e=>e.status!=='PASS')
  .map(({file,instance,suite,error,released})=>({file,instance,suite,error,released}));
const ledger={stage:'M3.3',baseline:b.source,previous:b.commit,productCommit,rebuildFile,earlier,cutoffUTC:timed.cutoffUTC,
  cost:timed,status:'PASS',nextStageAuthorized:false,remoteChanges:false,hostSHA256:primary.sha256,files:primary.fileCount,hashChecks:takes.length,
  sourceSHA256:budget.sourceSHA256,inventorySHA256:hash('verified-files.json'),totals,checks,negativeControls:audit.controls,
  self:{clients:clients(main),tests:main.tests,images:main.screens,earlier:main.prior,attempts:main.runs},
  qa:{clients:clients(audit),tests:audit.tests,images:audit.screens,earlier:audit.prior,attempts:audit.runs,receipt:qaFile},
  blind:signoff,previousIndependentRounds:past,issues,shutdown:release};
json('ledger.json',ledger);
const fmt=seconds=>Math.floor(seconds/3600)+' 小时 '+Math.floor(seconds%3600/60)+' 分 '+(seconds%60).toFixed(3)+' 秒';
const link=(text,url)=>'['+text+']('+url+')';
const ls=(files)=>files.map((v,i)=>link(String(i+1),v)).join(' · ');
const grouped=(rows)=>rows.map(({id,name})=>'| '+id+' '+name+' | '+checks[id].self+' | '+checks[id].independent+' | '+ls(checks[id].qaFiles)+' |');
const first=ledger.qa.clients;
const ed=checks.C19.observations;
const control=read(checks.C21.qaFiles[0]);
const clock=timed.agents;
const active=timed.activeWall;
const failures=[...main.prior.map(r=>[candidate,r]),...audit.prior.map(r=>[qa,r])].filter(([,r])=>r.status!=='PASS');
const table=Array.from({length:20},(_,i)=>'C'+String(i+9).padStart(2,'0')).concat(
  ['B01','B02','B03','B04','B05','B06','B10','R05','R06','R11']).map(id=>({id,name:names[id]}));
const shots=Object.fromEntries(['control','debate','followup','handoff','desk','history','queue'].map(suite=>{
  const part=audit.runs[suite];
  return [suite,audit.screens.filter(file=>file.includes('/'+part+'/')).map(f=>qa+'/'+f)];
}));
const lines=[
  '# Clowder V2 · M3.2 与 M3.3 验收台账','',
  '已完成本批隔离验证。M3.2 四门通过后进入 M3.3，最终独立 QA 通过，普通用户盲评 GO。停在 M3.3，M3.4 尚未启动。未向远端推送分支、创建 PR 或更新 Issue。','',
  link('M3.2 报告','../m32/M32-REPORT.md')+' · '+link('M3.2 四门','../m32/kill-switch.json')+' · '+link('独立闸门复核','../m32/kill-switch-independent.json')+' · '+link('本批台账','ledger.json')+' · '+link('证据摘要','verified-files.json')+' · '+link('停机回执','shutdown.json'),'',
  '六端结论仅针对获准的主载体。Claude Code 使用网关 CLI，官方 OAuth SDK 缺少可用身份，单列为未验证。J2 只验交接，J3 除 J3-12。','',
  '## 冻结版本与独立验收','',
  '- M3.2 本地提交 `'+b.commit+'`，冻结 SHA-256 `'+gate.hostSHA256+'`。此前误判的止损决定已撤回，原始记录仍可追溯。',
  '- M3.3 '+link('冻结清单',candidate+'/host-freeze-manifest.json')+'覆盖 '+primary.fileCount+' 个构建文件与启动脚本，SHA-256 `'+primary.sha256+'`。本批共核对 '+takes.length+' 次，变动文件 0。原生运行环境为 Node '+primary.runtime.node+'、ABI '+primary.runtime.modules+'、SQLite '+primary.runtime.sqlite+'。',
  '- M3.3 代码提交 `'+productCommit+'`。'+link('干净检出重建',rebuildFile)+'核对 '+replica.sourceFiles+' 个源文件、配置和测试。全新目录离线安装后重建，全部产物与启动脚本摘要逐字节相同。',
  '- '+link('开发复测',candidate+'/verification.json')+'与'+link('独立复测',qa+'/verification.json')+'使用不同数据根。各 '+main.tests+' 项单测、31 组浏览器和客户端场景，另跑 M3.1 三组回归。各自核对输入、进程、账本与最终回执。两轮核验器均拒绝了 '+audit.controls.length+' 组人为篡改的证据副本。'+link('独立 QA 裁决',qaFile)+'给出 PASS。',
  '- '+link('普通用户报告',blindFile)+'给出 GO，未报告 P0/P1。'+link('盲评截图索引','blind-review-index.json')+'共 '+signoff.screens.length+' 张，独立于研发与 QA 数据。','',
  '### 独立验收返修记录','',
  ...past.map(r=>'- '+r.version+' 的 '+link('QA',r.qaFile)+' 为 '+r.qa+'，'+link('普通用户评测',r.blindFile)+' 为 '+r.blind+'，阻断项 '+r.blocking+' 个。'+link('当轮截图索引',r.blindIndex)+' 与原始裁决完整保留。'),
  '- '+link('补问、汇总与私聊的实机复测',checks['C19-followup'].qaFiles[0])+'覆盖公开讨论时另发群聊、主持人读取两名成员的实际回答、私聊选择并移除引用、连续两次私下答复，以及空输入刷新保留目标。开发与独立 QA 各用一个全新项目。给出的总预算每轮随机生成。','',
  '## 实机结果','',
  '### 开箱与六端','',
  '同一条 `@all hi` 六端全部完成。F5 后身份、二轮原生绑定、停止后跨 Host 重启续接均已对账，Host PID 从 '+first.firstPid+' 变为 '+first.nextPid+'。两个阶段的 Host 结构化 level 50 计数为 0。表格为最终独立复测。','',
  '| 客户端 | 载体 | 首答 / 再答 / 重启续接字符数 | 实际停止 PID | 停止时可见字数 | Skill 与工具指纹 |',
  '|---|---|---|---|---|---|',
  ...first.seats.map(s=>'| '+s.provider+' | '+s.carrier+' | '+s.chars.join(' / ')+' | '+s.stop.pid+' | '+s.stop.publicChars+' | 两轮均核对 |'),'',
  '慢探测与全体超时为受控故障样本，健康客户端独立调用真实模型。冷启、重启两次健康端最少领先故障端超时 '+Math.min(...first.probes.flatMap(p=>p.answers.map(a=>a.marginMs)))+' 毫秒。'+link('Antigravity 时序复盘','../m32/acp-root-cause.json')+'记录了进程退出与遗留管道关闭分离的修复。','',
  '### 协作、恢复与权限','',
  '- 真实讨论分别由 '+ed.talk.leader+' 与 '+ed.switch.leader+' 主持，共 '+ed.talk.hops+' 与 '+ed.switch.hops+' 跳。每轮先由主持人选择并行邀请，再由参与者交叉追问，最后回到主持人。逐条核查来源、工作进程、会话绑定和回答摘要。两场讨论中的 Codex 分别使用 '+ed.talk.carriers[0]+' 和 '+ed.switch.carriers[0]+'。另有 '+ed.handoff.members.join('、')+' 四个客户端的设计、实现、审查与测试交接。一次核对两个数取大值，另一次从界面分配货架容量判断，分别检查评审和测试证据，并刷新复核。',
  '- 队列改写、重排与撤回后，浏览器已绘制 '+control.first.painted+' 个正文字符（不计标点和空白），再点击立即引导。旧进程 '+(control.steer.ended-control.steer.at)+' 毫秒后退出，保留 '+control.steer.partial+' 个字符。Codex app_server 的首发与运行中追加写入同一助手进程，PID '+checks.C21.observations.appPid+'。该进程号对应插件启动的本机助手。实际追加另经客户端接收与答复中的随机标记核对。另一次 CLI 在 '+checks.C21.observations.cli.visibleMs+' 毫秒观察到含实质分析的 '+checks.C21.observations.cli.chars+' 个字符，停止时共保留 '+checks.C21.observations.partial+' 个字符。CLI 的一次完整消息交付单列，不能据此证明逐字流式输出。App Server 在 '+checks.C21.observations.appStream.firstMs+' 毫秒已交付 '+checks.C21.observations.appStream.firstChars+' 个正文字符，随后在第 '+checks.C21.observations.appStream.chunks+' 次正文增量时中断，当时账本已记录 '+checks.C21.observations.appStream.chars+' 个字符，'+checks.C21.observations.appStream.stopToExitMs+' 毫秒后收到助手退出回执。受控延迟子进程在停止或超时后真实输出，未产生新消息、会话、作品或后续唤醒。',
  '- J4 永久拒绝 '+checks.J4.observations.permanentMs+' 毫秒可见终态，暂时拒绝 '+checks.J4.observations.recoveredAfterMs+' 毫秒后恢复。无运行进程时可停止退避，越过原定重试时间 '+checks.J4.observations.observedBeyondBackoffMs+' 毫秒仍未再次执行。同文消息按 ID 隔离。',
  '- 同一 Codex 成员在两个线程同时运行。从任务卡停止一侧，公开读者经 SSE 得到一次通用取消通知，另一侧继续真答。撤权后仅返回视图失效提示。失败目标单独恢复，原分支保持稳定，健康目标只有一次回答。审批同意、修改、拒绝、撤回、过期共五个独立结果，同时确认返回 200 与 409。看板实测已完成、运行中、等待中同屏，收件箱已读与静音跨重开保持。',
  '- 公开与私密两条原生会话跨重启分别找回不同标记。委托写入不能清除私密草稿。历史测试含 '+checks.C24.observations.history+' 条拒绝用例。按来源选择整条、CLI 片段、单块，预览内容摘要与转发一致，JSON、文本和长图分别校验。','',
  '## v2.1.0 对账','',
  '下表链接指向独立验收证据。开发侧对应路径与每项实测量在 '+link('机器台账','ledger.json')+'。','',
  '| 编号及目标 | 开发复测 | 独立复测 | 回执 |','|---|---|---|---|',
  ...grouped(table.map(row=>row.id==='B02'?{...row,name:'Claude Code 网关 CLI'}:row)),
  '| 附加路径 · Claude Code SDK 官方 OAuth | 未验证 | 未验证 | 本机缺少该身份，未用其他凭据替代 |','',
  '### 回归、故障与用户旅程','',
  ...['C01','C02','C03','C04','C05','C06','C07','C08','J1','J3','J4','J2-handoff','F01','F02','F03','F04','F05','F06'].map(id=>
    '- '+id+'　'+checks[id].independent+'　'+ls(checks[id].qaFiles)),
  '',
  'J3 仅排除 J3-12，J2 仅覆盖本阶段交接。完整作品旅程留至后续评审。M3.1 回归另核验 PaaS 窄栏、Feedback 居中、离线凭证和九种错配拒绝。受控故障插件只用于验证检出能力。','',
  '### 独立浏览器截图索引','',
  ...Object.entries(shots).map(([k,files])=>'- '+k+'　'+ls(files)),
  '- 全部截图见 '+link('独立验收索引',qa+'/verification.json')+' 下的 `screens`。下载产物和细节照片均只保留在本机。','',
  '## 计量','',
  '| 口径 | M3.2 | M3.3 累计 |','|---|---:|---:|',
  ...[['不可卸载后端',old.totals.backend,totals.backend],['投影和应用绑定',old.totals.bindings,totals.projectionAndBindings],
    ['自有合计',old.totals.core,totals.core],['另计本机启动适配',old.totals.launcher,totals.launch],
    ['含启动适配的后端上界',old.totals.backendIncludingLauncher,totals.upperBackend],
    ['通用宿主保守上界（交叉计数）',old.totals.pluginHostUpper,totals.pluginHostUpper],
    ['PDL 与 sys:1 复用',old.totals.unchangedPDL,totals.reusedPDL],['测试',old.totals.tests,totals.tests]].map(a=>'| '+a.join(' | ')+' |'),'',
  'M3.3 新增自有核心 '+totals.deltaSinceM32+' 行。内核目录含投影 '+totals.kernelIncludingProjections+' 行。通用宿主上界与后端、绑定有重合。'+link('逐文件计量','metrics.json')+'说明每类边界。','',
  '旧 API 对照使用离线固定树 `'+totals.legacyTree+'`，共 '+totals.reviewedBlobs+' 个不同源码内容、'+totals.reviewedLines+' 行。归一化扫描与逐项来源审查确认本批复制或移写业务逻辑 0 行，占比 0%。纯文本扫描单独不能证明所有语义改写。按插件 ID 硬编码分支 0，唯一权威账本由 node:sqlite 单写，未依赖旧 Host 或 Redis。','',
  '- 截至 '+timed.cutoffUTC+'，自本次评审恢复后 '+fmt(timed.resumed)+'，其中 M3.3 '+fmt(timed.m33Wall)+'。含前一轮 M3.2，扣除评审间隔 '+reviewBreakSeconds+' 秒后两阶段有效墙钟为 '+fmt(active)+'。首次启动至收口的自然跨度为 '+fmt(timed.span)+'。',
  '- '+link('并行统计','agent-times.json')+'记录 '+clock.countExactIntervals+' 段明确起止，另有一段起点只能确定范围。含主控峰值 '+clock.peakIncludingLead+' 路。M3.3 子代理累计 '+timed.m33AgentSeconds.toFixed(3)+' 秒，两阶段累计 '+clock.agentSecondsMin.toFixed(3)+'–'+clock.agentSecondsMax.toFixed(3)+' 秒。并行用时不折算为人工日、费用或路线胜负。','',
  '## 失败记录与范围','',
  ...earlier.map(e=>'- 较早候选 '+link(e.instance,e.file)+' 未通过，保留原始回执，未计入本次独立验收。'),
  ...failures.map(([folder,run])=>'- '+link(run.instance,folder+'/runs/'+run.instance+'.json')+' 失败，后续独立根使用同一冻结包复验。'),
  ...input.notes.map(v=>'- '+v),'',
  '### 遗留和评审前提','',
  ...issues.map(v=>'- '+v.priority+'　'+v.text),
  ...input.limits.map(v=>'- '+v),'',
  '仅在用户完成本阶段评审并明确放行后才能推进 M3.4。后续需保留当前冻结包作为对照，先处理模型协议遵循与慢端体验，再评估右侧组合工作台和多格式作品预览。','',
  '## 启动、停止和复现','',
  '在 Spike 仓根用 PowerShell 7 执行。使用同一浏览器、实例名和数据目录续接。','',
  '```powershell','. .\u005cenv.ps1','.\\scripts\\v2.ps1 start -Bundle '+primary.bundle,
  '# 浏览器打开启动脚本打印的本机地址','.\\scripts\\v2.ps1 status','.\\scripts\\v2.ps1 stop','```','',
  link('复测说明','REPRODUCE.md')+' · '+link('冻结前反例与修复','development-review.json')+' · '+link('单测',qa+'/unit.tap')
];
writeFileSync(join(base,'M33-REPORT.md'),lines.join('\n')+'\n');
console.log({checks:Object.keys(checks).length,seals:takes.length,screens:[main.screens.length,audit.screens.length,signoff.screens.length],
  files:Object.keys(attrs).length,sha256:hash('ledger.json'),wall:timed.activeWall,m33:timed.m33Wall});
