import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';

const tool={name:'text_fingerprint',description:'计算带算法标记的 SHA-256 文本指纹',
  inputSchema:{type:'object',required:['text'],additionalProperties:false,properties:{text:{type:'string'}}}};
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if(id==null) continue;
  let result;
  if(method==='initialize') result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},
    serverInfo:{name:'local-fingerprint',version:'1.1.0'}};
  if(method==='tools/list') result={tools:[tool]};
  if(method==='tools/call' && params.name===tool.name && typeof params.arguments?.text==='string'){
    const text=createHash('sha256').update(params.arguments.text).digest('hex');
    result={content:[{type:'text',text:'sha256:'+text}]};
  }
  const reply=result?{result}:{error:{code:-32602,message:'Invalid request'}};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...reply})+'\n');
}
