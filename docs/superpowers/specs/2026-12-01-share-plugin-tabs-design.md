# Share tabs: plugins (and Files) on the viewer page

Status: design, 2026-12-01. Not built. Needs a Fable security review before a build.

## Why

The owner (2026-12-01): viewers and interactors should see the Inbox, as a setting per share.
Then: "in the spirit of plugins, Inbox is a plugin, a plugin should have the ability to add a
function to the public view, in this case that's how Inbox makes its way in." And: viewers
should be able to see Files, with a toggle in the Share dialog.

So the viewer page (lookwith.me) gets **tabs** next to the transcript. A plugin can contribute
a tab. Inbox is the first plugin that does. Files is a built-in tab that uses the same path.

## Goals

- A plugin can add a tab to the viewer page through the plugin SDK, with no Dispatch release.
- Inbox uses that path: with "Show Inbox" on, viewers see every Inbox item **this thread** sent.
- Files: viewers can see the thread's folder, read only.
- Each tab has one switch per link in the Share dialog. Off by default. It can change while the
  link is live; off removes the tab from viewers at once.

## Non-goals

- No plugin JavaScript on lookwith.me (v1). See "Decisions".
- No viewer actions inside a tab (no copy-to-thread, no upload, no run). Read only.
- No tab for a View only link that the owner did not turn on.

## Anti-goals (a failure even if it works)

- A secret, a secrets file, the owner's home path, the daemon URL or another thread's data reaches
  a viewer.
- A plugin can push data to viewers of a thread the owner did not share, or with the switch off.
- A tab keeps showing after the owner turns it off or the link ends.

## Decisions

Owner decisions:

- **Inbox for viewers is one switch** ("Show Inbox", option A of "Share UX directions",
  2026-12-01). On: every item this thread sent, **past items included**. Never a secret.
- **It is a plugin mechanism**, not an Inbox special case.

My calls (the owner can overrule):

- **Cards, not code (v1).** A plugin sends data in a fixed card format; the viewer page draws it
  with built-in renderers. Reason: plugin code on the public origin could read the viewer's
  session (the PIN-unlocked socket) and send it anywhere. A sandboxed iframe for custom plugin
  views can come later, as its own design.
- **Files shows the tree and file text**, read only, with the same block list as the gate's Read
  rules (secrets files, `.env*`, keys) and the thread folder as the root. No binary download in v1;
  images show inline under the existing image size cap.

## Design

### 1. Manifest

```json
"share": { "tabs": [{ "id": "inbox", "label": "Inbox", "icon": "tray", "hint": "What this thread puts in your Inbox. Secrets never show." }] }
```

A plugin with a `share` block gets the permission `share:publish` (listed in `permissions`, shown
on the Plugins page like any other).

### 2. Publish (the owner's Mac decides what leaves it)

The daemon holds, per thread and per tab, the **current card list** the plugin published:

`PUT /api/plugins/<id>/share/<tab>/<terminalId>` with `{ cards: Card[] }` (replace) — plugin key or
owner only, needs `share:publish`. A thread key may publish only for **its own** terminalId (so the
Inbox MCP server, which runs under the thread's key, publishes its own thread's items).

The daemon stores the list (memory + the share store, so a viewer who joins later gets it) and
sends it to a room **only** when that thread has a live link whose switch for `<plugin>:<tab>` is
on. Before it sends, every string goes through the same `viewer-scrub` and Hide secrets masking as
the transcript. Limits: 200 cards, 256 KB per tab after scrub; larger lists are cut from the oldest.

Inbox publishes on each new item (its MCP server, after the document write) and on delete. It
never publishes `kind: "secret"`, and it re-checks this in the daemon too: Inbox items carry
`kind`, and the daemon drops a card whose source kind is `secret` (defence in depth, Inbox only).

### 3. Card format

`{ id, title, kind, at, body }`, `kind` one of `markdown`, `text`, `command`, `code`, `link`,
`steps`, `table`, `diff`, `image`. `body` is per kind (strings and arrays only; images as the same
inline data the transcript uses, under `IMAGE_INLINE_MAX_BYTES`). **No `html` kind**: an Inbox HTML
page shows as a card with its title and "Open on the owner's Mac" text, not its content. Links
render with `rel="noopener noreferrer"`, `http`/`https` only.

### 4. Protocol

New room frames, owner → room: `tabs` (the list of tabs on, with labels and icons) and
`tab` (`{ tab, cards }`, a full replace). The three `protocol.ts` copies change together. The
relay forwards them like other owner frames and keeps the last `tab` per tab for a late viewer;
it drops all of them when the owner sends a `tabs` list without that tab.

### 5. Share dialog

One row per available tab in the link's settings (option A of the dialog redesign, if chosen):
"Show Inbox", "Show Files". Stored on the share as `tabs: string[]` (`"previews:inbox"`,
`"files"`). PATCH can change it while live. Off → the daemon sends `tabs` without it at once.

### 6. Files tab

Built in (not a plugin). The daemon serves the tree of the thread's folder to the room on request
(`viewer → room → owner` frame `files_list {path}` / `files_read {path}`), with: the root is the
thread's cwd; `..`, symlinks out of the root and absolute paths are refused; the gate's secrets-file
rules apply; text only, 256 KB per file; a rate limit per viewer. The answer goes through
viewer-scrub and masking.

## Open for the builder

- Where the tab bar sits on the phone viewer page (bottom bar vs top segmented).
- The Inbox card look on the viewer page (reuse the owner's Inbox card renderers in read-only
  mode if they need no daemon calls).

## Review focus (for Fable)

1. Can a thread key publish to another thread's viewers, or with the switch off?
2. Does any card path skip viewer-scrub or masking (file names, link URLs, table cells, image alt)?
3. Files: path traversal, symlinks, case tricks on macOS, secrets-file bypass, large-folder DoS.
4. A secret that reaches Inbox as a non-secret kind (a `text` drop that holds a token): what masks it?
5. Late joiner and turn-off races in the relay (a cached `tab` after the switch went off).

## Fable review (2026-12-01): required changes

The review said "do not build as written". These changes are binding and override the sections above.

1. **Files (High).** Use the rules of `readProjectCodeFile` (packages/core/src/plugins/files.ts), not the
   gate's block list: no hidden path segment, `openInside`, `nlink === 1` (no hard links), `isSecretPath`,
   `holdsSecret`, `deniedName` on every segment, all checks on the real path. Show **git-tracked files
   only**. Refuse the switch when the cwd is the home folder, a parent of it, or not a git work tree. List
   one folder level at a time with an entry limit; rate limit per vid and per room in the daemon. A Files
   answer goes only to the asking vid and the relay never caches it.
2. **Inbox past items (High).** The Inbox tab obeys the share's `history` setting: history off → only
   items made after the share started. The dialog shows the item count. The text of live `kind: secret`
   items joins `knownSecrets` for masking.
3. **The daemon builds the Inbox list (High).** Not the MCP server. At send time the daemon reads the
   stored `previews` documents, selects by the stamped writer (`writerOf` → terminalId, never the body's
   `terminalId`), reads `kind` from the document (drops `secret`), and sends again on the `plugin:data`
   event (covers deletes and prune). For other plugins, v1 publish is: the owner, or a thread key for its
   own terminal only, with a new grant `threads:publish-share`; never a plugin key, never a role run.
4. **Turning a tab off (Medium).** `tabs` lives in `ShareConfig` and goes in the HTTP PATCH (a failure
   shows to the owner). The relay drops a `tab` frame whose tab is not in `meta.tabs` and deletes its
   cached copy in the same PATCH. The daemon re-sends `tabs` and each `tab` after every host reconnect.
   Deploy the relay before the daemon (it drops unknown host frames today).
5. **Scrub the new frames (Medium).** Add `tab` and the Files answer to `ViewerFrames` with the viewer-tag
   walk. Images: png, jpeg, gif, webp only (no svg). Refuse links with user info; hide local and tailnet
   hosts (`fetchDeniedStatic`). Masking is per string: secrets split across cells or encoded are a known
   limit, written in docs/sharing.md.
6. **Manifest text.** Icons from the fixed SDK list; length limits on label and hint; mask them.
7. **Smaller.** Raise the tab limit above one inline image or cap images lower; add `mcp__plugin-previews__preview`
   with `paths` to the viewer-turn tool block (today only `inbox_secret` is blocked).
