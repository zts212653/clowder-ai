import assert from "node:assert/strict";
import test from "node:test";
import { computeTableScrollState } from "../src/components/markdown/tableSerialize.ts";

test("computeTableScrollState handles non-overflow, tolerance boundaries, and scroll positions", () => {
  const cases = [
    { name: "fits exactly", args: [0, 670, 670] as const, want: { left: false, right: false, scrollWidth: 0 } },
    { name: "within 2px tolerance", args: [0, 670, 672] as const, want: { left: false, right: false, scrollWidth: 0 } },
    { name: "overflow at left edge", args: [0, 670, 1200.4] as const, want: { left: false, right: true, scrollWidth: 1201 } },
    { name: "overflow subpixel near left edge", args: [1.5, 670, 1200] as const, want: { left: false, right: true, scrollWidth: 1200 } },
    { name: "overflow in middle", args: [240, 670, 1200] as const, want: { left: true, right: true, scrollWidth: 1200 } },
    { name: "overflow at right edge within 2px", args: [528.5, 670, 1200] as const, want: { left: true, right: false, scrollWidth: 1200 } },
  ];
  for (const tc of cases) {
    assert.deepEqual(computeTableScrollState(...tc.args), tc.want, tc.name);
  }
});
