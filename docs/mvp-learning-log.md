# Video Margin MVP 学习日志

本文件只记录跨轮次仍然影响决策的事实。每轮以正式库真实产物为准，测试只作为回归门禁。

## Cycle 1 · 2026-12-11：可重复跟随闭环

### 起步状态

- `main@f903106`，部署版 `0.4.12 @ 7bb4b37`，构建与安装文件哈希一致。
- 正式库通过 Better Manager 实际加载了插件，但 `community-plugins.json` 不直接列出它。
- 活动页面是笔记/复习视图时，`video-margin:toggle` 的媒体视图检查会让命令不可用。
- 账本有 6 个 blocked：5 个旧提示词截断，1 个组装冲突。

### 已确认根因

1. 自动化必须先激活真实 `webviewer`，不能从任意活动叶子直接调用命令。
2. `enabled=true` 只代表 FollowSession 已创建，不表示首个证据片段已经持久化；原状态栏会过早显示“跟随中”。
3. 笔记级待核实收拢会移动历史 callout，旧 `validateAssembly` 把它误判成正文被改写，造成可恢复任务永久 blocked。
4. 旧摘要策略会为了 12 行上限删除疑点正文；折叠成单块已经足够降低视觉密度，不需要删信息。
5. 无字幕视频会走音频证据；播放器环形缓冲的样本边界比采集片段多出几十到几百毫秒，原实现直接落盘会让 `audioSegments` 越出 `bundle.range`，所有片段都卡在内存队列。

### 本轮改动

- 新增 `video-margin:follow-diagnostic`：输出插件、视图、媒体身份、跟随阶段、目标路径和最近任务的安全 JSON。
- 状态按 `waiting-first-capture / following / paused / sample-stalled / first-capture-timeout` 分类。
- 新增 `tools/real-follow-driver.cjs`：正式库激活 webview、绑定笔记、播放、等待 committed、截图并输出机器可读结果。
- 待核实只收拢成一个折叠 callout；组装校验允许 callout 移动，但逐条确认旧疑点仍存在。
- 所有路径的 PCM 都按片段半开区间精确切片；全量路径和覆盖率 partial 路径使用同一条裁剪规则。

### 正式库证据

| 验证 | 结果 |
| --- | --- |
| Driver smoke 1 | 2 committed，笔记 78 → 665 B |
| Driver smoke 2 | 观察到 `paused → waiting-first-capture → following`，2 committed，笔记 78 → 802 B |
| Driver 截图 | `artifacts/vm-mvp-driver2.png`，760,269 B，SHA256 `5950A087…` |
| 记录型视频 driver | `BV11eZ8YLEZ6` 自动新建 webview，4/4 committed，笔记 78 → 3,044 B |
| 记录型截图 | `artifacts/vm-mvp-record3.png`，602,627 B，SHA256 `4CE499CC…` |
| 历史 blocked 恢复 | 6/6 全部 committed；账本 184 committed、0 pending、0 blocked、0 failed |
| Coverage 对账 | 模电第 1 课 48 present / 0 missing / 2 unknown；Media Notes 3/3 present |

### 质量观察

- 新段落内容与模电课程主题一致，有公式、成立条件和画面帧，不再出现错误字幕串课。
- 两个短间隔段落仍会重复同一参考方向定义；下一轮应优先测量 `contextStrategy=balanced` 与去重规则，不继续堆提示词。
- 记录型视频的标题、三种形态、记忆点和待核实块均正常；说明按内容类型选形态的链路已实际生效。
- Cheese 全集笔记仍有 4 条历史 coverage 找不到正文草稿；这些是笔记重置前记录，保留待显式处理，不自动清除。

### 未完成

- 连续 6 次、120 分钟的稳定观察尚未完成。
- 本轮未执行每 3 轮一次的独立代理审查；Cycle 3 后执行。

## Cycle 2 · 2026-12-12：跨域形态、整篇整理与图文决策

### 已落地

- 远端分支从 49 个收敛到只剩 `main`；45 个已合并分支直接删除，3 个无 PR 历史分支转 issue #229/#230 后删除。
- 默认上下文改为整篇 `full`；不再保留隐藏的 32k 字符上限，只有完整请求超过所选模型输入预算时才收缩，并把预算与降级策略写进 Job。旧 `balanced` 配置只迁移一次，用户后续选择不会被覆盖。
- 课程大纲请求同时生成课程级 NotePlan（知识/记录/混合、组织方式、篇幅、图片策略），作为模型建议而非固定模板。
- NotePlan 输入补齐分区、UP 主、分集标题、简介和评论；长课程字幕按首中尾跨时间采样，不再只看开场 8,000 字。真实模电课暴露的 `record` 误判已有明确身份纠偏，搞笑/AI 短片也不会被几个“四级/英语”词误判成知识课。
- 新增检查点整理：只允许模型给已有段落分组和排序，不能改写正文；手写或来源不明段落直接延期，不自动整理。小节外内容保留原换行与空行，CRLF 和代码块不会被全局格式化。
- 新增图片必要性决策：纯文字页不配图，内部图块优先裁课堂帧，内部缺失时才允许外部参考图。
- 外部图片改为许可白名单优先，并在下载后检查真实图片尺寸和视觉质量；装饰图、水印、广告、截图 UI 和低相关内容拒绝。
- 图片失败不再向正文写“待补充图示”占位，正文保持原样，原因只进诊断。
- 设置页把空白正式库标记如实显示为“当前库未标记”，并明确这不等于已确认的测试库；不再把正式库误写成“隔离库”。

### 新增契约

- `contextStrategy=full`
- `autoRollupEverySegments=6`
- `autoRollupAtSection=true`
- `minSegmentsBeforeSectionRollup=3`
- `externalImagePolicy=whitelist`
- Job 可选追溯字段：`notePlanMode`、`outlinePresent`

### 证据边界

- 单元和接线测试覆盖完整上下文预算降级、NotePlan 解析、检查点段落保持/CAS、图片必要性、白名单、真实尺寸和视觉审核。
- 仍需在当前构建上跑真实图片搜索，并完成六类内容各两条真实片段的矩阵。

## Cycle 3 · 2026-12-12：模型自由度与可追溯轮次

### 本轮判断

- 生产提示词继续控制每个知识点该怎么写，会把知识课、访谈、音乐和评测都压回同一套结构。规则形态建议和模板目录已转为离线资料，生产链路只保留证据、安全、公式条件、JSON 和图片来源等不可让步的契约。
- 课程级 NotePlan 负责整门课的形态建议；本段结构由模型结合完整目标笔记、元信息、评论和直接证据决定。规则引擎仍可作为离线评测材料，但不再替生产模型预先定形。
- 热门评论字段统一为 `videoMeta.hotComments`；旧持久化任务仍可读取 `comments`，获取失败返回空数组。

### 本轮工具

- `tools/real-follow-driver.cjs` 输出统一 manifest：视频身份、NotePlan、上下文策略、Job、正文全文与哈希、图片嵌入、视觉诊断和截图哈希都写入同一轮记录。
- manifest 默认跟截图放在同一目录，也可通过 `--manifest` 指定。它不写进仓库，也不包含 API key。

### 测试减法

- 保留模板目录作为离线纯函数测试。
- 删除生产请求“必须收到模板推荐”和规则分区“必须预判形态”的重复断言。
- 改为守住真实契约：生产请求不出现模板/形态注入，元信息与评论仍到达模型，NotePlan 失败仍可回退，旧评论字段保持兼容。

### 真实运行与修复

第一次知识课运行在入队时暴露了两个只在页面上下文出现的问题：页面侧状态调用了外层 `sha256`，以及 `comments` / `hotComments` 共享同一对象被 Job 序列化器判为循环引用。两者已分别修复；共享对象现在各自写纯数据副本，并由 `assertSerializable` 回归保护。

第二次知识课 committed 2/2，但第二段把标题写成 `##`。装配层原样保留后，该内容落到 `## 随堂笔记` 之外，下一次 full context 看不到它，造成同一参考方向重复。装配层现在把生成正文中的 H1/H2 降到 H3，代码围栏内的示例保持原样。

修复后正式库真实结果：

| 样本 | 结果 | 笔记 | 关键检查 |
| --- | --- | --- | --- |
| 知识 · 模电 P1，05:00–06:00 | 2/2 committed，prompt `3.17.0` | `Video Notes/_mvp/2026-12-12/知识-模电-层级修复.md`，1,258 B | `full` 上下文；第二段看到已有正文且没有重复；纯文字页未强行插图 |
| 记录 · Switch 评测，02:00–02:32 | settled 后 3/3 committed | `Video Notes/_mvp/2026-12-12/记录-Switch-稳定态.md`，2,733 B | 按评分争议、Wii U 包袱和销量落差组织；没有写成“知识点”；错误数字进入待核实 |

真实驱动原先会在达到目标 committed 数后立即退场，但队列里可能还有一段正在生成；该段随后落盘会让 manifest 的正文哈希过期。驱动现在停止采集后等待所有本轮 Job 进入终态，或到 `--settle-timeout` 上限，并把 `settled`、剩余 Job ID 和最终正文一起记录。

证据：

- `_diag/video-margin-mvp/note-freedom-20261212/knowledge-heading-fixed-manifest.json`
- `_diag/video-margin-mvp/note-freedom-20261212/record-settled-manifest.json`
- `_diag/video-margin-mvp/settings-baseline-final2/`（浅/深主题 × 960/720/520 宽度，共 30 张，0 个失败面板）

### 本轮判断

- 设置前置项已达到正式库验收：真实控件、五个主题、明暗主题和三档宽度均完成截图检查，可以关闭。
- 笔记质量主线仍不能关闭：目前只完成了知识课与记录课各一轮稳定跟随；还需至少两个额外领域及更长的连续课程，才能判断跨域迁移和长篇稳定性。
- 没有恢复 Agent、独立评分器、多轮反思或固定章节模板。下一轮继续用真实成品判断，不以测试数量代替质量。
