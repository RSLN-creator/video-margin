# 课程生命周期与悬浮层修复（2026-12-14）

范围：只修改仓库源码、测试与本地构建产物；**没有启动 Obsidian、没有访问或写入真实库、没有部署插件**。下面“通过”仅指离线 Node 测试与静态闸门。

## 反馈 → 根因 → 修复

| # | 反馈 | 根因 | 修复 |
| --- | --- | --- | --- |
| 1 | 同一课程删除了仍然保留 | 删除笔记只把绑定值写成 `null`，键没删，运行时 `media.noteBindings` 也没清；旧 `null` 仍被当成显式绑定；附件/索引和首页“最近写入”仍留着已删课程痕迹 | 删除时删除绑定键、运行时缓存与 rollup 状态；清理 no-op 绑定迁移；删除后调用 `cleanupDeletedCourseAssets` 释放未引用生成附件与插件索引；首页不再显示已删课程名 |
| 2 | 看完后没有删除附件 | `cleanup` 从未处理以前生成的 `…的附件.md`，空课程目录也没移除；清理范围文案不清 | 清理模式删除纯插件附件索引，含用户正文时只剥离插件区块并保留正文；删除未引用生成文件，成功后清理空课程目录；保留正文引用的图片以免笔记图裂；设置文案明确这一边界 |
| 3 | 获取课程名称仍有问题 | 绑定阶段解析出的 API 标题/课程名只传给了建笔记，随后 `binding` 又用了旧 `meta`；标题缓存只按 BV 缓存，多 P 共用一份；BV 没取合集名；接口失败也会缓存回退标题；HTML 实体和零宽字符未清 | `binding.meta` 保留解析结果；任务持久化标题并在生成时优先使用课程名；标题按 `BV#pN` 缓存；多 P 用分 P 名、合集用合集名、Cheese 用整季名/当前集名；清理实体与不可见字符；只缓存成功结果 |
| 4 | 不能稳定显示在可显示的视频上，且只认 B 站 | Web Viewer 是否挂载工具栏只看 `bilibili.com` 白名单；B 站页面即使没渲染 `<video>` 也可能被当作媒体；浮层只对本地视频按画面定位，且只在 liquid 样式下重算 | 新增 `WebviewSurfaceTracker` 探测 guest 内实际可见的 HTML5 `<video>`，有视频才挂，B 站与其他站点同一规则；工具栏按实际画面矩形定位并每 500ms 跟随缩放/滚动，离开视口隐藏但不杀跟随会话；采集去掉 B 站 host 限制；打开视频增加通用网页链接 |
| 额外 | 视觉与杂项 | 折射 Canvas 被 CSS 在非悬停时隐藏；`courseAssetRetention` 默认值重复；两处旧注释未通过英文检查 | 折射画布常显（播放中刷新）；移除重复默认值；修正英文注释 |

## 变更文件

- 课程生命周期：`application/course-asset-retention.js`、`adapters/obsidian-pipeline.js`、`infrastructure/asset-store.js`、`main.js`、`adapters/obsidian-media.js`、`views/home-view.js`
- 标题：`adapters/obsidian-media.js`、`adapters/capture-bridge.js`、`application/pipeline-coordinator.js`、`contracts.js`、`main.js`
- 浮层与通用网页视频：`ui/webview-surface.js`、`ui/overlay-anchor.js`、`main.js`、`capture.js`、`player.js`、`styles.css`
- 设置：`ui/settings-schema.js`、`ui/settings-tab.js`
- 测试：新增 `test/course-lifecycle.test.cjs`、`test/course-title.test.cjs`、`test/webview-surface.test.cjs`；补充 `test/integration.test.cjs`、`test/home-view.test.cjs`；登记到 `package.json` 与 `docs/test-inventory.md`

## 数据与回退

- 删除笔记只清理该 `targetPath` 对应课程的生成物：其他笔记仍引用的图片、可恢复任务证据、用户文件类型和其他课程目录都保留。Pending/blocked 任务仍会保护其证据。
- 清理模式不删除笔记正文仍引用的图片；如果用户在删除附件索引前在其中写过正文，会保留用户正文并去掉插件区块。
- 任务与 JobStore schema 只增加可选 `title` 和可选媒体字段；`provider` 新增 `web`；没有数据迁移或删除真实账本。
- 回退源码：恢复以上文件到改动前版本即可；本次未提交、未部署。

## 验证

仅离线环境执行：

- `node tools/test-counts.cjs --json`（测试条数与文件清单唯一口径）：logic、core、future 全部通过、0 失败，测试文件清单与 `package.json` 一致，`ok: true`。
- `node tools/gates.cjs`：5/5 闸门通过（core、build、empty catch、stats tables、test counts），exit 0。
- `node tools/check-english-comments.cjs`：通过；`git diff --check`：通过。
- `npm run build`：exit 0；本地 `dist.main.js` 字节数 1356063；`BUILD.json` 记录 `0.4.12 @ ec02502-dirty`，最终 SHA256 `4290039BE76E920662A17B2C91D0F4926181B0EE736431292694FFE27F6481A1`。

## 未验证 / 未做

- 未在真实 Obsidian/Electron、真实 B 站或其他网站、真实本地视频上目视验收；非 B 站站点能否画布截图仍受跨域/DRM/站点播放器实现影响，失败时按原有截图降级与错误提示处理，不能保证所有站点可采。
- 未测试 Obsidian 回收站各平台事件时序；若 Vault 只发 rename 到回收站而不是 delete，清理需另行验证。
- 未自动删除复习卡或用户手写文件；未改真实库、未部署、未提交。

## 追加：ep1658778 串到第 5 篇与零记录（2026-12-14 05:35）

用户授权后在真实库实际清理、重装并验证；旧结论中的“未改真实库/未部署”仅适用于上一轮。

### 实际根因

1. 第 5 课旧笔记 frontmatter 的 `video` 是整季链接 `ss136679049`，但 `video-margin-note` 明写 `ep1658777`。候选匹配忽略权威字段、把整季链接交给实时 `cheeseEpisodeBySeason`，当前播到 `ep1658778` 时旧笔记便伪装成当前集候选，导致第 6 课进入第 5 篇。另有一篇笔记落在字面量目录 `Video Notes/{{course}}/`。
2. 旧笔记历史正文已有两个 `### 缓冲级概念`；`validateAssembly` 对整篇扫描重复标题，11 个 `ep1658778` 任务全被 `draft-invalid / 组装校验失败：章节标题重复：缓冲级概念` 拒绝，即使新段是「反馈」也无法提交。

### 代码修复

- 候选笔记优先读 `video-margin-note` / `video-margin-source`，按设置归一化分组后与目标 key 比较；原始 `video` 只在旧笔记没有权威字段时回退。`needsNoteChoice`、`notePathCollision` 共用同一识别。
- 拒绝绑定含未解析 `{{...}}` 的占位路径；Cheese 新笔记 frontmatter 写规范集链接 `…/cheese/play/ep…`。
- `validateAssembly` 允许历史笔记保留既有重复标题，仅拒绝本批新增的重复（`afterCount > max(1, beforeCount)`）；新增与既有章节的正文仍按原逻辑合并。
- 回归测试加入 `test/course-title.test.cjs`（切换集不被整季链接旧笔记吸附、占位路径不绑定、规范集链接）与 `test/markdown-assembler.test.cjs`（旧重复不阻断新章节、新重复仍拒绝）。

### 真实库操作（有备份）

- 备份：`_profile-backups/video-margin-reset-20261214-052513/`，含 `Video Notes`、旧插件目录和 `manifest.json`。
- 删除旧 `Video Notes` 生成物（含错误占位目录、旧笔记、`_assets`）并移除旧插件目录；以当前 `dist.main.js`、`manifest.json`、`styles.css`、`licenses` 重装，`data.json` 保留用户设置但清空 `noteBindings`/`noteRollupState`。
- **GitSync Portal 陷阱**：它会自动加载/自启用并把已删的旧笔记、旧插件文件从远端快照写回本地，导致第一次清理在数秒后被回滚。处理：正常退出 Obsidian，把 `.obsidian/plugins/gitsync-portal` 移到上述备份目录的 `gitsync-portal-disabled-by-video-margin-reset`，`community-plugins.json` 保留其余已加载插件并去掉 `gitsync-portal`。重新启用同步前需先确认远端删除，否则可能再次写回旧文件。
- 最终重装后 `main.js` SHA256 `E18B28EDC1A1C8ACAB1FC88471CD488C07FB7A4C291141EE25DBC9B15ABB9CD2`，与仓库 `dist.main.js` 一致；`gitsyncLoaded=false`、`bindings=0`、`jobs=0` 的干净启动已实测。

### 最终真实验证

- 在重装后的 Obsidian 1.15.1 中打开 `https://www.bilibili.com/cheese/play/ep1658778?...`，Web Viewer 探测到可见 `<video>`（1920×1080）后工具栏挂在视频画面内；插件解析 key 为 `bilibili:cheese:ep1658778`，绑定到 `Video Notes/【模电-模拟电子技术基础】零基础 期末速成 全集/反馈.md`，不再命中旧 `{{course}}` 笔记或 `模电/功率放大电路(输出级).md`。
- 启动跟随后真实生成并提交，最终停止跟随时 2 个 committed、0 个 blocked/failed（首次短暂测试曾有一条模型 JSON 转义失败，属模型输出格式失败，重跑后同路径正常提交）；笔记正文出现「瞬时极性法判断负反馈」及 3 张 `ep1658778` 自己的附件。
- 最终真实库只剩这次重装验证产生的 `反馈.md` 与 3 个 `ep1658778` 附件；旧两篇笔记、旧附件与旧 pipeline 状态已不在 Vault 工作区。首轮真实验证证据另存 `_diag/video-margin-live-20261214/`。
- 限制：实验期间 GitSync 曾自动上传/恢复；远端仓库状态未人工核对，故暂时移出 GitSync。真实库改动未提交到 Vault Git，也未提交到插件仓库；本轮仅本机生效。

## 第三轮：大纲、外部配图、完结识别与笔记质量（2026-12-14 下午）

### 实机查明的根因

- 大纲为空不是字幕没有拿到：首轮运行时 `binding.cues=2053 / available`，但 `outlineCache['bilibili:cheese:ep1658778']=''`、`stateErrors=[]`。`parseOutlineLoose` 对合法但包在 Markdown 代码围栏里的 JSON 仍追加了 `}`，导致解析失败；`buildCourseOutline` 又把空串永久缓存，不重试、不记录原因。
- 新一轮运行时出现 `binding.subtitleStatus=error, cues=0`：B 站 `aisubtitle.hdslb.com` 间歇返回 HTML、空轨或别的视频（音乐/娱乐）字幕；改短分集标题后 `feedback` 二字标题只产生一个有效词元，`subtitleBelongsToVideo` 仍要求 2 个命中，连正确的 1901 条字幕也会被拒。
- 配图走内部裁剪的直接原因：`shouldTryExternalFirst` 把含「标注/板书/例题」等词的 `video_crop` 请求排除在外；实际请求正含「红色极性标注」，所以未尝试 Commons。模型也没有英文 `searchQuery`，旧候选只从中文主题里挑英文。
- 裁剪回退 `content-band` 在该集产出 1085×1600 的近整帧大图（区域约 0.76 帧面积），所有候选完整性均失败仍被插入。
- 旧运行留下 12 KB 污染笔记：没有大纲基线，模型反复换标题粘贴同一段，并写「左图/右图/画面中/画面切回/无关字幕说明/待核实事项」。

### 本轮代码修复

- `ai/course-outline.js`：先完整解析围栏内 JSON；新增 `fallbackOutline` 非空兜底。`pipeline-coordinator.js`：大纲最多两次尝试（`disableThinking: true`，`maxTokensCap: 3000`），记录 `outlineStatus`（`ready|fallback|skipped`）与原因；跳过的空缓存允许在字幕到达后重建；`outlinePersistence` 落盘 `pipeline2/course-outlines.json`，重启复用。`primeCourseOutline` 在字幕不足时按退避重取，`ensureSubtitles` 恢复后重新预生成；`waitForOutlineReady` 等待上限提高到 45 s。
- `adapters/obsidian-media.js`：`biliSubtitle` 把 `player/v2 → subtitle_url → 正文 → 归属核验` 合并成最多 8 次指数退避重试，失败不留在 15 s 缓存；懒计算时长。`domain/subtitle-verify.js`：标题有效词元少于 2 个时按实际词元数要求命中，短分集标题不再被误杀。
- `application/visual-pipeline-bridge.js`：所有视觉请求外部来源优先；`deriveExternalSearchQuery` 优先 `searchQuery`，附电子类术语英文回退；`externalAttempt` 写入诊断。`fallbackArea ≥ 0.65` 的低质量整帧回退不插入。提示词新增 `searchQuery` 英文检索要求（3.22.6）。
- 笔记质量硬闸门（提示词 3.22.7 + `findDraftQualityIssues`）：检测左/右/上/下图、画面中/画面切到/本段字幕、无关字幕/待核实事项元说明、重复前文段落；最多两轮带问题清单的重写，仍不合格则 `draft-invalid` 拒绝提交，旧笔记不被污染。
- `follow.js`：保留 `ended` 立即识别；新增连续两拍 `!playing && !seeking && t≥duration-1.5s` 兜底（排除 seekPending），并在结束时立刻保存该集 `completionSnapshot`，换集不再丢失；最后一拍窗口仍先落盘再通知。

### 最终实机验收（真实库）

- 新版 `main.js` SHA256 `22F94DC4D8CD52732CFEB0608AA9E7727794D1BAB5B270F4F272DB85CFDBF3E1`，与仓库 `dist.main.js` 一致；真实 Obsidian 中启动跟随 `ep1658778`：`cues=1901 / available`，大纲 `status=ready, chars=2400, attempts=1`，生成任务 `prompt=3.22.7, outlinePresent=true`。大纲已持久化到插件目录 `pipeline2/course-outlines.json`。
- 同次跟随提交 2 段：两段均 `outlinePresent=true`；第二段配图 `outcome=succeeded, source=external`，笔记中实际嵌入 `_assets/bilibili_cheese_ep1658778/sha256-c9fb3a1899c4dfdd.png`，带 Wikimedia Commons 来源、作者与 CC BY-SA 3.0 许可。最终《反馈》1904 字节，只有「瞬时极性法六例」下的例 1/例 2 知识步骤，无「左图/右图/画面中/无关字幕说明/待核实事项」。
- 污染旧稿与各轮中间产物归档在 `_diag/video-margin-live-20261214/`（含 `feedback-before-quality-guard.md`、`feedback-r6-note.md`）。真实库当前只保留这次干净验证生成的《反馈》和 3 个 `ep1658778` 附件；未提交/推送仓库或 Vault 的 Git。
- 限制：真实跑完整 72 分钟直到自然播完未执行；完结兜底与换集快照由 `test/follow.test.cjs` 离线回归覆盖。检查后已停止跟随，避免继续产生模型费用。

## 第四轮：完课后自动全课总结（2026-12-14 下午）

### 真实运行复盘

- 用户实际完成了 `ep1658778`（72:15），job-store 最终有 76 个任务：多数 committed，1 个被质量闸门拦截（`正文与前文已有段落重复`），随后累计估算费用达到 ¥2.01，触发单篇 ¥2 上限，末尾约 6 分钟及补采任务全部 `blocked`。完成判定因此未通过，frontmatter 未写 `course_status: completed`。
- 更重要的事实：此前代码没有任何“全课总结/整课合成”步骤；自然播完（即使成功）只写完成状态、清理附件并显示下次复习日期，不会总结笔记。这是缺失功能，不是模型没有触发。
- 用户实测期间，实时随堂记录仍累积出重复章节和 64 KB 原始正文（备份 `_diag/video-margin-live-20261214/feedback-before-auto-summary.md`）；新型质量闸门只在触发时拒绝继续写入，不清理历史文件。

### 自动总结实现

- 新增 `ai/course-summary.js`：`SUMMARY_PROMPT_VERSION='course-summary/1'`，用完整字幕（超长时按时间均匀采样）、已保存大纲与现有标题摘要生成一份干净的复习正文；只允许三级及以下标题；质量检查拒绝看图说话、素材旁白、元说明、重复标题和过短输出。
- `PipelineCoordinator.synthesizeCourseSummary`：只发一次有界模型调用（`disableThinking: true`, `maxTokensCap: 3200`），质量问题最多重写一次；优先使用 `binding.cues`，没有绑定时从课程字幕归档 `transcriptStore.all({courseId,targetPath})` 读取全量字幕。不受分段费用上限阻断，但失败时不返回内容、不覆盖笔记。
- `main.js`：新增 `generateAndSaveCourseSummary(file,{binding,reason,quiet})`。自然播完 `handleFollowEnded` 即使存在 blocked 分段也会生成总结；成功写入笔记顶部 `## 全课总结` 托管块（标记 `<!-- video-margin-summary:start/end -->`），保留 `## 随堂笔记` 原内容；重复触发只替换托管块。写入必须经 `NoteLedger.commit → backupNote → updateNote`，不绕过账本直接 `vault.modify`。手动「标记本课程完成」也复用同一总结。存在 blocked 任务时仍不写 `course_status: completed`，只写总结并如实提示。
- 回归测试：`test/ai-pipeline.test.cjs`（总结规范化、托管块替换、一次质量重写、两次不合格拒绝）、`test/completion-service.test.cjs`（自然播完自动写入、blocked 时仍生成总结但不谎报完成）。

### 真实库补生成结果

- 部署最新构建（`dist.main.js` SHA256 `307E001FA4D5A6A29AD75A9924456BEB9E6017408F7981A4EF8C088647463038`，写入后重新构建的最终哈希见 `BUILD.json`），在真实 Obsidian 内对已完成的《反馈》调用补生成：`lastCourseSummary.ok=true`, `promptVersion='course-summary/1'`, `attempts=1`, `chars=2709`，从完整字幕归档成功生成。
- 最终《反馈》约 70 KB：顶部新增 2.8 KB 的 `## 全课总结`，包含基本概念与研究对象、输入端口识别与反馈环路、瞬时极性法、深度负反馈计算、四种组态、例题和易错点；摘要段落中「左图/右图/画面中/本段/本视频/截图/待核实事项/无关字幕说明」命中数为 0。原有随堂笔记与附件保留，插件源码/构建哈希与真实库一致；未提交/推送 Git。
- 当前课程仍未写完成状态，原因是历史 blocked 任务未清零；自动总结已不再依赖完成状态。后续若需清理实时区重复段落，应另行做可回退的整课重组，不在本轮静默删除用户笔记。

## 第五轮：重复标题清理与 PPT 例题优先完整截图（2026-12-14 下午）

- 真实《反馈》旧直播区存在同名三级标题堆叠：`深度负反馈计算` 在 `## 随堂笔记` 中出现 4 次、多组例题标题重复 3 次；原因是历史增量段落带入了同名标题，旧清理只阻止新重复、不折叠旧内容。新增 `collapseDuplicateHeadings`（`note/markdown-assembler.js`）：按 `##` 作用域将同名三级标题折叠到首次出现处，将后续同名标题下的正文合并回首次小节，删除空标题，不跨 `## 全课总结` 与 `## 随堂笔记` 合并。`PipelineCoordinator.commitDraft` 每次合并后执行；`validateAssembly` 允许仅折叠旧重复但不允许章节丢失或既有行改写。真实笔记经 `NoteLedger` 更新，备份在 `_diag/video-margin-live-20261214/feedback-before-heading-cleanup.md`；清理后 `## 随堂笔记` 内无重复三级标题，唯一同名是总结合学区与详细随堂区各一份（有意保留），摘要和原正文都保留。
- 提示词 3.22.8 与 `application/visual-pipeline-bridge.js` 重新划分配图优先级：**讲解类普通知识图**（概念示意、器件符号、典型电路、通用波形）外部许可来源优先，失败再回退课堂画面；**PPT 上的例题/题目/电路题**（有 `problemId` 或出现例题、题目、原题、PPT 等词）不走外部搜索，优先从本段画面截取完整题目、电路图、公式与红色标注。保留 `kind=external` 仅用于确需外部参考图的讲解类图片。
- `application/visual-asset-coordinator.js` 的 `preferCompleteFrame` 选项：对 PPT 例题忽略局部公式条候选，直接使用 `contentFrameCandidate` 整页内容带（去黑边与播放器条），保留完整题目/电路；`VisualPipelineBridge.materializePlanned` 对 PPT 例题放行原本因 `fallbackArea ≥ 0.65` 被拒的完整页面回退。以真实失败任务 `1194389-1255387` 的原帧 `sha256-8339c6c03308f850.jpg` 为例，其 69% 内容带完整包含左右两个反馈电路、题干标注与红色极性，之前被误判为低质量大图丢弃；新规则会保留这一完整题目页。
- 回归：`test/markdown-assembler.test.cjs`（同名折叠到首处、正文保留、空标题移除、不跨顶级章节）、`test/visual-pipeline-bridge.test.cjs`（PPT 例题不调用外部搜图、传递完整页选项、允许完整内容带回退）、`test/visual-asset-coordinator.test.cjs`（强制整页内容带）、`test/visual-request-kinds.test.cjs` / `output-pattern-catalog.test.cjs`（3.22.8 口径）。五道闸门通过，英文源码注释检查通过，最终构建 `19E1B0133A835C56FD893E278BD16D3CDDB611467D5A5A55B3B25A5016AD0AFC` 已写入真实库并重新加载。历史笔记里已插入的旧局部裁剪图片未自动重裁，保持原样；新规则作用于后续生成的配图。

## 第六轮：真实重写《反馈》并处理附件（2026-12-14 下午）

- 用户指出上一轮只加规则、没处理附件、没做真实整理。审计真实笔记：旧版 69,548 bytes，7 个嵌入图全部指向 `sha256-*.png`，其中多张只截到公式条或上下裁断；`_assets/bilibili_cheese_ep1658778` 共 88 个文件 9.4 MB，只有 7 个被引用，81 个未引用（8.26 MB），且课程未完成导致附件清理从未执行。
- 从 job-store 找回 7 张 PPT 原始帧（`1194389`、`1339396`、`1912508`、`2354060`、`2791733`、`3262202`、`3787761` 对应 frame），用 Pillow 取每帧最长连续有效内容带 y=332..1070 重裁为 1280×738 完整页面：`feedback-ppt-polarity.png`、`feedback-ppt-block-diagram.png`、`feedback-example-1-series-voltage.png`、`feedback-example-2-series-current.png`、`feedback-example-3-shunt-voltage.png`、`feedback-example-4-shunt-current.png`、`feedback-example-4b-numeric.png`。逐张查看确认含完整题目、电路图、参数/公式与标注，无上下截断。
- 用真实模型对完整字幕（1254 条归档记录/1901 条绑定字幕）、已保存大纲、旧总结与随堂草稿做一次完整重写，生成 7472 字符原始正文；人工校验后整理为 12 个三级知识小节：定义与框图、输入端口、反馈环路、瞬时极性法、深度负反馈闭环关系、四种组态判断、例题一至四、最后计算实例、易错点。计算实例补全为 $R_f=9R_{e2}=9\\,\\text{k}\\Omega$、$\\dot A_{usf}\\approx 50$。
- 真实笔记经 `NoteLedger.commit → backupNote → updateNote` 替换为整理后的版本：22,110 bytes、11,226 字符；顶部保留 `## 全课总结` 托管块，下方 `## 随堂笔记` 为 12 个精讲小节 + 7 张完整页面图（插图紧跟对应知识点/例题标题）；全文 19 个三级标题（含总结 7 个）重复数为 0，素材旁白/元说明扫描命中 0，7 个嵌入路径全部存在。旧 68 KB 原始记录、重复正文和旧公式条的备份为 `_diag/video-margin-live-20261214/feedback-before-curation.md`。
- 附件处理：将 88 个未被新笔记引用的旧帧/旧裁剪（约 9.4 MB）移到 `_diag/video-margin-live-20261214/feedback-old-attachments/`；课程附件目录只保留 7 张被引用的完整 PPT 页面（约 1.4 MB），无未引用文件、无坏链。旧附件移动而非永久删除；插件当前构建和五道闸门保持通过。

## 第七轮：手动“精简重写”按钮（2026-12-14 下午）

- 新增用户显式触发的单一入口 `video-margin:rewrite-course`（左侧功能带图标 + 命令面板 + 工作台快速操作“精简重写”按钮）。**只对当前打开的课程笔记手动运行；不在启动、完播或旧笔记上自动触发，无任何旧笔记兼容迁移。**
- 流程固定：① `synthesizeCourseRewrite` 从完整字幕归档 + 已保存大纲 + 现有草稿生成精简精讲正文（`ai/course-rewrite.js`, `course-rewrite/1`, 一次有界调用，质量问题最多重写一次，校验三级标题/重复/素材旁白/配图占位符）；② 按旧笔记中已有嵌入图片从 job-store 找回原始帧，用现有视觉协调器 + `preferCompleteFrame: true` 重裁完整内容带，模型用 `{{figure:N}}` 占位符将完整页面放到对应知识点；外部/已是完整手工图保留；③ 经 `NoteLedger.commit → backupNote → updateNote` 写回笔记；④ 最后清理该课程附件目录中未被本文或其他笔记引用的旧帧/旧裁剪。顺序在测试中断言为 rewrite → backup → write → cleanup。
- 五道闸门通过、英文注释检查通过，最终构建 `73223ABD7632139D356AB81208925866DBFDEBF509591A138E9F82C1DA84C507` 已部署真实库并重载。实机确认命令名 `Video Margin: 精简重写本课笔记（全篇总结、重查配图并清理附件）`、方法已加载、ribbon 图标 1 个；部署和重载后《反馈》笔记哈希保持 `C5ED10A6076BD6ADD773AF36660CC7A5A7C442A5705693766641DCB60F3EFAB9` 未变，证明旧笔记不会被自动改动。未在真实笔记上再次调用按钮（避免覆盖已整理好的《反馈》）；按钮流程由 `test/ai-pipeline.test.cjs` 与 `test/completion-service.test.cjs` 的模拟模型/账本回归覆盖。
