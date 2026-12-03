#!/usr/bin/env node
/**
 * Clowder AI acceptance-suite validator.
 *
 * Reads the versioned acceptance catalog (docs/acceptance/cases.json by default)
 * and fails on schema, enum, uniqueness, level-coverage, or smoke-policy
 * violations. Features and surfaces without an L0 case are reported as
 * warnings, not failures: they are a coverage signal for the weekly sweep.
 *
 * Usage:
 *   node scripts/acceptance/validate-suite.mjs [catalog.json] [--json]
 *
 * Exit codes: 0 = valid, 1 = invalid or unreadable catalog.
 * Zero dependencies (Node ESM).
 */

import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..');

export const DEFAULT_CATALOG_PATH = resolve(REPO_ROOT, 'docs', 'acceptance', 'cases.json');
export const LEVELS = ['L0', 'L1', 'L2', 'L3'];
export const SMOKE_LEVELS = ['L0'];
export const FULL_LEVELS = ['L0', 'L1', 'L2', 'L3'];
export const SURFACES = ['installer', 'desktop', 'web'];
export const PLATFORMS = ['windows', 'macos', 'web'];
export const EVIDENCE_KINDS = ['screenshot', 'screen-recording', 'console-log', 'app-log', 'file'];
export const ORIGINS = ['baseline', 'issue', 'feature', 'regression'];
export const MIN_L0_CASES = 8;

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FEATURE_PATTERN = /^F\d{3}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value, { nonEmpty = false } = {}) {
  if (!Array.isArray(value)) return false;
  if (nonEmpty && value.length === 0) return false;
  return value.every(isNonEmptyString);
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function caseLabel(caseItem, index) {
  if (isPlainObject(caseItem) && isNonEmptyString(caseItem.id)) return `cases[${index}] (${caseItem.id})`;
  return `cases[${index}]`;
}

function pushDuplicateErrors(errors, id, index, seenIds) {
  if (seenIds.has(id)) {
    errors.push(`${caseLabel({ id }, index)}: duplicate id "${id}"`);
    return;
  }
  seenIds.add(id);
}

function validateKnownIssue(caseItem, label, errors) {
  const knownIssue = caseItem.knownIssue;
  if (knownIssue === null) return;
  if (!isPlainObject(knownIssue)) {
    errors.push(`${label}.knownIssue: expected null or an object`);
    return;
  }
  if (!isNonEmptyString(knownIssue.issue)) errors.push(`${label}.knownIssue.issue: expected a non-empty string`);
  if (!isNonEmptyString(knownIssue.reason)) errors.push(`${label}.knownIssue.reason: expected a non-empty string`);
  if (!isValidCalendarDate(knownIssue.expectedUntil)) {
    errors.push(`${label}.knownIssue.expectedUntil: expected a valid "YYYY-MM-DD" date`);
  }
}

function validateCase(caseItem, index, errors, seenIds) {
  const label = caseLabel(caseItem, index);
  if (!isPlainObject(caseItem)) {
    errors.push(`${label}: expected an object`);
    return;
  }

  if (!isNonEmptyString(caseItem.id)) {
    errors.push(`${label}.id: expected a non-empty string`);
  } else {
    if (!ID_PATTERN.test(caseItem.id)) errors.push(`${label}.id: expected kebab-case ("${caseItem.id}")`);
    pushDuplicateErrors(errors, caseItem.id, index, seenIds);
  }

  if (!isNonEmptyString(caseItem.title)) errors.push(`${label}.title: expected a non-empty string`);
  if (!LEVELS.includes(caseItem.level)) {
    errors.push(`${label}.level: expected one of ${LEVELS.join(', ')} (got ${JSON.stringify(caseItem.level)})`);
  }
  if (typeof caseItem.enabled !== 'boolean') errors.push(`${label}.enabled: expected a boolean`);

  if (!Array.isArray(caseItem.platforms) || caseItem.platforms.length === 0) {
    errors.push(`${label}.platforms: expected a non-empty array`);
  } else if (!caseItem.platforms.every((platform) => PLATFORMS.includes(platform))) {
    errors.push(`${label}.platforms: expected a subset of ${PLATFORMS.join(', ')}`);
  } else if (new Set(caseItem.platforms).size !== caseItem.platforms.length) {
    errors.push(`${label}.platforms: duplicate platform`);
  }

  if (!SURFACES.includes(caseItem.surface)) {
    errors.push(`${label}.surface: expected one of ${SURFACES.join(', ')} (got ${JSON.stringify(caseItem.surface)})`);
  }

  if (caseItem.feature !== null && !(isNonEmptyString(caseItem.feature) && FEATURE_PATTERN.test(caseItem.feature))) {
    errors.push(`${label}.feature: expected null or an id matching ${FEATURE_PATTERN}`);
  }

  if (!isStringArray(caseItem.preconditions)) errors.push(`${label}.preconditions: expected an array of strings`);
  if (!isStringArray(caseItem.steps, { nonEmpty: true })) {
    errors.push(`${label}.steps: expected a non-empty array of strings`);
  }
  if (!isStringArray(caseItem.expected, { nonEmpty: true })) {
    errors.push(`${label}.expected: expected a non-empty array of strings`);
  }

  if (!Array.isArray(caseItem.evidence) || caseItem.evidence.length === 0) {
    errors.push(`${label}.evidence: expected a non-empty array`);
  } else if (!caseItem.evidence.every((kind) => EVIDENCE_KINDS.includes(kind))) {
    errors.push(`${label}.evidence: expected a subset of ${EVIDENCE_KINDS.join(', ')}`);
  } else if (new Set(caseItem.evidence).size !== caseItem.evidence.length) {
    errors.push(`${label}.evidence: duplicate evidence kind`);
  }

  if (!isStringArray(caseItem.tags)) errors.push(`${label}.tags: expected an array of strings`);
  if (caseItem.background !== undefined && !isNonEmptyString(caseItem.background)) {
    errors.push(`${label}.background: expected a non-empty string when present`);
  }
  if (caseItem.origin !== undefined && !ORIGINS.includes(caseItem.origin)) {
    errors.push(`${label}.origin: expected one of ${ORIGINS.join(', ')} when present`);
  }
  if (caseItem.issues !== undefined) {
    if (!isStringArray(caseItem.issues)) errors.push(`${label}.issues: expected an array of strings`);
    else if (new Set(caseItem.issues).size !== caseItem.issues.length) errors.push(`${label}.issues: duplicate reference`);
  }
  if (caseItem.relatedCases !== undefined) {
    if (!isStringArray(caseItem.relatedCases)) {
      errors.push(`${label}.relatedCases: expected an array of strings`);
    } else if (!caseItem.relatedCases.every((id) => ID_PATTERN.test(id))) {
      errors.push(`${label}.relatedCases: expected kebab-case case ids`);
    }
  }
  validateKnownIssue(caseItem, label, errors);
}

function emptyCounts() {
  return {
    total: 0,
    enabled: 0,
    byLevel: Object.fromEntries(LEVELS.map((level) => [level, 0])),
    bySurface: Object.fromEntries(SURFACES.map((surface) => [surface, 0])),
    byPlatform: Object.fromEntries(PLATFORMS.map((platform) => [platform, 0])),
    byOrigin: Object.fromEntries(ORIGINS.map((origin) => [origin, 0])),
    smoke: 0,
    full: 0,
    knownIssue: 0,
  };
}

export function summarizeCases(cases) {
  const counts = emptyCounts();
  if (!Array.isArray(cases)) return counts;
  counts.total = cases.length;

  for (const caseItem of cases) {
    if (!isPlainObject(caseItem)) continue;
    if (Object.hasOwn(counts.byLevel, caseItem.level)) counts.byLevel[caseItem.level] += 1;
    if (Object.hasOwn(counts.bySurface, caseItem.surface)) counts.bySurface[caseItem.surface] += 1;
    if (Object.hasOwn(counts.byOrigin, caseItem.origin)) counts.byOrigin[caseItem.origin] += 1;
    if (Array.isArray(caseItem.platforms)) {
      for (const platform of PLATFORMS) {
        if (caseItem.platforms.includes(platform)) counts.byPlatform[platform] += 1;
      }
    }
    if (caseItem.enabled === true) {
      counts.enabled += 1;
      if (SMOKE_LEVELS.includes(caseItem.level)) counts.smoke += 1;
      if (FULL_LEVELS.includes(caseItem.level)) counts.full += 1;
    }
    if (isPlainObject(caseItem.knownIssue)) counts.knownIssue += 1;
  }

  return counts;
}

/**
 * Coverage warnings are derived only from enabled cases: a disabled case is
 * not part of smoke/full selection and must not paper over an L0 gap.
 */
export function collectWarnings(cases) {
  const enabled = Array.isArray(cases)
    ? cases.filter((caseItem) => isPlainObject(caseItem) && caseItem.enabled === true)
    : [];
  const features = new Set();
  const featuresWithL0 = new Set();
  const surfacesWithL0 = new Set();

  for (const caseItem of enabled) {
    const feature =
      isNonEmptyString(caseItem.feature) && FEATURE_PATTERN.test(caseItem.feature) ? caseItem.feature : null;
    if (feature) features.add(feature);
    if (caseItem.level !== 'L0') continue;
    if (feature) featuresWithL0.add(feature);
    if (SURFACES.includes(caseItem.surface)) surfacesWithL0.add(caseItem.surface);
  }

  const featuresWithoutL0 = [...features].filter((feature) => !featuresWithL0.has(feature)).sort();
  const surfacesWithoutL0 = SURFACES.filter((surface) => !surfacesWithL0.has(surface));
  const warnings = [];
  if (featuresWithoutL0.length > 0) {
    warnings.push(`feature(s) without L0 coverage: ${featuresWithoutL0.join(', ')}`);
  }
  if (surfacesWithoutL0.length > 0) {
    warnings.push(`surface(s) without L0 coverage: ${surfacesWithoutL0.join(', ')}`);
  }

  return { warnings, featuresWithoutL0, surfacesWithoutL0 };
}

export function validateCatalog(catalog) {
  const errors = [];
  if (!isPlainObject(catalog)) {
    return {
      errors: ['catalog: expected a JSON object'],
      warnings: [],
      counts: emptyCounts(),
      coverage: collectWarnings([]),
    };
  }

  if (catalog.schemaVersion !== 1) {
    errors.push(`schemaVersion: expected 1 (got ${JSON.stringify(catalog.schemaVersion)})`);
  }

  if (!Array.isArray(catalog.cases)) {
    errors.push('cases: expected an array');
    return { errors, warnings: [], counts: emptyCounts(), coverage: collectWarnings([]) };
  }
  if (catalog.cases.length === 0) errors.push('cases: must contain at least one case');

  const seenIds = new Set();
  catalog.cases.forEach((caseItem, index) => {
    validateCase(caseItem, index, errors, seenIds);
  });

  const validCases = catalog.cases.filter(isPlainObject);
  const counts = summarizeCases(validCases);
  for (const level of LEVELS) {
    if (counts.byLevel[level] === 0) errors.push(`level ${level}: at least one case is required`);
  }
  if (counts.byLevel.L0 < MIN_L0_CASES) {
    errors.push(`smoke policy: L0 cases ${counts.byLevel.L0} < ${MIN_L0_CASES}`);
  }

  const coverage = collectWarnings(validCases);
  return { errors, warnings: coverage.warnings, counts, coverage };
}

export function loadCatalog(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    return { catalog: null, error: `cannot read catalog ${filePath}: ${error.message}` };
  }
  try {
    return { catalog: JSON.parse(raw), error: null };
  } catch (error) {
    return { catalog: null, error: `catalog is not valid JSON (${filePath}): ${error.message}` };
  }
}

function displayPath(filePath) {
  const relativePath = relative(process.cwd(), filePath);
  const pathToShow = relativePath && !relativePath.startsWith('..') ? relativePath : filePath;
  return pathToShow.split('\\').join('/');
}

export function buildSummary({ filePath, catalog, result, loadError }) {
  if (loadError) {
    return {
      ok: false,
      file: filePath ? displayPath(filePath) : null,
      schemaVersion: null,
      policy: { smokeLevels: [...SMOKE_LEVELS], fullLevels: [...FULL_LEVELS] },
      counts: null,
      coverage: null,
      warnings: [],
      errors: [loadError],
    };
  }

  return {
    ok: result.errors.length === 0,
    file: displayPath(filePath),
    schemaVersion: catalog.schemaVersion ?? null,
    policy: { smokeLevels: [...SMOKE_LEVELS], fullLevels: [...FULL_LEVELS] },
    counts: { ...result.counts, warnings: result.warnings.length },
    coverage: result.coverage,
    warnings: result.warnings,
    errors: result.errors,
  };
}

function printHuman(summary) {
  console.log(`[acceptance] catalog: ${summary.file ?? '(none)'}`);
  console.log(`[acceptance] schemaVersion: ${summary.schemaVersion ?? '(invalid)'}`);
  if (summary.counts) {
    const { counts } = summary;
    console.log(`[acceptance] cases: ${counts.total} total, ${counts.enabled} enabled`);
    console.log(`[acceptance] levels: ${LEVELS.map((level) => `${level}=${counts.byLevel[level]}`).join(', ')}`);
    console.log(
      `[acceptance] smoke (${SMOKE_LEVELS.join(', ')} only): ${counts.smoke} | full (${FULL_LEVELS[0]}-${FULL_LEVELS[FULL_LEVELS.length - 1]}): ${counts.full}`,
    );
    console.log(
      `[acceptance] surfaces: ${SURFACES.map((surface) => `${surface}=${counts.bySurface[surface]}`).join(', ')}`,
    );
    console.log(
      `[acceptance] platforms: ${PLATFORMS.map((platform) => `${platform}=${counts.byPlatform[platform]}`).join(', ')}`,
    );
    console.log(
      `[acceptance] origins: ${ORIGINS.map((origin) => `${origin}=${counts.byOrigin[origin]}`).join(', ')}`,
    );
    console.log(`[acceptance] knownIssue cases: ${counts.knownIssue}`);
  }
  for (const warning of summary.warnings) console.log(`warning: ${warning}`);
  for (const error of summary.errors) console.error(`error: ${error}`);
  console.log(
    summary.ok
      ? `PASS acceptance suite valid (${summary.counts?.total ?? 0} cases)`
      : `FAIL acceptance suite invalid (${summary.errors.length} error(s))`,
  );
}

export function runCli(argv) {
  let json = false;
  let fileArg = null;
  let help = false;

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`error: unknown argument ${arg}`);
      return 1;
    }
    if (fileArg !== null) {
      console.error('error: expected at most one catalog path');
      return 1;
    }
    fileArg = arg;
  }

  if (help) {
    console.log('Usage: node scripts/acceptance/validate-suite.mjs [catalog.json] [--json]');
    console.log('');
    console.log('Validates the Clowder AI acceptance catalog. Default catalog:');
    console.log(`  ${displayPath(DEFAULT_CATALOG_PATH)}`);
    console.log('Smoke selection is exactly the enabled L0 cases; full is all enabled cases.');
    return 0;
  }

  const filePath = fileArg === null ? DEFAULT_CATALOG_PATH : resolve(process.cwd(), fileArg);
  const { catalog, error } = loadCatalog(filePath);
  const summary = buildSummary({
    filePath,
    catalog,
    result: catalog === null ? null : validateCatalog(catalog),
    loadError: error,
  });

  if (json) console.log(JSON.stringify(summary, null, 2));
  else printHuman(summary);

  return summary.ok ? 0 : 1;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  process.exitCode = runCli(process.argv.slice(2));
}
