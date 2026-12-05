/**
 * TranscriptWriter Tests
 * F24 Phase C: Events JSONL flush + sparse index + extractive digest.
 *
 * Red→Green: Tests written before full implementation.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

describe('TranscriptWriter', () => {
  let tmpDir;
  let writers;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'transcript-test-'));
    writers = [];
  });

  afterEach(async () => {
    await Promise.all(writers.map((writer) => writer.drainPendingWrites()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function loadModules() {
    const { TranscriptWriter } = await import('../dist/domains/cats/services/session/TranscriptWriter.js');
    return { TranscriptWriter };
  }

  async function createWriter(options = {}) {
    const { TranscriptWriter } = await loadModules();
    const writer = new TranscriptWriter({ dataDir: tmpDir, ...options });
    writers.push(writer);
    return writer;
  }

  const SESSION_INFO = {
    sessionId: 'sess-abc',
    threadId: 'thread-1',
    catId: 'opus',
    cliSessionId: 'cli-123',
    seq: 0,
  };

  describe('appendEvent()', () => {
    test('appends events to in-memory buffer', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'assistant',
        content: [{ type: 'text', text: 'Hello world' }],
      });
      writer.appendEvent(SESSION_INFO, {
        type: 'user',
        content: [{ type: 'text', text: 'Hi!' }],
      });

      assert.equal(writer.getEventCount(SESSION_INFO.sessionId), 2);
    });

    test('events have auto-incremented eventNo', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, { type: 'assistant', content: [{ type: 'text', text: 'A' }] });
      writer.appendEvent(SESSION_INFO, { type: 'user', content: [{ type: 'text', text: 'B' }] });

      const events = await writer.readActiveEvents(SESSION_INFO);
      assert.equal(events[0].eventNo, 0);
      assert.equal(events[1].eventNo, 1);
    });
  });

  describe('flush()', () => {
    test('writes events.jsonl to correct directory structure', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'assistant',
        content: [{ type: 'text', text: 'test message' }],
      });

      await writer.flush(SESSION_INFO);

      const sessionDir = join(
        tmpDir,
        'threads',
        SESSION_INFO.threadId,
        SESSION_INFO.catId,
        'sessions',
        SESSION_INFO.sessionId,
      );
      const files = await readdir(sessionDir);
      assert.ok(files.includes('events.jsonl'), `Expected events.jsonl in ${files}`);

      // Read and validate JSONL
      const content = await readFile(join(sessionDir, 'events.jsonl'), 'utf-8');
      const lines = content
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].v, 1);
      assert.equal(lines[0].threadId, 'thread-1');
      assert.equal(lines[0].catId, 'opus');
      assert.equal(lines[0].sessionId, 'sess-abc');
      assert.deepEqual(lines[0].event.content, [{ type: 'text', text: 'test message' }]);
    });

    test('telemetry events keep the raw provider session id out of live and sealed JSONL', async () => {
      const writer = await createWriter();
      await writer.appendDurableEvent(SESSION_INFO, { type: 'request_generation_assembled' }, 'inv-1');
      await writer.appendDurableEvent(SESSION_INFO, { type: 'tool_surface_telemetry' }, 'inv-1');

      const sessionDir = join(
        tmpDir,
        'threads',
        SESSION_INFO.threadId,
        SESSION_INFO.catId,
        'sessions',
        SESSION_INFO.sessionId,
      );
      const parseLines = (content) =>
        content
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
      const live = parseLines(await readFile(join(sessionDir, 'events.live.jsonl'), 'utf-8'));
      const liveTelemetry = live.find((line) => line.event.type === 'tool_surface_telemetry');
      assert.equal(liveTelemetry.cliSessionId, undefined, 'live telemetry envelope must not carry the raw id');
      assert.equal(
        live.find((line) => line.event.type === 'request_generation_assembled')?.cliSessionId,
        'cli-123',
        'lifecycle evidence keeps its existing identity contract',
      );

      await writer.flush(SESSION_INFO);
      const sealed = parseLines(await readFile(join(sessionDir, 'events.jsonl'), 'utf-8'));
      assert.equal(
        sealed.find((line) => line.event.type === 'tool_surface_telemetry')?.cliSessionId,
        undefined,
        'the sealing rebuild must not reintroduce the raw id for telemetry',
      );
      assert.equal(sealed.find((line) => line.event.type === 'request_generation_assembled')?.cliSessionId, 'cli-123');
    });

    test('writes index.json with sparse offsets', async () => {
      const writer = await createWriter({ indexStride: 2 });

      // Write 5 events
      for (let i = 0; i < 5; i++) {
        writer.appendEvent(SESSION_INFO, {
          type: 'assistant',
          content: [{ type: 'text', text: `msg ${i}` }],
        });
      }

      await writer.flush(SESSION_INFO);

      const sessionDir = join(
        tmpDir,
        'threads',
        SESSION_INFO.threadId,
        SESSION_INFO.catId,
        'sessions',
        SESSION_INFO.sessionId,
      );
      const indexContent = await readFile(join(sessionDir, 'index.json'), 'utf-8');
      const index = JSON.parse(indexContent);

      assert.equal(index.v, 1);
      assert.equal(index.eventCount, 5);
      assert.equal(index.stride, 2);
      // With stride 2 and 5 events: offsets at event 0, 2, 4
      assert.ok(index.offsets.length >= 3, `Expected >= 3 offsets, got ${index.offsets.length}`);
      assert.equal(index.offsets[0], 0); // First event always at offset 0
    });

    test('clears buffer after flush', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'assistant',
        content: [{ type: 'text', text: 'test' }],
      });

      await writer.flush(SESSION_INFO);
      assert.equal(writer.getEventCount(SESSION_INFO.sessionId), 0);
    });

    test('flush with no events is no-op', async () => {
      const writer = await createWriter();

      // Should not throw
      await writer.flush(SESSION_INFO);
      assert.equal(writer.getEventCount(SESSION_INFO.sessionId), 0);
    });
  });

  describe('generateExtractiveDigest()', () => {
    test('clipped visible messages and errors remain valid Unicode in the next-session digest', async () => {
      const writer = await createWriter();
      writer.appendEvent(SESSION_INFO, { type: 'text', content: `${'a'.repeat(1199)}😼tail` }, 'unicode-inv');
      writer.appendEvent(SESSION_INFO, { type: 'error', error: `${'e'.repeat(499)}🐾tail` }, 'unicode-inv');
      const digest = await writer.generateExtractiveDigest(SESSION_INFO, { createdAt: 1000, sealedAt: 2000 });
      assert.equal(digest.recentMessages.length, 1);
      assert.ok(digest.recentMessages[0].content.isWellFormed());
      assert.equal(digest.recentMessages[0].content, 'a'.repeat(1199));
      assert.equal(digest.errors.length, 1);
      assert.ok(digest.errors[0].message.isWellFormed());
      assert.equal(digest.errors[0].message, 'e'.repeat(499));
    });

    test('produces digest with basic session info', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'assistant',
        content: [{ type: 'text', text: 'I will edit the file' }],
      });

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.equal(digest.v, 1);
      assert.equal(digest.sessionId, 'sess-abc');
      assert.equal(digest.threadId, 'thread-1');
      assert.equal(digest.catId, 'opus');
      assert.equal(digest.seq, 0);
      assert.equal(digest.time.createdAt, 1000);
      assert.equal(digest.time.sealedAt, 2000);
    });

    test('extracts tool names from tool_use events', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'tool_use',
        name: 'Edit',
        input: { file_path: '/src/foo.ts' },
      });
      writer.appendEvent(SESSION_INFO, {
        type: 'tool_use',
        name: 'Write',
        input: { file_path: '/src/bar.ts' },
      });
      writer.appendEvent(SESSION_INFO, {
        type: 'tool_use',
        name: 'Edit',
        input: { file_path: '/src/baz.ts' },
      });

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      // Invocations section should mention tools
      const allTools = digest.invocations.flatMap((inv) => inv.toolNames ?? []);
      assert.ok(allTools.includes('Edit'));
      assert.ok(allTools.includes('Write'));
    });

    test('extracts file paths from tool_use events', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'tool_use',
        name: 'Edit',
        input: { file_path: '/src/foo.ts' },
      });
      writer.appendEvent(SESSION_INFO, {
        type: 'tool_use',
        name: 'Write',
        input: { file_path: '/src/bar.ts' },
      });

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.ok(digest.filesTouched.length >= 2);
      const paths = digest.filesTouched.map((f) => f.path);
      assert.ok(paths.includes('/src/foo.ts'));
      assert.ok(paths.includes('/src/bar.ts'));
    });

    test('extracts errors from tool_result error events', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'tool_result',
        is_error: true,
        content: 'File not found: /src/missing.ts',
      });

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.ok(digest.errors.length >= 1);
      assert.ok(digest.errors[0].message.includes('File not found'));
    });

    test('F211 E4: folds repeated recovered runtime noise into digest diagnostics', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, { type: 'tool_result', is_error: true, content: 'context canceled' }, 'inv-1');
      writer.appendEvent(SESSION_INFO, { type: 'tool_result', is_error: true, content: 'context canceled' }, 'inv-1');
      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', content: 'I recovered and finished the check.', timestamp: Date.now() },
        'inv-1',
      );

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.deepEqual(digest.errors, []);
      assert.equal(digest.diagnostics?.noise?.[0]?.kind, 'context_canceled');
      assert.equal(digest.diagnostics?.noise?.[0]?.count, 2);
      assert.deepEqual(digest.diagnostics?.noise?.[0]?.invocationIds, ['inv-1']);
      assert.equal(digest.diagnostics?.noise?.[0]?.outcome, 'recovered');
    });

    test('F211 E4: keeps one promoted error when repeated runtime noise is terminal', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'MCP refused: unsupported write tool' },
        'inv-2',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'Status: refused\nReason: MCP refused request' },
        'inv-2',
      );

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.equal(digest.diagnostics?.noise?.[0]?.kind, 'mcp_refused');
      assert.equal(digest.diagnostics?.noise?.[0]?.count, 2);
      assert.equal(digest.diagnostics?.noise?.[0]?.outcome, 'terminal');
      assert.equal(digest.errors.length, 1);
      assert.match(digest.errors[0].message, /MCP refused/i);
    });

    test('F211 E4: keeps non-MCP status refused errors out of MCP noise folding', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'billing status: refused by policy' },
        'inv-domain',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'workflow status: refused by approver' },
        'inv-domain',
      );
      writer.appendEvent(SESSION_INFO, { type: 'text', content: 'Continuing with another path.' }, 'inv-domain');

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.ok(
        !digest.diagnostics?.noise?.some((entry) => entry.kind === 'mcp_refused'),
        'non-MCP status refused text must not be classified as MCP refusal noise',
      );
      assert.equal(digest.errors.length, 2);
      assert.ok(digest.errors.every((error) => /status: refused/i.test(error.message)));
    });

    test('F211 E4: does not recover terminal noise from another invocation', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'context canceled' },
        'inv-failed',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'context canceled' },
        'inv-failed',
      );
      writer.appendEvent(SESSION_INFO, { type: 'text', content: 'A later invocation succeeded.' }, 'inv-success');

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.equal(digest.diagnostics?.noise?.[0]?.kind, 'context_canceled');
      assert.equal(digest.diagnostics?.noise?.[0]?.outcome, 'terminal');
      assert.deepEqual(digest.diagnostics?.noise?.[0]?.invocationIds, ['inv-failed']);
      assert.equal(digest.errors.length, 1);
      assert.equal(digest.errors[0].invocationId, 'inv-failed');
      assert.match(digest.errors[0].message, /context canceled/i);
    });

    test('F211 E4: preserves chronological order for retained single noise errors', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'context canceled while probing runtime' },
        'inv-chronology',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'tool_result', is_error: true, content: 'real failure: runtime store unavailable' },
        'inv-chronology',
      );

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.equal(digest.errors.length, 2);
      assert.match(digest.errors[0].message, /context canceled/i);
      assert.match(digest.errors[1].message, /real failure/i);
    });

    test('R11 P1-2: extracts from AgentMessage fields (toolName/toolInput/error), not raw NDJSON (RED)', async () => {
      // In production, appendEvent receives AgentMessage objects (cast to Record<string,unknown>).
      // AgentMessage uses toolName/toolInput (not name/input) and type:'error'+error (not is_error+content).
      // The digest extractor must read the correct fields.
      const writer = await createWriter();

      // Real AgentMessage shape for tool_use (from ClaudeAgentService)
      writer.appendEvent(SESSION_INFO, {
        type: 'tool_use',
        catId: 'opus',
        toolName: 'Edit',
        toolInput: { file_path: '/src/foo.ts' },
        timestamp: Date.now(),
      });
      writer.appendEvent(SESSION_INFO, {
        type: 'tool_use',
        catId: 'opus',
        toolName: 'Write',
        toolInput: { file_path: '/src/bar.ts' },
        timestamp: Date.now(),
      });

      // Real AgentMessage shape for error (type='error' + error field)
      writer.appendEvent(SESSION_INFO, {
        type: 'error',
        catId: 'opus',
        error: 'File not found: /src/missing.ts',
        timestamp: Date.now(),
      });

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      // Tool names must be extracted from toolName field
      const allTools = digest.invocations.flatMap((inv) => inv.toolNames ?? []);
      assert.ok(allTools.includes('Edit'), 'digest must extract toolName="Edit" from AgentMessage');
      assert.ok(allTools.includes('Write'), 'digest must extract toolName="Write" from AgentMessage');

      // File paths must be extracted from toolInput field
      const paths = digest.filesTouched.map((f) => f.path);
      assert.ok(paths.includes('/src/foo.ts'), 'digest must extract file_path from toolInput');
      assert.ok(paths.includes('/src/bar.ts'), 'digest must extract file_path from toolInput');

      // Errors must be extracted from type='error' messages
      assert.ok(digest.errors.length >= 1, 'digest must extract errors from AgentMessage error type');
      assert.ok(
        digest.errors[0].message.includes('File not found'),
        'error message must come from AgentMessage.error field',
      );
    });

    test('captures recent visible assistant text for session-continuity bootstrap', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'text',
        catId: 'codex',
        content: '我接球继续 review，球在我手上。',
        timestamp: Date.now(),
      });
      writer.appendEvent(SESSION_INFO, {
        type: 'system_info',
        catId: 'codex',
        content: JSON.stringify({ type: 'context_health' }),
        timestamp: Date.now(),
      });
      writer.appendEvent(SESSION_INFO, {
        type: 'assistant',
        content: [{ type: 'text', text: '@opus\n请继续 merge-gate。' }],
      });

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.ok(Array.isArray(digest.recentMessages), 'digest should expose recent visible messages');
      assert.deepEqual(
        digest.recentMessages.map((msg) => msg.content),
        ['我接球继续 review，球在我手上。', '@opus\n请继续 merge-gate。'],
        'digest should include visible text and exclude system_info noise',
      );
    });

    test('coalesces streamed text chunks before keeping recent messages', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'codex', content: 'Hello ', textMode: 'append', timestamp: Date.now() },
        'inv-stream',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'codex', content: 'world', textMode: 'append', timestamp: Date.now() },
        'inv-stream',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'codex', content: 'Draft', textMode: 'replace', timestamp: Date.now() },
        'inv-replace',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'codex', content: 'Final answer', textMode: 'replace', timestamp: Date.now() },
        'inv-replace',
      );

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.deepEqual(
        digest.recentMessages.map((msg) => msg.content),
        ['Hello world', 'Final answer'],
        'stream chunks should not occupy separate recent message slots',
      );
    });

    test('preserves repeated-cat turn boundaries within one invocation', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'codex', content: 'Codex first ', textMode: 'append', timestamp: Date.now() },
        'inv-route',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'codex', content: 'turn', textMode: 'append', timestamp: Date.now() },
        'inv-route',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'opus', content: 'Opus middle turn', textMode: 'append', timestamp: Date.now() },
        'inv-route',
      );
      writer.appendEvent(
        SESSION_INFO,
        { type: 'text', catId: 'codex', content: 'Codex second turn', textMode: 'append', timestamp: Date.now() },
        'inv-route',
      );

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.deepEqual(
        digest.recentMessages.map((msg) => msg.content),
        ['Codex first turn', 'Opus middle turn', 'Codex second turn'],
        'same-cat streams separated by another visible turn must remain distinct recent messages',
      );
    });

    test('excludes leaked tool-call payloads from recent visible messages', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        {
          type: 'text',
          catId: 'codex',
          content: `先看实现，再补测试。

{"tool_uses":[{"recipient_name":"functions.exec_command","parameters":{"cmd":"sed -n '1,220p' foo.ts"}}]}`,
          timestamp: Date.now(),
        },
        'inv-leak',
      );

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.deepEqual(
        digest.recentMessages.map((msg) => msg.content),
        ['先看实现，再补测试。'],
        'digest should match the stripped user-visible assistant text',
      );
      assert.ok(digest.recentMessages.every((msg) => !msg.content.includes('tool_uses')));
      assert.ok(digest.recentMessages.every((msg) => !msg.content.includes('recipient_name')));
    });

    test('excludes leaked tool-call payloads split across streamed text chunks', async () => {
      const writer = await createWriter();

      writer.appendEvent(
        SESSION_INFO,
        {
          type: 'text',
          catId: 'codex',
          content: `先看实现，再补测试。

{`,
          textMode: 'append',
          timestamp: Date.now(),
        },
        'inv-split-leak',
      );
      writer.appendEvent(
        SESSION_INFO,
        {
          type: 'text',
          catId: 'codex',
          content: `"tool_uses":[{"recipient_name":"functions.exec_command","parameters":{"cmd":"echo leaked"}}]}`,
          textMode: 'append',
          timestamp: Date.now(),
        },
        'inv-split-leak',
      );

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.deepEqual(
        digest.recentMessages.map((msg) => msg.content),
        ['先看实现，再补测试。'],
        'digest should strip payloads that only become detectable after stream coalescing',
      );
      assert.ok(digest.recentMessages.every((msg) => !msg.content.includes('tool_uses')));
      assert.ok(digest.recentMessages.every((msg) => !msg.content.includes('recipient_name')));
    });

    test('captures latest continuity capsule from session seal system_info', async () => {
      const writer = await createWriter();

      const continuityCapsule = {
        v: 1,
        threadId: 'thread-1',
        catId: 'codex',
        mode: 'independent',
        a2aEnabled: true,
        ballState: 'in_progress',
        continuationReason: 'threshold_seal',
        createdAt: 1234,
        invocationId: 'inv-1',
        seal: { sessionId: 'sess-1', sessionSeq: 1, reason: 'threshold' },
      };
      writer.appendEvent(SESSION_INFO, {
        type: 'system_info',
        catId: 'codex',
        content: JSON.stringify({ type: 'session_seal_requested', continuityCapsule }),
        timestamp: Date.now(),
      });

      const digest = await writer.generateExtractiveDigest(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      assert.deepEqual(digest.continuityCapsule, continuityCapsule);
    });

    test('writes digest.extractive.json during flush', async () => {
      const writer = await createWriter();

      writer.appendEvent(SESSION_INFO, {
        type: 'assistant',
        content: [{ type: 'text', text: 'done' }],
      });

      await writer.flush(SESSION_INFO, {
        createdAt: 1000,
        sealedAt: 2000,
      });

      const sessionDir = join(
        tmpDir,
        'threads',
        SESSION_INFO.threadId,
        SESSION_INFO.catId,
        'sessions',
        SESSION_INFO.sessionId,
      );
      const digestContent = await readFile(join(sessionDir, 'digest.extractive.json'), 'utf-8');
      const digest = JSON.parse(digestContent);
      assert.equal(digest.v, 1);
      assert.equal(digest.sessionId, 'sess-abc');
    });
  });
});
