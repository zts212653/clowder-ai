#!/usr/bin/env node
/**
 * Tests for the acceptance-suite validator.
 *
 * Run with:
 *   node --test scripts/acceptance/validate-suite.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { collectWarnings, summarizeCases, validateCatalog } from './validate-suite.mjs';

const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), 'validate-suite.mjs');

function makeCase(overrides = {}) {
  return {
    id: 'fixture-case',
    title: 'Fixture case',
    level: 'L0',
    platforms: ['windows'],
    surface: 'installer',
    feature: null,
    preconditions: ['fixture precondition'],
    steps: ['Do one observable action'],
    expected: ['One observable outcome'],
    evidence: ['screenshot'],
    tags: ['fixture'],
    knownIssue: null,
    enabled: true,
    ...overrides,
  };
}

// Eight L0 cases covering all three surfaces, plus one case per remaining level.
function makeValidCases() {
  const l0Plan = [
    ['l0-installer', 'installer', 'windows', 'F179'],
    ['l0-desktop-one', 'desktop', 'windows', 'F179'],
    ['l0-desktop-two', 'desktop', 'macos', 'F179'],
    ['l0-desktop-three', 'desktop', 'windows', null],
    ['l0-desktop-four', 'desktop', 'macos', null],
    ['l0-web-one', 'web', 'web', null],
    ['l0-web-two', 'web', 'web', null],
    ['l0-web-three', 'web', 'web', null],
  ];
  const cases = l0Plan.map(([id, surface, platform, feature]) =>
    makeCase({ id, surface, platforms: [platform], feature }),
  );
  cases.push(makeCase({ id: 'l1-case', level: 'L1', surface: 'web', platforms: ['web'], feature: 'F160' }));
  cases.push(makeCase({ id: 'l2-case', level: 'L2', surface: 'web', platforms: ['web'], feature: 'F160' }));
  cases.push(makeCase({ id: 'l3-case', level: 'L3', surface: 'desktop', platforms: ['macos'], feature: 'F160' }));
  return cases;
}

function makeCatalog(cases) {
  return { schemaVersion: 1, updatedAt: '2026-12-02', cases };
}

function caseErrors(result, pattern) {
  return result.errors.some((error) => pattern.test(error));
}

function writeTempCatalog(catalog) {
  const directory = mkdtempSync(join(tmpdir(), 'acceptance-validator-'));
  const file = join(directory, 'cases.json');
  writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  return { directory, file };
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('valid catalog passes validation', () => {
  const result = validateCatalog(makeCatalog(makeValidCases()));

  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.total, 11);
  assert.equal(result.counts.byLevel.L0, 8);
  assert.equal(result.counts.byLevel.L1, 1);
  assert.equal(result.counts.smoke, 8);
  assert.equal(result.counts.full, 11);
  assert.equal(result.counts.bySurface.installer, 1);
  assert.equal(result.counts.bySurface.desktop, 5);
  assert.equal(result.counts.bySurface.web, 5);
});

test('optional background, origin, issues, and relatedCases validate', () => {
  const cases = makeValidCases();
  cases[0] = makeCase({
    id: 'l0-installer',
    background: 'This case protects the installer journey.',
    origin: 'issue',
    issues: ['#667', '#799'],
    relatedCases: ['l0-web-one'],
  });

  const result = validateCatalog(makeCatalog(cases));
  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.byOrigin.issue, 1);

  cases[0] = makeCase({ id: 'l0-installer', origin: 'mystery', background: '', relatedCases: ['Not Kebab'] });
  const invalid = validateCatalog(makeCatalog(cases));
  assert.ok(caseErrors(invalid, /\.origin: expected one of/));
  assert.ok(caseErrors(invalid, /\.background: expected a non-empty string/));
  assert.ok(caseErrors(invalid, /\.relatedCases: expected kebab-case/));
});

test('duplicate case id fails', () => {
  const cases = makeValidCases();
  cases.push(makeCase({ id: 'l0-installer', level: 'L1', surface: 'web', platforms: ['web'] }));

  const result = validateCatalog(makeCatalog(cases));
  assert.ok(caseErrors(result, /duplicate id/), `expected duplicate-id error, got ${result.errors.join(' | ')}`);
});

test('invalid enum values fail', () => {
  const cases = makeValidCases();
  cases[0] = makeCase({
    id: 'l0-installer',
    level: 'L9',
    surface: 'tablet',
    platforms: ['linux'],
    evidence: ['video'],
  });

  const result = validateCatalog(makeCatalog(cases));
  assert.ok(caseErrors(result, /\.level: expected one of/));
  assert.ok(caseErrors(result, /\.surface: expected one of/));
  assert.ok(caseErrors(result, /\.platforms: expected a subset/));
  assert.ok(caseErrors(result, /\.evidence: expected a subset/));
});

test('smoke policy violation (fewer than eight L0 cases) fails', () => {
  const cases = makeValidCases().filter((caseItem) => caseItem.id !== 'l0-web-three');

  const result = validateCatalog(makeCatalog(cases));
  assert.ok(caseErrors(result, /smoke policy: L0 cases 7 < 8/), `got ${result.errors.join(' | ')}`);
});

test('every level needs at least one case', () => {
  const cases = makeValidCases().filter((caseItem) => caseItem.level !== 'L3');

  const result = validateCatalog(makeCatalog(cases));
  assert.ok(caseErrors(result, /level L3: at least one case is required/), `got ${result.errors.join(' | ')}`);
});

test('empty steps and expected arrays fail', () => {
  const cases = makeValidCases();
  cases[1] = makeCase({ id: cases[1].id, surface: cases[1].surface, steps: [], expected: [''] });

  const result = validateCatalog(makeCatalog(cases));
  assert.ok(caseErrors(result, /\.steps: expected a non-empty array of strings/));
  assert.ok(caseErrors(result, /\.expected: expected a non-empty array of strings/));
});

test('feature id and knownIssue shape are validated', () => {
  const cases = makeValidCases();
  cases[2] = makeCase({
    id: cases[2].id,
    surface: cases[2].surface,
    feature: 'F99',
    knownIssue: { issue: '', reason: '', expectedUntil: '2026-02-31' },
  });

  const result = validateCatalog(makeCatalog(cases));
  assert.ok(caseErrors(result, /\.feature: expected null or an id matching/));
  assert.ok(caseErrors(result, /\.knownIssue\.issue: expected a non-empty string/));
  assert.ok(caseErrors(result, /\.knownIssue\.reason: expected a non-empty string/));
  assert.ok(caseErrors(result, /\.knownIssue\.expectedUntil: expected a valid/));
});

test('valid knownIssue passes validation', () => {
  const cases = makeValidCases();
  cases[3] = makeCase({
    id: cases[3].id,
    surface: cases[3].surface,
    knownIssue: { issue: '#1105 / F273', reason: 'expected failure', expectedUntil: '2026-12-31' },
  });

  const result = validateCatalog(makeCatalog(cases));
  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.knownIssue, 1);
});

test('warnings report features and surfaces without L0 coverage', () => {
  const cases = makeValidCases().filter((caseItem) => caseItem.level === 'L0');

  const featureWarning = collectWarnings([
    ...cases,
    makeCase({ id: 'l1-feature-only', level: 'L1', surface: 'web', platforms: ['web'], feature: 'F160' }),
  ]);
  assert.deepEqual(featureWarning.featuresWithoutL0, ['F160']);
  assert.deepEqual(featureWarning.surfacesWithoutL0, []);
  assert.ok(featureWarning.warnings.some((warning) => /feature\(s\) without L0 coverage: F160/.test(warning)));

  const surfaceWarning = collectWarnings(
    cases
      .filter((caseItem) => caseItem.surface !== 'web')
      .concat(makeCase({ id: 'l1-web', level: 'L1', surface: 'web', platforms: ['web'], feature: null })),
  );
  assert.deepEqual(surfaceWarning.surfacesWithoutL0, ['web']);
  assert.ok(surfaceWarning.warnings.some((warning) => /surface\(s\) without L0 coverage: web/.test(warning)));
});

test('warnings do not fail validation', () => {
  const result = validateCatalog(makeCatalog(makeValidCases()));

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, ['feature(s) without L0 coverage: F160']);
});

test('summarizeCases ignores malformed entries and counts enabled cases', () => {
  const counts = summarizeCases([
    makeCase({ id: 'a-case', level: 'L0', enabled: true }),
    makeCase({ id: 'b-case', level: 'L1', enabled: false }),
    null,
  ]);

  assert.equal(counts.total, 3);
  assert.equal(counts.enabled, 1);
  assert.equal(counts.byLevel.L0, 1);
  assert.equal(counts.byLevel.L1, 1);
  assert.equal(counts.smoke, 1);
  assert.equal(counts.full, 1);
});

test('CLI exits 0 and prints counts for a valid catalog', () => {
  const { directory, file } = writeTempCatalog(makeCatalog(makeValidCases()));
  try {
    const result = runCli([file]);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.match(result.stdout, /PASS acceptance suite valid \(11 cases\)/);
    assert.match(result.stdout, /\[acceptance\] levels: L0=8, L1=1, L2=1, L3=1/);
    assert.match(result.stdout, /\[acceptance\] smoke \(L0 only\): 8 \| full \(L0-L3\): 11/);
    assert.match(result.stdout, /warning: feature\(s\) without L0 coverage: F160/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI exits 1 for an invalid catalog', () => {
  const cases = makeValidCases();
  cases.push(makeCase({ id: 'l0-installer', level: 'L1', surface: 'web', platforms: ['web'] }));
  const { directory, file } = writeTempCatalog(makeCatalog(cases));
  try {
    const result = runCli([file]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL acceptance suite invalid/);
    assert.match(result.stderr, /duplicate id/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI --json emits a machine-readable summary', () => {
  const { directory, file } = writeTempCatalog(makeCatalog(makeValidCases()));
  try {
    const result = runCli([file, '--json']);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.schemaVersion, 1);
    assert.equal(summary.counts.total, 11);
    assert.equal(summary.counts.byLevel.L0, 8);
    assert.equal(summary.counts.smoke, 8);
    assert.deepEqual(summary.policy.smokeLevels, ['L0']);
    assert.deepEqual(summary.warnings, ['feature(s) without L0 coverage: F160']);
    assert.deepEqual(summary.errors, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI exits 1 for unreadable or malformed catalogs', () => {
  const missing = runCli(['definitely-not-a-catalog.json']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /error: cannot read catalog/);

  const { directory, file } = writeTempCatalog({});
  try {
    writeFileSync(file, '{not json', 'utf8');
    const malformed = runCli([file]);
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /not valid JSON/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI help exits 0', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Smoke selection is exactly the enabled L0 cases/);
});
