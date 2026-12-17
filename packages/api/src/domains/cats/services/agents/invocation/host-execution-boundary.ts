import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { SessionRecord } from '@cat-cafe/shared';
import {
  codexAdapterRef,
  matchesRuntimeOfficialAgentCarrier,
  officialAgentBindings,
  resolveTrustedExecutionCarrier,
  type TrustedExecutionCarrier,
} from '../../../../plugin/declared/agent-adapter-official-clients.js';
import type { FrozenExecutionBinding } from './execution-account-binding.js';

type Boundary = NonNullable<SessionRecord['hostExecutionBoundary']>;
type CurrentHostExecution = Readonly<{
  clientId?: string;
  implementation?: FrozenExecutionBinding['implementation'];
}>;

/** Safe selected Host facts only. Native state roots, instruction adoption and credential revisions are separate. */
export function captureHostExecutionBoundary(
  binding: FrozenExecutionBinding,
  carrier: string,
  current?: CurrentHostExecution,
): Boundary {
  const workspaceRoot = resolve(binding.workspace.workingDirectory ?? binding.projectRoot);
  const projectRoot = resolve(binding.workspace.workingProjectRoot ?? binding.projectRoot);
  const normalizePath = (value: string): string => {
    const normalized = resolve(value);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const stateRoot = binding.codexAccountLaunch?.stateRoot;
  const accountOwnerRoot = binding.codexAccountLaunch?.accountOwnerRoot;
  const implementation = current?.implementation ?? binding.implementation;
  return Object.freeze({
    v: 1,
    clientId: current?.clientId ?? binding.catConfig?.clientId ?? 'undeclared',
    carrier,
    implementationKey: implementation?.key ?? 'undeclared',
    implementationGeneration: implementation?.compatibilityRevision ?? implementation?.key ?? 'undeclared',
    accountRef: binding.resolvedAccount?.id ?? binding.effectiveAccountRef ?? null,
    ...(stateRoot ? { accountStateRoot: normalizePath(stateRoot) } : {}),
    ...(accountOwnerRoot ? { accountOwnerRoot: normalizePath(accountOwnerRoot) } : {}),
    workspaceRoot: normalizePath(workspaceRoot),
    projectRoot: normalizePath(projectRoot),
  });
}

/** Report changed dimensions rather than pretending that a single hash explains compatibility. */
export function changedHostExecutionBoundary(previous: Boundary | undefined, next: Boundary): string[] {
  if (!previous) return ['unknown'];
  return (Object.keys(next) as (keyof Boundary)[]).filter((key) => previous[key] !== next[key]);
}

export function resolveCodexImportedHistory(
  record: Pick<SessionRecord, 'externalImport' | 'hostExecutionBoundary'> | null | undefined,
  boundary: Boundary | undefined,
  nativeSessionId: string | undefined,
  ...carrierArgs: [] | [carrier: TrustedExecutionCarrier | string | null | undefined]
) {
  const suppliedCarrier = carrierArgs[0];
  const resolution =
    carrierArgs.length === 0
      ? resolveTrustedExecutionCarrier({ boundary })
      : suppliedCarrier === null || suppliedCarrier === undefined
        ? ({ ok: false, reason: 'missing' } as const)
        : typeof suppliedCarrier === 'string'
          ? resolveTrustedExecutionCarrier({ resolution: { ok: true, carrier: suppliedCarrier }, boundary })
          : resolveTrustedExecutionCarrier({ resolution: suppliedCarrier, boundary });
  if (
    !nativeSessionId ||
    record?.externalImport?.cliSessionId !== nativeSessionId ||
    record.externalImport.clientId !== 'openai' ||
    !boundary ||
    !resolution.ok ||
    !matchesRuntimeOfficialAgentCarrier(boundary.implementationKey, codexAdapterRef, resolution.carrier, 'app_server')
  )
    return;
  const previous = record.hostExecutionBoundary;
  return {
    nativeSessionId,
    published:
      changedHostExecutionBoundary(
        previous && officialAgentBindings.normalizeHistory(previous),
        officialAgentBindings.normalizeHistory(boundary),
      ).length === 0,
  };
}

/** Private append-only audit reference; boundary values stay in the SessionRecord only. */
export function hostExecutionBoundaryRef(boundary: Boundary): string {
  return `host-boundary:v${boundary.v}:${createHash('sha256').update(JSON.stringify(boundary)).digest('hex')}`;
}
