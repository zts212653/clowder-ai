import { createHash } from 'node:crypto';
import {
  type MessageOutputLayoutV1,
  type MessageOutputOwner,
  type MessageOutputSettlement,
  readOutputMessageIdentity,
} from '@cat-cafe/shared';
import { normalizeJsonUnicode } from '../../../../../utils/json-unicode.js';
import type { StoredToolEvent } from '../../stores/ports/MessageStore.js';
import { captureAuthoredTextProvenance, providerSummaryFromParts, type TextSourcePart } from '../../text-provenance.js';
import type { AgentMessage } from '../../types.js';
import {
  accumulateMessageOutputText,
  accumulateMessageOutputTool,
  createMessageOutputState,
  materializeMessageOutput,
} from '../message-output-accumulator.js';
import { projectAuthoredTextParts } from '../message-output-authored-text.js';
import { messageOutputTextParts } from '../message-output-materializer.js';
import { nativeSignatureRemoval } from '../message-output-native-finalization.js';
import type { MessageOutputState } from '../message-output-state.js';
import type { OutputFragmentFacts } from '../message-output-stream-transform.js';
import { alignTrimmedToolBoundary } from './message-output-finalization.js';

/** One visible child owns the original route's transient body accumulator. */
export class RoutingMessageOutputProjection {
  private state: MessageOutputState;
  private settlement?: MessageOutputSettlement;
  constructor(readonly owner: MessageOutputOwner) {
    this.state = createMessageOutputState(owner);
  }

  text(message: AgentMessage, fragment?: OutputFragmentFacts): AgentMessage {
    const before = this.snapshot().content;
    const beforeSummary = message.textSource === 'provider_summary' ? this.providerSummary()?.content : undefined;
    const callback = message.origin === 'callback' || message.extra?.isExplicitPost;
    this.state = accumulateMessageOutputText(this.state, {
      content: message.content ?? '',
      ...(message.textSource ? { textSource: message.textSource } : {}),
      ...(message.summaryPrefixLength ? { summaryPrefixLength: message.summaryPrefixLength } : {}),
      textMode: callback ? 'replace' : message.textMode,
      outputMessage: callback ? undefined : message.outputMessage,
      hostOutput: callback ? undefined : message.hostOutput,
      nativeSignatureSuffix: callback ? undefined : nativeSignatureRemoval(message),
      ...(fragment ? { fragment } : {}),
    });
    if (callback) this.state = { ...this.state, reason: 'callback' };
    const snapshot = this.snapshot();
    const nativeDelta =
      !!readOutputMessageIdentity(message.outputMessage) &&
      message.outputMessage?.complete === false &&
      message.outputMessage.textMode === 'append';
    const incrementalAppend =
      (!readOutputMessageIdentity(message.outputMessage) || nativeDelta) &&
      (!message.hostOutput || snapshot.layout.status === 'unavailable') &&
      message.textMode !== 'replace' &&
      !callback &&
      snapshot.content.startsWith(before);
    const providerSummary = message.textSource === 'provider_summary' ? this.providerSummary() : undefined;
    const summaryChanged = providerSummary && providerSummary.content !== beforeSummary;
    return {
      ...message,
      content: incrementalAppend ? snapshot.content.slice(before.length) : snapshot.content,
      textMode: incrementalAppend ? 'append' : 'replace',
      extra: { ...message.extra, outputLayout: snapshot.layout, ...(summaryChanged ? { providerSummary } : {}) },
    };
  }

  tool(event: StoredToolEvent): void {
    this.state = accumulateMessageOutputTool(this.state, event.id, event.executionRef ?? '');
  }

  /** Readable summaries are never input to executable prose grammars. */
  projectAuthoredText(transform: (content: string) => string): { content: string; authoredContent: string } {
    return projectAuthoredTextParts(messageOutputTextParts(this.state), transform);
  }

  hasProviderSummary(): boolean {
    return this.state.entries.some(
      (entry) => entry.kind === 'text' && entry.textSource === 'provider_summary' && entry.text.length > 0,
    );
  }

  textProvenance() {
    const bodyParts = messageOutputTextParts({ ...this.state, entries: authoredOutputEntries(this.state) });
    let index = 0;
    const parts: TextSourcePart[] = this.state.entries.flatMap((entry) => {
      if (entry.kind === 'tool') return [];
      if (entry.kind === 'text' && entry.textSource === 'provider_summary')
        return [{ content: '', textSource: 'provider_summary' as const }];
      return [bodyParts[index++]!];
    });
    return captureAuthoredTextProvenance(this.owner, parts);
  }

  providerSummary() {
    // Materialize only the summary plane: host glue from authored text is not narration.
    const entries = this.state.entries.filter(
      (entry) => entry.kind === 'text' && entry.textSource === 'provider_summary',
    );
    return providerSummaryFromParts(this.owner, messageOutputTextParts({ ...this.state, entries }));
  }

  settle(settlement: MessageOutputSettlement): void {
    this.settlement = settlement;
  }

  snapshot(content?: string): {
    content: string;
    layout: MessageOutputLayoutV1;
  } {
    const original = materializeMessageOutput(
      { ...this.state, entries: authoredOutputEntries(this.state) },
      this.settlement,
    );
    const published = normalizeJsonUnicode(content ?? original.content);
    if (published === original.content) return original;
    const aligned = alignTrimmedToolBoundary(original.content, published, original.layout);
    if (aligned) return { content: published, layout: aligned };
    return {
      content: published,
      layout: {
        v: 1,
        owner: this.owner,
        status: 'unavailable',
        reason: 'content_changed',
        contentRevision: {
          length: published.length,
          sha256: createHash('sha256').update(published, 'utf8').digest('hex'),
        },
      },
    };
  }
}

function authoredOutputEntries(state: MessageOutputState): MessageOutputState['entries'] {
  const entries: MessageOutputState['entries'][number][] = [];
  let summaryBoundary = false;
  for (const entry of state.entries) {
    if (entry.kind === 'text' && entry.textSource === 'provider_summary') {
      summaryBoundary = true;
    } else {
      entries.push(entry.kind === 'text' && summaryBoundary ? { ...entry, paragraphBoundary: true } : entry);
      if (entry.kind === 'text') summaryBoundary = false;
    }
  }
  return entries;
}

export function outputLayoutExtra(projection: RoutingMessageOutputProjection | undefined, content?: string) {
  const providerSummary = projection?.providerSummary();
  return projection
    ? { outputLayout: projection.snapshot(content).layout, ...(providerSummary ? { providerSummary } : {}) }
    : {};
}

/** Drafts bind authored source boundaries and the independent summary without duplicating the body. */
export function draftOutputFields(projection: RoutingMessageOutputProjection | undefined, content: string) {
  const textProvenance = projection?.textProvenance();
  return { extra: outputLayoutExtra(projection, content), ...(textProvenance ? { textProvenance } : {}) };
}
