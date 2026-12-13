import test from 'node:test';
import assert from 'node:assert/strict';
import {checkExampleTable} from '../scripts/m33-evidence.mjs';

test('C21 a library design observation must be visible before pressing stop', async () => {
  const {hasDesignProse}=await import('../scripts/m33-evidence.mjs');
  const body='安静的阅览区应避开主入口与电梯，减少进出人员对读者的干扰。';
  for(const sample of [body,'# 设计分析\n'+body,'我先说明方案。'+body])assert.equal(hasDesignProse(sample),true);
  for(const sample of [
    '正在生成图书馆设计方案，请稍候。',
    '# '+body,
    '下面是一份关于公共图书馆设计分析的两千字长文。',
    body.slice(0,-1),
    '请主持人先写一份两千字的公共图书馆设计分析，然后再发给两位成员并行讨论选址，不要使用工具。',
    '我将从阅览区与入口如何布置以减少干扰的角度写一份图书馆分析，然后交由两人讨论。',
    '正在准备。<council>{"action":"ask","text":"'+body+'"}</council>',
    '## 入口与阅览区\n稍后讨论如何布置入口、阅览空间与借阅台，以减少噪音。'
  ])assert.equal(hasDesignProse(sample),false,sample);
});

test('C21 wave requires readable growth after the first observation', async () => {
  const {hasDesignGrowth}=await import('../scripts/m33-evidence.mjs');
  const first='读者来馆的主要目的是寻找安静的学习空间，需要减少交叉干扰。';
  assert.ok(hasDesignGrowth(first, first+'服务台设在门厅'));
  for(const extra of ['','   \n','**1.**','#','\n## 下一节\n','\n<council>{"text":"请核对场地"}</council>']) {
    assert.equal(hasDesignGrowth(first,first+extra),false);
  }
  assert.equal(hasDesignGrowth(first,first.slice(0,-1)+'其他句子。'),false);
});

test('same-root launch may probe before listen, within one verified preflight and after the cold stop',async()=>{
  const {restartBoundary,verifyStall}=await import('./m32-probe-marker.mjs');
  const preflight={pid:33764,instance:'test-slow',flavor:'slow',dataExists:true,at:'2026-12-13T01:16:59.752Z'};
  const listener={pid:33764,at:1797124620606,line:125};
  const prior={pid:25804,lastLine:75};
  const stop={pid:25804,at:1797124617008,line:97};
  const boundary=restartBoundary(preflight,'test-slow',listener,prior,[stop]);
  assert.deepEqual(boundary,{pid:33764,at:1797124619752,line:97});
  const launch={pid:37680,at:1797124619938,line:100};
  const marker={parentPid:33764,pid:37680,at:1797124620006,method:'initialize'};
  verifyStall(marker,launch,boundary,'acp',undefined,1797124623000);
  assert.throws(()=>verifyStall({...marker,at:boundary.at-1},launch,boundary,'acp',undefined,1797124623000),{name:'AssertionError'});
  assert.throws(()=>verifyStall(marker,{...launch,at:boundary.at-1},boundary,'acp',undefined,1797124623000),{name:'AssertionError'});
  const bad=(patch,stops=[stop])=>assert.throws(()=>restartBoundary({...preflight,...patch},'test-slow',listener,prior,stops),{name:'AssertionError'});
  for(const patch of [{pid:7},{dataExists:false},{instance:'unrelated'},{flavor:'timeout'},{at:'invalid'},{at:'2026-12-13T01:16:56Z'},{at:'2026-12-13T01:17:01Z'}])bad(patch);
  for(const stops of [[],[stop,stop],[{...stop,pid:33764}],[{...stop,line:74}],[{...stop,line:128}]])bad({},stops);
});

test('probe markers use the actual host lifetime even when worker events arrive after ACP initialization',async()=>{
  const {verifyStall}=await import('./m32-probe-marker.mjs');
  const host={pid:11,at:1000};
  const launch={pid:22,at:1252};
  const marker={pid:22,parentPid:11,method:'initialize',at:1139};
  const proof=(data,carrier='acp',outcome={at:4558})=>verifyStall({...marker,...data},launch,host,carrier,outcome);
  proof({});
  proof({at:1450});
  proof({method:'--version'},'cli');
  verifyStall(marker,launch,host,'acp',undefined,1400);
  assert.throws(()=>verifyStall({...marker,at:1401},launch,host,'acp',undefined,1400),{name:'AssertionError'});
});

test('probe markers from another host or time cannot certify a stalled client',async()=>{
  const {verifyStall}=await import('./m32-probe-marker.mjs');
  const host={pid:11,at:1000};
  const launch={pid:22,at:1252};
  const marker={pid:22,parentPid:11,method:'initialize',at:1339};
  for (const changed of [{parentPid:33},{parentPid:undefined},{pid:44},{at:999},{at:4558},{at:4559},{method:'--version'}]) {
    assert.throws(()=>verifyStall({...marker,...changed},launch,host,'acp',{at:4558}),{name:'AssertionError'});
  }
});

test('the summary and notices must give a total, with digit boundaries and no per-person reinterpretation',async()=>{
  const {hasTotal}=await import('../scripts/m33-evidence.mjs');
  for(const text of ['四人预算共 86 元','总预算 **86** 元（人均21.5元）','四人合计：86元','预算：86 元','四人一共86块','四人合计86元，每人带水','四人预算86元，每人21.5元','总额86元,每人都请带水'])
    assert.equal(hasTotal(text,86),true,text);
  for(const text of ['86','每人86元','86元/人','预算 186 元','总额 860 元','预算每人 86 元','人均预算86元，合计344元','四人合计86元，每人86元','四人预算86元，人均预算86元','总预算86.5元','共86元/人','预算344元，人均86元'])
    assert.equal(hasTotal(text,86),false,text);
});

test('a water reminder cannot be inferred from food or rain equipment',async()=>{
  const {waterNotice}=await import('../scripts/m33-evidence.mjs');
  for (const text of ['每人自带饮用水','记得带一瓶水','带水和水果','准备矿泉水','别忘了水壶','记得带上足量的饮用水','大家请带好水杯','每人自备两瓶水','记得带足水哦','随身带500毫升水','别忘了自带白开水'])assert.match(text,waterNotice);
  for (const text of ['甲带水果，乙带面包，丙丁铺垫','带水彩笔','每个人带水饺','甲带防水垫，乙带面包，丙丁布置，雨天转室内。四人合计86元。','记得收集雨水','准备雨水桶','带香水','带水桶接雨水','乙准备水果、丙准备雨具'])assert.doesNotMatch(text,waterNotice);
});

test('delivery receipts distinguish the raw response, delivered excerpt and cited source',async()=>{
  const {gameChoice,referenceDigest,sha}=await import('../scripts/m33-evidence.mjs');
  const game='「成语接龙」', summary='四人合计80元，甲乙丙丁，雨天。';
  const tag='<council>{"action":"question","targets":["b"],"text":"核验"}</council>';
  for(const tail of ['', '\n'+tag, tag, '  ']) {
    const raw=game+tail;
    assert.deepEqual(gameChoice(raw),{name:'成语接龙',digest:sha(tail==='  '?raw:game),sha256:sha(raw)});
    assert.equal(referenceDigest(summary+tail),sha(tail===tag?summary:summary+tail));
  }
  assert.notEqual(referenceDigest(summary+'变更'+tag),sha(summary));
});

test('the game excerpt digest excludes a terminal directive while keeping the original receipt',async()=>{
  const {gameChoice,sha}=await import('../scripts/m33-evidence.mjs');
  const visible='「谁是卧底」';
  const text=visible+'\n<council>{"action":"answer","text":"不发送"}</council>';
  assert.deepEqual(gameChoice(text),{name:'谁是卧底',digest:sha(visible),sha256:sha(text)});
  assert.deepEqual(gameChoice('成语接龙。'),{name:'成语接龙',digest:sha('成语接龙。'),sha256:sha('成语接龙。')});
});

test('the review and test evidence must preserve all case inputs, order, types and outputs', () => {
  checkExampleTable('等值走左分支 [[2,5,5],[5,2,5],[4,4,4]]','max');
  checkExampleTable('[[9, false], [10, true], [11, true]] 十件已满','capacity');
});

for(const [problem,bad] of [
  ['max','(2,5)、(4,4) 相等值已核对'],
  ['max','[[2,5,5],[4,4,4]]'],
  ['max','[[2,5,5],[5,2,5],[4,4,5]]'],
  ['capacity','9、10、11 全为 true'],
  ['capacity','[[9,false],[10,false],[11,true]]'],
  ['capacity','[[9,0],[10,1],[11,1]]'],
]) test('do not accept incomplete or incorrect evidence for '+problem+' '+bad, () => {
  assert.throws(()=>checkExampleTable(bad,problem),{name:'AssertionError'});
});
