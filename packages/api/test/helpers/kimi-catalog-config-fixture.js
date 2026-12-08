import { createDeclaredConfigCatalogReader } from '../../dist/domains/plugin/declared/agent-adapter/declared-catalog-reader.js';

export function readKimiCatalogConfig(lifetime) {
  return createDeclaredConfigCatalogReader(
    {
      home: { directory: '.kimi-code', overrideEnv: 'KIMI_CODE_HOME' },
      path: 'config.toml',
      projection: {
        syntax: 'toml',
        fields: ['default_model', 'default_thinking', 'thinking.enabled', 'thinking.effort'],
        table: { name: 'models', fields: ['support_efforts', 'default_effort', 'overrides.default_effort'] },
      },
    },
    process.cwd(),
    lifetime,
  );
}
