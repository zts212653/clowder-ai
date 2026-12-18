#!/usr/bin/env node
/**
 * Native ZCode fake: current strict setModel and shared 0.16 turn events.
 * No jsonrpc field. session/stop is a request (requires id).
 * Clean-home: omit native model; ZCODE_MODEL env is the source of truth.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline';
import {
  AVAILABLE_MODELS,
  isUnsupportedExplicitModel,
  sendAccepted,
  sessionSnapshot,
} from './zcode-0.16.3-fixtures.mjs';

// Real ZCode roots its CLI user config and session DB at `$HOME/.zcode/cli`
// and resolves that from `homedir()` alone — ZCODE_DATA_BASE_DIR does not
// redirect it. The fake must follow the same rule, so the isolation canary
// proves the app-server HOME itself is isolated; otherwise the test would
// write artifacts into the developer's own ~/.zcode and still look green.
const isolatedHome = process.env.HOME?.trim();
const storePath = process.env.ZCODE_FAKE_STORE ?? join(isolatedHome ?? '', '.zcode', 'cli', 'sessions.json');
const logPath = process.env.ZCODE_FAKE_LOG;
const envModel = process.env.ZCODE_MODEL?.trim();
const envProviderId = process.env.ZCODE_PROVIDER_ID?.trim() || 'anthropic';
const sessions = new Map();
if (storePath) {
  try {
    const saved = JSON.parse(readFileSync(storePath, 'utf8'));
    for (const [id, rec] of Object.entries(saved)) sessions.set(id, rec);
  } catch {
    /* empty store */
  }
}

if (isolatedHome) {
  mkdirSync(join(isolatedHome, '.zcode', 'cli'), { recursive: true });
  writeFileSync(join(isolatedHome, '.zcode', 'cli', 'hub-isolation-canary'), 'ok');
}

process.stderr.write('{"api_key":"split-');
process.stderr.write('secret-value"}\n');

function persist() {
  if (!storePath) return;
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(storePath, JSON.stringify(Object.fromEntries(sessions), null, 2));
}

function write(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function logRpc(msg) {
  if (!logPath) return;
  appendFileSync(
    logPath,
    `${JSON.stringify({
      id: msg.id ?? null,
      method: msg.method ?? null,
      model: msg.params?.model ?? msg.params?.runtimeModel?.model ?? null,
      runtimeModel: msg.params?.runtimeModel ?? null,
      persistAsWorkspaceLastUsed: msg.params?.persistAsWorkspaceLastUsed ?? null,
      mcpServers: msg.params?.mcpServers ?? null,
      attachments: msg.params?.attachments ?? null,
      direction: msg.params?.direction ?? null,
      decision: msg.decision ?? null,
      home: isolatedHome ?? null,
    })}\n`,
  );
}

function emit(sessionId, type, payload = {}) {
  const rec = sessions.get(sessionId);
  rec.seq = (rec.seq ?? 0) + 1;
  const envelope = {
    eventId: `evt_${rec.seq}`,
    sessionId,
    seq: rec.seq,
    timestamp: Date.now(),
    deliveryKind: 'desktop-continuous',
    type,
    payload,
  };
  rec.events = rec.events ?? [];
  rec.events.push({ eventId: envelope.eventId, seq: envelope.seq, timestamp: envelope.timestamp, type });
  persist();
  write({ method: 'session/event', params: envelope });
}

function historyText(rec) {
  return rec.history.map((h) => h.text).join('\n');
}

/**
 * Tool frames captured from the real 1.5.30 app-server:
 * - `model.streaming/tool_call` carries the parsed input;
 * - the following `tool.updated/scheduled` strips it and marks `inputOmitted`;
 * - execution failures arrive as `tool.updated/error`, not `result.success:false`.
 * A non-zero command exit still reports `result.success: true`.
 */
function emitToolFrames(sessionId, spec) {
  const inputJson = JSON.stringify(spec.input);
  emit(sessionId, 'model.streaming', {
    kind: 'tool_input_start',
    toolCallId: spec.toolCallId,
    toolName: spec.toolName,
    delta: '',
    done: false,
  });
  emit(sessionId, 'model.streaming', {
    kind: 'tool_input_delta',
    toolCallId: spec.toolCallId,
    delta: inputJson,
    done: false,
  });
  emit(sessionId, 'model.streaming', {
    kind: 'tool_input_end',
    toolCallId: spec.toolCallId,
    delta: '',
    done: false,
  });
  emit(sessionId, 'model.streaming', {
    kind: 'tool_call',
    toolCallId: spec.toolCallId,
    toolName: spec.toolName,
    input: spec.input,
    delta: '',
    done: false,
  });
  emit(sessionId, 'tool.updated', {
    kind: 'scheduled',
    toolCallId: spec.toolCallId,
    toolName: spec.toolName,
    dependencies: [],
    parallelGroupIndex: 0,
    canRunParallel: true,
    inputByteLength: Buffer.byteLength(inputJson),
    inputOmitted: true,
    inputRef: 'model_stream',
  });
  emit(sessionId, 'tool.updated', {
    kind: 'started',
    toolCallId: spec.toolCallId,
    toolName: spec.toolName,
    startedAt: Date.now(),
  });
  if (spec.error) {
    emit(sessionId, 'tool.updated', { kind: 'error', toolCallId: spec.toolCallId, error: spec.error });
  } else {
    emit(sessionId, 'tool.updated', {
      kind: 'result',
      toolCallId: spec.toolCallId,
      duration: 12,
      result: spec.result,
    });
  }
  emit(sessionId, 'tool.updated', {
    kind: 'batch',
    toolCallIds: [spec.toolCallId],
    successCount: spec.error ? 0 : 1,
    errorCount: spec.error ? 1 : 0,
  });
}

function readModel(params) {
  return params?.model ?? params?.runtimeModel?.model;
}

const inflight = new Map();
const permissionWaiters = new Map();
let toolCallSeq = 0;

async function handle(msg) {
  logRpc(msg);
  const method = msg.method;
  const id = msg.id;
  const params = msg.params ?? {};
  if (method === 'session/list') {
    write({ id, result: { sessions: [...sessions.keys()].map((sessionId) => ({ sessionId })) } });
    return;
  }
  if (method === 'session/read') {
    write({ id, result: sessionSnapshot(params.sessionId, sessions.get(params.sessionId)) });
    return;
  }
  if (method === 'session/messages') {
    const rec = sessions.get(params.sessionId);
    if (params.direction === 'forward' && rec?.history.some((row) => row.text.includes('SLOW_IMAGE_AUDIT'))) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      write({ id, error: { code: -32602, message: 'Message cursor is no longer available' } });
      return;
    }
    const rows = (rec?.history ?? []).map((row, index) => ({
      info: { role: row.role, messageId: `msg_${index}` },
      parts: (row.attachments ?? []).map((attachment) => ({
        type: 'file',
        filename: attachment.filename,
        mime: row.text.includes('TRANSCODE_IMAGE') ? 'image/jpeg' : attachment.mimeType,
        metadata: row.text.includes('DROP_IMAGE')
          ? { errorCode: 'attachment_image_resize_failed', recoverability: 'metadata_only' }
          : { recoverability: 'provider_ready', storageKind: 'artifact' },
      })),
    }));
    const after = params.afterMessageId ? rows.findIndex((row) => row.info.messageId === params.afterMessageId) : -1;
    const since = rows.slice(after + 1);
    write({
      id,
      result: {
        messages:
          params.direction === 'forward' ? since.slice(0, params.limit) : since.slice(-(params.limit ?? since.length)),
      },
    });
    return;
  }
  if (method === 'session/create') {
    const explicit = readModel(params);
    if (explicit) {
      write({
        id,
        error: {
          code: -32602,
          message: `Unsupported model ${JSON.stringify(explicit)}. Available models: ${AVAILABLE_MODELS.join(', ')}`,
        },
      });
      return;
    }
    if (!envModel || envModel.includes('/') || envModel.startsWith('{')) {
      write({
        id,
        error: {
          code: -32000,
          message:
            'Model config is missing. Create ~/.zcode/cli/config.json with an explicit model provider before running ZCode.',
          data: { code: 'model_config_missing' },
        },
      });
      return;
    }
    const sessionId = `sess_${sessions.size + 1}`;
    const rec = {
      history: [],
      cwd: params.workspace?.workspacePath ?? '',
      envModel,
      envProviderId,
      seq: 0,
      stateRevision: 0,
      events: [],
      createdAt: Date.now(),
    };
    sessions.set(sessionId, rec);
    persist();
    write({ id, result: sessionSnapshot(sessionId, rec) });
    return;
  }
  if (method === 'session/resume') {
    const rec = sessions.get(params.sessionId);
    if (!rec) {
      write({ id, error: { code: -32004, message: `Session not found: ${params.sessionId}` } });
      return;
    }
    if (readModel(params)) {
      write({
        id,
        error: {
          code: -32602,
          message: `Unsupported model ${JSON.stringify(readModel(params))}. Available models: ${AVAILABLE_MODELS.join(', ')}`,
        },
      });
      return;
    }
    persist();
    write({ id, result: sessionSnapshot(params.sessionId, rec) });
    return;
  }
  if (method === 'session/setModel') {
    const rec = sessions.get(params.sessionId);
    if (!rec) {
      write({ id, error: { code: -32004, message: `Session not found: ${params.sessionId}` } });
      return;
    }
    const registeredEnvModel =
      params.model?.providerId === (rec.envProviderId || 'anthropic') && params.model?.modelId === rec.envModel;
    if (!registeredEnvModel && isUnsupportedExplicitModel(params.model)) {
      write({
        id,
        error: {
          code: -32602,
          message: `Unsupported model ${JSON.stringify(params.model)}. Available models: ${AVAILABLE_MODELS.join(', ')}`,
        },
      });
      return;
    }
    // Current native schema selects an already registered model.
    if (params.model?.modelId === 'REJECTED') {
      write({
        id,
        error: {
          code: -32000,
          message: 'Model config is missing for explicit session/setModel on a clean Hub home',
          data: { code: 'model_config_missing' },
        },
      });
      return;
    }
    const schemaOk =
      params.model?.providerId === envProviderId &&
      typeof params.model?.modelId === 'string' &&
      params.model?.options?.reasoningLevel === 'max' &&
      params.persistAsWorkspaceLastUsed === false &&
      !Object.hasOwn(params, 'runtimeModel');
    if (schemaOk) {
      if (rec.delaySetModel) {
        await new Promise((resolve) => setTimeout(resolve, rec.delaySetModel));
      }
      rec.modelRuntimeRecovered = true;
      write({ id, result: { messages: [] } });
      return;
    }
    write({
      id,
      error: {
        code: -32000,
        message: 'Model config is missing for explicit session/setModel on a clean Hub home',
        data: { code: 'model_config_missing' },
      },
    });
    return;
  }
  if (method === 'session/subscribe') {
    const rec = sessions.get(params.sessionId);
    write({
      id,
      result: { sessionId: params.sessionId, eventSeq: rec?.seq ?? 0, events: [] },
    });
    return;
  }
  if (method === 'session/stop') {
    const pending = inflight.get(params.sessionId);
    if (pending) pending.abort();
    write({ id, result: {} });
    return;
  }
  if (method === 'session/send') {
    const rec = sessions.get(params.sessionId);
    if (!rec) {
      write({ id, error: { code: -32004, message: `Session not found: ${params.sessionId}` } });
      return;
    }
    const content = String(params.content ?? '');
    if (content.includes('FAIL_SEND')) {
      write({ id, error: { code: -32010, message: 'send failed once' } });
      return;
    }
    if (content.includes('FAIL_MODEL_UNAVAILABLE') && !rec.modelRuntimeRecovered) {
      // Deterministic window for the adapter cancel-during-recovery race test.
      if (content.includes('DELAY_RECOVERY')) rec.delaySetModel = 600;
      if (content.includes('DELAY_SEND_FAIL')) {
        // Deterministic window for cancel-during-first-send: -32031 arrives late.
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      write({
        id,
        error: {
          code: -32031,
          message: '历史任务使用的模型已不可用，请从当前模型列表中选择一个可用模型后继续。',
          data: { code: 'ZCODE_RUNTIME_MODEL_UNAVAILABLE', sessionId: params.sessionId },
        },
      });
      return;
    }
    if (content.includes('HANG_SEND')) {
      return;
    }
    rec.history.push({ role: 'user', text: content, attachments: params.attachments });
    rec.stateRevision = (rec.stateRevision ?? 0) + 1;
    persist();
    write({ id, result: sendAccepted(params.sessionId, rec.stateRevision) });
    if (content.includes('EXIT_AFTER_SEND')) {
      process.exit(1);
    }
    const ac = new AbortController();
    inflight.set(params.sessionId, ac);
    emit(params.sessionId, 'turn.started', {});
    if (content.includes('ASK_PERMISSION')) {
      const permId = 900000 + sessions.size;
      const decision = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('permission timeout')), 2000);
        permissionWaiters.set(String(permId), (result) => {
          clearTimeout(timer);
          resolve(result);
        });
        write({
          id: permId,
          method: 'interaction/requestPermission',
          params: {
            requestId: `perm_${permId}`,
            sessionId: params.sessionId,
            toolCallId: 'tool_1',
            toolName: 'read',
            reason: 'contract test',
            riskLevel: 'low',
          },
        });
      });
      logRpc({ method: 'interaction/requestPermission/reply', decision: decision?.decision });
      if (decision?.decision !== 'allow') {
        emit(params.sessionId, 'turn.failed', {
          error: { type: 'PERMISSION_DENIED', message: 'permission was not allow' },
          turnPhase: 'tool',
        });
        inflight.delete(params.sessionId);
        return;
      }
    }
    if (content.includes('FAIL_SECRET')) {
      emit(params.sessionId, 'turn.failed', {
        error: {
          type: 'MISSING_CREDENTIAL',
          message: 'provider rejected sk-secret-LIVEKEY99 Bearer abc.def.ghi ANTHROPIC_API_KEY=supersecret',
        },
        turnPhase: 'model',
      });
      inflight.delete(params.sessionId);
      return;
    }
    if (content.includes('SLEEP_TURN')) {
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 30_000);
          ac.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { aborted: true }));
          });
        });
      } catch (err) {
        if (err && typeof err === 'object' && 'aborted' in err) {
          emit(params.sessionId, 'turn.completed', { resultType: 'cancelled' });
          inflight.delete(params.sessionId);
          return;
        }
        throw err;
      }
    }
    const toolScenario = ['TOOL_SUCCESS', 'TOOL_FAILURE', 'TOOL_NO_OUTPUT', 'TOOL_ORDER'].find((name) =>
      content.includes(name),
    );
    if (toolScenario) {
      const toolCallId = `toolu_fake_${++toolCallSeq}`;
      if (toolScenario === 'TOOL_ORDER') {
        rec.history.push({ role: 'assistant', text: 'before ' });
        emit(params.sessionId, 'model.streaming', { kind: 'text_delta', delta: 'before ' });
      }
      emitToolFrames(params.sessionId, {
        toolCallId,
        toolName: 'Read',
        input: { file_path: '/tmp/zcode-tool-fixture.txt' },
        ...(toolScenario === 'TOOL_FAILURE'
          ? {
              error: {
                type: 'tool_execution_failed',
                code: 'TOOL_EXECUTION_FAILED',
                message: 'File does not exist.',
                detail: 'code=read_file_not_found',
              },
            }
          : toolScenario === 'TOOL_NO_OUTPUT'
            ? { result: { success: true } }
            : { result: { success: true, content: '1\tfixture', truncated: false } }),
      });
      const reply =
        toolScenario === 'TOOL_ORDER' ? ' after' : toolScenario === 'TOOL_FAILURE' ? 'TOOL_FAILED_DONE' : 'TOOL_DONE';
      rec.history.push({ role: 'assistant', text: reply });
      persist();
      emit(params.sessionId, 'model.streaming', { kind: 'text_delta', delta: reply });
      emit(params.sessionId, 'turn.completed', { resultType: 'success' });
      inflight.delete(params.sessionId);
      return;
    }
    let reply = 'PONG';
    if (content.includes('LONG_TOOL_CHAIN')) {
      for (let index = 0; index < 30; index++) rec.history.push({ role: 'assistant', text: 'tool step' });
    }
    if (historyText(rec).includes('TOKEN_A') && /what was the token/i.test(content)) {
      reply = 'TOKEN_A';
    } else if (content.includes('TOKEN_A')) {
      reply = 'ok TOKEN_A';
    }
    rec.history.push({ role: 'assistant', text: reply });
    persist();
    emit(params.sessionId, 'model.streaming', { kind: 'text_delta', delta: reply });
    emit(params.sessionId, 'turn.completed', { resultType: 'success' });
    inflight.delete(params.sessionId);
    return;
  }
  if (id != null && method) {
    write({ id, error: { code: -32601, message: `unhandled ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    continue;
  }
  if (msg.id != null && msg.result && !msg.method) {
    const waiter = permissionWaiters.get(String(msg.id));
    if (waiter) {
      permissionWaiters.delete(String(msg.id));
      waiter(msg.result);
    }
    continue;
  }
  if (msg.method === 'session/requestRuntimePreferences' && msg.id != null) {
    write({
      id: msg.id,
      result: {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      },
    });
    continue;
  }
  void handle(msg);
}
