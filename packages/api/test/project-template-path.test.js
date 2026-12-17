import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { isWithinProjectRoot, resolveProjectTemplatePath } from '../dist/config/project-template-path.js';

test('keeps the configured template inside the project root', (t) => {
  const project = resolve('project-catalog');
  const configured = resolve(project, 'templates', 'cat-template.json');
  const sibling = resolve(dirname(project), 'project-catalog-other', 'cat-template.json');
  const previous = process.env.CAT_TEMPLATE_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_TEMPLATE_PATH;
    else process.env.CAT_TEMPLATE_PATH = previous;
  });

  assert.equal(isWithinProjectRoot(project, project), true);
  process.env.CAT_TEMPLATE_PATH = configured;
  assert.equal(resolveProjectTemplatePath(project), configured);
  process.env.CAT_TEMPLATE_PATH = sibling;
  assert.equal(resolveProjectTemplatePath(project), resolve(project, 'cat-template.json'));
});

test('rejects a configured Windows template on another volume', { skip: process.platform !== 'win32' }, (t) => {
  const project = resolve('G:/isolated-catalog');
  const foreign = resolve('C:/other-catalog/cat-template.json');
  const previous = process.env.CAT_TEMPLATE_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_TEMPLATE_PATH;
    else process.env.CAT_TEMPLATE_PATH = previous;
  });

  process.env.CAT_TEMPLATE_PATH = foreign;
  assert.equal(resolveProjectTemplatePath(project), resolve(project, 'cat-template.json'));
});
