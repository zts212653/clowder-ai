import type { WorkDownloadResult, WorkTarget } from "./api";
import { tr } from "./i18n.ts";

export interface WorkDownloadSaved {
  path: string;
  index: number;
  target?: WorkTarget;
}

export type WorkDownloadPhase = "idle" | "downloading" | "saved" | "error";

export interface WorkDownloadState {
  key: string;
  workId: string;
  version: number;
  phase: WorkDownloadPhase;
  target?: WorkTarget;
  saved?: WorkDownloadSaved;
  error?: string;
  revealBusy?: boolean;
  revealError?: string;
}

export interface WorkDownloadDeps {
  downloadWorkVersion: (workId: string, version: number, target?: WorkTarget) => Promise<WorkDownloadResult>;
  revealWorkDownload: (workId: string, version: number, index: number, target?: WorkTarget) => Promise<unknown>;
}

export interface WorkDownloadController {
  download: (target?: WorkTarget) => Promise<void>;
  reveal: () => Promise<void>;
  dispose: () => void;
}

export function workDownloadKey(workId: string, version: number): string {
  return `${workId}:${version}`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  const msg = String(err ?? "").trim();
  return msg || tr("未知错误", "Unknown error");
}

export function createWorkDownloadController(
  workId: string,
  version: number,
  deps: WorkDownloadDeps,
  onState: (state: WorkDownloadState) => void,
): WorkDownloadController {
  const key = workDownloadKey(workId, version);
  let saved: WorkDownloadSaved | undefined;
  let downloading = false;
  let revealing = false;
  let generation = 0;
  let disposed = false;

  const publish = (state: WorkDownloadState) => {
    if (!disposed) onState(state);
  };

  const download = async (target?: WorkTarget) => {
    if (disposed || downloading) return;
    downloading = true;
    revealing = false;
    const gen = ++generation;
    const previous = saved;
    publish({ key, workId, version, phase: "downloading", target, saved: previous });
    try {
      const res = await deps.downloadWorkVersion(workId, version, target);
      if (disposed || gen !== generation) return;
      downloading = false;
      saved = { path: res.path, index: res.index, ...(target && { target }) };
      publish({ key, workId, version, phase: "saved", saved, revealBusy: false });
    } catch (err) {
      if (disposed || gen !== generation) return;
      downloading = false;
      publish({ key, workId, version, phase: "error", target, saved: previous, error: errorMessage(err) });
    }
  };

  const reveal = async () => {
    const current = saved;
    if (disposed || downloading || !current || revealing) return;
    revealing = true;
    const gen = generation;
    publish({ key, workId, version, phase: "saved", saved: current, revealBusy: true });
    try {
      await deps.revealWorkDownload(workId, version, current.index, current.target);
      if (disposed || gen !== generation) return;
      revealing = false;
      publish({ key, workId, version, phase: "saved", saved: current, revealBusy: false });
    } catch (err) {
      if (disposed || gen !== generation) return;
      revealing = false;
      publish({
        key,
        workId,
        version,
        phase: "saved",
        saved: current,
        revealBusy: false,
        revealError: errorMessage(err),
      });
    }
  };

  const dispose = () => {
    disposed = true;
    generation += 1;
    downloading = false;
    revealing = false;
  };

  return { download, reveal, dispose };
}
