import type { Icon } from '@phosphor-icons/react';

/**
 * The icon of voice mode: the Talk key, the voice mark on a Chat row, and Settings > Voice.
 *
 * It is the Phosphor "Waveform" glyph in its regular weight, drawn here as one path. The Phosphor
 * component holds six weights of the glyph, and every Phosphor icon is in the first-paint path
 * (about 500 bytes for this one). Voice uses one weight, and the first-paint budget is nearly full.
 */
function Waveform({ size = '1em' }: { size?: number | string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} fill="currentColor" viewBox="0 0 256 256" aria-hidden="true">
      <path d="M56,96v64a8,8,0,0,1-16,0V96a8,8,0,0,1,16,0ZM88,24a8,8,0,0,0-8,8V224a8,8,0,0,0,16,0V32A8,8,0,0,0,88,24Zm40,32a8,8,0,0,0-8,8V192a8,8,0,0,0,16,0V64A8,8,0,0,0,128,56Zm40,32a8,8,0,0,0-8,8v64a8,8,0,0,0,16,0V96A8,8,0,0,0,168,88Zm40-16a8,8,0,0,0-8,8v96a8,8,0,0,0,16,0V80A8,8,0,0,0,208,72Z" />
    </svg>
  );
}

/** Typed as a Phosphor icon, so that it fits where the app takes one (the Settings section list). It ignores `weight`. */
export const WaveformIcon = Waveform as unknown as Icon;
