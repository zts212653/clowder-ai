import { prepareContext } from './context.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './package.mjs';

export async function invokeAgent({ input, provider, contextCarrier, extensions, request, snapshot, receipt, root, config = {}, observed }) {
  const { userId, teamId, projectId, threadId, member, originTriggerMessageId, turnId, sessionId, text,
    signal, onDelta, assertCurrent, context = {}, attachments = [] } = input;
  const identity = digest(JSON.stringify([userId, teamId, projectId, threadId, member.id,
    member.provider, provider.carrier, member.accountId, ...(input.privateTo ? ['private'] : [])]));
  const workspace = join(root, 'workspaces', identity);
  mkdirSync(workspace, { recursive: true });
  // Some native clients compare an exact identity fingerprint on resume.
  // Keep the role stable and use their declared append channel for each turn.
  const split = contextCarrier === 'print_sdk' && provider.carrier === 'cli';
  const role = [
    '你是协作会话中的成员。' + (split ? '这是一场只读聊天。' : '本地工作区只读。') +
      '用自然语言交流，用户的请求在对话内完成。',
    '可使用本轮提供的项目规则、会话来源、资料和已授权的技能来回答。用户询问自己说过什么时只引用其消息正文。不得披露工具启动参数、内部环境说明、本机路径或凭据。',
    '需要生成 HTML 作品时，请在回复中用一个完整的三反引号 html 代码块输出可离线打开的单文件作品，保留用户标记。',
    '请勿运行命令、访问文件、操作浏览器或读取本机历史。无需写入或提交本地计划，也不要展示工作区或权限模式。需要澄清时用一句自然语言直接提问。',
  ].filter(Boolean).join('\n');
  const turn = [
    '你在本轮的名字是 ' + member.name + '。',
    member.description && '角色说明：' + member.description,
    input.responseFormat ?? '直接回答当前用户。当前是普通对话，不沿用先前的分工或协作指令。' +
      '如果只是日常寒暄，请用一句自然的话回应，无需解释权限、工作模式或介绍开发流程。',
    split && extensions.length && '本地工作区只读。对话内的应用操作还须符合用户请求和本轮授权清单。',
    extensions.length ? '只能使用本轮提供的协作工具。' : '本轮没有可用工具。只回复正文，不输出工具调用、文件操作或过程记录。',
    input.groupDelivery && '本条请以收件人本人身份独立作答。之前的主持或分工只适用于先前的任务，此处只返回用户要求的内容。',
    input.privateTo && '这是单独的私聊。按当前要求直接给出可供复制的答复，引用仅作背景，注意区分总量和单份数量。缺少必要信息时先向用户确认。',
  ].filter(Boolean).join('\n');
  const instructions = split ? role : role + '\n' + turn;
  const caller = { userId, threadId, catId: member.id, originTriggerMessageId };
  const emit = event => receipt?.(event.kind, { ...event, turnId, deliveryId:input.deliveryId, memberId: member.id, provider: provider.id });
  const bridge = extensions.length && await import('./bridge.mjs').then(({ connectTools }) => {
    const { name, messages, members } = snapshot(userId, threadId, 'write');
    const team = { id: threadId, name,
      members: members.map(({ id, name, model, provider, carrier, accountId, available }) =>
        ({ id, name, model, provider, carrier, accountId, available })),
      messages: messages.filter(m => m.id === originTriggerMessageId)
        .map(({ id, role, text, timestamp, userId }) => ({ id, role, text, timestamp, userId })),
    };
    return connectTools({ extensions, caller, team, emit, signal, assertCurrent });
  });
  try {
    await assertCurrent?.();
    const model = member.model || config.model || config.nativeModel;
    const effort = member.effort || config.effort;
    const images = attachments.filter(a => a.type.startsWith('image/'));
    const files = attachments.filter(a => !images.includes(a)).map(({ name, type, data }) => {
      if (!/^text\/|^application\/(?:json|xml|[a-z]+[+]json)$/.test(type)) throw Error('此载体只接收文本或图片附件');
      return { name, type, text: Buffer.from(data.slice(data.indexOf(',') + 1), 'base64').toString('utf8') };
    });
    const prepared=input.context ? await prepareContext(input,files) : {sources:[],clipped:0};
    const delivery = input.groupDelivery && '普通群发：应用已向各位收件人分别投递。@ 只表示收件人。你是群聊成员 ' +
      JSON.stringify(member.name) + '，请独立回答。下面的消息就是用户的全部请求。只写一条直接发给用户的聊天消息，遵循正文要求的语言和格式。日常寒暄只需一句简短回礼，到此结束，无需另询任务。';
    if (delivery) prepared.sources.push({kind:'group-delivery',digest:digest(delivery)});
    const direct = !delivery && input.context && !input.responseFormat && !bridge &&
      '即时聊天：你是成员 '+JSON.stringify(member.name)+'，请将答复直接写在对话里，按原文要求的语言和格式提供成品。需要澄清时直接写出问题。';
    if (direct) prepared.sources.push({kind:'direct-delivery',digest:digest(direct)});
    const supplemental = [prepared.preamble,bridge?.instructions,delivery || direct].filter(Boolean);
    const prompt = [...supplemental,supplemental.length ? '用户正文：\n'+text : text,prepared.addendum].filter(Boolean).join('\n\n');
    const onEvent = item => { observed?.(item); input.onEvent?.(item); };
    emit({ kind: 'agent.context', carrier: provider.carrier, roleSha256: digest(instructions), promptSha256: digest(prompt),
      ...(split && {appendSha256:digest(turn)}),
      responseFormatSha256: input.responseFormat && digest(input.responseFormat),
      model, effort, images: images.length, attachments: attachments.length, references: context.references?.length ?? 0,
      sources:prepared.sources,clipped:prepared.clipped,delivery:'prepared' });
    const detail=prepared.sources.map(s=>s.word || (s.kind+(s.skipped?' 跳过 '+s.skipped:''))).join(' · ');
    onEvent({ type:'context',truncated:prepared.clipped>0,result:'已准备 '+detail+' · 引用 '+(context.references?.length??0)+
      ' · 附件 '+attachments.length+(prepared.clipped?' · 已压缩摘录 '+prepared.clipped:'') });
    return await request('invoke', { id: provider.id, carrier: provider.carrier, memberId: member.id,
      accountId: provider.accountId, accountMode: config.accountMode, model, effort,
      defaults: { model: config.nativeModel || provider.configuredModel, effort: provider.configuredEffort }, workspace, turnId, sessionId, text: prompt, images,
      server: bridge?.server, toolNames: bridge?.toolNames, instructions, ...(split && {turnInstructions:turn}), deliveryId:input.deliveryId },
    { signal, onDelta, onEvent, onInput:input.onInput, timeoutMs: 0 });
  } finally {
    if (bridge) await bridge.close();
  }
}
