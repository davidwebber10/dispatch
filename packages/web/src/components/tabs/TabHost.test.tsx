import { render, screen } from '@testing-library/react';
import { vi, beforeEach, afterEach, it, expect } from 'vitest';
import { TabHost } from './TabHost';
import { useTabs } from '../../stores/tabs';
import type { Terminal } from '../../api/types';

// The leaf tabs are heavy (CodeMirror, xterm, byte fetches) and are covered by their own suites.
// This file is about ROUTING only: which component does a given file path land in?
vi.mock('./FileEditorTab', () => ({ FileEditorTab: () => <div data-testid="file-editor" /> }));
vi.mock('./ImageFileTab', () => ({ ImageFileTab: () => <div data-testid="image-viewer" /> }));
vi.mock('./TerminalTab', () => ({ TerminalTab: ({ footer }: { footer?: import('react').ReactNode }) => <div data-testid="terminal">{footer}</div> }));
vi.mock('./BrowserTab', () => ({ BrowserTab: () => <div data-testid="browser" /> }));
vi.mock('./NotesTab', () => ({ NotesTab: () => <div data-testid="notes" /> }));
vi.mock('./chat/ChatView', () => ({ ChatView: () => <div data-testid="chat" /> }));
vi.mock('./CliPrettyHint', () => ({ CliPrettyHint: ({ reserveRight }: { reserveRight?: number }) => <div data-testid="pretty-hint" data-reserve={reserveRight ?? ''} /> }));
vi.mock('./CliStatusCard', () => ({ CliStatusCard: () => <div data-testid="cli-status-card" /> }));

function fileTab(path: string): Terminal {
  return {
    id: 't1', sessionId: 'p1', type: 'file', label: path, pid: null, externalId: null,
    workingDir: null, status: 'idle', createdAt: '', config: { path }, archivedAt: null, sortOrder: 0,
  } as unknown as Terminal;
}

/** Seed the store so TabHost renders from cache and never touches the network. */
function renderPath(path: string) {
  useTabs.setState({ byProject: { p1: [fileTab(path)] } });
  render(<TabHost terminalId="t1" />);
}

beforeEach(() => {
  useTabs.setState({ byProject: {} });
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('routes a source file to the editor', async () => {
  renderPath('src/index.ts');
  expect(await screen.findByTestId('file-editor')).toBeInTheDocument();
  expect(screen.queryByTestId('image-viewer')).toBeNull();
});

it('routes a raster image to the image viewer', () => {
  renderPath('assets/logo.png');
  expect(screen.getByTestId('image-viewer')).toBeInTheDocument();
  expect(screen.queryByTestId('file-editor')).toBeNull();
});

it('routes an SVG to the EDITOR, not the image viewer — an SVG is text', () => {
  // Regression guard. isImage() includes 'svg' (correctly: the Files-pane Copy Image path
  // rasterizes it through a canvas), but SVG is TEXT — /files/read serves it perfectly and
  // languageFor() maps it to the html() CodeMirror mode. Routing it to ImageFileTab renders a
  // read-only picture and makes the source unreachable: a capability regression.
  renderPath('assets/icon.svg');
  expect(screen.getByTestId('file-editor')).toBeInTheDocument();
  expect(screen.queryByTestId('image-viewer')).toBeNull();
});

it('routes uppercase extensions the same way', () => {
  renderPath('ASSETS/ICON.SVG');
  expect(screen.getByTestId('file-editor')).toBeInTheDocument();
});

function aiTab(config: Record<string, unknown>): Terminal {
  return {
    id: 't1', sessionId: 'p1', type: 'claude-code', label: 'thread', pid: 1, externalId: 'e1',
    workingDir: null, status: 'idle', createdAt: '', config, archivedAt: null, sortOrder: 0,
  } as unknown as Terminal;
}

it('a CLI claude thread renders the terminal WITH the Pretty hint and the status card', async () => {
  useTabs.setState({ byProject: { p1: [aiTab({})] } });
  render(<TabHost terminalId="t1" />);
  expect(await screen.findByTestId('terminal')).toBeInTheDocument();
  expect(screen.getByTestId('pretty-hint')).toBeInTheDocument();
  expect(screen.getByTestId('cli-status-card')).toBeInTheDocument();
});

// 2026-10-12: the card sat above the terminal (in a Pretty thread the outcome is at the bottom),
// and it hid while a turn ran, so every submit resized the terminal and Codex reprinted its
// history. It now goes to the terminal's footer, below the terminal.
it('a CLI thread passes the status card to the terminal as its footer, below the terminal', () => {
  useTabs.setState({ byProject: { p1: [aiTab({})] } });
  render(<TabHost terminalId="t1" />);
  expect(screen.getByTestId('terminal')).toContainElement(screen.getByTestId('cli-status-card'));
});

it('a structured claude thread renders the chat with NO hint and NO card (StatusNotice is inline there)', () => {
  useTabs.setState({ byProject: { p1: [aiTab({ transport: 'structured' })] } });
  render(<TabHost terminalId="t1" />);
  expect(screen.getByTestId('chat')).toBeInTheDocument();
  expect(screen.queryByTestId('pretty-hint')).toBeNull();
  expect(screen.queryByTestId('cli-status-card')).toBeNull();
});

it('a plain shell renders the terminal with NO hint and NO card — no agent behind it', () => {
  useTabs.setState({ byProject: { p1: [{ ...aiTab({}), type: 'shell' } as unknown as Terminal] } });
  render(<TabHost terminalId="t1" />);
  expect(screen.getByTestId('terminal')).toBeInTheDocument();
  expect(screen.queryByTestId('pretty-hint')).toBeNull();
  expect(screen.queryByTestId('cli-status-card')).toBeNull();
});

// 2026-10-12: the floating bell and CLI/Pretty switch covered the right end of the Pretty hint.
// TabHost measures the floating group and reserves its width, its 12px offset and an 8px gap.
it('a CLI thread on desktop reserves the floating controls\' width on the right of the Pretty hint', () => {
  const rect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    return (this.dataset.testid === 'thread-floating-controls' ? { width: 176 } : { width: 0 }) as DOMRect;
  };
  try {
    useTabs.setState({ byProject: { p1: [aiTab({})] } });
    render(<TabHost terminalId="t1" />);
    expect(screen.getByTestId('pretty-hint').dataset.reserve).toBe('196');
  } finally {
    HTMLElement.prototype.getBoundingClientRect = rect;
  }
});

// 4.18: Talk on a CLI thread. On a desktop the key sits in the thread's floating controls; a Pretty
// thread has it in its composer (ChatView), so the floating controls have none.
it('a CLI agent thread on a desktop has the Talk key in its floating controls; a Pretty thread has none there', () => {
  const cli = { ...fileTab('x'), type: 'claude-code', config: {} } as unknown as Terminal;
  useTabs.setState({ byProject: { p1: [cli] } });
  const view = render(<TabHost terminalId="t1" />);
  expect(screen.getByTestId('thread-floating-controls').querySelector('button[aria-label="Talk"]')).not.toBeNull();
  view.unmount();
  useTabs.setState({ byProject: { p1: [{ ...cli, config: { transport: 'structured' } } as Terminal] } });
  render(<TabHost terminalId="t1" />);
  expect(screen.getByTestId('thread-floating-controls').querySelector('button[aria-label="Talk"]')).toBeNull();
});
