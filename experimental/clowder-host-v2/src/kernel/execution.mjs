import { randomUUID } from 'node:crypto';
import { htmlArtifacts } from './history.mjs';
import { assistantProse } from './assistant-prose.js';
import { readContext } from './compose.mjs';
import { outputBoundary, publicEvent, publicText, toolFrame, toolOutputError } from './stream.mjs';
import { reject, required } from './validation.mjs';

function relayPrompt(original, previous) {
  return original + '\n\n上一位成员的实际回答如下。请基于它完成接力任务。\n' + assistantProse(previous);
}

export function execution({get,run,commit,jobs,delivery,archive,council,validateFollowUp,invoke,drain,abortCanceled,now,timeoutMs}) {
  return function launch(row,{id,scope,member,key,sessionId,attempt,privateTurn,table}) {
    const {teamId,projectId,threadId}=scope;
    const controller=new AbortController();
    const {userId,turnId,originTriggerMessageId}=row;
    const intent=JSON.parse(row.intent);
    const next=row.relay&&intent[intent.indexOf(member.id)+1];
    const timer=setTimeout(()=>settle('timed_out','回复超时'),timeoutMs);
    const job={id,threadId,controller,timer};
    jobs.set(id,job);
    const active=()=>jobs.get(id)===job;
    let seq=get('SELECT coalesce(max(seq),0) AS n FROM message_events WHERE messageId=?',id).n;
    function record(event) {
      run('INSERT INTO message_events VALUES (?,?,?)',id,++seq,JSON.stringify(event));
    }
    let partial='';
    let visible='';
    let observed=false;
    function settle(status,error,result,abortPending=false) {
      if(!active())return;
      jobs.delete(id);
      clearTimeout(timer);
      commit(scope,'response.'+status,()=>{
        if(status==='backoff'){
          delivery.hold(scope,row,id,member.id,attempt,error);
          record(publicEvent({type:'error',result:error}));
          return;
        }
        delivery.finish(id,status,error);
        run("UPDATE input_deliveries SET status='unknown' WHERE responseId=? AND status='submitting'",id);
        run('UPDATE messages SET status=?,error=?,text=? WHERE id=?',status,error,result?.text??visible,id);
        if(!result)record(publicEvent({type:'error',result:error}));
        if(result?.model)record(publicEvent({type:'model',model:result.model,result:result.modelSource}));
        if(result?.usage)record(publicEvent({type:'usage',usage:result.usage}));
        if(result?.sessionId) {
          run(`INSERT INTO `+table+` VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET sessionId=excluded.sessionId`,...key,result.sessionId);
          if(!privateTurn)archive.recordSession(id,key,result.sessionId);
        }
        result?.artifacts.forEach(item=>run('INSERT INTO artifacts VALUES (?,?,?,?)',randomUUID(),id,item.title,item.html));
        if(result&&next)delivery.offer(scope,id,[next]);
        if(!privateTurn)council.settle({scope,row,id,member,status,text:result?.text??visible,error});
      },privateTurn);
      if(status==='timed_out'||abortPending)controller.abort();
      abortCanceled();
      drain(scope);
    }

    function onDelta(chunk,replace=false) {
      if (!active() || typeof chunk!=='string'||(!chunk&&!replace))return;
      observed=true;
      partial=replace?chunk:partial+chunk;
      const output=outputBoundary(partial,true);
      visible=publicText(output.text,true);
      if(output.blocked)return settle('failed',toolOutputError,undefined,true);
      commit(scope,'response.delta',()=>{
        run('UPDATE messages SET text=? WHERE id=?',visible,id);
        record(publicEvent({type:'delta',length:chunk.length}));
      },privateTurn);
    }
    function onEvent(input) {
      if(!active())return;
      if(input?.type==='delta')return onDelta(input.text);
      if(input?.type==='input.read') {
        observed=true;
        if(get('SELECT 1 FROM input_deliveries WHERE id=? AND responseId=?',input.deliveryId,id)) {
          commit(scope,'input.read',()=>run("UPDATE input_deliveries SET status='read' WHERE id=? AND responseId=?",input.deliveryId,id),true);
        }
        return;
      }
      if(['tool.start','tool.result','thinking','usage'].includes(input?.type))observed=true;
      const event=publicEvent(input);
      if(event)commit(scope,'response.event',()=>record(event),privateTurn);
    }
    function onInput(input) {
      if(!active()||job.input||council.owns(turnId))return;
      observed=true;
      job.input=input;
      commit(scope,'input.available',()=>record({type:'input.ready',timestamp:now()}),true);
    }

    async function execute() {
      const privateTo=privateTurn?member.id:undefined;
      for (const id of new Set([originTriggerMessageId,row.requestSource,row.sourceId])) archive.validateSource(scope,id,privateTo);
      if (get('SELECT 1 FROM archive_marks WHERE messageId=? AND editedAt IS NOT NULL',originTriggerMessageId))
        reject(409,'原消息已编辑，请另发新消息');
      const source=readContext(get,projectId,threadId,originTriggerMessageId);
      if(source.followUpFrom)validateFollowUp(scope,source.followUpFrom,member);
      const {context}=source;
      for(const ref of [...context.references,context.replyTo].filter(Boolean))archive.validateSource(scope,ref.id,privateTo);
      if(attempt>1) {
        const first=JSON.parse(get('SELECT body FROM message_details WHERE messageId=?',id).body).request;
        if(Object.entries(first).some(([k,v])=>member[k]!==v))reject(409,'账号或模型已变化，不能重发');
      }
      const resume=!privateTurn&&archive.resumeContext(scope,member);
      if(resume)context.resume=resume;
      const text=row.role==='user'?row.text:relayPrompt(row.text,row.previous);
      const prompt=!privateTurn&&council.owns(turnId)?council.prompt({scope,row,member,text}):
        {text,groupDelivery:!privateTurn&&!row.relay&&intent.length>1};
      const result=await invoke({userId,teamId,projectId,threadId,turnId,member,sessionId,...prompt,...source,
        originTriggerMessageId,deliveryId:id,privateTo,signal:controller.signal,onDelta,onEvent,onInput});
      if(!active())return;
      const output=outputBoundary(required(result?.text||partial,'回复'));
      if(output.blocked){
        visible=publicText(output.text)||visible;
        throw Error(toolOutputError);
      }
      const answer=required(publicText(output.text),'可见回复');
      const artifacts=result?.artifacts?.length?result.artifacts:htmlArtifacts(answer);
      if(!Array.isArray(artifacts)||!artifacts.every(a=>typeof a?.title==='string'&&typeof a.html==='string'))throw Error('无效的作品');
      return {text:answer,artifacts,model:result?.model,modelSource:result?.modelSource,usage:result?.usage,
        sessionId:result?.sessionId?required(result.sessionId,'会话'):null};
    }
    execute().then(result=>settle('completed',null,result),error=>{
      const reason=String(error?.message||error);
      if(toolFrame.test(reason))return settle('failed',toolOutputError);
      const retry=error?.delivery==='not_sent'&&error.retryable===true&&!observed&&attempt<=3;
      settle(retry?'backoff':'failed',publicText(reason).slice(0,4096));
    });
  }
}
