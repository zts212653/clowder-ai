import type { CatData } from '@/hooks/useCatData';
import { apiFetch } from '@/utils/api-client';
import type { MemberSaveTrace } from '@/utils/member-save-trace';
import { buildCatPayload, type HubCatEditorFormState, standaloneMemberRuntime } from '../../hub-cat-editor.model';
import { buildMemberPatchPayload, type CatPayloadContext } from '../../hub-cat-editor.payload';
import { type MemberDraft, rebaseMemberDraft } from './member-editor-state';
import { readMemberResponse } from './member-save-extras';
import { prepareNativeMember } from './prepare-native-member';

// The Host acknowledges a write after reconciling routing and compiling member context.
export const MEMBER_WRITE_TIMEOUT_MS = 90_000;

/** Reconcile an uncertain S1 before another write; the create ID never changes implicitly. */
export async function saveMemberRecord(input: {
  snapshot: MemberDraft;
  form: HubCatEditorFormState;
  context: CatPayloadContext;
  trace: MemberSaveTrace;
  commit: (draft: MemberDraft) => void;
  conflict: () => void;
  onBeforeCreate?: () => Promise<void>;
}) {
  const { snapshot, form, context, trace, commit } = input;
  const baseline = snapshot.baseline;
  const catId = baseline?.id ?? form.catId.trim();
  const read = async (id: string) => {
    const body = await apiFetch('/api/cats').then(readMemberResponse<{ cats: CatData[] }>);
    return body.cats.find((member) => member.id === id);
  };
  const adopted = (member: CatData, intent: NonNullable<MemberDraft['pendingWrite']>) => {
    const native = standaloneMemberRuntime(intent.form.acpAgentProvider, {
      ...intent.form,
      adapter: intent.context.adapter,
    });
    if (
      native?.clientId === intent.form.clientId &&
      native.carrier === intent.form.carrier &&
      member.agentProvider !== intent.form.acpAgentProvider
    )
      return false;
    const remaining = buildMemberPatchPayload(intent.form, member, intent.context) as Record<string, unknown>;
    return Object.entries(intent.payload).every(([key, value]) => {
      if (key === 'catId' || key === 'expectedRevision') return true;
      if (key === 'cli' && value && remaining.cli) {
        const fields = remaining.cli as Record<string, unknown>;
        return Object.keys(value).every((field) => !Object.hasOwn(fields, field));
      }
      return !Object.hasOwn(remaining, key);
    });
  };
  if (snapshot.pendingWrite) {
    const pending = snapshot.pendingWrite;
    const member = await read(pending.catId);
    if (standaloneMemberRuntime(pending.form.acpAgentProvider, { ...pending.form, adapter: pending.context.adapter })) {
      // Older drafts could encode a native plugin as ACP or lose its reference or Read consent.
      try {
        const expected = baseline
          ? buildMemberPatchPayload(pending.form, baseline, pending.context)
          : buildCatPayload(pending.form, null, pending.context);
        for (const field of ['agentProvider', 'executionApproval'] as const) {
          const intended = Object.hasOwn(expected, field) ? expected[field] : baseline?.[field];
          const previous = Object.hasOwn(pending.payload, field) ? pending.payload[field] : baseline?.[field];
          if (intended !== previous) throw new Error('上次保存的插件或权限与成员草稿不一致，请重新选择插件后保存。');
        }
      } catch (error) {
        commit({ ...snapshot, pendingWrite: undefined });
        throw error;
      }
    }
    if (member && adopted(member, pending)) {
      if (
        Object.entries(form).some(
          ([field, value]) =>
            JSON.stringify(value) !== JSON.stringify(pending.form[field as keyof HubCatEditorFormState]),
        )
      ) {
        commit(rebaseMemberDraft({ ...snapshot, pendingWrite: undefined }, member, pending.form));
        throw Object.assign(new Error('已找回上次保存的成员并保留新草稿，请核对后再次保存。'), {
          code: 'recovered_draft',
        });
      }
      return member;
    }
    if (member && (pending.create || member.configurationRevision !== pending.payload.expectedRevision)) {
      input.conflict();
      throw Object.assign(new Error('该成员已有其他配置，未重复创建或覆盖；草稿已保留，请核对。'), {
        code: 'member_changed',
      });
    }
    if (pending.catId !== catId)
      throw Object.assign(new Error('上次创建结果尚未确认，请先核对原成员 ID，不能换 ID 重复创建。'), {
        code: 'member_id_changed',
      });
    if (!pending.create && !member)
      throw Object.assign(new Error('该成员已不存在，草稿已保留。'), { code: 'member_missing' });
  }
  const finalForm =
    snapshot.pendingWrite?.form ?? (await trace.phase('member.prepare', () => prepareNativeMember(form, baseline)));
  const payload =
    snapshot.pendingWrite?.payload ??
    (baseline ? buildMemberPatchPayload(finalForm, baseline, context) : buildCatPayload(finalForm, null, context));
  if (baseline && !Object.keys(payload).length && !snapshot.pendingWrite) return baseline;
  // Check the normalized write so a partial edit can leave legacy or protected fields untouched.
  if (payload.name === '' || payload.displayName === '') throw new Error('成员名称不能为空');
  if (payload.roleDescription === '') throw new Error('角色描述不能为空');
  if (Array.isArray(payload.mentionPatterns) && !payload.mentionPatterns.length)
    throw new Error('至少添加 1 个 @ 名字。');
  if (payload.color && (!finalForm.colorPrimary.trim() || !finalForm.colorSecondary.trim()))
    throw new Error('代表色不能为空');
  if (baseline && payload.avatar === '') throw new Error('头像路径不能为空');
  if (baseline?.configurationRevision) Object.assign(payload, { expectedRevision: baseline.configurationRevision });
  if (!baseline && input.onBeforeCreate) await trace.phase('onboarding.entry', input.onBeforeCreate);
  const pendingWrite = snapshot.pendingWrite ?? { catId, create: !baseline, form: finalForm, payload, context };
  commit({ ...snapshot, form: finalForm, pendingWrite });
  let rejected = false;
  return trace.phase('member.write', () =>
    apiFetch(
      baseline ? `/api/cats/${baseline.id}` : '/api/cats',
      {
        method: baseline ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', ...trace.headers() },
        body: JSON.stringify(payload),
      },
      { mutationTimeoutMs: MEMBER_WRITE_TIMEOUT_MS },
    )
      .then((response) => {
        rejected = response.status >= 400 && response.status < 500 && response.status !== 408;
        if (response.status === 409 || response.status === 428) input.conflict();
        return readMemberResponse<{ cat: CatData }>(response);
      })
      .then((body) => body.cat)
      .catch(async (error: unknown) => {
        if (rejected) {
          commit({ ...snapshot, pendingWrite: undefined });
          throw error;
        }
        const member = await read(catId).catch(() => undefined);
        if (member && adopted(member, pendingWrite)) return member;
        throw error;
      }),
  );
}
