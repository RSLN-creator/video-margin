# Bilibili Cheese / pugv support — implementation and verification boundary

## Implemented on current main candidate

- `logic.videoKey()` recognizes official HTTPS `/cheese/play/ss{id}` and `/cheese/play/ep{id}` URLs only on `www.bilibili.com`, `bilibili.com`, and `m.bilibili.com`.
- `player.biliURL()` accepts only those exact playback paths; course detail pages, lookalike hosts, credentials, non-HTTPS URLs, and arbitrary ports are rejected.
- The Obsidian Web Viewer trust gate recognizes Cheese playback pages so the follow toolbar and capture path can attach.
- `MediaAdapter` resolves paid-course metadata via the pugv season endpoint and uses `aid+cid` for `player/v2`; it does not call the ordinary `web-interface/view` endpoint for Cheese.
- Single-episode URLs must resolve to that exact episode. Season URLs use `user_status.progress.last_ep_id` as the server-provided progress hint. That field is not proof of the currently selected player tab; if it is absent, the first episode is marked guessed and subtitle ingestion is refused (`unknown-episode`). For deterministic attribution, use the exact `/cheese/play/ep{id}` URL and verify episode switching in the real WebView.
- Purchase status is based on `user_status.payed`, then preview/购买 labels; `playable` is deliberately not treated as proof of purchase. `locked`, `login`, and `unknown-episode` produce different user guidance.
- Episode duration is reused from the season response for subtitle-span verification.

## Black-frame capture safeguard

Paid-course SSP/DRM frames can produce a valid-looking data URL that is actually all black. The capture path samples a small pixel grid; a near-uniform black frame triggers the existing `capturePage` fallback. If the fallback is also blank, the frame is marked `captureFailed` and not forwarded as visual evidence. The detector is passed explicitly into the serialized WebView function; it does not rely on an unavailable closure.

## Tests

- `test/bilibili-cheese.test.cjs`: identity, host allowlist, `biliURL`, trusted WebView, aid/cid, episode resolution, guessed-episode refusal, purchase state, subtitle reason and retry path.
- `test/frame-blank.test.cjs`: pure/near-black, normal content, white PPT, and sampling failure.

## Not yet proven

- The real Obsidian Vault run that produced 837 subtitle cues and a black 5,666-byte frame is historical evidence, not a test of this candidate build.
- `capturePage` has not yet been re-run against the user's actual Cheese WebView after this implementation. It may still return black or be unavailable for a particular Electron/DRM configuration.
- A season URL without a reliable `last_ep_id` intentionally cannot generate subtitle-backed notes; use the exact `/cheese/play/ep{id}` link to avoid episode misattribution.
- CI fixtures are deterministic; real logged-in purchase state, subtitle availability, player switching, and saved Vault note/asset persistence require the user's isolated Vault acceptance.
