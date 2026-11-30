import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowSquareOut } from '@phosphor-icons/react';
import { api } from '../../api/client';
import { useAnalyticsFetch } from './useAnalyticsFetch';
import { useNavigation } from '../../stores/navigation';
import { useIsMobile } from '../../hooks/useIsMobile';
import { fontVar } from '../../lib/fontSize';
import { Modal } from '../common/Modal';
import { Button } from '../ui/Button';
import { makeSeriesScale } from './chartTheme';
import {
  ChangeNote, FactRow, Kpi, fmtCount, fmtDateTime, fmtMoney, fmtPercent, fmtSeconds, fmtShortDate, fmtWork, harnessName, labelStyle, linkReset, muted, panel, plural,
  tileChange, type AnalyticsHandoff,
} from './parts';
import type {
  AnalyticsRange, ThreadAnalytics as Detail, ThreadMarkOutcome, ThreadRow, ThreadsAnalytics as Payload, ThreadsSort,
} from '../../api/types';

/*
 * The Threads view of the Analytics screen (docs/superpowers/specs/2026-11-28-analytics-redesign-design.md,
 * sections 4 and 5): where the work went. One row for each thread of the range, and the turns of
 * one thread. The daemon sends the two payloads (core analytics/threads.ts, which states the rule
 * behind each figure) and sorts the list; this view draws. The shell (AnalyticsView) owns the filters.
 */

/** The rows of one page, and the most rows that the daemon gives for one request. */
const PAGE = 50;
const MAX_REQUEST = 200;

const SORTS: { id: ThreadsSort; label: string }[] = [
  { id: 'cost', label: 'Cost' },
  { id: 'turns', label: 'Turns' },
  { id: 'workSeconds', label: 'Work time' },
  { id: 'asked', label: 'Asked you' },
  { id: 'waited', label: 'Waited for you' },
  { id: 'lastAt', label: 'Last active' },
];

/**
 * How a turn ended, in the order of the legend. The daemon names the end by the one rule of the
 * screen (core analytics/queries.ts turnEnd), which the block "How turns end" of Usage also reads.
 * A finished turn wears a series colour, not a status colour: only a question and an error are
 * states that the owner must see. A turn that ended in a way that the rule does not know is an outline.
 */
interface Outcome { id: ThreadMarkOutcome; label: string; fill: string }
const OUTCOMES: Outcome[] = [
  { id: 'finished', label: 'finished', fill: 'var(--color-chart-1)' },
  { id: 'asked', label: 'asked you', fill: 'var(--color-status-yellow)' },
  { id: 'error', label: 'error', fill: 'var(--color-status-red)' },
  { id: 'interrupted', label: 'interrupted', fill: 'var(--color-chart-other)' },
  { id: 'other', label: 'other', fill: 'transparent' },
];
const OUTCOME = Object.fromEntries(OUTCOMES.map((o) => [o.id, o])) as Record<ThreadMarkOutcome, Outcome>;
const markStyle = (outcome: Outcome): React.CSSProperties => ({
  background: outcome.fill, borderRadius: 'var(--radius-xs)', boxSizing: 'border-box',
  border: outcome.id === 'other' ? '1px solid var(--color-chart-other)' : undefined,
});

/* ------------------------------------------------------------- formatting */

const costText = (usd: number | null): string => (usd === null ? 'no price' : fmtMoney(usd));
const waitText = (seconds: number | null): string => (seconds === null ? 'none' : fmtSeconds(seconds));
const mono = (size: number): string => `400 ${fontVar(size)} var(--font-mono)`;
/** The tint of the open row, the open card and the detail blocks: one accent, so the three read as one thing. */
const SELECTED = 'color-mix(in srgb, var(--color-accent) 12%, transparent)';
const SELECTED_BORDER = 'color-mix(in srgb, var(--color-accent) 35%, var(--color-border))';

/* --------------------------------------------------------------- the list */

/**
 * The first `count` rows of the list. The daemon gives 200 rows at most for one request, so a
 * longer list takes one more request for each 200 rows. The tiles and the totals are those of
 * the first answer.
 */
async function loadThreads(query: AnalyticsRange & { sort: ThreadsSort }, count: number): Promise<Payload> {
  let asked = Math.min(count, MAX_REQUEST);
  const first = await api.analyticsThreads({ ...query, limit: asked });
  const pages = [first.rows];
  let got = first.rows.length;
  let read = got;
  // A page that came back full can have more rows after it. `read` is the offset of the next page.
  while (got === asked && read < count && read < first.total) {
    asked = Math.min(count - read, MAX_REQUEST);
    const next = await api.analyticsThreads({ ...query, limit: asked, offset: read });
    got = next.rows.length;
    read += got;
    pages.push(next.rows);
  }
  return { ...first, rows: mergePages(pages) };
}

/**
 * The rows of the pages of one list as one list, with each thread ONE time. The pages come from
 * separate requests, and a turn that closes between two of them can move a thread from one page
 * into the next: the thread is then in the two. The row of the later page is the newer answer:
 * it takes the place of the earlier copy, at the place that the later page gives it.
 */
export function mergePages(pages: ThreadRow[][]): ThreadRow[] {
  const rows = new Map<string, ThreadRow>();
  for (const page of pages) {
    for (const row of page) {
      rows.delete(row.terminalId);
      rows.set(row.terminalId, row);
    }
  }
  return [...rows.values()];
}

const TH: React.CSSProperties = {
  font: `500 ${fontVar(10.5)} var(--font-mono)`, letterSpacing: '.6px', textTransform: 'uppercase', color: 'var(--color-text-tertiary)',
  textAlign: 'right', padding: '6px 8px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap',
};
const TD: React.CSSProperties = {
  font: mono(11.5), color: 'var(--color-text-secondary)', textAlign: 'right', padding: 8,
  borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap',
};
const COLUMNS = ['Thread', 'Harness', 'Cost', 'Turns', 'Tools', 'Work', 'Asked you', 'Median wait', 'Last'];

function HarnessDot({ color }: { color: string }) {
  return <span data-harness-dot={color} aria-hidden style={{ display: 'inline-block', width: 7, height: 7, borderRadius: 'var(--radius-pill)', background: color, marginRight: 6 }} />;
}

interface ListProps { rows: ThreadRow[]; selected: string | null; colorOf: (provider: string) => string; onPick: (terminalId: string) => void }

/**
 * The desktop list: a table. A click on a row opens the thread. The control of a row is the name
 * of the thread: a real button in the first cell, so the keyboard reaches it and Enter and Space
 * press it, and `aria-expanded` says if the detail of the thread is open. (A plain table row with
 * `aria-selected` has no such meaning for a screen reader.) A press of the button is a click
 * inside the row: the row takes it, one time.
 */
function ThreadsTable({ rows, selected, colorOf, onPick }: ListProps) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>{COLUMNS.map((name, i) => <th key={name} scope="col" style={{ ...TH, textAlign: i === 0 ? 'left' : 'right' }}>{name}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const open = row.terminalId === selected;
            return (
              <tr
                key={row.terminalId} data-thread={row.terminalId}
                onClick={() => onPick(row.terminalId)}
                style={{ cursor: 'pointer', background: open ? SELECTED : undefined }}
              >
                <td style={{ ...TD, textAlign: 'left', fontFamily: 'inherit', fontSize: fontVar(12.5), color: 'var(--color-text-primary)', whiteSpace: 'normal', minWidth: 140 }}>
                  <button
                    type="button" aria-expanded={open} title={open ? 'Close the turns of this thread' : 'See the turns of this thread'}
                    style={{ ...linkReset, fontSize: 'inherit', color: 'inherit', overflowWrap: 'anywhere' }}
                  >{row.label}</button>
                  <span style={{ display: 'block', fontSize: fontVar(11), color: 'var(--color-text-tertiary)' }}>{row.projectName}</span>
                </td>
                <td style={TD}><HarnessDot color={colorOf(row.provider)} />{harnessName(row.provider)}</td>
                <td style={TD}>{costText(row.costUsd)}</td>
                <td style={TD}>{fmtCount(row.turns)}</td>
                <td style={TD}>{fmtCount(row.toolCalls)}</td>
                <td style={TD}>{fmtWork(row.workSeconds)}</td>
                <td style={TD} title={`${fmtCount(row.asked)} of ${plural(row.turns, 'turn')} ended with a question for you.`}>{`${fmtCount(row.asked)} · ${fmtPercent(row.askedShare)}`}</td>
                <td style={TD}>{waitText(row.medianWaitSeconds)}</td>
                <td style={TD}>{fmtShortDate(row.lastAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The phone list: one card for each thread. A tap opens the thread as a sheet. */
function ThreadCards({ rows, selected, colorOf, onPick }: ListProps) {
  return (
    <div data-testid="threads-cards" style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 8 }}>
      {rows.map((row) => {
        const open = row.terminalId === selected;
        return (
          <button
            key={row.terminalId} type="button" data-thread={row.terminalId} aria-pressed={open} onClick={() => onPick(row.terminalId)}
            style={{
              display: 'block', width: '100%', minWidth: 0, textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', padding: 12,
              background: open ? SELECTED : 'var(--color-pane)', color: 'var(--color-text-primary)',
              border: `1px solid ${open ? SELECTED_BORDER : 'var(--color-border)'}`, borderRadius: 'var(--radius-md)',
            }}
          >
            <span data-line style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
              <span style={{ fontSize: fontVar(13), fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.label}</span>
              <span style={{ font: mono(12), flex: 'none' }}>{costText(row.costUsd)}</span>
            </span>
            <span data-line style={{ display: 'block', ...muted, fontSize: fontVar(11), marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              <HarnessDot color={colorOf(row.provider)} />{`${harnessName(row.provider)} · ${row.projectName} · ${fmtShortDate(row.lastAt)}`}
            </span>
            <span data-line style={{ display: 'flex', gap: 14, marginTop: 8, font: mono(11.5), color: 'var(--color-text-secondary)' }}>
              <span>{plural(row.turns, 'turn')}</span>
              <span>{fmtWork(row.workSeconds)}</span>
              <span>{`asked ${fmtPercent(row.askedShare)}`}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------- one thread */

/** One small mark for each turn, in the order of time. Plain elements that wrap: the block has no fixed width. */
function Marks({ detail }: { detail: Detail }) {
  const counts = new Map<ThreadMarkOutcome, number>();
  for (const mark of detail.marks) counts.set(mark.outcome, (counts.get(mark.outcome) ?? 0) + 1);
  const present = OUTCOMES.filter((o) => o.id !== 'other' || counts.has('other'));
  const label = `${plural(detail.marks.length, 'turn')}: ${present.map((o) => `${fmtCount(counts.get(o.id) ?? 0)} ${o.label}`).join(', ')}.`;
  return (
    <>
      <div data-testid="thread-marks" role="img" aria-label={label} style={{ display: 'flex', flexWrap: 'wrap', gap: 2, marginTop: 10 }}>
        {detail.marks.map((mark, i) => (
          <span
            key={`${mark.startedAt}-${i}`} data-mark={mark.outcome}
            title={`${fmtDateTime(mark.startedAt)} · ${OUTCOME[mark.outcome].label}${mark.seconds === null ? '' : ` · ${fmtSeconds(mark.seconds)}`}`}
            style={{ width: 6, height: 16, ...markStyle(OUTCOME[mark.outcome]) }}
          />
        ))}
      </div>
      <div data-testid="thread-legend" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 10, ...muted, fontSize: fontVar(11) }}>
        {present.map((o) => (
          <span key={o.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span aria-hidden style={{ width: 9, height: 9, ...markStyle(o) }} />{o.label}
          </span>
        ))}
      </div>
    </>
  );
}

/**
 * The detail of one thread: the turn marks, and the facts. `row` is the row of the list, so the
 * name is there before the detail arrives. On a desktop the two blocks stand side by side under
 * the list; in the sheet of a phone they are one column.
 */
function ThreadDetail({ row, detail, error, inSheet, onOpen }: {
  row: ThreadRow; detail: Detail | null; error: string | null;
  /** In the sheet of a phone: one column, and the sheet has the name of the thread as its title. */
  inSheet: boolean;
  onOpen: (thread: ThreadRow) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Under a long list the detail is below the fold: bring it into view when a thread opens, and
  // again when its payload arrives (the blocks are then taller). A refresh does not move the page.
  const arrived = detail !== null;
  useEffect(() => { box.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [row.terminalId, arrived]);
  const block: React.CSSProperties = { ...panel, borderColor: SELECTED_BORDER };
  const thread = detail?.thread ?? row;
  const coverage = detail?.coverage;
  const coveredTurns = coverage ? coverage.reported + coverage.partial + coverage.missing + coverage.unsupported : 0;
  // The thread of a link can have no turn in the range (the daemon then answers with an empty row):
  // there is nothing to draw, and facts of zero say nothing. One line says so.
  const noTurn = detail !== null && detail.thread.turns === 0;
  return (
    <div ref={box} data-testid="thread-detail" style={{ display: 'grid', gridTemplateColumns: inSheet || noTurn ? '1fr' : '2fr 1fr', gap: 12, marginTop: inSheet ? 0 : 12 }}>
      <div style={block}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          {inSheet
            ? <span style={labelStyle}>TURNS</span>
            : <span style={{ fontSize: fontVar(13), fontWeight: 600, color: 'var(--color-text-primary)', minWidth: 0, overflowWrap: 'anywhere' }}>{thread.label}</span>}
          {thread.archived
            ? <span style={{ ...muted, fontSize: fontVar(11.5) }}>This thread is archived or deleted.</span>
            : <Button variant="ghost" size="sm" icon={<ArrowSquareOut size={14} />} onClick={() => onOpen(thread)}>Open the thread</Button>}
        </div>
        {!detail && (error
          ? <div style={{ color: 'var(--color-status-red)', marginTop: 10 }}>Thread unavailable: {error}</div>
          : <div style={{ ...muted, marginTop: 10 }}>Loading the thread…</div>)}
        {noTurn && <div style={{ ...muted, marginTop: 10 }}>This thread has no turn in this range.</div>}
        {detail && !noTurn && (
          <>
            {error && <div style={{ ...muted, color: 'var(--color-status-red)', marginTop: 6 }}>{error}</div>}
            <div data-testid="thread-note" style={{ ...muted, fontSize: fontVar(11), marginTop: 4 }}>
              {`${plural(thread.turns, 'turn')} · ${fmtShortDate(thread.firstAt)} to ${fmtShortDate(thread.lastAt)} · each mark is one turn`}
              {detail.marksTruncated ? ` · the newest ${plural(detail.marks.length, 'turn')}` : ''}
            </div>
            <Marks detail={detail} />
          </>
        )}
      </div>
      {detail && !noTurn && (
        <div style={block}>
          <div style={labelStyle}>THIS THREAD</div>
          <div style={{ marginTop: 8 }}>
            <FactRow label="Cost" value={thread.costUsd === null ? 'no price' : [
              fmtMoney(thread.costUsd),
              // Against ALL the cost of the range (every surface): the share of the cost insight of the Overview.
              ...(detail.rangeShare === null ? [] : [`${fmtPercent(detail.rangeShare)} of all cost in the range`]),
              ...(thread.costEstimatedUsd > 0 ? [`${fmtMoney(thread.costEstimatedUsd)} estimated`] : []),
            ].join(' · ')} />
            <FactRow label="Agent work" value={fmtWork(thread.workSeconds)} />
            <FactRow label="Tool calls" value={fmtCount(thread.toolCalls)} />
            <FactRow label="Asked you" value={`${plural(thread.asked, 'time')} · ${fmtPercent(thread.askedShare)}`} />
            <FactRow label="Median wait for you" value={waitText(thread.medianWaitSeconds)} />
            <FactRow label="Models" value={detail.models.length > 0 ? detail.models.join(' · ') : 'none'} />
            <FactRow label="Coverage" value={coverage && coveredTurns > 0 ? `${fmtPercent(coverage.reported / coveredTurns)} measured` : '—'} />
          </div>
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- the view */

export function ThreadsAnalytics({ from, to, days, projectId, provider, filtered, handoff }: {
  from?: string; projectId: string; provider: string; filtered: boolean;
  /**
   * The end of the range. Absent: the range ends now. The shell gives it for ONE local day (a day
   * of the Usage chart): `from` and `to` are then the two local midnights of that day, and the
   * daemon compares with the period of the same length before `from`, which is the day before.
   */
  to?: string;
  /** The days of the range, for the words of the compare period. null: all time. */
  days?: number | null;
  /** The link that opened this view (parts.tsx): the order of the list, and the thread whose detail opens. */
  handoff?: AnalyticsHandoff | null;
}) {
  const isMobile = useIsMobile();
  const [sort, setSort] = useState<ThreadsSort>(handoff?.threadSort ?? 'cost');
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trackingStartedAt, setTrackingStartedAt] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(handoff?.openThreadId ?? null);
  const [detail, setDetail] = useState<Detail | null>(null);
  /** The error of the read of one thread, with the thread that it is about. */
  const [detailError, setDetailError] = useState<{ terminalId: string; message: string } | null>(null);

  const range = useMemo(
    (): AnalyticsRange => ({ ...(from ? { from } : {}), ...(to ? { to } : {}), ...(projectId ? { projectId } : {}), ...(provider ? { provider } : {}) }),
    [from, to, projectId, provider],
  );
  // The rows to show. "Show more" adds a page; a new filter or a new order starts at the first page.
  const keyOf = (order: ThreadsSort): string => `${from ?? ''}|${to ?? ''}|${projectId}|${provider}|${order}`;
  const listKey = keyOf(sort);

  /*
   * The thread that a link opened, with the list that the link opened it in. Its row can be past
   * the page of the list (the longest run is not the most expensive thread), so the detail gives
   * its row, and a refresh of that list does not close it. A pick of the reader, or a new filter
   * or order, ends this: the open thread then follows the rule of each other thread.
   */
  const [linked, setLinked] = useState<{ id: string; listKey: string } | null>(
    () => (handoff?.openThreadId ? { id: handoff.openThreadId, listKey } : null),
  );
  const linkedHere = linked !== null && linked.listKey === listKey ? linked.id : null;
  const keep = useRef(linkedHere);
  keep.current = linkedHere;
  // A new link while the view is open. The link that opened the view is in the first state.
  const applied = useRef(handoff?.id ?? null);
  useEffect(() => {
    if (!handoff || handoff.id === applied.current) return;
    applied.current = handoff.id;
    const nextSort = handoff.threadSort ?? sort;
    if (handoff.threadSort) setSort(handoff.threadSort);
    if (handoff.openThreadId) {
      setSelected(handoff.openThreadId);
      setLinked({ id: handoff.openThreadId, listKey: keyOf(nextSort) });
    }
    // Only a new link runs this: the filters and the order are read as they are at that time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoff]);
  const [more, setMore] = useState({ key: listKey, count: PAGE });
  const count = more.key === listKey ? more.count : PAGE;
  /** The number of rows that the list on screen was asked for: under `count` while the next page loads. */
  const [loaded, setLoaded] = useState({ key: '', count: 0 });

  // When recording began: only the empty state reads it, so it never holds the view back.
  useEffect(() => {
    let cancelled = false;
    api.analyticsTracking()
      .then((tracking) => { if (!cancelled) setTrackingStartedAt(tracking.trackingStartedAt); })
      .catch(() => { /* the empty state then gives no date */ });
    return () => { cancelled = true; };
  }, []);

  // The list. The last payload stays on screen until the next one arrives. The daemon reports
  // each closed turn through the single events socket, so an open page follows the work, with no
  // timer and no polling; useAnalyticsFetch holds the rule (a request that is in flight is not
  // asked for again, and the answer for older filters is ignored).
  useAnalyticsFetch(
    `${listKey}|${count}`,
    () => loadThreads({ ...range, sort }, count),
    (payload) => {
      setData(payload);
      setLoaded({ key: listKey, count });
      setError(null);
      // A thread that is no longer in the list has no row to stand under: its detail closes.
      // The thread of a link stays (see `linked`).
      setSelected((current) => (current !== null && current !== keep.current && !payload.rows.some((row) => row.terminalId === current) ? null : current));
    },
    (e) => setError(e instanceof Error ? e.message : String(e)),
  );

  // The open thread, with the same filters. Its last payload stays on screen during a refresh.
  useEffect(() => {
    if (selected === null) { setDetail(null); setDetailError(null); }
  }, [selected]);
  useAnalyticsFetch(
    selected === null ? null : `${selected}|${from ?? ''}|${to ?? ''}|${projectId}|${provider}`,
    () => api.analyticsThread(selected!, range),
    (payload) => { setDetail(payload); setDetailError(null); },
    (e) => { if (selected !== null) setDetailError({ terminalId: selected, message: e instanceof Error ? e.message : String(e) }); },
  );

  const colorOf = useMemo(() => makeSeriesScale(data?.providers ?? []), [data?.providers]);

  if (error && !data) {
    return <div style={{ padding: '12px 0', color: 'var(--color-status-red)' }}>Analytics unavailable: {error}</div>;
  }
  if (!data) {
    return <div style={{ ...muted, padding: '12px 0' }}>Loading analytics…</div>;
  }

  const failed = error && <div style={{ ...muted, color: 'var(--color-status-red)', marginBottom: 12 }}>{error}</div>;

  // "Waiting for you now" is a number about NOW, not about the range (core analytics/threads.ts states the rule): a range
  // with no thread shows it also. The view has no control that answers a thread.
  const waitingNow = data.tiles.waitingNow;
  const waitingTile = (
    <Kpi label="WAITING FOR YOU NOW" value={fmtCount(waitingNow.count)}
      caption={waitingNow.longestSeconds === null ? undefined : `longest: ${fmtSeconds(waitingNow.longestSeconds)}`}
      title="Threads that wait for your answer at this moment. This figure is about now, not about the range. It follows the project and provider filters." />
  );
  const tileColumns = isMobile ? 'repeat(2, 1fr)' : 'repeat(4, 1fr)';

  if (data.total === 0) {
    const started = trackingStartedAt
      ? ` — analytics started ${new Date(trackingStartedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`
      : '';
    return (
      <>
        {failed}
        <div data-testid="threads-tiles" style={{ display: 'grid', gridTemplateColumns: tileColumns, gap: 12, marginBottom: 12 }}>{waitingTile}</div>
        <div style={{ ...panel, padding: 24 }}>
          <div style={{ fontSize: fontVar(15), color: 'var(--color-text-primary)' }}>
            {filtered ? `No turns match these filters${started}.` : `No turns recorded yet${started}.`}
          </div>
          <div style={{ ...muted, marginTop: 8, maxWidth: 620 }}>
            Dispatch records one row per turn as you work, from that moment on. Earlier work is not recorded.
          </div>
        </div>
      </>
    );
  }

  const { tiles } = data;
  const activeCaption = tileChange(tiles.active.value, tiles.active.previous, days, true);

  const pick = (terminalId: string) => { setLinked(null); setSelected((current) => (current === terminalId ? null : terminalId)); };
  const close = () => { setLinked(null); setSelected(null); };
  const openThread = (thread: ThreadRow) => {
    if (isMobile) close(); // the sheet must not stay over the thread
    useNavigation.getState().navigate({ view: 'workspace', projectId: thread.projectId, threadId: thread.terminalId });
  };

  // The detail of the thread that was open before is not the detail of this one.
  const shownDetail = detail && detail.thread.terminalId === selected ? detail : null;
  const shownError = detailError && detailError.terminalId === selected ? detailError.message : null;
  // The row of the open thread: from the list, or from its detail for the thread of a link that the page of the list does not hold.
  const selectedRow = selected === null ? undefined
    : data.rows.find((row) => row.terminalId === selected) ?? (selected === linkedHere ? shownDetail?.thread : undefined);
  // The thread of a link has no turn in this range (or the read failed): there is no row and no detail to show.
  const missing = selected !== null && !selectedRow && selected === linkedHere ? shownError : null;
  const loadingMore = loaded.key === listKey && loaded.count < count;
  // The cost of the top threads against ALL the cost of the range (every surface). With each thread in the top and
  // no cost on another surface, the share is 100%: it says nothing, and it is left out.
  const topShare = data.topShare && (data.total > data.topShare.threads || fmtPercent(data.topShare.share) !== '100%') ? data.topShare : null;

  return (
    <>
      {failed}

      {/* 1. Four tiles. "Waiting for you now" is a number: the view has no control that answers a thread. */}
      <div data-testid="threads-tiles" style={{ display: 'grid', gridTemplateColumns: tileColumns, gap: 12 }}>
        <Kpi label="THREADS ACTIVE" value={fmtCount(tiles.active.value)} caption={activeCaption}
          title="Threads with a turn in this range." />
        <Kpi label="NEW THREADS" value={fmtCount(tiles.started)} caption={`${fmtCount(tiles.continued)} continued`}
          title="Threads whose first turn is in this range. A continued thread started before the range." />
        {/* The exact median can be one half (an even number of threads): `plural` shows a whole number of turns. */}
        <Kpi label="MEDIAN THREAD" value={tiles.median ? plural(tiles.median.turns, 'turn') : '—'}
          caption={tiles.median ? `${fmtWork(tiles.median.workSeconds)} of agent work` : undefined}
          title="One half of the threads of this range has more turns, and one half has fewer." />
        {waitingTile}
      </div>
      {tiles.active.previous !== null && <ChangeNote days={days} testId="threads-change-note" />}

      {/* 2. The list. A chip sorts on the daemon. */}
      <div style={{ ...panel, marginTop: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={labelStyle}>THREADS</div>
          <div role="group" aria-label="Sort the threads" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {SORTS.map((option) => {
              const on = option.id === sort;
              return (
                <button
                  key={option.id} type="button" aria-pressed={on} onClick={() => setSort(option.id)}
                  style={{
                    fontFamily: 'inherit', fontSize: fontVar(11.5), padding: '3px 10px', cursor: 'pointer', whiteSpace: 'nowrap', borderRadius: 'var(--radius-pill)',
                    border: `1px solid ${on ? 'var(--color-hover)' : 'var(--color-border)'}`,
                    background: on ? 'var(--color-hover)' : 'transparent',
                    color: on ? 'var(--color-text-primary)' : 'var(--color-text-secondary)', fontWeight: on ? 600 : 400,
                  }}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
        <div style={{ marginTop: 12 }}>
          {isMobile
            ? <ThreadCards rows={data.rows} selected={selected} colorOf={colorOf} onPick={pick} />
            : <ThreadsTable rows={data.rows} selected={selected} colorOf={colorOf} onPick={pick} />}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
          <div data-testid="threads-summary" style={{ ...muted, fontSize: fontVar(11.5) }}>
            {`${plural(data.total, 'thread')} in this range.`}
            {topShare ? ` The top ${topShare.threads === 1 ? 'thread' : `${fmtCount(topShare.threads)} threads`} used ${fmtPercent(topShare.share)} of all cost.` : ''}
          </div>
          {data.total > data.rows.length && (
            <Button variant="ghost" size="sm" loading={loadingMore} onClick={() => setMore({ key: listKey, count: count + PAGE })}>Show more</Button>
          )}
        </div>
      </div>

      {missing && (
        <div data-testid="thread-missing" style={{ ...panel, marginTop: 12, color: 'var(--color-status-red)' }}>Thread unavailable: {missing}</div>
      )}

      {/* 3. One thread: under the list on a desktop, a sheet from the bottom on a phone. */}
      {selectedRow && !isMobile && (
        <ThreadDetail row={selectedRow} detail={shownDetail} error={shownError} inSheet={false} onOpen={openThread} />
      )}
      {isMobile && (
        <Modal open={Boolean(selectedRow)} onClose={close} title={selectedRow?.label} sheet>
          {selectedRow && <ThreadDetail row={selectedRow} detail={shownDetail} error={shownError} inSheet onOpen={openThread} />}
        </Modal>
      )}
    </>
  );
}
