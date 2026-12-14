# Video Margin

**把正在看的视频整理成可在 Obsidian 里复习的知识点笔记。**

Video Margin 是面向 Obsidian Desktop 的视频学习插件。当前源码版本为 `0.7.0`（开发分支；尚未创建对应 GitHub Release，正式发布状态以 Repo Release 为准）。

## 当前主线

只有一条生成路径：**新课程知识地图引擎**。

1. 打开 B 站视频（Obsidian Web Viewer）或库内视频，选择/自动创建课程笔记。
2. 点击跟随。插件刷新真实分P身份，并优先读取平台字幕。
3. 没有平台字幕时，默认启用 **ASR 语音转写回退**：仅将实际播放且在录的音频按约 20 秒窗口切片为 WAV，发送给 DeepSeek ASR；不生成假字幕或词级时间戳。可在设置中关闭。
4. 新引擎先用字幕/转写建立知识点结构，再按播放节奏将证据路由到知识点、生成随堂草稿，并在自然结束或手动整理时成稿、总结与备份。
5. 复习卡由用户命令触发，从已完成笔记重建上下文并写到独立复习卡文件，不进入自动成稿链。

## 你需要准备

- Obsidian Desktop `1.7.2+`（仅桌面端）。
- DeepSeek API Key（生成笔记、ASR 均可能计费）。
- B 站视频：在 Obsidian Web Viewer 打开并登录自己的 B 站账号；部分视频无可用字幕。
- 库内视频：能否播放取决于当前 Electron/Obsidian 支持的编码。

## 设置（v2 单主线）

- **通用**：正式库写入保护、记录间隔、智能知识点整理、无字幕时用 ASR。
- **AI 与预算**：API Key 保存/清除、当前模型、本课费用上限。ASR 与文本建图/成稿共用同一本课上限；触顶停止发送新音频/生成请求，已得证据保留。用户填 `0` 时自动取估算上界。
- **笔记**：保存目录、是否显示随堂草稿、是否完播自动成稿。
- **视觉**：本版成稿为纯文字，不截图、不联网搜图，因此没有无效的配图开关。这是 0.7.x 阶段性范围，不代表原图文结合/课堂截图 MVP 已完整交付；R4a 将按新服务接口恢复真实课堂视觉证据。
- **高级**：备份恢复、版本、运行诊断。

## 费用与数据

- 字幕视频发送课程元数据、字幕证据与必要上下文给 DeepSeek 生成/路由模型。
- 无字幕且开启 ASR 时，音频片段会发送给 DeepSeek ASR；界面与设置均有费用提示。
- ASR 费用由现有 `addUsage/speechCost` 记账，并在发送前按上限估算做本课预算闸门；实际账单以服务商为准。
- 密钥只保存在本机 Obsidian 密钥存储或回退的 `data.json`，不要提交到 Git 或公开 Issue。

## 已知边界（如实说明）

- **真实付费 ASR 与真实无字幕视频音频捕获尚未完成真机验收**；当前有确定性单测和宿主 wiring 集成测试，不等于真机通过。
- 首版 ASR 是“播放期转写，结束/手动停止时成稿”，不提供实时 ASR 草稿；无任何有效语音识别结果时会明确失败，不编造内容。
- 本版没有课堂截图、外部搜图、OCR、语义时间线、旧任务恢复/rollup 等旧能力；这些旧源码及一次性探针已退役到 Git 历史，不应宣传为可用。
- AI 生成的笔记可能遗漏或误解，关键公式、数字、引用请对照原视频人工检查。

## 从源码验证

需要 Node.js 24（仅源码构建需要）：

```bash
npm ci
node tools/gates.cjs
npm run build
```

`gates.cjs` 运行核心/future 测试、构建、空 catch 检查、统计表检查和文档计数闸门。项数以 `node tools/test-counts.cjs` 为准。

构建产物为根目录 `dist.main.js` 与 `release/`。安装时把 `release/video-margin/`（`main.js`、`manifest.json`、`styles.css`、`licenses/`）复制到目标 Vault 的 `.obsidian/plugins/video-margin/`，重启 Obsidian 后启用。正式库有额外写入授权保护。

## 文档

- [架构](ARCHITECTURE.md)：当前活跃模块、调用链与数据边界。
- [验收](ACCEPTANCE.md)：已验证项、未验证项与验收清单。
- [实现规则](IMPLEMENTATION_RULES.md)：修改代码时不可破坏的边界。
- [项目状态](docs/PROJECT_STATUS.md)：当前工作树状态与剩余风险。
- [0.7.x 后续路线](docs/plans/0.7.0-next-phase-plan.md) 与 [计划评估](docs/plans/0.7.0-plan-assessment.md)：继承 #233/#117 历史真实产品基线；R1a（无模型费用环境/打开）→ R1b（授权文本生成）→ R2 ASR → R3 五类真实课程；统一费用授权，R4 按新服务接口恢复核心视觉证据与复习闭环。当前仅规划，R1a 尚未执行。
- `docs/` 中带日期/阶段前缀的文件多数是历史证据，提到旧 pipeline/视觉/评估不代表当前可用。

## 许可

见 [LICENSE](LICENSE) 与 `licenses/`。
