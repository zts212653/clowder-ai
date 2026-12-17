'use client';

import { CORE_COMMANDS, deploymentDefaults } from '@cat-cafe/shared';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useSettingsReadingEntry } from '@/components/shell/useSettingsSourceReturn';
import { type ChatMessage as ChatMessageData, useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { getUserId } from '@/utils/userId';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ConfigSnapshot = any;

export function isCommandInvocation(input: string, command: string): boolean {
  if (!input.startsWith(command)) return false;
  if (input.length === command.length) return true;
  return /\s/.test(input.charAt(command.length));
}

/** Format ConfigSnapshot into readable multi-line text for /config display */
function formatConfigForDisplay(config: ConfigSnapshot): string {
  const lines: string[] = [`[配置] ${deploymentDefaults.brand.displayName} 运行配置`, ''];

  // Per-cat capacity truth (#1208: no independent prompt-policy knobs)
  if (config.perCatCapacities) {
    lines.push('Per-Cat Context Capacity');
    for (const [catId, entry] of Object.entries(config.perCatCapacities)) {
      const e = entry as {
        windowTokens: number;
        inputCeilingTokens: number;
        source: string;
        actionable: boolean;
      };
      const window = (e.windowTokens / 1000).toFixed(0);
      const ceil = (e.inputCeilingTokens / 1000).toFixed(0);
      const tag = e.source === 'unresolved' ? ' [unresolved]' : e.actionable ? '' : ` [${e.source}]`;
      lines.push(`  ${catId}: window ${window}k, input ceiling ${ceil}k${tag}`);
    }
    lines.push('');
  }

  if (config.cli) {
    lines.push('CLI');
    lines.push(`  超时: ${config.cli.timeoutMs / 1000}s`);
    lines.push(`  强制终止: ${config.cli.killGraceMs / 1000}s`);
    lines.push('');
  }

  if (config.storage) {
    lines.push('存储');
    lines.push(`  消息 TTL: ${config.storage.messageTTL}`);
    lines.push(`  对话 TTL: ${config.storage.threadTTL}`);
    lines.push(`  任务 TTL: ${config.storage.taskTTL}`);
    lines.push(`  最大消息数: ${config.storage.maxMessages}`);
    lines.push(`  最大对话数: ${config.storage.maxThreads}`);
    lines.push('');
  }

  if (config.upload) {
    lines.push('上传');
    lines.push(`  最大文件: ${config.upload.maxFileSize}`);
    lines.push(`  最大数量: ${config.upload.maxFiles}`);
    lines.push('');
  }

  if (config.server) {
    lines.push('服务器');
    lines.push(`  地址: ${config.server.host}:${config.server.port}`);
    lines.push(`  存储: ${config.server.redis === 'connected' ? 'Redis' : '内存'}`);
    lines.push('');
  }

  if (config.cats) {
    lines.push('猫猫配置');
    for (const [id, cat] of Object.entries(config.cats)) {
      const c = cat as { displayName: string; clientId: string; model: string; mcpSupport: boolean };
      lines.push(`  ${c.displayName} (${id}): ${c.clientId}/${c.model} ${c.mcpSupport ? '[MCP]' : ''}`);
    }
    lines.push('');
  }

  if (config.a2a) {
    lines.push('A2A 猫猫互调');
    lines.push(`  启用: ${config.a2a.enabled ? '是' : '否'}`);
    lines.push(`  最大深度: ${config.a2a.maxDepth}`);
    lines.push('');
  }

  if (config.governance) {
    lines.push('治理 (4-D-lite)');
    lines.push(`  降级策略: ${config.governance.degradationEnabled ? '启用' : '禁用'}`);
    lines.push(`  Done 超时: ${config.governance.doneTimeoutMs / 1000}s`);
    lines.push(`  心跳间隔: ${config.governance.heartbeatIntervalMs / 1000}s`);
    lines.push('');
  }

  if (config.deliberate) {
    lines.push('两轮思考 (4-E)');
    lines.push(`  状态: ${config.deliberate.status === 'types_only' ? '类型预埋' : '已实现'}`);
  }

  return lines.join('\n');
}

/**
 * Hook for processing chat commands (e.g., /config).
 * Returns true if the input was a command that was handled.
 */
export function useChatCommands() {
  const router = useRouter();
  const captureSettingsOrigin = useSettingsReadingEntry();
  const { addMessageToThread } = useChatStore(useShallow((s) => ({ addMessageToThread: s.addMessageToThread })));
  const processCommand = useCallback(
    async (input: string, overrideThreadId?: string): Promise<boolean> => {
      const trimmed = input.trim();
      // Capture once before any await. Every command-side completion must remain
      // bound to the thread that initiated the command, even after navigation.
      const threadId = overrideThreadId ?? useChatStore.getState().currentThreadId;
      const getThreadId = () => threadId;
      const addMessageForThread = (message: ChatMessageData) => {
        addMessageToThread(threadId, message);
      };
      const addSystemError = (content: string) => {
        addMessageForThread({
          id: `err-${Date.now()}`,
          type: 'system',
          variant: 'error',
          content,
          timestamp: Date.now(),
        });
      };
      // /help — show available commands as system message
      if (trimmed === '/help') {
        addMessageForThread({
          id: `help-${Date.now()}`,
          type: 'system',
          variant: 'info',
          content: [
            '**可用命令**',
            '`/config set <key> <value>` — 热更新配置',
            '`/config` — 打开设置页面',
            '`/help` — 显示此帮助',
          ].join('\n'),
          timestamp: Date.now(),
        });
        return true;
      }

      // /config command — open settings or hot-update
      if (isCommandInvocation(trimmed, '/config')) {
        const configArgs = trimmed.slice('/config'.length).trim();

        // /config (no args) — navigate to Settings page
        if (!configArgs) {
          captureSettingsOrigin();
          router.push('/settings?s=system');
          return true;
        }

        addMessageForThread({
          id: `user-${Date.now()}`,
          type: 'user',
          content: trimmed,
          timestamp: Date.now(),
        });

        // /config set <key> <value> — hot-update (F4)
        if (configArgs.startsWith('set ')) {
          const parts = configArgs.slice(4).trim().split(/\s+/, 2);
          if (parts.length < 2) {
            addSystemError('用法: /config set <key> <value>\n可更新: cli.timeoutMs, a2a.maxDepth');
            return true;
          }
          try {
            const res = await apiFetch(`/api/config`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: parts[0], value: parts[1] }),
            });
            if (!res.ok) {
              const body = await res.json().catch(() => null);
              throw new Error(body?.error ?? `Server error: ${res.status}`);
            }
            const data = await res.json();
            addMessageForThread({
              id: `config-${Date.now()}`,
              type: 'system',
              variant: 'info',
              content: `[已更新] ${parts[0]} = ${parts[1]}\n\n${formatConfigForDisplay(data.config)}`,
              timestamp: Date.now(),
            });
          } catch (err) {
            addSystemError(`配置更新失败: ${err instanceof Error ? err.message : 'Unknown'}`);
          }
          return true;
        }

        // Other /config subcommands (unknown) — show usage hint
        addMessageForThread({
          id: `err-${Date.now()}`,
          type: 'system',
          variant: 'error',
          content: `未知 /config 子命令: ${configArgs}\n用法: /config 或 /config set <key> <value>`,
          timestamp: Date.now(),
        });
        return true;
      }

      // /signals family — inbox/search/sources/stats
      if (isCommandInvocation(trimmed, '/signals')) {
        const signalArgs = trimmed.slice('/signals'.length).trim();

        addMessageForThread({
          id: `user-${Date.now()}`,
          type: 'user',
          content: trimmed,
          timestamp: Date.now(),
        });

        if (!signalArgs || signalArgs === 'inbox') {
          try {
            const res = await apiFetch('/api/signals/inbox?limit=20');
            if (!res.ok) throw new Error(`Server error: ${res.status}`);
            const data = (await res.json()) as {
              items: Array<{ id: string; title: string; source: string; tier: number; fetchedAt: string }>;
            };

            if (data.items.length === 0) {
              addMessageForThread({
                id: `signals-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: 'Signals inbox is empty',
                timestamp: Date.now(),
              });
            } else {
              const lines = data.items.map((item) => `- [${item.id}] ${item.title} (${item.source}/T${item.tier})`);
              addMessageForThread({
                id: `signals-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: `Signals inbox (${data.items.length})\n${lines.join('\n')}`,
                timestamp: Date.now(),
              });
            }
          } catch (err) {
            addMessageForThread({
              id: `err-${Date.now()}`,
              type: 'system',
              content: `Signals inbox 请求失败: ${err instanceof Error ? err.message : 'Unknown'}`,
              timestamp: Date.now(),
            });
          }
          return true;
        }

        if (signalArgs.startsWith('search ')) {
          const query = signalArgs.slice('search '.length).trim();
          if (!query) {
            addMessageForThread({
              id: `err-${Date.now()}`,
              type: 'system',
              content: '用法: /signals search <query>',
              timestamp: Date.now(),
            });
            return true;
          }

          try {
            const res = await apiFetch(`/api/signals/search?q=${encodeURIComponent(query)}&limit=20`);
            if (!res.ok) throw new Error(`Server error: ${res.status}`);
            const data = (await res.json()) as {
              total: number;
              items: Array<{ id: string; title: string; source: string; tier: number }>;
            };

            if (data.items.length === 0) {
              addMessageForThread({
                id: `signals-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: `No signal article matched query: ${query}`,
                timestamp: Date.now(),
              });
            } else {
              const lines = data.items.map((item) => `- [${item.id}] ${item.title} (${item.source}/T${item.tier})`);
              addMessageForThread({
                id: `signals-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: `Signal search results (${data.total})\n${lines.join('\n')}`,
                timestamp: Date.now(),
              });
            }
          } catch (err) {
            addMessageForThread({
              id: `err-${Date.now()}`,
              type: 'system',
              content: `Signals search 请求失败: ${err instanceof Error ? err.message : 'Unknown'}`,
              timestamp: Date.now(),
            });
          }
          return true;
        }

        if (signalArgs === 'stats') {
          try {
            const res = await apiFetch('/api/signals/stats');
            if (!res.ok) throw new Error(`Server error: ${res.status}`);
            const data = (await res.json()) as {
              todayCount: number;
              weekCount: number;
              unreadCount: number;
            };

            addMessageForThread({
              id: `signals-${Date.now()}`,
              type: 'system',
              variant: 'info',
              content: `Signals stats: today=${data.todayCount}, week=${data.weekCount}, unread=${data.unreadCount}`,
              timestamp: Date.now(),
            });
          } catch (err) {
            addMessageForThread({
              id: `err-${Date.now()}`,
              type: 'system',
              content: `Signals stats 请求失败: ${err instanceof Error ? err.message : 'Unknown'}`,
              timestamp: Date.now(),
            });
          }
          return true;
        }

        if (signalArgs.startsWith('sources')) {
          const sourceArgs = signalArgs.slice('sources'.length).trim();
          if (!sourceArgs) {
            try {
              const res = await apiFetch('/api/signals/sources');
              if (!res.ok) throw new Error(`Server error: ${res.status}`);
              const data = (await res.json()) as {
                sources: Array<{ id: string; enabled: boolean; tier: number; fetch: { method: string } }>;
              };

              const lines = data.sources.map((source) => {
                const state = source.enabled ? 'enabled' : 'disabled';
                return `- ${source.id} (${state}, T${source.tier}, ${source.fetch.method})`;
              });
              addMessageForThread({
                id: `signals-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: `Signal sources (${data.sources.length})\n${lines.join('\n')}`,
                timestamp: Date.now(),
              });
            } catch (err) {
              addMessageForThread({
                id: `err-${Date.now()}`,
                type: 'system',
                content: `Signals sources 请求失败: ${err instanceof Error ? err.message : 'Unknown'}`,
                timestamp: Date.now(),
              });
            }
            return true;
          }

          const parts = sourceArgs.split(/\s+/);
          if (parts.length !== 2 || (parts[1] !== 'on' && parts[1] !== 'off')) {
            addMessageForThread({
              id: `err-${Date.now()}`,
              type: 'system',
              content: '用法: /signals sources [sourceId on|off]',
              timestamp: Date.now(),
            });
            return true;
          }

          const sourceId = parts[0];
          const enabled = parts[1] === 'on';

          try {
            const res = await apiFetch(`/api/signals/sources/${encodeURIComponent(sourceId)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled }),
            });
            if (!res.ok) throw new Error(`Server error: ${res.status}`);
            const data = (await res.json()) as { source: { id: string; enabled: boolean } };

            addMessageForThread({
              id: `signals-${Date.now()}`,
              type: 'system',
              variant: 'info',
              content: `Signal source updated: ${data.source.id} ${data.source.enabled ? 'enabled' : 'disabled'}`,
              timestamp: Date.now(),
            });
          } catch (err) {
            addMessageForThread({
              id: `err-${Date.now()}`,
              type: 'system',
              content: `Signals source update 失败: ${err instanceof Error ? err.message : 'Unknown'}`,
              timestamp: Date.now(),
            });
          }
          return true;
        }

        addMessageForThread({
          id: `err-${Date.now()}`,
          type: 'system',
          content:
            '用法: /signals [inbox] | /signals search <query> | /signals sources [sourceId on|off] | /signals stats',
          timestamp: Date.now(),
        });
        return true;
      }

      // /tasks extract [N] — extract tasks from conversation
      if (trimmed.startsWith('/tasks extract')) {
        const rest = trimmed.slice('/tasks extract'.length).trim();
        const messageCount = rest ? parseInt(rest, 10) : undefined;

        addMessageForThread({
          id: `user-${Date.now()}`,
          type: 'user',
          content: trimmed,
          timestamp: Date.now(),
        });

        addMessageForThread({
          id: `sysinfo-extract-${Date.now()}`,
          type: 'system',
          variant: 'info',
          content: '[检索] 正在从对话中提取任务...',
          timestamp: Date.now(),
        });

        try {
          const threadId = getThreadId();
          const res = await apiFetch(`/api/commands/extract-tasks`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              threadId,
              userId: getUserId(),
              ...(messageCount && !Number.isNaN(messageCount) ? { messageCount } : {}),
            }),
          });

          if (!res.ok) throw new Error(`Server error: ${res.status}`);
          const data = (await res.json()) as { count: number; degraded: boolean; reason?: string };

          if (data.count === 0) {
            addMessageForThread({
              id: `extract-result-${Date.now()}`,
              type: 'system',
              variant: 'info',
              content: '[任务] 未找到可提取的任务',
              timestamp: Date.now(),
            });
          } else {
            const degradeNote = data.degraded ? ` (模式匹配: ${data.reason ?? '未知'})` : '';
            addMessageForThread({
              id: `extract-result-${Date.now()}`,
              type: 'system',
              variant: 'info',
              content: `[已提取] ${data.count} 个任务${degradeNote}`,
              timestamp: Date.now(),
            });
          }
        } catch (err) {
          addSystemError(`任务提取失败: ${err instanceof Error ? err.message : 'Unknown'}`);
        }
        return true;
      }

      // ── /vote — F079 Voting System ──
      if (isCommandInvocation(trimmed, '/vote')) {
        const voteArgs = trimmed.slice('/vote'.length).trim();

        addMessageForThread({
          id: `user-${Date.now()}`,
          type: 'user',
          content: trimmed,
          timestamp: Date.now(),
        });

        // /vote end — close current vote
        if (voteArgs === 'end' || voteArgs === 'close') {
          try {
            const threadId = getThreadId();
            const res = await apiFetch(`/api/threads/${encodeURIComponent(threadId)}/vote`, {
              method: 'DELETE',
            });
            if (res.status === 404) {
              addMessageForThread({
                id: `vote-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: '当前没有活跃投票',
                timestamp: Date.now(),
              });
            } else if (!res.ok) {
              throw new Error(`Server error: ${res.status}`);
            } else {
              const data = await res.json();
              const r = data.result;
              // Use backend tally (works for both anonymous and named votes)
              const tallyObj = r.tally as Record<string, number> | undefined;
              const tallyText = tallyObj
                ? Object.entries(tallyObj)
                    .map(([opt, count]) => `  ${opt}: ${count} 票`)
                    .join('\n')
                : '  (无投票)';
              addMessageForThread({
                id: `vote-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: `投票已结束: ${r.question}\n${tallyText}`,
                timestamp: Date.now(),
              });
            }
          } catch (err) {
            addSystemError(`投票操作失败: ${err instanceof Error ? err.message : 'Unknown'}`);
          }
          return true;
        }

        // /vote status — query current vote
        if (voteArgs === 'status') {
          try {
            const threadId = getThreadId();
            const res = await apiFetch(`/api/threads/${encodeURIComponent(threadId)}/vote`);
            if (!res.ok) throw new Error(`Server error: ${res.status}`);
            const data = await res.json();
            if (data.vote) {
              const v = data.vote;
              // Use voteCount from backend (anonymous) or compute from votes (named)
              const voteCount = v.voteCount ?? Object.keys(v.votes).length;
              addMessageForThread({
                id: `vote-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: `当前投票: ${v.question}\n选项: ${v.options.join(' | ')}\n已投: ${voteCount} 票 | ${v.anonymous ? '匿名' : '实名'}\n截止: ${new Date(v.deadline).toLocaleTimeString()}`,
                timestamp: Date.now(),
              });
            } else {
              addMessageForThread({
                id: `vote-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: '当前没有活跃投票\n用法: /vote <问题> <选项1> <选项2> [--anonymous] [--timeout 120]',
                timestamp: Date.now(),
              });
            }
          } catch (err) {
            addSystemError(`查询投票失败: ${err instanceof Error ? err.message : 'Unknown'}`);
          }
          return true;
        }

        // /vote cast <option> — cast a vote
        if (voteArgs.startsWith('cast ')) {
          const option = voteArgs.slice('cast '.length).trim();
          try {
            const threadId = getThreadId();
            const res = await apiFetch(`/api/threads/${encodeURIComponent(threadId)}/vote`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ option }),
            });
            if (res.status === 404) {
              addMessageForThread({
                id: `vote-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: '当前没有活跃投票',
                timestamp: Date.now(),
              });
            } else if (res.status === 400) {
              const data = await res.json();
              addMessageForThread({
                id: `vote-${Date.now()}`,
                type: 'system',
                variant: 'error',
                content: `投票失败: ${data.error ?? '无效选项'}`,
                timestamp: Date.now(),
              });
            } else if (!res.ok) {
              throw new Error(`Server error: ${res.status}`);
            } else {
              addMessageForThread({
                id: `vote-${Date.now()}`,
                type: 'system',
                variant: 'info',
                content: `已投票: ${option}`,
                timestamp: Date.now(),
              });
            }
          } catch (err) {
            addSystemError(`投票失败: ${err instanceof Error ? err.message : 'Unknown'}`);
          }
          return true;
        }

        // Phase 2: /vote (no args or with start args) → open VoteConfigModal
        useChatStore.getState().setShowVoteModal(true);
        return true;
      }

      const name = trimmed.split(/\s/, 1)[0];
      if (name.startsWith('/') && !CORE_COMMANDS.some((c) => c.name === name) && typeof window !== 'undefined') {
        try {
          return (
            (await window.clowderChat?.emit?.('plugins:commands', {
              name,
              args: trimmed.slice(name.length).trim(),
              threadId,
            })) === true
          );
        } catch (error) {
          addSystemError(error instanceof Error ? error.message : '插件命令未完成');
          return true;
        }
      }
      return false;
    },
    [addMessageToThread, router, captureSettingsOrigin],
  );

  return { processCommand };
}
