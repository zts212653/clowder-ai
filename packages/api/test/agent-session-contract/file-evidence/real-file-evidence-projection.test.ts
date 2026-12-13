import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecentWork, projectRecentWorks } from '@cat-cafe/shared/recent-works';
import { extractRecentArtifacts } from '../../../src/domains/cats/services/agents/routing/artifact-tracking.js';
import {
  aggregateThreadArtifacts,
  collectThreadMessageArtifacts,
  type WorkspaceLinkArtifactReader,
} from '../../../src/domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import type { IMessageStore, StoredMessage } from '../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { projectSessionEvent } from '../../../src/domains/cats/services/agents/session-contract/event-projection.js';
import {
  materializeFilesTouched,
  recordFilesTouched,
} from '../../../src/domains/cats/services/session/file-evidence/transcript-file-touches.js';
import { readNativeFileResultEvidence } from '../../../src/domains/cats/services/session/file-evidence/native-file-result-evidence.js';
import { TranscriptWriter } from '../../../src/domains/cats/services/session/TranscriptWriter.js';

const EVIDENCE = { kind: 'claude-post-tool-result' } as const;
const ctx = { catId: 'opus5' as never, metadata: {} as never };

function project(event: Record<string, unknown>) {
  return projectSessionEvent(event as never, ctx);
}

interface TranscriptSession {
  sessionId: string;
  threadId: string;
  catId: string;
  seq: number;
}

async function withTranscript(
  run: (writer: TranscriptWriter, dir: string, session: TranscriptSession) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'r32-file-evidence-'));
  const writer = new TranscriptWriter({ dataDir: dir });
  try {
    await run(writer, dir, { sessionId: 's1', threadId: 't1', catId: 'opus5', seq: 0 });
  } finally {
    await writer.drainPendingWrites();
    await rm(dir, { recursive: true, force: true });
  }
}

function storeOf(messages: StoredMessage[]): Pick<IMessageStore, 'getByThread' | 'getByThreadBefore'> {
  return {
    getByThread: async () => messages,
    getByThreadBefore: async () => [],
  };
}

test('real file evidence accepts host-absolute paths on both path families and rejects relative paths', () => {
  for (const absolutePath of ['/real/file.txt', 'C:\\work\\file.txt', 'C:/work/file.txt']) {
    assert.deepEqual(readNativeFileResultEvidence({ ...EVIDENCE, absolutePath }), { ...EVIDENCE, absolutePath });
  }
  for (const absolutePath of ['relative.txt', '', 'C:file.txt', '/bad\0path']) {
    assert.equal(readNativeFileResultEvidence({ ...EVIDENCE, absolutePath }), undefined);
  }
});

test('a completed native result projected as tool_result keeps its real path in the session ledger', async () => {
  await withTranscript(async (writer, dir, session) => {
    const call = project({ type: 'tool_call', callId: 'c1', name: 'Write', input: { file_path: 'report.html' } });
    assert.equal(call[0]?.type, 'tool_use');
    assert.equal(call[0]?.toolName, 'Write');
    const evidence = project({
      type: 'file_result_evidence',
      callId: 'c1',
      name: 'Write',
      evidence: { ...EVIDENCE, absolutePath: 'C:\\work\\report.html' },
    });
    assert.equal(evidence[0]?.type, 'tool_result');
    for (const message of [...call, ...evidence])
      writer.appendEvent(session as never, message as never, 'inv-1');
    await writer.drainPendingWrites();
    const files = await new TranscriptWriter({ dataDir: dir }).getFilesTouched(session.sessionId, session);
    assert.deepEqual(files.find((file) => file.path === 'C:\\work\\report.html')?.ops, ['create']);
  });
});

test('a failed, unknown, or status-less native result never contributes a file path', () => {
  for (const toolResultStatus of ['error', 'unknown', undefined]) {
    const files = new Map<string, Set<string>>();
    recordFilesTouched(
      files,
      {
        type: 'tool_result',
        toolName: 'Write',
        toolResultStatus,
        fileResultEvidence: { ...EVIDENCE, absolutePath: '/secret/report.html' },
      },
      'Write',
    );
    assert.deepEqual([...files.keys()], []);
  }
  // Output text and tool input are not success evidence; only the attested native path is.
  const textOnly = new Map<string, Set<string>>();
  recordFilesTouched(
    textOnly,
    {
      type: 'tool_result',
      toolName: 'Write',
      toolResultStatus: 'ok',
      toolInput: { file_path: '/secret/report.html' },
      content: 'File written to /secret/report.html',
    },
    'Write',
  );
  assert.deepEqual([...textOnly.keys()], []);

  const files = new Map<string, Set<string>>();
  recordFilesTouched(
    files,
    {
      type: 'tool_result',
      toolName: 'Write',
      toolResultStatus: 'ok',
      fileResultEvidence: { ...EVIDENCE, absolutePath: '/real/report.html' },
    },
    'Write',
  );
  assert.deepEqual([...files.keys()], ['/real/report.html']);
});

test('CLI success and failure project faithfully; a touched file is ledger evidence, never a work', async () => {
  const call = project({
    type: 'tool_call',
    callId: 'cli-1',
    name: 'Write',
    input: { file_path: 'report.html', content: '<html/>' },
  });
  assert.deepEqual(call[0]?.toolInput, { file_path: 'report.html', content: '<html/>' });
  assert.equal(project({ type: 'tool_result', callId: 'cli-1', status: 'ok', output: 'done' })[0]?.toolResultStatus, 'ok');
  assert.equal(
    project({ type: 'tool_result', callId: 'cli-2', status: 'error', output: 'denied' })[0]?.toolResultStatus,
    'error',
  );

  await withTranscript(async (writer, _dir, session) => {
    for (const message of [call[0]!, project({ type: 'tool_result', callId: 'cli-1', status: 'ok' })[0]!])
      writer.appendEvent(session as never, message as never, 'inv-1');
    await writer.drainPendingWrites();
    const files = await writer.getFilesTouched(session.sessionId, session);
    const ledger = extractRecentArtifacts({ filesTouched: files, prTasks: [], catId: 'opus5' });
    assert.deepEqual(
      ledger.map(({ ref, ops }) => ({ ref, ops })),
      [{ ref: 'report.html', ops: ['create'] }],
    );
    const projected = aggregateThreadArtifacts({ fileLedger: ledger, messages: [], prTasks: [] });
    assert.equal(projected[0]?.fileLedgerRef, 'report.html');
    assert.equal(isRecentWork(projected[0]!), false);
    assert.deepEqual(
      projectRecentWorks(
        projected.map((artifact) => ({ ...artifact, threadId: 't1', threadTitle: 'T' })),
        'unavailable',
        10,
      ),
      [],
    );
  });
});

test('only an explicit delivered link is a work; a bare path or tool result text is not', async () => {
  const delivered: StoredMessage = {
    id: 'm1',
    catId: 'opus5',
    userId: 'u1',
    threadId: 't1',
    timestamp: 10,
    content: '已生成 [report.html](./report.html)',
  } as unknown as StoredMessage;
  const bare: StoredMessage = {
    id: 'm2',
    catId: 'opus5',
    userId: 'u1',
    threadId: 't1',
    timestamp: 11,
    content: '已生成 report.html',
  } as unknown as StoredMessage;
  const url = '/api/workspace/file/download?worktreeId=w&path=report.html';
  const readLinked: WorkspaceLinkArtifactReader = async (message) =>
    (message.content ?? '').includes('](')
      ? [
          {
            type: 'file',
            name: 'report.html',
            catId: 'opus5',
            createdAt: message.timestamp,
            sourceMessageId: message.id,
            url,
            ref: url,
          },
        ]
      : [];

  const works = await collectThreadMessageArtifacts(storeOf([delivered]), 't1', 'u1', undefined, true, readLinked);
  assert.equal(works.length, 1);
  assert.equal(isRecentWork(works[0]!), true);
  assert.deepEqual(
    await collectThreadMessageArtifacts(storeOf([bare]), 't1', 'u1', undefined, true, readLinked),
    [],
  );
});

test('reading a file stays a transcript observation and never becomes a work', () => {
  const files = new Map<string, Set<string>>();
  recordFilesTouched(files, { type: 'tool_use', toolName: 'Read', toolInput: { file_path: 'src/index.ts' } }, 'Read');
  const touches = materializeFilesTouched(files);
  assert.deepEqual(touches, [{ path: 'src/index.ts', ops: ['read'] }]);
  assert.deepEqual(extractRecentArtifacts({ filesTouched: touches, prTasks: [], catId: 'opus5' }), []);
});
