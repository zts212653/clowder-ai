'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { captureCurrentDesktopRestartSnapshot } from './desktopRestartResume';

export type DesktopUpdateStatusAction = 'download' | 'restart' | 'retry' | 'open-folder';
export type DesktopUpdateStatusCue = 'download' | 'restart' | 'retry';

export interface DesktopUpdateStatusValue {
  text: string;
  action?: DesktopUpdateStatusCue;
  /** 0..1. */
  progress?: number;
}

/** The host already refuses longer or multi-line status text; the page keeps the same single line. */
const MAX_TEXT = 160;
const ACTIONS: readonly DesktopUpdateStatusCue[] = ['download', 'restart', 'retry'];

function readStatus(value: unknown): DesktopUpdateStatusValue | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.text !== 'string') return null;
  const text = record.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  if (!text) return null;
  const action = ACTIONS.includes(record.action as DesktopUpdateStatusCue)
    ? (record.action as DesktopUpdateStatusCue)
    : undefined;
  const progress =
    typeof record.progress === 'number' && Number.isFinite(record.progress)
      ? Math.min(1, Math.max(0, record.progress))
      : undefined;
  return { text, ...(action ? { action } : {}), ...(progress !== undefined ? { progress } : {}) };
}

/**
 * Subscribe to the plugin's single-line status and tell the host the first screen is mounted once.
 * Restart captures the live page at click time and hands it back with the action, so the host can
 * write the one-shot resume snapshot immediately before applying the update.
 *
 * The two effects are intentionally separate: the subscription follows `enabled`, while `ready`
 * must be sent exactly once even though React StrictMode replays effects.
 */
export function useDesktopRestartStatus(enabled: boolean) {
  const [status, setStatus] = useState<DesktopUpdateStatusValue | null>(null);
  const readySent = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const bridge = window.desktopBridge as DesktopBridge | undefined;
    if (!bridge) return;
    let active = true;
    let stop: (() => void) | undefined;
    try {
      stop = bridge.onClientUpdateStatus?.((value) => {
        if (active) setStatus(readStatus(value));
      });
    } catch {
      stop = undefined;
    }
    return () => {
      active = false;
      stop?.();
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const bridge = window.desktopBridge as DesktopBridge | undefined;
    if (!bridge?.clientUpdateAction || readySent.current) return;
    readySent.current = true;
    void Promise.resolve()
      .then(() => bridge.clientUpdateAction!('ready'))
      .catch(() => undefined);
  }, [enabled]);

  const action = useCallback(async (name: DesktopUpdateStatusAction) => {
    const bridge = window.desktopBridge as DesktopBridge | undefined;
    if (!bridge?.clientUpdateAction) return;
    const payload = name === 'restart' ? captureCurrentDesktopRestartSnapshot() : null;
    try {
      await bridge.clientUpdateAction(name, payload ?? undefined);
    } catch {
      // The host keeps its own failure status; a rejected click is not turned into page state.
    }
  }, []);

  return { status, action };
}
