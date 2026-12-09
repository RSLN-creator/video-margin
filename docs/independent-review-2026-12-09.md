# 第 12 轮独立审查与修复响应（2026-12-09）

> 本文件保留独立审查原文（基线 `ae015b9`），并在顶部记录后续修复。审查由独立子代理完成，
> 未修改源码；修复由主线在后续提交完成。

## 修复响应（2026-12-09）

- **P0-1 待复核卡解析 / SR 排期**：已修。`note/cards.js` 的卡头正则允许 `· 待复核`；
  新增回归：冲突卡带 `<!--SR:!…-->` 时 `parseExistingGeneratedCards` 返回 1 条，
  `preserveExistingCardState().preservedScheduleCards === 1`。
- **P0-2 多图来源语义**：契约层拒绝同段混用 `video_crop`/`external`，外部图每段最多一条；
  `resolveRequests` 增加 `request.kind → asset.source` 过滤，external 请求不能被课堂截图顶替。
  视频原图多请求仍走同一次 enrich；外部多图暂不支持，已用契约明确拒绝而不是静默丢。
- **P0-3 多图堆段尾**：已修。`insertImages` 按 `relatedTopic/alt/problemId` 找段落锚点，
  插在对应段落之后；找不到才退回全文末尾。回归断言第一题图在第二题文本之前。
- **P1-4 完成循环空转/原因说错**：已修。没有 pending 时立即返回真实阻塞原因；
  只有确实还有 pending 才每 2 秒等待。
- **P1-5 frontmatter 覆盖**：已修。`completed_at/review_due/review_plan` 只补空，
  重复执行不覆盖首次完成日或用户改过的复习日期；Home 新增「待复习 · N」读取 `review_due`。
- **R1 混合 kind 连累正文**：已修。`ai/response-parser.js` 在契约校验前收敛
  `visualRequests`（最多 3 条、以首个 kind 为准、外部图只留 1 条）；配图请求写错
  不再把整段笔记判成 `BAD_REQUEST`。
- **R3 小项**：`blocked` 有值时完成循环立即退出；CSS 里三处字面 `\n` 选择器已修为真换行；
  「新建白板」重复说明改为「Canvas 画布」；`review_plan` 已作为待复习条目的悬浮提示读取。
  Home 仍会在一次刷新里做 3 次全库扫描（最近笔记/最近课程/待复习），留作性能后续。

## 仍未完成

- `visual-pipeline-bridge` 仍以第一条请求的 kind/预算统一处理；外部多图已拒绝，视频多图共用一次 enrich。
- `visualAssetIds` 回填、低置信度候选让用户确认、视觉模型能力路由。
- 完整真实课程「自然播完 → 自动完成」端到端。

---

# 第 12 轮独立审查：PR #90 累积改动（2026-12-09）

## 0. 审查范围与基线

- 仓库：`D:\9_Code_Workspace\obsidian-video-live-notes`；只读审查，未改源码、未提交、未推送。
- PR #90（Draft）head = `ae015b9`（`git ls-remote` 与本地 HEAD 一致，共 37 个提交，`origin/main...HEAD` 33 个文件 +3809/−343）。
- 审查期间 HEAD 从 `d9d7eb7` 前进到 `ae015b9`（另一会话正在提交 `feat(visual): sourceInterval…`），因此本文所有结论以 `ae015b9` 为准；分支仍在动，合并前需按最终 head 复核。
- 我实际执行：`npm run test:core`（logic 52 passed / node 1228 passed / 0 failed）、`npm run test:future`（57 passed / 0 failed）；抽查真机证据目录（`D:\9_Code_Workspace\_diag\vm-ui-audit` 17 个文件、`vm-settings-shots` 9 个文件，含 `report.json`、`defects.json`，均真实存在）。
- 我未执行：Obsidian 真机端到端（本机无 CDP 会话）、真实模型付费调用、正式库写入。凡涉及这三类的判断均标注为「未验证」。

## 1. 结论

**当前不适合合并（需修）。** 三条必须修，且都属「测试绿但生产链路没接上」：

1. `待复核` 卡片会整条掉出解析器，重生成时 SR 排期直接丢失（可用一行 node 复现）。
2. 一段最多三张图只在 embedder 单测里成立：`visual-pipeline-bridge` 仍按第一条请求的 `kind`、检索词、`limit:1` 处理；而 embedder 匹配资产时不看 `kind`，`external` 请求会被 `video_crop` 资产满足（已复现）。
3. 多图插入位置一律追加到全文末尾（注释说按证据位置，实现没有），三张图会堆在段尾，「A 题图不得出现在 B 题」这条 L3 验收实际未成立。

另有两项 P1（不阻塞合并但应同批修）：完成判定循环的失败原因说错且空转 60 秒；frontmatter 的 `completed_at/review_due/review_plan` 无条件覆盖用户属性。

## 2. 最严重的 5 个问题

### P0-1 `待复核` 卡片让整条记录掉出解析器，SR 排期丢失
- 生成端在卡片头追加标签：`note/cards.js:623` `const conflictTag = card.conflict ? ' · 待复核' : '';`，输出为 `**owner · 记忆 · concept · 待复核**`（`note/cards.js:636`）。
- 解析端仍按「concept 紧跟 `**` 结尾」匹配：`note/cards.js:439` `/·\s*(concept|formula|example|contrast)\s*\*\*$/`，`待复核` 使其不匹配 → `unitKind=''` → `note/cards.js:442` `continue`，整条卡片不进入 `previous`。
- 实测（`node -e`，用仓库真实模块）：带冲突标记的单卡文件 `parseExistingGeneratedCards` 返回 **0 条**，`preserveExistingCardState` 的 `preservedScheduleCards = 0`；若一课所有卡都冲突，`previous.length === 0` 走 `note/cards.js:497` 早退，**全课排期归零**。
- 影响：冲突卡正是最需要人复核的卡；用户重生成后它们变「新卡」，Sm-2/FSRS 进度清空。与路线图 L4 验收「重生成不清空排期」（`docs/optimization-roadmap-2026-12-09.md:162`）直接冲突。
- 测试盲区：`test/cards.test.cjs:195` 只断言文件里有「待复核」且 `cards[0].conflict === true`，没有任何「冲突卡重生成后排期保留」的用例。
- 修法：`kindMatch` 允许尾部标签（`/(concept|…)(?:\s*·[^*]*)?\*\*$/`），或解析前剥掉 `待复核`；补一条「冲突卡带 `<!--SR:!…-->` → 重生成后 `preservedScheduleCards===1`」的测试。

### P0-2 一段多图的来源语义失效：kind / 检索词 / 预算仍只按第一条
- 桥梁只取第一条的 kind：`application/visual-pipeline-bridge.js:135` `const declaredKind = requests[0]?.kind || null;`，`142` 由它决定整段走视频还是外搜；`137-166` 的来源闸门也只针对这一个 kind。
- 外搜只处理第一条且只下载一张：`application/visual-pipeline-bridge.js:438-455`（`first = requests.find(...)`、`query` 来自 first、`limit: 1`），注释「一条 visualRequest 只插一张图」已与「一段三条」矛盾。
- 预算按主题计一次：`application/visual-pipeline-bridge.js:177-195`（`topicKeyOf` 取 `topics[0]`，见 `:330`）。一条成功即 `record(topicKey, SUCCEEDED)`（`:260`），后续 `canAttempt` 返回 `already-succeeded`（`:180-185`）→ 同段第 2/3 张永远不再尝试。
- 契约不校验同段 kind 一致：`contracts.js:575-586` 只逐条校验 `kind ∈ {video_crop, external}`，prompt 只在文字上要求「同一种 kind」（`ai/prompts/follow-note.js:219-220`）。模型混用会通过校验。
- embedder 匹配资产完全不看 kind：`note/visual-embedder.js:63-108`（4 档匹配：证据 ID → 时间窗 → relatedTopic 精确 → alt 包含），没有任何 `asset.source`/`kind` 过滤。**已复现**：一条 `kind:'external'` 请求被 `source:'video_crop'` 的资产匹配成功。
- 影响：同一段里 `[video_crop(ex-1), external(ex-2)]` 会走视频链路；ex-2 可能被另一张课堂截图满足——正是桥梁注释与验收都禁止的「跨来源替代」。三条 external 请求则只有第一条会下载，另外两张静默标「待补充」。
- 测试盲区：`test/visual-pipeline-bridge.test.cjs` 共 23 个用例，全部是单条请求（`:40/335/383/415/432`）；多图只在 `test/visual-embedder.test.cjs:91+` 与 `test/contracts.test.cjs:294+` 里测，没走 `enrich()` 端到端。
- 修法（二选一，推荐前者）：契约层拒绝同段混合 kind（报错可读），同时在 `resolveRequests` 按 `request.kind → asset.source` 过滤；`resolveExternal` 按 `problemId` 循环取图而不是 `limit:1`。

### P0-3 多图全部追加到段尾，题图位置未实现
- 注释写的是「放在该证据在正文中出现位置之后的第一段末尾」：`note/visual-embedder.js:128-134`。
- 实际实现是**无条件追加到全文末尾**：`note/visual-embedder.js:195` `text = appendParagraph(text, block)`，`:215-218` `appendParagraph` 只做 `trimEnd + "\n\n" + block`。没有任何「查找证据位置」的代码。
- 影响：一段三张图会按请求顺序全部堆在段末。若该段正文顺序是「例题 2 → 例题 3」，例题 1 的图会出现在例题 3 之后，读者会配错题。L3 验收「A 题图片不得出现在 B 题」（路线图 `:143`）因此未成立。
- 测试盲区：`test/visual-embedder.test.cjs:91-110` 只断言两张图都在正文里、`![[]]` 出现两次，不断言插入位置与 `problemId` 的对应关系。
- 修法：至少按「请求里的 `problemId`/`sourceEvidenceRefs` 在正文中首次出现位置」就近插入；做不到就明确降级为「文末图集」并在路线图删掉该验收条，不要留半实现的承诺。

### P1-4 完成判定循环：失败原因说错、空转 60 秒
- `main.js:1971-1993`：`for (let i=0;i<30;i+=1)` 每 2 秒重判一次；只在 `result.noteStatus === NOTE_STATUS.FAILED` 时提前退出（`:1985-1988`）。
- 如果阻塞原因是观看维度（例如覆盖率 80%，或拖到 95% 后自然播完），`noteStatus` 可能是 COMPLETE，循环跑满 60 秒，最后提示「课程已自然播完，但仍有片段在处理中」(`main.js:1991`)——与真实原因不符，用户会去等一个永远不会来的任务。
- 同一循环每 2 秒 `jobStore.all()` 全量读一次（`main.js:1978`），30 次无谓 IO；大库可感知但不致命。
- 修法：循环里若 `watchStatus !== COMPLETE` 且 `naturallyEnded` 已为真，立即用 `completionBlockedReason(result)` 退出；最终兜底提示也用同一函数。

### P1-5 frontmatter 用户属性保护不完整，且「下次复习」是只写不读
- `main.js:1955-1958`：`started_at` 用 `||` 保留，但 `completed_at`、`review_due`、`review_plan` 无条件覆盖。
  - 重复执行「标记本课程完成」会把 `completed_at` 改成今天，**首次完成日期丢失**。
  - `review_plan` 被写成硬编码字符串 `'1,3,7,14'`；用户已有的复习计划（同名通用字段）被覆盖，且**全仓库没有任何读取方**（grep 只命中写入处 `main.js:1958`）。
  - `review_due` 同样只写不读：Home 只读 `course_status === 'completed'`（`views/home-view.js:271`）。`watch_coverage`/`watch_status`/`notes_status`/`learning_status` 也无消费者。
- 因此「课程完成 + 下次复习」目前只是把 8 个字段写进笔记属性：用户看不到待复习入口，也没有提醒。「下次复习」是**未兑现的产品承诺**，不是已完成功能。
- 测试反向固化：`test/completion-service.test.cjs:141` 断言 `frontmatter.review_plan === '1,3,7,14'`，把覆盖行为写成预期；「保留用户属性」只测了自定义字段 `custom`。
- 并发：`fileManager.processFrontMatter` 走 `vault.process`，同文件写入是串行的，自动与手动同时触发不会半写；真正的并发风险是**编辑器未保存缓冲**——用户在笔记里改了未保存内容时自动写 frontmatter，之后编辑器整文件保存会覆盖掉完成状态。此项**未真机验证**，但属于该 API 的已知边界，建议真机补一次「打开笔记 → 不保存 → 播完 → 保存」的观测。
- 修法：`completed_at` 用 `||`；`review_due`/`review_plan` 改插件命名空间（如 `vm_review_due`/`vm_review_plan`）或只在缺失时写；真机补未保存缓冲用例。

## 3. 其他问题（按严重度）

| 级别 | 问题 | 证据 |
|---|---|---|
| 中 | `visualAssets` 默认改为 true，但对**老用户无效**：`Object.assign({}, DEFAULTS, saved)` 让已存进 `data.json` 的 `false` 优先；任何改过设置的老用户都不会收到新默认值，也没有迁移或一次性提示。路线图「已提前落地：本地裁图默认开启」(`:133`) 只对新装成立。 | `ui/settings-schema.js:154-160`、`main.js:145-146` |
| 中 | Home 防抖在 `contentEl` 未连接时**静默丢弃刷新且不补刷**：`views/home-view.js:70-73` `if (!this.contentEl?.isConnected) return;`。后台/折叠状态下新增笔记，回到 Home 可能是旧列表，直到下一次 vault 事件。属「没有失败路径证据的防御」。 | `views/home-view.js:36-42, 65-75` |
| 中 | 路线图「一次保存/同步不再连续触发多轮全库扫描」表述过强：150ms 只能合并同一突发；大库同步跨数百毫秒仍会多轮扫描（每次 `renderRecent` + `renderRecentCourses` 各扫一遍全库）。真实收益是「突发从 N 次降到 1 次」。 | `views/home-view.js:65-75`、路线图 `:171-172` |
| 中 | 同一份「课程完成」有两套真相源：既有 `StudySessionState.course`（文档自称「UI 的唯一状态出口」）至今没有生产者，新的完成结果绕过它直接写 frontmatter 并由 Home 读 metadataCache。 | `application/study-session-state.js:26-31`、`adapters/obsidian-pipeline.js:636`、`views/home-view.js:271` |
| 中 | 文档自相矛盾：同一文档三处测试计数不一致（1278 / 1211 / 1224），基线写 `edc10d4` 而 head 已 `ae015b9`；L0 验收写「不改变任何采集、生成、写入行为」(`:59`)，同 PR 却新增 frontmatter 写入与默认值变更。 | 路线图 `:11-14, :68, :97, :59`；实测 core 52+1228、future 57 |
| 低 | 三条 CSS 规则的选择器里混入字面量 `\n`，使 `.vm-home-review-selected` 那段选择器失效。影响有限（另一处 `@media (pointer: coarse)`、`prefers-reduced-motion`、`forced-colors` 已重复覆盖同一按钮），属语法/维护缺陷，不是可访问性回归。 | `styles.css:2298, 2315, 2324`；对照 `:2936-2965` |
| 低 | 快速操作文案重复：「新建白板 / 新建白板」。真机截图可见（`_diag/vm-ui-audit/home-narrow-light-1x.png`），测试只校验字数 ≤8，抓不到重复。 | `ui/home-model.js:39`、`test/home-view.test.cjs:236-238` |
| 低 | `study-units` 新增的 `loose()` 按单字删除（在/对/于/上/中/为/是/和/及/其/这/那），有误合并风险；`hasProtectedDifference` 的否定词计数只能挡住显式否定与 8 组反义对，其它真差异仍可能被 LCS 吞掉。有 `conflict` 兜底，方向正确，建议补一条「删字后不等价」的负向用例。 | `note/study-units.js:85-105, 110-125` |
| 低 | 质量评分修正的注释声称「单纯『由此得到结果』不算（见负向测试）」；该负向测试存在，`由此` 只计入 hasCausal 不计入 hasDerivation，注释与实现一致。**此项核查通过**，不是缺陷；提醒：`推出` 属宽词，仍可能误放行「推出三个结论」这类非推导句。 | `ai/note-quality-rubric.js:269-278`、`test/note-quality-rubric.test.cjs:119` |

## 4. 三项特别检查的结论

1. **课程完成 frontmatter 的并发/用户属性保护**
   - 并发：同文件写入由 `vault.process` 串行，自动+手动同时触发不会半写；但自动写入与「编辑器未保存缓冲」之间的覆盖风险未验证（见 P1-5）。
   - 用户属性：`started_at` 保护了，`completed_at/review_due/review_plan` 没有；`review_plan` 还是硬编码且无读取方。标签追加 `已完成` 有去重、不会重复，但从字符串 `tags` 归一成数组会改变用户 YAML 类型（可接受，需知情）。
2. **多图请求在 `visual-pipeline-bridge` 仍按第一条 kind/预算处理 → 会错配**
   - 会。kind、检索词、`limit:1`、预算主题键全部取第一条（P0-2）；且契约不禁止混用、embedder 不看 kind 已复现跨来源匹配。三张 external 只有一张会下载。
3. **Home 防抖是否影响首次加载/实时性**
   - 首次加载不受影响：`onOpen` 直接 `this.render()`（`views/home-view.js:27-28`），防抖只挂在 vault 事件上。
   - 实时性 150ms 可接受；问题在「未连接即丢弃且不补刷」与「长同步仍多轮」，不在首次加载。

## 5. 未来 3 个优先级（从「用户真正在学习」出发）

### 优先级 1：让「课程完成」变成可用的复习入口（当前是只写字段）
- 目标：学完一节课后，用户第二天在 Home 能看到「该复习哪几课」，而不是去笔记属性里找 `review_due`。
- 最小可验证切片：Home「最近课程」上方加一行「待复习 · N」；只读 frontmatter 的 `review_due`（或 `vm_review_due`），点击打开对应课程；不建新数据模型、不加提醒推送。
- 验收证据：隔离库中把 `review_due` 设为昨天 → Home 显示该校课程且计数为 1；设为明天 → 不显示；一条单测覆盖「无 review_due 的旧笔记不崩、不计入」；一张 902px 真机截图。

### 优先级 2：一段多图的「题图对齐」闭环（当前三张图堆段尾）
- 目标：一道例题对应一张图，图紧跟该题，不串题。
- 最小可验证切片：`insertImages` 按 `problemId`（回退 `sourceEvidenceRefs`）找到该题正文段落，插到该段之后；`resolveRequests` 加 `kind` 过滤；契约拒绝同段混合 kind。只改这两个函数 + 契约，不碰规划器。
- 验收证据：一段含两道例题的草稿 + 两张裁图，生成后图片分别位于「例题 1」「例题 2」段落之后（断言图片下标与题目标题下标的相对顺序）；再加一条「external 请求不得匹配 video_crop 资产」的负向用例；一次真实课程段人工核对 A/B 不串。

### 优先级 3：完成判定的真实端到端与可读失败原因
- 目标：自然播完能自动标完成；没标成时，用户看到的是真实原因而不是「还在处理」。
- 最小可验证切片：用一段 10 分钟真实视频，在隔离库跑两次——(a) 自然播完 → 自动写 `course_status: completed` 且 `review_due` 存在；(b) 拖到 95% 后到结尾 → 不写，并弹出「覆盖率 95% 且未自然播完」。同时把 `handleFollowEnded` 的兜底文案换成 `completionBlockedReason`。
- 验收证据：两次运行的 frontmatter 前后差异 + 两条 Notice 文案截图；`handleFollowEnded` 在「覆盖率不足」时不进入 60 秒循环的单测。

## 6. 合并建议

- **不可合并**。修完 P0-1（一行正则 + 一条排期保留测试）与 P0-2/P0-3（多图来源与位置，至少先做到「同段 kind 一致 + 按题插入」，或从验收里删掉对应承诺）后再评审。
- P1-4/P1-5 建议同批修：都是小改动，且都在用户可见路径上（错误提示、完成日期）。
- 剩余风险（修完后仍需真机补的）：编辑器未保存缓冲与 frontmatter 写入的覆盖；长同步下 Home 防抖的实际轮数；现有用户不会收到 `visualAssets` 新默认值。
- 文档需要在合并前统一：测试计数、基线 commit、L0「不改写入行为」的表述与 `#105` 实际写入的矛盾。

