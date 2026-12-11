# Video Margin

Video Margin 是 Obsidian Desktop 视频笔记插件。B 站视频在 Obsidian 官方 Web Viewer 中播放。库内视频优先使用已启用的 Media Extended 文件视图，也可由本插件通过 Obsidian 库资源播放。笔记按媒体播放时间间隔生成。

## 安装与使用

1. 解压 `video-margin-<version>.zip` 到库的 `.obsidian/plugins/`。确认 `video-margin/main.js`、`manifest.json` 和 `styles.css` 与许可目录同级。
2. 在 Obsidian 的「第三方插件」中启用 Video Margin。命令面板选「Video Margin：打开视频」，输入 `www.bilibili.com/video/BV…` 或选库内文件。B 站需要启用 Obsidian 核心插件「网页浏览器」，也可以直接在网页浏览器中打开 B 站视频页面。库内格式取决于 Desktop 的 Chromium 解码支持。
3. 在设置中填写自己的 DeepSeek API Key。配置后点 Fairy 开始跟随，按提示选择或新建目标笔记。B 站沿用官方 Web Viewer 的登录会话。Media Extended 本地视频遇到跨源取音限制时，可从「打开视频」对话框点库内视频旁的音频图标，改用支持取音的库内播放器。
4. 播放器工具栏的秒数控制记录间隔，默认 45 秒。暂停冻结计时，停止跟随结算有效尾段，也可以点「立即记一条」。
5. 在播放器的「设置」中选择悬浮窗的收起时间、收起样式和材质。缺字幕时默认用截图。开启「缺字幕时用语音补充」后，缺字幕的片段最多上传最近约 15 秒播放器音频到 DeepSeek ASR。

安装者只需 Obsidian Desktop。Node.js 和 npm 只用于源码构建。新建笔记的默认目录是 `Video Notes/`。设置页可调整目录、启用按视频标题自动建笔记并配置时间模板。播放器设置内的「预览」使用 Obsidian Markdown 渲染，支持公式和时间链接。已有精确媒体匹配或明确绑定时沿用所选文件。 停止跟随并等待落笔完成后，可在播放器设置内通过「选择笔记」更换绑定。

播放器设置可打开「智能截图间隔」。固定间隔仍是上限，稳定换页可提前结算。关闭「预览显示时间轴」只改变预览，原笔记时间锚和账本保留。

播放器设置可将当前课程链接添加到今天的每日笔记，也可在插件设置中启用首次落笔自动关联。该功能沿用 Obsidian 核心「每日笔记」的目录、日期格式及模板。

## 架构

Video Margin 2.0 采用七层架构，规范文档三份：

- [系统架构](ARCHITECTURE.md)——模块边界、数据模型、状态机、数据流
- [AI 实现约束](IMPLEMENTATION_RULES.md)——代码变更纪律（不遵守不合并）
- [验收标准](ACCEPTANCE.md)——四层测试体系与可量化指标
- [历史验收记录](docs/acceptance-log.md)——0.4.0–0.4.12 各版本证据

### 2.0 链路当前状态

**只有一条写入链路，它不是可选项。** 设置页不再提供"启用/关闭链路"的开关：关掉它不会回到旧做法，只会让跟随一段都写不进来。设置页只显示当前链路状态（已启用 / 未授权 / 装配失败）以及真实可用的操作（处理待记录片段、停止跟随）。

正式库默认拒写：填了库名后该库默认拒绝自动写入，需要单独授权。语音识别补充与旧版一样受「缺字幕时用语音补充」开关控制。

**已解决**：重看同一段的重复写入。实测边界抖动 0.2–1.2 秒（P95 2299ms），
按「同课程 + 同笔记 + 区间重叠率 ≥ 0.90」判重，不靠固定时间阈值，也不改写原始毫秒。
覆盖记录存 `pipeline2/coverage.json`，只在提交成功后写入。

**B 站字幕错取防护**：真实模电课程验收发现，旧校验在缺少可信媒体标题时会退化成“仅按时长放行”，导致与课程无关的电竞解说进入半导体笔记。本轮要求至少有一个可信视频/分P标题并通过主题共现核验；缺少标题或内容不匹配就拒绝该字幕，转入重试/语音补充路径。Cheese 购买状态与 player/v2 请求优先使用当前 WebViewer 登录会话，避免匿名 session 响应覆盖已购状态。

**已解决**：公式凭常识补全。提示词规则之外加了确定性核对——
草稿断言的微分元若在证据里从未出现，替换为 `\cdots`，并在正文原位标"公式已降级"、
同时记进结构化的 `uncertainClaims`。
18 次模型调用实测：原始输出 4 次补全，经核对后 0 次。

**仍待改进**：同一章节内的内容组织（相邻片段偶尔仍会新建近似标题而不是续写）。

当前已落地的模块：

| 层 | 模块 | 职责 |
| --- | --- | --- |
| 契约 | `contracts.js` | 枚举、ID 生成、核心对象校验 |
| domain | `domain/media-timeline.js` | 跳播检测、观看区间并集、覆盖率 |
| domain | `domain/completion-policy.js` | 观看/笔记/学习三维状态判定 |
| domain | `domain/course-context.js` | 概念·公式·例题增量索引 |
| ai | `ai/evidence-builder.js` | 帧选择、时间交错序列、证据边界切分 |
| ai | `ai/response-parser.js` | JSON 解析、截断识别 |
| ai | `ai/retry-policy.js` | 错误分类与退避 |
| ai | `ai/prompts/follow-note.js` | 提示词与版本号 |
| infrastructure | `infrastructure/job-store.js` | 任务持久化与状态机 |
| infrastructure | `infrastructure/asset-store.js` | 截图落盘、哈希去重、配额 |
| note | `note/markdown-assembler.js` | 章节连续性、只追加 |
| note | `note/organize.js` | 安全整理（唯一性校验、差异预览） |
| note | `note/cards.js` | 记忆卡与输出卡 |
| adapters | `adapters/capture-bridge.js` | 采集片段 → Pipeline 入参（秒转毫秒、证据不丢、不猜目标） |
| adapters | `adapters/obsidian-pipeline.js` | 2.0 依赖装配与隔离/正式库判定 |
| adapters | `adapters/fs-store.js` | 真实文件系统持久化 |

运行路径分工：`main.js` 负责组装与生命周期，`follow.js` 产出采集片段，`capture.js` 提供播放器采样。2.0 开启时 `main.js` 只把片段交给 `adapters/capture-bridge.js` 转换后进 Pipeline，不在此文件内实现证据、模型或写入逻辑。整条链上只有 `toMs()` 一处秒→毫秒换算，`range`、`samples`、`subtitles` 共用同一条毫秒时间轴。


### 历史分段试验与验证范围

Obsidian 1.15.1 使用指定 B 站课程 `BV1mL4y1H7oc` 的 58.58–67.24 秒实播样本。18 个采样中，约 63.19 秒的课件画面变更为 10.8% 受影响块，随后保持稳定。用更新后的阈值回放，上一页末帧为 62.68 秒，新页首帧为 63.19 秒，63.69 秒确认，采样到确认相隔约 0.51 秒。该样本用来修正首版过高的阈值。另用《线性代数》`BV1d7wAzsE8V` 第 2 P 的连续板书区间 101.71–135.01 秒回放 44 个有效采样，检测到 0 次切换，相邻采样最大块变化为 1.39%。这些结果描述已核对片段，其他课件版式的误切和漏切仍取决于实际画面。

独立库实测本地视频截帧、PCM 取音、连续写入和公式渲染。正式库的 Obsidian Web Viewer 实测 B 站课程播放、同会话读取到课程字幕、DeepSeek 生成与 Obsidian 公式渲染。另截取该课程约 11 秒音频，经 DeepSeek 官方 ASR 返回语音文字，再与两张截图生成知识笔记。

## 构建和打包

```powershell
npm ci
npm test          # 核心测试；项数与文件数以 node tools/test-counts.cjs 的实测输出为准
npm run build
./package-release.ps1
```

开发构建生成 `dist.main.js`。打包脚本输出 `release/video-margin/` 和安装 ZIP。Release 发布时上传 ZIP，也可上传目录里的 `main.js`、`manifest.json`、`styles.css`。`licenses/` 随 ZIP 分发；手工逐文件安装时也应复制该目录。

打包只纳入清单列出的运行文件和许可证。输出目录存在额外文件时，脚本会停止并保留已有 ZIP。可通过 `-OutputDirectory` 指定新的输出目录。

## 来源

- [Obsidian sample plugin / esbuild](https://github.com/obsidianmd/obsidian-sample-plugin/blob/main/esbuild.config.mjs)
- [BiliNote 字幕模块](https://github.com/JefferyHcool/BiliNote/blob/master/backend/app/downloaders/bilibili_subtitle.py)
- [PySceneDetect 内容差异判定](https://www.scenedetect.com/docs/latest/api/detectors.html)
- [DeepSeek ASR](https://api-docs.deepseek.com/guides/asr/) · [DeepSeek Vision](https://api-docs.deepseek.com/guides/vision/)
- [Apple Materials](https://developer.apple.com/design/human-interface-guidelines/materials) · [liquid-glass-react](https://github.com/rdev/liquid-glass-react) · [shuding/liquid-glass](https://github.com/shuding/liquid-glass)
- [Fairy 眼睛素材](https://github.com/jediliu005/dsh-fairy-zzz-for-jediliu/blob/main/icon.svg) · [Fairy-DSH](https://github.com/Chengzhibense/Fairy-DSH)。许可和修改记录见 `licenses/`。

### 旧版笔记标记

0.4.1 的新笔记使用普通 Markdown。旧笔记中看到 `<!-- vm -->` 时，在当前 Markdown 页运行「Video Margin：备份当前笔记并清理旧版标记」，只处理当前设置的随堂笔记小节。备份位于本库插件的 `_backup/`，片段去重记录在 `note-ledger.json`。
