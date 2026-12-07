import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { loadCatConfig, toAllCatConfigs } from '../../src/config/cat-config-loader.js';

export const realCatId = createCatId('codex61-sol');
const model = 'gpt-6.1-sol';
/** Explicit test catalog extension, never a fallback to another registered member. */
export async function prepareRealCatTemplate(root: string) {
  const previousTemplate = process.env.CAT_TEMPLATE_PATH;
  assert.ok(previousTemplate);
  const template = JSON.parse(await readFile(previousTemplate, 'utf8')) as {
    breeds: { id: string; variants: Record<string, unknown>[] }[];
  };
  const breed = template.breeds.find((item) => item.id === 'maine-coon');
  assert.ok(breed);
  const prototype = breed.variants.find((item) => item.id === 'codex-sol');
  assert.ok(prototype);
  breed.variants.push({
    ...prototype,
    id: realCatId,
    catId: realCatId,
    displayName: '缅因猫 Sol',
    variantLabel: 'GPT-6.1 Sol',
    mentionPatterns: ['@codex61-sol'],
    defaultModel: model,
    cli: { command: 'codex', outputFormat: 'json', defaultArgs: ['exec', '--json', '-m', model], effort: 'low' },
  });
  const templatePath = join(root, 'cat-template.json');
  await writeFile(templatePath, JSON.stringify(template));
  process.env.CAT_TEMPLATE_PATH = templatePath;
  const config = toAllCatConfigs(loadCatConfig(templatePath))[realCatId];
  assert.ok(config);
  if (!catRegistry.has(realCatId)) catRegistry.register(realCatId, config);
}

export async function runRealCollectiveCat(_input: {
  root: string;
  apiUrl: string;
  userId: string;
  threadId: string;
  auth: { invocationId: string; callbackToken: string };
  prompt: string;
}) {
  // Registered Codex does not admit the collective_participation tool policy.
  throw new Error('F290 real-cat probe requires registered Codex support for collective_participation');
}
