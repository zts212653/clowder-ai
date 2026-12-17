import { describe, expect, it } from 'vitest';
import { isWorkspaceMode, WORKSPACE_MODES } from '../workspace-modes';

describe('workspace mode contract', () => {
  it('no longer lists the retired Eval and Community pages', () => {
    expect(WORKSPACE_MODES).not.toContain('eval');
    expect(WORKSPACE_MODES).not.toContain('community');
  });

  it('guards unknown preferred workspace modes, including a retired one restored from old state', () => {
    expect(isWorkspaceMode('trajectory')).toBe(true);
    expect(isWorkspaceMode('eval')).toBe(false);
    expect(isWorkspaceMode('community')).toBe(false);
    expect(isWorkspaceMode('collective')).toBe(false);
    expect(isWorkspaceMode('settings')).toBe(false);
    expect(isWorkspaceMode(null)).toBe(false);
  });
});
