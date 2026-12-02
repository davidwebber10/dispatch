import type { ConvItem } from '../../../api/types';
import { api } from '../../../api/client';
import * as fold from '../../../lib/convFold';

// The pure fold lives in lib/convFold.ts (it needs no api client, so the share viewer uses it too).
// This module binds the daemon's two image routes to it; the app imports from here as before.

export { safeJson, flattenContent, IMAGE_NOT_KEPT, SENT_MARK, userOrNotice, viewerNameOf, errorText, daemonSystemItems } from '../../../lib/convFold';

/** The image routes, read at call time (a test may mock the api client without them). */
const URLS: fold.ImageUrls = {
  journalImageUrl: (terminalId, imageId) => api.journalImageUrl(terminalId, imageId),
  imageUrl: (sessionId, path) => api.imageUrl(sessionId, path),
};

export function imageItemFromBlock(b: any, sessionId?: string): ConvItem | null {
  return fold.imageItemFromBlock(b, sessionId, URLS);
}

export function imagesFromContent(content: unknown, sessionId?: string): ConvItem[] {
  return fold.imagesFromContent(content, sessionId, URLS);
}

export function itemsFromEvent(event: unknown, sessionId: string | undefined, seq?: number): ConvItem[] {
  return fold.itemsFromEvent(event, sessionId, seq, URLS);
}
