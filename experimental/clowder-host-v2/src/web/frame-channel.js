const channel = 'clowder-plugin-ui/v1';
const clean = /^[\w-]+(?:\/[\w-]+)*$/;
export function panelSource(panel,threadId,path=panel.path) {
  const params = new URLSearchParams({threadId, mount:panel.insertId, v:panel.sha256});
  return '/api/panels/'+encodeURIComponent(panel.id)+'/'+path+'?'+params;
}

export function fromFrame(session,{origin,source,data}) {
  return Boolean(session?.panel && origin==='null' && source && source===session.frame.contentWindow &&
    data?.channel===channel && data.nonce===session.frame.name);
}

export function post(session,value) {
  session.frame.contentWindow?.postMessage({channel, nonce:session.frame.name, ...value},'*');
}

export async function bridgeHttp(session,request) {
  const {panel,threadId,controller}=session;
  const {method,path,body}=request;
  const [resource,suffix]=typeof path==='string'?path.split(/(?=\?)/):[];
  const read=method==='GET' && path===resource+'?threadId='+encodeURIComponent(threadId);
  const write=method==='POST' && suffix===undefined && body && !Array.isArray(body) &&
    (body.threadId===undefined || body.threadId===threadId);
  const declared=clean.test(resource ?? '') && panel.routes.some(route=>{
    const parts=resource.split('/');
    const pattern=route.path.split('/');
    return route.methods.includes(method) && parts.length===pattern.length &&
      parts.every((part,i)=>pattern[i].startsWith(':') || pattern[i]===part);
  });
  if (!declared || !(read || write)) throw Error('未授权的面板请求');
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
  const res=await fetch(panelSource(panel,threadId,resource),{method,signal,
    ...write && {headers:{'content-type':'application/json'},body:JSON.stringify({...body,threadId})}});
  const html=read && res.ok && res.headers.get('content-type')?.startsWith('text/html');
  const data=html?await res.text():await res.json();
  if (html) session.download=data;
  return {status:res.status,body:data};
}

// A frame may save only the exact document returned by its last scoped GET.
export function download(session,{filename,text,mediaType}) {
  if (typeof filename!=='string' || !/^[\w-]+\.html$/i.test(filename) ||
      mediaType!=='text/html; charset=utf-8' || !text || text!==session.download) {
    throw Error('下载内容或文件名无效');
  }
  session.download=null;
  const a=document.createElement('a');
  a.download=filename;
  a.href=URL.createObjectURL(new Blob([text],{type:mediaType}));
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  return true;
}
