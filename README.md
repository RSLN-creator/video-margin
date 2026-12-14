# Video Margin

**把正在看的视频整理成可以在 Obsidian 里复习的笔记。**

Video Margin 是一款面向 Obsidian Desktop 的视频学习插件。播放 B 站或库内视频时，启动跟随，插件会按播放进度收集字幕、必要的画面证据，并调用 AI 生成可继续编辑的 Markdown 笔记。

> **项目状态：公开预览 / 仍在验收中。**
> GitHub Releases 提供可直接安装的 `0.5.0` 预览构建；Obsidian Community 目录尚未上架。`0.5.0` 新增的“按知识点成稿主线”仍是实验能力，默认关闭；真实课程跟随和笔记生成已有测试记录，但最终产品验收尚未关闭。请先备份 Vault，不要直接在唯一的正式笔记库试用。

## 你需要准备什么

- **Obsidian Desktop 1.7.2 或更新版本**。本插件仅支持桌面端。
- **DeepSeek API Key**，用于生成笔记和读取模型能力。
- **B 站视频**：在 Obsidian 内置的 Web Viewer 中打开，并在该页面登录自己的 B 站账号。
- **库内视频**：文件能否播放取决于当前 Obsidian / Electron 环境支持的媒体编码格式。

普通安装和使用不需要 Node.js。只有从源码构建安装包时才需要 Node.js 24、npm 和 PowerShell 7（或 Windows PowerShell）。

## 安装

### 从 GitHub Releases 直接安装（`0.5.0` 及以后）

1. 打开 [Releases](https://github.com/RSLN-creator/video-margin/releases) 页面，下载最新版本的 `video-margin-<版本>.zip`。
2. 保持 Obsidian 关闭。把压缩包解压到目标 Vault 的 `.obsidian/plugins/`，确认路径为 `<Vault>/.obsidian/plugins/video-margin/manifest.json`（压缩包已包含 `video-margin/` 顶层目录）。
3. 重新打开 Obsidian → 设置 → 第三方插件 → 关闭安全模式（或“受限模式”）→ 启用 **Video Margin**。
4. 也可以在 Releases 页面单独下载 `main.js`、`manifest.json`、`styles.css`，手动放进 `.obsidian/plugins/video-margin/`；这些单独附件供 Obsidian 社区目录安装器使用，普通手动安装直接下载 zip 更省事。

也可以使用 **Settings → Community plugins → Browse** 安装更新，但前提是本插件已通过 Obsidian Community 目录审核；审核状态以目录页面为准。使用 BRAT 等测试版插件管理器时，可填仓库 `RSLN-creator/video-margin` 安装 GitHub Release。

### 从源码构建

需要自行构建时：

```bash
git clone https://github.com/RSLN-creator/video-margin.git
cd video-margin
npm ci
npm run build
```

Windows PowerShell：

```powershell
./package-release.ps1
```

macOS / Linux（已安装 PowerShell 7）：

```bash
pwsh -File ./package-release.ps1
```

构建完成后，把生成的 `release/video-margin/` 整个目录复制到目标 Vault：

```text
<your-vault>/
└── .obsidian/
    └── plugins/
        └── video-margin/
            ├── main.js
            ├── manifest.json
            ├── styles.css
            └── licenses/
```

然后在 Obsidian 的 **设置 → 第三方插件** 中启用 Video Margin。若插件没有出现，确认目录名是 `video-margin`，且 `manifest.json`、`main.js` 和 `styles.css` 位于同一层级。

## 第一次使用

1. 在 Video Margin 设置中填写 DeepSeek API Key，并确认模型目录能够正常读取。
2. 在 Obsidian 命令面板运行 **Video Margin：打开视频**，输入 B 站视频链接，或选择 Vault 中的视频文件。
3. 确认视频在 Obsidian 的 Web Viewer / 播放视图中正常播放。B 站账号登录状态沿用该 Web Viewer 的会话。
4. 使用播放器工具栏的跟随控制，或命令面板中的 **Video Margin：开关随堂笔记**，开始跟随。
5. 选择已有课程笔记，或按设置启用自动创建笔记。默认新建目录为 `Video Notes/`，可以在设置里更改。
6. 播放期间可以暂停、恢复或停止。停止后等待当前片段完成写入，再到目标 Markdown 笔记中检查结果。

也可以使用 **Video Margin：选择课程笔记** 更改当前视频绑定的笔记。**Video Margin：跟随诊断** 可复制当前跟随状态，便于排查未采集或未写入的问题。

## 它会收集和发送什么

Video Margin 会把生成笔记所需的内容发送给 DeepSeek API。根据当前设置和视频素材，可能包括：

- 视频标题、分集信息等媒体元数据；
- 当前片段的字幕或从播放器获取的文字转写；
- 已启用图片输入时选取的画面截图；
- 目标笔记的已有内容，用于避免重复并保持章节连续；
- 当开启“缺字幕时用语音补充”时，当前片段附近约 15 秒的音频会发送给 DeepSeek ASR。

请只处理你有权上传和处理的内容。不要把私人课程、个人信息或受版权限制的材料发送给第三方服务，除非你有相应权限。API 使用可能产生费用，具体以 DeepSeek 账户和服务条款为准。**不要把 API Key 提交到 Git 仓库或公开 Issue。**

## 当前能力与边界

| 能力 | 当前说明 |
| --- | --- |
| B 站与库内视频 | 支持从 Obsidian Desktop 的视频视图启动跟随；不同来源的字幕和播放能力会有差异。 |
| 分段笔记 | 按播放区间收集证据，生成内容并追加到目标笔记。 |
| 字幕归属校验 | 对字幕时长和视频标题线索做核验，降低错误字幕写进课程笔记的风险。 |
| 缺字幕语音补充 | 可选 ASR；需要显式开启，并会把音频发送给 DeepSeek。 |
| 课堂截图 | 可按证据选择、裁切并嵌入真实课堂画面。 |
| 外部参考图片 | 搜索、许可检查和下载链路仍在验证中，不应视为稳定可用的默认能力。 |
| 自动整理 / 复习卡 | 部分基础模块存在，但不属于当前 MVP 已验收的核心闭环。 |

AI 生成的笔记仍可能遗漏、误解或错误组织内容。关键公式、数字、引用和结论应对照原视频人工检查。自动化测试通过不代表所有视频和课程都能得到正确笔记。

## 常见问题

**打开视频后没有开始记录**

确认视频已在 Obsidian 内正常播放，并且已通过播放器控制或命令面板启动跟随。可以运行“跟随诊断”查看当前阶段。

**B 站没有字幕或读到的内容不正确**

确认在 Obsidian Web Viewer 内登录 B 站。部分视频可能没有可用字幕；可在设置中按需启用“缺字幕时用语音补充”，并注意音频会发送给 DeepSeek。

**没有生成笔记**

检查 DeepSeek API Key、网络连接、目标笔记是否已绑定，以及当前 Vault 是否已获准自动写入。正式库有额外写入授权保护；第一次使用请在可丢弃的测试 Vault 中完成设置和验证。

**本地视频无法播放或没有声音**

检查当前 Obsidian Desktop / Electron 是否支持该文件的编码格式。扩展名相同不代表媒体编码一定兼容。

## 项目进度与开发文档

- [当前项目状态与验收结论](docs/PROJECT_STATUS.md)：哪些能力已验证、哪些仍未通过人工验收。
- [文档导航](docs/README.md)：规范、产品范围、测试证据和历史实验的索引。
- [MVP 范围与产品目标](docs/mvp-single-track-2026-12-12.md)：当前唯一主线。
- [系统架构](ARCHITECTURE.md)：模块边界与核心数据流。
- [实现和代码规范](IMPLEMENTATION_RULES.md)：变更纪律、数据保护和代码注释标准。
- [验收标准](ACCEPTANCE.md)：自动化测试与真实运行验收的区别。
- [GitHub Issues](https://github.com/RSLN-creator/video-margin/issues)：活跃问题与后续计划。

## 开发者验证

测试用例数量以仓库内的 `node tools/test-counts.cjs` 实时输出为准；不要在文档中手工维护固定总数。完整检查由 `npm run test:core`、`npm run test:future` 和 GitHub Actions workflow 执行。

## 参与反馈

发现问题时，请在 [GitHub Issues](https://github.com/RSLN-creator/video-margin/issues) 提交，并尽量附上：

- Obsidian 版本、操作系统和插件版本；
- 视频来源（可以先去除私人链接）；
- 预期行为与实际行为；
- “跟随诊断”输出和相关错误日志；
- 是否在测试 Vault 中复现。

提交前请移除 API Key、私人笔记正文、个人信息和不应公开的课堂材料。
