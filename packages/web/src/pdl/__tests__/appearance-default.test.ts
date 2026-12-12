import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

function themeDocs(saved: unknown) {
  // The engine declares these before the app scripts run.
  const context = createContext({
    A: {},
    THEME_DOCS: null,
    THEME_PACKS: null,
    api: { get: async () => ({ themes: saved }) },
  });
  runInContext(readFileSync('public/pdl-app/appearance.js', 'utf8'), context);
  return runInContext('THEME_DOCS', context) as { read: () => Promise<unknown> };
}

it('leaves an unsaved preference as null so the engine selects a built-in default package', async () => {
  expect(await themeDocs(null).read()).toBeNull();
});

it('keeps a saved theme choice as it is', async () => {
  const saved = { active: 'sys:1', customs: [] };
  expect(await themeDocs(saved).read()).toEqual(saved);
});
