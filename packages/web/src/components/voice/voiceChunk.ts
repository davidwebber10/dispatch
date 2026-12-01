// The "voice" chunk (4.18): everything of a voice session that the first paint does not need. It
// loads on demand (store.ts, loadVoice), and the bundle check fails when it lands in a first-paint
// path (scripts/check-bundle.mjs, ON_DEMAND).
export { voiceEngine, useVoiceSession, voiceProblem } from './useVoiceSession';
export { VoicePanel } from './VoicePanel';
