import assert from 'node:assert/strict';
import test from 'node:test';
import { bridgeHttp, download, fromFrame, panelSource, post } from '../src/web/frame-channel.js';

test('Web panel authority binds source, channel, origin, instance nonce and immutable mount', () => {
  const posts=[];
  const frame={name:'barrier',contentWindow:{postMessage:value=>posts.push(value)}};
  const panel={id:'demo',insertId:'top',path:'panel',sha256:'pinned'};
  const session={frame,panel};
  const source=frame.contentWindow;
  const header={channel:'clowder-plugin-ui/v1',nonce:frame.name};
  assert.equal(panelSource(panel,'team-a'),'/api/panels/demo/panel?threadId=team-a&mount=top&v=pinned');
  const good={source,data:header,origin:'null'};
  assert.ok(fromFrame(session,good));
  for (const patch of [{source:{}},{source:null},{origin:'https://example.invalid'},
    {data:{...header,nonce:'other'}},{data:{...header,channel:'other'}},{data:null}]) {
    assert.equal(fromFrame(session,{...good,...patch}),false);
  }
  assert.equal(fromFrame(null,good),false);
  assert.equal(fromFrame({frame},good),false);
  post(session,{type:'theme',mode:'light'});
  assert.deepEqual(posts,[{...header,type:'theme',mode:'light'}]);
});

test('Web panel rejects undeclared routes, cross-thread requests and unsafe or fabricated downloads', async t => {
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    requests.push({url,options});
    return options.method==='POST'?Response.json({result:{}}):
      new Response('<html>test</html>',{headers:{'content-type':'text/html'}});
  });
  const session={threadId:'team-a',controller:new AbortController(),panel:{
    id:'demo',insertId:'right',sha256:'abc',routes:[{path:'records/:id',methods:['GET']},{path:'api',methods:['POST']}],
  }};
  for (const path of ['records/../x?threadId=team-a','x/%2e%2e?threadId=team-a','/x/y?threadId=team-a',
    'records/item-1?threadId=team-b','records/item-1?threadId=team-a&threadId=team-b',
    'admin/x?threadId=team-a','records/item-1?threadId=team-a?threadId=team-b']) {
    await assert.rejects(bridgeHttp(session,{method:'GET',path}),/未授权/);
  }
  await assert.rejects(bridgeHttp(session,{method:'POST',path:'api',body:{threadId:'team-b'}}),/未授权/);
  assert.deepEqual(requests,[]);
  const read=await bridgeHttp(session,{method:'GET',path:'records/item-1?threadId=team-a'});
  assert.deepEqual(read,{status:200,body:'<html>test</html>'});
  assert.equal(requests[0].url,'/api/panels/demo/records/item-1?threadId=team-a&mount=right&v=abc');
  const saved=await bridgeHttp(session,{method:'POST',path:'api',body:{op:'list'}});
  assert.deepEqual(JSON.parse(requests[1].options.body),{op:'list',threadId:'team-a'});
  assert.deepEqual(saved.body,{result:{}});
  for(const filename of ['../bad.html','bad.exe','dir\\bad.html','other.html']){
    assert.throws(()=>download(session,{filename,text:filename==='other.html'?'forged':read.body,
      mediaType:'text/html; charset=utf-8'}),/文件名/);
  }
});
