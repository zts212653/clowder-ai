import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('F277 cat_cafe_propose_thread declaredWorkMode contract', () => {
  test('schema exposes the four exact placement modes and explains standalone birth-only semantics', async () => {
    const { createServer } = await import('../dist/index.js');
    const tool = createServer()._registeredTools.cat_cafe_propose_thread;
    const field = tool.inputSchema._def.shape().declaredWorkMode;

    assert.ok(field?.isOptional(), 'declaredWorkMode remains optional for legacy callers');
    const description = field._def.innerType?._def.description ?? field._def.description ?? '';
    assert.match(description, /subtask/);
    assert.match(description, /parallel/);
    assert.match(description, /investigation/);
    assert.match(description, /standalone/);
    assert.match(description, /birth|出生/i);
  });

  test('handler forwards declaredWorkMode to the callback API', async () => {
    const { handleProposeThread } = await import('../dist/tools/callback-tools.js');
    assert.match(handleProposeThread.toString(), /declaredWorkMode/);
  });

  test('tool and schema descriptions state F-number title prefix and title-first default group priority', async () => {
    const { createServer } = await import('../dist/index.js');
    const tool = createServer()._registeredTools.cat_cafe_propose_thread;
    const groupField = tool.inputSchema._def.shape().suggestedGroupId;
    const titleField = tool.inputSchema._def.shape().title;
    const groupDesc = groupField._def.innerType?._def.description ?? groupField._def.description ?? '';
    const titleDesc = titleField._def.description ?? '';

    assert.match(tool.description, /F320 bugfix/);
    assert.doesNotMatch(tool.description, /suggests the source conversation Group, then a title F-number match/i);
    assert.match(groupDesc, /title F-number.*first.*source conversation Group/i);
    assert.doesNotMatch(groupDesc, /suggest the source conversation Group, then a title F-number match/i);
    assert.match(titleDesc, /F320 bugfix/);
  });
});
