import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProfileFromTemplate,
  hasTemplateTargetFields,
  shouldShowDraftCollabGuide,
} from "../src/lib/agentTemplates.ts";
import type { Agent, RoleTemplate } from "../src/lib/api.ts";

const ROLES: RoleTemplate[] = [
  { id: "general", label: "通用助手", shortLabel: "通用", summary: "s0", strengths: "st0", cautions: "c0", personality: "p0" },
  { id: "pm", label: "产品统筹 (PM)", shortLabel: "PM", summary: "s1", strengths: "st1", cautions: "c1", personality: "p1" },
  { id: "se", label: "系统架构与审查 (SE)", shortLabel: "SE", summary: "s2", strengths: "st2", cautions: "c2", personality: "p2" },
  { id: "ux", label: "体验与交互 (UX)", shortLabel: "UX", summary: "s3", strengths: "st3", cautions: "c3", personality: "p3" },
  { id: "rd", label: "研发实现 (RD)", shortLabel: "RD", summary: "s4", strengths: "st4", cautions: "c4", personality: "p4" },
];

test("hasTemplateTargetFields ignores personality and moments", () => {
  assert.equal(hasTemplateTargetFields(null), false);
  assert.equal(hasTemplateTargetFields({ personality: "warm cat" }), false);
  assert.equal(hasTemplateTargetFields({ summary: "PM" }), true);
  assert.equal(hasTemplateTargetFields({ strengths: "review" }), true);
  assert.equal(hasTemplateTargetFields({ cautions: "verify" }), true);
});

test("shouldShowDraftCollabGuide detects blank ready roster only", () => {
  const blank = { id: "1", available: true, runtimeUnavailable: false, profile: {} } as Agent;
  const filled = { id: "2", available: true, runtimeUnavailable: false, profile: { summary: "SE" } } as Agent;
  const unready = { id: "3", available: true, runtimeUnavailable: true, profile: {} } as Agent;
  assert.equal(shouldShowDraftCollabGuide([]), false);
  assert.equal(shouldShowDraftCollabGuide([unready]), false);
  const locked = { ...blank, profile: { autoUpdate: false } } as Agent;
  assert.equal(shouldShowDraftCollabGuide([blank]), false);
  assert.equal(shouldShowDraftCollabGuide([blank, unready]), false);
  assert.equal(shouldShowDraftCollabGuide([blank, locked]), true);
  assert.equal(shouldShowDraftCollabGuide([locked, locked]), false);
  assert.equal(shouldShowDraftCollabGuide([blank, filled]), false);
});

test("buildProfileFromTemplate includes only summary, strengths, cautions", () => {
  assert.deepEqual(buildProfileFromTemplate(ROLES[1]), {
    summary: "s1",
    strengths: "st1",
    cautions: "c1",
  });
});
