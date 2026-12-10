/** Controlled semantic events emitted by an admitted child session. */
export function subexecutionReadbackEvents() {
  const base = {
    v: 1,
    kind: 'subexecution',
    provenance: { provider: 'codex', carrier: 'app_server', nativeType: 'subAgentActivity' },
    rootExecutionId: 'native-readback',
    root_turnId: 'native-turn',
    parentExecutionId: 'native-readback',
    parentTurnId: 'native-turn',
    depth: 1,
  };
  const frame = (id, child, task, name, patch = {}) => ({
    ...base,
    id,
    occurredAt: 1000,
    stage: 'started',
    subexecutionId: child,
    agentPath: `/root/${task}`,
    nickname: name,
    ...patch,
  });
  const schema = (id, patch) => frame(id, 'child-schema', 'video_schema', 'Hooke', patch);
  const review = (id, patch) => frame(id, 'child-reviews', 'project_reviews', 'Galileo', patch);
  return [
    schema('schema-start', {}),
    schema('schema-progress', {
      stage: 'message',
      turnId: 'schema-turn',
      messagePhase: 'commentary',
      content: '核对字段原合同。',
      occurredAt: 2000,
    }),
    schema('schema-final', {
      stage: 'message',
      turnId: 'schema-turn',
      messagePhase: 'final_answer',
      content: '子代理字段核对完成。',
      occurredAt: 241000,
    }),
    schema('schema-done', { stage: 'completed', turnId: 'schema-turn', occurredAt: 241010 }),
    review('review-start', {}),
    ...Array.from({ length: 11 }, (_, i) =>
      review(`review-progress-${i}`, {
        stage: 'message',
        turnId: 'review-turn',
        messagePhase: 'commentary',
        content: `子代理原进展 ${i + 1}。`,
        occurredAt: 1000 + (i + 1) * 9000,
      }),
    ),
    frame('nested-start', 'child-bounds', 'video_schema/bbox_bounds', 'Halley', {
      parentExecutionId: 'child-schema',
      parentTurnId: 'schema-turn',
      depth: 2,
    }),
    frame('nested-done', 'child-bounds', 'video_schema/bbox_bounds', 'Halley', {
      parentExecutionId: 'child-schema',
      parentTurnId: 'schema-turn',
      depth: 2,
      stage: 'completed',
      turnId: 'bounds-turn',
      occurredAt: 61000,
    }),
    frame('asset-failed', 'child-assets', 'assets_index', 'Curie', { stage: 'failed', turnId: 'asset-turn' }),
    frame('export-interrupted', 'child-export', 'export_jobs', 'Kepler', {
      stage: 'interrupted',
      turnId: 'export-turn',
    }),
    frame(
      'unknown-report',
      'child-unknown',
      'long_task_identifier_'.repeat(5),
      'A long native name that must stay contained',
      {
        stage: 'message',
        turnId: 'unknown-turn',
        messagePhase: 'unknown',
        content: '该条原消息阶段未知。',
      },
    ),
  ];
}
