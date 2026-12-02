import { createContext, useContext } from 'react';

/**
 * Which images a transcript may load. The owner's own views load data:, blob: and same-origin images at
 * once and hold a remote one behind a "Load image" click (Markdown.tsx, ChatImage.tsx). The share viewer
 * page (src/share) draws the same components, but its content is untrusted and its origin is the relay:
 * there only a `data:image/…` URL is ever drawn, and every other image becomes its alt text or a note.
 * The viewer page provides `DataImagesOnly` true; everything else keeps the default (false).
 */
export const DataImagesOnly = createContext(false);
export const useDataImagesOnly = (): boolean => useContext(DataImagesOnly);

/** A `data:image/…` URL; the only image source the share viewer shows. */
export const isDataImage = (src: string | null | undefined): src is string =>
  typeof src === 'string' && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src);

/** Sanitized HTML with every <img> whose source is not a data: image replaced by its alt text, on inert markup: nothing is requested. */
export function dropNonDataImages(html: string): string {
  if (!html.includes('<img')) return html;
  const box = document.createElement('template');
  box.innerHTML = html;
  for (const img of box.content.querySelectorAll('img')) {
    if (isDataImage(img.getAttribute('src'))) continue;
    img.replaceWith(document.createTextNode(img.getAttribute('alt') || '[image]'));
  }
  return box.innerHTML;
}
