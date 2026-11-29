import { egressLabel, egressTitle } from '@/components/EgressUsage';
import { cachePercent, formatCost, formatTokenCount, turnStateFact } from '@/components/status-helpers';
import type { ChatMessageMetadata, TokenUsage } from '@/stores/chat-types';

interface UsagePart {
  text: string;
  detail?: string;
  warning?: boolean;
}

function modelPart(metadata: ChatMessageMetadata): UsagePart {
  const requested = metadata.model?.trim();
  const provider = metadata.provider || 'unknown';
  const served = metadata.servedModel?.trim();
  const label = `${requested || 'unknown'} · ${provider}`;
  if (!served) return { text: label };

  const turnState = turnStateFact(metadata.upstreamTurnStateLength).text;
  const source = `${metadata.servedModelSource === 'ws_response_object' ? 'WebSocket ' : ''}response.model`;
  const detail = `上游自述 ${served}（${source}，非权重验证） · ${turnState}`;
  if (!requested) return { text: `${label} · ${turnState}`, detail: `${detail} · 请求模型未知` };
  if (requested.toLowerCase() === served.toLowerCase()) {
    return { text: `${label} ✓ · ${turnState}`, detail };
  }
  return {
    text: `${requested} → ${served}（上游换模） · ${provider} · ${turnState}`,
    detail,
    warning: true,
  };
}

function tokenPart({ inputTokens, outputTokens, totalTokens }: TokenUsage): UsagePart | undefined {
  if (inputTokens != null || outputTokens != null) {
    const tokens = [
      inputTokens != null ? { label: `${formatTokenCount(inputTokens)}↓`, detail: `输入 ${inputTokens} tokens` } : null,
      outputTokens != null
        ? { label: `${formatTokenCount(outputTokens)}↑`, detail: `输出 ${outputTokens} tokens` }
        : null,
    ].filter((token) => token !== null);
    return {
      text: tokens.map((token) => token.label).join(' '),
      detail: tokens.map((token) => token.detail).join(' · '),
    };
  }
  if (totalTokens != null) {
    return { text: `${formatTokenCount(totalTokens)} tok`, detail: `共 ${totalTokens} tokens` };
  }
}

function countParts(usage: TokenUsage): UsagePart[] {
  const parts: UsagePart[] = [];
  const { inputTokens, cacheReadTokens, cacheCreationTokens, costUsd, costEstimated } = usage;
  const tokens = tokenPart(usage);
  if (tokens) parts.push(tokens);
  if (cacheReadTokens != null) {
    const pct = cachePercent(inputTokens, cacheReadTokens);
    const writes = cacheCreationTokens != null ? ` · 缓存写入 ${cacheCreationTokens} tokens` : '';
    parts.push({
      text: `cached ${pct == null ? `${formatTokenCount(cacheReadTokens)} tok` : `${pct}%`}`,
      detail: `缓存读取 ${cacheReadTokens} tokens${writes}`,
    });
  }
  if (costUsd != null) {
    parts.push({
      text: `${costEstimated ? '~' : ''}${formatCost(costUsd)}`,
      detail: `花费 $${costUsd}${costEstimated ? '（估算值，基于定价表）' : ''}`,
    });
  }
  return parts;
}

export function projectReplyUsage(metadata: ChatMessageMetadata) {
  const parts: UsagePart[] = [modelPart(metadata)];
  const { executionAccount: account, usage, egress } = metadata;
  if (account) {
    const name = metadata.model === 'realtime' ? 'Realtime 执行账号' : '执行账号';
    parts.push({
      text: `${name}：${account.displayName}`,
      detail: [account.displayName, account.identity?.email, account.accountRef].filter(Boolean).join(' · '),
    });
  }
  if (usage) parts.push(...countParts(usage));
  if (egress) parts.push({ text: egressLabel(egress), detail: egressTitle(egress), warning: !!egress.alert });

  return { parts, session: metadata.sessionId?.slice(0, 12), response: metadata.servedResponseId };
}
