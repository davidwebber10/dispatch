/**
 * Pointer lab, the OWNER side (share pointer precision, 2026-12-01). Dev server (app config) only:
 *   DISPATCH_API_TARGET=http://127.0.0.1:9 npx vite --port 5181  ->  /lab/pointer-owner.html
 * The owner's chat body as ChatView draws it: ChatBody (one renderer, 2026-12-02), fed the way ChatView feeds
 * it (the owner's fold of each journal item, the owner's interactive question card), with the presence layer.
 * Peers come from window.__lab. ?state=compacting | retry | question as on the viewer page.
 */
import { createRoot } from 'react-dom/client';
import { useEffect, useMemo, useState } from 'react';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import '../src/theme.css';
import '../src/tailwind.css';
import { ChatBody, type ChatBodySource } from '../src/components/tabs/chat/ChatBody';
import { AskQuestionCard } from '../src/components/tabs/chat/AskQuestionCard';
import { itemsFromEvent } from '../src/lib/convFold';
import { PresenceLayer, anchorFromPoint, type PresencePeer } from '../src/share/presence';
import { shareItems, showMouse, labBusy, labThread, type LabApi } from './pointer-data';
import { ShareNameRows } from '../src/share/ViewerBubble';
import { OWNER_COLOR } from '../src/share/protocol';

// The thread is shared: the owner's chat draws a name row on every message (OwnerNameRows in ChatView).
const NAME_ROWS = { youColor: OWNER_COLOR };

function App() {
  const items = useMemo(() => shareItems.flatMap((it) => itemsFromEvent(it.payload, undefined, it.seq)), []);
  const [peers, setPeers] = useState<PresencePeer[]>([]);
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    (window as unknown as { __lab: LabApi }).__lab = {
      container: () => container, setPeers, showMouse,
      anchorAt: (x, y) => (container ? anchorFromPoint(container, x, y) : null),
    };
  }, [container]);
  // The owner's adapter: a waiting question replaces the Working row with the interactive card.
  const source = useMemo<ChatBodySource>(() => ({
    items, busy: labBusy && !labThread.question, compacting: labThread.compacting, connected: true,
    apiRetry: labThread.retry ? { attempt: labThread.retry.attempt, maxRetries: labThread.retry.max, errorStatus: labThread.retry.status } : null,
  }), [items]);
  const question = useMemo(() => {
    if (!labThread.question) return undefined;
    const ask = items.findLast((i) => i.toolName === 'AskUserQuestion');
    const qs = ask ? JSON.parse(ask.toolInput ?? '{}').questions : [];
    return <AskQuestionCard questions={qs} onAnswer={() => {}} onReply={() => {}} onDeny={() => {}} />;
  }, [items]);
  const ext = useMemo(() => ({ turnRunning: labBusy }), []);
  const rowsWrap = useMemo(() => (rows: React.ReactNode) => <ShareNameRows.Provider value={NAME_ROWS}>{rows}</ShareNameRows.Provider>, []);
  return (
    <div className="chat-scope" style={{ display: 'flex', flexDirection: 'column', height: '100dvh', minWidth: 0, background: 'var(--color-base)' }}>
      <ChatBody scopeId="lab" source={source} ext={ext} onViewFile={() => {}} rowsWrap={rowsWrap} question={question}
        onScrollerRef={setContainer} overlay={<PresenceLayer peers={peers} container={container} />} />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
