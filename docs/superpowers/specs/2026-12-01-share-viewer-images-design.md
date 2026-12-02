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
