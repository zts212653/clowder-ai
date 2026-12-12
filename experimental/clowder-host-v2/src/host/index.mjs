import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import { identities } from './auth.mjs';
import { serveWeb } from './web.mjs';
import { createKernel } from '../kernel/index.mjs';
import { createRuntime } from '../plugins/index.mjs';
import { webPort as configuredPort } from '../port.mjs';

const webPort = configuredPort();
const base = resolve(process.env.SPIKE_ROOT || process.cwd());
const data = resolve(process.env.SPIKE_DATA || join(base,'local-data/dev'));
if (!data.startsWith(join(base,'local-data')+sep)) throw Error('Invalid data directory');
mkdirSync(data,{recursive:true});
const receipt = entry => appendFileSync(join(data,'receipts.jsonl'), JSON.stringify(entry)+'\n');
const streams = new Set();
function receiptAndNotify(entry) {
  receipt(entry);
  if (['started','revoked','crash','failed'].includes(entry.kind)) {
    for (const res of streams) res.write('data: {"type":"plugins.changed"}\n\n');
  }
}
let ready;
const kernel = createKernel({dbPath:join(data,'ledger.sqlite'), invoke:async args => (await ready).invoke(args)});
const runtime = await (ready = createRuntime({root:join(data,'plugins'),snapshot:kernel.snapshot,onReceipt:receiptAndNotify}));
const token = randomBytes(32).toString('hex');
writeFileSync(join(data,'admin.key'),token);
const {authenticate,delegate}=identities(webPort,kernel);
// M3.1 grants only local view and draft operations. Remote actions have no capability.
const localOps=new Set(['bootstrap','list-threads','thread-context','new','history','save','select','snapshot','scenarios']);
function checkPanelAction(body,threadId) {
  const action=body.input ?? body;
  if (!localOps.has(action.op) || ('input' in body && 'op' in body)) fail(403,'本地工作台未授权该操作');
  for (const obj of [body,action]) {
    if ('userId' in obj || 'ownerId' in obj || (obj.threadId !== undefined && obj.threadId !== threadId) ||
      (obj.linkedThreadId != null && obj.linkedThreadId !== threadId)) fail(403,'禁止跨会话调用');
  }
  body.threadId=threadId;
}
const pagePolicy = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'";
const framePolicy = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
function fail(status,message) {throw Object.assign(Error(message),{status})}
async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415,'需要 JSON');
  const chunks=[];
  let size=0;
  for await (const chunk of req) {
    if ((size+=chunk.length)>262144) fail(413,'请求过大');
    chunks.push(chunk);
  }
  const value=JSON.parse(Buffer.concat(chunks).toString());
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400,'无效请求');
  return value;
}
function listen(port) {
  const host='127.0.0.1:'+port;
  const origin='http://'+host;
  const server=createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',pagePolicy);
    res.setHeader('Referrer-Policy','no-referrer');
    const json = (value,status=200) => {
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(value));
    };
    async function route() {
      if (req.headers.host!==host || (req.headers.origin && req.headers.origin!==origin)) fail(403,'来源不匹配');
      const {pathname:path,searchParams}=new URL(req.url,origin);
      const method=req.method;
      if(method==='GET' && path==='/api/health') return json({...kernel.diagnostics(),plugins:runtime.list().length,
        node:process.version,abi:process.versions.modules,pid:process.pid});
      if (port!==webPort) {
        if(req.headers.authorization!=='Bearer '+token) fail(403,'需要管理权限');
        if(path==='/api/plugins' && method==='GET') return json({plugins:runtime.list(),providers:runtime.providers(),
          panels:runtime.panels(),tools:runtime.tools(),skills:runtime.skills()});
        if(path==='/api/plugins' && method==='POST') {
          const {action,file,expected,id}=await readJson(req);
          if(action==='install') {
            if(!/^[\w.-]+\.tgz$/.test(file) || !expected?.id || !expected.version || !/^[a-f0-9]{64}$/.test(expected.sha256)) fail(400,'需要包与完整回执');
            const item = await runtime.install(join(base,'packages-local',file),expected)
              .catch(error => fail(error.status ?? (error.message==='Plugin busy' ? 409 : 422),error.message));
            return json(item);
          }
          if(['enable','disable','rollback'].includes(action)) return json(await runtime[action](id).catch(error=>fail(error.status ?? 409,error.message)));
          fail(400,'未知操作');
        }
        if(path==='/api/shutdown' && method==='POST') {
          json({pid:process.pid});
          return setImmediate(shutdown);
        }
        fail(404,'无此接口');
      }
      const scopes = { '/api/commands':'command', '/api/projection':'projection', '/api/tools':'tools.call' };
      const auth = authenticate(req,res,scopes[path] ?? 'browser');
      const { userId } = auth;
      if (method==='GET' && serveWeb(path,res)) return;
      if (path==='/api/delegations' && method==='POST') return json(delegate(userId,await readJson(req)));
      if (path==='/api/commands' && method==='POST') {
        const input = await readJson(req);
        if (['userId','actorId','ownerId'].some(key => key in input)) fail(403,'调用身份由传输层确定');
        return json(kernel.command(userId,input));
      }
      if (path==='/api/tools') {
        kernel.snapshot(userId,auth.threadId,'write');
        if (method==='GET') return json(runtime.tools());
        if (method==='POST') {
          const input = await readJson(req);
          if (Object.keys(input).some(k=>!['originTriggerMessageId','name','args'].includes(k))) fail(403,'工具身份不可覆盖');
          return json(await runtime.callTool(userId,{...input,threadId:auth.threadId,memberId:auth.memberId}));
        }
      }
      const threadId = searchParams.get('threadId') ?? undefined;
      if (searchParams.getAll('threadId').length>1) fail(400,'会话参数重复');
      if (path==='/api/projection' && method==='GET') return json(kernel.projection(userId,threadId));
      if (path==='/api/search' && method==='GET') return json(kernel.search(userId,threadId,searchParams.get('q') ?? ''));
      if (method==='GET' && path==='/api/events') {
        const last=Number(req.headers['last-event-id'] ?? searchParams.get('after') ?? 0);
        if (!Number.isSafeInteger(last)||last<0) fail(400,'无效事件编号');
        const replay=kernel.eventsSince(userId,last);
        res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive'});
        res.write(': connected\n\n');
        const send=({userId:owner,...event})=>{
          if(owner===userId) res.write('id: '+event.id+'\ndata: '+JSON.stringify(event)+'\n\n');
        };
        replay.forEach(send);
        const off=kernel.onEvent(send);
        streams.add(res);
        const keep=setInterval(()=>res.write(': ping\n\n'),15000);
        res.once('close',()=>{streams.delete(res);clearInterval(keep);off()});
        return;
      }
      if (method==='GET' && path==='/api/providers') return json(runtime.providers());
      if (method==='GET' && path==='/api/panels') return json(runtime.panels());
      const panel=path.match(/^\/api\/panels\/([\w.-]+)\/([\w-]+(?:\/[\w-]+)*)$/);
      if(panel && (method==='GET'||method==='POST')) {
        if (!threadId) fail(400,'需要当前会话');
        kernel.snapshot(userId,threadId,'write');
        const mount=runtime.panels().find(p=>p.id===panel[1] && p.insertId===searchParams.get('mount'));
        if (!mount || mount.sha256!==searchParams.get('v')) fail(403,'挂点不存在或版本已变更');
        const body=method==='POST'?await readJson(req):undefined;
        if (body) checkPanelAction(body,threadId);
        const result=await runtime.webhook(userId,panel[1],{method,path:panel[2],query:{threadId},body,sha256:mount.sha256});
        kernel.snapshot(userId,threadId,'write');
        const type=result.headers['content-type'];
        if (method==='GET' && panel[2]!==mount.path && type.startsWith('text/html')) {
          res.setHeader('Content-Disposition','attachment; filename="document.html"');
        }
        res.writeHead(result.status,{'Content-Type':type,'Content-Security-Policy':framePolicy});
        return res.end(result.body);
      }
      if(path==='/api/teams' && method==='GET') return json(kernel.listTeams(userId));
      if(path==='/api/teams' && method==='POST') return json(kernel.createTeam(userId,await readJson(req)));
      const match=path.match(/^\/api\/teams\/([\w-]+)(?:\/(send|stop|retry|artifacts)(?:\/([\w-]+))?)?$/);
      if(!match) fail(404,'无此接口');
      const [,teamId,action,artifactId]=match;
      const team=kernel.snapshot(userId,teamId,method==='POST'?'write':'read');
      if(!action && method==='GET') return json(team);
      if(action==='artifacts' && method==='GET') {
        const item=team.artifacts.find(row=>row.id===artifactId);
        if(!item) fail(404,'作品不存在');
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':framePolicy});
        return res.end(item.html);
      }
      if(method==='POST') {
        if(action==='stop') return json(kernel.stop(userId,teamId));
        const input=await readJson(req);
        if(action==='send') return json(kernel.send(userId,teamId,input));
        if(action==='retry') return json(kernel.retry(userId,teamId,input.turnId,input.memberId));
      }
      fail(405,'不支持该操作');
    }
    route().catch(error=>json({error:error.message},error.status??(error instanceof SyntaxError?400:500)));
  });
  return server.listen(port,'127.0.0.1',()=>receipt({kind:'listening',port,pid:process.pid,at:Date.now()}));
}
const servers=[listen(webPort),listen(webPort+1)];
let stopping=false;
async function shutdown() {
  if (stopping) return;
  stopping=true;
  servers.forEach(server=>{server.close();server.closeAllConnections()});
  kernel.close();
  await runtime.close();
  receipt({kind:'stopped',pid:process.pid,at:Date.now()});
}
process.once('SIGINT',shutdown);
process.once('SIGTERM',shutdown);
