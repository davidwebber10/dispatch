import { useEffect, useRef, type CSSProperties, type MouseEvent } from 'react';
import { Microphone, Stop, X } from '@phosphor-icons/react';
import type { VoicePhase, VoiceSession } from './useVoiceSession';
import { useUI } from '../../stores/ui';
import { fontVar } from '../../lib/fontSize';
import { Modal } from '../common/Modal';

/** The state of a live session, in plain words. */
export const VOICE_LABELS: Partial<Record<VoicePhase, string>> = {
  connecting: 'Connecting',
  listening: 'Listening',
  hearing: 'Hearing you',
  thinking: 'Thinking',
  speaking: 'Speaking',
  confirming: 'Say yes to send',
};

/** Which sound the waveform shows: the voice while it speaks, the microphone while it waits for the user. */
function waveSource(voice: VoiceSession): 'mic' | 'voice' | null {
  if (voice.state === 'speaking') return 'voice';
  if (voice.muted) return null;
  return voice.state === 'listening' || voice.state === 'hearing' || voice.state === 'confirming' ? 'mic' : null;
}

/** The live bars, drawn the way the dictation bar draws its own (dictation/DictationControl.tsx). */
function VoiceWave({ voice, height }: { voice: VoiceSession; height: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext?.('2d');
      if (canvas && ctx) {
        const v = voiceRef.current;
        const source = waveSource(v);
        const analyser = source ? v.getAnalyser(source) : null;
        const w = canvas.width, h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        const bins = analyser ? analyser.frequencyBinCount : 32;
        const data = new Uint8Array(bins);
        analyser?.getByteFrequencyData(data);
        const bars = 28; const bw = w / bars;
        // With no sound to show (thinking, connecting, muted) the bars rest, in a quiet color.
        const color = getComputedStyle(document.documentElement).getPropertyValue(analyser ? '--color-accent' : '--color-text-tertiary').trim();
        if (color) ctx.fillStyle = color;
        for (let i = 0; i < bars; i++) {
          // Speech sits in the low third of the spectrum: spread that third over the bars.
          const level = analyser ? data[Math.floor((i / bars) * bins * 0.35)] / 255 : 0.12 + 0.08 * Math.abs(Math.sin(i));
          const bh = Math.max(3, level * h);
          ctx.fillRect(i * bw + 1, (h - bh) / 2, bw - 2, bh);
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <canvas ref={canvasRef} aria-hidden="true" width={240} height={height * 2} style={{ display: 'block', width: '100%', height }} />;
}

/**
 * Voice mode: this bar takes the composer's place (Chat, a Pretty thread) or sits under the terminal
 * (a CLI thread). VoicePanel.tsx draws it for the view that owns the session.
 *
 *   [Mute]  state label (+ "Talking to: <thread>") + live waveform  [Stop]  [End]
 *
 * - A tap on the bar's body (not on a button) stops the voice in the middle of a sentence.
 * - End is the main control. On a phone it is 48px tall and wide enough for a thumb.
 * - Stop shows while Chat runs a turn, so the turn can still be stopped: the composer's own Stop
 *   key is not on screen in voice mode. Chat only: a thread is stopped by voice, with a yes.
 * - `target`: the name of the thread that the session talks to. Chat shows none.
 */
export function VoiceBar({ voice, mobile = false, turnBusy = false, onStopTurn, target }: {
  voice: VoiceSession;
  /** The phone layout: larger keys, the label above the waveform. */
  mobile?: boolean;
  /** Chat runs a turn. */
  turnBusy?: boolean;
  onStopTurn?: () => void;
  /** The thread's name: "Talking to: <name>". */
  target?: string;
}) {
  const key = mobile ? 44 : 32;
  const resting = voice.muted && (voice.state === 'listening' || voice.state === 'hearing');
  const label = resting ? 'Muted' : VOICE_LABELS[voice.state] ?? 'Connecting';
  // A button's tap is its own: it never reaches the bar's tap, which interrupts the voice.
  const own = (fn: () => void) => (e: MouseEvent) => { e.stopPropagation(); fn(); };
  // padding 0: the global button padding would squeeze the icon of a fixed-width key.
  const round: CSSProperties = { flex: 'none', width: key, height: key, padding: 0, borderRadius: '50%', border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' };
  return (
    <div data-testid="voice-bar" data-state={voice.state} data-mobile={mobile ? '1' : undefined} role="group" aria-label="Voice mode"
      onClick={voice.interrupt}
      style={{
        display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: mobile ? 8 : 5, cursor: 'pointer',
        borderRadius: 'var(--radius-xl)', background: 'var(--color-elevated)', border: '1px solid var(--color-border)',
      }}>
      <button type="button" aria-label={voice.muted ? 'Unmute' : 'Mute'} title={voice.muted ? 'Unmute the microphone' : 'Mute the microphone'} aria-pressed={voice.muted}
        onClick={own(() => voice.setMuted(!voice.muted))}
        style={{ ...round, position: 'relative', background: voice.muted ? 'var(--color-hover)' : 'transparent', color: voice.muted ? 'var(--color-status-red)' : 'var(--color-text-secondary)' }}>
        <Microphone size={mobile ? 21 : 18} />
        {/* Muted: a slash over the microphone. Phosphor's MicrophoneSlash would be one more icon in the
            entry chunk (the build puts every Phosphor icon there), and the first-paint budget has no room. */}
        {voice.muted && <span aria-hidden="true" data-testid="voice-muted-slash" style={{ position: 'absolute', width: 2, height: mobile ? 26 : 22, borderRadius: 'var(--radius-xs)', background: 'currentColor', boxShadow: '0 0 0 1.5px var(--color-hover)', transform: 'rotate(-45deg)' }} />}
      </button>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: mobile ? 'column' : 'row', alignItems: mobile ? 'stretch' : 'center', gap: mobile ? 2 : 10 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0, flex: target ? '0 1 auto' : 'none', maxWidth: mobile ? undefined : '60%', padding: mobile ? '0 2px' : '0 0 0 2px' }}>
          <span role="status" aria-live="polite" style={{ flex: 'none', font: `500 ${fontVar(mobile ? 14 : 13.5)} var(--font-sans)`, color: 'var(--color-text-primary)', whiteSpace: 'nowrap' }}>{label}</span>
          {target && (
            <span data-testid="voice-target" title={`Talking to: ${target}`} style={{ minWidth: 0, fontSize: fontVar(12), color: 'var(--color-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Talking to: {target}</span>
          )}
          {!target && voice.state === 'speaking' && (
            <span style={{ minWidth: 0, fontSize: fontVar(12), color: 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Tap to interrupt</span>
          )}
        </div>
        {/* A real button for the keyboard. Its click goes up to the bar, which interrupts. */}
        <button type="button" aria-label="Interrupt the voice" title="Tap to interrupt the voice"
          style={{ flex: 1, minWidth: 0, display: 'block', padding: 0, margin: 0, border: 'none', background: 'transparent', cursor: 'pointer', borderRadius: 'var(--radius-sm)' }}>
          <VoiceWave voice={voice} height={mobile ? 22 : 24} />
        </button>
      </div>
      {turnBusy && (
        <button type="button" aria-label="Stop" title="Stop Chat's turn" onClick={own(() => onStopTurn?.())}
          style={{ ...round, background: 'var(--color-text-primary)', color: 'var(--color-base)' }}>
          <Stop size={mobile ? 15 : 13} weight="fill" />
        </button>
      )}
      <button type="button" aria-label="End voice" title="End voice" onClick={own(voice.end)}
        style={{
          flex: 'none', height: mobile ? 48 : key, minWidth: mobile ? 96 : undefined, padding: mobile ? '0 18px' : '0 14px',
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, border: 'none', borderRadius: 'var(--radius-pill)', cursor: 'pointer',
          background: 'var(--color-status-red)', color: 'var(--color-on-danger)', font: `600 ${fontVar(mobile ? 15 : 13)} var(--font-sans)`,
        }}>
        <X size={mobile ? 17 : 14} weight="bold" />
        End
      </button>
    </div>
  );
}

const linkBtn: CSSProperties = { flex: 'none', padding: 0, background: 'none', border: 'none', cursor: 'pointer', fontSize: fontVar(13) };

/**
 * The line above the composer when a session ended by itself (silence, the time limit, a newer
 * session). It draws nothing when there is nothing to say. A problem (no key, no microphone, a lost
 * connection) is not a line: VoiceProblemModal shows it.
 */
export function VoiceNotice({ voice }: { voice: VoiceSession }) {
  if (voice.live || voice.problem || !voice.message) return null;
  return (
    <div role="status" data-testid="voice-notice" style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '0 6px', fontSize: fontVar(13), lineHeight: 1.4 }}>
      <span style={{ flex: 1, minWidth: 0, color: 'var(--color-text-secondary)', wordBreak: 'break-word' }}>{voice.message}</span>
      <button type="button" onClick={voice.dismiss} style={{ ...linkBtn, color: 'var(--color-text-secondary)' }}>Dismiss</button>
    </div>
  );
}

const modalBtn: CSSProperties = { flex: 1, minHeight: 44, padding: '0 14px', borderRadius: 'var(--radius-md)', fontWeight: 600, fontSize: fontVar(14), cursor: 'pointer' };

/**
 * Why voice cannot work, or why it stopped with an error, in the app's shared dialog: a centered
 * card on a desktop, a bottom sheet on a phone. A problem that Settings > Voice fixes (no key, an
 * empty key, a refused key) has an Open Settings button.
 */
export function VoiceProblemModal({ voice }: { voice: VoiceSession }) {
  const p = voice.problem;
  if (!p) return null;
  return (
    <Modal open sheet onClose={voice.dismiss} title={p.title} maxWidth={420}>
      <div data-testid="voice-problem" data-kind={p.kind} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <p style={{ margin: 0, fontSize: fontVar(14), lineHeight: 1.5, color: 'var(--color-text-secondary)', wordBreak: 'break-word' }}>{p.text}</p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {p.settings && (
            <button type="button" onClick={() => { voice.dismiss(); useUI.getState().requestSettings('voice'); }}
              style={{ ...modalBtn, background: 'var(--color-accent)', border: 'none', color: 'var(--color-on-accent)' }}>
              Open Settings
            </button>
          )}
          <button type="button" onClick={voice.dismiss}
            style={{ ...modalBtn, fontWeight: 500, background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', color: 'var(--color-text-primary)' }}>
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
