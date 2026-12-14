# 测试清单：每个 suite 在守哪条契约（Issue #19）

> 这份清单回答一个问题：**这些测试到底在保什么**。
> issue #19 的原话是"测试清单说明每个 suite 在守哪条用户行为/契约；
> 纯源码断言数量有上限且不冒充 E2E"。数字口径以 `node tools/test-counts.cjs` 为准。

## 分层

| 层级 | 判据 | 能否替代真机 |
| --- | --- | --- |
| **A. 用户行为** | 用假依赖真跑一遍链路，断言用户能看到的结果 | 不能，但能拦住回归 |
| **B. 模块契约** | 纯函数/模块的输入输出与失败行为 | 不能 |
| **C. 架构约束** | 只读源码，守"职责不得越界" | **明确不能**，只防结构回退 |
| **D. 真实环境** | 需要真实 Obsidian / 网络 / 视频帧 | 只有这一层能验收产品 |

A+B 是主体；C 只允许用于"行为测试表达不出来"的结构事实；D 当前**大部分缺失**（见文末）。

## A. 用户行为

| 文件 | 守的契约 |
| --- | --- |
| `integration.test.cjs` | 一段证据从入队到落笔的完整链路，含手写内容保留 |
| `p1a-crash.test.cjs` | 真实文件系统故障后能恢复，不重复追加 |
| `job-store.test.cjs` | 任务状态机与恢复；summary 同读队列计数和最新已提交目标/时间，UI 不暴露任务正文 |
| `coverage-integration` / `coverage-dedupe` | 重播同一段不重复写入 |
| `coverage-stale-note.test.cjs` | 覆盖账本只证明"写过一次"，不证明正文还在：笔记被删/改名后同一段时间必须能重记；笔记还在时仍短路不重复付费；读不到笔记按"无法确认"处理，宁可重记也不静默丢弃 |
| `follow.test.cjs` | 播放区间、暂停/跳播、换页边界 |
| `follow-persist-queue.test.cjs` | **采集不丢段**：持久化失败保留队列、硬上限暂停采样、卸载先刷盘再释放 pipeline |
| `course-asset-retention.test.cjs` | 课程完成后只清理未引用资产，保留模式生成可重复更新的图片索引 |
| `course-lifecycle.test.cjs` | 删除课程笔记会清除绑定键（不再留下 null 墓碑）、释放无引用插件附件与托管附件索引，并保护其他笔记引用和待恢复证据；旧 null 绑定不阻塞新建 |
| `start-follow-ux.test.cjs` | 启动时用户看得懂的文案，取消后能重试 |
| `review-cards-entry.test.cjs` | 生成/打开复习卡真实入口；重新生成时逐卡保留 SR 到期注释，不重复累加 |
| `home-view.test.cjs` | Home 最近写入只显示 Pipeline 最新已提交记录；最近课程提供生成/打开复习入口；本地视频恢复点经版本/路径校验，暂停保存、结束清除，缺失文件不显示假入口 |
| `secrets-adapter.test.cjs` | SecretStorage get/set/delete 回读、旧版明文回退与设置页清除失败反馈 |
| `media-diagnostics.test.cjs` | MediaAdapter 诊断记录按类别限额并可由 debugDump 导出 |
| `visual-settings.test.cjs` | 视觉设置真实渲染/写入；外部搜图只报告配置开关、明确 Provider 未联调并提示重载 |
| `visual-pipeline-bridge.test.cjs` / `contracts.test.cjs` | `video_crop` 与 `external` 依照模型来源意图分流并校验证据引用 |
| `settings-pipeline.test.cjs` | 设置页不再提供"关掉链路"的开关，状态只读且如实 |
| `audio-pipeline` / `capture-audio` / `audio-evidence` | 语音证据从采集到转写，失败降级不丢段 |

## B. 模块契约

| 文件 | 守的契约 |
| --- | --- |
| `logic.test.cjs` | 时间轴、条目解析、Markdown 拼接等纯函数 |
| `note-naming.test.cjs` | 命名规则：模板占位符、非法字符、多P归属、撞名不静默 |
| `course-folder-template.test.cjs` | 目录模板 `{{course}}` 在建笔记时展开成真实课程名；写入路径与碰撞判定用同一个解析器；缺课程名时兜底不留占位符 |
| `course-title.test.cjs` | B 站合集、多 P、付费课程标题解析；分 P 标题独立缓存；接口失败回退不污染缓存；解析结果随绑定与任务传入生成链路 |
| `webview-surface.test.cjs` | Web Viewer 仅在可见 HTML5 视频上显示工具栏（不限 B 站），锚点随视频画面更新；非 B 站采集走同一快照脚本；液态折射画布不依赖悬停；其他网页视频链接校验 |
| `cards.test.cjs` | 卡片稳定身份/章节元数据；旧卡唯一匹配迁移 ID 并保留原 SR 排期，歧义/变题不猜测；危险字符与 marker 碰撞防护 |
| `context-rebuild.test.cjs` | 从正文重建上下文；真实笔记垃圾卡回归；独立公式只恢复显式符号/条件/推导，公式问答匹配，跨章节同式保留不同上下文 |
| `study-units.test.cjs` | 上下文→复习单元：保留 course/section/concept/parent/unit ID 与 firstSeen/lastSeen 毫秒；章节稳定 ID、显式父子关系消歧；空内容丢弃、去重、截断优先例题 |
| `visual-question-figure-pair.test.cjs` | 题干+图形必须裁成一张；左右分栏/跨题不误并 |
| `visual-region-planner` / `visual-completeness` / `frame-layout` / `frame-cropper` | 视觉几何与完整性判定 |
| `audio-wav-equivalence.test.cjs` | WAV 编码字节级等价（性能优化不得改变结果） |
| `glass.test.cjs` | 玻璃折射 rim 的几何有界和中心透明；不替代真实 Electron 材质截图 |
| `ci-step-timer.test.cjs` | CI 计时器只运行命令一次、记录 monotonic elapsed/真实退出码，并从已有记录生成摘要；不重跑测试 |
| `formula-guard` / `note-quality-rubric` | 公式护栏与笔记质量评分 |
| `image-license` / `image-download` / `image-search-provider` | 外部图的许可、下载安全、Provider 契约 |
| `markdown-assembler` / `embed-sanitizer` | 组装与引用白名单 |
| `verify-deploy.test.cjs` | 部署对账的判别逻辑（注释不得被当成代码特征） |

## C. 架构约束（只读源码，**不冒充 E2E**）

数量刻意控制在少数几个，每条都必须回答"为什么行为测试表达不出来"：

| 文件 | 守的结构事实 | 为什么不能用行为测试 |
| --- | --- | --- |
| `single-pipeline.test.cjs` | 只有一条写入链路，采集链上不得出现 `coordinator.process` | 分岔一旦存在，行为上表现为"某天突然慢/丢段"，没有单点可断言 |
| `architecture-owners.test.cjs` | 七层 owner 表：采集只落盘、预算单源、唯一写入口、domain 不碰 Obsidian | 职责回退不会改变任何一次调用的返回值，只会让下次改动变危险 |
| `output-budget.test.cjs` | 全仓 `max_tokens` 字面量只允许在配置工厂内 | 这是"有几个来源"的事实，不是某次调用的行为 |
| `start-guard.test.cjs` | 启动守卫存在且不会被静默绕过 | 守卫失效只在并发时序下暴露，难以稳定构造 |
| `part-identity.test.cjs` | B 站分P校正规则 | 依赖真实 webview 时序；这里只守规则本身 |
| `subtitle-refetch.test.cjs` | 字幕补取时机 | 同上，真实网络抖动不可复现 |

**规则**：新增 C 类用例必须在这里登记一行，说明"为什么行为测试表达不了"。
没有这条理由的，一律写成 A 或 B。

## D. 真实环境（当前缺口）

以下**全部未做**，任何 A/B/C 通过都不代表它们成立：

| 缺口 | 需要的环境 | 对应 issue |
| --- | --- | --- |
| 首次安装 / 无笔记 / 多候选 / B 站多P / 库内视频完整流程；本地恢复点须在重启后真实恢复，Bilibili Web Viewer 进度当前不支持 | 真实 Obsidian Electron | #15 / #21 |
| 真实课程帧视觉样本（≥20）+ 题干图形人工确认（≥5） | 真实视频帧 + 人工判读 | #17 |
| 真实复习插件（Spaced Repetition / FSRS）评分循环 | 真机 + 已装复习插件 | #16 |
| Electron RSS / heap / ArrayBuffer 曲线 | 真机进程 | #18 |
| **升级正式库并确认哈希一致** | 用户授权 | #15（阻塞项） |

## 维护约定

1. **改动方向变了要改断言方向，并写明理由，不得删断言。**
   本轮两例：`single-pipeline` 的"必须有 generate"改为"只有 persist"；
   `output-budget` 的"数字够大"改为"数字只有一处"。
2. **测试文件数要与其他文档口径一致**，由 `node tools/test-counts.cjs --check-docs` 强制。
3. **不用源码字符串证明功能可用**。宿主文件里的逻辑要真跑（vm 沙箱或假对象），
   见 `test/helpers/settings-sandbox.cjs`。
