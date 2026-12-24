import assert from "node:assert/strict";
import test from "node:test";
import { sourceStateTags } from "../src/components/library/mcpSourceObservation.ts";

test("only actionable MCP source discrepancies get labels", () => {
  function tags(...states: string[]) {
    return sourceStateTags({
      name: "foo-memory", states, inLibrary: states.includes("in_library"), disabled: states.includes("library_disabled"),
    }, (zh) => zh).map((t) => t.label);
  }
  assert.deepEqual(tags("in_library", "library_disabled", "external_present", "external_still_enabled"),
    ["猫咖已停用 · 仍在外部配置", "本轮可能仍可用"]);
  assert.deepEqual(tags("in_library", "library_disabled", "external_present", "external_unverified"),
    ["猫咖已停用 · 仍在外部配置", "本轮状态未核实"]);
  assert.deepEqual(tags("external_present"), []);
  assert.deepEqual(tags("external_present", "external_still_enabled"), []);
  assert.deepEqual(tags("external_present", "external_unverified"), ["外部配置 · 本轮状态未核实"]);
  assert.deepEqual(tags("in_library", "external_differs_from_library"), ["与库内配置不同"]);
  assert.deepEqual(tags("in_library", "library_enabled_but_absent"), ["库内已启用 · 外部未检出"]);
  assert.deepEqual(tags("in_library", "external_present", "external_still_enabled"), []);
  assert.deepEqual(tags("in_library", "library_disabled", "only_library"), []);
});
