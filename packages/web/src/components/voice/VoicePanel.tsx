import type { ReactNode } from 'react';
import { useVoice, voiceKey } from './store';
import { useVoiceSession } from './useVoiceSession';
import { VoiceBar, VoiceNotice, VoiceProblemModal } from './VoiceBar';
import { VoiceSendNotice } from './VoiceSends';

/**
 * The voice parts of the view that owns the session (store.ts `owner`): the line of a session that
 * ended, the problem modal, the Inbox pop-up, and the bar in place of the composer (`children`).
 * One component for Chat, a Pretty thread and a CLI thread. It is in the voice chunk; VoiceSlot
 * (TalkKey.tsx) draws it.
 */
export function VoicePanel({ vkey, label, mobile = false, chat, children }: {
  /** The key of this view's target: 'chat' or the thread id. */
  vkey: string;
  /** The thread's name, until the daemon names the target. */
  label?: string;
  mobile?: boolean;
  /** Chat only: its turn, so the bar keeps a Stop for it. A thread is stopped by voice, with a yes. */
  chat?: { busy: boolean; onStop: () => void };
  children?: ReactNode;
}) {
  const voice = useVoiceSession();
  const target = useVoice((s) => s.target);
  const owner = useVoice((s) => s.owner);
  if (owner !== vkey) return <>{children}</>;
  const name = target && voiceKey(target) === vkey ? target.label : label;
  return (
    <>
      <VoiceNotice voice={voice} />
      {/* Talk always shows. When voice cannot work, a tap opens this modal: what is wrong and how to fix it. */}
      <VoiceProblemModal voice={voice} />
      {/* What the voice sent to the Inbox (4.17.0, option C): a short pop-up above the bar while Talk is live. */}
      <VoiceSendNotice live={voice.live} mobile={mobile} />
      {voice.live
        ? <VoiceBar voice={voice} mobile={mobile} target={chat ? undefined : name || 'this thread'} turnBusy={chat?.busy} onStopTurn={chat?.onStop} />
        : children}
    </>
  );
}
