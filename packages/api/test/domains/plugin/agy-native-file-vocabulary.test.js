import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import host from '../../../../../assets/agy-native-tool-vocabulary.json' with { type: 'json' };
import catalog from '../../../src/domains/plugin/bundled-agent-archive-inputs.json' with { type: 'json' };

function bundledVocabulary() {
  const agy = catalog.packages.find(({ pluginId }) => pluginId === 'official.agent-agy');
  assert.ok(agy, 'expected a bundled AGY adapter');
  const archive = new URL(
    `../../../src/domains/plugin/bundled-packages/official.agent-agy/${agy.version}/package.tgz`,
    import.meta.url,
  );
  // Pipe bytes so GNU tar never interprets a Windows drive letter as a remote host.
  return JSON.parse(
    execFileSync('tar', ['-xzOf', '-', 'package/assets/agy-native-tool-vocabulary.json'], {
      input: readFileSync(archive),
      encoding: 'utf8',
    }),
  );
}

// AGY CLI 1.5.32 advertised the legacy spelling at init and used the modern
// spelling in step_update. Keep this evidence independent of both vocabularies.
const fileTools = [
  ['view_file', 'read_file', true],
  ['replace_file_content', 'edit_file', false],
  ['write_to_file', 'write_file', false],
];

for (const [source, vocabulary] of [
  ['host', host],
  ['bundled AGY', bundledVocabulary()],
]) {
  for (const [init, step, readable] of fileTools) {
    test(`${source} resolves ${init} and ${step} as one file capability`, () => {
      assert.equal(vocabulary.fileToolAliases[init], step);
      const declarations = vocabulary.components.filter((tool) => tool === init || tool === step);
      assert.equal(declarations.length, 1, 'duplicate spellings conflict in AGY agent declarations');
      for (const name of [init, step]) {
        assert.equal(vocabulary.readOnlyComponents.includes(name), readable, `read-only classification of ${name}`);
        assert.equal(vocabulary.fileWriters.includes(name), !readable, `write classification of ${name}`);
        assert.equal(vocabulary.delegatedTools.includes(name), readable, `native delegation of ${name}`);
      }
    });
  }
}
