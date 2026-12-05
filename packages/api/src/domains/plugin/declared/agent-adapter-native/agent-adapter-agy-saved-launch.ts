import { realpath } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import type { AcpVariantConfig } from '@clowder-ai/agent-contract';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';

/** A saved Google ACP member keeps the existing profile and uses the discovered official CLI. */
export function isSavedAgyAcpTransport(config: AcpVariantConfig, environment?: Readonly<Record<string, string>>) {
  return (
    !Object.keys(environment ?? {}).length &&
    config.transport !== 'httpstream' &&
    !config.protocolAdapter &&
    config.permissionPolicy !== 'auto_allow' &&
    config.startupArgs.length === 1 &&
    config.startupArgs[0] === 'acp'
  );
}

export async function resolveSavedAgyAcpCommand(command: string) {
  if (!/^(agy|agy\.exe)$/i.test(basename(command))) return;
  const installed = resolveCliCommand('agy');
  if (!installed) return;
  if (!isAbsolute(command)) return command === basename(command) ? installed : undefined;
  const [savedPath, installedPath] = await Promise.all([realpath(command), realpath(installed)]).catch(() => []);
  return savedPath && savedPath === installedPath ? installed : undefined;
}
