import type { PluginPackageProvenance } from '../host-inventory/types.js';
import { openCodeV2CanaryRole } from './agent-adapter-native/opencode-run-json-role.js';

export const codexV2CanaryPluginId = 'local.agent-codex-app-server-candidate';
export const claudeV2CanaryPluginId = 'local.agent-claude-code-sdk-candidate';

export const kimiAdapter = { pluginId: 'official.agent-kimi', contributionId: 'kimi' } as const;
export const kimiAdapterRef = `plugin:${kimiAdapter.pluginId}/${kimiAdapter.contributionId}` as const;

export function defaultKimiNativeAdapter(member: { clientId?: string; carrier?: string }) {
  return member.clientId === 'kimi' && member.carrier !== 'acp' ? kimiAdapter : undefined;
}

const kimiPackageName = '@clowder-ai/agent-kimi';
const approvedKimiArchives = new Set([
  'sha512-QIdp2St30y/uCDD+leBAE7D/Wzw74WsDVMThM8CuaJ0FY0ConhFjC7eeWqFsNNUryqizo+WSXYHWZzZLUPDgTA==',
  'sha512-BGvOPCPp/ecLP5CyWF8iIarXWk9XTigi+2Ox4m17z2VX5STuQ/x4w7+X1/rRB4lHRoqcArjeIe0LN+M4hmaywg==',
  'sha512-CrAXkXE/aGzFsPKwKeiFtAXU5otQytJfbzTXveMBMrmceuhUHmpNQNbfnPGscgAINdsTlicroCBtSJSfrqm6Ug==',
]);

export function matchesOfficialKimiSource(source: PluginPackageProvenance | undefined, digest: string) {
  return (
    source?.packageName === kimiPackageName &&
    ((source.kind === 'catalog' && source.catalogId === kimiAdapter.pluginId) ||
      (source.kind === 'local-archive' && approvedKimiArchives.has(digest)))
  );
}

export const agyAdapter = { pluginId: 'official.agent-agy', contributionId: 'agy' } as const;
export const agyAdapterRef = `plugin:${agyAdapter.pluginId}/${agyAdapter.contributionId}` as const;
const agyPackageName = '@clowder-ai/agent-agy';
export const agyMcpAdapterDigest =
  'sha512-lzv3Fq0jx4oAvViU3bUiAGEztGMHMkHWnSZsNc8vOFQkVC549RVnBvhYDhnoBNvNGNZtREdn1tE7ayrivVeRyQ==';
const approvedSavedAgyAcpDigest =
  'sha512-DYQtrZuirXlde2L/T6hB981ckpSrYPkFalZzZXDHgcjMkakvgRV9Mkqc/O/s6wCHWGRMzX3UwBjUyiSnrH35YQ==';

export function matchesOfficialSavedAgyAcpSource(source: PluginPackageProvenance | undefined, digest: string) {
  return (
    (digest === approvedSavedAgyAcpDigest ||
      digest === 'sha512-Ee62SZuU2w8ZpFWHa2rpYU7KlWwXq9GNzrsTz5A7C6e/gS1ImEDYdnrnMbycYXjlnuiJT3j/nZ7KW9K4/nvT3Q==') &&
    source?.packageName === agyPackageName &&
    (source.kind === 'local-archive' || (source.kind === 'catalog' && source.catalogId === agyAdapter.pluginId))
  );
}
const approvedAgyNativeArchives = new Set([
  agyMcpAdapterDigest,
  'sha512-Ee62SZuU2w8ZpFWHa2rpYU7KlWwXq9GNzrsTz5A7C6e/gS1ImEDYdnrnMbycYXjlnuiJT3j/nZ7KW9K4/nvT3Q==',
  'sha512-xP2z513dMsWAhdfGj9dRvcJqEk3adcJpASu0VYnBKKI4goujtSOJwZyRLDaSPKVEoiQ2CO+l3Frv47QPaPKpmQ==',
  'sha512-MsliivGPT8QcJmKhpekAT1nNksOC9Ndgx1C1kkvzWjeIL6mKXN3g6ZVA5XtxWr6O3BjRhQXg7hmt+8gv7FgLXA==',
  'sha512-MxS+2ASOVDBpjeqeX5hvZ68YiXsi1a/s6CghKRBV1d2K7y1/xSeUn/WEZvG8RkgUjItBKorndGVJ67Ju5lntyA==',
]);

export function matchesOfficialAgyNativeSource(source: PluginPackageProvenance | undefined, digest: string) {
  return (
    source?.packageName === agyPackageName &&
    ((source.kind === 'catalog' && source.catalogId === agyAdapter.pluginId) ||
      (source.kind === 'local-archive' && approvedAgyNativeArchives.has(digest)))
  );
}

/** A rejected native archive cannot receive a member prompt through portable Worker dispatch. */
export const nativeSessionPluginIds: ReadonlySet<string> = new Set([
  kimiAdapter.pluginId,
  agyAdapter.pluginId,
  'official.agent-codex',
  'official.agent-claude-code',
  'official.agent-dsh',
  'official.agent-opencode',
  codexV2CanaryPluginId,
  claudeV2CanaryPluginId,
  openCodeV2CanaryRole.pluginId,
]);

export const codexAdapter = {
  pluginId: 'official.agent-codex',
  contributionId: 'codex',
  packageName: '@clowder-ai/agent-codex',
} as const;
export const scopedCodexExecDigest =
  'sha512-Kqdf2YhOoEkLrVLqLLmf4GTQUmsvIFgF1mEznMB0CNbq6CGn4qTk1nSGkKPhH19DlepNscujDwB9xBP2LwgYCA==';

export const scopedCodexExecDigests: ReadonlySet<string> = new Set([
  scopedCodexExecDigest,
  'sha512-/YBb6y2khZ2y8I/v7iMH4iDND0jd6+nImOLBwLdaamTVIerOOLxMtSxAajgam6sYhE4xw9wL//YsarATXfZ5vg==',
]);

export function matchesScopedCodexSource(source: PluginPackageProvenance | undefined, digest: string) {
  return (
    scopedCodexExecDigests.has(digest) &&
    source?.packageName === codexAdapter.packageName &&
    ((source.kind === 'catalog' && source.catalogId === codexAdapter.pluginId) || source.kind === 'local-archive')
  );
}
