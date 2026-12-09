import { useEffect, type ReactNode } from 'react';
import type { VoiceTargetRef } from '../../api/voice';
import { WaveformIcon } from '../common/WaveformIcon';
import { loadVoice, talk, useVoice, voiceChunk, voiceKey } from './store';

/**
 * The Talk key (first paint): the same key in Chat, in a Pretty thread's composer and on a CLI
 * thread. A tap starts a voice session for `target`, or moves a live one there.
 * The mic's own shape (PillComposer's key: 42px on a phone, 32px on a desktop), or `size`.
 * padding 0: the global button padding would squeeze the icon of a fixed-width key.
 */
export function TalkKey({ target, mobile = false, size }: { target: VoiceTargetRef; mobile?: boolean; size?: number }) {
  const s = size ?? (mobile ? 42 : 32);
  return (
    <button type="button" aria-label="Talk" title="Talk: start voice mode" onClick={() => talk(target)}
      style={{ flex: 'none', width: s, height: s, padding: 0, borderRadius: '50%', border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'transparent', color: 'var(--color-text-secondary)', cursor: 'pointer' }}>
      <WaveformIcon size={size ? Math.round(size * 0.55) : mobile ? 21 : 18} />
    </button>
  );
}

/**
 * Where a view's composer is (first paint). While this view owns the session, the voice panel of the
 * chunk is drawn here: the bar in place of `children` when live, and the notice, the modal and the
 * Inbox pop-up. Otherwise only `children`.
 */
export function VoiceSlot({ target, label, mobile, chat, children }: {
  target: VoiceTargetRef;
  label?: string;
  mobile?: boolean;
  chat?: { busy: boolean; onStop: () => void };
  children?: ReactNode;
}) {
  const vkey = voiceKey(target);
  const show = useVoice((s) => s.owner === vkey && (s.live || !!s.problem || !!s.message));
  const ready = useVoice((s) => s.ready);
  useEffect(() => { if (show && !ready) void loadVoice().catch(() => { /* the composer stays */ }); }, [show, ready]);
  const m = show && ready ? voiceChunk() : null;
  return m ? <m.VoicePanel vkey={vkey} label={label} mobile={mobile} chat={chat}>{children}</m.VoicePanel> : <>{children}</>;
}
