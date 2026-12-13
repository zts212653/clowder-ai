import { describe, expect, it } from 'vitest';
import type { CatData } from '@/hooks/useCatData';
import { type HubCatEditorDraft, initialState } from '../hub-cat-editor.model';
import { buildCatPayload, buildMemberPatchPayload } from '../hub-cat-editor.payload';
import { defaultMcpSupportForClient } from '../hub-cat-editor.protocols';

/**
 * Qoder/ZCode member parity (2026-12-12): Qoder is an ordinary member, so the
 * Hub create form, the create payload and the API route must all seed family
 * MCP as enabled. Astra 6.3's review also found the explicit off-switch
 * unreachable: a legacy `mcpSupport: false` without provenance was rejected by
 * the service factory. The follow-up review found the opposite failure: the
 * payload builder recorded that seed as a decision on any ordinary save. The
 * decision is now a visible action in the member editor, and only that action
 * writes the unchanged `false`.
 */

function qoderCat(overrides: Partial<CatData> = {}): CatData {
  return {
    id: 'qoder',
    name: 'qoder',
    displayName: '俄罗斯蓝猫 Qoder',
    clientId: 'qoder',
    carrier: 'cli',
    defaultModel: 'Qwen4-Max',
    color: { primary: '#7A8BA6', secondary: '#E4EAF2' },
    mentionPatterns: ['@qoder'],
    avatar: '/avatars/default.png',
    roleDescription: 'Qwen 家族成员',
    personality: '',
    mcpSupport: false,
    ...overrides,
  } as CatData;
}

describe('Qoder member MCP defaults', () => {
  it('shows the enabled default on create without claiming the user confirmed it', () => {
    expect(defaultMcpSupportForClient('qoder')).toBe(true);
    expect(defaultMcpSupportForClient('acp')).toBe(true);
    const draft = { clientId: 'qoder', defaultModel: 'Qwen4-Max' } as HubCatEditorDraft;
    const form = initialState(null, draft);
    expect(form.mcpSupport).toBe(true);
    const payload = buildCatPayload(form, null) as Record<string, unknown>;
    expect(form.mcpSupportExplicit).toBe(false);
    expect(payload).not.toHaveProperty('mcpSupport');
    expect(buildCatPayload({ ...form, mcpSupportExplicit: true }, null)).toMatchObject({ mcpSupport: true });
  });

  it('keeps an explicit off during creation', () => {
    const draft = { clientId: 'qoder', defaultModel: 'Qwen4-Max' } as HubCatEditorDraft;
    const form = { ...initialState(null, draft), mcpSupport: false };
    const payload = buildCatPayload(form, null) as Record<string, unknown>;
    expect(payload.mcpSupport).toBe(false);
  });

  it('makes the legacy explicit-off operation reachable only through the visible choice', () => {
    const cat = qoderCat();
    const untouched = initialState(cat);
    expect(untouched.mcpSupport).toBe(false);
    expect(untouched.mcpSupportExplicit).toBe(false);
    // An ordinary save of an undecided legacy member is not a decision.
    expect(buildMemberPatchPayload(untouched, cat)).toEqual({});
    const chosen = { ...untouched, mcpSupportExplicit: true };
    expect(buildMemberPatchPayload(chosen, cat)).toEqual({ mcpSupport: false });
  });

  it('does not rewrite an already recorded explicit off on later saves', () => {
    const cat = qoderCat({ mcpSupport: false, mcpSupportExplicit: true });
    const form = initialState(cat);
    expect(form.mcpSupportExplicit).toBe(true);
    expect(buildMemberPatchPayload(form, cat)).toEqual({});
  });

  it('does not turn an unchanged off into an explicit decision for non-Qoder members', () => {
    const cat = qoderCat({ id: 'other-member', clientId: 'anthropic', mcpSupport: false });
    const form = initialState(cat);
    expect(buildMemberPatchPayload(form, cat)).toEqual({});
  });
});
