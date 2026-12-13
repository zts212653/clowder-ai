import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Alternate transports are admitted by the declared launch contract, never by a provider ID.
export function createCliPlan({ plans, payload, env }) {
  const turns = plans.filter(p => p.carrier === 'cli' && p.action === 'startTurn');
  const readonly = turns.find(p => p.mode === 'read_only');
  const turn = readonly ?? turns.find(p => p.carrierFallback);
  const input = turn?.executable.nativeInput;
  if (!input) return { reason: '没有声明可用的受限 CLI 计划' };
  if (input.effectGuard) return { reason: 'CLI 需要尚未提供的受控工具执行环境' };
  const open = plans.find(p => p.carrier === 'cli' && p.action === 'openSession' &&
    (readonly ? p.mode === 'read_only' : p.carrierFallback));
  const directory = input.nativeConfiguration?.overrideEnvironment;
  const accountSlots = plans.find(p => p.executable.nativeInput?.command === input.command &&
    p.executable.nativeInput.accountModels)?.executable.nativeInput.accountSlots;
  const managed = readonly && input.workspaceInstructions && accountSlots;
  if (!open || !input.recordPreparedInput || (!managed && !(turn.carrierFallback && directory && input.nativeSettings))) {
    return { reason: '没有匹配的只读启动与输入核验计划' };
  }
  if (managed && (payload.accountMode !== 'api_key' ||
    ![accountSlots.apiKey, accountSlots.endpoint].every(key => open.credentialEnv?.includes(key) && env[key]))) {
    return { reason: '受限 CLI 尚未绑定模型网关' };
  }
  if (directory && (!/^[A-Z0-9_]+_HOME$/.test(directory) || !env[directory] ||
    (payload.accountMode && payload.accountMode !== 'native'))) return { reason: 'CLI 需要独立的本机配置目录' };
  return {
    // A fallback plan has no read_only suffix. Its isolated profile controls available tools.
    readOnly: !!readonly,
    configure(selected, data) {
      if ((selected !== turn && selected !== open) || payload.server) throw Error('当前受限 CLI 不允许此启动计划或外接工具');
      data.readOnly = true;
      if (directory) {
        data.role = payload.memberId;
        data.brand = { displayName: 'Clowder' };
        data.profileHome = data.nativeConfigurationHome = env[directory];
        return;
      }
      if (selected === open) return;
      const match = /^([\w.-]+)\/([\w./:-]+)$/.exec(data.model);
      if (!match || !/^[\w-]+$/.test(input.command)) throw Error('缺少受管模型标识');
      const [, provider, model] = match;
      // The read-only helper deliberately replaces XDG_CONFIG_HOME. Bind only the selected
      // provider there, referring to worker-scoped environment slots, never copying a key.
      const root = join(data.runHome, 'restricted', input.command);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const route = { npm: '@ai-sdk/openai-compatible', models: { [model]: { name: model } },
        options: { apiKey: '{env:' + accountSlots.apiKey + '}', baseURL: '{env:' + accountSlots.endpoint + '}' } };
      writeFileSync(join(root, input.command + '.json'), JSON.stringify({ autoupdate: false, share: 'disabled',
        model: data.model, small_model: data.model, provider: { [provider]: route } }), { flag: 'wx', mode: 0o600 });
    },
    verify(prepared) {
      if (!directory) return prepared === payload.instructions;
      // The helper verifies the L0 fingerprint itself when resuming. No new agent file follows.
      if (payload.sessionId) return prepared === undefined;
      const marker = '\n---\n\n${base_prompt}\n\n';
      return prepared?.startsWith('---\nname: ') && prepared.slice(prepared.indexOf(marker)) === marker + payload.instructions.trim() + '\n';
    },
  };
}
