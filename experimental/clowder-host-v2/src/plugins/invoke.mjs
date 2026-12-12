import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './package.mjs';

export async function invokeAgent({ input, provider, extensions, request, snapshot, receipt, root }) {
  const { userId, teamId, projectId, threadId, member, originTriggerMessageId, turnId, sessionId, text, signal, onDelta } = input;
  const identity = digest(JSON.stringify([userId, teamId, projectId, threadId, member.id,
    member.provider, provider.carrier, member.accountId]));
  const workspace = join(root, 'workspaces', identity);
  mkdirSync(workspace, { recursive: true });
  const base = [
    '你是协作会话中的成员 ' + member.name + '。直接回答当前用户，遵循接力任务中前一位成员的成果。',
    '需要生成 HTML 作品时，请在回复中用一个完整的三反引号 html 代码块输出可离线打开的单文件作品，保留用户标记。',
    '请勿运行命令、访问文件、操作浏览器或读取本机历史。可以使用本轮提供的协作工具。',
  ];
  const caller = { userId, threadId, catId: member.id, originTriggerMessageId };
  const emit = event => receipt(event.kind, { ...event, turnId, memberId: member.id, provider: provider.id });
  const bridge = extensions.length && await import('./bridge.mjs').then(({ connectTools }) =>
    connectTools({ extensions, caller, team: snapshot(userId, threadId, 'write'), emit, signal }));
  try {
    const instructions = [...base, bridge?.instructions].filter(Boolean).join('\n');
    return await request('invoke', { ...provider, memberId: member.id, workspace, turnId, sessionId, text,
      server: bridge?.server, toolNames: bridge?.toolNames, instructions }, { signal, onDelta, timeoutMs: 0 });
  } finally {
    if (bridge) await bridge.close();
  }
}
