# Video Margin 架构（0.7.0 单主线）

本文只描述当前工作树中**被生产入口 require 可达**的代码。测试项数以 `node tools/test-counts.cjs` 为准，本文不手抄测试总数。

## 1. 当前架构

### 1.1 唯一生成路径

`main.js onload → start → startCourseFlow → ObsidianCourseFlow.startBinding → CourseFlowEngine.start/follow/checkpoint/finalize`。

旧 `FollowSession`、`PipelineCoordinator`、`ObsidianPipeline`、旧 job/asset/coverage store、旧 rollup 与旧设置页已从源码树删除（仍可从 Git HEAD 找回），不再存在任何运行时装配入口。

### 1.2 入口与界面

- `main.js`：Obsidian 插件壳、会话/浮层、命令、播放采样、ASR 回退宿主、预约与复习卡入口。
- `views/home-view.js` + `ui/home-model.js`：Home 最近学习/继续播放/课程整理状态/复习；只读新 course-flow engines。
- `player.js`、`capture.js`、`glass.js`、`scene.js`、`ui/toolbar-layout.js`、`ui/note-preview.js`：播放器、截图/音频捕获基础、浮层 UI。
- `ui/settings-tab-v2.js` + `ui/settings-schema.js`：v2 五页设置与当前默认键。

### 1.3 新课程流应用层

- `application/course-flow/engine.js`：知识点知识地图、证据账本与 disposition、随堂草稿、预算/预留、完成判定、成稿/待确认/待更新状态机。
- `application/course-flow/note-ownership.js`：草稿/用户文本所有权、合并与 CAS 写入边界。
- `application/course-flow/store.js`：版本化单课快照持久化。
- `application/course-flow/asr-bootstrap.js`：无字幕时的 ASR 证据收集（真实 PCM 时间片→WAV、按预算发送、返回 cues/ranges/失败与估算费用）。

### 1.4 AI 与领域

- `ai/course-flow.js`：先结构大纲、后有界分批路由的结构化模型调用与解析；预算来自 `ai/model-request-config.js`。
- `ai/model-request-config.js`、`ai/model-capabilities.js`：任务预算与模型能力。
- `domain/knowledge-map.js`、`domain/evidence-ledger.js`：可稳定引用的知识点与证据版本。
- `domain/audio-evidence.js`：WAV 编解码、PCM 切片、可听性/区间校验；被 ASR Bootstrap 直接使用。
- `domain/course-context.js`、`domain/completion-policy.js`、`domain/record-interval.js`、`domain/subtitle-verify.js`、`domain/media-timeline.js`：正文上下文重建、复习日期、间隔约束、字幕校验与时间线工具。

### 1.5 适配器与存储

- `adapters/obsidian-course-flow.js`：新引擎与 Vault/模型/笔记/备份端口之间的适配；正式库写入保护；清理仅删除已退役旧文件，不碰活跃账本。
- `adapters/obsidian-media.js`：B 站/cheese/库内视频元数据、字幕读取与真实分P刷新（`refreshPlayedPart`）。
- `adapters/obsidian-model.js`：DeepSeek chat/ASR/连接探测与 usage 记账；ASR 只接收 WAV。
- `adapters/obsidian-capture.js`：Obsidian 侧取帧/音频适配。
- `adapters/obsidian-secrets.js`：系统 SecretStorage 与回退方法。
- `infrastructure/playback-checkpoint-store.js`：本地视频续播记录。
- `note-ledger.js`、`note-presentation.js`、`note/cards.js`、`note/study-units.js`：受管笔记账本、时间轴展示、复习卡与学习单元。

### 1.6 播放与 ASR 数据流

1. `bindSource` 获取标题/课程名、绑定目标笔记并读取平台字幕。
2. `startCourseFlow`：有字幕→preflight/startBinding；无字幕且 `asrFallback !== false`、模型支持 ASR 且有 Key→`startAsrFallback`。
3. `sampleAsrSession` 先刷新真实分P，再取播放快照与音频；`AsrBootstrapSession` 只对实际捕获的 PCM 按窗口切片，发送真实 WAV，记录来源 `asr` 的 cues 与实际转写 ranges。
4. 自然结束/手动停止：flush 尾段→用成功转写启动正常新课程流 preflight/engine→把转写 ranges 标为 watched→停止并 finalize。部分失败或预算触顶如实提示。
5. ASR 估算费用作为 `priorSpent` 传入文本引擎，共用本课 soft cap；无可用转写时明确失败，不造假 cue。

### 1.7 写入与所有权边界

- 正文提交经 `CourseFlowEngine → notes.commit`（适配器内部版本化/CAS/备份）；宿主单点 UI 编辑 helper 使用 `vault.process`，不得绕过账本乱写。
- 草稿由引擎/所有权模块管理；用户改过的草稿在自动成稿时进入待确认，显式替换/保留后才移动。
- 用户 Markdown、已有笔记备份与设置绑定删除路径保持独立；不删除正式库用户内容。

### 1.8 测试、构建与历史档案

- `node tools/gates.cjs`：核心/future 测试、构建、空 catch、统计表、文档计数门禁。
- `build.cjs`：把当前入口与其可达依赖打包成 `dist.main.js`；不再包含已退役旧模块。
- `tools/` 只保留验证/构建守卫与 ASR 真机探针；旧 golden-set/eval/视觉/一次性质检脚本已删除。
- `docs/` 中历史实验记录是只读证据；当前状态以 README、本文件、ACCEPTANCE、IMPLEMENTATION_RULES、docs/PROJECT_STATUS 为准。
