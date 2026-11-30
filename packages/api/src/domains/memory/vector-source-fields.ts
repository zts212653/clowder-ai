export { PASSAGE_PARENT_POLICY_FIELDS } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';

/** Index membership only; final owner/source authority remains in the ordinary reader. */
export const ELIGIBLE_VECTOR_PASSAGE = `EXISTS(SELECT 1 FROM evidence_docs d WHERE d.anchor=p.doc_anchor)
  AND NOT EXISTS(SELECT 1 FROM message_recall_index_suppressions s WHERE s.doc_anchor=p.doc_anchor AND s.passage_id=p.passage_id)`;
