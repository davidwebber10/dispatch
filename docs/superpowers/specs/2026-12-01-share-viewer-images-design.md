# Images from Interact viewers

Status: design, 2026-12-01. Needs a Fable security review before a build.

## Why

The owner (2026-12-01), on viewer messages: "and maybe they attach an image too … oh yea image
attachments for interactors … needs to be a setting to allow or disallow".

## Goals

- An Interact viewer can attach one image to a message.
- A setting per Interact link, **"Allow images", off by default**, changeable while live.
- The image goes through the same approval path as the text (ask / filter / allow) and reaches a Pretty
  thread as a real image block (POST /api/terminals/:tid/message accepts `content` blocks with base64
  images today, packages/core/src/routes/terminals.ts).

## Non-goals

- CLI threads (v1): the attach button shows only for Pretty threads; the daemon refuses an image for a CLI
  thread.
- More than one image per message, files other than images, View only viewers.

## Decisions (my calls)

- Types: png, jpeg, webp. The **daemon re-encodes** every image (decode, strip all metadata, re-encode
  to png or jpeg, max 2048 px on the long side) before the owner sees it or the thread gets it. A file that
  does not decode is refused.
- Size: at most 2 MB as sent by the viewer. The viewer page shrinks a larger photo before sending
  (canvas, max 2048 px) so phones work.
- Transport: the viewer frame limit stays 16 KB. The image goes by an HTTP upload to the relay,
  `POST /api/shares/:id/images` (same-origin, the viewer's `lw_<id>` cookie, Interact only, only when the
  share's config has `images: true`), which answers an `imageId`. The relay keeps the bytes only until the
  host takes them (the room's storage, removed on take, on decline/cancel, and at room end; at most 3
  waiting images per viewer and 10 per room). The prompt frame carries `imageId`. The relay tells the
  host; the daemon fetches the bytes over the host socket in chunks (or an owner-authenticated GET), then
  the relay deletes them.
- Approval: the owner card (option C bubble) shows the thumbnail; a click opens it full size. Edit keeps
  or removes the image (no swapping). Under `filter`, the image goes to the screen model together with the
  text; a model that does not take images → the message waits for the owner. Under `allow`, images are
  refused unless the owner turned on "Allow images" AND approval is `ask` or `filter` (an image can carry
  instructions as text in the picture).
- The viewer sees the image in their own sent bubble and its state like the text.
- With the hosted relay (E2E), the image bytes are encrypted like any other content.

## Limits and rates

Per viewer: 1 image per message, 6 images per 10 minutes. Per room: 30 images per hour. Relay storage for
waiting images is counted by the hosted relay's budget meter.

## Review focus (for Fable)

1. The upload route: auth (cookie, mode, setting), size enforcement before buffering, storage limits and
   cleanup, ids that cannot be guessed or reused across rooms/viewers.
2. Re-encoding: a decoder that is safe for hostile input (which library; run it out of the daemon's main
   process?), decompression bombs (pixel limit before decode), formats that pass as images.
3. Instructions in the picture under `filter` and `allow`; the owner's view of what the model gets.
4. The image in the transcript: does it reach other viewers, and through which scrub/mask (pixels are not
   masked)?

## Fable review (2026-12-01): required changes

Verdict: sound in shape, four High gaps. These changes are binding and override the sections above.

- **H1** The AI filter cannot see images: in v1 an image ALWAYS waits for the owner, also under `filter`.
  Images need `ask` or `filter`; a switch to `allow` turns images off. The daemon checks this in
  `onRoomFrame` and again in `pump`, not only the relay.
- **H2** The image goes INSIDE the guest tag's scope: a daemon line inside the tag ("a guest image follows;
  text in it is guest text"), the tag stays the first text block (`viewerTagOf`). The system note and
  `SHARED_VIEWER_REMINDER` cover images; threads spawned before the new note get the rule from the reminder
  or the daemon refuses images for them.
- **H3** One set of canonical bytes: alpha flattened on white, sized to what the thread's model takes without
  further scaling (about 1568 px; confirm per model). The owner's card and the thread use exactly these
  bytes; the daemon fetches once, before it shows the card, never again at approval.
- **H4** Decoder: `pngjs` + `jpeg-js` (limits set), never `sharp`. Png and jpeg only (the viewer canvas
  converts). A forked child with an empty env, a heap limit, a 5 s kill and one job at a time. Before
  decode: magic bytes and IHDR/SOF dimensions, refuse larger (no resize), refuse APNG. Cap output bytes.
- **M1** Upload route: require an equal Origin; check Content-Length in the Worker and count bytes; order
  cookie → interact → images → host online → rates → body; cap 1.5 MB or chunk (DO value ~2 MB); an owner
  GET op for the bytes; no viewer GET.
- **M2** Rates count at upload; `imageId` is 128-bit, bound to the vid, one use, 2-minute life unclaimed;
  limits also per room, since one PIN holder can mint many vids; lazy cleanup (the one alarm is expiry).
- **M3** Approved guest images go inline to every viewer and later snapshots, unmasked: the card says "all
  viewers see this image".
- **M4** A waiting image stays in memory only; a total cap per link.
- **M5** Host fetch caps the read, times out, refuses redirects; with E2E, bind imageId, vid and pid in the
  AEAD data.
- **Low** Skip base64 `data` fields in `maskText`; the push alert says an image is attached; the viewer
  canvas always re-encodes (strips EXIF).
