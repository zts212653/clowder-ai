import { describe, expect, it } from 'vitest';
import type { CatData } from '@/hooks/useCatData';
import { initialState } from '../hub-cat-editor.model';
import { buildCatPatchPayload, buildMemberPatchPayload } from '../hub-cat-editor.payload';
import { changedFields, type MemberDraft, rebaseMemberDraft } from '../settings/members/member-editor-state';
import { patchMemberRuntime, type RuntimeChoice, switchMemberRuntime } from '../settings/members/member-runtime-draft';

/**
 * Member MCP decision (2026-12-12, Astra 6.3 review round 4): `mcpSupport` and
 * `mcpSupportExplicit` are one decision. The runtime draft must restore both
 * together, and a conflict rebase must not combine the server's value with the
 * human's provenance. The failure this locks out:
 *   Qoder legacy false/unselected → switch to Codex → enable → switch back
 *   produced false/true, dirty=1 and PATCH {mcpSupport:false}, i.e. the old
 *   binding's undecided seed was silently recorded as an explicit opt-out.
 */

const legacyQoder = {
  id: 'qoder',
  name: 'qoder',
  displayName: '俄罗斯蓝猫 Qoder',
  clientId: 'qoder',
  carrier: 'cli',
  configurationSource: 'native_tool',
  defaultModel: 'Qwen4-Max',
  color: { primary: '#7A8BA6', secondary: '#E4EAF2' },
  mentionPatterns: ['@qoder'],
  mcpSupport: false,
} as CatData;

function choice(clientId: RuntimeChoice['clientId']): RuntimeChoice {
  return { id: clientId, label: clientId, clientId, installed: true, models: [] };
}

function draft(cat: CatData = legacyQoder): MemberDraft {
  return { form: initialState(cat), baseline: cat, templateId: null, section: 'advanced', version: 1 };
}

function mcp(draftState: MemberDraft): [boolean, boolean] {
  return [draftState.form.mcpSupport, draftState.form.mcpSupportExplicit === true];
}

describe('MCP value and provenance travel together', () => {
  it('restores the previous binding pair when switching back, leaving no patch', () => {
    const start = draft();
    const codex = patchMemberRuntime(switchMemberRuntime(start, choice('openai')), {
      mcpSupport: true,
      mcpSupportExplicit: true,
    });
    const returned = switchMemberRuntime(codex, choice('qoder'));
    expect(mcp(returned)).toEqual([false, false]);
    expect(changedFields(returned.form, returned.baseline)).toBe(0);
    expect(buildMemberPatchPayload(returned.form, legacyQoder)).toEqual({});
  });

  it('restores each binding independently, including a chosen-on binding', () => {
    const start = draft();
    const selected = patchMemberRuntime(start, { mcpSupport: true, mcpSupportExplicit: true });
    const codex = switchMemberRuntime(selected, choice('openai'));
    expect(mcp(codex)).toEqual([true, true]);
    const returned = switchMemberRuntime(codex, choice('qoder'));
    expect(mcp(returned)).toEqual([true, true]);
    expect(buildMemberPatchPayload(returned.form, legacyQoder)).toEqual({ mcpSupport: true });
  });

  it('keeps an unchanged pair working for an ordinary nickname edit', () => {
    const start = draft();
    const edited = patchMemberRuntime(start, { nickname: '点点' });
    expect(mcp(edited)).toEqual([false, false]);
    expect(buildMemberPatchPayload(edited.form, legacyQoder)).toEqual({ nickname: '点点' });
  });

  it('keeps the local explicit choice through a 409 rebase instead of the server value', () => {
    const local = patchMemberRuntime(draft(), { mcpSupport: false, mcpSupportExplicit: true });
    const latest = { ...legacyQoder, mcpSupport: true, mcpSupportExplicit: true } as CatData;
    const rebased = rebaseMemberDraft(local, latest);
    expect(rebased.baseline).toBe(latest);
    expect(mcp(rebased)).toEqual([false, true]);
    expect(buildMemberPatchPayload(rebased.form, latest)).toEqual({ mcpSupport: false });
  });

  it('follows the server for an untouched pair while keeping unrelated local edits', () => {
    const local = patchMemberRuntime(draft(), { nickname: '点点' });
    const latest = { ...legacyQoder, mcpSupport: true, mcpSupportExplicit: true } as CatData;
    const rebased = rebaseMemberDraft(local, latest);
    expect(mcp(rebased)).toEqual([true, true]);
    expect(rebased.form.nickname).toBe('点点');
    expect(buildMemberPatchPayload(rebased.form, latest)).toEqual({ nickname: '点点' });
  });

  it('keeps a newly chosen pair when the server only changed the old seed', () => {
    const local = patchMemberRuntime(draft(), { mcpSupport: true, mcpSupportExplicit: true });
    const latest = { ...legacyQoder, mcpSupport: true, mcpSupportExplicit: false } as CatData;
    const rebased = rebaseMemberDraft(local, latest);
    expect(mcp(rebased)).toEqual([true, true]);
    expect(buildMemberPatchPayload(rebased.form, latest)).toEqual({ mcpSupport: true });
  });

  it('carries a recorded explicit decision into a binding opened for the first time', () => {
    const stored = { ...legacyQoder, mcpSupport: false, mcpSupportExplicit: true } as CatData;
    const claude = switchMemberRuntime(draft(stored), choice('anthropic'));
    // The new-member default is on, but the human already decided off for this member.
    expect(mcp(claude)).toEqual([false, true]);
    expect(buildMemberPatchPayload(claude.form, stored)).not.toHaveProperty('mcpSupport');
  });

  it('carries an in-draft decision too and keeps each binding on return', () => {
    const stored = { ...legacyQoder, mcpSupport: true, mcpSupportExplicit: true } as CatData;
    const turnedOff = patchMemberRuntime(draft(stored), { mcpSupport: false, mcpSupportExplicit: true });
    const claude = switchMemberRuntime(turnedOff, choice('anthropic'));
    expect(mcp(claude)).toEqual([false, true]);
    expect(mcp(switchMemberRuntime(claude, choice('qoder')))).toEqual([false, true]);
  });

  it('protects an explicit off in both editors when ACP defaults would enable tools', () => {
    const stored = { ...legacyQoder, mcpSupportExplicit: true };
    const next = switchMemberRuntime(draft(stored), {
      ...choice('acp'),
      acp: { command: 'zcode', startupArgs: [] },
    });
    const acp = {
      ...stored,
      clientId: 'acp',
      carrier: 'acp',
      acp: { command: 'zcode', startupArgs: [], mcpWhitelist: ['search_evidence'] },
    } as CatData;
    const form = initialState(acp);
    for (const build of [buildCatPatchPayload, buildMemberPatchPayload]) {
      const renamed = build({ ...form, nickname: '新昵称' }, acp);
      expect(renamed).not.toHaveProperty('mcpSupport');
      expect(renamed).not.toHaveProperty('acp');
      expect(build(next.form, stored)).toMatchObject({ clientId: 'acp', mcpSupport: false });
      expect(build({ ...form, acpMaxLiveProcesses: '2' }, acp)).toMatchObject({ mcpSupport: false });
    }
    expect(buildMemberPatchPayload({ ...form, nickname: '新昵称' }, acp)).toEqual({ nickname: '新昵称' });
  });

  it('tags only automatic values that survive the final patch in both editors', () => {
    const acp = {
      ...legacyQoder,
      clientId: 'acp',
      carrier: 'acp',
      acp: { command: 'zcode', startupArgs: [], mcpWhitelist: ['cat-cafe-collab'] },
    } as CatData;
    const form = initialState(acp);
    const switched = switchMemberRuntime(draft(), choice('openai'));
    for (const build of [buildCatPatchPayload, buildMemberPatchPayload]) {
      const renamed = build({ ...form, nickname: '新昵称' }, acp);
      expect(renamed).not.toHaveProperty('mcpSupport');
      expect(renamed).not.toHaveProperty('mcpSupportExplicit');
      expect(build(switched.form, legacyQoder)).toMatchObject({ mcpSupport: true, mcpSupportExplicit: false });
      expect(build({ ...form, acpMaxLiveProcesses: '2' }, acp)).toMatchObject({
        mcpSupport: false,
        mcpSupportExplicit: false,
      });
    }
  });

  it('leaves an undecided legacy member on the product default for a new binding', () => {
    // Nothing recorded means nothing to carry: the binding opens on its own default.
    expect(mcp(switchMemberRuntime(draft(), choice('anthropic')))).toEqual([true, false]);
  });
});
