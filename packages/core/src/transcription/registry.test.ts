import { it, expect } from 'vitest';
import { REGISTRY } from './registry.js';
import { STT_MODELS } from './models.js';

// The web menu test compares its list with STT_MODELS. This test closes the loop: the daemon's
// registry must take its providers and models from STT_MODELS and nowhere else.
it('takes every provider and its models from STT_MODELS', () => {
  expect(Object.keys(REGISTRY).sort()).toEqual(Object.keys(STT_MODELS).sort());
  for (const [id, entry] of Object.entries(REGISTRY)) expect({ id, models: entry.models }).toEqual({ id, models: [...STT_MODELS[id as keyof typeof STT_MODELS]] });
});
