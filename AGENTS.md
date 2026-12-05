# AGENTS.md

This file provides guidance to Codex (claude.ai/code) when working with code in this repository.

## Project

Chrome/Edge browser extension (Manifest V3) that injects a download button under photos, videos, and round video messages ("кружочки") in Telegram Web A (`web.telegram.org/a/`).

## Files

- `manifest.json` — MV3 manifest; declares `downloads` permission and `host_permissions` for `web.telegram.org`
- `content.js` — content script (isolated world); finds media elements and appends download / forward buttons
- `downloader.js` — MAIN world, `document_start`; `fetchMedia()` (Range download via TG service worker), voice `src` hook
- `forward.js` — MAIN world, `document_start`; hooks `Worker.prototype.postMessage` to find TG Web A's GramJS API worker and calls its methods directly (`fetchChats`, `getChatByUsername`, `sendMessage` with `attachment.isRoundVideo`) to re-upload a post (circle, photo or voice with the post text as caption, or text only) to a chosen chat from the user's own account. Post texts with formatting and chats with `accessHash` are cached by sniffing the worker's responses/updates (`CHATS`, `TEXTS`), with `fetchMessage` and plain DOM text as fallbacks. Chats also show reduced photos (`photo<id>?size=x`), so before re-uploading a photo the worker's `downloadMedia` is asked for the full-size hash `photo<id>` (photo ids are cached per message in `PHOTOS`; album message ids come from the DOM — `#album-media-message-<id>` (the hyphen comes from `getMessageHtmlId`) — or, if absent, from consecutive ids after the album's main message with a `groupedId` sanity check). The in-chat blob stays as the fallback when the API can't serve the original; `window.TGDL_DEBUG.probeAlbum()` prints what the extension sees for the first album on the page. The chat picker opens on every click; last used chats are kept in page `localStorage` (`tgdl_fwd_recent`)
- `style.css` — styles for `.tg-dl-btn` / `.tg-dl-wrap`

Standalone helpers (not part of the extension; upload local files via a user's own bot token from `send-voice/config.txt`):

- `send-voice/` — `send-voice.ps1` (Windows, drag & drop) and `send-voice.sh` (macOS/Linux) upload `.ogg` files as voice messages via Bot API `sendVoice`
- `send-circle/` — `send-circle.ps1` / `send-circle.sh` convert any video with `ffmpeg` into a 384×384 H.264/AAC mp4 (center crop, max 60 s) and upload it via Bot API `sendVideoNote`, i.e. as a round video message ("кружочек")

No build step, no dependencies, no package manager.

## Loading / reloading the extension

1. `chrome://extensions/` → enable Developer mode
2. "Load unpacked" → select this folder
3. After any code change: click the refresh icon on the extension card, then reload the Telegram tab

## Architecture

`content.js` runs at `document_idle` and sets up a `MutationObserver` on `document.body` to call `processMedia()` on every DOM mutation (new messages loading).

`processMedia()`:
- Finds the TG Web A messages container via `.bubbles-inner` (falls back to `.bubbles`, `.messages-container`, `document.body`)
- Queries `.media-photo img` / `img.full-media` for photos and `video` for videos/circles
- Adds buttons only for media inside a real message bubble: `isMessageMedia()` requires a `.message-content` ancestor and skips nested previews (`.EmbeddedMessage`, `.WebPage`, `.File`, `.Poll`, `.Location`, `.sticker-media`, …), so chat-list thumbnails, the header, search, profiles and reply/web-page previews don't get buttons
- Uses a `WeakSet` (`PROCESSED`) to skip already-handled elements
- Accepts `blob:` and `https://` src URLs (TG Web A serves decrypted media as blob: URLs via service worker)
- Inserts the button **after** the media container (`insertAdjacentElement('afterend')`) — not inside it — to avoid being clipped by `overflow: hidden`

Download flow: `fetch(url) → blob → createObjectURL → programmatic <a> click`. Falls back to `window.open` if fetch fails.

## TG Web A DOM selectors (subject to change on TG updates)

| Media type | Container class | Query used |
|---|---|---|
| Photo | `.media-inner` (the old `.media-photo` is gone from the current build) | `img.full-media` inside `.message-content` |
| Album | `.Album` > `.album-item` | `img.full-media` / `video` per item; item container id is `album-media-message-<messageId>` |
| Round video (circle) | `.RoundVideo.media-inner` | `video` inside `.RoundVideo` |
| Regular video | `.media-video` / `.media-inner` | `video` inside `.media-video` |
| Voice message | `.message-content.voice` | src caught from detached `Audio` (hook in `downloader.js`), button shown after first play |

When TG Web A updates break the extension, inspect the DOM in DevTools and update these selectors in `processMedia()`.

## TG Web A gotchas (learned the hard way)

- **Scope every media lookup to a message bubble.** `img.full-media` is reused by Telegram for dialog-list last-message thumbnails (`CompactMediaPreview`), pinned-message headers, reply quotes (`.EmbeddedMessage`), web-page previews (`.WebPage`), file previews (`.File`) and stickers (`.sticker-media`). That is why `content.js` has `isMessageMedia()`: it requires a `.message-content` ancestor and skips those nested previews. Without the guard, and with the `document.body` fallback used before a chat is mounted, buttons show up in the chat list and on the profile/emoji-status avatars and stay there until reload.

- **Album element ids contain a hyphen before the message id**: `album-media-message-<id>` — `getMessageHtmlId()` joins `['message', id]` with `'-'`, and paid media append `-<index>`. Parse with `/^album-media-message-?(\d+)/` and only trust positive integers: `(-?\d+)` treats that hyphen as a minus and produces negative message ids that resolve to nothing (silent fallback to previews).

- **Album messages are consecutive ids from the main message** (`data-album-main-id` on the message element) and share `groupedId`; all photos of one album must have the same `groupedId`. Use these to validate ids derived from the main message when the DOM ids are missing.

- **The chat shows reduced photos.** The inline image is the `photo<id>?size=x` media hash (≈800 px); the original is the same hash without a size (`photo<id>`). `forward.js` resolves photo ids from sniffed messages (`PHOTOS`), falls back to `fetchMessagesById`/`fetchMessage`, downloads the full photo through the API worker (`downloadMedia`) and only then re-uploads it. Any failure falls back to the in-chat blob so forwarding never breaks.

- **Don't hard-code `ApiMediaFormat.BlobUrl`.** TG's enum values have changed over time, so `forward.js` reads the value from TG's own `downloadMedia` calls (`blobMediaFormat`) and only defaults to `0`.

- **Debug helper**: run `await TGDL_DEBUG.probeAlbum()` in the page console (main world) — it prints the album message ids, the in-chat preview sizes and the downloaded full-photo sizes for the first album on the page.
