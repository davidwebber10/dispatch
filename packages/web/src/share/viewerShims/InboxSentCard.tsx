import type { ConvItem } from '../../api/types';
import { ToolCall } from '../../components/tabs/ToolCall';

// Viewer shim of components/tabs/chat/timeline/InboxSentCard.tsx (see map.ts): the owner's card opens
// the owner's Inbox (plugin SDK). The viewer page draws the call as the plain tool row instead.
export function InboxSentCard({ tool, result }: { tool: ConvItem; result?: ConvItem }) {
  return <ToolCall tool={tool} result={result} />;
}
