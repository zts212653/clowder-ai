import * as fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The runtime provides Node 24 globSync, while the pinned declarations target Node 20.
const { globSync, readFileSync } = fs as typeof fs & {
  globSync(patterns: string[], options: { cwd: string; exclude: string[] }): string[];
};


const WEB_SRC = path.resolve(__dirname, '..');

const REDUNDANT_PATTERNS = [
  /border-cafe[\w-]* dark:border-gray-\d+/,
  /text-cafe-(?:secondary|muted) dark:text-gray-\d+/,
  /bg-cafe-surface(?:-elevated|-sunken)? dark:bg-gray-\d+/,
];

function hasDarkUtility(line: string): boolean {
  return /(?:^|[\s"'`])(?!--)(?:[^\s"'`]+:)*dark:[^\s"'`]+/.test(line);
}

function darkSourceLines() {
  const files = globSync(['**/*.ts', '**/*.tsx'], { cwd: WEB_SRC, exclude: ['**/node_modules/**', '**/*.test.*'] });
  return files.flatMap((file) =>
    readFileSync(path.join(WEB_SRC, file), 'utf8')
      .split(/\r?\n/)
      .flatMap((line, index) => (line.includes('dark:') ? [{ file, number: index + 1, line }] : [])),
  );
}

describe('color token audit', () => {
  it.each([
    ['className="dark:bg-red-500"', true],
    ['className="sm:dark:bg-red-500"', true],
    ['className="hover:dark:text-red-500"', true],
    ['className="[&>button]:dark:hover:bg-red-500"', true],
    ['dark: image.opacity.dark', false],
    ['`--color-cat-dark:var(--color-text);`', false],
  ])('recognizes dark utility lines: %s', (line, expected) => {
    expect(hasDarkUtility(line)).toBe(expected);
  });

  it('no redundant dark: overrides on semantic token classes', () => {
    const violations = darkSourceLines().flatMap(({ file, number, line }) =>
      REDUNDANT_PATTERNS.some((pattern) => pattern.test(line)) ? [`${file}:${number}:${line}`] : [],
    );

    expect(violations, `Found ${violations.length} redundant dark: overrides:\n${violations.join('\n')}`).toHaveLength(
      0,
    );
  });

  it('remaining dark: utility lines are within the existing budget', () => {
    // Typed data fields such as `dark: image.opacity.dark` and CSS custom-property
    // names are not Tailwind utilities and consume none of this unchanged budget.
    const count = darkSourceLines().filter(({ line }) => hasDarkUtility(line)).length;
    expect(count).toBeLessThanOrEqual(50);
  });
});
