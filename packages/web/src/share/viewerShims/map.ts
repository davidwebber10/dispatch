// Viewer shims (2026-12-01, viewer parity): the share viewer page draws the owner's own transcript
// components (components/tabs/chat/timeline: renderTimeline, ToolCall, the activity fold, Markdown).
// A few of the modules those components import are the owner's stores and cards, which talk to the
// daemon (api/client.ts). The viewer page must make no daemon call and show no owner action, so the
// share build (vite.share.config.ts, `viewerShims()`) swaps each of those modules for the read-only
// module here, with the same exports. The owner's build is not changed. SHIMS below is the one map.
//
// A module in this folder must not import the module it replaces.

/** Real module (path from packages/web) → its viewer shim (path from packages/web). */
export const SHIMS: Readonly<Record<string, string>> = {
  'src/stores/settings.ts': 'src/share/viewerShims/settings.ts',
  'src/stores/navigation.ts': 'src/share/viewerShims/navigation.ts',
  'src/stores/osConnections.ts': 'src/share/viewerShims/osConnections.ts',
  'src/stores/spinnerWords.ts': 'src/share/viewerShims/spinnerWords.ts',
  'src/components/endless/ClaudeLogin.tsx': 'src/share/viewerShims/ClaudeLogin.tsx',
  'src/components/share/useViewerColor.ts': 'src/share/viewerShims/useViewerColor.ts',
  'src/components/tabs/chat/timeline/InboxSentCard.tsx': 'src/share/viewerShims/InboxSentCard.tsx',
};
