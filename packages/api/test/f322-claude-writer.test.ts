import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  hasClaudeRegisteredSessionWriter,
  hasClaudeSessionWriter,
  inspectClaudeLocalSession,
} from '../src/domains/cats/services/session/import/LocalSessionInspection.js';

test('Claude live-process registry blocks the exact session without reading any conversation history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'f322-claude-writer-'));
  try {
    await mkdir(join(root, 'sessions'));
    await writeFile(
      join(root, 'sessions', `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'running', cwd: '/project' }),
    );
    assert.equal(await hasClaudeRegisteredSessionWriter(root, 'running'), true);
    assert.equal(await hasClaudeRegisteredSessionWriter(root, 'another'), false);
    await writeFile(
      join(root, 'sessions', `${process.pid}.json`),
      JSON.stringify({ pid: 999999999, sessionId: 'running' }),
    );
    assert.equal(await hasClaudeRegisteredSessionWriter(root, 'running'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'Windows Claude exact transcript is busy only while a real write handle is open',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'f322-claude-file-share-'));
    try {
      const transcript = join(root, "transcript-引号'.jsonl");
      await writeFile(transcript, '{}\n');
      assert.equal(await hasClaudeSessionWriter(transcript), false);
      const writer = await open(transcript, 'r+');
      try {
        assert.equal(await hasClaudeSessionWriter(transcript), true);
      } finally {
        await writer.close();
      }
      assert.equal(await hasClaudeSessionWriter(transcript), false);
      await assert.rejects(hasClaudeSessionWriter(join(root, 'missing.jsonl')), /Unable to verify/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'Windows Claude inspection returns the exact SDK session with a drive-qualified cwd',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'f322-claude-win-session-'));
    const prior = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = root;
      const cwd = join(root, 'project');
      const directory = join(root, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      const sessionId = '019aaaaa-1111-7111-8111-111111111111';
      await mkdir(cwd);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `${sessionId}.jsonl`),
        JSON.stringify({
          cwd,
          sessionId,
          timestamp: '2026-12-03T00:00:00.000Z',
          type: 'user',
          parentUuid: null,
          uuid: '019aaaaa-1111-7111-8111-222222222222',
          isSidechain: false,
          message: { role: 'user', content: 'Synthetic Windows history' },
        }) + '\n',
      );
      const { getSessionInfo } = await import('@anthropic-ai/claude-agent-sdk');
      assert.equal(
        (await getSessionInfo(sessionId))?.cwd,
        cwd,
        'locked SDK must find the fixture before the Host probe',
      );
      const actual = await inspectClaudeLocalSession(sessionId);
      assert.equal(actual.sessionId, sessionId);
      assert.equal(actual.projectPath, cwd);
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prior;
      await rm(root, { recursive: true, force: true });
    }
  },
);
