import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { assert, expect, it } from 'vitest';
import { defaultThemePdl } from './builtin-theme';

// The workbench's native compaction entry is a row action, a guard and a result line; none of them is a component.
const THEME_DIR = path.resolve(process.cwd(), 'public/pdl/themes/default');
const readJson = (file: string): unknown => JSON.parse(readFileSync(path.join(THEME_DIR, file), 'utf8'));

interface CompactionTheme {
  slots: {
    'ws.exec.cat': {
      kids: Array<{ id: string; open: unknown; need: unknown; guard: unknown; why: { map: Record<string, string> } }>;
    };
  };
  frags: { EXEC_MEMBER_ITEM: { actsCtx: unknown; sub: unknown } };
}

function compressGuard(): (ctx: Record<string, unknown>) => string {
  const source = ts.createSourceFile(
    'project.js',
    readFileSync(path.resolve(process.cwd(), 'public/pdl-app/project.js'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  let body: string | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isBinaryExpression(node) &&
      ts.isElementAccessExpression(node.left) &&
      node.left.argumentExpression.getText(source) === "'session.compress'" &&
      ts.isFunctionExpression(node.right)
    )
      body = node.right.getText(source);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!body) throw new Error('session.compress guard is not registered');
  return vm.runInNewContext(`(${body})`, {});
}

it('the compress row action is gated by capability, native session and run state', () => {
  const pdl: CompactionTheme = defaultThemePdl();
  const action = pdl.slots['ws.exec.cat'].kids.find((kid) => kid.id === 'sess.compress');
  assert.isDefined(action);
  expect(action.open).toEqual({ action: 'stCompress' });
  expect(action.need).toBe('cur');
  expect(action.guard).toEqual(['session.compress']);
  expect(Object.keys(action.why.map)).toEqual(['notCli', 'busy', 'unsupported', 'unknown']);

  const guard = compressGuard();
  expect(guard({ cli: 'native-1', nativeCompact: true, running: false })).toBe('');
  expect(guard({ cli: 'native-1', nativeCompact: true, running: true })).toBe('busy');
  expect(guard({ cli: null, nativeCompact: true, running: false })).toBe('notCli');
  expect(guard({ cli: 'native-1', nativeCompact: false, running: false })).toBe('unsupported');
  // An unconfirmed capability is not support evidence, even while the member runs.
  expect(guard({ cli: 'native-1', nativeCompact: null, running: true })).toBe('unknown');
  expect(guard({ cli: 'native-1', running: true })).toBe('unknown');

  for (const lang of ['zh', 'en']) {
    const pack = readJson(`i18n/${lang}/settings.json`);
    for (const key of Object.values(action.why.map)) {
      expect(pack, `${lang} ${key}`).toHaveProperty(key.replace(/^t:/, ''), expect.stringMatching(/\S/));
    }
  }
});

it('the member row offers the guard the capability and shows the result for the same session', () => {
  const pdl: CompactionTheme = defaultThemePdl();
  const item = pdl.frags.EXEC_MEMBER_ITEM;
  expect(item.actsCtx).toMatchObject({
    cli: '@session.cli',
    running: '@running',
    nativeCompact: '@nativeCompact',
  });
  const texts: string[] = JSON.stringify(item.sub).match(/t:[\w.]+/g) ?? [];
  expect(texts.sort()).toEqual(
    [
      't:wsSessions.compression.notNeeded',
      't:wsSessions.compression.observed',
      't:wsSessions.compression.usageUnavailable',
    ].sort(),
  );
  for (const lang of ['zh', 'en']) {
    const pack = readJson(`i18n/${lang}/workspace.json`);
    for (const key of ['observed', 'notNeeded', 'usageUnavailable'])
      expect(pack, `${lang} ${key}`).toHaveProperty(`wsSessions.compression.${key}`, expect.any(String));
  }
});
