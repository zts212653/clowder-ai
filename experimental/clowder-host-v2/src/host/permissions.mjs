import { randomUUID } from 'node:crypto';
import { externalPrograms, sha } from './external.mjs';

function fail(status,message) { throw Object.assign(Error(message),{status}); }
const binding = ({provider,carrier,accountId})=>JSON.stringify([provider,carrier,accountId]);
const key = item => item.kind+'\n'+item.name+'\n'+item.sha256;

export function permissions({sql:{db,run,all},kernel,runtime,folder,receipt}) {
  const external=externalPrograms(folder,receipt);
  db.exec(`CREATE TABLE IF NOT EXISTS project_capabilities(
      owner TEXT,projectId TEXT,kind TEXT,name TEXT,digest TEXT,descriptor TEXT,PRIMARY KEY(owner,projectId,kind,name));
    CREATE TABLE IF NOT EXISTS member_grants(
      owner TEXT,threadId TEXT,memberId TEXT,binding TEXT,kind TEXT,name TEXT,digest TEXT,revision TEXT,
      PRIMARY KEY(owner,threadId,memberId,kind,name));
    CREATE TRIGGER IF NOT EXISTS invalidate_rebound_grants AFTER UPDATE OF provider,carrier,accountId ON member_bindings
      WHEN OLD.provider<>NEW.provider OR OLD.carrier<>NEW.carrier OR OLD.accountId<>NEW.accountId
      BEGIN
        DELETE FROM member_grants WHERE owner=OLD.userId AND memberId=OLD.memberId
          AND threadId IN (SELECT id FROM threads WHERE teamId=OLD.teamId);
      END;`);
  function read(user,threadId) {
    const thread=kernel.snapshot(user,threadId,'write');
    const builtin=[
      ...runtime.tools().map(t=>({...t,kind:'tool',sha256:t.ownerSha256})),
      ...runtime.skills().map(s=>({...s,name:s.id,kind:'skill',contentSha256:s.sha256,sha256:s.ownerSha256})),
    ];
    const custom=all('SELECT kind,name,digest AS sha256,descriptor FROM project_capabilities WHERE owner=? AND projectId=?',
      user,thread.projectId).map(({descriptor,...row})=>({...JSON.parse(descriptor),...row,callable:true}));
    const items=[...builtin,...custom];
    if(new Set(items.map(i=>i.name)).size!==items.length) fail(409,'工具或技能存在同名冲突');
    const grants=all(`SELECT memberId,binding,kind,name,digest AS sha256,revision FROM member_grants
      WHERE owner=? AND threadId=?`,user,threadId).filter(g=>
      thread.members.some(m=>m.id===g.memberId && binding(m)===g.binding) && items.some(i=>key(i)===key(g)));
    return {thread,items,grants};
  }
  function list(user,threadId) {
    const {items,grants}=read(user,threadId);
    return {skills:items.filter(i=>i.kind==='skill').map(({text,...s})=>s),tools:items.filter(i=>i.kind==='tool'),
      grants:grants.map(({binding,revision,...g})=>g),catalog:external.catalog};
  }
  function authorize({userId,threadId,member}) {
    const {grants,items,thread}=read(userId,threadId);
    const current=thread.members.find(m=>m.id===member.id);
    if(!current || binding(member)!==binding(current)) fail(403,'成员授权已变更');
    const allowed=grants.filter(g=>g.memberId===member.id);
    const selected=items.filter(i=>allowed.some(g=>key(g)===key(i)));
    const assertCurrent=()=>{
      const next=read(userId,threadId);
      if(!next.thread.members.some(m=>m.id===member.id && binding(m)===binding(current)) ||
          !allowed.every(g=>next.grants.some(n=>n.revision===g.revision))) fail(403,'授权已撤回');
    };
    const extensions=selected.filter(i=>i.callable).map(item=>{
      const {name,sha256}=item;
      return {id:'project.'+name,sha256,
        skills:item.kind==='skill'?[{id:name,description:item.description,text:item.text,triggers:['/'+name],sha256}]:[],
        tools:item.kind==='tool'?[{name,description:item.description,inputSchema:item.inputSchema,readOnly:item.readOnly}]:[],
        async call(tool,args,caller,team,signal) {
          assertCurrent();
          if(caller.userId!==userId || caller.threadId!==threadId || caller.catId!==member.id || tool.name!==name) fail(403,'调用方不匹配');
          return external.exchange(name,sha256,args,signal);
        }};
    });
    return {toolNames:selected.filter(i=>i.kind==='tool').map(t=>t.name),
      skillIds:selected.filter(i=>i.kind==='skill').map(t=>t.name),extensions,assertCurrent};
  }
  async function change(user,input) {
    const {threadId,memberId,action,name,kind,sha256}=input;
    if(!threadId || !['tool','skill'].includes(kind) || typeof name!=='string' ||
       !/^[a-zA-Z0-9_][\w.-]{0,127}$/.test(name) || name==='clowder_read_skill') fail(400,'无效的工具或技能');
    const {thread,items,grants}=read(user,threadId);
    if(action==='publish') {
      if(items.some(i=>i.name===name && (!i.callable || i.kind!==kind))) fail(409,'已存在同名工具或技能');
      let item,digest;
      if(kind==='skill') {
        const {text,description=''}=input;
        if(typeof text!=='string' || !text.trim() || text.length>64000 ||
           typeof description!=='string' || description.length>512) fail(400,'无效的技能文档');
        item={id:name,text,description,source:'Project'};
        digest=sha(text);
      } else {
        const catalog=external.catalog.find(t=>t.name===name && t.sha256===sha256);
        if(!catalog) fail(403,'无此受控 MCP');
        const remote=await external.exchange(name,sha256);
        item={...remote,version:catalog.version,source:'MCP · stdio'};
        digest=sha256;
      }
      kernel.snapshot(user,threadId,'write');
      run('INSERT OR REPLACE INTO project_capabilities VALUES(?,?,?,?,?,?)',user,thread.projectId,kind,name,digest,JSON.stringify(item));
      run(`DELETE FROM member_grants WHERE owner=? AND kind=? AND name=? AND digest<>?
        AND threadId IN (SELECT id FROM threads WHERE projectId=?)`,user,kind,name,digest,thread.projectId);
      return {name,kind,sha256:digest};
    }
    const member=thread.members.find(m=>m.id===memberId);
    if(!member) fail(403,'目标成员不属于当前会话');
    const item=items.find(i=>key(i)===key(input));
    if(!item) fail(403,'版本失效或没有授权');
    if(action==='grant') {
      run('INSERT OR REPLACE INTO member_grants VALUES(?,?,?,?,?,?,?,?)',user,threadId,memberId,binding(member),kind,name,sha256,randomUUID());
    } else if(action==='revoke') {
      run('DELETE FROM member_grants WHERE owner=? AND threadId=? AND memberId=? AND kind=? AND name=? AND digest=?',
        user,threadId,memberId,kind,name,sha256);
    } else if(action==='call') {
      if(!item.callable || !grants.some(g=>g.memberId===memberId && key(g)===key(item))) fail(403,'尚未授权此成员');
      const check=authorize({userId:user,threadId,member});
      const result=kind==='skill'?item.text:await external.exchange(name,sha256,input.args??{});
      check.assertCurrent();
      return {result};
    } else fail(400,'无效授权操作');
    receipt({kind:'access.'+action,memberId,threadId,name,sha256,at:Date.now()});
    return {action,name,kind,sha256};
  }
  return {list,change,authorize};
}
