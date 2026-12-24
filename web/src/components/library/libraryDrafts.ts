import type { LibraryInstrSet, LibraryProject } from "../../lib/api";

export interface InstrDraft {
  name: string;
  text: string;
}

export type InstrOverrideMap = Record<string, InstrDraft>;
export type ProjectInstrOverrideMap = Record<string, string>;

export function getInstrSetDraft(set: LibraryInstrSet, overrides: InstrOverrideMap): InstrDraft {
  return overrides[set.id] ?? { name: set.name, text: set.text };
}

export function isInstrSetDirty(set: LibraryInstrSet, overrides: InstrOverrideMap): boolean {
  const override = overrides[set.id];
  return Boolean(override && (override.text !== set.text || override.name !== set.name));
}

export function getDirtyInstrSets(
  instrSets: LibraryInstrSet[],
  overrides: InstrOverrideMap,
): LibraryInstrSet[] {
  return instrSets.filter((set) => isInstrSetDirty(set, overrides));
}

export function updateInstrOverride(
  prev: InstrOverrideMap,
  set: LibraryInstrSet,
  next: InstrDraft,
): InstrOverrideMap {
  if (next.name === set.name && next.text === set.text) {
    if (!(set.id in prev)) return prev;
    const copy = { ...prev };
    delete copy[set.id];
    return copy;
  }
  const existing = prev[set.id];
  if (existing && existing.name === next.name && existing.text === next.text) {
    return prev;
  }
  return { ...prev, [set.id]: next };
}

export function clearInstrOverrides(
  prev: InstrOverrideMap,
  ids: Iterable<string>,
): InstrOverrideMap {
  let copy: InstrOverrideMap | null = null;
  for (const id of ids) {
    if (id in prev) {
      if (!copy) copy = { ...prev };
      delete copy[id];
    }
  }
  return copy ?? prev;
}

export function reconcileInstrOverrides(
  prev: InstrOverrideMap,
  instrSets: LibraryInstrSet[],
): InstrOverrideMap {
  const keys = Object.keys(prev);
  if (keys.length === 0) return prev;
  const byId = new Map(instrSets.map((s) => [s.id, s]));
  let next: InstrOverrideMap | null = null;
  for (const id of keys) {
    const server = byId.get(id);
    const override = prev[id];
    if (!server || (override.name === server.name && override.text === server.text)) {
      if (!next) next = { ...prev };
      delete next[id];
    }
  }
  return next ?? prev;
}

export function getProjectInstrDraft(
  project: LibraryProject,
  overrides: ProjectInstrOverrideMap,
): string {
  return project.dir in overrides ? overrides[project.dir] : project.instr;
}

export function isProjectInstrDirty(
  project: LibraryProject,
  overrides: ProjectInstrOverrideMap,
): boolean {
  return project.dir in overrides && overrides[project.dir] !== project.instr;
}

export function updateProjectInstrOverride(
  prev: ProjectInstrOverrideMap,
  project: LibraryProject,
  next: string,
): ProjectInstrOverrideMap {
  if (next === project.instr) {
    if (!(project.dir in prev)) return prev;
    const copy = { ...prev };
    delete copy[project.dir];
    return copy;
  }
  if (prev[project.dir] === next) return prev;
  return { ...prev, [project.dir]: next };
}

export function clearProjectInstrOverride(
  prev: ProjectInstrOverrideMap,
  dir: string,
): ProjectInstrOverrideMap {
  if (!(dir in prev)) return prev;
  const copy = { ...prev };
  delete copy[dir];
  return copy;
}

export function reconcileProjectInstrOverrides(
  prev: ProjectInstrOverrideMap,
  projects: LibraryProject[],
): ProjectInstrOverrideMap {
  const keys = Object.keys(prev);
  if (keys.length === 0) return prev;
  const byDir = new Map(projects.map((p) => [p.dir, p]));
  let next: ProjectInstrOverrideMap | null = null;
  for (const dir of keys) {
    const server = byDir.get(dir);
    if (!server || prev[dir] === server.instr) {
      if (!next) next = { ...prev };
      delete next[dir];
    }
  }
  return next ?? prev;
}

export function updateFieldOverride(
  serverValue: string,
  prevOverride: string | null,
  next: string | ((curr: string) => string),
): string | null {
  const current = prevOverride ?? serverValue;
  const resolved = typeof next === "function" ? next(current) : next;
  return resolved === serverValue ? null : resolved;
}
