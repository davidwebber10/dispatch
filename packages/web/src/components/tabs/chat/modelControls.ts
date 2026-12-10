import { useEffect, useMemo, useState } from 'react';
import type { HarnessSettingsResponse, Terminal } from '../../../api/types';
import { api } from '../../../api/client';
import { useActiveModel, useActiveModelFor } from '../../../stores/activeModel';
import { useTabs } from '../../../stores/tabs';
import { friendlyModelName, modelOptionsFor, type ModelOption, type NamedModel } from '../../../lib/modelName';
import { effortLevelsOf, codexDefaultEffortFor, codexEffortsFor, type SlashHarness } from '../../../lib/slash';
import { featuresOf } from '../../../lib/harnessFeatures';
import { daemonModelsFor, usesDaemonModels } from '../../../lib/harnesses';

// ---------------------------------------------------------------------------------------------------------------
// The model and effort controls of a Pretty thread, in one place: the chip in the status row (ModelSwitcher) and the
// "/" menu's /model and /effort both use them, so the two cannot disagree about the list, the current value or what a
// change does. The model part is the Pretty model switcher (POST /terminals/:id/model); the effort part sits beside it.
// ---------------------------------------------------------------------------------------------------------------

const HARNESS_TYPES = new Set(['claude-code', 'codex', 'grok', 'opencode', 'antigravity']);
export const harnessOf = (type: string | undefined): SlashHarness | null => (type && HARNESS_TYPES.has(type) ? (type as SlashHarness) : null);

// The efforts a Codex model takes, and the one it runs at by default, differ by model. The daemon asks the running
// app-server; with none running (or an older daemon) the built-in table answers. Asked once per ten minutes.
type CodexInfo = { live: Record<string, string[]> | null; defaults: Record<string, string> | null };
let codexInfo: { at: number; p: Promise<CodexInfo> } | null = null;
function loadCodexInfo(): Promise<CodexInfo> {
  if (!codexInfo || Date.now() - codexInfo.at > 10 * 60_000) {
    codexInfo = { at: Date.now(), p: Promise.resolve().then(() => api.codexModelEfforts()).then((r) => ({ live: r.live, defaults: r.defaults ?? null })).catch(() => ({ live: null, defaults: null })) };
  }
  return codexInfo.p;
}
export function resetCodexInfoCache(): void { codexInfo = null; }

export interface EffortInfo {
  /** The levels to offer for this thread's model. */
  levels: readonly string[];
  /** The saved level, or null (the model's own default). */
  current: string | null;
  /** Codex: the level the model runs at when none is saved, so the list says what really runs. */
  defaultEffort?: string;
}

/** The effort levels of a thread, or undefined for a harness without an effort control yet (Grok, OpenCode, Antigravity). */
export function useEffortInfo(harness: SlashHarness | null, savedEffort: string | null, model: string | undefined): EffortInfo | undefined {
  const [info, setInfo] = useState<CodexInfo>({ live: null, defaults: null });
  // The harness's `features.effort` decides, never its name. The per-model source is the Codex adapter's
  // (the only per-model harness today): its daemon route and built-in table.
  const effort = featuresOf(harness).effort;
  useEffect(() => {
    if (effort !== 'per-model') return;
    let on = true;
    void loadCodexInfo().then((i) => { if (on) setInfo(i); });
    return () => { on = false; };
  }, [effort]);
  if (effort === 'fixed') return { levels: effortLevelsOf(harness) ?? [], current: savedEffort };
  if (effort === 'per-model') return { levels: codexEffortsFor(model, info.live), current: savedEffort, defaultEffort: codexDefaultEffortFor(model, info.defaults) };
  return undefined;
}

/**
 * The model list the daemon sends for a thread type (with the harness settings): the user's OpenCode list, or what
 * the installed CLI offers (`features.models === 'cli'`: Codex, Antigravity). Empty for every other type, and until
 * it arrives (the switcher then shows the built-in list). Asked again after five minutes, so a newer CLI shows its
 * models without a reload.
 */
let daemonLists: { at: number; p: Promise<HarnessSettingsResponse | null> } | null = null;
let lastLists: HarnessSettingsResponse | null = null;
const NONE: NamedModel[] = [];
export function useDaemonModels(type: string | undefined): NamedModel[] {
  const needs = usesDaemonModels(type);
  // The list is kept with the thread type it is for, so a type change never shows another harness's list.
  const [got, setGot] = useState<{ type: string; list: NamedModel[] } | null>(
    needs && type && lastLists ? { type, list: daemonModelsFor(type, lastLists) } : null,
  );
  useEffect(() => {
    if (!needs || !type) return;
    if (!daemonLists || Date.now() - daemonLists.at > 300_000) {
      // A failed ask is not kept: the next mount asks again.
      const p: Promise<HarnessSettingsResponse | null> = Promise.resolve().then(() => api.getHarnessSettings()).then((hs) => (lastLists = hs))
        .catch(() => { if (daemonLists?.p === p) daemonLists = null; return lastLists; });
      daemonLists = { at: Date.now(), p };
    }
    let live = true;
    void daemonLists.p.then((hs) => { if (live) setGot({ type, list: daemonModelsFor(type, hs) }); });
    return () => { live = false; };
  }, [needs, type]);
  return needs && type && got?.type === type ? got.list : NONE;
}

export interface ThreadModelControls {
  harness: SlashHarness | null;
  /** The model the thread runs now (reported, else saved), and the list a switch offers. */
  active: string | undefined;
  options: ModelOption[];
  label: string;
  effort?: EffortInfo;
  opencodeModels: NamedModel[];
  /** Switch the model. Resolves with a note when the daemon changed the effort too (Codex). Throws the daemon's words. */
  pickModel: (value: string) => Promise<string | undefined>;
  /** Change the effort. Resolves with the note to show. Throws the daemon's words. */
  pickEffort: (level: string) => Promise<string>;
}

export function useThreadModelControls(tab: Pick<Terminal, 'id' | 'sessionId' | 'type' | 'config'>): ThreadModelControls {
  const harness = harnessOf(tab.type);
  const active = useActiveModelFor(tab);
  const opencodeModels = useDaemonModels(tab.type);
  const options = useMemo(() => modelOptionsFor(tab.type, opencodeModels, active), [tab.type, opencodeModels, active]);
  const saved = (tab.config as { effort?: unknown } | undefined)?.effort;
  const effort = useEffortInfo(harness, typeof saved === 'string' && saved ? saved : null, active);
  const label = friendlyModelName(active, opencodeModels) ?? 'Default model';

  const pickModel = async (value: string): Promise<string | undefined> => {
    const out = await api.setThreadModel(tab.id, value);
    useActiveModel.getState().set(tab.id, out.model || value);
    void useTabs.getState().loadTabs(tab.sessionId);
    if (out.effortNow) {
      return out.clearedEffort
        ? `Effort ${out.clearedEffort} is not available on this model, so it now runs at ${out.effortNow}.`
        : `Effort is now ${out.effortNow}, this model's default.`;
    }
    return undefined;
  };
  const pickEffort = async (level: string): Promise<string> => {
    await api.setThreadEffort(tab.id, level);
    void useTabs.getState().loadTabs(tab.sessionId);
    return 'Effort changed. Applies from the next message.';
  };
  return { harness, active, options, label, effort, opencodeModels, pickModel, pickEffort };
}
