import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Package-local import closure of the reviewed gh entry, including its scanners.
// Host API/MCP modules remain the existing executor-owned boundary, as in the packager.
export const GH_COHORT_FILES = Object.freeze([
  'packages/shared/src/deployment-defaults.ts',
  'packages/shared/src/deployment-profiles.json',
  'scripts/guarded-bin/gh',
  'scripts/lib/gh-read-cache.mjs',
  'scripts/lib/git-invocation.mjs',
  'scripts/lib/package-manager-invocation.mjs',
  'scripts/lib/secret-command-execution.mjs',
  'scripts/lib/secret-content-rules.mjs',
  'scripts/lib/secret-content-scan.mjs',
  'scripts/lib/secret-credential-paths.mjs',
  'scripts/lib/secret-curl-args.mjs',
  'scripts/lib/secret-gh-args.mjs',
  'scripts/lib/secret-gh-options.mjs',
  'scripts/lib/secret-image-payload.mjs',
  'scripts/lib/secret-outbound-args.mjs',
  'scripts/lib/secret-payload-files.mjs',
  'scripts/lib/secret-platform-auth.mjs',
  'scripts/lib/secret-send-options.mjs',
  'scripts/lib/secret-tool-io.mjs',
  'scripts/lib/secret-value-inspection.mjs',
  'scripts/lib/shell-code-inputs.mjs',
  'scripts/lib/shell-directory.mjs',
  'scripts/lib/shell-invocation.mjs',
  'scripts/lib/shell-lexical.mjs',
  'scripts/lib/shell-program-tokens.mjs',
  'scripts/lib/shell-text.mjs',
  'scripts/lib/shell-wrappers.mjs',
  'scripts/native-auth-effect.mjs',
  'scripts/native-effect-copy-namespace.mjs',
  'scripts/native-effect-find-classifier.mjs',
  'scripts/native-effect-gh-cohort.mjs',
  'scripts/native-effect-git-fetch.mjs',
  'scripts/native-effect-github-classifier.mjs',
  'scripts/native-effect-heredoc-body.mjs',
  'scripts/native-effect-heredoc.mjs',
  'scripts/native-effect-http-classifier.mjs',
  'scripts/native-effect-interpreter-source.mjs',
  'scripts/native-effect-media-classifier.mjs',
  'scripts/native-effect-output-file-roles.mjs',
  'scripts/native-effect-program-selection.mjs',
  'scripts/native-effect-repository-classifier.mjs',
  'scripts/native-effect-sed-classifier.mjs',
  'scripts/native-effect-segment-locations.mjs',
  'scripts/native-effect-shell-classifier.mjs',
  'scripts/native-effect-shell-expansion.mjs',
  'scripts/native-effect-shell-tokenizer.mjs',
  'scripts/native-effect-sqlite-classifier.mjs',
  'scripts/native-effect-target-classifier.mjs',
  'scripts/native-effect-write-effects.mjs',
  'scripts/native-secret-policy.mjs',
  'scripts/native-secret-shell.mjs',
]);
const OWN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULTS = 'packages/shared/src/deployment-defaults.ts';
const DEFAULTS_EQUIVALENT = new Map([
  ['52d58ca050c96d62785b72d7904fe371424fdf2bd016c323bd858ba27bf088e2', 'deployment-defaults-v1'],
  ['70215c672330b88b45e21aa4a922e83c278ac5c6bb14cd736dfa57c71755031e', 'deployment-defaults-v1'],
  // Works panel policy: the reviewed source and prepare-secret-runtime's ES2022 output.
  ['0c59c9d4440dda4694311311e6bad2fbb40108f841fc3b125dac9ba5dbbb9a79', 'deployment-defaults-v2'],
  ['46f2fc8fa88d54e882bb447f81d6ce247da58457f4f7991cb8d09cf67f5d637c', 'deployment-defaults-v2'],
]);
const HOST_MODULES = [
  'packages/api/dist/config/platform-authentication.js',
  'packages/mcp-server/dist/secret-tool-guard.js',
];
const MAX_FILE = 64 * 1024;
const MAX_TOTAL = 1024 * 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
// Published 234f66ae65 cohort, independently checked from immutable source.
// Source and deterministic stage normalize to the same digest. This permits
// the existing deployed wrapper in a delegation chain, never a mixed cohort.
const PREVIOUS_COHORT = 'e8ad0622c739c0b902a22f973659aafa811430da55c474b8959b814661c8d0fb';
// Reviewed #6899, merged as 0f473c7f36: existing deployments may still delegate
// through this exact 50-module source/stage cohort during a guard upgrade.
const PUBLISHED_6899_COHORT = '7bfcffb3257286345761350b492b776f7c97fed0301e26aa3248460b853e2e93';
// Reviewed #6988, merged d270a8529e. Scope inheritance changes the shared
// walker; the deployed wrapper still proves this exact complete cohort.
const PUBLISHED_6988_COHORT = '1f3f4ef41ccbe34810a6aed19a77d2482a45de18a85288e8ce045530d55aaab0';
// Reviewed #7025, merged 1534161048: retain the deployed wrapper's complete
// scanner identity while this guard upgrades its query argument grammar.
const PUBLISHED_7025_COHORT = 'c0ed34b83f30656894d2aaea8d45189bb4167ca35381819fe1c7886d5dfaf7d4';
// The prior main and deployed source agree on this complete 50-file cohort.
const PUBLISHED_PRE_RELIEF_COHORT = '63e51e7589500f0b90b81bed9a3a3195476c22543db1e331b697b3a7e65d8048';
// Reviewed #7270, merged b4a5887e77. Cats can load PR1 before this wrapper update.
const PUBLISHED_GUARD_RELIEF_COHORT = 'cb4f1f4bb587176f28d6c1c787c98ac8cf8ebcced76f44e1b789acbe376346c2';
// Immutable main 43add09b2c, also independently matched to the deployed source
// and deterministic stage: retain its complete scanner identity during this upgrade.
const PUBLISHED_PRE_SQLITE_ARGV_COHORT = '26326b979cda4045b17c4682a3b64910d669871e3b956b77d4d0b8f1d34047c8';
// F317 Veo PNG role: the bounded read leaves readSecretPayload. Main 5ee2d75ae7 and the formal boot 107
// (8869d3db2b) agree on this complete cohort, source and deterministic stage alike: keep that wrapper valid.
const PUBLISHED_PRE_VEO_PNG_COHORT = '7f7b43669caf9da22ad25b7a7af9dd7fcd083a26f7469a3f530f0bfcb4335fb7';
// F306 guard subtraction (You 2026-11-27): main 7f5606962a and the formal boot 110 (04099914bb)
// agree on this complete cohort, source and deterministic stage alike: keep that wrapper valid.
const PUBLISHED_PRE_SUBTRACTION_COHORT = '4dd0cbcaac66a3110f2522631003b9e6b20dc84970db86b61e729e77e1b3b412';
const PRE_RELIEF_FILES = GH_COHORT_FILES.filter((file) => file !== 'scripts/native-effect-copy-namespace.mjs');
const LEGACY_FILES = [
  ...PRE_RELIEF_FILES.filter((file) => file !== 'scripts/native-effect-gh-cohort.mjs'),
  'scripts/native-effect-invocation-targets.mjs',
].sort();
let ownCohort;

function boundedFile(path) {
  let fd;
  try {
    if (realpathSync(path) !== path) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE) return null;
    const bytes = Buffer.alloc(MAX_FILE + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    return count <= MAX_FILE ? bytes.subarray(0, count) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function cohort(root, stage, files = GH_COHORT_FILES) {
  const result = new Map();
  let total = 0;
  for (const logical of files) {
    const emitted = stage ? logical.replace(/\.ts$/, '.mjs') : logical;
    const path = resolve(root, emitted);
    const bytes = boundedFile(path);
    if (!bytes || (total += bytes.length) > MAX_TOTAL) return null;
    if (logical === DEFAULTS) {
      const equivalent = DEFAULTS_EQUIVALENT.get(digest(bytes));
      if (!equivalent) return null;
      result.set(logical, equivalent);
      continue;
    }
    let text = bytes.toString('utf8').replaceAll('deployment-defaults.ts', 'deployment-defaults.mjs');
    // Installed packages retain the emitter's relative import coordinates.
    const importBase = stage ? '/cohort/packages/mcp-server/dist/runtime' : '/cohort';
    for (const host of HOST_MODULES) {
      const specifier = relative(dirname(resolve(importBase, emitted)), resolve('/cohort', host)).replaceAll('\\', '/');
      text = text.replaceAll(specifier, '<host:' + host + '>');
    }
    result.set(logical, digest(text));
  }
  return result;
}

/** A matching entry alone cannot attest the scanner imports it will execute.
 * Compare every package-local module with this guard's trusted cohort. */
export function verifiedGhCohort(entry, stage) {
  if (!entry.endsWith('/scripts/guarded-bin/gh')) return false;
  ownCohort ??= cohort(OWN_ROOT, !existsSync(resolve(OWN_ROOT, DEFAULTS)));
  if (!ownCohort) return false;
  const root = resolve(dirname(entry), '../..');
  const current = existsSync(resolve(root, 'scripts/native-effect-gh-cohort.mjs'));
  const selected = cohort(root, stage, current ? GH_COHORT_FILES : LEGACY_FILES);
  if (current) {
    if (selected) {
      if (GH_COHORT_FILES.every((file) => selected.get(file) === ownCohort.get(file))) return true;
      if (
        [
          PUBLISHED_GUARD_RELIEF_COHORT,
          PUBLISHED_PRE_SQLITE_ARGV_COHORT,
          PUBLISHED_PRE_VEO_PNG_COHORT,
          PUBLISHED_PRE_SUBTRACTION_COHORT,
        ].includes(cohortDigest(selected, GH_COHORT_FILES))
      )
        return true;
    }
    const previous = selected ?? cohort(root, stage, PRE_RELIEF_FILES);
    if (!previous) return false;
    const published = cohortDigest(previous, PRE_RELIEF_FILES);
    return [PUBLISHED_6899_COHORT, PUBLISHED_6988_COHORT, PUBLISHED_7025_COHORT, PUBLISHED_PRE_RELIEF_COHORT].includes(
      published,
    );
  }
  return Boolean(selected && cohortDigest(selected, LEGACY_FILES) === PREVIOUS_COHORT);
}

function cohortDigest(selected, files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(file + '\0' + selected.get(file) + '\0');
  return hash.digest('hex');
}
