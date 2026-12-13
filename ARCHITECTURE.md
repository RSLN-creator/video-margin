# Video Margin 2.0 · 系统架构

> 本文定义模块边界与架构约束，不是当前产品状态仪表盘。
> §1.2 与 §1.3 的实现状态表是历史架构盘点快照，不代表 2026-12-12 的真实验收状态；当前能力、未完成项和人工验收门禁以 [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) 为准。
> 历史验收记录在 [`docs/README.md`](docs/README.md) 中索引，不再追加到本文。

## 0. 基线

| 项 | 值 |
| --- | --- |
| 历史架构迁移基线 | `0effa368d2a333b025ae48d0c16364c2e39fe12e`（仅用于追溯迁移起点，不是当前 `main`） |
| 插件版本字段 | 以 `manifest.json` 为准；当前状态快照见 [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) |
| 运行时 | Obsidian Desktop 1.7.2+，Electron / Chromium |
| 语言与构建 | CommonJS + esbuild（`build.cjs`），不引入 React、向量库、自建播放器 |
| 测试 | `npm run test:core` 是发布门槛，`test:future` 不计入门槛。两者的项数与测试文件数一律以 `node tools/test-counts.cjs` 的实测输出为准——本文不写具体数字，因为手抄值会随测试增长漂移（曾漏算一整组），且 CI 会拦手抄 |

分层迁移是**渐进的**：新代码进入新目录，旧文件在功能真正被替换时才收缩。不以 `main.js` 行数作为完成标准。

## 1. 七层架构

```
┌─────────────────────────────────────────────┐
│ 1. Obsidian Plugin Host        main.js      │  入口、生命周期、命令、设置、视图注册
├─────────────────────────────────────────────┤
│ 2. UI Presentation             ui/          │  工具栏、状态、预览、复习面板、玻璃渲染
├─────────────────────────────────────────────┤
│ 3. Application Coordinator     application/ │  跟随流程、任务队列、笔记提交、进度
├─────────────────────────────────────────────┤
│ 4. Learning Domain             domain/      │  时间轴、证据、课程上下文、完成策略
├─────────────────────────────────────────────┤
│ 5. AI Pipeline                 ai/          │  上下文构建、提示词、解析、重试
├─────────────────────────────────────────────┤
│ 6. Infrastructure              infrastructure/ │ 任务存储、附件存储、账本、备份
├─────────────────────────────────────────────┤
│ 7. Host Adapters               adapters/    │  Obsidian API、播放器、字幕、采集
└─────────────────────────────────────────────┘
```

依赖方向**只向下**。第 4 层（domain）与第 5 层（ai）**不允许**依赖 Obsidian、DOM、网络。

### 1.1 三条硬边界

1. **`main.js` 只做组装**。提示词、模型请求、Markdown 拼接、队列恢复、截图落盘、进度算法、UI 事件处理都不得写在里面。允许的形态：

   ```js
   class VideoMarginPlugin extends Plugin {
     async onload() {
       this.adapters = createAdapters(this.app);
       this.services = createServices({ app: this.app, adapters: this.adapters, settings: this.settings });
       this.registerCommands(); this.registerViews(); this.registerSettings();
     }
     onunload() { this.services?.shutdown(); }
   }
   ```

   `onunload()` 不假定异步清理一定会完成；所有清理必须同步启动、可重入。

2. **`domain/` 不依赖 Obsidian**。完成策略接收普通对象，不读 `app.workspace`：

   ```js
   evaluateCompletion({ durationMs, watchedRanges, naturallyEnded, pendingJobs, failedJobs })
   ```

3. **`ui/` 不直接调模型、不改账本**。工具栏点击调用 `followController.start()`，不 `fetch()`、不 `ledger.jobs.push()`。UI 只订阅服务发布的状态。

### 1.2 已落地模块

状态列分三态，**不得合并**——"有测试"不等于"在跑"：

- `已实现`：代码存在且通过测试
- `已接线`：真实运行链路调用它（`main.js` / `follow.js` 直接使用）
- `已实机`：在 Obsidian Electron 里跑过真实课程

| 层 | 文件 | 职责 | 已实现 | 已接线 | 已实机 |
| --- | --- | --- | --- | --- | --- |
| 契约 | `contracts.js` | 枚举、ID 生成、五个核心对象校验 | ✅ | ❌ | ❌ |
| domain | `domain/media-timeline.js` | 跳播检测、观看区间并集、覆盖率 | ✅ | ❌ | ❌ |
| domain | `domain/completion-policy.js` | 三维状态判定（观看/笔记/学习） | ✅ | ❌ | ❌ |
| domain | `domain/course-context.js` | 概念·公式·例题增量索引、预算裁剪、重建、标题树 | ✅ | ✅ | ❌ |
| domain | `domain/follow-context.js` | 跟随上下文策略：近邻段数、字符预算、`随堂笔记` 边界 | ✅ | ✅ | ❌ |
| domain | `domain/coverage-index.js` | 课程覆盖判定：重叠率、相邻排除、记录合并 | ✅ | ✅ | ✅ |
| domain | `domain/subtitle-verify.js` | 字幕是否属于本视频：时长吻合 + 标题共现 | ✅ | ✅ | ✅ |
| domain | `domain/audio-evidence.js` | PCM/WAV 编解码、音频覆盖区间、静音判定 | ✅ | ✅ | ✅ |
| ai | `ai/formula-guard.js` | 公式补全的确定性核对与降级 | ✅ | ✅ | ✅ |
| ai | `ai/evidence-builder.js` | 帧选择、近重复帧合并、时间交错序列、证据边界切分 | ✅ | ✅ | ❌ |
| ai | `ai/response-parser.js` | JSON 解析、截断识别、降级包装 | ✅ | ❌ | ❌ |
| ai | `ai/retry-policy.js` | 错误分类、退避、Retry-After | ✅ | ❌ | ❌ |
| ai | `ai/prompts/follow-note.js` | 系统提示词、用户消息、版本号 | ✅ | ✅ | ❌ |
| infrastructure | `infrastructure/job-store.js` | 任务持久化、状态机、迁移、配额 | ✅ | ❌ | ❌ |
| infrastructure | `infrastructure/asset-store.js` | 截图/音频落盘、哈希去重、配额 | ✅ | ❌ | ❌ |
| application | `application/pipeline-coordinator.js` | 采集→落盘→**转写**→入队→生成→组装→提交、调度、恢复 | ✅ | ❌ | ❌ |
| application | `application/study-session-state.js` | UI 唯一状态出口 | ✅ | ❌ | ❌ |
| note | `note/markdown-assembler.js` | 章节连续性、只追加、组装校验 | ✅ | ❌ | ❌ |
| note | `note/organize.js` | 安全整理：唯一性校验、差异预览 | ✅ 未来功能 | ❌ | ❌ |
| note | `note/cards.js` | 两类卡、独立文件、SR 格式校验 | ✅ 未来功能 | ❌ | ❌ |

已建：`adapters/`（`capture-bridge.js` 采集桥、`obsidian-pipeline.js` 装配、`fs-store.js` 真实文件系统）。

### 1.3 多模态素材层（Q2/Q3/Q4，2026-12-08）

新增能力全部**落在既有七层里**，没有另起平行管线。规范 §6.1 明确禁止"把新功能全写进 main.js"，
这里遵守的方式是：纯规则进 domain/ai，顺序与失败语义进 application，宿主接口进 adapters。

| 层 | 文件 | 职责 | 已实现 | 已测试 | 已接线 |
| --- | --- | --- | --- | --- | --- |
| 契约 | `contracts.js` 视觉段 | `createVisualRegion`、`regionToPixels`、`regionIoU`、`cropCandidateId`、`createCropCandidate`、`createVisualAsset` | ✅ | ✅ | ✅ |
| domain | `domain/image-license.js` | 许可四分类，默认拒绝 | ✅ | ✅ | ❌ |
| ai | `ai/visual-region-planner.js` | 版面线索 → 多尺度候选框、排除区、NMS、可解释评分 | ✅ | ✅ | ✅（经 bridge） |
| ai | `ai/visual-completeness.js` | 7 项完整性检查、取舍、整帧回退 | ✅ | ✅ | ✅（经 bridge） |
| ai | `ai/image-need-planner.js` | 是否需要外部图、检索词 | ✅ | ✅ | ❌ |
| ai | `ai/note-quality-rubric.js` | 写作质量机器判据（四类词面特征） | ✅ | ✅ | ✅ |
| ai | `ai/golden-set.js` | 24 条验收样本 | ✅ | ✅ | ✅（工具） |
| note | `note/visual-embedder.js` | 需求 → 已落盘资产 → 正文里插入 `![[...]]` | ✅ | ✅ | ✅ |
| application | `application/visual-asset-coordinator.js` | 裁剪→嗅探→落盘→造资产 | ✅ | ✅ | ✅（经 bridge） |
| application | `application/visual-pipeline-bridge.js` | 编排与失败语义：视觉失败不拖垮笔记 | ✅ | ✅ | ✅ |
| application | `application/external-image-coordinator.js` | 搜索→筛选→下载→落盘 | ✅ | ✅ | ❌ |
| adapters | `adapters/image-download.js` | 唯一安全边界：HTTPS/SSRF/重定向/魔数/超时 | ✅ | ✅ | ❌ |
| adapters | `adapters/image-search-provider.js` | Provider 契约（**未接真实服务**） | ✅ | ✅ | ❌ |
| ui | `ui/settings-pipeline.js` | 设置页链路区块的只读视图模型（状态翻译 + 操作清单） | ✅ | ✅ | ❌ |
| ui | `ui/task-recovery.js` / `ui/task-recovery-modal.js` | BLOCKED/FAILED 人工恢复映射与入口；不自动重试 | ✅ | ✅ | ❌ |
| domain | `domain/coverage-audit.js` | coverage 记录与正文只读对账（present/missing/unknown） | ✅ | ✅ | ❌ |
| ui | `ui/coverage-audit-modal.js` | 对账结果与二次确认清除；不改笔记 | ✅ | ✅ | ❌ |
| domain | `domain/writing-density.js` | 写作密度测量（只记录，不判定、不阻塞） | ✅ | ✅ | ❌ |
| domain | `domain/segment-boundary.js` | 分段切点只读证据（cut-cue/gap/cue-edge/no-data） | ✅ | ✅ | ❌ |

**接线点只有一个**：`PipelineCoordinator.commitDraft` 在 `normalizeSection` **之前**
调用 `enrichVisuals`。放在这之前而不是组装之后，是为了让图片作为正文的一部分
走同一条"只追加"通道；放到之后就必须绕开 `assembleBlock`，等于开第二个写入口。

`visualBridge` 未装配时 `enrichVisuals` 原样返回同一对象，行为与引入本能力前**完全一致**
（有专项测试守着）。因此关闭视觉能力是可行选项，不是"半关"。

**两个仍未接线的能力**（外部图画与真实搜索服务）是有意留的：它们需要用户先决定
用哪家图源与谁的密钥，属产品决策。

### 1.3.1 主入口按职责收敛（Issue #19，2026-12-08）

`main.js` 从 4094 行降到约 2370 行，方法数不变但归属变了：**只留下装配、生命周期、
会话编排与跟随调度**。搬出去的四类职责各自有独立模块与独立测试入口。

| 从 `main.js` 迁出 | 现在的位置 | 行数 | 归属理由 |
| --- | --- | --- | --- |
| `VMSettingTab`（设置页 DOM 装配） | `ui/settings-tab.js` | ~660 | 纯呈现层，与采集/生成/账本无关 |
| `NotePreview`（笔记预览 Modal） | `ui/note-preview.js` | ~45 | 只读展示组件 |
| `DEFAULTS`、出厂提示词、下拉选项常量、`customPromptFrom` | `ui/settings-schema.js` | ~180 | **唯一配置来源**，装配层与设置页共用 |
| `CaptureAdapter` | `adapters/obsidian-capture.js` | ~53 | 宿主接口（webContents 取帧） |
| `MediaAdapter` | `adapters/obsidian-media.js` | ~720 | 宿主接口（视图→元信息/字幕） |
| `Secrets` | `adapters/obsidian-secrets.js` | ~95 | 宿主接口（密钥库） |
| `ModelAdapter` | `adapters/obsidian-model.js` | ~150 | 宿主接口（DeepSeek 请求） |

**为什么工具栏仍留在 `main.js`**：它直接读写 `this.sessions`、`this.settings`、
`this.start/stop/paint`，一次性搬走会形成"UI 调用回宿主"的双向依赖，收益是行数、
代价是高频路径（跟随启动/工具栏布局/玻璃渲染）多一层间接。按
`IMPLEMENTATION_RULES.md` §1.2「不以重构为目的重构」，这一项**故意不做**，
等真机回归手段到位再评估。

**三个随收敛一起修掉的真缺陷**（都是"藏在 main.js 里没人扫到"的类型）：

1. `adapters/obsidian-media.js` 的 6 处空 catch 在搬进 `adapters/` 后被
   `check:catch` 闸门抓到。原来的扫描范围不含 `main.js`，所以它们长期存在。
   现在改为写入 `fetchErrors`/`cueErrors`/`metaWarnings` 等诊断数组：字幕、时长、
   标题、身份改写失败都留下可查原因，不再静默退化成"今天没字幕"。
2. `Secrets.clear()` 吞掉删除异常。密钥库里删不掉时旧密钥仍会被读到，
   属于安全边界上的沉默失败；现在返回 `{ok,error}` 并由宿主弹提示。
3. 测试里"读 `main.js` 源码切片"的断言（`visual-settings`、`single-pipeline`、
   `start-guard`、`part-identity`、`subtitle-refetch`）会随文件拆分静默失效。
   全部改为 **require 真实模块**或读真实模块文件，并新增
   `test/helpers/obsidian-stub.cjs` 让真实模块能在 Node 里加载。

新增守门项在 `test/architecture-owners.test.cjs`：宿主不得再定义设置页/预览/适配器类、
不得再定义第二份 `DEFAULTS`、拆出的模块不得反向 require 宿主入口。

待建：工具栏与玻璃渲染器仍由 `main.js` 承担（理由见上）。

> **运行链路的真实状态（F-06 更新）**
>
> 2.0 是**唯一**的产品链路，且不是用户可选项。`settings.pipeline2` 只作为装配层的
> 内部标志保留（旧配置迁移会读它，读到 `false` 时静默升级为 `true`），
> 设置页不再把它暴露成开关。
>
> 唯一执行入口是 `ingestIntoSegment`：采集 → 音频/字幕/截图 → 证据包落盘 →
> 生成 → 提交。**不存在"关掉它就走另一条路"的分支**——那个三元分支已随旧写入
> 路径一起删除（`main.js` 的 `generate:` 直接指向唯一入口，有结构测试守着）。
>
> 设置页只显示链路状态（已启用 / 正式库未授权 / 装配失败）与两个真实操作：
> 处理待记录片段、停止跟随。状态由纯函数 `ui/settings-pipeline.js` 翻译，
> 渲染层不做判断——否则"什么算未授权"会散落在 UI 代码里。
>
> 正式库另需 `pipeline2AllowRealVault` 二次授权。那是**安全边界**，不是"关闭链路"：
> 授权只在装配时读取，所以关掉它需要重载插件才停止写入（设置页写明了这一点）。
>
> 历史说明（供追溯）：P1 阶段曾把 2.0 与旧链路做成互斥的两条路，
> 主因是担心"新链路出问题会毁掉用户笔记"。P2.1 起**不再要求兼容旧实现**：
> 旧路径的价值功能（字幕、截图、公式）已全部在新链路里实现，
> 音频证据是新增能力而不是旧行为。判断标准是最终是否好用，
> 不是新旧是否并存（见 `IMPLEMENTATION_RULES.md` §1）。
> F-06 修的是收口留下的一个后果：代码收口了，设置页却还在承诺"关闭走旧链路"——
> 那句话让用户以为有退路，实际关掉之后跟随一段都写不进来。
>
> 回退风险：一旦开启过 2.0，`job-store.json` 与 `coverage.json` 里会有任务与覆盖记录。
> 第 1.4 节的高版本拒绝策略保证旧版插件不会把它们重写坏，
> 但**不要**为了"回到旧版"去删这两个文件——那是用户已采集的证据索引。

### 1.4 存储归属（不可混淆）

三份持久化数据各自独立，**不为统一版本号塞进同一个文件**：

| 文件 | 版本字段 | 只负责 |
| --- | --- | --- |
| `note-ledger.json` | `version: 1` | 笔记提交状态、片段幂等、写入恢复 |
| `job-store.json` | `schemaVersion: 1`（独立于 `contracts.SCHEMA_VERSION`） | 任务队列与任务恢复 |
| `coverage.json` | `schemaVersion: 1` | 课程覆盖索引：哪些时间段已写进哪篇笔记 |
| `course-state.json` | `schemaVersion: 1` | 课程索引与观看进度 |

**任务幂等 ≠ 课程覆盖去重**，两者别混：

| | 判据 | 存储 | 解决的问题 |
| --- | --- | --- | --- |
| 任务幂等 | 同一个 `jobId` | `job-store.json` 的 jobId 命中 | 网络重试、重复投递、崩溃恢复 |
| 覆盖去重 | 同课程 + 同笔记 + 区间重叠率 ≥ 0.90 | `coverage.json` | 换一次观看重新采集同一段课程 |

`jobId` 由精确毫秒推导，重播同一段几乎总有 0.2–1.2 秒偏差，必然得到新 jobId；
所以只靠任务幂等挡不住重播，必须另有覆盖索引。

覆盖记录**只在提交成功后写入**：失败、BLOCKED、未提交的片段一律不记，
否则那一段会被当成"已写过"，用户永久拿不回来。

`coverage.json` 读到高版本或损坏时**直接报错**，不当成空索引——
后者会让整门课被重写一遍。

`JobStore` **不搬运** `notes` 字段。早期把两者混存的设计会让旧 `NoteLedger` 读到 v2 结构后拒绝工作；现在 `JobStore` 遇到含 `notes` 的旧文件只做备份并留下 `containsLegacyNotes` 标记，不复制内容。

### 1.4.1 提交认账：两次磁盘写之间的那道缝

写入 Markdown 与写 `COMMITTED` 是两次独立的磁盘操作，中间崩溃就会出现
「正文已改、账本不知道」。早期实现对此的处理有实际缺陷：

```
resume() 把 committing 回滚成 queued
  → drain() 重新生成
  → 再合并一次
  → 正文重复追加
```

标题去重会把第二个标题降级成 `continue`，所以只数标题的断言看不出来——
这是 P1-A 崩溃注入测试跑出来才发现的，不是设计推演。

现在的做法：

1. 进入 `COMMITTING` 时先记下 `expectedNoteDigest`（写完之后正文应有的 SHA256）；
2. 恢复时 `resume()` **不回滚** `committing`，原样交给 `process()`；
3. `acknowledgeCommitted()` 比对磁盘正文摘要与 `expectedNoteDigest`：
   相等即认定上次已写成功，直接确认 `COMMITTED`，**不再请求模型、不再写正文**；
4. 对不上才走重新生成，且合并仍是幂等的。

因此 `status === committed` 现在可以追到证据：要么当场写成功，要么重启后凭摘要认账。

**`job-store.json` 的 schema 兼容策略**（`infrastructure/job-store.js`，写入即生效）：

1. **只增不减**：新版本只允许给任务对象加可选字段、给顶层加元数据。必填字段变化必须升 `JOB_SCHEMA_VERSION` 并写迁移，不靠读侧宽容蒙混。
2. **未知字段原样保留**：迁移与 `patch`/`transition` 都用展开复制，不重建对象、不白名单裁剪——否则未来版本写下的字段会被旧代码读到一次就抹掉。
3. **高版本拒绝，不降级**：读到 `schemaVersion > JOB_SCHEMA_MAX_SUPPORTED` 立即抛错并保持文件原样。这正是回退保护：装回旧版插件时它明确拒绝，而不是忽略新字段后把账本重写回旧形状。
4. **状态枚举只增**：读侧遇到未知状态不崩溃、不猜测、不改写，只记入 `dataWarnings.unknownStatus` 供 UI 提示。

当前 `JOB_SCHEMA_VERSION = 1`，与 `contracts.SCHEMA_VERSION = 2` 独立演进：前者是磁盘格式，后者是运行时对象形状。

### 1.5 资产 ID 与证据事件 ID 必须分离

| 身份 | 由什么决定 | 复用规则 |
| --- | --- | --- |
| `assetId` | 图片内容 SHA256 | 同一画面复用同一个文件 |
| `evidenceId` | 时间点（如 `evidence-frame-120000`） | 02:00 与 02:30 是两次不同证据 |

合并两者会导致：复习跳到错误时间点、模型看到的时间与图片不对应、无法追溯"这个知识点当时画的是什么"。

## 2. 数据模型

### 2.1 五个核心对象

```
Course（一门课，身份 = 媒体指纹）
 ├── Session A（一次跟随行为）
 │    ├── Segment 001 → EvidenceBundle → NoteDraft → Job
 │    └── Segment 002 → …
 └── Session B（再次观看）
      └── Segment 003 → …
```

| 对象 | 持久化 | 关键约束 |
| --- | --- | --- |
| `Course` | 是 | `courseId` 由媒体指纹决定，不随笔记改名而变 |
| `Session` | 是 | 同一门课可多次跟随、多次回看；没有 sessionId 就无法区分重复观看与连续进度 |
| `Segment` | 是 | `segmentId` = `seg:{sourceKey}:{startMs}-{endMs}`，稳定可重推 |
| `EvidenceBundle` | 是（引用） | 字幕保留各自起止时间；截图只存 `path` + `sha256`，**不存 Base64** |
| `NoteDraft` | 生成后暂存 | 结构化的章节/证据/上下文增量 + 自然 Markdown 正文 |

所有媒体时间统一为**整数毫秒 `mediaMs`**。墙上时钟另用 `wallClockMs`，两者不得混用。

### 2.2 任务状态机

```
CAPTURED → PERSISTED → QUEUED → GENERATING → GENERATED → COMMITTING → COMMITTED
    ↓          ↓          ↓          ↓            ↓            ↓
    └──────────┴──────────┴──────────┴────────────┴────────────┴──→ BLOCKED / FAILED / CANCELLED

BLOCKED → QUEUED（人工处理后手动重新排队）
FAILED  → QUEUED（人工确认可重试）
RETRY_WAIT = QUEUED + nextAttemptAtMs（同一状态，带时间闸门）
```

- 任意可恢复阶段可回 `QUEUED`（`generated` 也允许，用于草稿损坏时重新生成）；非法迁移抛错，不"尽力而为"。
- `COMMITTED` 与 `CANCELLED` 是终态。
- **`BLOCKED` 与 `FAILED` 不能合并**：前者是"改一下设置或处理冲突就能继续"，后者是"这段没法自动完成"。
- `BLOCKED` 必须带 `blockReason`，且**自动调度器绝不重试**，否则持续截断会无限消耗额度。
- **卸载中断 ≠ 用户取消**：卸载把任务回 `QUEUED`，等待下次启动；只有用户显式取消才进 `CANCELLED`。
- **不承诺 Exactly Once**。模型请求可能已被服务器处理但响应丢失。正确策略是
  **At-least-once 执行 + Idempotent Commit**：稳定 `jobId`，Markdown 提交幂等，重复响应不产生重复笔记。

#### `targetPath` 必填性由状态决定

唯一权威定义是 `contracts.TARGET_REQUIRED_STATUSES`，不是某个入口的入参校验：

| 状态 | 是否必须有 `targetPath` | 理由 |
| --- | --- | --- |
| `CAPTURED` / `PERSISTED` | 否 | 采集了、还没绑定到哪份笔记，是合法暂存 |
| `QUEUED` 及之后 | 是 | 进入排队就意味着迟早要落笔，没路径只可能写错文件或写空路径 |
| `BLOCKED` / `FAILED` / `CANCELLED` | 否 | 停靠态，不会自行落笔 |

因此：

- `ingest()` 可以不带 `targetPath`，此时任务停在 `PERSISTED` 并计入 `resume().unbound`，不进调度；
- `bindTarget(jobId, path)` 是唯一允许写入目标路径的入口，绑定即入队；已绑定的任务**不允许改绑**
  （改绑会让同一段证据落到两份笔记）；
- 空字符串与"未绑定"必须可区分：空字符串直接拒绝，不当作缺省；
- 适配器不得为缺失路径猜默认目录，也不得复用上一门课的路径。

#### 什么才算 committed

状态迁移成功不等于任务成功。以下四件事同时成立才允许写 `COMMITTED`：

1. 证据包完整：字幕正文、起止时间、帧路径与哈希都在磁盘上，且截图文件确实存在。
2. 草稿已通过 `validateNoteDraft`：证据引用全部合法，非空正文。
3. 目标笔记未被并发改动：生成前的 `noteBaseDigest` 与提交时重新计算的一致。
4. 写入已确认：`notes.commit` 成功返回，且提交状态已落盘。

任一条不成立 → `BLOCKED`（需人处理）或 `QUEUED`（可自动重试），**不得**标 `COMMITTED`。

#### 截断不自动二分

模型输出被截断时，任务进 `BLOCKED`，保留完整原始证据与时间范围，由用户缩短单段时长或调整输出设置后手动重新排队。
父子任务模型（`parentJobId` / `children` / 部分失败合并）留给后续阶段：先保证"不丢、不假成功"，再追求自动拆分。

### 2.3 账本版本

`note-ledger` 与任务账本从 v1 迁移到 v2：

```
读取旧账本 → 备份原始文件 → 验证 version → 迁移 → 验证新字段 → 原子保存 → 验证可恢复
```

读取失败**绝不**用空账本覆盖。`JobStore.load()` 解析失败即抛错（已测）。

## 3. 关键数据流

### 3.1 跟随采集

```
PlayerAdapter → MediaTimeline → CaptureAdapter → selectFrames
    → AssetStore.saveFrame（先落盘）→ EvidenceBundle → JobStore.enqueue（后入队）
```

截图必须先写入磁盘成功，任务才允许进入持久队列。落盘失败则任务留 `CAPTURED`，不插不存在的图片链接。

### 3.2 生成与提交

```
JobStore(queued) → bundleFromJob（校验证据与附件）→ buildContextView → buildSequence（时间交错）
    → 快照正文 + noteBaseDigest → 模型（JSON）→ parseDraft → validateNoteDraft
    → 持久化草稿 + 转 GENERATED
    → normalizeSection（标题去重）→ assembleBlock → mergeIntoNote
    → validateAssembly → NoteLedger.commit（CAS）→ JobStore(committed)
```

**模型调用成功 ≠ 写入成功**。两者必须分别确认，不能出现两个互不相干的"提交成功"状态。

草稿在转 `GENERATED` 的同一次原子写里落盘。重启后 `GENERATED` + 已存草稿直接提交，**不重复请求模型**；
只有草稿缺失或校验不过才回 `QUEUED` 重新生成。

### 3.3 上下文三层预算

| 层 | 内容 | 来源 |
| --- | --- | --- |
| 长期 | 概念 + 公式（含适用条件） | `CourseContext`，可从正文重建 |
| 中期 | 当前章节 + 未完成例题 | 同上 |
| 短期 | 最近 2 / 5 / 整篇正文，由 `contextStrategy` 决定，受字符预算 | 已提交笔记，`domain/follow-context.js` |

`contextStrategy` 默认 `balanced`。标题树取代原来的扁平清单，概念/公式/例题按
`sectionPath` 归入章节；本次实际策略与回传段数写进 Job 的 `contextPolicy`，
用于回答"这条笔记当时看到了多少历史正文"。

`CourseContext` **不是第二套笔记**，只是可重建的上下文缓存。

### 3.4 真实运行时的调用链（2026-12-08 按代码逐段核对）

上面两节描述的是"数据应当怎么流"。这一节记的是**代码实际怎么调**，
用于回答"每一段生产路径的 owner 是谁"。两者不一致时以本节为准并修上两节。

```
① Host：Obsidian 与工具栏
   main.js  VMSettingTab / sync() / mount(s) / paint(s)
     └─ 工具栏点击「开始跟随」→ Host.start(s)

② 采集：main.js 的 Host 方法（不是 application 层）
   Host.start(s)
     ├─ model.probe()                      连通性预检（失败即拒绝启动）
     ├─ media.noteFileFor()                绑定笔记：按 noteKey 匹配/自动建
     └─ new FollowSession({ persist, ... })  follow.js
          FollowSession.sample()            每 500ms 一拍（Host.tick 驱动）
            ├─ onBeforeSample → media.refreshPlayedPart()   校正 B 站分P
            ├─ snapshot()     → playerCapture.snapshot()    取帧/时钟
            └─ enqueue()      → 进内存队列（水位只背压，不拒收）

③ 落盘：采集与生成在此分界
   FollowSession.drain() → persist(job) → Host.persistSegment()
     ├─ captureBridge.toSegment()          秒→毫秒、形状转换（纯函数）
     └─ coordinator.ingest()               application/pipeline-coordinator.js
          ├─ evidence.selectFrames()        ai/evidence-builder.js
          ├─ assetStore.saveFrame/saveAudio infrastructure/asset-store.js
          ├─ jobStore.enqueue → PERSISTED → QUEUED   （目标已绑定才到 QUEUED）
          ├─ coverage.find()                domain/coverage-index.js（重播去重）
          └─ audio.wavFromPcmBase64()       domain/audio-evidence.js

④ 生成：与采集完全解耦，由持久账本驱动
   Host.pumpGeneration() → pipeline2.drain()      // 装配层对 coordinator.drain() 的薄包装
     └─ coordinator.drain() → process(jobId)
     ├─ bundleFromJob()                     从磁盘重建证据（重启也能续）
     ├─ context.rebuildFromMarkdown()       每段现从正文重建，不维护长驻索引
     ├─ prompt.buildUserMessage()           ai/prompts/follow-note.js
     ├─ model.generate()                    adapters/obsidian-pipeline.js
     │    └─ resolveModelRequestConfig()    ai/model-request-config.js（唯一预算来源）
     ├─ parser.parseDraft()                 ai/response-parser.js（截断即拒）
     ├─ formulaGuard.checkDifferentialEvidence()   ai/formula-guard.js
     └─ → GENERATED（草稿与状态同一次原子写）

⑤ 提交：唯一写入口
   coordinator.commitDraft()
     ├─ visualBridge.enrichVisuals()        application/visual-pipeline-bridge.js（可选）
     ├─ assembler.assembleBlock / mergeIntoNote   note/markdown-assembler.js
     ├─ embedSanitizer                      note/embed-sanitizer.js（引用白名单）
     ├─ notes.commit() → NoteLedger.commit()  CAS：正文变过就拒绝
     └─ jobStore.transition(COMMITTED)

⑥ 收尾：宿主副作用，失败不回滚任务
   Host.afterSegmentCommitted()
     ├─ linkToDailyNote()  每日笔记链接
     └─ speak()            TTS 朗读
```

**边界归属（不可混淆）**：

| 职责 | owner | 不得下沉到 |
| --- | --- | --- |
| 读播放器 / 截图 / 取音 | `capture.js`、`player.js`（Host 适配） | domain、application |
| 秒↔毫秒换算 | `adapters/capture-bridge.js` 唯一一处 | 各调用点各算 |
| 任务状态机 | `infrastructure/job-store.js` + `contracts.js` | coordinator 内部自造状态 |
| 何时生成 | `Host.pumpGeneration()` 触发的 `coordinator.drain()` | 采集回调内直接调模型 |
| 输出预算 / 思考档位 | `ai/model-request-config.js` | 各链路字面量 |
| Markdown 写入 | `NoteLedger` + `markdown-assembler` | 任何模块直接 `vault.modify` |
| 复习卡生成 | `note/study-units.js` + `note/cards.js`，由 `Host` 命令触发 | coordinator 提交链 |

两条容易看错的地方：

1. **`main.js` 里有 `persistSegment` 与 `pumpGeneration`，它们是宿主适配，不是业务逻辑。**
   业务（证据校验、状态推进、幂等提交）全在 coordinator；这两个方法只做
   "把 FollowSession 的片段交给 coordinator"和"把账本里的任务推进一轮"。
2. **`rebuildFromMarkdown` 同时服务模型上下文与复习卡。**
   它只做确定性提取，不调模型；两处消费者对它的要求不同（前者只要术语清单，
   后者要定义与条件），因此它必须同时给出内容，否则复习卡会得到空答案。

## 4. UI 与材质

### 4.1 分屏

采用**方案 A：真左右分屏**（视频与笔记各占一个 Leaf）。首次打开时视频自然缩小；布局稳定后工具栏不得再造成位移。

"分屏不挤压视频"的准确含义是：**布局稳定后**工具栏与浮层不引起播放器矩形变化，而不是分屏本身不改变宽度。

宽度不足时退化为抽屉或 `Modal`。

### 4.2 独立状态模型

采集与生成必须分开维护，不能共用一个"正在记录"：

```js
{ captureState, pipelineState, pendingCount, failedCount, previewState, courseState }
```

### 4.3 自动滚动规则

```
新内容写入 → 用户是否在底部附近？
  是 → 自动滚到最新
  否 → 不滚动，提示"有新内容"，提供"跟随最新"按钮
```

约束：不调用 `focus()`；不改变选区；用户上滚即暂停；失败不重复抖动；关掉后仍可正常阅读编辑。

### 4.4 材质分工

| 材质 | 用途 | 要求 |
| --- | --- | --- |
| Regular | 带文字的设置面板 | 有足够底色，清晰可读 |
| Clear | 视频上的浮动工具栏 | 更透明，保留明显边缘折射 |
| Off | 兼容/性能/减少透明度 | 实色，不做折射 |

**笔记正文永不加玻璃**。玻璃只用于浮动控件与面板。

实现约束：整组控件**共用**一次背景采样与渲染，不每个按钮建独立循环；只在背景/尺寸/交互变化时刷新；页面不可见时停止；所有 UI 容器必须有 `dispose()`。

## 5. 性能与验收基线

- 既有读数：p95 帧间隔 7.1 ms、掉帧 0（特定设备与窗口，**不是所有设备的承诺**）。
- 性能验收改为**同设备、同视频、同分辨率的开关对照**：分别记录掉帧数、帧间隔、采集耗时、CPU 占用。

## 6. Obsidian API 约束

- 自定义面板优先 `ItemView`；预览用 `MarkdownRenderer`，渲染组件必须有明确生命周期归属。
- 监听器、计时器、DOM 事件必须注册与清理。
- 不通过私有 DOM 结构长期操纵编辑器。
- 修改当前 Markdown 优先 Editor API；按现有文本计算时优先 `Vault.process()`。
- Obsidian 1.7.2 引入 DeferredView：`WorkspaceLeaf.view` 不保证已是实际加载完成的视图，必须检查类型与加载状态。

## 7. 不做什么

不换 Obsidian、不另起 Electron 程序、不引入 React、不引入向量数据库、不自建播放器、不重写 FSRS 算法、不维护第二套 Markdown 真相。
