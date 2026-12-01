import { type MessageSearchResponse, messageSearchResponseSchema } from '@cat-cafe/shared';
import {
  type AnswerProducer,
  answerDigest,
  answerProducerKey,
  type SearchAnswerWrite,
  type SearchAnswerWriter,
} from '@clowder-ai/plugin-memory-contract/search-answer';
import type Database from 'better-sqlite3';

export { type AnswerProducer, answerDigest, answerProducerKey };
export interface MessageSearchAnswerPublication {
  schema_version: 1;
  publication_ref: string;
  operation_key: string;
  owner_user_id: string;
  producer_key: string;
  producer_cat_id: string;
  invocation_id: string | null;
  target_thread_id: string;
  request_digest: string;
  created_at: number;
  state: 'searching' | 'prepared' | 'failed';
  response_json: string | null;
  response_digest: string | null;
  bound_message_id: string | null;
  block_id: string | null;
  /** Scan metadata only: a nonnegative round, or null once the actual binding was observed. */
  recovery_order: number | null;
  failure_code: string | null;
}

/** Read the durable ledger and send every mutation to the owning writer. */
export class MessageSearchAnswerPublicationStore {
  constructor(
    private readonly db: Database.Database,
    private readonly writer: SearchAnswerWriter,
  ) {}

  canWrite(): boolean {
    return this.writer.available();
  }

  get(ref: string): MessageSearchAnswerPublication | null {
    return (
      (this.db.prepare('SELECT * FROM message_search_answer_publications WHERE publication_ref=?').get(ref) as
        | MessageSearchAnswerPublication
        | undefined) ?? null
    );
  }
  forOperation(
    ownerUserId: string,
    producer: AnswerProducer,
    operationId: string,
  ): MessageSearchAnswerPublication | null {
    const key = answerDigest([ownerUserId, answerProducerKey(producer), operationId]);
    return (
      (this.db.prepare('SELECT * FROM message_search_answer_publications WHERE operation_key=?').get(key) as
        | MessageSearchAnswerPublication
        | undefined) ?? null
    );
  }
  forInvocation(ownerUserId: string, catId: string, invocationId: string): MessageSearchAnswerPublication | null {
    return (
      (this.db
        .prepare(
          'SELECT * FROM message_search_answer_publications WHERE owner_user_id=? AND producer_cat_id=? AND invocation_id=?',
        )
        .get(ownerUserId, catId, invocationId) as MessageSearchAnswerPublication | undefined) ?? null
    );
  }
  recoveryPass(): number {
    return (
      this.db
        .prepare(
          "SELECT COALESCE(MAX(recovery_order),0)+1 AS pass FROM message_search_answer_publications WHERE invocation_id IS NOT NULL AND state='prepared' AND recovery_order IS NOT NULL",
        )
        .get() as { pass: number }
    ).pass;
  }
  pendingResponses(pass: number): MessageSearchAnswerPublication[] {
    return this.db
      .prepare(
        "SELECT * FROM message_search_answer_publications WHERE invocation_id IS NOT NULL AND state='prepared' AND recovery_order<? ORDER BY recovery_order,publication_ref LIMIT 100",
      )
      .all(pass) as MessageSearchAnswerPublication[];
  }
  async deferRecovery(record: MessageSearchAnswerPublication, pass: number): Promise<void> {
    await this.write(record.owner_user_id, { kind: 'defer', ref: record.publication_ref, pass });
  }
  /** Called only after the original message actually carries its exact Host binding. Not publication proof. */
  async completeRecovery(record: MessageSearchAnswerPublication): Promise<void> {
    if (!record.bound_message_id || !record.block_id || !record.response_digest) return;
    await this.write(record.owner_user_id, {
      kind: 'observe',
      ref: record.publication_ref,
      messageId: record.bound_message_id,
      blockId: record.block_id,
      responseDigest: record.response_digest,
    });
  }
  response(record: MessageSearchAnswerPublication): MessageSearchResponse | null {
    try {
      if (!record.response_json || record.response_json.length > 24000) return null;
      const value: unknown = JSON.parse(record.response_json);
      const parsed = messageSearchResponseSchema.safeParse(value);
      return parsed.success && answerDigest(value) === record.response_digest ? parsed.data : null;
    } catch {
      return null;
    }
  }
  async claim(input: Omit<Extract<SearchAnswerWrite['input'], { kind: 'claim' }>, 'kind'> & { ownerUserId: string }) {
    const { ownerUserId, ...claim } = input;
    const outcome = await this.writer.write(ownerUserId, { kind: 'claim', ...claim });
    if (outcome.status === 'invocation_conflict') throw new Error('ANSWER_INVOCATION_ALREADY_PREPARED');
    const record = outcome.status === 'claimed' && this.get(outcome.ref);
    if (!record || outcome.status !== 'claimed') throw new Error('ANSWER_PREPARATION_CONFLICT');
    return { created: outcome.created, record };
  }

  claimPrepared(
    input: Omit<Parameters<MessageSearchAnswerPublicationStore['claim']>[0], 'initial'>,
    response: MessageSearchResponse,
  ) {
    return this.claim({ ...input, initial: { state: 'prepared', responseJson: this.serializeResponse(response) } });
  }

  private serializeResponse(response: MessageSearchResponse): string {
    const json = JSON.stringify(messageSearchResponseSchema.parse(response));
    if (json.length > 24000) throw new Error('ANSWER_RESPONSE_OVERSIZED');
    return json;
  }

  async complete(ref: string, response: MessageSearchResponse): Promise<void> {
    const responseJson = this.serializeResponse(response);
    const record = this.get(ref);
    if (!record || !(await this.write(record.owner_user_id, { kind: 'complete', ref, responseJson }))) {
      throw new Error('ANSWER_PREPARATION_CONFLICT');
    }
  }

  async fail(ref: string): Promise<void> {
    const record = this.get(ref);
    if (record) await this.write(record.owner_user_id, { kind: 'fail', ref });
  }

  async claimBinding(ref: string, messageId: string, blockId: string): Promise<boolean> {
    const record = this.get(ref);
    return !!record && this.write(record.owner_user_id, { kind: 'bind', ref, messageId, blockId });
  }

  private async write(owner: string, input: Exclude<SearchAnswerWrite['input'], { kind: 'claim' }>): Promise<boolean> {
    const outcome = await this.writer.write(owner, input);
    if (outcome.status !== 'written') throw new Error('ANSWER_PREPARATION_CONFLICT');
    return outcome.changed;
  }
}
