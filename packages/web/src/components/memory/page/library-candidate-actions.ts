import { apiFetch } from '@/utils/api-client';

interface CandidateMaterialization {
  outputPath: string;
  reindexed: boolean;
}

type ActionResult =
  | { kind: 'confirm' }
  | { kind: 'blocked'; message: string }
  | { kind: 'done'; status: 'approved' | 'rejected'; materialized: CandidateMaterialization | null; message: string };

function readMaterialization(value: unknown): CandidateMaterialization | null {
  if (!value || typeof value !== 'object' || !('outputPath' in value) || typeof value.outputPath !== 'string')
    return null;
  return { outputPath: value.outputPath, reindexed: 'reindexed' in value && value.reindexed === true };
}

function collectedMessage(result: CandidateMaterialization | null, targetName: string | undefined): string {
  if (!result) return '已批准 · 收录结果暂时读不到';
  return result.reindexed ? `已收录到 ${targetName}` : '已写入文档，索引稍后更新';
}

export async function writeLibraryCandidate(
  action: 'approve' | 'reject',
  markerId: string,
  target: { id: string; name: string } | undefined,
  confirmed: boolean,
): Promise<ActionResult> {
  const response = await apiFetch(`/api/knowledge/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      markerId,
      ...(action === 'approve' && {
        targetCollectionId: target?.id,
        ...(confirmed && { confirmVisibilityWidening: true }),
      }),
    }),
  });
  const data: unknown = await response.json();
  const payload = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  if (!response.ok) {
    if (
      action === 'approve' &&
      response.status === 400 &&
      payload.error === 'visibility-widening requires confirmation'
    )
      return { kind: 'confirm' };
    if (typeof payload.error === 'string' && payload.error.startsWith('visibility-widening blocked:'))
      return { kind: 'blocked', message: '来源可见范围无法确认，暂不能收录。' };
    throw new Error('Write unavailable');
  }
  if (payload.status !== (action === 'approve' ? 'approved' : 'rejected')) throw new Error('Invalid write response');
  const materialized = readMaterialization(payload.materialized);
  return {
    kind: 'done',
    status: action === 'approve' ? 'approved' : 'rejected',
    materialized,
    message: action === 'reject' ? '已选择不收录' : collectedMessage(materialized, target?.name),
  };
}
