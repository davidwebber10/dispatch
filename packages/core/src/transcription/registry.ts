import type { SttAdapter } from './types.js';
import { makeOpenAICompatibleAdapter } from './openai-compatible.js';
import { deepgramAdapter } from './deepgram.js';
import { elevenlabsAdapter } from './elevenlabs.js';
import { assemblyaiAdapter } from './assemblyai.js';
import { STT_MODELS } from './models.js';

export interface ProviderEntry {
  id: string;
  label: string;
  models: string[];
  adapter: SttAdapter | null;      // null ⇒ coming-soon
  status: 'ready' | 'coming-soon';
}

const openai = makeOpenAICompatibleAdapter('openai', 'https://api.openai.com/v1');
const groq = makeOpenAICompatibleAdapter('groq', 'https://api.groq.com/openai/v1');

// Adapters added in later tasks are imported and slotted here as they land.
export const REGISTRY: Record<string, ProviderEntry> = {
  groq: { id: 'groq', label: 'Groq', models: [...STT_MODELS.groq], adapter: groq, status: 'ready' },
  openai: { id: 'openai', label: 'OpenAI', models: [...STT_MODELS.openai], adapter: openai, status: 'ready' },
  deepgram: { id: 'deepgram', label: 'Deepgram', models: [...STT_MODELS.deepgram], adapter: deepgramAdapter, status: 'ready' },
  elevenlabs: { id: 'elevenlabs', label: 'ElevenLabs', models: [...STT_MODELS.elevenlabs], adapter: elevenlabsAdapter, status: 'ready' },
  assemblyai: { id: 'assemblyai', label: 'AssemblyAI', models: [...STT_MODELS.assemblyai], adapter: assemblyaiAdapter, status: 'ready' },
  google: { id: 'google', label: 'Google Cloud STT', models: [...STT_MODELS.google], adapter: null, status: 'coming-soon' },
  azure: { id: 'azure', label: 'Azure AI Speech', models: [...STT_MODELS.azure], adapter: null, status: 'coming-soon' },
};
