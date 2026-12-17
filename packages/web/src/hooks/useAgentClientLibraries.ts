'use client';
import type { CatCarrier } from '@cat-cafe/shared';
import { useEffect, useState } from 'react';
import type { ClientId } from '@/components/hub-cat-editor.model';
import { apiFetch } from '@/utils/api-client';

export interface AgentClientProfile {
  id: string;
  name: string;
  command: string;
  startupArgs: string[];
  bootstrapRoot?: string;
  mcpWhitelist?: string[];
  permissionPolicy?: 'deny' | 'auto_allow';
}
export interface AgentClientLibrary {
  pluginId: string;
  configurationKey: string | null;
  configurationMode?: 'single';
  defaultClient?: AgentClientProfile;
  clients: {
    id: string;
    name: string;
    ref: string;
    available: boolean;
    protocolVersion?: 1 | 2;
    agyCarriers?: readonly ('native' | 'acp')[];
    clientId?: ClientId;
    carriers?: readonly CatCarrier[];
    isFirstParty?: boolean;
  }[];
  error?: string;
  presets?: AgentClientProfile[];
}
export interface AgentClientDirectory {
  libraries: AgentClientLibrary[];
  windowsPluginOnlyRouting?: boolean;
  implicitBindings?: { clientId: string; carrier: string; ref: string }[];
}

export function useAgentClientLibraries(revision?: string, enabled = true) {
  const [libraries, setLibraries] = useState<AgentClientLibrary[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const controller = new AbortController();
    setLoading(true);
    Promise.resolve()
      .then(() =>
        apiFetch('/api/agent-providers', { signal: controller.signal, ...(revision ? { cache: 'no-store' } : {}) }),
      )
      .then(async (response) => {
        if (!response.ok) throw new Error('ACP 客户端目录暂不可用，请重试或检查插件状态。');
        const body = (await response.json()) as AgentClientDirectory;
        if (!Array.isArray(body.libraries)) throw new Error('ACP 客户端目录响应无效，请重试。');
        if (current) {
          setLibraries(body.libraries);
          setError('');
        }
      })
      .catch((error: unknown) => {
        if (current) setError(error instanceof Error ? error.message : 'ACP 客户端目录读取失败');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [revision, enabled]);
  return { libraries: enabled ? libraries : [], loading: enabled && loading, error: enabled ? error : '' };
}
