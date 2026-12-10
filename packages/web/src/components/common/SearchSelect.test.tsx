import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { SearchSelect } from './SearchSelect';

const OPTS = [
  { value: '', label: 'Default' },
  { value: 'opus', label: 'Opus', hint: 'anthropic/claude-opus-latest' },
  { value: 'sonnet', label: 'Sonnet', hint: 'anthropic/claude-sonnet-latest' },
  { value: 'glm', label: 'GLM', hint: 'z-ai/glm-latest' },
];

function setup(value = '', onChange = vi.fn()) {
  render(<SearchSelect value={value} options={OPTS} onChange={onChange} ariaLabel="Model" />);
  return { onChange, trigger: screen.getByRole('combobox', { name: 'Model' }) };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('SearchSelect', () => {
  it('reads like a select: the trigger shows the current label and is closed by default', () => {
    const { trigger } = setup('sonnet');
    expect(trigger).toHaveTextContent('Sonnet');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('opens on click with a search box and every option, the current one selected', () => {
    const { trigger } = setup('sonnet');
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('textbox', { name: 'Search model' })).toBeInTheDocument();
    const list = screen.getByRole('listbox', { name: 'Model' });
    expect(within(list).getAllByRole('option')).toHaveLength(4);
    expect(within(list).getByRole('option', { name: /Sonnet/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('typing filters by label, value, or hint', () => {
    setup();
    fireEvent.click(screen.getByRole('combobox', { name: 'Model' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search model' }), { target: { value: 'z-ai' } });
    const opts = screen.getAllByRole('option');
    expect(opts).toHaveLength(1);
    expect(opts[0]).toHaveTextContent('GLM');
    fireEvent.change(screen.getByRole('textbox', { name: 'Search model' }), { target: { value: 'zzz' } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('No matches')).toBeInTheDocument();
  });

  it('clicking an option reports its value and closes', () => {
    const { onChange, trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: /Opus/ }));
    expect(onChange).toHaveBeenCalledWith('opus');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('arrow keys move the cursor from the current value and Enter picks', () => {
    const { onChange, trigger } = setup('opus');
    fireEvent.click(trigger);
    const input = screen.getByRole('textbox', { name: 'Search model' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('sonnet');
  });

  it('Escape closes the popover without reaching the document (the modal must stay open)', () => {
    const docEsc = vi.fn();
    document.addEventListener('keydown', docEsc);
    const { trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search model' }), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(docEsc).not.toHaveBeenCalled();
    document.removeEventListener('keydown', docEsc);
  });

  it('an outside pointer press closes it', () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('keeps the options open through list scroll, page scroll, and window resize', () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.scroll(screen.getByRole('listbox'));
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    fireEvent.scroll(window);
    fireEvent.resize(window);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('opens on mobile without raising the keyboard, and lets the user search and select', () => {
    const onChange = vi.fn();
    render(<SearchSelect value="" options={OPTS} onChange={onChange} ariaLabel="Model" size="lg" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Model' }));
    const search = screen.getByRole('textbox', { name: 'Search model' });
    expect(search).not.toHaveFocus();
    fireEvent.pointerDown(search, { pointerType: 'touch' });
    fireEvent.focus(search);
    fireEvent.resize(window);
    fireEvent.scroll(document);
    fireEvent.change(search, { target: { value: 'GLM' } });
    fireEvent.click(screen.getByRole('option', { name: /GLM/ }));
    expect(onChange).toHaveBeenCalledWith('glm');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('keeps the popup within the visible viewport when the keyboard opens and pans', () => {
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, offsetLeft: 0 });
    vi.stubGlobal('visualViewport', viewport);
    vi.stubGlobal('innerHeight', 844);
    const { trigger } = setup();
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ top: 600, bottom: 640, left: 180, right: 360, width: 180, height: 40, x: 180, y: 600, toJSON() {} });
    fireEvent.click(trigger);
    const popup = screen.getByRole('listbox').parentElement!;
    viewport.height = 340;
    viewport.offsetTop = 120;
    act(() => {
      viewport.dispatchEvent(new Event('resize'));
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    const bottomEdge = window.innerHeight - parseFloat(popup.style.bottom);
    expect(bottomEdge).toBeLessThanOrEqual(452);
    expect(bottomEdge - parseFloat(popup.style.maxHeight)).toBeGreaterThanOrEqual(128);
    fireEvent.pointerDown(document.body, { pointerType: 'touch' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('still focuses search when opened with a keyboard on the mobile layout', () => {
    render(<SearchSelect value="" options={OPTS} onChange={() => {}} ariaLabel="Model" size="lg" />);
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Model' }), { key: 'ArrowDown' });
    expect(screen.getByRole('textbox', { name: 'Search model' })).toHaveFocus();
  });

  it('a disabled select never opens', () => {
    render(<SearchSelect value="" options={OPTS} onChange={() => {}} ariaLabel="Model" disabled />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Model' }));
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});

describe('SearchSelect meta', () => {
  const ACC = [
    { value: 'cli', label: 'CLI login', hint: 'this computer' },
    { value: 'w', label: 'Work', hint: 'w@example.com', meta: '5h 41% · wk 59%', metaTone: 'warn' as const },
  ];

  it('a row shows its meta in the colour of its tone', () => {
    render(<SearchSelect value="cli" options={ACC} onChange={() => {}} ariaLabel="Account" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Account' }));
    const m = within(screen.getByRole('option', { name: /Work/ })).getByTestId('option-meta');
    expect(m).toHaveTextContent('5h 41% · wk 59%');
    expect(m.style.color).toBe('var(--color-status-yellow)');
    expect(within(screen.getByRole('option', { name: /CLI login/ })).queryByTestId('option-meta')).toBeNull();
  });

  it('the closed menu shows the meta of the picked option', () => {
    const { rerender } = render(<SearchSelect value="w" options={ACC} onChange={() => {}} ariaLabel="Account" />);
    expect(within(screen.getByRole('combobox', { name: 'Account' })).getByTestId('trigger-meta')).toHaveTextContent('5h 41% · wk 59%');
    rerender(<SearchSelect value="cli" options={ACC} onChange={() => {}} ariaLabel="Account" />);
    expect(screen.queryByTestId('trigger-meta')).toBeNull();
  });

  // Review A9 (4.22.0): a long usage text must not push the account name out of a narrow menu. The
  // name keeps at least 8 characters; the meta shrinks and ends with an ellipsis.
  it('the closed menu: the name keeps 8ch, and the meta shrinks with an ellipsis', () => {
    render(<SearchSelect value="w" options={ACC} onChange={() => {}} ariaLabel="Account" />);
    const box = screen.getByRole('combobox', { name: 'Account' });
    const label = within(box).getByText('Work');
    expect(label.style.minWidth).toBe('8ch');
    const meta = within(box).getByTestId('trigger-meta');
    expect(meta.style.flexShrink).toBe('1');
    expect(meta.style.minWidth).toBe('0');
    expect(meta.style.overflow).toBe('hidden');
    expect(meta.style.textOverflow).toBe('ellipsis');
  });

  // Final review W1 (4.22.0): the closed menu cut "5h 41% · wk 59%" to about 54 px. With a short form,
  // the closed menu shows it whole; the name truncates; the full text is the tooltip and the description.
  // W1 follow-up: the name keeps 6ch so the owner can tell which account it is; past that the short form
  // truncates (its tooltip keeps the full text).
  it('the closed menu: a short form shows whole, the name truncates to 6ch, the full text is the tooltip', () => {
    const opts = [ACC[0], { ...ACC[1], triggerMeta: 'wk 59%' }];
    const { rerender } = render(<SearchSelect value="w" options={opts} onChange={() => {}} ariaLabel="Account" />);
    const box = screen.getByRole('combobox', { name: 'Account' });
    const meta = within(box).getByTestId('trigger-meta');
    expect(meta).toHaveTextContent(/^wk 59%$/);
    expect(meta.style.color).toBe('var(--color-status-yellow)');
    expect(meta.style.flexShrink).toBe('1');
    expect(meta.style.minWidth).toBe('0');
    expect(meta.style.overflow).toBe('hidden');
    expect(meta.style.textOverflow).toBe('ellipsis');
    expect(within(box).getByText('Work').style.minWidth).toBe('6ch');
    expect(box).toHaveAttribute('title', '5h 41% · wk 59%');
    expect(box).toHaveAccessibleDescription('Work, 5h 41% · wk 59%');
    // The open list keeps the full text.
    fireEvent.click(box);
    expect(within(screen.getByRole('option', { name: /Work/ })).getByTestId('option-meta')).toHaveTextContent('5h 41% · wk 59%');
    // No meta: no tooltip, no description.
    rerender(<SearchSelect value="cli" options={opts} onChange={() => {}} ariaLabel="Account" />);
    expect(screen.getByRole('combobox', { name: 'Account' })).not.toHaveAttribute('title');
    expect(screen.getByRole('combobox', { name: 'Account' })).not.toHaveAttribute('aria-describedby');
  });

  it('a row: the name keeps 8ch, and the meta shrinks with an ellipsis', () => {
    render(<SearchSelect value="cli" options={ACC} onChange={() => {}} ariaLabel="Account" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Account' }));
    const row = screen.getByRole('option', { name: /Work/ });
    expect(within(row).getByText('Work').style.minWidth).toBe('8ch');
    const meta = within(row).getByTestId('option-meta');
    expect(meta.style.flexShrink).toBe('1');
    expect(meta.style.minWidth).toBe('0');
    expect(meta.style.overflow).toBe('hidden');
    expect(meta.style.textOverflow).toBe('ellipsis');
  });

  it('the search does not match meta', () => {
    render(<SearchSelect value="cli" options={ACC} onChange={() => {}} ariaLabel="Account" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Account' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search account' }), { target: { value: '59%' } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('No matches')).toBeInTheDocument();
  });
});
