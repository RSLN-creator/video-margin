# Bilibili Cheese / PUGV support

## Scope

This change adds a safe, explicitly bounded path for Bilibili paid-course playback pages:

- `/cheese/play/ss<seasonId>` — season page.
- `/cheese/play/ep<episodeId>` — explicit episode page.

The identity parser and Web Viewer trust check only accept HTTPS playback URLs on the official Bilibili hosts. Other Cheese routes and unrelated hosts are rejected.

## Playback and subtitle identity

Paid-course season metadata comes from `pugv/view/web/season`, not the ordinary `x/web-interface/view?bvid=` endpoint. Subtitle lookup uses the episode's numeric `aid` + `cid`; it must not send an empty `bvid`.

An explicit episode URL is authoritative. A season URL is resolved against the active HTML video duration and the season episode list. Only one unique duration match is accepted; the `last_ep_id` resume field is not treated as proof of current playback. The current episode is rechecked before each sample. If no unique match exists, follow is blocked with a clear instruction to open an explicit `/cheese/play/ep…` URL; subtitle lookup also returns `unknown-episode` rather than silently using another episode's subtitles.

Purchase state is derived from `user_status.payed` first, then explicit preview/purchase labels. `playable` and `episode_can_view` are not purchase signals: a preview can be playable. Preview-only episodes are marked `locked` before subtitle retrieval. Follow startup requires a confirmed `purchased` state. Preview-only and unknown purchase states are blocked before note binding, so a partial preview cannot be silently written as a complete course.

## Protected-frame handling

DRM-protected video may produce a uniform black frame through canvas capture. Such frames are detected from sampled pixel luminance/variance and are not forwarded to the model. The capture path attempts the host screenshot fallback; if that also fails, the frame is returned as unavailable rather than as black evidence. The helper is explicitly included in the isolated Web Viewer script scope.

## Verification boundary

Automated tests cover URL identity, paid-course API contracts, purchase-state distinctions, preview blocking, subtitle request parameters, trusted-host boundaries, and black-frame handling.

These tests do not prove that the current episode can always be resolved from a season page in a real signed-in Obsidian Web Viewer, nor that Electron `capturePage` succeeds for every DRM surface. Keep real Vault acceptance open until an actual paid course is played and the resulting episode identity, subtitle cues, and saved image assets are inspected.


## 登录态与字幕核验补充（2026-12-11）

- 获取购买状态与 `player/v2` 时优先在正在播放的 WebViewer 内执行带 `credentials: include` 的请求；Electron session fetch 仅作为失败回退。避免另一个 session 的匿名 `payed=0` 或空字幕提前结束请求。
- 普通 BV 视频保留官方 view API 返回的视频标题、分P标题与时长；Cheese 保留当前集标题和课程标题。字幕至少要与一个可信媒体标题达到主题共现阈值。
- 缺少可信媒体标题不再视为“仅按时长验证成功”。时长吻合不能证明字幕内容归属；无法验证时拒绝字幕，进入语音补充/错误提示路径。
- Cheese 的字幕重试必须复用初次请求的 `aid+cid`，不能退回空 `bvid`。
