import { describe, it, expect } from 'vitest';
import { PROVIDERS, getProvider, modelOptions } from './transcription-providers';
// The daemon's list. It has no imports, so it loads here without the rest of core.
import { STT_MODELS } from '../../../core/src/transcription/models';

it('exposes ready providers with models and defaults matching the store', () => {
  const groq = getProvider('groq');
  expect(groq?.status).toBe('ready');
  expect(groq?.models.map((m) => m.id)).toContain('whisper-large-v3-turbo');
  expect(PROVIDERS.find((p) => p.id === 'google')?.status).toBe('coming-soon');
});

describe('the web list matches the daemon list', () => {
  it('has the same providers', () => {
    expect(PROVIDERS.map((p) => p.id).sort()).toEqual(Object.keys(STT_MODELS).sort());
  });

  it('has the same model ids, in the same order, for every provider', () => {
    for (const p of PROVIDERS) expect({ provider: p.id, models: p.models.map((m) => m.id) }).toEqual({ provider: p.id, models: [...STT_MODELS[p.id as keyof typeof STT_MODELS]] });
  });
});

describe('AssemblyAI models', () => {
  it('lists assemblyai-stt-3-7 first and keeps universal-2', () => {
    const ids = getProvider('assemblyai')!.models.map((m) => m.id);
    expect(ids[0]).toBe('assemblyai-stt-3-7');
    expect(ids).toContain('universal-2');
  });

  it('labels universal-3-pro and universal-3-5-pro as deprecated, and only those', () => {
    const opts = modelOptions('assemblyai', 'assemblyai-stt-3-7');
    expect(opts).toEqual([
      { value: 'assemblyai-stt-3-7', label: 'AssemblyAI STT-3.7' },
      { value: 'universal-2', label: 'Universal-2' },
      { value: 'universal-3-5-pro', label: 'Universal-3.5 Pro (deprecated)' },
      { value: 'universal-3-pro', label: 'Universal-3 Pro (deprecated)' },
    ]);
  });
});

describe('modelOptions keeps a saved model', () => {
  it('adds no extra option when the saved model is in the list', () => {
    expect(modelOptions('assemblyai', 'universal-3-pro').map((o) => o.value)).toEqual(['assemblyai-stt-3-7', 'universal-2', 'universal-3-5-pro', 'universal-3-pro']);
  });

  it('shows a saved model that is not in the list last, marked unavailable', () => {
    const opts = modelOptions('assemblyai', 'universal-1');
    expect(opts.map((o) => o.value)).toEqual(['assemblyai-stt-3-7', 'universal-2', 'universal-3-5-pro', 'universal-3-pro', 'universal-1']);
    expect(opts[4]).toEqual({ value: 'universal-1', label: 'universal-1 (unavailable)' });
  });

  it('adds nothing when no model is saved', () => {
    expect(modelOptions('deepgram', '').map((o) => o.value)).toEqual(['nova-3', 'nova-2']);
  });

  it('keeps the saved model for a provider it does not know', () => {
    expect(modelOptions('gone', 'some-model')).toEqual([{ value: 'some-model', label: 'some-model (unavailable)' }]);
  });
});
