import { requireStoredNativeConsent } from './stored-native-consent.js';

export function requireLegacyNodeReplConsent(
  input: Omit<Parameters<typeof requireStoredNativeConsent>[0], 'directory' | 'prompt'> & { binaryDigest: string },
) {
  return requireStoredNativeConsent({
    ...input,
    directory: 'codex-v2-legacy-node-repl-consents',
    prompt: {
      provider: {
        providerId: 'openai',
        method: 'node_repl/migration',
        requestId: input.fingerprint,
        threadId: input.owner.threadId,
      },
      title: '为此角色保留旧 Node REPL？',
      description: [
        '此角色以前使用了从 Codex 发现的旧 Node REPL 程序。仅为当前属主、角色、项目和此物理工作目录保留该配置。',
        '发布者：OpenAI OpCo, LLC。已验证工具：js、js_add_node_module_dir、js_reset、turn_ended。',
        'NODE_REPL_NODE_PATH 和受信路径决定可运行的程序与代码。CODEX_HOME 和本机管道设置决定可访问的本机账户与桌面能力。',
        '配置值保存在本机，修改任何冻结值都不适用此次批准。',
        '现有启动指纹 ' + input.fingerprint + '。程序 SHA-256 ' + input.binaryDigest + '。',
      ].join('\n'),
      decisions: [
        { id: 'retain', label: '保留这份配置', outcome: 'accept' },
        { id: 'decline', label: '拒绝保留', outcome: 'decline' },
      ],
    },
  });
}
