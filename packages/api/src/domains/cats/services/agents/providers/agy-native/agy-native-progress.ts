import type { CatId } from '@cat-cafe/shared';
import { sanitizeCliStderr } from '../../../../../../utils/sanitize-cli-stderr.js';
import type { AgentMessage, MessageMetadata } from '../../../types.js';
import { AgyStepEvidence } from '../agy-step-evidence.js';
import type { AgyStreamJsonEvent } from '../agy-stream-json-parser.js';
import { agyNativeToolIdentity, agyNativeToolResultContent } from './agy-native-tool-result.js';
import type { AgyRecoveredReply, AgyRecoveredTool } from './run/agy-native-output-recovery.js';

/** Incremental presentation only. Terminal authority stays with the completed turn. */
export class AgyNativeProgress {
  private readonly evidence = new AgyStepEvidence();
  private readonly started = new Map<string, { nativeName: string; emitted: boolean }>();
  private readonly finished = new Set<string>();
  private readonly parameters = new Map<number, Record<string, unknown>>();
  private readonly errors = new Map<number, string>();
  private readonly checkpoints = new Set<number>();
  private readonly wireText = new Map<number, string>();
  private readonly recoveredText = new Map<number, string>();
  private lastTextIndex = -1;
  private text = '';

  constructor(
    private readonly catId: CatId,
    private readonly metadata: MessageMetadata,
  ) {}

  step(observed: Extract<AgyStreamJsonEvent, { kind: 'step' }>): AgentMessage[] {
    const event = this.evidence.observe(observed);
    if (event.anomalies.length && !this.errors.has(event.stepIndex))
      this.errors.set(
        event.stepIndex,
        `Native tool result unconfirmed: ${event.anomalies.map((a) => a.detail).join('; ')}`,
      );
    const messages: AgentMessage[] = [];
    if (
      event.stepType === 'checkpoint' &&
      event.state === 'DONE' &&
      event.conversationId === this.metadata.sessionId &&
      event.stepIndex >= 0 &&
      !this.checkpoints.has(event.stepIndex)
    ) {
      this.checkpoints.add(event.stepIndex);
      messages.push({
        type: 'status',
        catId: this.catId,
        content: 'thinking',
        metadata: this.metadata,
        timestamp: Date.now(),
        contextCompaction: {
          eventSource: 'agy_native_checkpoint',
          event: {
            eventId: `agy-native:${event.conversationId}:checkpoint:${event.stepIndex}`,
            runtimeSessionId: event.conversationId,
            evidenceRef: `agy_native_checkpoint:${event.conversationId}:${event.stepIndex}`,
          },
        },
      });
    }
    const text = this.observeText(event.stepIndex, event.textDelta);
    if (text) messages.push(text);
    if (event.stepType !== 'tool' || !event.toolName) return messages;
    const toolUseId = `${this.metadata.sessionId}:${event.stepIndex}`;
    let started = this.started.get(toolUseId);
    if (!started) {
      started = { nativeName: event.toolName, emitted: false };
      this.started.set(toolUseId, started);
    }
    const startedToolName = started.nativeName;
    // A live tool ID belongs to its first native tool, including before terminal validation.
    const identityChanged = startedToolName !== event.toolName;
    if (!identityChanged) {
      if (event.toolParameters) this.parameters.set(event.stepIndex, event.toolParameters);
      if (event.toolErrorMessage) this.errors.set(event.stepIndex, event.toolErrorMessage);
    }
    const identity = agyNativeToolIdentity(startedToolName, this.parameters.get(event.stepIndex) ?? {});
    if (event.toolName === 'call_mcp_tool' && identity.toolName === 'call_mcp_tool' && event.state === 'ACTIVE') {
      return messages;
    }
    const common = {
      catId: this.catId,
      toolName: identity.toolName,
      toolUseId,
      toolSource: identity.toolSource,
      metadata: this.metadata,
      timestamp: Date.now(),
    };
    if (!started.emitted) {
      started.emitted = true;
      messages.push({ ...common, type: 'tool_use', toolInput: identity.toolInput });
    }
    if (
      !this.finished.has(common.toolUseId) &&
      (identityChanged || event.state === 'DONE' || event.state === 'ERROR')
    ) {
      this.finished.add(common.toolUseId);
      const error = identityChanged
        ? [
            this.errors.get(event.stepIndex),
            `Native tool result unconfirmed: tool identity changed from ${startedToolName} to ${event.toolName}.`,
          ]
            .filter(Boolean)
            .join('\n\n')
        : (this.errors.get(event.stepIndex) ?? null);
      messages.push({
        ...common,
        type: 'tool_result',
        content: agyNativeToolResultContent(identityChanged ? null : event.toolOutput, error),
        toolResultStatus: event.state === 'DONE' && error === null ? 'ok' : 'error',
      });
    }
    return messages;
  }

  get visibleText(): string {
    return this.text;
  }

  private appendText(stepIndex: number, content: string): AgentMessage | undefined {
    if (!content) return undefined;
    this.lastTextIndex = Math.max(this.lastTextIndex, stepIndex);
    this.text += content;
    return { type: 'text', catId: this.catId, content, metadata: this.metadata, timestamp: Date.now() };
  }

  private observeText(stepIndex: number, delta: string | null | undefined): AgentMessage | undefined {
    if (!delta) return undefined;
    const previous = this.wireText.get(stepIndex) ?? '';
    const next = previous + delta;
    this.wireText.set(stepIndex, next);
    const recovered = this.recoveredText.get(stepIndex);
    if (recovered === undefined || previous.startsWith(recovered)) return this.appendText(stepIndex, delta);
    // Stdout may catch up a chunk at a time. Only forward its unseen suffix.
    if (next.startsWith(recovered)) return this.appendText(stepIndex, next.slice(recovered.length));
    return undefined;
  }

  recover({ stepIndex, text }: AgyRecoveredReply): AgentMessage | undefined {
    if (stepIndex < this.lastTextIndex || this.recoveredText.has(stepIndex)) return undefined;
    const wire = this.wireText.get(stepIndex) ?? '';
    const snapshot = text.endsWith('\n') ? text : `${text}\n`;
    if (snapshot.length <= wire.length || !snapshot.startsWith(wire)) return undefined;
    this.recoveredText.set(stepIndex, snapshot);
    const event = this.appendText(stepIndex, snapshot.slice(wire.length));
    // A recovered reply is a committed snapshot. The host flushes replacements
    // to the live draft immediately, even after a recent tool-only flush.
    return event && { ...event, textMode: 'replace', content: this.text };
  }

  recoverTool({ stepIndex, name, state, error }: AgyRecoveredTool): AgentMessage[] {
    const toolUseId = `${this.metadata.sessionId}:${stepIndex}`;
    const started = this.started.get(toolUseId);
    if (this.finished.has(toolUseId) || (started && started.nativeName !== name)) return [];
    this.finished.add(toolUseId);
    this.started.set(toolUseId, { nativeName: name, emitted: true });
    const identity = agyNativeToolIdentity(name, this.parameters.get(stepIndex) ?? {});
    const common = {
      catId: this.catId,
      metadata: this.metadata,
      toolName: identity.toolName,
      toolSource: identity.toolSource,
      toolUseId,
      timestamp: Date.now(),
    };
    return [
      ...(started?.emitted ? [] : [{ ...common, type: 'tool_use' as const, toolInput: identity.toolInput }]),
      {
        ...common,
        type: 'tool_result',
        content: state === 'DONE' ? 'AGY 已记录工具完成。' : error ? sanitizeCliStderr(error) : 'AGY 已记录工具失败。',
        toolResultStatus: state === 'DONE' ? 'ok' : 'error',
      },
    ];
  }

  final(messages: readonly AgentMessage[]): AgentMessage[] {
    const failed = messages.at(-1)?.errorCode !== undefined;
    return messages.flatMap((message) => {
      if (message.type === 'session_init' || message.type === 'tool_use') return [];
      if (message.type === 'tool_result') {
        const id = message.toolUseId;
        if (!id || !this.started.get(id)?.emitted || this.finished.has(id)) return [];
        this.finished.add(id);
        return [message];
      }
      if (message.type !== 'text' || !message.content) return [message];
      // result.response is a snapshot, not another delta. A corrected snapshot
      // replaces partial output; a matching snapshot must never duplicate it.
      const previous = this.text;
      if (message.content === previous) return [];
      // Cancel/error result snapshots can stop at the same stale stdout position.
      if (failed && this.recoveredText.size && previous.startsWith(message.content.trimEnd())) return [];
      this.text = message.content;
      return previous ? [{ ...message, textMode: 'replace' as const }] : [message];
    });
  }
}
