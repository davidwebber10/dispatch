import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CodexModelSource, builtinCodexModels, codexDisplayLabel, codexMenuPayload, parseCodexConfigModel, parseCodexModelsCache,
} from './codex-models.js';

// A made-up cache in the shape codex-cli 0.172.0 writes (fields trimmed; the parser ignores the rest).
const levels = (...e: string[]) => e.map((effort) => ({ effort, description: '' }));
const fixture = () => ({
  fetched_at: '2026-01-01T00:00:00Z',
  etag: 'W/"test"',
  client_version: '0.0.0',
  identity: 'test-identity',
  models: [
    { slug: 'gpt-9.2-nova', display_name: 'GPT-9.2-Nova', visibility: 'list', priority: 1, default_reasoning_level: 'low', supported_reasoning_levels: levels('low', 'medium', 'high', 'ultra') },
    { slug: 'gpt-9.1-orbit', display_name: 'GPT-9.1 Orbit', visibility: 'list', priority: 2, default_reasoning_level: 'medium', supported_reasoning_levels: levels('low', 'medium') },
    { slug: 'gpt-hidden', display_name: 'GPT-Hidden', visibility: 'hide', priority: 3, default_reasoning_level: 'low', supported_reasoning_levels: levels('low') },
    { slug: 'gpt-9-dust', display_name: 'GPT-9-Dust', visibility: 'list', priority: 4, default_reasoning_level: 'xhigh', supported_reasoning_levels: levels('low', 'medium') },
    { slug: 'review-helper', display_name: 'Review Helper', visibility: 'hide', priority: 5 },
  ],
});

describe('codexDisplayLabel', () => {
  it('turns the hyphen before the name into a space', () => {
    expect(codexDisplayLabel('GPT-9.2-Nova', 'gpt-9.2-nova')).toBe('GPT-9.2 Nova');
    expect(codexDisplayLabel('GPT-9-Dust', 'gpt-9-dust')).toBe('GPT-9 Dust');
    expect(codexDisplayLabel('GPT-9.2-Nova-Mini', 'gpt-9.2-nova-mini')).toBe('GPT-9.2 Nova Mini');
  });
  it('keeps a name that already reads well', () => {
    expect(codexDisplayLabel('GPT-9.1 Orbit', 'gpt-9.1-orbit')).toBe('GPT-9.1 Orbit');
    expect(codexDisplayLabel('Review Helper', 'review-helper')).toBe('Review Helper');
  });
  it('spells the slug when there is no name', () => {
    expect(codexDisplayLabel(undefined, 'gpt-9.2-nova')).toBe('GPT-9.2 Nova');
    expect(codexDisplayLabel('  ', 'gpt-9.2-nova')).toBe('GPT-9.2 Nova');
    expect(codexDisplayLabel(42, 'other-model')).toBe('other-model');
  });
});

describe('parseCodexModelsCache', () => {
  it('keeps only the listed models, in the file order, with their efforts', () => {
    const out = parseCodexModelsCache(fixture())!;
    expect(out.map((m) => m.model)).toEqual(['gpt-9.2-nova', 'gpt-9.1-orbit', 'gpt-9-dust']);
    expect(out.map((m) => m.label)).toEqual(['GPT-9.2 Nova', 'GPT-9.1 Orbit', 'GPT-9 Dust']);
    expect(out[0]).toEqual({ model: 'gpt-9.2-nova', label: 'GPT-9.2 Nova', efforts: ['low', 'medium', 'high', 'ultra'], defaultEffort: 'low' });
  });

  it('keeps the file order even when priority says otherwise', () => {
    const f = fixture();
    f.models.reverse();
    expect(parseCodexModelsCache(f)!.map((m) => m.model)).toEqual(['gpt-9-dust', 'gpt-9.1-orbit', 'gpt-9.2-nova']);
  });

  it('drops a default effort the model does not take, and a model listed twice', () => {
    const f = fixture();
    f.models.push({ ...f.models[0], display_name: 'Second copy' });
    const out = parseCodexModelsCache(f)!;
    expect(out.filter((m) => m.model === 'gpt-9.2-nova')).toHaveLength(1);
    expect(out.find((m) => m.model === 'gpt-9-dust')!.defaultEffort).toBeNull();
  });

  it('skips entries that are not the known shape', () => {
    const out = parseCodexModelsCache({
      models: [null, 'x', { visibility: 'list' }, { slug: 'bad slug!', visibility: 'list' }, { slug: 'gpt-ok', visibility: 'list', supported_reasoning_levels: 'all' }],
    })!;
    expect(out).toEqual([{ model: 'gpt-ok', label: 'gpt-ok', efforts: [], defaultEffort: null }]);
  });

  it('is null for any other shape, or a list with nothing to show', () => {
    expect(parseCodexModelsCache(null)).toBeNull();
    expect(parseCodexModelsCache([])).toBeNull();
    expect(parseCodexModelsCache({})).toBeNull();
    expect(parseCodexModelsCache({ models: {} })).toBeNull();
    expect(parseCodexModelsCache({ models: [] })).toBeNull();
    expect(parseCodexModelsCache({ models: [{ slug: 'gpt-hidden', visibility: 'hide' }] })).toBeNull();
  });
});

describe('parseCodexConfigModel', () => {
  it('reads the top-level model', () => {
    expect(parseCodexConfigModel('model = "gpt-9.2-nova"\napproval_policy = "never"\n')).toBe('gpt-9.2-nova');
    expect(parseCodexConfigModel("# comment\nmodel='gpt-9-dust' # mine\n")).toBe('gpt-9-dust');
    expect(parseCodexConfigModel('model = gpt-9-dust\n')).toBe('gpt-9-dust');
  });
  it('ignores a model under a table, and other keys that start with model', () => {
    expect(parseCodexConfigModel('[profiles.fast]\nmodel = "gpt-9-dust"\n')).toBeNull();
    expect(parseCodexConfigModel('model_provider = "openai"\nmodel_reasoning_effort = "high"\n')).toBeNull();
    expect(parseCodexConfigModel('')).toBeNull();
  });
});

describe('CodexModelSource', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-models-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const writeCache = (v: unknown) => fs.writeFileSync(path.join(dir, 'models_cache.json'), typeof v === 'string' ? v : JSON.stringify(v));

  it('reads the cache and the default model', () => {
    writeCache(fixture());
    fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "gpt-9.1-orbit"\n');
    const l = new CodexModelSource(() => dir).list();
    expect(l.source).toBe('cache');
    expect(l.models.map((m) => m.model)).toEqual(['gpt-9.2-nova', 'gpt-9.1-orbit', 'gpt-9-dust']);
    expect(l.defaultModel).toBe('gpt-9.1-orbit');
  });

  it('falls back to the built-in list when the cache is missing, broken or another shape', () => {
    const src = new CodexModelSource(() => dir);
    expect(src.list()).toEqual({ models: builtinCodexModels(), source: 'builtin', defaultModel: null });
    writeCache('{ not json');
    expect(src.list().source).toBe('builtin');
    writeCache({ data: [{ model: 'gpt-9.2-nova' }] });
    expect(src.list().source).toBe('builtin');
    expect(new CodexModelSource(() => '').list().source).toBe('builtin');
    expect(builtinCodexModels().length).toBeGreaterThan(0);
  });

  it('reads the file again only when it changes', () => {
    writeCache(fixture());
    const src = new CodexModelSource(() => dir);
    const first = src.list().models;
    expect(src.list().models).toBe(first);
    const f = fixture();
    f.models = f.models.slice(1);
    writeCache(f);
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(dir, 'models_cache.json'), later, later);
    expect(src.list().models.map((m) => m.model)).toEqual(['gpt-9.1-orbit', 'gpt-9-dust']);
  });

  it('gives the cached efforts and default efforts per model', () => {
    writeCache(fixture());
    const src = new CodexModelSource(() => dir);
    expect(src.efforts()).toEqual({ 'gpt-9.2-nova': ['low', 'medium', 'high', 'ultra'], 'gpt-9.1-orbit': ['low', 'medium'], 'gpt-9-dust': ['low', 'medium'] });
    expect(src.defaultEfforts()).toEqual({ 'gpt-9.2-nova': 'low', 'gpt-9.1-orbit': 'medium' });
  });

  it('gives the menus their list and the Default label', () => {
    writeCache(fixture());
    fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "gpt-9.2-nova"\n');
    expect(codexMenuPayload(new CodexModelSource(() => dir))).toEqual({
      codexModels: [
        { label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' },
        { label: 'GPT-9.1 Orbit', model: 'gpt-9.1-orbit' },
        { label: 'GPT-9 Dust', model: 'gpt-9-dust' },
      ],
      codexDefaultModel: { model: 'gpt-9.2-nova', label: 'GPT-9.2 Nova' },
    });
    // A default the list does not name still gets a readable label.
    fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "gpt-9.9-other"\n');
    expect(codexMenuPayload(new CodexModelSource(() => dir)).codexDefaultModel).toEqual({ model: 'gpt-9.9-other', label: 'GPT-9.9 Other' });
  });

  it('names the hosted default on a hosted box, where a thread with no model runs that one', () => {
    writeCache(fixture());
    fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "gpt-9.2-nova"\n');
    const hosted = { OS_BASE_URL: 'https://os.example.test', OS_BOX_TOKEN: 'test-token', DISPATCH_CODEX_DEFAULT_MODEL: 'gpt-9-dust' };
    expect(codexMenuPayload(new CodexModelSource(() => dir), hosted).codexDefaultModel).toEqual({ model: 'gpt-9-dust', label: 'GPT-9 Dust' });
    expect(codexMenuPayload(new CodexModelSource(() => dir), {}).codexDefaultModel?.model).toBe('gpt-9.2-nova');
  });
});
