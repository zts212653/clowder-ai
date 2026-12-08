import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractRecentArtifacts } from '../../src/domains/cats/services/agents/routing/artifact-tracking.js';
import { aggregateThreadArtifacts } from '../../src/domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import { readNativeFileResultEvidence } from '../../src/domains/cats/services/session/file-evidence/native-file-result-evidence.js';
import { TranscriptWriter } from '../../src/domains/cats/services/session/TranscriptWriter.js';

test('the transcript accepts a valid absolute result path as file evidence', () => {
  const good = { kind: 'claude-post-tool-result', absolutePath: '/real/file.txt' };
  assert.deepEqual(readNativeFileResultEvidence(good), good);
  for (const entry of [
    { ...good, kind: 'unrecognized' },
    { ...good, absolutePath: 'relative.txt' },
    { ...good, absolutePath: '/bad\0path' },
    { kind: good.kind, cwd: '/current', toolInput: { file_path: 'file.txt' } },
  ])
    assert.equal(readNativeFileResultEvidence(entry), undefined);
});

test('new native file results preserve the actual path at birth across restart and two tool working directories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'f309-file-birth-'));
  const writer = new TranscriptWriter({ dataDir: dir });
  const session = { sessionId: 's1', threadId: 't1', catId: 'opus5', seq: 0 };
  try {
    for (const [index, cwd] of ['/actual/A', '/actual/B'].entries()) {
      writer.appendEvent(
        session,
        {
          type: 'tool_use',
          catId: 'opus5',
          toolName: 'Write',
          toolUseId: `tool-${index}`,
          toolInput: { file_path: 'notes.txt' },
          fileResultEvidence: { kind: 'claude-post-tool-result', absolutePath: `${cwd}/notes.txt` },
          timestamp: Date.now(),
        },
        `invocation-${index}`,
      );
    }
    writer.appendEvent(
      session,
      {
        type: 'tool_use',
        catId: 'opus5',
        toolName: 'Write',
        toolUseId: 'missing-result-path',
        toolInput: { file_path: 'legacy.txt' },
        timestamp: Date.now(),
      },
      'unknown',
    );
    await writer.drainPendingWrites();
    const restarted = new TranscriptWriter({ dataDir: dir });
    const files = await restarted.getFilesTouched(session.sessionId, session);
    assert.deepEqual(files.map((file) => file.path).sort(), [
      '/actual/A/notes.txt',
      '/actual/B/notes.txt',
      'legacy.txt',
    ]);
    const ledger = extractRecentArtifacts({ filesTouched: files, prTasks: [], catId: 'opus5' });
    const artifacts = aggregateThreadArtifacts({ fileLedger: ledger, messages: [], prTasks: [] });
    assert.deepEqual(artifacts.map((artifact) => artifact.ref).sort(), [
      '/actual/A/notes.txt',
      '/actual/B/notes.txt',
      'legacy.txt',
    ]);
  } finally {
    await writer.drainPendingWrites();
    await rm(dir, { recursive: true, force: true });
  }
});
