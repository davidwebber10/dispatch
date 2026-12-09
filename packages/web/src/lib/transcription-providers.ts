// Mirrors packages/core/src/transcription/models.ts. Keep the two in sync: a test fails when the
// provider ids or the model ids (or their order) differ.

export interface ProviderModel {
  id: string;
  label: string;
  /** The provider still accepts it but plans to retire it. The menu adds "(deprecated)". */
  deprecated?: boolean;
}

export interface ProviderInfo {
  id: string;
  label: string;
  models: ProviderModel[];
  status: 'ready' | 'coming-soon';
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: 'groq',
    label: 'Groq',
    status: 'ready',
    models: [
      { id: 'whisper-large-v3-turbo', label: 'Whisper large v3 turbo (fast)' },
      { id: 'whisper-large-v3', label: 'Whisper large v3' },
      { id: 'distil-whisper-large-v3-en', label: 'Distil-Whisper (English)' },
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    status: 'ready',
    models: [
      { id: 'gpt-4o-mini-transcribe', label: 'gpt-4o-mini-transcribe' },
      { id: 'gpt-4o-transcribe', label: 'gpt-4o-transcribe' },
      { id: 'whisper-1', label: 'whisper-1' },
    ],
  },
  {
    id: 'deepgram',
    label: 'Deepgram',
    status: 'ready',
    models: [
      { id: 'nova-3', label: 'Nova-3' },
      { id: 'nova-2', label: 'Nova-2' },
    ],
  },
  {
    id: 'elevenlabs',
    label: 'ElevenLabs',
    status: 'ready',
    models: [
      { id: 'scribe_v2', label: 'Scribe v2' },
      { id: 'scribe_v1', label: 'Scribe v1' },
    ],
  },
  {
    id: 'assemblyai',
    label: 'AssemblyAI',
    status: 'ready',
    models: [
      { id: 'assemblyai-stt-3-7', label: 'AssemblyAI STT-3.7' },
      { id: 'universal-2', label: 'Universal-2' },
      { id: 'universal-3-5-pro', label: 'Universal-3.5 Pro', deprecated: true },
      { id: 'universal-3-pro', label: 'Universal-3 Pro', deprecated: true },
    ],
  },
  { id: 'google', label: 'Google Cloud STT', status: 'coming-soon', models: [] },
  { id: 'azure', label: 'Azure AI Speech', status: 'coming-soon', models: [] },
];

export function getProvider(id: string): ProviderInfo | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/**
 * The Model menu's options for a provider. A deprecated model says so. A saved model that is not in
 * the list (an older list, or a model the provider removed) stays chosen and shows first as
 * "unavailable": the menu never drops or changes a saved choice by itself.
 */
export function modelOptions(providerId: string, savedModel: string): { value: string; label: string }[] {
  const models = getProvider(providerId)?.models ?? [];
  const listed = models.map((m) => ({ value: m.id, label: m.deprecated ? `${m.label} (deprecated)` : m.label }));
  if (!savedModel || models.some((m) => m.id === savedModel)) return listed;
  return [{ value: savedModel, label: `${savedModel} (unavailable)` }, ...listed];
}
