import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

export const sha = value => createHash('sha256').update(value).digest('hex');

// This catalog is supplied by the operator. A browser can never specify an executable, arguments or environment.
export function externalPrograms(folder,receipt) {
  const catalog=folder?JSON.parse(readFileSync(join(folder,'tools.json'),'utf8')):[];
  const locate = item => {
    if(!/^[\w-]+\.mjs$/.test(item.file)) throw Error('受控程序路径无效');
    const path=join(folder,item.file);
    if(!lstatSync(path).isFile() || sha(readFileSync(path))!==item.sha256) throw Error('受控程序摘要已变化');
    return path;
  };
  async function exchange(item,args,signal) {
    const env=Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','TMPDIR'].map(key=>[key,process.env[key]]));
    const child=spawn(process.execPath,['--permission','--allow-fs-read='+locate(item),locate(item)],
      {cwd:env.TEMP,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
    const io=createInterface({input:child.stdout});
    const lines=io[Symbol.asyncIterator]();
    const cancel=()=>child.kill();
    const timer=setTimeout(cancel,5000);
    signal?.addEventListener('abort',cancel,{once:true});
    let sequence=0;
    let failed;
    child.on('error',error=>{failed=error;io.close();});
    child.stdin.on('error',()=>io.close());
    async function send(method,params,notification=false) {
      signal?.throwIfAborted();
      const id=notification ? undefined : ++sequence;
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,id,params})+'\n');
      if(notification) return;
      const {value,done}=await lines.next();
      if(done || value.length>262144) throw failed??Error('受控 MCP 未响应或回复过大');
      const reply=JSON.parse(value);
      if(reply.jsonrpc!=='2.0'||reply.id!==id || reply.error || !reply.result || reply.result.isError) throw Error('受控 MCP 返回错误');
      return reply.result;
    }
    try {
      const hello=await send('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'clowder-host',version:'2'}});
      if(hello.serverInfo?.version!==item.version) throw Error('MCP 版本不匹配');
      await send('notifications/initialized',{},true);
      const {tools}=await send('tools/list',{});
      const tool=tools.find(t=>t.name===item.name);
      if(!tool||tool.inputSchema?.type!=='object') throw Error('缺少已授权工具');
      const proof={name:item.name,pid:child.pid,sha256:item.sha256,at:Date.now(),version:item.version};
      receipt({...proof,kind:'external.list'});
      if(args===undefined) return {name:tool.name,description:tool.description,inputSchema:tool.inputSchema,
        readOnly:item.readOnly===true};
      const result=await send('tools/call',{name:item.name,arguments:args});
      receipt({...proof,kind:'external.call',resultSha256:sha(JSON.stringify(result))});
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      io.close();
      child.stdin.end();
      if(child.exitCode===null) cancel();
    }
  }
  return {catalog:catalog.map(({name,description,version,sha256})=>({name,description,version,sha256,kind:'tool'})),
    exchange(name,digest,args,signal) {
      const item=catalog.find(e=>e.name===name && e.sha256===digest);
      if(!item) throw Object.assign(Error('未受信任的外部 MCP'),{status:403});
      return exchange(item,args,signal);
    }};
}
