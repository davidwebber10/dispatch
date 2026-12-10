import { useMemo, useState } from 'react';
import { Check, Info } from '@phosphor-icons/react';
import type { ChatSettings } from '../../api/types';
import { ModelChip } from '../tabs/chat/ModelSwitcher';
import { Spinner } from '../common/Spinner';
import { useIsMobile } from '../../hooks/useIsMobile';
import { fontVar } from '../../lib/fontSize';
import { CHAT_DEFAULT_HARNESS, CHAT_HARNESS_NOTE, HARNESS_LABEL, chatActiveModel, chatModelName, chatModelOptions, harnessOf, harnessesOf, modelChange, slashHarnessOf, type ChatHarness } from './chatHarness';
import { useDaemonModels, useEffortInfo } from '../tabs/chat/modelControls';

const NOTE = 'Saved for all of Chat. Applies from the next message.';

type Change = { harness?: ChatHarness; model?: string | null; effort?: string | null };

/**
 * Chat's harness, model and effort card: the same card as a Pretty thread's (ModelChip), for the ONE setting of all of
 * Chat. It has no chip of its own (owner, 2026-11-27: the header names the model): the header's title line, the ⋯ menu
 * and the "/" menu open it. Chat starts a new process for every turn, so a change needs no waiting for a turn to end and
 * takes hold at the next one. "Default" is the model Chat runs when none is picked (`defaultModel`).
 *
 * On a daemon that can run Chat on Codex (2026-11-28), the card opens with the harness choice. Each harness keeps its own
 * model and effort, and the Codex note says what Codex does not have (the claude.ai connectors).
 */
export function ChatModelSwitcher({ settings, apply, reload }: {
  settings: ChatSettings;
  apply: (change: Change) => Promise<unknown>;
  /** Ask the daemon again; called when the card opens. */
  reload?: () => void;
}) {
  const active = chatActiveModel(settings);
  // The harness's own model list and efforts (its `features`), as a Pretty thread's switcher reads them.
  const daemonModels = useDaemonModels(slashHarnessOf(settings));
  const options = useMemo(() => chatModelOptions(settings, daemonModels), [settings, daemonModels]);
  const levels = useEffortInfo(slashHarnessOf(settings), null, settings.model ?? undefined)?.levels ?? [];
  const choice = harnessesOf(settings).length > 1;
  return (
    <ModelChip
      owner="chat"
      label={chatModelName(settings) ?? 'Model'}
      active={active}
      options={options}
      busy={false}
      onOpen={reload}
      alwaysSend
      cardOnly
      cardTitle={choice ? 'Harness, model and effort' : undefined}
      top={choice ? <HarnessChoice settings={settings} apply={apply} /> : undefined}
      effortTitle="Effort for Chat"
      pickModel={async (value) => { await apply({ model: modelChange(settings, value) }); return undefined; }}
      effort={{ levels, current: settings.effort, pick: async (level) => { await apply({ effort: level }); return NOTE; } }}
    />
  );
}

/** The harness row of Chat's card, and the Codex note under it. */
export function HarnessChoice({ settings, apply }: { settings: ChatSettings; apply: (change: Change) => Promise<unknown> }) {
  const isMobile = useIsMobile();
  const current = harnessOf(settings);
  const [saving, setSaving] = useState<ChatHarness | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pick = async (h: ChatHarness) => {
    if (saving || h === current) return;
    setSaving(h); setError(null);
    try { await apply({ harness: h }); } catch (e) { setError(e instanceof Error ? e.message : 'Could not change the harness.'); } finally { setSaving(null); }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>Harness for Chat</span>
      <div role="radiogroup" aria-label="Harness" style={{ display: 'flex', gap: 6 }}>
        {harnessesOf(settings).map((h) => {
          const on = h === current;
          return (
            <button key={h} type="button" role="radio" aria-checked={on} aria-label={HARNESS_LABEL[h]} disabled={!!saving} onClick={() => void pick(h)}
              style={{
                flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: isMobile ? '10px 12px' : '7px 12px',
                background: 'transparent', border: `1px solid ${on ? 'var(--color-accent)' : 'var(--color-border)'}`, borderRadius: 'var(--radius-md)',
                color: 'var(--color-text-primary)', font: 'inherit', fontSize: fontVar(isMobile ? 14.5 : 13.5), fontWeight: 500, cursor: saving ? 'default' : 'pointer',
              }}>
              {saving === h ? <Spinner size={12} /> : on && <Check size={13} weight="bold" color="var(--color-accent)" />}
              {HARNESS_LABEL[h]}
              {h === CHAT_DEFAULT_HARNESS && <span style={{ font: `400 ${fontVar(11)} var(--font-sans)`, color: 'var(--color-text-tertiary)' }}>default</span>}
            </button>
          );
        })}
      </div>
      {CHAT_HARNESS_NOTE[current] && (
        <div role="note" data-testid="chat-codex-note" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '8px 10px', background: 'var(--color-elevated)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', fontSize: fontVar(12.5), lineHeight: 1.45, color: 'var(--color-text-secondary)' }}>
          <Info size={15} weight="bold" style={{ flexShrink: 0, marginTop: 1, color: 'var(--color-accent)' }} />
          <span>{CHAT_HARNESS_NOTE[current]}</span>
        </div>
      )}
      {error && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</div>}
    </div>
  );
}
