import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const PROJECT_MANIFESTS = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'pom.xml',
  'build.gradle',
  'Gemfile',
  'composer.json',
  'pubspec.yaml',
];

function hasProjectManifest(dir: string): boolean {
  return PROJECT_MANIFESTS.some((f) => existsSync(join(dir, f)));
}

export function projectSourceCoordinates(docsRoot: string) {
  if (existsSync(join(docsRoot, 'features')) || existsSync(join(docsRoot, 'decisions'))) {
    return { generic: false, scanRoot: docsRoot };
  }
  if (hasProjectManifest(docsRoot)) return { generic: true, scanRoot: docsRoot };
  const parent = resolve(docsRoot, '..');
  if (parent !== resolve(docsRoot) && hasProjectManifest(parent)) return { generic: true, scanRoot: parent };
  return { generic: false, scanRoot: docsRoot };
}
