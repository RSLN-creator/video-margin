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

实测（2026-11-30，Obsidian 1.15.1 / MX 4.2.9）：抓 1381×1529 原图 92ms；缩到 1280×720 后 JPEG 32KB、35ms。

## 架构

```
logic.js             纯函数：时间轴解析/条目 upsert/字幕窗口/WAV 编码（可独立测）
  ↓ build.cjs 内联
main.js              插件壳
  ├─ CaptureAdapter  webview capturePage → canvas 回落
  ├─ MediaAdapter    时间轴·播放态·字幕·来源（兼容 mx-url / mx-file / webviewer）
  └─ ModelAdapter    DeepSeek chat / ASR / TTS
```

`logic.js` 是唯一正本，测试直接 `require` 它；构建时机械内联，避免 Obsidian 不支持插件内相对 `require`。

## 用法

1. 在 Media Extended 里打开视频（或在 Obsidian 内建浏览器打开 B 站页面）。
2. 视图**底部出现胶囊**：左边开关，右边 `◉ 立即记` / `▤ 整理` / `⚙ 设置`。
3. 打开开关 → 播放。每 N 秒自动落一条。
4. 视图**顶部出现灵动岛**：显示「跟随中 · mm:ss」，5 秒后自动缩成小球，点击展开。

暂停播放会自动暂停记录；继续播放接着记。

### 命令

| 命令 | 说明 |
| --- | --- |
| 开关随堂笔记 | 等同于点底部开关 |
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

**兼容既有格式**：MX 原生的 `- ![](img) [15:55](url)` 也能被识别，新条目会按时间插到正确位置（乱序补写实测 `00:05 → 02:00 → 05:00 → 10:00` 正确排序）。

## 设置

| 分组 | 项 |
| --- | --- |
| 发送 | 间隔 15–300s、每次截图数 1–4、是否发送图片 |
| 模型 | `deepseek-flash`（唯一支持视觉）/ `deepseek-v4-pro`；`detail` 取 `low/high/original/auto`；`reasoning_effort` 取 `none/low/high/max` |
| 上下文 | 回传上文条目数 0–10、是否读取字幕 |
| 界面 | 液态玻璃 / 纯色、灵动岛自动收起时长 |
| 其它 | API Key、写完朗读（`stella`/`tide`）、提示词 |

`detail` 与 `reasoning_effort` 是**两个独立参数**，官方取值不同，别混。

## 已知限制

- **webviewer 视图没有关联笔记**：插件会按视频标题在 `Media Notes/` 自动新建一篇。想指定目录在设置里改。
- **B 站字幕拿不到就是空**：`cues` 依赖 MX 已加载该视频的字幕轨；没有字幕时条目只靠画面。
- **整页截图会裁切**：`capturePage` 抓的是整个 webview，含页面边框；插件按 16:9 居中裁切，极端布局可能裁偏。
- **会话状态在内存**：Obsidian 重启后需重新开关，已写入的笔记不受影响。
- **Pro 模型无视觉**：选 `deepseek-v4-pro` 时不会发送截图。

## 开发

```powershell
node test/logic.test.cjs   # 23 项纯逻辑测试
node build.cjs             # 内联 -> dist.main.js
```

部署：把 `dist.main.js`、`manifest.json`、`styles.css` 复制到 `<vault>/.obsidian/plugins/video-margin/`。

## 接口依据

- 视觉：`POST /chat/completions`，`image_url` + `detail`
- 思考：`thinking: {type}` + `reasoning_effort`
- 缓存：默认开启，响应 `prompt_cache_hit_tokens` 可查
- ASR：`POST /v1/tools/asr`，WAV/Ogg，≤8MiB、≤120s
- TTS：`POST /v1/tools/tts`

价格以官方定价页为准。
