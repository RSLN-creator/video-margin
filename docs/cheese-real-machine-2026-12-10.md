# 正式库真机验收（2026-12-10）

环境：正式库 `D:\10_Study\0-Obsidian`，Obsidian 1.15.1，插件 0.4.12 @ `9e27b21`。
样本：付费课程 `ss136679049`（模电期末速成，9 集），当前播放第 4 集 `ep1658776`「电流镜与差分放大电路」。

## 1. 已确证（有直接证据）

| 项 | 结论 | 证据 |
|---|---|---|
| 新版已部署 | 是 | 部署 `main.js` SHA `D73D7F6F…`，与构建产物逐字节一致；906,699 字节 |
| 新版已加载运行 | **是** | 「打开视频」输入框占位符实读为 `https://www.bilibili.com/video/BV… 或 /cheese/play/ss...`；旧版只有 `BV…` |
| 插件无启动异常 | 是 | DevTools 控制台「无错误」，145 条消息中 0 error |
| 付费课程身份解析 | 是 | `videoKey('/cheese/play/ep1658776')` → `bilibili:cheese:ep1658776`（真实模块执行） |
| 付费课程参数拉取 | 是 | 真实 API `cheeseParams` 返回 `aid=114365936176944, cid=29508174202, title='电流镜与差分放大电路', index=4, payable=true` |
| 付费课程页面可播放 | 是 | 截图显示课程页正常渲染、「已购完·共9课时」、时长 31:39 与接口 `duration=1899` 相符 |
| 普通视频不受影响 | 是 | `BV15d6EYSEKa` 真实 view 接口返回 21 个分P |

## 2. 未能确证（关键缺口）

**字幕是否可取：未判定。**

匿名请求 `player/v2?aid=&cid=` 返回 `code:0` 但 `subtitles: []`，且 `need_login_subtitle: true`。
这只能说明"需要登录态"，**不能**推断登录后有无字幕。

登录态只存在于 Obsidian webview 的 cookie 里。本轮多次尝试在真机上触发字幕获取，均未成功：

| 尝试 | 结果 |
|---|---|
| DevTools 控制台执行探测脚本 | 控制台可打开、「无错误」可读，但与主窗口争焦点导致坐标换算反复失败，脚本已发出却读不回输出 |
| 「打开视频」输入付费课程链接 | 输入框获得焦点但程序化输入不生效（剪贴板与 Unicode 输入都被吞），无法提交 |
| 命令 `capture-once` / `dump-subtitles` | 被 `checkCallback` 拒绝——`when()` 要求**活动视图是媒体视图**，而焦点在 B 站 webview 里时拿不到 |
| advanced-uri 执行上述命令 | 同上，仍是"无活动媒体视图" |

结论：**付费课程能否取到字幕，必须在一次真正开启的跟随中才能判定**，本轮未完成。
这条结论已写成代码里的持久诊断（`subtitle-probe.jsonl`），下次只要真跑一次跟随就会留下记录。

## 2.1 本轮为此新增的诊断（已部署）

`main.js` 的 `recordSubtitleOutcome()` 在每次 `ensureSubtitles()` 之后追加一行到
`<vault>/.obsidian/plugins/video-margin/pipeline2/subtitle-probe.jsonl`：

```json
{"at":"…","key":"bilibili:cheese:ep1658776","status":"login","cues":0,"cheese":true}
```

`status` 区分 `available` / `empty` / `login` / `error`——**`login` 与 `empty` 的处置方向完全相反**：
前者要用户登录，后者说明这集确实没字幕、只能走 ASR。这条诊断让下次不必开控制台猜。
文件按 200 行截断；写入失败不影响字幕获取本身。

## 3. 当前正式库状态

- 插件版本 `0.4.12`，`pipeline2: true`，`visualAssets: true`，`asrFallback: true`。
- `job-store.json` 现存 21 条任务，全部 `committed`，**无一条含 cheese 身份**——
  证明付费课程从未成功完成过一次完整跟随。
- 最近一条 note binding 仍是《白色相簿》那门普通视频。

## 4. 下一步（按价值排序）

1. **在 Obsidian 控制台执行 `_diag/probe-cheese-in-obsidian.js`**（脚本已写好），
   一次拿到：身份 / 参数 / 字幕条数 / 时长四项真实结果。这是唯一能判定字幕的方式。
2. 若字幕为 0，确认 ASR 路径对付费课程可用（音频来自 webview，同样依赖登录态）。
3. 用 21 个分P的普通视频 `BV15d6EYSEKa` 做一次完整 Follow，产出可读笔记。

## 5. 不要据此宣称

- 不要宣称"付费课程已支持"——身份与参数通了，但**字幕与端到端未验证**。
- 不要宣称"笔记质量在付费课程上可用"——没有任何一次真实生成。
- 不要宣称"分集校正可用"——整季页仍退回第一集（`biliPlayedCid` 在 cheese 页的结构未实测）。
