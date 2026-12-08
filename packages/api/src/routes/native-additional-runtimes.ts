import { resolveCliCommand } from '../utils/cli-resolve.js';
import { resolveKimiCliRuntime } from '../utils/kimi-cli-runtime.js';

export function discoverAdditionalRuntimes(commandFor: typeof resolveCliCommand = resolveCliCommand) {
  const kimiRuntime = resolveKimiCliRuntime(commandFor);
  const native = [
    {
      id: 'kimi',
      label: 'Kimi',
      clientId: 'kimi' as const,
      command: kimiRuntime?.command,
      installed: Boolean(kimiRuntime),
      models: [] as string[],
      declaredCatalog: true as const,
      defaultsStatus: 'session_only',
      transport: 'stream_json',
    },
  ];
  return native;
}
