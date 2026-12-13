import { panelSource, fromFrame, post, bridgeHttp, download } from './frame-channel.js';

let current;
const english=()=>document.documentElement.lang.startsWith('en');
const tokens=['--bg-page','--bg-group','--bg-field','--bg-hover','--fg','--fg-muted','--fg-strong','--line',
  '--line-strong','--accent','--accent-hover','--accent-soft','--fg-on-accent','--warn','--danger','--font-text','--font-mono'];

export function syncPanelTheme() {
  if (!current) return;
  const {panel,title,frame,button,composer}=current;
  button.setAttribute('aria-label',english()?'Close':'关闭');
  if (!panel) return;
  frame.title=title.textContent=panel.labels[english()?'en':'zh'];
  const styles=getComputedStyle(document.body);
  post(current,{type:'theme',mode:document.documentElement.dataset.theme,
    lang:english()?'en':'zh',locale:document.documentElement.lang,canSend:!!composer?.canSend(),
    tokens:Object.fromEntries(tokens.map(key=>[key,styles.getPropertyValue(key).trim()]))});
}

export function closePanel() {
  if (!current) return;
  const {box,controller,opener}=current;
  current=null;
  controller.abort();
  if (box.open) {
    box.close();
    box.remove();
  } else {
    box.hidden=true;
    box.replaceChildren();
  }
  if (opener?.isConnected) opener.focus({preventScroll:true});
}

function requestClose() {
  if (current?.guard) post(current,{type:'before-close'});
  else closePanel();
}

function display({panel,threadId,label,src,composer}) {
  const opener=document.activeElement;
  closePanel();
  const side=panel?.placement==='beside';
  const box=side ? document.getElementById('workbench') : document.createElement('dialog');
  const header=document.createElement('div');
  const title=document.createElement('strong');
  const button=document.createElement('button');
  const frame=document.createElement('iframe');
  header.className='reader-header';
  title.textContent=label;
  button.type='button';
  button.textContent='×';
  button.onclick=requestClose;
  header.append(title,button);
  frame.title=label;
  frame.name=crypto.randomUUID();
  frame.sandbox='allow-scripts';
  frame.referrerPolicy='no-referrer';
  frame.src=src;
  const controller=new AbortController();
  current={panel,threadId,box,frame,opener,title,button,controller,composer};
  box.setAttribute('aria-label',label);
  box.dataset.placement=side?'beside':'center';
  box.replaceChildren(header,frame);
  if (side) {
    box.hidden=false;
    document.addEventListener('keydown',event=>{
      if (event.key==='Escape' && !event.isComposing && !document.querySelector('dialog[open]')) requestClose();
    },{signal:controller.signal});
  } else {
    box.className='v2-reader';
    document.body.append(box);
    box.oncancel=event=>{event.preventDefault();requestClose()};
    box.showModal();
  }
  syncPanelTheme();
  button.focus({preventScroll:true});
}

export function openPanel(threadId,panel,composer) {
  display({panel,threadId,composer,label:panel.labels[english()?'en':'zh'],src:panelSource(panel,threadId)});
}
export function openArtifact(threadId,item) {
  display({threadId,label:item.title,src:'/api/teams/'+encodeURIComponent(threadId)+'/artifacts/'+encodeURIComponent(item.id)});
}

async function dispatch(session,{type,request,value}) {
  switch(type) {
    case 'compose.insert':
      if (!session.composer) throw Error('输入框不可用');
      session.composer.insert(value);
      return true;
    case 'http': return bridgeHttp(session,request);
    case 'download': return download(session,value);
    case 'close.guard': session.guard=value===true;return true;
    case 'close.cancel': return true;
    case 'close': closePanel();return true;
    default: throw Error('未授权的面板操作');
  }
}
window.addEventListener('message',event=>{
  const session=current;
  if (!fromFrame(session,event)) return;
  const {data}=event;
  if (data.type==='ready') return syncPanelTheme();
  const reply=payload=>{
    if (current===session) post(session,{requestId:data.requestId,...payload});
  };
  dispatch(session,data).then(result=>reply({result}),error=>reply({error:error.message}));
});
