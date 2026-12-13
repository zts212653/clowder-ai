export type PluginManagerPackageAssetErrorCode =
  | 'PLUGIN_NOT_FOUND'
  | 'ASSET_NOT_FOUND'
  | 'CATALOG_UNAVAILABLE'
  | 'INVALID_ASSET';

export class PluginManagerPackageAssetError extends Error {
  constructor(
    readonly code: PluginManagerPackageAssetErrorCode,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message, options);
    this.name = 'PluginManagerPackageAssetError';
  }
}

export interface PluginManagerPackageAsset {
  readonly bytes: Buffer;
  readonly contentType: 'image/png' | 'image/svg+xml';
  readonly etag: string;
}

/** One verified installed-package icon, keyed by the inventory package it came from. */
export interface PluginManagerInstalledIcon {
  readonly pluginId: string;
  readonly packageDigest: string;
  readonly asset: PluginManagerPackageAsset;
}

export interface PluginManagerPackageAssetPort {
  readIcon(pluginId: string): Promise<PluginManagerPackageAsset>;
  /** Batch read over installed packages only: one inventory snapshot, no catalog or repository probes. */
  readInstalledIcons(pluginIds: readonly string[]): Promise<readonly PluginManagerInstalledIcon[]>;
}

export interface PluginManagerPackageDocumentationPort {
  readReadme(pluginId: string): Promise<string | undefined>;
}
