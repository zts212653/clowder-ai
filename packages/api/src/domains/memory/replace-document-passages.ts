import type { EvidenceItem } from './interfaces.js';

export { replaceDocumentPassages } from '@clowder-ai/plugin-memory-contract/index-writes';

export type DocumentPassageSource = {
  item: Pick<EvidenceItem, 'anchor' | 'sourcePath' | 'sourceHash' | 'updatedAt'>;
  passages: string[];
  document?: EvidenceItem;
};
