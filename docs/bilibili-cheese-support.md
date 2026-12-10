# B 站付费课程（cheese / pugv）支持现状

实测时间：2026-12-09。样本：`https://www.bilibili.com/cheese/play/ss136679049`（【模电/模拟电子技术基础】零基础 期末速成 全集，9 集）。

## 1. 当前不支持，且失败形态是静默降级

`logic.videoKey()` 只识别两类 B 站标识：

| 输入 | 输出 | 判定 |
|---|---|---|
| `/video/BV15d6EYSEKa/` | `bilibili:BV15d6EYSEKa` | 正确 |
| `/cheese/play/ss136679049` | `bilibili.com/cheese/play/ss136679049` | **错误** |
| `/cheese/play/ep1658773` | `bilibili.com/cheese/play/ep1658773` | **错误** |

错误点：`videoKey` 的通用分支（`logic.js:850-864`）把任何未命中 BV/av 的 URL 归一成 `host+path`，**不带 `bilibili:` 前缀**。

这个前缀不是装饰。`adapters/obsidian-media.js:323` 用 `meta.video?.startsWith('vault:')` 区分本地视频，`biliSubtitle()` 用 `key.startsWith('bilibili:')` 决定是否走字幕链路（`:590`）。缺前缀的直接后果：

- `biliSubtitle()` 返回 `status('empty')`，不会报错，用户只看到"这门课没有字幕"。
- `biliParams()`（`:542-553`）先匹配 `BV` 号，拿不到直接返回 `null`。
- 笔记照建（`notePathFor` 能跑通），覆盖索引照记，但**没有任何字幕、语音证据**。
- 课程完成判定照跑，覆盖率靠画面采样——即"笔记能生成，但内容质量与字幕链路完全不同"。

## 2. 接口实测

### season 接口可用

```
GET https://api.bilibili.com/pugv/view/web/season?season_id=136679049
→ code=0, title=【模电/模拟电子技术基础】零基础 期末速成 全集, episodes=9
```

`ep_id` 也能反查（`season?ep_id=1658773` → 同一个 season）。

### 单集字段（关键）

```json
{
  "id": 1658773,          // ep_id，用于 /cheese/play/ep{id}
  "aid": 114365936175920, // 数字 aid
  "cid": 29508174271,     // 播放 cid
  "bvid": "",             // 空字符串——season 接口不给 bvid
  "title": "引言与电路基础知识复习",
  "duration": 4168,
  "index": 2,
  "page": 1,
  "playable": true,
  "episode_can_view": true,
  "label": "部分试看",
  "preview_toast": "试看5分钟，购买后观看完整视频"
}
```

注意 `label: "部分试看"` 与 `preview_toast`：**未购买时只有试看片段**。判定是否已购要用 `playable` 与 `episode_can_view`，不能只看 `code === 0`。

### player/v2 有 BV 号，但普通 view 接口查不到

`player/v2?aid=114365936175920&cid=29508174271` 返回：

```json
{ "aid": 114365936175920, "bvid": "BV1SR5tzJEQU", "cid": 29508174271,
  "need_login_subtitle": true,
  "subtitle": { "subtitles": [] },
  "pugv": { "watch_status": 1, "pay_status": 2, "season_status": 1 },
  "preview_toast": "为创作付费，购买观看完整视频|购买观看" }
```

但 `web-interface/view?bvid=BV1SR5tzJEQU` → **`code=-404 啥都木有`**。

结论：**付费课程的 BV 号不能走普通 view 接口**。字幕必须走 `player/v2?aid=&cid=`，且 `need_login_subtitle: true` 说明需要登录 cookie（webview 里用户已购，cookie 是现成的）。

### 字幕数量

未登录请求返回 `subtitles: []`（0 条）。这**不能**证明课程无字幕——`need_login_subtitle` 为 true，必须带真实登录态复测。

## 3. 实现路线（未实施）

最小改动集：

1. `logic.videoKey()` 增加 cheese 分支，识别 `/cheese/play/ss(\d+)` 与 `/cheese/play/ep(\d+)`，输出 `bilibili:cheese:ss136679049` / `bilibili:cheese:ep1658773`。**必须带 `bilibili:` 前缀**，否则下游三条判定全错。
2. `adapters/obsidian-media.js:biliParams()` 增加 cheese 分支：season/ep 接口 → `{aid, cid, title, duration}`，不走 `web-interface/view`。
3. `biliSubtitle()` 的 `player/v2` 改用 `aid+cid` 查询（现有 BV 分支保留）。
4. `biliPlayedCid()` 的 `__INITIAL_STATE__` 解析需实测 cheese 页面结构（普通视频用 `st.videoData.pages`，cheese 可能是 `st.epInfo` 或存在 `st.pugv`）。**未实测**，不能照搬。
5. 已购判定：`playable` / `episode_can_view` 为 false 时明确报"需要购买"，而不是静默降级成"无字幕"。

## 4. 未知项（不得当作已验证）

- cheese 页面的 `__INITIAL_STATE__` 实际结构：未在真机读取。
- 带登录 cookie 时字幕条数：未测。
- cheese 视频的画质/采样是否与普通视频同一套 webview 播放器：未测。
- 未购买的试看集是否应允许生成笔记：产品决策，需你定。
