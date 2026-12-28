import { ApprovalCards } from '../../tabs/chat/ApprovalCards';
import { useOverseer } from '../store';

/**
 * What the Control Plane itself waits for, above its composer: a gated tool, a server's question, or an action that
 * was blocked. The same cards as in a thread (its question to the person has its own card in the stream).
 */
export function CoordinatorApprovals() {
  const id = useOverseer((s) => s.coordinatorId);
  const pending = useOverseer((s) => s.coordinatorPending);
  const count = useOverseer((s) => s.coordinatorItems.length);
  if (!id) return null;
  return <ApprovalCards key={id} terminalId={id} pending={pending} refreshKey={`${count}:${pending?.requestId ?? ''}`} />;
}
