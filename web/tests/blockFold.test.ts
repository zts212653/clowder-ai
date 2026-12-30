import assert from "node:assert/strict";
import test from "node:test";
import { messageFold } from "../src/lib/messageFold.ts";
import { visibleBlockCount } from "../src/lib/blockFold.ts";

function blocks(...tags: string[]) {
  return tags.map(tagName => ({ tagName, textContent: "短段落" }));
}

test("Block folding keeps the complete table and the conclusion visible together", () => {
  const items = blocks("P", "P", "DIV", "P", "H3", "OL", "BLOCKQUOTE");
  assert.equal(visibleBlockCount(items), 4);
  assert.equal(visibleBlockCount(items.slice(0, 4)), 4);
  assert.equal(visibleBlockCount([]), 0);
});

test("Block folding keeps a short takeaway when an extra paragraph puts the table at the fold", () => {
  const intro = blocks("P", "P", "P");
  const table = { tagName: "DIV", classList: { contains: (name: string) => name === "md-table-outer" }, textContent: "表格" };
  const tail = blocks("P", "H3", "OL", "BLOCKQUOTE");
  assert.equal(visibleBlockCount([...intro, table, ...tail]), 5);
  assert.equal(visibleBlockCount([...intro, ...blocks("TABLE"), ...tail]), 5);
  assert.equal(visibleBlockCount([...intro, ...blocks("DIV"), ...tail]), 4);
  assert.equal(visibleBlockCount([...intro, table, ...tail.slice(1)]), 4);
  tail[0].textContent = "长".repeat(151);
  assert.equal(visibleBlockCount([...intro, table, ...tail]), 4);
});

test("Block folding never splits a table, list or fence and never ends at a heading", () => {
  const long = (tagName: string) => ({ tagName, textContent: "一".repeat(805) });
  for (const tag of ["TABLE", "OL", "PRE", "P", "DIV"]) {
    assert.equal(visibleBlockCount([long(tag)]), 1);
    assert.equal(visibleBlockCount([long(tag), ...blocks("P", "P")]), tag === "TABLE" ? 2 : 1);
    assert.equal(visibleBlockCount([long(tag), ...blocks("OL", "P")]), 1);
  }
  assert.equal(visibleBlockCount(blocks("P", "P", "P", "H2", "H3", "UL", "P")), 6);
  assert.equal(visibleBlockCount(blocks("P", "P", "P", "HR", "H2", "H3", "P")), 7);
});

test("Block folding respects mode, overrides, and streaming when a theme controls the visible block count", () => {
  assert.equal(messageFold(0, true, undefined, "first-only", 3), "collapsed");
  assert.equal(messageFold(0, true, undefined, "expanded", 3), "expanded");
  assert.equal(messageFold(0, true, true, "first-only", 3), "expanded");
  assert.equal(messageFold(0, true, false, "expanded", 3), "collapsed");
  assert.equal(messageFold(980, false, false, "first-only", 3), "plain");
  assert.equal(messageFold(980, true, false, "first-only", 0), "plain");
  assert.equal(messageFold(980, true, false, "first-only", null), "collapsed");
});
