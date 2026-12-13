import { protocolForClient as sharedProtocolForClient } from '@cat-cafe/shared';
import type { ClientId } from './hub-cat-editor.model';

export function protocolForClient(client: ClientId): 'anthropic' | 'openai' | 'google' | 'kimi' | null {
  return sharedProtocolForClient(client);
}

export function defaultMcpSupportForClient(client: ClientId): boolean {
  return (
    client === 'anthropic' ||
    client === 'openai' ||
    client === 'google' ||
    client === 'kimi' ||
    client === 'opencode' ||
    // Qoder runs the ordinary member surface after the 2026-12-12 parity
    // decision; its cat-template variant already says `mcpSupport: true`.
    // Leaving it out made the create form and POST payload seed `false`.
    client === 'qoder' ||
    client === 'antigravity' ||
    client === 'acp'
  );
}
