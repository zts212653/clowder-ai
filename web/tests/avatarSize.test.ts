import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

const LARGE_AVATAR_EXCEPTIONS = new Map<string, Set<string>>([
  ["components/ChatTimelineRow.tsx", new Set(["message"])],
  ["components/Sidebar.tsx", new Set(["list"])],
  ["components/settings/MemberListSidebar.tsx", new Set(["list"])],
  ["components/settings/MemberHeroHeader.tsx", new Set(["hero"])],
]);

function walkTsx(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsx(full));
    } else if (entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results.sort();
}

test("AgentAvatar uses unified AVATAR_SIZE tiers and keeps non-timeline avatars compact", () => {
  const agentAvatarSrc = fs.readFileSync(
    path.join(SRC_DIR, "ui/AgentAvatar.tsx"),
    "utf8",
  );
  assert.match(agentAvatarSrc, /compact:\s*18\b/);
  assert.match(agentAvatarSrc, /control:\s*20\b/);
  assert.match(agentAvatarSrc, /message:\s*36\b/);
  assert.match(
    agentAvatarSrc,
    /size >= AVATAR_SIZE\.list/,
    "auto-corner threshold must stay >= AVATAR_SIZE.list so 20px pickers never show corner badges",
  );

  const violations: string[] = [];
  for (const file of walkTsx(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, file).split(path.sep).join("/");
    if (rel === "ui/AgentAvatar.tsx") continue;
    const content = fs.readFileSync(file, "utf8");
    for (const m of content.matchAll(/<AgentAvatar\b([\s\S]*?)\/>/g)) {
      const props = m[1];
      const sizeMatch = props.match(/\bsize=\{([^}]+)\}/);
      if (!sizeMatch) {
        violations.push(`${rel}: <AgentAvatar> missing explicit size={AVATAR_SIZE.*}`);
        continue;
      }
      const expr = sizeMatch[1].trim();
      const tierMatch = expr.match(/^AVATAR_SIZE\.(chip|text|inline|compact|control|list|message|hero)$/);
      if (!tierMatch) {
        violations.push(`${rel}: expected AVATAR_SIZE.* instead of ${expr}`);
        continue;
      }
      const tier = tierMatch[1];
      if (tier === "list" || tier === "message" || tier === "hero") {
        const allowed = LARGE_AVATAR_EXCEPTIONS.get(rel);
        if (!allowed?.has(tier)) {
          violations.push(`${rel}: large tier AVATAR_SIZE.${tier} is restricted to chat timeline / settings modal`);
        }
      }
    }
  }

  assert.deepEqual(violations, [], `Avatar size policy violations:\n${violations.join("\n")}`);
});
