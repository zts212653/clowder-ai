import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function fail(status,message) { throw Object.assign(Error(message),{status}); }

export function initExtensions({db}) {
  db.exec(`CREATE TABLE IF NOT EXISTS host_operator(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS installed_declarations(id TEXT PRIMARY KEY,digest TEXT NOT NULL,state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS local_archives(digest TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS bundle_receipts(id TEXT PRIMARY KEY,digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS client_defaults(
      owner TEXT,provider TEXT,carrier TEXT,accountId TEXT,model TEXT,effort TEXT,PRIMARY KEY(owner,provider));`);
}

export function extensions({sql:{run,get,all},runtime,folder,staging,receipt}) {
  const operator = user => get('SELECT owner FROM host_operator WHERE id=1')?.owner === user;
  function claim(user) {
    run('INSERT OR IGNORE INTO host_operator VALUES(1,?)',user);
    return operator(user);
  }
  const files = new Map();
  const catalog = [];
  const installed = () => [...runtime.list(), ...all('SELECT * FROM installed_declarations').map(row=>{
    const item=catalog.find(e=>e.id===row.id && e.sha256===row.digest);
    return item ? {...item,state:row.state} : {id:row.id,state:'failed',reason:'声明包缺失'};
  })];
  function inspect(path,expected) {
    const declarationOnly=expected.declarationOnly===true;
    const item = declarationOnly ? runtime.mountDeclaration(path,expected) : runtime.inspect(path,expected);
    const {file,kind} = expected;
    const permissions = [...new Set([...(Array.isArray(item.permissions)?item.permissions:[]),
      ...['tools','skills','routes','clients','panels'].filter(k=>item[k]?.length)])];
    return {...item,name:item.name||item.ns||item.id,dependencies:item.requires??[],file,kind,permissions,declarationOnly};
  }
  if (folder) {
    const records=readdirSync(folder).filter(name=>name.endsWith('.json')).sort();
    for (const record of records) {
      try {
        const expected=JSON.parse(readFileSync(join(folder,record),'utf8'));
        if (!/^[\w.-]+\.tgz$/.test(expected.file) || !expected.id || !expected.version ||
            !/^[0-9a-f]{64}$/.test(expected.sha256)) fail(422,'无效目录回执');
        const path=join(folder,expected.file);
        const item=inspect(path,expected);
        if(catalog.some(e=>e.id===item.id && e.version===item.version)) fail(409,'同版目录冲突');
        files.set(item.sha256,path);
        catalog.push({...item,optional:expected.optional===true || expected.uploadOnly===true,uploadOnly:expected.uploadOnly===true});
      } catch(error) {receipt({kind:'catalog.rejected',record,reason:error.message,at:Date.now()});}
    }
  }
  function passive(item,state) {
    run('INSERT OR REPLACE INTO installed_declarations VALUES(?,?,?)',item.id,item.sha256,state);
    receipt({kind:'declaration.'+state,id:item.id,ns:item.ns,icon:item.icon,sha256:item.sha256,at:Date.now()});
    return {...item,state};
  }
  // A distribution is installed exactly once. Subsequent boots respect an explicit disable or removal.
  function provision() {
    for (const item of catalog) {
      if (item.optional || get('SELECT 1 FROM bundle_receipts WHERE id=?',item.id)) continue;
      const remember=()=>run('INSERT OR IGNORE INTO bundle_receipts VALUES(?,?)',item.id,item.sha256);
      if (item.declarationOnly) {
        passive(item,'mounted');
        remember();
      } else if (runtime.list().some(row=>row.id===item.id)) remember();
      else runtime.install(files.get(item.sha256),item).then(remember).catch(error=>
        receipt({kind:'bundle.failed',id:item.id,reason:error.message,at:Date.now()}));
    }
  }
  const profiles=user=>all('SELECT provider,carrier,accountId,model,effort FROM client_defaults WHERE owner=?',user);
  function providers(user) {
    const defaults=profiles(user);
    const group=Map.groupBy(runtime.providers(),p=>p.id);
    return [...group].map(([id,rows])=>{
      const pref=defaults.find(p=>p.provider===id && rows.some(row=>row.accountId===p.accountId && row.carrier===p.carrier));
      const selected=rows.find(p=>p.accountId===pref?.accountId && p.carrier===pref.carrier) ??
        rows.find(p=>p.available) ?? rows[0];
      const accounts=rows.map(p=>({...p,defaultModel:p.model,model:(p===selected && pref?.model)||p.model||'',
        effort:(p===selected && pref?.effort)||p.effort||''}));
      const model=pref?.model || selected.model || '';
      return {...selected,name:selected.name,label:selected.name,accountLabel:selected.label,accounts,model,
        defaultModel:selected.model,effort:pref?.effort||selected.effort||'',probing:rows.some(p=>p.probing),
        carriers:[...new Set(rows.map(p=>p.carrier))],models:[...new Set([model,...(selected.models??[])].filter(Boolean))]};
    });
  }
  function matchProfile({provider,accountId,carrier}) {
    const row=runtime.providers().find(p=>p.id===provider && (!carrier||p.carrier===carrier) &&
      (!accountId||p.accountId===accountId));
    if(!row) fail(404,'客户端、载体或账号不可用');
    return row;
  }
  function models(params) {
    const {models,efforts,model,effort,quota,usage}=matchProfile(params);
    return {models:[...new Set([model,...models].filter(Boolean))],efforts,model,effort,quota,usage};
  }
  function probe(user,params) {
    if(params.provider) matchProfile(params);
    runtime.probe(params.provider,params.carrier,params.accountId).catch(error=>
      receipt({kind:'probe.failed',reason:error.message,at:Date.now()}));
    return providers(user);
  }
  const exposed=item=>!item.uploadOnly || get('SELECT 1 FROM local_archives WHERE digest=?',item.sha256);
  const list=user=>({operator:claim(user),catalog:catalog.filter(exposed),installed:installed(),profiles:profiles(user)});
  async function manage(user,input) {
    if(!operator(user)) fail(403,'仅设备管理员可以管理扩展');
    const {action,id,file,sha256,provider}=input;
    if (action==='configure') {
      const row=matchProfile(input);
      if(id && row.pluginId!==id) fail(403,'客户端与插件不匹配');
      const {model='',effort=''}=input;
      if (![model,effort].every(v=>typeof v==='string' && v.length<=256 && !/[\x00-\x1f]/.test(v))) fail(400,'无效的模型或思考强度');
      run('INSERT OR REPLACE INTO client_defaults VALUES(?,?,?,?,?,?)',user,provider,row.carrier,row.accountId,model,effort);
      if(row.requiresSetup) probe(user,input);
      return providers(user);
    }
    if(['install','upload','preview'].includes(action)) {
      const item=catalog.find(p=>p.id===id && p.sha256===sha256 && (!file||p.file===file));
      if(!item || (input.version && item.version!==input.version)) fail(422,'需要可信目录中的独立包摘要及版本');
      let path=files.get(sha256);
      if(input.archive!==undefined) {
        if(typeof input.archive!=='string'||!input.archive) fail(400,'无效包内容');
        const bytes=Buffer.from(input.archive,'base64');
        if(bytes.length>16*1024*1024 || createHash('sha256').update(bytes).digest('hex')!==sha256) fail(422,'本地包摘要不符');
        path=join(staging,sha256+'.tgz');
        if(!existsSync(path)) writeFileSync(path,bytes,{flag:'wx'});
      }
      const checked=inspect(path,item);
      if(action==='upload') {
        if(!input.archive) fail(400,'需要本地文件');
        run('INSERT OR IGNORE INTO local_archives VALUES(?)',sha256);
        files.set(sha256,path);
        return checked;
      }
      if(!exposed(item)) fail(403,'请先校验本地包');
      if(action==='preview') return checked;
      if(item.declarationOnly) return passive(item,'mounted');
      return runtime.install(path,item);
    }
    if (!['enable','disable','uninstall','retry','rollback'].includes(action)) fail(400,'不支持的扩展操作');
    const item=installed().find(p=>p.id===id);
    if(!item) fail(404,'扩展未安装');
    if(sha256 && sha256!==item.sha256) fail(409,'扩展版本已变化');
    if(item.declarationOnly) {
      if(action==='rollback') fail(409,'没有上一版声明');
      if(action==='uninstall'){
        run('DELETE FROM installed_declarations WHERE id=?',id);
        return {id,state:'removed'};
      }
      return passive(item,action==='disable'?'disabled':'mounted');
    }
    const result=await runtime[action==='retry'?'enable':action](id);
    if(action==='uninstall'){
      run('DELETE FROM member_grants WHERE digest=?',item.sha256);
      return {id,state:'removed'};
    }
    return result;
  }
  return {list,manage,operator,claim,provision,providers,profiles,models,probe};
}
