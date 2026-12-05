export const COMMITTED_MESSAGE_MEMORY_EVENTS = 'msg:memory-events:pending';

export interface CommittedMessageMemoryEvent {
  owner: string;
  threadId: string;
  messageId: string;
  catId: string;
  timestamp: number;
  words: string[];
}
