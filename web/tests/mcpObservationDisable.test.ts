import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canDisableObservationRow, sourceStateTags } from "../src/components/library/mcpSourceObservation.ts";
import type { LibraryMcpObservation } from "../src/lib/api/library.ts";

const L = (zh: string) => zh;

describe("MCP observation disable contract", () => {
  it("tags disabled + external_present observations without hardcoding magpie", () => {
    const obs: LibraryMcpObservation = {
      name: "foo-memory",
      inLibrary: true,
      builtin: false,
      disabled: true,
      states: ["in_library", "library_disabled", "external_present", "external_still_enabled"],
      agents: ["claude"],
      sources: [
        {
          agentId: "claude",
          agents: ["claude"],
          configPaths: ["/tmp/.claude.json"],
          fingerprint: "s_0123456789abcdef",
        },
      ],
    };
    const tags = sourceStateTags(obs, L);
    assert.ok(tags.some((t) => t.label === "猫咖已停用 · 仍在外部配置"));
    assert.equal(canDisableObservationRow(obs), true);
  });

  it("excludes built-in MCP rows from external disable action", () => {
    const builtin: LibraryMcpObservation = {
      name: "clowder-memory",
      inLibrary: true,
      builtin: true,
      disabled: true,
      states: ["in_library", "library_disabled", "external_present"],
      agents: ["claude"],
    };
    assert.equal(canDisableObservationRow(builtin), false);
  });

  it("returns no tags for healthy library-only observation", () => {
    const obs: LibraryMcpObservation = {
      name: "foo-memory",
      inLibrary: true,
      disabled: false,
      states: ["in_library", "only_library"],
    };
    assert.deepEqual(sourceStateTags(obs, L), []);
    assert.equal(canDisableObservationRow(obs), false);
  });
});
