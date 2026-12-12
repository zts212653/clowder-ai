import type { PluginManifest } from '@clowder-ai/plugin-contract';
import type { PluginDependencyClosure, PluginPackageProvenance } from '../../host-inventory/types.js';

/** Verified executable tree with its locked runtime dependencies available to Node. */
export interface MaterializedBuiltinPluginPackage {
  readonly rootDir: string;
  readonly dependencyRoot?: string;
  readonly manifest: PluginManifest;
  verifyIntegrity(): Promise<void>;
  release(): Promise<void>;
}

/** Type-only consumers must not pull the Node materializer implementation into Console builds. */
export interface BuiltinPluginPackageMaterializer {
  resolve(input: {
    readonly pluginInstanceId: string;
    readonly pluginId: string;
    readonly packageDigest: string;
    readonly packageName?: string;
    readonly sourceKind: PluginPackageProvenance['kind'];
    readonly dependencyClosure?: PluginDependencyClosure;
    /** Keep the verified tree across stop/start; release becomes a refcounted lease. */
    readonly retain?: boolean;
  }): Promise<MaterializedBuiltinPluginPackage>;
  /** Drop a retained stage after uninstall/update; absent materializers never retain. */
  invalidateRetained?(pluginInstanceId: string, packageDigest: string): Promise<void> | void;
  /** Host shutdown cleanup for retained materializations; absent materializers never retain. */
  clearRetained?(): Promise<void>;
}
