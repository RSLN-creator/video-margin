# Video Margin 2.0 · 验收标准

> 本文件定义测试层级与验收原则。任何"已完成"的宣称必须能对应到某一条，并附可复现证据。
> 未覆盖的项直接写"未验收"，不用测试全绿代替。
>
> **当前状态以 [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) 和 [Issue #233](https://github.com/RSLN-creator/video-margin/issues/233) 为准。** 下方原状态表保留为 2026-12-08 的历史实现盘点；其中的 UI、提示词、接线和实机状态不可作为当前状态使用。

## 0. 历史实现盘点（2026-12-08；不是当前状态）

> **2026-12-08 更正**：本节与 §1.1 原先写着 209 / 333 / 343 三个不同的测试总数，
> 且多行标"❌ 未开始"而实际早已接线。三处互相矛盾本身说明文档没有跟代码走。
> 本轮按 `npm run test:core` 的**实测输出**改正，并把口径改成"某次实测值 + 复现命令"，
> 不再写会过期的裸数字。详见 `docs/q0-baseline-audit.md`。

| 项 | 状态 | 证据 |
| --- | --- | --- |
| 架构契约 | ✅ 已落地 | `contracts.js` + `ARCHITECTURE.md` |
| 领域层（时间轴/完成策略/上下文） | ✅ 已落地并测试 | `test/domain.test.cjs` |
| 跟随上下文策略（P1：compact/balanced/full + 标题树 + 近邻原文） | 🟡 已实现、已单测、已接线；❌ 未真实模型/课程验收 | `docs/p1-context-strategy-2026-12-11.md` |
| 阻塞/失败任务恢复（#117） | 🟡 已实现、已单测、命令接线；❌ 未实机点击 | `docs/task-recovery-2026-12-11.md` |
| Coverage 与正文对账（#117） | 🟡 已实现、已单测、命令接线；❌ 未实机点击 | `docs/coverage-audit-2026-12-11.md` |
| 写作密度口径（#117） | 🟡 只测量、已接线、真实账本已读；❌ 未在真实新提交落盘、未设闸门 | `docs/writing-density-2026-12-11.md` |
| 语义切段边界证据（#117） | 🟡 只读工具、真实账本已读；❌ 未改切段 | `docs/segment-boundary-evidence-2026-12-11.md` |
| 任务持久化（JobStore） | ✅ 已落地并测试 | `test/job-store.test.cjs` |
| 附件存储（AssetStore） | ✅ 已落地并测试 | `test/asset-store.test.cjs` |
| AI 管道（证据/解析/重试） | ✅ 已落地并测试 | `test/ai-pipeline.test.cjs` |
| 笔记组装（章节连续性） | ✅ 已落地并测试 | `test/markdown-assembler.test.cjs` |
| 安全整理 | ✅ 已落地并测试 | `test/organize.test.cjs`（future） |
| 复习卡 | ✅ 已落地并测试 | `test/cards.test.cjs`（future） |
| 应用协调器（PipelineCoordinator） | ✅ 已落地、已接线、已实机 | `test/integration.test.cjs` + 真实笔记 |
| 状态出口（StudySessionState） | ✅ 已落地并测试 | 同上 |
| 2.0 链路装配 | ✅ 已接线、已实机 | `adapters/obsidian-pipeline.js`，真实库产出两篇笔记 |
| AI 写作身份（Q1） | ✅ 已实现、已测试；❌ 未实机复验 | `ai/prompts/follow-note.js` v3.0.0 + 判据测试 |
| Golden Set | 🟡 已建立 24 条；❌ 真实模型对照未跑 | `ai/golden-set.js`、`tools/golden-set-report.cjs` |
| 视频视觉智能提取（Q2） | 🟡 已实现、已测试；❌ 未接线 | `ai/visual-*.js`、`application/visual-asset-coordinator.js` |
| 互联网图片补充（Q3） | 🟡 已实现、已测试；❌ Provider 未接入真实服务 | `domain/image-license.js`、`adapters/image-*.js` |
| 图文统一写入（Q4） | 🟡 部分接线 | 见 `docs/q4-visual-integration.md` |
| 视觉请求契约对齐（Q2/Q4） | 🟡 已实现、已单测；❌ 未真实视频/裁图验收 | `docs/visual-contract-alignment-2026-12-11.md` |
| 近重复帧合并（#119） | 🟡 已实现、已单测；❌ 未真实帧校准 | `docs/near-duplicate-frames-2026-12-11.md` |
| UI 层（分屏/自动滚动/玻璃） | ❌ 未按新规范重做 | 现有工具栏仍由 `main.js` 承担 |
| 故障注入测试 | ✅ 已落地 | `test/p1a-crash.test.cjs`、`test/e3-recovery.test.cjs` |

**本表不写每个文件的用例数**：那些数字会随测试增长漂移，手抄过一次就让三份文档同时少算一整组。
各文件的真实项数以 `node tools/test-counts.cjs` 的实测输出为准，`--json` 模式可取机器可读结果。

**说明**：2.0 已是唯一产品链路，`main.js` 通过 `adapters/obsidian-pipeline.js` 装配。
"已实现 / 已测试 / 已接线 / 已实机 / 已验收"五档必须分开看——
本表里"已落地并测试"只覆盖前两档，第三档见 `ARCHITECTURE.md` §1.2 的三态表。

## 1. 四层测试体系

### 1.1 第一层：单元测试（不启动 Obsidian、不调真实模型）

| 模块 | 测试重点 | 覆盖文件 |
| --- | --- | --- |
| 契约 | 时间单位、状态迁移、证据引用、schema 版本 | `test/contracts.test.cjs` |
| MediaTimeline | 区间并集、跳播切断、覆盖率、自然结束判定 | `test/domain.test.cjs` |
| CompletionPolicy | 三维状态、阈值边界、frontmatter 字段 | `test/domain.test.cjs` |
| JobStore | 持久化、恢复、迁移、损坏拒绝、清理 | `test/job-store.test.cjs` |
| AssetStore | 落盘、哈希去重、配额 | `test/asset-store.test.cjs` |
| EvidenceBuilder | 中间帧、时间交错、证据边界切分 | `test/ai-pipeline.test.cjs` |
| ResponseParser | 截断识别、契约违规、降级 | `test/ai-pipeline.test.cjs` |
| RetryPolicy | 错误分类、退避、Retry-After | `test/ai-pipeline.test.cjs` |
| MarkdownAssembler | 章节去重、只追加、组装校验 | `test/markdown-assembler.test.cjs` |
| Organize | 唯一性、所有权、校验门、差异预览 | `test/organize.test.cjs` |
| Cards | 两类卡、数量由单元决定、SR 格式 | `test/cards.test.cjs`（`npm run test:future`） |
| 应用协调器 | 完整链路、幂等、并发编辑拦截、状态出口、证据恢复、调度、取消 | `test/integration.test.cjs` |

**门槛**：`npm run test:core` 退出码 0。核心项数是两段之和：`test/logic.test.cjs`
的内部断言，加上 `node --test` 各文件求和。**两段必须分开取数**，因为前者不在后者的汇总里。

**唯一取数口径是脚本，不是手抄：**

```powershell
node tools/test-counts.cjs              # 打印总览（项数 + 测试文件数一致性）
node tools/test-counts.cjs --json       # 机器可读
node tools/test-counts.cjs --check-docs # 连文档口径一起校验（CI 用这个）
```

它按 `package.json` 的真实 script 拆分执行、分别取数再加总，并在文档里出现
手抄测试数或 ARCHITECTURE 子节编号乱序时退出非 0。
本文件先前写过 209 / 333 / 343 三个互相矛盾的值，根因就是手抄时
漏掉了 `logic.test.cjs` 那 53 条（`npm run test:core | Select-String "ℹ tests"`
拿不到它的格式）。**不要引用本文的旧值，跑脚本；本文也不再写具体数字。**

`organize` 与 `cards` 属于 `npm run test:future`，单独跑、**不计入核心发布门槛**，CI 里也一样（`continue-on-error`）——它们不阻塞跟随功能。两边各多少项同样以 `node tools/test-counts.cjs` 的实测输出为准。

### 1.2 第二层：故障恢复测试（✅ P0.6 已完成，待实机）

`test/integration.test.cjs` 覆盖的十二项（均为真实模块 + 真实 JobStore 落盘序列，不是 mock 状态机）：

| # | 场景 | 覆盖的故障点 |
| --- | --- | --- |
| ① | 销毁实例，仅凭磁盘 `resume` + `process`（不传 bundle） | 任务保存后、请求前关闭 |
| ② | `GENERATED` + 已存草稿恢复提交，模型调用次数为 0 | 生成成功、写入前关闭 |
| ②b | `GENERATED` 但草稿丢失 → 回队列重新生成，`drain()` 也能选中 | 旧任务兼容 |
| ③ | 模型持续截断 → `BLOCKED`，0 次写入，调度器不再重试 | 输出截断 |
| ④ | `dispose()` → 模型 `signal.aborted` 为真，之后不提交 | 插件正常卸载 |
| ⑤ | 无字幕 + 截断 → 不抛 TypeError，任务保留 | 无字幕课堂 |
| ⑥ | `CAPTURED` / 中断态经合法迁移回 `QUEUED` | 采集后、入队前关闭 |
| ⑦ | 恢复提交时用户已改笔记 → `noteBaseDigest` 不一致，拒绝覆盖 | 并发编辑 |
| ⑧ | 状态写入失败 → 抛出，不谎报 committed / resumable | 磁盘故障 |
| ⑨ | 未绑定目标的采集停在 `persisted`，不调度、不写任何笔记、证据不丢 | 采集了但还不知道写哪份笔记 |
| ⑩ | 空字符串目标被拒绝，与"未绑定"可区分 | 目标路径语义 |
| ⑪ | 绑定目标后才入队；改绑被拒绝，不写第二份笔记 | 目标误写 |
| ⑫ | 未绑定任务跨重启后证据仍在，绑定即能提交 | 绑定前关闭 |
| ⑬ | 旧账本里无路径的 `queued` 任务：调度器不取，`requeue` 明确要求先绑定 | 旧数据死锁 |

**目标路径契约（唯一权威定义在 `contracts.TARGET_REQUIRED_STATUSES`）**：
`captured` / `persisted` 允许没有 `targetPath`（合法暂存）；`queued` 及之后一律必填。
适配器不得为缺失路径猜默认目录，也不得复用上一门课的路径。

尚未覆盖（仍属未完成）：

| 故障点 | 期望结果 | 状态 |
| --- | --- | --- |
| 采集后、保存前关闭 Obsidian | 该片段无残留，不产生半个任务 | ✅ P1-A（`test/p1a-crash.test.cjs` 场景①，真实 fs） |
| 请求成功、收到响应前断网 | 可重试，不重复写入 | ✅ P1-A（场景②，真实 fs） |
| 写入成功、账本确认前关闭 | 重启后校验实际哈希，确认 `COMMITTED` | ✅ P1-A（场景③，凭 `expectedNoteDigest` 认账） |
| 同一任务连续重试三次 | 只产生一条笔记 | ✅ P1-A（场景②b） |
| 用户正在编辑笔记时后台生成 | CAS 拦截，提示冲突，不覆盖手写 | ✅ 已有（旧路径 + ⑦） |

### 1.2.1 P1-A 崩溃注入（真实文件系统）

`test/p1a-crash.test.cjs` 覆盖下列场景（项数以 `node tools/test-counts.cjs` 实测为准），
全部跑在 `os.tmpdir()` 下的真实目录，用真实 `fs` +
真实 `JobStore`/`AssetStore`/`PipelineCoordinator`，不是内存 Mock：

| # | 场景 | 关键断言 |
| --- | --- | --- |
| ① | 采集完成、任务未入账就崩溃 | 磁盘上不存在半个 JSON；重启后笔记未被写过 |
| ①b | 任务已入队但采集器未返回就崩溃 | 证据包（字幕正文 + 截图文件）真实存在，重启后可完成 |
| ② | 请求已发出、响应丢失 | 不写入；停在 `BLOCKED(retry-exhausted)`；联网后 requeue 只写一次 |
| ②b | 响应丢失后同轮重试成功 | 正文只出现一次；已提交任务再排空不改动笔记 |
| ③ | 正文已落盘、`COMMITTED` 未确认就崩溃 | 凭 `expectedNoteDigest` 认账：模型 **0 次**调用，正文只出现一次 |
| ③b | 账本进入 `committing` 但正文没写 | 不假报完成；既有章节不重复不丢失 |
| ④ | 原子写 | 不残留 `.tmp-` 文件；其他写入失败不影响账本 |
| ⑤ | 路径越界 | `../` 被拒绝，库外不产生文件 |
| ⑥ | 目标笔记不存在 | `BLOCKED(target-missing)`，不新建文件、不猜路径 |

**真实取证的两次缺陷修正**（不是设计推演，是跑出来才发现的）：

1. **网络故障被误判为终态**：原先 4 次瞬时重试耗尽后任务进 `FAILED`，第二天网络恢复也无人继续，
   等于静默丢段。改为 `RETRYABLE_KINDS`（network/timeout/rate-limit/server/empty）耗尽后进
   `BLOCKED(retry-exhausted)`，等人工排队。
2. **恢复时重复追加正文**：原先 `committing` 被 `resume()` 回滚成 `queued`，重新生成再合并，
   正文追加了第二遍——而章节去重把标题降级成 `continue`，只数标题的断言看不出来。
   现在提交前记 `expectedNoteDigest`，恢复时比对磁盘实际摘要，相等即认账，不再重新生成。

**判据**：每个片段最终处于**已提交 / 待恢复（BLOCKED、QUEUED）/ 明确失败**三者之一，绝不能从系统中无声消失。

注意：以上全部在 Node 环境用内存 adapter 验证。**未在 Obsidian Electron 里跑过**，因此"故障恢复"仍不是实机验收结论。

### 1.3 第三层：真实课程质量（❌ 未开始）

**Golden Set**：3 门课 × 20 段 = 60 段固定输入。

素材来源：
1. 电磁场静电场（现有真实笔记，已确认存在跨段重复缺陷）
2. 电磁场恒定电流（现有真实笔记）
3. 数字逻辑（已有实播字幕记录，需新录一段 20 分钟课程）

必须覆盖的课程类型：PPT 文字密集、黑板推导、高数学符号密度、快速讲解、无字幕仅有画面、例题跨窗口。

标注文件：
```
test/golden/expected/
├── concept_definitions.json
├── formula_registry.json
├── examples.json
├── evidence_alignment.json
├── expected_chapters.json
└── quality_rubrics.json
```

**隐私**：仓库公开。完整原始素材留在本地，公开测试集只放授权、脱敏、必要的短样本。

### 1.4 第四层：真实 Obsidian Electron（❌ 未开始）

| 环境 | 检查 |
| --- | --- |
| 最低支持版本 1.7.2 | API 兼容、DeferredView 行为 |
| 当前版本 | 正常运行 |
| 明亮 / 暗色主题 | 对比度、玻璃可读性 |
| 285px 窄栏 | 不溢出、降级为 Modal |
| 1080p / 4K 播放 | 性能变化 |
| 连续播放 60 分钟 | 内存与任务积压 |
| 1 倍 / 2 倍速 | 时间轴正确 |
| B 站 Web Viewer | 字幕归属正确、截图匹配 |
| 本地视频 | 截图与音频兼容 |
| 减少透明度 / 减少动态 | 仍可用 |

## 2. 指标定义（不是"数字不变"就算对）

| 指标 | 计算方式 |
| --- | --- |
| 丢段率 | 已提交之外的未解释丢失片段数 / 预期片段数 |
| 例题保留率 | 完整保留条件、过程、结果的例题数 / 标注例题数 |
| 公式准确率 | 公式、符号、条件**均正确**的公式数 / 标注公式数 |
| 重复定义率 | 无新增信息的完整定义重复次数 / 已建立定义数 |
| 证据覆盖率 | 有合法证据来源的课堂事实段落 / 全部课堂事实段落 |
| 章节连续性 | 同一概念被重复建立章节的次数 |
| 恢复成功率 | 故障注入后成功恢复的任务数 / 全部中断任务数 |

**必须承认的局限**：
- "公式数不变"不是充分指标——数量可以不变但上下标、符号、正负号都错了。
- "0 条无证据陈述"不能只靠正则——需机器校验来源 ID + 人工抽检事实内容。

## 3. 分阶段验收门槛

| 阶段 | 门槛 | 状态 |
| --- | --- | --- |
| P0 架构契约 | 核心测试全绿；三份规范文档落盘 | ✅ |
| P0.5 应用协调层 | 完整链路集成测试通过；数据边界修正 | ✅ |
| P0.6 核心可靠性 | 八类故障恢复场景通过；截断不假成功；无空 catch 闸门带自测 | ✅ 单元/集成层 |
| P1 持久化与跟随可靠性 | 七类故障注入场景全过；**真实接线**后无静默丢段 | 🟡 P1-A 完成（真实 fs 崩溃注入）；P1-B 隔离库实机加载通过；P1-C 装配层已接（默认关） |
| P2 笔记质量 | 重复章节 ≤1/篇；例题保留率 ≥90%；60 秒满讲不截断；关键板书截图实际嵌入 | ❌ |
| P3 工作台 UI | 布局稳定后播放器矩形位移 0；自动滚动不抢焦点；明暗×三档×285px 对照 | ❌ |
| P4 课程完成 | 拖到结尾不误判完成；用户 frontmatter 字段 100% 保留 | ❌ |
| P5 复习卡 | SR 实际识别数 = 生成数、误判 0 | ❌ |
| P6 安全整理 | 字数 ±10% 内、锚数与公式数不变、手写 100% 保留 | ❌ |

**当前最大缺口**：新架构已可测试，但尚未控制真实运行流程。
集成测试证明"设计能跑通"，不证明"插件在真实 Obsidian 里已获得这些保护"。

## 4. 回归门槛（每次提交）

```powershell
npm test          # 必须退出 0，且总项数不减少
npm run build     # esbuild 成功
git diff --check  # 无空白错误
```

发布前额外：
- 从最终 ZIP 重新安装到隔离库
- 完整跟随至少一门真实课程
- 记录 ZIP SHA256

## 5. 诚实声明要求

以下说法在本仓库**不允许**出现，除非有对应当前提交的证据：

- "已修复"——须附复现步骤 + 修复后同样步骤的结果
- "测试通过"——须附命令、退出码、通过/失败数
- "性能良好"——须附同设备同视频的开关对照数据
- "视觉效果已验收"——须附截图或像素对照数据

未执行的项写"未验收"。这不是免责，是让下一个人知道该验什么。
