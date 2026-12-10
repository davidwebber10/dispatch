import DOMPurify from 'dompurify';

// The DOMPurify chokepoint for rendered Markdown (moved out of components/Markdown.tsx unchanged, so
// the share viewer page, which has no app stores, sanitizes with the very same rules).

/**
 * `keepFileLinks`: a surface that routes its links (docs.link) keeps `file://` and `plan.md:12` hrefs,
 * which DOMPurify drops. The click handler only opens one that lib/docLinks accepts; every other target does nothing.
 */
/** `plan.md:12`: it reads as a scheme to the sanitizer, but it is a doc name and a line. */
const BARE_DOC_LINE = /^[\w.@%-]+(?:\/[\w.@%-]+)*\.(?:md|markdown|txt):\d+(?::\d+)?$/i;
export const sanitize = (html: string, keepFileLinks = false): string => {
  const keep = (_node: Element, data: { attrName: string; attrValue: string; forceKeepAttr?: boolean }) => {
    if (data.attrName === 'href' && (/^\s*file:\/\//i.test(data.attrValue) || BARE_DOC_LINE.test(data.attrValue.trim()))) data.forceKeepAttr = true;
  };
  if (keepFileLinks) DOMPurify.addHook('uponSanitizeAttribute', keep);
  // Forbidden: style (a fake screen, or a css url() fetch), forms and fields (a post to another
  // site), media or <picture> sources (each one fetches a remote URL on its own), and SVG: its
  // paint and filter attributes take CSS url() values in forms (escapes, entities) that no text
  // match can screen, and each one is a request on render.
  try {
    return DOMPurify.sanitize(html, {
      ADD_TAGS: ['img'],
      ADD_ATTR: ['src', 'alt'],
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'video', 'audio', 'source', 'track', 'picture', 'image', 'use', 'svg', 'math'],
      FORBID_ATTR: ['style', 'srcset', 'poster', 'background', 'action', 'formaction'],
    });
  }
  finally { if (keepFileLinks) DOMPurify.removeHook('uponSanitizeAttribute', keep); }
};
