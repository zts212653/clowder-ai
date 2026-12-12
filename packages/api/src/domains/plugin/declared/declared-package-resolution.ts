import { isDeepStrictEqual } from 'node:util';
import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';
import { ExternalPluginRuntimeError, type VerifiedPluginPackage } from '../external-runtime/types.js';
import type { DeclaredStaticResourceHost } from './declared-static-resources.js';

export interface ResolvedDeclaredPackage extends VerifiedPluginPackage {
  readonly dependencyRoot?: string;
}

/**
 * Resolve the package tree used by admission-time static resources (skills/MCP).
 *
 * A provenance-named package uses the same retained materialization as its builtin module
 * runtime, so enable-after-disable reuses one verified tree instead of unpacking and re-hashing
 * the archive again. Other packages use the retained verified-stage locator.
 */
export async function resolveDeclaredPackage(
  admission: PluginRuntimeAdmission,
  host: DeclaredStaticResourceHost,
  options: { preferMaterializer?: boolean } = {},
): Promise<ResolvedDeclaredPackage> {
  const provenance = admission.packageRecord.provenance;
  const packageName = provenance?.packageName;
  const materializerAllowed = options.preferMaterializer !== false;
  const materialized =
    materializerAllowed && provenance !== undefined && packageName !== undefined && host.mcpPackages !== undefined
      ? await host.mcpPackages.resolve({
          pluginInstanceId: admission.instance.pluginInstanceId,
          pluginId: admission.packageRecord.pluginId,
          packageDigest: admission.packageRecord.packageDigest,
          packageName,
          sourceKind: provenance.kind,
          ...(provenance.dependencyClosure === undefined
            ? {}
            : { dependencyClosure: provenance.dependencyClosure }),
          retain: true,
        })
      : await host.packages.resolveInstalledPackage(
          admission.packageRecord.packageDigest,
          undefined,
          undefined,
          undefined,
          { retain: true },
        );
  try {
    if (!isDeepStrictEqual(materialized.manifest, admission.packageRecord.manifest)) {
      throw new ExternalPluginRuntimeError(
        'PACKAGE_AUTHORITY_MISMATCH',
        'located package manifest differs from the admitted package record',
      );
    }
    await materialized.verifyIntegrity();
    return materialized;
  } catch (error) {
    await materialized.release().catch(() => undefined);
    throw error;
  }
}
