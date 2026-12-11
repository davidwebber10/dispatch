import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { FilterBar, type FilterFacet } from './FilterBar';
import { Modal } from './Modal';

const PROJECTS = [{ value: 'a', label: 'Alpha', count: 3 }, { value: 'b', label: 'Beta', count: 1 }];
const MANY = Array.from({ length: 12 }, (_, i) => ({ value: `t${i}`, label: `Thread ${i}` }));

function Harness({ variant = 'popover' as 'popover' | 'sheet', onClear }: { variant?: 'popover' | 'sheet'; onClear?: () => void }) {
  const [q, setQ] = useState('');
  const [project, setProject] = useState<string | null>(null);
  const [thread, setThread] = useState<string | null>(null);
  const facets: FilterFacet[] = [
    { id: 'project', title: 'Project', allLabel: 'All projects', value: project, options: PROJECTS, onChange: setProject },
    { id: 'thread', title: 'Thread', allLabel: 'All threads', value: thread, options: MANY, onChange: setThread },
  ];
  return <FilterBar variant={variant} query={q} onQueryChange={setQ} placeholder="Search things" facets={facets} onClear={onClear} />;
}

describe('FilterBar', () => {
  it('is one row: the search, then the Filters button to its right; no pills while nothing is on', () => {
    render(<Harness />);
    const search = screen.getByRole('searchbox', { name: 'Search things' });
    const button = screen.getByRole('button', { name: 'Filters' });
    expect(search.closest('[data-filterbar-row]')).toBe(button.closest('[data-filterbar-row]'));
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('applied-filters')).toBeNull();
    fireEvent.change(search, { target: { value: 'hi' } });
    expect(search).toHaveValue('hi');
  });

  it('opens a panel with one section per facet; each lists All plus its options with counts', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    const group = within(panel).getByRole('group', { name: 'Project filter' });
    const rows = within(group).getAllByRole('button');
    expect(rows.map((b) => b.getAttribute('aria-label'))).toEqual(['All projects', 'Alpha', 'Beta']);
    expect(rows[0]).toHaveAttribute('aria-pressed', 'true');
    expect(rows[1].textContent).toContain('3');
    expect(within(panel).getByRole('button', { name: 'Thread: All threads' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('a pick is single-select, counts on the button, and shows as a removable pill once the panel closes', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Project: Beta' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filters, 1 on' }));
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    const pills = screen.getByTestId('applied-filters');
    expect(pills).toHaveTextContent('Project');
    expect(pills).toHaveTextContent('Beta');
    fireEvent.click(within(pills).getByRole('button', { name: 'Remove Project filter' }));
    expect(screen.queryByTestId('applied-filters')).toBeNull();
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
  });

  it('a facet with many options has its own search box', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.queryByRole('searchbox', { name: 'Search project' })).toBeNull();
    const box = screen.getByRole('searchbox', { name: 'Search thread' });
    fireEvent.change(box, { target: { value: 'thread 1' } });
    const labels = within(screen.getByRole('group', { name: 'Thread filter' })).getAllByRole('button').map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual(['All threads', 'Thread 1', 'Thread 10', 'Thread 11']);
  });

  it('Clear resets every facet (the pills row and the panel footer), and calls onClear', () => {
    const onClear = vi.fn();
    render(<Harness onClear={onClear} />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Thread 3' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Filters' })).getByRole('button', { name: 'Clear' }));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'All projects' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(within(screen.getByTestId('applied-filters')).getByRole('button', { name: 'Clear' }));
    expect(screen.queryByTestId('applied-filters')).toBeNull();
  });

  it('Escape closes the popover', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Filters' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
  });

  it('the popover leaves the bar for document.body, so a blurred wrapper cannot trap it under the list', () => {
    // The desktop wrappers (Threads, Automations) blur their backdrop. backdrop-filter makes a stacking
    // context and a containing block for fixed boxes, so a popover inside it lost to the list's
    // positioned row markers (the unread dots painted on top of it) and its backdrop covered only the bar.
    const { container } = render(<div style={{ backdropFilter: 'blur(10px)' }}><Harness /></div>);
    const row = container.querySelector<HTMLElement>('[data-filterbar-row]')!;
    row.getBoundingClientRect = () => ({ left: 40, right: 340, top: 20, bottom: 52, width: 300, height: 32, x: 40, y: 20, toJSON: () => ({}) });
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    expect(container.contains(panel)).toBe(false);
    expect(panel.parentElement).toBe(document.body);
    // Fixed, under the row and flush with its right edge, as before: 6 px below the 32 px row.
    expect(panel.style.position).toBe('fixed');
    expect(panel.style.top).toBe('58px');
    expect(panel.style.left).toBe('40px'); // 340 - 300
    expect(panel.style.width).toBe('300px');
    // The backdrop covers the whole window, so a press on the list closes the popover.
    const backdrop = screen.getByTestId('filters-backdrop');
    expect(backdrop.parentElement).toBe(document.body);
    fireEvent.click(backdrop);
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
  });

  it('the popover is never wider than a narrow row', () => {
    const { container } = render(<Harness />);
    const row = container.querySelector<HTMLElement>('[data-filterbar-row]')!;
    row.getBoundingClientRect = () => ({ left: 0, right: 220, top: 0, bottom: 32, width: 220, height: 32, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    expect(panel.style.width).toBe('220px');
    expect(panel.style.left).toBe('0px');
  });

  it('the popover is on the dropdown layer, above a Modal that holds the bar (a plugin page in a sheet)', () => {
    render(<Modal open onClose={() => {}} title="Inbox"><Harness /></Modal>);
    const backdrop = screen.getByRole('dialog', { name: 'Inbox' }).parentElement!;
    expect(backdrop.style.zIndex).toBe('var(--z-overlay)'); // 100
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.getByRole('dialog', { name: 'Filters' }).style.zIndex).toBe('var(--z-dropdown)'); // 300
    expect(screen.getByTestId('filters-backdrop').style.zIndex).toBe('var(--z-dropdown)');
  });

  it('inside a Modal, the panel owns Tab and Escape: the Modal does not pull focus back or close', () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose} title="Inbox"><Harness /></Modal>);
    const button = screen.getByRole('button', { name: 'Filters' });
    fireEvent.click(button);
    const facet = screen.getByRole('button', { name: 'Alpha' });
    facet.focus();
    // The Modal's Tab trap would move focus to its first control (outside the panel), which closes it.
    fireEvent.keyDown(facet, { key: 'Tab' });
    expect(document.activeElement).toBe(facet);
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
    // From the last control (Done), Tab goes back to the first; Shift+Tab from the first goes to Done.
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    const done = within(panel).getByRole('button', { name: 'Done' });
    const first = within(panel).getAllByRole('button')[0];
    done.focus();
    fireEvent.keyDown(done, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(done);
    fireEvent.keyDown(done, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it('focus that lands outside the popover closes it, so a dialog opened from the row is never under it', () => {
    render(<><Harness /><button type="button">New thread</button></>);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    screen.getByRole('button', { name: 'Alpha' }).focus(); // inside: stays open
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: 'New thread' }).focus());
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
  });

  it('a press on the backdrop keeps focus, so closing returns it to Filters', () => {
    render(<Harness />);
    const button = screen.getByRole('button', { name: 'Filters' });
    fireEvent.click(button);
    screen.getByRole('button', { name: 'Alpha' }).focus();
    const backdrop = screen.getByTestId('filters-backdrop');
    expect(fireEvent.mouseDown(backdrop)).toBe(false); // default prevented: focus does not move to the body
    fireEvent.click(backdrop);
    expect(document.activeElement).toBe(button);
  });

  it('focus moves into the popover when it opens and back to Filters when Escape or Done closes it', () => {
    render(<Harness />);
    const button = screen.getByRole('button', { name: 'Filters' });
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Filters' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    screen.getByRole('button', { name: 'Alpha' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(document.activeElement).toBe(button);
  });

  it('the sheet variant holds the same sections', () => {
    render(<Harness variant="sheet" />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.getByRole('group', { name: 'Project filter' })).toBeInTheDocument();
    expect(screen.getByTestId('filters-panel')).toBeInTheDocument();
  });

  it('a segmented facet is a radio row with an All choice at the end', () => {
    const onChange = vi.fn();
    render(<FilterBar variant="popover" facets={[{ id: 's', title: 'Started by', display: 'segmented', value: null, allLabel: 'All', allCount: 5, onChange,
      options: [{ value: 'mine', label: 'Mine', count: 2 }, { value: 'agents', label: 'Agents', count: 3 }] }]} />);
    expect(screen.queryByRole('searchbox')).toBeNull(); // no search without onQueryChange
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const radios = within(screen.getByRole('radiogroup', { name: 'Started by' })).getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['Mine 2', 'Agents 3', 'All 5']);
    expect(radios[2]).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(radios[0]);
    expect(onChange).toHaveBeenCalledWith('mine');
  });

  it('`iconOnly` shows the icon alone in a square of the row height, keeps the name, and leaves the search as it was', () => {
    const facet = (value: string | null): FilterFacet[] => [{ id: 'project', title: 'Project', allLabel: 'All projects', value, options: PROJECTS, onChange: () => {} }];
    const { rerender } = render(<FilterBar variant="popover" size="md" iconOnly query="" onQueryChange={() => {}} facets={facet(null)} />);
    const button = screen.getByRole('button', { name: 'Filters' });
    expect(button.textContent).toBe('');
    expect(button).toHaveAttribute('title', 'Filters');
    expect(button.style.width).toBe('32px');
    expect(button.style.height).toBe('32px');
    expect(screen.getByRole('searchbox').style.height).toBe('32px');
    // With a filter on, the count shows beside the icon and the button grows to hold it.
    rerender(<FilterBar variant="popover" size="md" iconOnly query="" onQueryChange={() => {}} facets={facet('a')} />);
    const on = screen.getByRole('button', { name: 'Filters, 1 on' });
    expect(on.textContent).toBe('1');
    expect(on.style.width).toBe('');
    expect(on.style.minWidth).toBe('32px');
  });

  it('without `iconOnly` the button keeps the word', () => {
    render(<Harness />);
    expect(screen.getByRole('button', { name: 'Filters' }).textContent).toBe('Filters');
  });

  it('`leading` takes the search\'s place in the row', () => {
    render(<FilterBar variant="popover" leading={<span>Tabs here</span>} facets={[]} />);
    expect(screen.getByText('Tabs here').closest('[data-filterbar-row]')).toBe(screen.getByRole('button', { name: 'Filters' }).closest('[data-filterbar-row]'));
  });
});

describe('<FilterBar> multi-select facet (2026-11-28)', () => {
  it('presses each picked value, names them in the header and the pill, and All / Clear empty the set', () => {
    const onChange = vi.fn();
    const facet = { id: 'project', title: 'Project', allLabel: 'All projects', value: null, values: ['a', 'b'], onChange,
      options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }, { value: 'c', label: 'Gamma' }] };
    const { rerender } = render(<FilterBar variant="popover" facets={[facet]} />);
    expect(screen.getByTestId('applied-filters')).toHaveTextContent('Alpha, Beta');
    fireEvent.click(screen.getByRole('button', { name: /^Filters, 1 on/ }));
    expect(screen.getByRole('button', { name: 'Project: Alpha, Beta' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Gamma' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'All projects' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Gamma' }));
    expect(onChange).toHaveBeenLastCalledWith('c');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
    rerender(<FilterBar variant="popover" facets={[{ ...facet, values: [] }]} />);
    expect(screen.getByRole('button', { name: 'All projects' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
  });
});

describe('<FilterBar> inputLeading (the Memory tab, 2026-12-10)', () => {
  it('renders the control inside the search field, at its left end, with no magnifier glass', () => {
    render(<FilterBar variant="popover" facets={[]} query="" onQueryChange={() => {}} placeholder="Search memory"
      inputLeading={<span data-testid="mode">Search|Ask</span>} />);
    const input = screen.getByRole('searchbox', { name: 'Search memory' });
    const field = screen.getByTestId('filterbar-field');
    expect(field).toContainElement(screen.getByTestId('mode'));
    expect(field).toContainElement(input);
    expect(field.firstElementChild).toBe(screen.getByTestId('mode'));
    expect(field.querySelector('svg')).toBeNull();
  });

  it('`inputAccent` gives the field the accent border', () => {
    const { rerender } = render(<FilterBar variant="popover" facets={[]} query="" onQueryChange={() => {}} inputLeading={<span />} />);
    expect(screen.getByTestId('filterbar-field').style.border).toContain('var(--color-border-strong)');
    rerender(<FilterBar variant="popover" facets={[]} query="" onQueryChange={() => {}} inputLeading={<span />} inputAccent />);
    expect(screen.getByTestId('filterbar-field').style.border).toContain('var(--color-accent)');
  });

  it('without it the field is as before: no wrapper, the magnifier glass', () => {
    render(<FilterBar variant="popover" facets={[]} query="" onQueryChange={() => {}} />);
    expect(screen.queryByTestId('filterbar-field')).toBeNull();
    expect(screen.getByRole('searchbox').parentElement?.querySelector('svg')).not.toBeNull();
  });
});
