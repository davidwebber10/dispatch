import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SkillsSection } from './SkillsSection';
import { api } from '../../api/client';
import { useProjects } from '../../stores/projects';
import type { SkillRow, Marketplace, CatalogEntry } from '../../api/types';
import { useUI } from '../../stores/ui';
import { pickOption } from '../../test/select';

let skills: SkillRow[];
let markets: Marketplace[];
let catalog: CatalogEntry[];
const market = (slug: string, name: string): Marketplace => ({ slug, name, url: `https://example.test/${slug}.git`, trusted: false, error: null } as unknown as Marketplace);
const entry = (id: string, extra: Partial<CatalogEntry> = {}): CatalogEntry => ({ marketplace: 'acme', kind: 'skill', id, name: `Market ${id}`, version: '2.0.0', description: `${id} from the market`, changelog: null, ...extra });
const skill = (id: string, extra: Partial<SkillRow> = {}): SkillRow => ({ id, name: `Skill ${id}`, version: '1.0.0', description: `${id} helps`, harnesses: null, folder: `/s/${id}`, install: null, enabled: true, enabledHere: true, text: `# ${id}\n\nDo ${id}.`, ...extra });

beforeEach(() => {
  skills = [skill('review'), skill('tidy', { install: { marketplace: 'u', version: '1.0.0', commit: 'c', installedAt: 't' } })];
  useProjects.setState({ sessions: [{ id: 's1', name: 'Alpha' }, { id: 's2', name: 'Beta' }] as any });
  vi.spyOn(api, 'listSkills').mockImplementation(async (project) => ({ skills: skills.map((s) => ({ ...s, enabledHere: s.enabled && !(project === 's2' && s.id === 'review') })) }));
  vi.spyOn(api, 'enableSkill').mockImplementation(async (id, project) => { const s = skills.find((x) => x.id === id)!; if (!project) s.enabled = true; return s; });
  vi.spyOn(api, 'disableSkill').mockImplementation(async (id, project) => { const s = skills.find((x) => x.id === id)!; if (!project) s.enabled = false; return s; });
  vi.spyOn(api, 'removeSkill').mockImplementation(async (id) => { skills = skills.filter((x) => x.id !== id); });
  markets = [];
  catalog = [];
  vi.spyOn(api, 'listMarketplaces').mockImplementation(async () => ({ marketplaces: markets }));
  vi.spyOn(api, 'pluginCatalog').mockImplementation(async () => ({ entries: catalog }));
  vi.spyOn(api, 'installSkill').mockImplementation(async (marketplace, id) => {
    const e = catalog.find((x) => x.marketplace === marketplace && x.id === id)!;
    e.installed = { version: e.version };
    const s = skill(id, { name: e.name, install: { marketplace: 'u', version: e.version, commit: 'c', installedAt: 't' } });
    skills = [...skills, s];
    return s;
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const openRow = (id: string) => fireEvent.click(within(screen.getByTestId(`skill-row-${id}`)).getByRole('button', { name: new RegExp(`Skill ${id}`) }));

describe('Settings → Skills (plugins slice 6; list rows 2026-11-07)', () => {
  it('lists skills as one group of rows: a switch and the one-line description; the switch calls the API', async () => {
    render(<SkillsSection />);
    const review = await screen.findByTestId('skill-row-review');
    expect(review).toHaveTextContent('Skill review');
    expect(review).toHaveTextContent('review helps');
    // No per-card label or buttons: the row holds the switch, the rest is on the skill's page.
    expect(within(review).queryByText('Enabled everywhere')).toBeNull();
    expect(within(review).queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(within(screen.getByRole('group', { name: 'Skills' })).getAllByTestId(/^skill-row-/)).toHaveLength(2);
    fireEvent.click(within(review).getByRole('switch', { name: 'Enabled everywhere' }));
    await waitFor(() => expect(api.disableSkill).toHaveBeenCalledWith('review'));
  });

  it('the project filter is a row at the top; with a project picked the row switch is that project\'s', async () => {
    render(<SkillsSection />);
    await screen.findByTestId('skill-row-review');
    pickOption('Project', 'Beta');
    await waitFor(() => expect(api.listSkills).toHaveBeenCalledWith('s2'));
    await waitFor(() => expect(within(screen.getByTestId('skill-row-review')).getByRole('switch', { name: 'Enabled for Beta' })).toHaveAttribute('aria-checked', 'false'));
    fireEvent.click(within(screen.getByTestId('skill-row-review')).getByRole('switch', { name: 'Enabled for Beta' }));
    await waitFor(() => expect(api.enableSkill).toHaveBeenCalledWith('review', 's2'));
  });

  it('a skill\'s page shows its source, its text and both switches, and removes it after a confirm', async () => {
    render(<SkillsSection />);
    await screen.findByTestId('skill-row-tidy');
    openRow('review');
    let page = screen.getByTestId('skill-page-review');
    expect(within(page).getByTestId('subpage-header')).toHaveTextContent('v1.0.0 · Local');
    expect(within(page).getByTestId('skill-text')).toHaveTextContent('Do review.');
    fireEvent.click(screen.getByRole('button', { name: 'Back to skills' }));
    openRow('tidy');
    page = screen.getByTestId('skill-page-tidy');
    expect(within(page).getByTestId('subpage-header')).toHaveTextContent('Installed');
    expect(within(page).getByRole('switch', { name: 'Enabled everywhere' })).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('button', { name: 'Remove skill' }));
    expect(api.removeSkill).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove skill' }));
    await waitFor(() => expect(api.removeSkill).toHaveBeenCalledWith('tidy'));
    await waitFor(() => expect(screen.queryByTestId('skill-page-tidy')).toBeNull());
    expect(screen.queryByTestId('skill-row-tidy')).toBeNull();
    expect(screen.getByTestId('skill-row-review')).toBeInTheDocument();
  });

  it('with a project picked, the page has the project\'s switch too', async () => {
    render(<SkillsSection />);
    await screen.findByTestId('skill-row-review');
    pickOption('Project', 'Alpha');
    await waitFor(() => expect(api.listSkills).toHaveBeenCalledWith('s1'));
    openRow('review');
    const page = screen.getByTestId('skill-page-review');
    expect(within(page).getByRole('switch', { name: 'Enabled everywhere' })).toBeInTheDocument();
    fireEvent.click(within(page).getByRole('switch', { name: 'Enabled for Alpha' }));
    await waitFor(() => expect(api.disableSkill).toHaveBeenCalledWith('review', 's1'));
  });

  it('with no skills, says what to do instead of an empty card', async () => {
    skills = [];
    render(<SkillsSection />);
    await waitFor(() => expect(screen.getAllByTestId('empty-state')[0]).toHaveTextContent(/No skills yet/));
  });

  it('the intro says threads read a skill on demand, not that every thread gets its text', async () => {
    render(<SkillsSection />);
    await screen.findByTestId('skill-row-review');
    expect(document.body.textContent).toContain('the text is read on demand');
    expect(document.body.textContent).not.toContain('short texts every thread gets');
  });
});

describe('Settings → Skills: from marketplaces (2026-12-02)', () => {
  it('lists every catalog skill that is not installed (name, description, marketplace, version), and not the plugins or installed ones', async () => {
    markets = [market('acme', 'Acme skills'), market('beta', 'Beta')];
    catalog = [
      entry('lint'),
      entry('draft', { marketplace: 'beta', version: '0.3.0', description: null }),
      entry('tidy', { installed: { version: '1.0.0' } }),
      entry('review'), // a local skill holds this id: installing it would clash
      entry('hello', { kind: 'plugin' }),
    ];
    render(<SkillsSection />);
    const group = await screen.findByRole('group', { name: 'From marketplaces' });
    expect(within(group).getAllByTestId(/^market-skill-/).map((r) => r.dataset.testid)).toEqual(['market-skill-lint', 'market-skill-draft']);
    expect(screen.getByTestId('market-skill-lint')).toHaveTextContent('Market lint');
    expect(screen.getByTestId('market-skill-lint')).toHaveTextContent('Acme skills · v2.0.0 · lint from the market');
    expect(screen.getByTestId('market-skill-draft')).toHaveTextContent('Beta · v0.3.0');
  });

  it('Install calls the same install as Plugins → Browse, then both lists refresh: the skill moves to the installed group', async () => {
    markets = [market('acme', 'Acme skills')];
    catalog = [entry('lint')];
    render(<SkillsSection />);
    const row = await screen.findByTestId('market-skill-lint');
    fireEvent.click(within(row).getByRole('button', { name: 'Install Market lint' }));
    await waitFor(() => expect(api.installSkill).toHaveBeenCalledWith('acme', 'lint'));
    await screen.findByTestId('skill-row-lint');
    expect(screen.queryByTestId('market-skill-lint')).toBeNull();
    expect(screen.queryByRole('group', { name: 'From marketplaces' })).toBeNull();
    expect(screen.getAllByTestId('empty-state').map((e) => e.textContent)).toContain('Every skill from your marketplaces is installed.');
  });

  it('an install error is shown and the row stays', async () => {
    markets = [market('acme', 'Acme skills')];
    catalog = [entry('lint')];
    vi.mocked(api.installSkill).mockRejectedValueOnce(new Error('"lint" is already installed'));
    render(<SkillsSection />);
    fireEvent.click(within(await screen.findByTestId('market-skill-lint')).getByRole('button', { name: 'Install Market lint' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already installed');
    expect(screen.getByTestId('market-skill-lint')).toBeInTheDocument();
  });

  it('with no marketplace, points to Plugins → Marketplaces and opens the Plugins page', async () => {
    const requestSettings = vi.fn();
    const orig = useUI.getState().requestSettings;
    useUI.setState({ requestSettings });
    try {
      render(<SkillsSection />);
      await waitFor(() => expect(screen.getAllByTestId('empty-state').some((e) => /Plugins → Marketplaces/.test(e.textContent ?? ''))).toBe(true));
      fireEvent.click(screen.getByRole('button', { name: 'Open Plugins' }));
      expect(requestSettings).toHaveBeenCalledWith('plugins');
    } finally { useUI.setState({ requestSettings: orig }); }
  });
});

describe('Settings → Skills on a phone (2026-11-07)', () => {
  const wide = window.innerWidth;
  afterEach(() => { Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: wide }); history.replaceState(null, ''); });

  it("opens a skill's page as a history entry, with no back link; back (popstate) returns to the list", async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    history.replaceState({ nav: 1, settingsSection: 'skills', depth: 1 }, '');
    render(<SkillsSection />);
    await screen.findByTestId('skill-row-review');
    openRow('review');
    expect(screen.getByTestId('skill-page-review')).toBeInTheDocument();
    expect(history.state).toMatchObject({ settingsSection: 'skills', subPage: 'review', depth: 2 });
    expect(screen.queryByRole('button', { name: 'Back to skills' })).toBeNull();
    act(() => {
      history.replaceState({ nav: 1, settingsSection: 'skills', depth: 1 }, '');
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    });
    expect(screen.queryByTestId('skill-page-review')).toBeNull();
    expect(screen.getByTestId('skill-row-review')).toBeInTheDocument();
  });
});
