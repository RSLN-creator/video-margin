# 付费课程真机验收：能记录，但截图是黑屏（2026-12-10）

环境：正式库 `D:\10_Study\0-Obsidian`，Obsidian 1.15.1，插件 0.4.12 @ `c23ae74`。
样本：付费课程 `ss136679049` 第 4 集 `ep1658776`「电流镜与差分放大电路」。

## 1. 好消息：字幕可用，笔记真的生成出来了

`pipeline2/subtitle-probe.jsonl`：

```json
{"at":"2026-12-10T11:13:10.186Z","key":"bilibili:cheese:ep1658776@ss136679049",
 "status":"available","cues":837,"cheese":true}
```

**837 条字幕，可用。** 这是此前一直无法确认的那一项——之前只有匿名请求
（`need_login_subtitle:true` 且 0 条），现在有登录态下的实证：付费课程有完整字幕。

生成的笔记 `Video Notes/【模电-模拟电子技术基础】零基础 期末速成 全集.md`
（6,081 字节）正文质量可以：讲了参考电阻/参考电流、镜像关系、输出电流 ≈ 参考电流，
公式用 `$$` 渲染，符号用 $I_{\mathrm{REF}}$ / $I_{\mathrm{OUT}}$ 并标注了不确定处。
说明「字幕 → 证据 → 生成」这条链在付费课程上是通的。

## 2. 坏消息：截图全黑

笔记里出现两类症状：

- 「本段两张截图（约 8 秒、23.6 秒）画面均为全黑，无可辨认的文字、公式或图形」
- 「本段未出现可辨认的板书或讲解内容」

落盘帧证据：

| 来源 | 文件 | 尺寸 | 大小 |
|---|---|---|---|
| 付费课程 | `_assets/bilibili_cheese_ep1658776@ss136679049/sha256-5d3e….jpg` | 1280×720 | **5,666 字节，纯黑** |
| 普通视频 | `_assets/bilibili_BV1FWCvzdE7p_p1/*.jpg` | 同规格 | 76,038 / 98,801 / 134,796 字节 |

## 3. 根因

付费课程走 SSP/DRM。Chromium 对受保护视频帧，在 `canvas.drawImage(video)`
时**只画黑**——这是平台行为，不是 canvas 抛错、也不是权限问题。

而 `capture.js:snapshot()` 原来的提前返回是：

```js
if (!data || data.dataUrl || !options.frame || …) return data;
```

黑图也是**合法的 dataUrl**，所以提前返回直接命中，本应兜底的
`contents.capturePage()` 分支**从未执行**。

## 4. 修法（已实现，待复验）

`capturePage()` 截的是合成后的屏幕内容，能拿到 DRM 帧——这也是本项目
2026-11-30 已实测可行的路径（原图 1381×1529 / 92ms，缩放 1280×720 / 32KB JPEG）。

- `isBlankCanvas()`：采样 24×24，`均值 < 12 且极差 < 10` 判纯黑。
  用像素统计而不是文件大小（尺寸/质量一变大小就漂）；
- `describeFrame()` 输出 `blank`；
- `snapshot()` 只在「有 dataUrl 且非纯黑」时提前返回，否则走 `capturePage`；
- `capturePage` 仍黑 → `dataUrl: null` + `captureFailed`：宁可标记无画面，
  也不把黑图当证据发出去（否则模型会写满"画面全黑"）。

`capture-bridge` 已有 `if (!frame?.dataUrl) continue;`，null 会被跳过。

## 5. 未完成的验证

**capturePage 在付费课程上能否真拿到画面，尚未复验。** 需要重跑一次跟随，
观察新的 `_assets/bilibili_cheese_…/` 帧：

- 若新帧 > 30 KB 且非黑 → 修复成立；
- 若仍黑 → 说明 Electron 的 capturePage 对 DRM 面也保护，需要退到
  系统级截屏（Windows Graphics Capture / PrintWindow），那是更大的改动。

判断方法（不必开图）：

```powershell
Get-ChildItem "D:\10_Study\0-Obsidian\Video Notes\_assets\bilibili_cheese_ep1658776@ss136679049" -File |
  Select-Object Name, Length, LastWriteTime
```

## 6. 附带确认的既有行为

- 付费课程的分集身份已带季号（`ep1658776@ss136679049`），课程归组生效；
- 但目标笔记仍是**根目录**的 `【模电…全集】.md`，不是新结构下的
  `模电期末速成/…`——因为这篇笔记在这次改动**之前**就已绑定（`noteBindings`
  记着旧路径）。新结构只对**新绑定**生效，旧笔记不会自动搬家。
  要不要迁移旧笔记，需要用户决定。
