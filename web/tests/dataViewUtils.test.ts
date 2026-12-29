import assert from "node:assert/strict";
import test from "node:test";
import type { CommonsOverview } from "../src/lib/api.ts";
import { describeReadFailure, refreshSucceeded } from "../src/components/dataview/dataViewUtils.ts";

const overview = (...names: string[]) =>
  ({ exists: true, path: "", sizeBytes: 0, tables: names.map((name) => ({ name })) }) as CommonsOverview;

test("a refresh round claims success only when everything it needed was applied", () => {
  const cases: [string, Parameters<typeof refreshSucceeded>[0], boolean][] = [
    ["all fresh", { mode: "data", selectedTable: "notes", overview: overview("notes"), rowsOk: true }, true],
    ["overview failed or superseded", { mode: "data", selectedTable: "notes", overview: null, rowsOk: true }, false],
    ["rows failed or superseded", { mode: "data", selectedTable: "notes", overview: overview("notes"), rowsOk: false }, false],
    ["schema view needs no rows", { mode: "schema", selectedTable: "notes", overview: overview("notes"), rowsOk: true }, true],
    ["selected table was dropped", { mode: "data", selectedTable: "notes", overview: overview("lessons"), rowsOk: true }, false],
    ["first table still loading", { mode: "data", selectedTable: "", overview: overview("lessons"), rowsOk: true }, false],
    ["shared DB is empty", { mode: "data", selectedTable: "", overview: overview(), rowsOk: true }, true],
  ];
  for (const [name, round, want] of cases) assert.equal(refreshSucceeded(round), want, name);
});

test("a read failure is stale when old content stays and blank when the panel explains it", () => {
  const base = { mode: "data", selectedTable: "notes", hasOverview: true, overviewErr: null, hasRows: true, rowsErr: null } as const;
  const cases: [string, Parameters<typeof describeReadFailure>[0], ReturnType<typeof describeReadFailure>][] = [
    ["healthy", base, { stale: null, blank: false }],
    ["overview only", { ...base, overviewErr: "E1" }, { stale: "E1", blank: false }],
    ["rows only", { ...base, rowsErr: "E2" }, { stale: "E2", blank: false }],
    ["both", { ...base, overviewErr: "E1", rowsErr: "E2" }, { stale: "E1", blank: false }],
    ["rows never loaded", { ...base, hasRows: false, rowsErr: "E2" }, { stale: null, blank: true }],
    ["overview never loaded", { ...base, selectedTable: "", hasOverview: false, hasRows: false, overviewErr: "E1" }, { stale: null, blank: true }],
    ["rows error is irrelevant in schema view", { ...base, mode: "schema", rowsErr: "E2" }, { stale: null, blank: false }],
    ["leftover rows error after the last table is gone", { ...base, selectedTable: "", hasRows: false, rowsErr: "E2" }, { stale: null, blank: false }],
  ];
  for (const [name, state, want] of cases) assert.deepEqual(describeReadFailure(state), want, name);
});
