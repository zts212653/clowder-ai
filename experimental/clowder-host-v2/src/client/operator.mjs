// A capability is inherited privately, never encoded in a request URL or command line.
import { createInterface } from 'node:readline';
import { webPort } from '../port.mjs';
const port = webPort();
const [mode = 'cli'] = process.argv.slice(2);
const token = process.env.SPIKE_CAPABILITY;
if (!token || !['cli','mcp'].includes(mode)) throw Error('Use cli or mcp with SPIKE_CAPABILITY');
const permission = process.env.SPIKE_SCOPE ?? 'command';
const endpoint = {command:'commands',projection:'projection','tools.call':'tools'}[permission];
if (!endpoint) throw Error('Unsupported scope');

async function request(input) {
  const query = permission==='projection' && input?.threadId ? '?threadId='+encodeURIComponent(input.threadId) : '';
  const post = input && permission!=='projection';
  const res = await fetch('http://127.0.0.1:'+port+'/api/'+endpoint+query,{
    method:post?'POST':'GET', headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:post?JSON.stringify(input):undefined, signal:AbortSignal.timeout(20_000),
  });
  const value = await res.json();
  if (!res.ok) throw Object.assign(Error(value.error),{status:res.status});
  return value;
}
const command = {name:'clowder_command',description:'Commit a single request under the delegated identity.',
  inputSchema:{type:'object',required:['requestId','type'],properties:{requestId:{type:'string'},type:{type:'string'}}}};
const projection = {name:'clowder_projection',description:'Read a snapshot and committed cursor.',
  inputSchema:{type:'object',properties:{threadId:{type:'string'}}}};
async function tools() {
  if (permission!=='tools.call') return [permission==='command'?command:projection];
  return (await request()).map(({name,description,inputSchema})=>({name,description,inputSchema}));
}
async function handle({method,params}) {
  if (method==='initialize') return {
    protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'clowder-v2',version:'0.1.0'},
  };
  if (method==='ping') return {};
  if (method==='tools/list') return {tools:await tools()};
  if (method!=='tools/call') throw Object.assign(Error('Unknown method'),{code:-32601});
  if (!(await tools()).some(t=>t.name===params?.name)) throw Object.assign(Error('Unknown tool'),{code:-32602});
  const input = permission==='tools.call'
    ? {name:params.name,args:params.arguments,originTriggerMessageId:process.env.SPIKE_TRIGGER}
    : params.arguments;
  const value=await request(input);
  return {content:[{type:'text',text:JSON.stringify(value)}]};
}
const send = value=>process.stdout.write(JSON.stringify(value)+'\n');
for await (const line of createInterface({input:process.stdin})) {
  let message;
  try {
    message=JSON.parse(line);
    if (mode==='cli') {send(await request(message));continue}
    if (message.id===undefined) continue;
    send({jsonrpc:'2.0',id:message.id,result:await handle(message)});
  } catch (error) {
    if (mode==='cli') {
      send({error:error.message,status:error.status});
      process.exitCode=1;
    } else send({jsonrpc:'2.0',id:message?.id??null,
      error:{code:Number.isInteger(error.code)?error.code:-32000,message:error.message,data:{status:error.status}}});
  }
}
