import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import type { QuestionRule } from '../../api/types';
import { Button } from '../ui';
import { SettingsGroup, SettingsRow } from './ui';

const when = (ms: number) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });

/**
 * Settings > Integrations: the "Always allow" answers to MCP server questions (core structured/question-rules.ts).
 * One rule covers one server and one tool. Remove takes the card back for that tool. Shown only when a rule exists.
 */
export function ServerQuestionRules() {
  const [rules, setRules] = useState<QuestionRule[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => api.serverQuestionRules().then((r) => setRules(Array.isArray(r?.rules) ? r.rules : [])).catch(() => setRules([]));
  useEffect(() => { void load(); }, []);
  if (!rules?.length) return null;
  const remove = async (r: QuestionRule) => {
    setBusy(r.id); setErr(null);
    try { await api.removeServerQuestionRule(r.id); setRules((l) => (l ?? []).filter((x) => x.id !== r.id)); }
    catch { setErr('Dispatch could not remove the rule. Try again.'); void load(); }
    finally { setBusy(null); }
  };
  return (
    <SettingsGroup title="Always allow" footer={err ?? "A server's question about one of these tools gets yes with no card. Remove a rule to see the card again."}>
      {rules.map((r) => (
        <div key={r.id} data-testid="question-rule">
          <SettingsRow label={<span><b style={{ fontWeight: 600 }}>{r.server}</b> · {r.tool ?? 'questions with no known tool'}</span>}
            ariaLabel={`${r.server}, ${r.tool ?? 'no known tool'}`}
            hint={`Added ${when(r.createdAt)} · used ${r.uses} ${r.uses === 1 ? 'time' : 'times'}`}
            control={<Button size="sm" variant="ghost" aria-label={`Remove the rule for ${r.server} ${r.tool ?? ''}`.trim()} disabled={busy !== null} onClick={() => void remove(r)}>Remove</Button>} />
        </div>
      ))}
    </SettingsGroup>
  );
}
