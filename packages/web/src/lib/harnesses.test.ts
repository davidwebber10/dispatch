import { expect, test } from 'vitest';
import { HARNESSES, defaultModeFor, harnessModels } from './harnesses';

const byId = (id: string) => HARNESSES.find((h) => h.id === id)!;

test('claude defaults to Pretty — the CLI view rewraps/drops replayed prose', () => {
  expect(defaultModeFor(byId('claude'))).toBe('pretty');
});

test('codex keeps its first listed mode (cli) as the default', () => {
  expect(defaultModeFor(byId('codex'))).toBe('cli');
});

test('single-mode harnesses fall through to their only mode', () => {
  expect(defaultModeFor(byId('grok'))).toBe('pretty');
  expect(defaultModeFor(byId('opencode'))).toBe('pretty');
  expect(defaultModeFor(byId('terminal'))).toBe('cli');
});

test('codex offers the installed CLI\'s list when the daemon sent one, with Default naming the configured model', () => {
  const codex = byId('codex');
  const hs = { codexModels: [{ label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' }], codexDefaultModel: { model: 'gpt-9.2-nova', label: 'GPT-9.2 Nova' } };
  expect(harnessModels(codex, hs)).toEqual([{ label: 'Default (GPT-9.2 Nova)', model: null }, { label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' }]);
});

test('codex falls back to the built-in list for an older daemon or an empty list', () => {
  const codex = byId('codex');
  expect(harnessModels(codex, null)).toEqual(codex.models);
  expect(harnessModels(codex, { codexModels: [], codexDefaultModel: null })).toEqual(codex.models);
  expect(harnessModels(codex, { codexDefaultModel: { model: 'gpt-9-dust', label: 'GPT-9 Dust' } })[0]).toEqual({ label: 'Default (GPT-9 Dust)', model: null });
});

test('antigravity offers the live CLI list from cliModels without borrowing codex defaults', () => {
  const agy = byId('antigravity');
  const hs = {
    codexModels: [{ label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' }],
    codexDefaultModel: { model: 'gpt-9.2-nova', label: 'GPT-9.2 Nova' },
    cliModels: {
      codex: [{ label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' }],
      antigravity: [
        { label: 'Gemini 4 Neon (High)', model: 'gemini-4-neon-high' },
        { label: 'Orchestrator (Neon)', model: 'gemini-pro-orchestrator-neon' },
      ],
    },
    cliDefaultModels: { codex: { model: 'gpt-9.2-nova', label: 'GPT-9.2 Nova' } },
  };
  expect(harnessModels(agy, hs)).toEqual([
    { label: 'Default', model: null },
    { label: 'Gemini 4 Neon (High)', model: 'gemini-4-neon-high' },
    { label: 'Orchestrator (Neon)', model: 'gemini-pro-orchestrator-neon' },
  ]);
  // Older daemon with only codexModels: Antigravity falls back to its own built-in list, never Codex's.
  expect(harnessModels(agy, { codexModels: hs.codexModels, codexDefaultModel: hs.codexDefaultModel })).toEqual(agy.models);
});

test('opencode takes the daemon list; the others ship theirs', () => {
  expect(harnessModels(byId('opencode'), null)).toEqual([]);
  expect(harnessModels(byId('opencode'), { opencodeModels: [{ label: 'K', model: 'openrouter/k' }] })).toEqual([{ label: 'K', model: 'openrouter/k' }]);
  expect(harnessModels(byId('claude'), { codexModels: [{ label: 'X', model: 'x' }] })).toEqual(byId('claude').models);
});
