# Video Margin

Obsidian 本地插件：边看视频边自动记笔记。截图取自 **应用内播放器本身**，不打断播放；正文由 **DeepSeek 官方接口**按时间轴写入。

## 为什么这样做

| 难点 | 做法 |
| --- | --- |
| B 站视频在 `<webview>` 独立进程里，主文档拿不到 `<video>` | 用 `@electron/remote` 取该 webview 的 `webContents`，调 `capturePage()` 直接抓像素 |
| 截图会打断播放？ | **不会**。实测 92ms 出图，`capturePage` 不碰播放状态 |
| 本地视频没有 webview | 回落 `canvas.drawImage(video)` |
| 字幕在跨域 iframe 里 | 三级回落：MX 渲染的 cue 节点 → `<track>` → webview 内 `textTracks` |
| 截帧想「比播放快」 | 1Hz 采样进环形缓冲，到点取窗口内的帧；**全程不 seek** |
| 笔记在哪？ | 全库按 `video` frontmatter 的 BV 号匹配，和 Media Extended 用**同一篇** |

实测（2026-11-30，Obsidian 1.15.1 / MX 4.2.9）：抓 1381×1529 原图 92ms；缩到 1280×720 后 JPEG 32KB、35ms。

## 架构

```
logic.js             纯函数：时间轴解析/条目 upsert/字幕窗口/WAV 编码/密钥判定/预检（可独立测）
glass.js             Liquid Glass：canvas 位移图 + 高光图 + SVG feDisplacementMap
  ↓ build.cjs 内联（带符号校验）
main.js              插件壳
  ├─ CaptureAdapter  webview capturePage → canvas 回落
  ├─ MediaAdapter    时间轴·播放态·字幕·来源·笔记归属
  ├─ Secrets         Obsidian 官方密钥库
  └─ ModelAdapter    DeepSeek chat / ASR / TTS
```

`logic.js` / `glass.js` 是唯一正本，测试直接 `require`；构建时机械内联，避免 Obsidian 不支持插件内相对 `require`。

`build.cjs` 会校验 `main.js` 里每个 `L.xxx` / `GLASS.xxx` 都在内联导出里 —— 漏一个就构建失败，不会拖到运行时才 `TypeError`（有回归测试 `test/build.guard.test.cjs` 守着）。

## 用法

1. 在 Media Extended 里打开视频（或在 Obsidian 内建浏览器打开 B 站页面）。
2. 视图**顶部浮层**：`眼睛开关 · 状态 · 间隔步进 · 立即记 / 整理 / 设置`。
3. 点眼睛 → **先预检**（密钥、模型视觉能力、笔记文件、5s 连通性），通过才开始跟随，同时把笔记在右侧打开。
4. 播放。每 N 秒自动落一条。暂停自动暂停，继续播放接着记。

工具栏按可用宽度分级收起（`full / compact / tight / mini`），分栏变窄也不会溢出被裁。

### 命令

| 命令 | 说明 |
| --- | --- |
| 开关随堂笔记 | 等同于点眼睛 |
| 立即记一条 | 手动补一条 |
| 写入整段字幕 | 把全文字幕落到 `## 全文` |
| 整理本篇笔记 | 让模型去重、统一结构。**只在你点按钮时跑**，不会自动 |
| 测试 DeepSeek 连接 | 验证 Key，并显示缓存命中 |

## 生成的笔记

```markdown
- **07:20** [跳转](https://www.bilibili.com/video/BV1xx?t=440) · <!-- vm -->
  放大电路静态工作点的设置，偏置电阻 $R_b$ 决定 $I_b$。
  - 板书：$V_{CC} = 12\text{V}$，$R_b = 300\text{k}\Omega$
  | 量 | 符号 | 单位 |
  | --- | --- | --- |
  | 基极电流 | $I_b$ | μA |
```

条目以 `- **mm:ss**` 开头、正文缩进两格、带 `<!-- vm -->` 标记。

**和手动截图混排**：MX 原生的 `- ![](img) [15:55](url)` 与 AI 条目一起按秒数排序。实测把 `00:30`、`15:00` 乱序插进一篇带 7 张手动截图的笔记，结果是 `00:30 → 01:03 → 02:26 → 05:35 → 07:39 → 10:06 → 12:38 → 15:00 → 18:42 → 21:43`，手写正文与 frontmatter 全部保留。

## 设置

| 分组 | 项 |
| --- | --- |
| 密钥 | 存入 Obsidian 密钥库（`app.secretStorage`），只显示 `sk-••••••••xxxx`，可更换/清除/测试 |
| 发送 | 间隔 15–300s、每次截图数 1–4、是否发送图片 |
| 模型 | `deepseek-flash`（唯一支持视觉）/ `deepseek-v4-pro`；`detail` 取 `low/high/original/auto`；`reasoning_effort` 取 `none/low/high/max` |
| 上下文 | 回传上文条目数 0–10、是否读取字幕 |
| 界面 | 液态玻璃 / 纯色 |
| 其它 | 写完朗读（`stella`/`tide`）、提示词 |

`detail` 与 `reasoning_effort` 是**两个独立参数**，官方取值不同，别混。

### 密钥

存在 Obsidian 官方密钥库（系统级加密），**不写进 `data.json` 明文**。旧版本的明文 `apiKey` 在 `onload` 时自动迁入密钥库并抹掉；写入后立刻回读校验，不一致当场报错，不会「填了却用不了」。

若本机不支持加密密钥库，会回落明文并在设置页明确警告，不假装加密。

## 液态玻璃

不是 `backdrop-filter: blur()`。真玻璃需要：

- **边缘折射**：canvas 逐像素算圆角矩形有符号距离，按 squircle 高度剖面 `y = (1-(1-x)^4)^(1/4)` 求法线，把位移方向编码进 R/G 通道，用 `feDisplacementMap` 通过 `backdrop-filter: url(#id)` 弯折背景
- **真色散**：R/G/B 三路 `feDisplacementMap`（scale 差 ±aberration）再 `screen` 合成
- **可动画的折射强度**：`GLASS.setScale()` rAF 补间 —— 指针进入 26→34、按下 34→44、松开弹回；改的是背景弯折，不是把盒子翻倍
- **材质**：3px 上缘细高光 + 内缘发丝环 + 外投影分离 + 指针跟随光斑 + ≤1.2° 视差倾斜

固定深玻璃 + 白字：浮层压在视频上，背后可能是白板书也可能是黑场景，靠采样背景亮度选深浅会把深色视频误判、深字压深底。Apple 在内容上方悬浮工具栏同样固定深色。

## 已知限制

- **整页截图会裁切**：`capturePage` 抓的是整个 webview，含页面边框；插件按 16:9 居中裁切，极端布局可能裁偏。
- **B 站字幕拿不到就是空**：`cues` 依赖已加载的字幕轨；没有字幕时条目只靠画面。
- **会话状态在内存**：Obsidian 重启后需重新点眼睛，已写入的笔记不受影响。
- **Pro 模型无视觉**：选 `deepseek-v4-pro` 时不会发送截图。
- **同视频多篇笔记合并**：匹配到多篇时按 `mx-uid` > `video` BV 号 > `duration` 有值 > 有 `title` 打分取最高，不会自动合并重复笔记。

## 开发

```powershell
node test/logic.test.cjs        # 31 项纯逻辑测试
node test/build.guard.test.cjs  # 构建防线回归
node build.cjs                  # 内联 -> dist.main.js
```

部署：把 `dist.main.js`（改名 `main.js`）、`manifest.json`、`styles.css` 复制到 `<vault>/.obsidian/plugins/video-margin/`。

## 素材来源

工具栏录音按钮的眼睛图形来自 [dsh-fairy-zzz-for-jediliu](https://github.com/jediliu005/dsh-fairy-zzz-for-jediliu) 的 `icon.svg`（MIT，Copyright 2026 Chengzhibense）；上游 Fairy-DSH 采用 Apache-2.0。Fairy / 绝区零 的角色与商标归原权利人所有，此处仅本机个人使用。

## 接口依据

- 视觉：`POST /chat/completions`，`image_url` + `detail`
- 思考：`thinking: {type}` + `reasoning_effort`
- 缓存：默认开启，响应 `prompt_cache_hit_tokens` 可查
- ASR：`POST /v1/tools/asr`，WAV/Ogg，≤8MiB、≤120s
- TTS：`POST /v1/tools/tts`

价格以官方定价页为准。
