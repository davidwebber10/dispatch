import { useCallback, useEffect, useRef, useState } from 'react';
import { CaretRight, File, Folder } from '@phosphor-icons/react';
import type { FilesAnswer, FilesEntry, ViewerFrame } from '../protocol';

// The Files tab: the thread's folder, read only, one level at a time. The owner's Mac answers each request
// (only git-tracked files, never a secrets file); the answer comes to this viewer alone.

const NO_ANSWER_MS = 10_000;
let seq = 0;
const nextRid = () => `f${Date.now().toString(36)}${(++seq).toString(36)}`;

function size(n: number | undefined): string {
  if (n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  return `${Math.round(n / (1024 * 102.4)) / 10} MB`;
}

type View = { op: 'list' | 'read'; path: string };

export function FilesPanel({ answers, send, online }: { answers: Record<string, FilesAnswer>; send: (f: ViewerFrame) => boolean; online: boolean }) {
  const [view, setView] = useState<View>({ op: 'list', path: '' });
  const [rid, setRid] = useState<string | null>(null);
  const [late, setLate] = useState(false);
  const shown = useRef<FilesAnswer | null>(null);

  const ask = useCallback((v: View) => {
    const r = nextRid();
    setView(v); setRid(r); setLate(false);
    if (!send({ t: 'files', rid: r, op: v.op, path: v.path })) setLate(true);
  }, [send]);

  // The first list, and again after a reconnect if nothing came.
  useEffect(() => { if (online && rid === null) ask({ op: 'list', path: '' }); }, [online, rid, ask]);

  const answer = rid ? answers[rid] ?? null : null;
  if (answer) shown.current = answer;
  useEffect(() => {
    if (!rid || answer) return;
    const t = setTimeout(() => setLate(true), NO_ANSWER_MS);
    return () => clearTimeout(t);
  }, [rid, answer]);

  const parts = view.path ? view.path.split('/') : [];
  const crumbs = (
    <nav className="share-files__crumbs" aria-label="Folder">
      {parts.length === 0 ? <span className="share-files__crumb share-files__crumb--here">All files</span>
        : <button type="button" className="share-files__crumb" onClick={() => ask({ op: 'list', path: '' })}>All files</button>}
      {parts.map((p, i) => {
        const at = parts.slice(0, i + 1).join('/');
        const last = i === parts.length - 1;
        return (
          <span key={at} className="share-files__sep-wrap">
            <CaretRight size={11} aria-hidden className="share-files__sep" />
            {last ? <span className="share-files__crumb share-files__crumb--here">{p}</span>
              : <button type="button" className="share-files__crumb" onClick={() => ask({ op: 'list', path: at })}>{p}</button>}
          </span>
        );
      })}
    </nav>
  );

  let body: React.ReactNode;
  if (!answer) {
    body = late ? <div className="share-tab-empty" role="status">No answer from the owner’s computer yet. It may be offline.</div>
      : <div className="share-tab-empty"><span className="share-shimmer">Loading…</span></div>;
  } else if (!answer.ok) {
    body = <div className="share-tab-empty" role="status">{answer.error}</div>;
  } else if ('file' in answer) {
    body = (
      <div className="share-files__file">
        <div className="share-files__meta">{answer.file.name} · {size(answer.file.size)}</div>
        <pre className="share-files__text">{answer.file.text}</pre>
      </div>
    );
  } else {
    const open = (e: FilesEntry) => ask({ op: e.dir ? 'list' : 'read', path: view.path ? `${view.path}/${e.name}` : e.name });
    body = answer.entries.length === 0 ? <div className="share-tab-empty">No files to show here.</div> : (
      <ul className="share-files__list">
        {answer.entries.map((e) => (
          <li key={e.name}>
            <button type="button" className="share-files__row" onClick={() => open(e)}>
              {e.dir ? <Folder size={15} aria-hidden className="share-files__icon share-files__icon--dir" /> : <File size={15} aria-hidden className="share-files__icon" />}
              <span className="share-files__name">{e.name}</span>
              {!e.dir && <span className="share-files__size">{size(e.size)}</span>}
              {e.dir && <CaretRight size={12} aria-hidden className="share-files__go" />}
            </button>
          </li>
        ))}
        {answer.more && <li className="share-files__more">More files are not listed here.</li>}
      </ul>
    );
  }

  return (
    <div className="share-files">
      {crumbs}
      {body}
    </div>
  );
}
