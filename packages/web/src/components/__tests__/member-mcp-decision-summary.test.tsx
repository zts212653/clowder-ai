import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CatData } from '@/hooks/useCatData';
import { type HubCatEditorFormState, initialState } from '../hub-cat-editor.model';
import { memberEditorChanges } from '../members/member-editor-changes';
import { MemberChangeSummary } from '../settings/members/MemberChangeSummary';
import { changedFields, type MemberDraft } from '../settings/members/member-editor-state';

/**
 * One MCP decision is one change (Astra 6.3 review round 4: the value and its
 * provenance travel together). Counting `mcpSupportExplicit` as its own field
 * showed "2 unsaved changes" for a single toggle, and the confirm-keep-off
 * action read "Family MCP tools decision: Off → On" while the tools stayed off.
 */

const legacyQoder = {
  id: 'qoder',
  name: 'qoder',
  displayName: '俄罗斯蓝猫 Qoder',
  clientId: 'qoder',
  carrier: 'cli',
  configurationSource: 'native_tool',
  defaultModel: 'Qwen4-Max',
  color: { primary: '#7A8BA6', secondary: '#E4EAF0' },
  mentionPatterns: ['@qoder'],
  mcpSupport: false,
} as CatData;

function decide(mcpSupport: boolean, mcpSupportExplicit: boolean): HubCatEditorFormState {
  return { ...initialState(legacyQoder), mcpSupport, mcpSupportExplicit };
}

function summary(form: HubCatEditorFormState): string {
  const draft: MemberDraft = { form, baseline: legacyQoder, templateId: null, section: 'advanced', version: 1 };
  return renderToStaticMarkup(React.createElement(MemberChangeSummary, { draft, count: 1, t: (zh: string) => zh }));
}

describe('one MCP decision is one change', () => {
  it('counts the confirm-keep-off decision once', () => {
    expect(changedFields(decide(false, true), legacyQoder)).toBe(1);
  });

  it('counts enable once although both halves moved', () => {
    expect(changedFields(decide(true, true), legacyQoder)).toBe(1);
  });

  it('counts nothing when neither half moved', () => {
    expect(changedFields(decide(false, false), legacyQoder)).toBe(0);
  });

  it('shows confirm-keep-off as a confirmed off, not as a flipped provenance field', () => {
    const html = summary(decide(false, true));
    expect(html.match(/<li/g)).toHaveLength(1);
    expect(html).toContain('MCP 工具');
    expect(html).toContain('关闭（未确认）');
    expect(html).toContain('关闭（已确认）');
    expect(html).not.toContain('家庭 MCP 工具选择');
  });

  it('shows enable as one row from unconfirmed off to on', () => {
    const html = summary(decide(true, true));
    expect(html.match(/<li/g)).toHaveLength(1);
    expect(html).toContain('MCP 工具');
    expect(html).toContain('关闭（未确认）');
    expect(html).toContain('开启');
    expect(html).not.toContain('家庭 MCP 工具选择');
  });

  it('lists one entry in the member editor change list', () => {
    const baseline = initialState(legacyQoder);
    const changes = memberEditorChanges(decide(false, true), baseline, null, null, null, null, false);
    expect(changes.map((change) => change.key)).toEqual(['mcpSupport']);
  });
});
