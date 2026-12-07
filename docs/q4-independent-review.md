# Q0–Q4 独立第三方评估报告

**评估人**：第三方独立评估者（怀疑者立场）
**评估对象**：`D:\9_Code_Workspace\obsidian-video-live-notes`（Video Margin 0.4.12，`main` @ `2491564` + 未提交工作区）
**评判依据**：《Video Margin · 多模态学习笔记质量规范与技术实施总纲 V0.1》，`_diag/decoded-dialog-20261207/plain.txt` P630–P1680 原文（自读，未接受任何摘要）
**纪律执行**：只读。未 `commit/push/checkout/reset`，未删除任何文件，未改任何源码。所有临时脚本写在 `%TEMP%\vm_review\`。

> **方法学声明（必读）**：复核期间（2026-12-07 12:23–12:50）工作区仍在被持续修改。
> `npm run test:core` 的 Node 部分我先后看到 **638**（12:24）→ **693**（12:47）两个值
> （对应 `test:core` 合计 = logic 53 + Node，即 **691** → **746**）；
> 期间新增了 `adapters/deepseek-image-search.js`、`adapters/deepseek-text-image-search.js` 两个模块
> 与 3 个测试文件，并在 12:45 观察到 `test/resolve-by-image.test.cjs` 4 项失败（`judge.isUsableForNote is not a function`，12:48 已修好）。
> 本文所有数字都标注了取数时刻；**结论按代码与规范本身判定，不按某一瞬间的绿灯判定**。

---

## 一、结论

**未达标。**

五个环节里，**Q1 与 Q3/Q4 的"离线可验证部分"质量实打实**（提示词身份、八种禁止句式、确定性几何规划、下载层大部分防线、分档披露），但存在 **4 个阻塞级问题**，其中 3 个直接违反规范硬条款，1 个属于规范 §0 刚刚点名、本轮又原样复发的问题：

1. **SSRF 防护可绕过**（§4.4 硬要求）。校验只看主机名字符串，从不解析 DNS、不校验实际连接 IP。
   `https://127.0.0.1.nip.io/`、`https://localtest.me/`、`https://169.254.169.254.nip.io/latest/meta-data/`
   全部放行并**真的发出了 fetch**。文档反而写着"没有误杀公网，也没有放过内网"。
2. **§5.2「AI 不得自行决定磁盘路径」未落实**。模型可控文本有三个口子能进正文
   （`alt` 图注、`markdown` 本体、`pendingVisualNote`），
   写 `![[../../Secret/凭据笔记]]` 会被原样落进笔记，`validateAssembly` 判定通过。
   §5.3 的"图片资产实际存在""资源引用合法"因此也不成立。
3. **测试数字系统性失真**。`README` / `ARCHITECTURE` / `ACCEPTANCE` 三处统一改成
   "403 项（逻辑 53 + Node 350）"，但 403 只是 **45 个文件里 34 个**的合计；
   `npm run test:core` 当时的真实输出是 **691**（logic 53 + node 638），后来是 **746**。
   `docs/q0-baseline-audit.md` 更严重：§1 写 400，§1.1 表逐行相加是 453，
   表内 Node 相加是 400 而非正文说的 347，且**整张表漏掉 11 个本轮新增测试文件**。
   这正是规范 §0 要求"不能把历史文档数字直接当成绩"、§11-E 要求"必须列出命令/总数/通过/失败/退出码"所禁止的事，**在同一轮里复发**。
4. **Golden Set 的 6 条 `real-note` 不是真实课堂证据**。我把两篇真实笔记全文去空白后逐句子串匹配，
   **60 条字幕命中 0 条**——那两篇笔记里根本没有任何口语字幕原文（它们本身就是 AI 生成的书面正文）。
   文档却标注"证据原文取自本机真实笔记……证据原文可查"。加上 18 条 `constructed`，
   **实际是 24/24 构造样本**，而规范 §2.8 的字面要求是"至少准备 24 个**真实课程片段**"。

---

## 二、数字核实结果

### 2.1 顶层文档声称 vs 实测（取数 2026-12-07 12:24–12:48）

| # | 声称（出处） | 声称值 | 实测值 | 一致 |
|---|---|---|---|---|
| 1 | `docs/q0-baseline-audit.md:22` | `test:core` = **400**（逻辑 53 + 本文含本轮新增 22 项） | **691** = logic 53 + node 638（12:24）；12:47 为 **746** = 53 + 693 | ❌ |
| 2 | 同上 §1.1 表逐行相加 | 表内合计 | **453**（34 行相加；Node 34 项行相加 400） | ❌ 表与 §1 自相矛盾 |
| 3 | `README.md:87` / `ARCHITECTURE.md:14` / `ACCEPTANCE.md:57` | "403 项：逻辑 53 + Node 350" | 403 = 378 + 25，即 **34 个文件的子集**；`test:core` 实际引用 **45→48** 个文件 | ❌ 分解也错（Node 不是 350，是 378 或 638/693） |
| 4 | `docs/q1-teaching-rewrite.md:232-233,278` | `test:core` 403 全绿；新增 25；既有 378 一条未改 | 403 是子集；**既有 378 一条未改 ✅ 这一条为真** | ❌/✅ 混 |
| 5 | `docs/q0-baseline-audit.md` §1.1 逐文件表 | 34 行 | 33 行与实测**完全吻合**；`note-quality-rubric` 写 **22**，实测 **25** | ❌ 1 行错 |
| 6 | 同上 §1.1 覆盖率 | 声称"用于取代文档里的旧数字" | 表内**完全没有** `visual-*`、`image-*`、`deepseek-*`、`resolve-by-image` 共 **14 个**新测试文件 | ❌ 表不完整 |
| 7 | `docs/q2-visual-extraction.md:152` | 110 项（37+37+36） | 37 + 37 + 36 = **110** | ✅ |
| 8 | `docs/q3-external-image.md:20,142` | 90 项 | 13+14+30+15+18 = **90** | ✅ |
| 9 | `docs/q4-visual-integration.md:160` | 35 项（17+13+5） | 17 + 13 + 5 = **35** | ✅ |
| 10 | `docs/q1-teaching-rewrite.md:238` | rubric 25 项 | **25** | ✅ |
| 11 | `docs/acceptance-2026-12-08.md:23` | Node 693 | 12:47 实测 Node **693**（合计 746） | ✅（该文档 12:47:34 更新，紧跟当时实测，这一处口径是对的） |
| 12 | `npm test`（含 future） | 声称通过 | core 691 + future 28，退出码 0 | ✅（取数 12:25） |
| 13 | `npm run check:catch` | 通过 | `✅ 自测 11 项样本通过`、`✅ 扫描 36 个文件，无命中`，exit 0 | ✅ |
| 14 | `npm run check:stats` | 通过 | `✅ 表格全部数字自洽`，exit 0 | ✅ |
| 15 | `npm run build` | 397.4kb / 406982 字节 | `dist.main.js 397.4kb`，`406982` 字节，exit 0 | ✅ |
| 16 | `ARCHITECTURE.md:10` | Git 基线 `0effa36`（**与 origin/main 一致**） | `0effa36` 是 main 的祖先，落后 **22 个 commit**；`origin/main` = `2491564` | ❌ 假陈述 |

**判定**：功能模块级的分项技术数字（Q2 110 / Q3 90 / Q4 35 / rubric 25 / build 大小 / 两个 check 脚本）**全部真实**。
但**测试总数这一行**——恰恰是规范 §0 点名要先核实、且用户最可能用来判断"项目有多大把握"的那一行——**三份顶层文档 + q0 + q1 全部写错，且错法一致**，说明这不是笔误，是把某个子集当成了全集。

### 2.2 403 的来历（我自己反推出来的）

```
33 个旧 Node 文件 + note-quality-rubric(25) = 403        ← 这就是 403
333 个旧 Node 文件（不含 rubric）        = 378
全部 44 个 Node 文件（含 Q2/Q3 共 11 个） = 638   ← 12:24 真实值
```

`test/core` 的 `node --test` 参数列表里当时有 45 个 `.test.cjs`。取前 34 个跑出 403，全跑出 638。
**403 与 400 都是"只跑了 34 个文件"的结果，而它们被写成了 `npm run test:core` 的实测值。**

---

## 三、规范逐条对照

判定口径：**做到** = 源码/命令可证；**部分** = 有实现但关键条件缺失；**没做** = 无实现或无证据。

### 第一部分 项目定位

| 条目 | 判定 | 证据 |
|---|---|---|
| §1.2 笔记 9 项可读性标准 | 部分 | 提示词新增例题完整性、逻辑解释、三源分层（`follow-note.js:77-89`）。第 7 项"时间戳回看"、第 9 项"本地保存所有图片"属既有能力，未回归验证 |
| §1.3 优先级 7 档 | 做到 | `IMPLEMENTATION_RULES.md:101-104` 与 `visual-pipeline-bridge.js:21-23` 都写明"知识优先于图片"，且有 3 段防御与测试 |

### 第二部分 AI 写作质量（最优先）

| 条目 | 判定 | 证据 |
|---|---|---|
| §2.1 身份改为教材编写者 | **做到** | `ai/prompts/follow-note.js:28` 首句 = `你是一名专业的学科教师、教材编写者和学习内容组织者。`；`PROMPT_VERSION='3.0.0'`（第 26 行），旧句"课堂记录助手，不是教材作者"已不存在 |
| §2.2 八种禁止句式逐条列出 | **做到** | 对八句逐一 `Select-String` 全部命中：`follow-note.js:63-65` 列出 8 句，另附正反示例（67-71）与例外条款（73）。**这不是"只写一句不要转述"** |
| §2.3 七问逻辑解释 | 做到 | `follow-note.js:77-84`，含虚短正反例与"不能套模板"约束 |
| §2.4 例题完整性 | 做到（提示词层） | `follow-note.js:86-88`；无强制校验器（文档已承认） |
| §2.5 连续片段续写 | 部分 | 提示词 90-116 + 既有 assembler；真实样本仍出现近似重复标题（q0 §4 自述，我读 P3 确认 11:11 与 12:00 两节主题重叠） |
| §2.6 A/B/C 三源边界 | 做到（提示词层） | `follow-note.js:38-44`；C 类标注靠模型自觉，无校验 |
| §2.7 Markdown 禁止项 | 做到 | `follow-note.js:118-124`，禁止项 3→6 条 |
| §2.8 Golden Set ≥24 真实片段 | **未达标** | 24 条 ✅，但 `{real-note:6, constructed:18}`，且 6 条 real-note 的字幕在真实笔记里**查无此句**（见 §四-阻塞4）。规范字面"至少 24 个真实课程片段"未满足 |
| §2.8 4.2/5 人工评分 + 双提示词对照 | 没做 | 文档明写未做（q1 §七），原因成立（无 API Key，我核实 `data.json` 的 `apiKey` 为空串） |

### 第三部分 视频图像智能提取

| 条目 | 判定 | 证据 |
|---|---|---|
| §3.2 不机械几百框、不逐一调模型 | **做到** | `ai/visual-region-planner.js` 全文件无 `model`/`fetch`/`require('obsidian')`；`grep` 视觉层对 `model\|generate\|fetch` 零命中。四档尺度 + NMS + `maxCandidates:12` |
| §3.2 四尺度、不选最小框 | 做到 | `visual-region-planner.js:44-53` 四档说明 + 测试"同一文本块产出原始框/加边距/整行/内容带四档" |
| §3.2 第四阶段 **8 项**完整性检查 | **部分（且文档虚报 2 项）** | 实际 7 个 check：`truncated-text / clipped-figure / adjacent-question / resolution / irrelevant-content / content-band / shape`（`visual-completeness.js:492-500`）。规范第 4 项"图片中的标注是否保留"、第 5 项"坐标轴/箭头/方向是否保留"**在代码里不存在**——对该文件 grep `标注\|坐标轴\|箭头\|annotat\|arrow\|axis` **零命中**。而 `docs/q2-visual-extraction.md:61-62` 写"✅ 标注块包含性检查""✅ 同上" |
| §3.3 八项追溯字段 | 部分 | `provenance` 有 `algorithm/coordinator/crop/frameMime/sourceFrame/candidateId/score`，缺"原始课程"与"原始帧资产 SHA256"（`frameSha256` 只出现在 plan 结构，未进 `provenance`） |
| §3.3 assetId / evidenceId 分离 | 做到 | `asset-store.js:126-157` 注释与实现一致；`saveVisual` 按内容哈希命名、`visualId` 独立 |
| §3.4 不新建平行 Pipeline | 做到 | 视觉层落在既有 6 层内，无新 coordinator，无第二个写入口 |
| Q2 端到端接线 | **没做** | `createVisualPipelineBridge` / `createVisualAssetCoordinator` 在非测试代码中**零引用**；`adapters/obsidian-pipeline.js:326` 的 `new PipelineCoordinator({...})` **没有传 `visualBridge`**；全仓 `visualBridge\s*[:=]` 非测试命中 0 |

### 第四部分 互联网图片

| 条目 | 判定 | 证据 |
|---|---|---|
| §4.2 十步流程 | 做到（逻辑层） | `external-image-coordinator.js` 串起搜索→许可→尺寸→下载→落盘→造资产 |
| §4.3 默认拒绝、许可 unknown 不下载 | **做到** | 有测试断言 `downloader.calls.length === 0`；`domain/image-license.js` 四档 |
| §4.4 11 项逐条 | 见下 | 6 项做到、1 项虚报、1 项可绕过 |

| §4.4 子项 | 判定 | 证据 |
|---|---|---|
| HTTPS 优先 | 做到（更严：仅 HTTPS） | `image-download.js:311` 拒绝非 https |
| URL 与重定向校验 | 做到 | `redirect:'manual'` + 每跳 `validateUrl`（487-540） |
| 阻止本机/内网 SSRF | **未做到** | 见 §四-阻塞1 |
| 文件大小限制 | 做到 | 流式累计、超限立即中止（358-405） |
| MIME 与真实格式校验 | 做到 | 只看魔数，不信 `Content-Type`（580-595） |
| 超时与取消 | 做到 | `AbortController` + 15s（474-481） |
| **下载中断恢复** | **未做到（文档虚报）** | 全文件 grep `Range\|resume\|续传\|bytes=` **零命中**；实现在读流异常时**返回失败**（613-629），这是"中断即失败"，不是"恢复"。`docs/q3-external-image.md:49` 却写"下载中断恢复 ｜ 中断不返回半截 buffer ｜ ✅"——**把语义相反的实现勾成达标** |
| 错误记录 | 做到 | `DOWNLOAD_CODE` 14 个码 + `{ok:false,code,reason}` |
| 哈希去重 | 做到 | `saveVisual` 内容哈希命名 |
| 恶意文件拒绝 | 做到 | SVG 单独识别拒绝（341-347, 572-578） |
| 配额管理 | 做到 | `QUOTA_EXCEEDED`（221-226） |

### 第五部分 图文统一架构

| 条目 | 判定 | 证据 |
|---|---|---|
| §5.1 资产与课程/片段/时间/主题/例题/插入位关联 | 部分 | `provenance` 有 frame/atMs；"正文插入位置"实际固定追加到段末（`visual-embedder.js:174-178`），未与例题锚点关联 |
| §5.2 **AI 不得决定磁盘路径** | **未做到** | 见 §四-阻塞2 |
| §5.2 AI 不输出路径 | 做到了"契约层" | `OUTPUT_SCHEMA` 无 path 字段；`toEmbed` 只接受 `asset.path` |
| §5.3 资产存在 / SHA256 校验 / 引用合法 / 不重复插入 | **部分~未做到** | `exists` 校验只在 `embedVisuals` 内且依赖调用方注入；**模型正文里自己写 `![[...]]` 完全不受检查**（见阻塞2）；跨段去重失效（见 §四-重要5） |

### 第六部分 架构与硬性规则

| 条目 | 判定 | 证据 |
|---|---|---|
| §6.1 六层、不加功能到 main.js | 做到 | `git status` 显示 `main.js` 本轮**零改动**；CI 同款 grep 我在 12:25 复跑，`domain` 与 `ai/note/application` 均空输出 |
| §6.2-1 main.js 只装配 | 做到 | 同上 |
| §6.2-2 domain 不依赖 Obsidian/DOM | 做到 | grep 空 |
| §6.2-4 UI 不直操作存储 | **不适用/无法判定** | `ui/` 目录**不存在**（`Test-Path ui` = False），UI 仍在 `main.js` |
| §6.2-5 模型服务经适配器 | 做到 | 视觉层不调模型 |
| §6.2-6 外部图必过安全下载层 | 做到（唯一出口） | 非测试代码里只有 `external-image-coordinator` 引 `image-download` |
| §6.2-8 **不允许静默吞错** | **未做到** | `pipeline-coordinator.js` 里 `stateErrors.push` 出现 6 处，但**全文件没有任何一处读取它**（grep 只命中 `= []`/`push`/`shift`），`onStateError` 在装配层从未传入。异常被收进一个没人看的数组 = 静默吞掉。`docs/q4-visual-integration.md:115` 却写"✅ check:catch 通过；bridge 错误进 stateErrors/onError" |
| §6.2-9 未完成图片不伪装成功 | 做到 | bridge 返回 `outcome:'failed'`，有测试 |
| §6.2-10 不用临时 URL | 做到 | 无 http(s) 字面量进入正文 |
| §6.2-11 唯一事实来源 | 做到 | 沿用 JobStore |
| §6.2-12 新状态有迁移与恢复 | **未做到（已自认）** | 视觉状态只在内存；`docs/q4-visual-integration.md:119-133` 如实标注 ⚠️ |
| §6.3 数据模型 11 个概念 | 部分 | `VisualRegion/CropCandidate/VisualAsset` ✅；`ExternalImageSource` **在 contracts.js 中不存在**（grep 零命中） |
| §6.3 禁止二进制进 JobStore | 做到 | `ingest` 先 `saveFrame` 落盘再存路径（`pipeline-coordinator.js:265-277`） |
| §6.4 任务恢复 9 场景 | 部分 | 下载前/中关闭、资产写入失败 ✅；"图片已保存但任务状态未更新""重复任务执行"有既有覆盖；视觉层未持久化 |

### 第七部分 文档

| 条目 | 判定 | 证据 |
|---|---|---|
| README / ARCHITECTURE / IMPLEMENTATION_RULES / ACCEPTANCE 同步 | 做到（有更新） | 4 份都有 diff，`IMPLEMENTATION_RULES` 新增 §4.1 视觉约束 7 条 |
| `docs/LEARNING_NOTE_QUALITY_SPEC.md` | 做到 | 存在，6253 字节 |
| `docs/VISUAL_ASSET_PIPELINE.md` | 做到 | 存在，4782 字节 |
| `docs/EXTERNAL_IMAGE_SEARCH.md` | **没做** | `Test-Path` = False（用了 `q3-external-image.md` 代替；§7 是"建议"，故扣分为次要） |
| `docs/NOTE_ASSET_INTEGRATION.md` | 做到 | 存在，5300 字节 |
| `docs/quality/`（原始样本/评价/失败样本） | **没做** | 目录不存在 |
| `docs/acceptance-log.md` 追加本轮 | **没做** | mtime 仍是 2026-12-04，全文无 Q0–Q4（grep 零命中）；改用新建的 `docs/acceptance-2026-12-08.md` |

### 第八部分 测试与验收

| 条目 | 判定 | 证据 |
|---|---|---|
| §8.1 单元（15 类） | 做到 | 坐标换算/候选框/边界裁切/评分/低质量拒绝/去重/SHA256/格式/元数据/搜索解析/来源/Markdown 插入/提示词/JSON 合同/输出质量，均有对应测试文件 |
| §8.2 集成（两条链路 + 真实模块 + Fake Adapter） | 部分 | 外部图链路有集成（`external-image-coordinator.test` 用真实 AssetStore）；**视频链路无 planner→completeness→coordinator→AssetStore→NoteDraft→Markdown 的贯通测试**——`visual-asset-coordinator.test` 内部用了真实 planner+completeness+AssetStore，但**没有到 NoteDraft/Markdown**；`visual-wiring.test` 用假桥，**不经 planner**。规范 §8.2 要求"不允许只测试孤立的函数"，这条两端都差半步 |
| §8.3 故障注入 11 项 | 部分 | 逐项语义检索：超时✅ 无效图片✅ 下载中断✅ 保存失败✅ JSON 截断✅ 任务重试✅ 卸载✅ 并发编辑✅ 账本损坏✅ 资产丢失✅ 重复下载✅ ——11 项都有对应测试，但**"视觉层"的故障注入只覆盖超时/格式/配额/取消**（文档已承认） |
| §8.4 Golden Set 视觉样本 + 自动采纳人工抽检 | **没做** | 无视觉样本集，无人工抽检（文档自认） |
| §8.5 Obsidian 实机 11 项 | **没做** | 一项未做（文档自认） |
| §8.5 五档不得混同 | 部分 | 见 §五 |

### 第九部分 阶段顺序

| 条目 | 判定 | 证据 |
|---|---|---|
| Q0 只读审查、不改代码 | 做到 | q0 报告存在，无源码依赖 |
| Q1 先于 Q2 | 表面成立，实质未完成 | 文件创建时序：`follow-note.js` 改于 12:10:45、`note-quality-rubric.js` 12:11:07、`golden-set.js` 12:12:15，而 `visual-region-planner.js` 创建于 **12:12:00**——Q1 的第 8 项"对照现有输出评价质量"从未执行，Q2 就已开工。规范 §9 把"8. 对照现有输出评价质量"列为 Q1 内容 |
| Q4 以完整真实课程端到端测试 | **没做** | 无真实课程、无实机 |

### 第十部分 工程纪律

| 条目 | 判定 | 证据 |
|---|---|---|
| 1 改前读源文件与调用方 | 做到 | `enrichVisuals` 插在 `normalizeSection` 之前并写明理由；`asset-store` 复用而非另建 |
| 6 先建可重复测试再改 | 部分 | 测试与实现几乎同时落地（同一分钟内），无法从时序证明测试先行 |
| 8 无无关重构 | 做到 | `git diff --stat`：9 个文件 501 插入 48 删除，全部与主题相关 |
| 9 不删/弱化既有测试 | **做到** | `git diff --stat test/` 为空；既有 33 个测试文件 **0 改动**，我逐文件复跑 378 项与文档"既有 378 一条未改"完全一致 |
| 11 不删已有证据/资产 | 做到 | 取消时如实保留已落盘资产（`visual-asset-coordinator.js` 设计 + q2 §五说明） |
| 12 不擅自绕过正式库授权 | 做到 | 未触碰 `D:\10_Study\0-Obsidian`（我只读） |
| 13 不用 Mock 证明真实服务已接线 | 部分 | Q3 全 fake，文档如实承认为"不能证明接上真实服务"；但 `ARCHITECTURE.md:106-113` 又把经 bridge 的模块勾成"已接线 ✅" |
| 14 不用构建成功宣称实机完成 | 做到 | 无此类宣称 |
| **15 所有失败必须如实报告** | **未做到** | 见 §五 |

### 第十一部分 验收报告 A–J

| 条目 | 判定 | 证据 |
|---|---|---|
| A 本次目标 / B 原有情况 / C 修改内容 / D 架构检查 / E 测试结果 / F 真实运行证据 / G 质量对比 / H 遗留问题 / I 当前状态 / J 下一步建议 | **部分** | `docs/acceptance-2026-12-08.md` 有基线、命令、五档表、未做清单、遗留问题、回退方案（等效 B/C/E/F/I/H）；**缺 A（目标）、D（架构检查独立成节）、G（质量对比）、J（下一步建议）**。q0–q4 五份专题文档各有结构，但都不是 A–J。规范 §11 说"必须提交"，按字面未满足 |

### 第十二部分 最终愿景

| 条目 | 判定 | 依据 |
|---|---|---|
| 能识别"这里是题/这里是电路图/这里需要辅助示意图" | 部分 | 8 类 `VISUAL_KIND` 枚举齐备，但分类输入依赖**未实现**的版面提取器；无一处从真实帧产生过分类 |
| 自动完成 8 步 | 1~2 步可用 | 当前真实链路：文字笔记 ✅；图片提取/插入 **0 张真实产出** |

---

## 四、发现的问题

### 阻塞 1 — SSRF 防护可绕过：只校验主机名字符串，从不校验解析后的 IP

**规范依据**：§4.4「阻止访问本机和内网地址，防止 SSRF」；§4.4 末「不得让 AI 直接将未经验证的网络 URL 写入正式笔记」。

**证据**（`%TEMP%\vm_review\ssrf.cjs`、`dns_ssrf.cjs`，直接调用被测模块导出函数）：

```
https://2130706433/                    → BLOCKED   ✅ 十进制
https://0x7f000001/                    → BLOCKED   ✅ 十六进制
https://0177.0.0.1/                    → BLOCKED   ✅ 八进制
https://[::ffff:127.0.0.1]/            → BLOCKED   ✅ IPv4-mapped
https://[2002:7f00:1::]/               → BLOCKED   ✅ 6to4
https://[64:ff9b::7f00:1]/             → BLOCKED   ✅ NAT64 well-known
https://[64:ff9b:1::7f00:1]/           → *** ALLOWED ***   ❌ NAT64 local-use 64:ff9b:1::/48 未覆盖
https://[::ffff:0:7f00:1]/             → *** ALLOWED ***   ❌ IPv4-translated 前缀未覆盖
https://127.0.0.1.nip.io/x.png         → *** ALLOWED ***   ❌ 且 fetch 真的发出
https://localtest.me/secret.png        → *** ALLOWED ***   ❌ 且 fetch 真的发出
https://169.254.169.254.nip.io/latest/meta-data/ → *** ALLOWED *** ❌ 云元数据
https://10.0.0.1.nip.io/x.png          → *** ALLOWED ***   ❌
```

`dns_ssrf.cjs` 的实测输出（注入 fake fetch，记录真实调用）：

```
https://127.0.0.1.nip.io/secret.png
  validateUrl.ok = true | fetch 实际调用 = ["https://127.0.0.1.nip.io/secret.png"] | download.ok = true
https://a.127.0.0.1.nip.io/latest/meta-data.png
  validateUrl.ok = true | fetch 实际调用 = [...] | download.ok = true
```

**根因**：`isBlockedHost()`（`adapters/image-download.js:230-292`）是纯字符串判定；模块不 `require('node:dns')`，`doFetch` 用全局 fetch，**既不解析域名也不固定连接 IP**。因此任何"公网域名 → 内网 IP"的映射都能绕过，DNS rebinding 亦可。

**为什么它是阻塞**：这个功能的产物会**永久写入用户笔记并长期引用**，而 Q3 的威胁模型正是"攻击者控制搜索结果"——搜索结果里的 `imageUrl` 完全由第三方图源决定。用户 @ 教育网/校园网环境，内网有 NAS 与教务系统，实证价值不低。

**文档已经宣称通过**：`docs/q3-external-image.md:83`「十七个内网形态全部拦截，三个公网目标正常放行。**没有误杀公网，也没有放过内网。**」——这句话在其自选样本内为真，作为安全结论为假。

**修复方向**（供参考，不在本报告范围）：`dns.lookup(host,{all:true})` 拿到全部 A/AAAA → 逐个过 blocklist → 用 `undici` 的 `connect` 自定义或 `lookup` 钩子把连接钉在已校验的 IP 上；同时补 `64:ff9b:1::/48`、`::ffff:0:0:0/96`、`2001::/32`(Teredo)、`5f00::/8` 等前缀。

---

### 阻塞 2 — §5.2「AI 不得自行决定磁盘路径」未落实：模型可控文本有三个口子进正文

**规范依据**：§5.2「**AI 不得自行决定最终磁盘路径，也不得伪造已经保存的图片资产。**……AI 不输出真实文件路径，程序通过已经验证的资产 ID 解析本地路径」；§5.3「Markdown 组装器必须确保：图片资产实际存在；SHA256 校验通过；资源引用合法」。

**证据 1 — `alt` 图注原样插入，未转义**（`%TEMP%\vm_review\embed.cjs` T4）：

输入 `alt = '示意图 ![[../../Secret/凭据笔记]] 完'`，输出正文：

```
正文一段。

![[Video Notes/_assets/a.png]]
*示意图 ![[../../Secret/凭据笔记]] 完*
```

`note/visual-embedder.js:162-164`：

```js
const caption = String(item.request?.alt || asset.alt || '').trim();
const block = caption ? `${embed}\n*${caption}*` : embed;
```

`alt` 是**模型在 `visualRequests[].alt` 里写的自由文本**（`OUTPUT_SCHEMA` 明确要求模型填）。模型可以在这里塞任意 `![[...]]`。

**证据 2 — `pendingVisualNote` 同样不转义**（T5）：`request.alt` 直接进 `- ${what}（图片未能生成…）`。

**证据 3 — 模型正文的 `markdown` 本体完全不过滤**（`%TEMP%\vm_review\embed_inject2.cjs`）：
模型在 `markdown` 里写 `![[../../Secret/凭据笔记]]` 与 `![[Video Notes/_assets/不存在.png]]`，结果：

```
normalizeSection 保留 ../.. 路径 : true
normalizeSection 保留不存在的资产 : true
validateAssembly.ok = true
最终成品含 ../../Secret : true
最终成品含 不存在.png : true
```

即：**一条指向 vault 外的路径引用、一条指向不存在文件的引用，被组装器的全部校验放行，写进了正式笔记**。§5.3 要求的"图片资产实际存在"只对 `embedVisuals` 生成的引用生效，对模型自己写的引用完全无效——而模型正是最不可信的那一环。

**证据 4 — 资产对象里的 `path` 无格式约束**（T6）：`path='../../etc/passwd.png'` 会原样变成 `![[../../etc/passwd.png]]`。`createVisualAsset` 只做 `requireNonEmptyString(path)`，不校验是否落在 `baseDir` 内。

**为什么它是阻塞**：§5.2 是规范里少见的加粗硬约束，且它保护的正是用户库的完整性（`![[../..]]` 在 Obsidian 里可以引用到 vault 外部相对路径）。当前实现把"不把模型字符串拼进 `![[...]]`"写在了模块头注释里（`visual-embedder.js:17-18`），但**只对 `path` 做到了，对 `alt` 与 `markdown` 没做到**，而后者才是模型的真实输出面。

**修复方向**：`alt` 转义 `[`/`]`/`*`/换行；正文里的 `![[...]]` 与 `![](...)` 在 `normalizeSection` 前统一剥离或标记为待核对；`path` 必须 `startsWith(baseDir + '/')` 且无 `..`。

---

### 阻塞 3 — 测试总数系统性失真，且顶层三文档口径再次互相"对齐到同一个错值"

**规范依据**：§0「不能把历史文档中的数字直接当作当前成绩」；§11-E「必须列出命令、测试总数、通过数、失败数和退出码」。

**证据**：

| 出处 | 原文 | 实测 |
|---|---|---|
| `README.md:87` | `npm test  # 403 项：逻辑 53 + Node 350` | `test:core` = **691**（12:24），`npm test` 再加 28 |
| `ARCHITECTURE.md:14` | `2026-12-08 实测 403 项（逻辑 53 + Node 350）` | 同上 |
| `ACCEPTANCE.md:57-59` | `实测 403 项 … 逻辑 53 … Node 350（34 个测试文件求和）` | 同上；括号里"34 个测试文件"恰好暴露了错因 |
| `docs/q0-baseline-audit.md:22` | `400 项通过（含本轮新增 22 项）` | 同上 |
| `docs/q0-baseline-audit.md` §1.1 | 34 行表 | 逐行相加 453；Q2/Q3/Q4 的 14 个新文件**一个都没列**；`note-quality-rubric` 写 22 实测 25 |

`ACCEPTANCE.md:8-11` 还专门写了一段"更正说明"，说"三处互相矛盾本身说明文档没有跟代码走"——**然后本轮又造出一组新的、三处一致但整体错误、且与自身 §1.1 表冲突的数字**。规范 §0 要求的"先核实再写"在形式上做了（q0 报告确实跑了命令），在结果上失败了。

**为什么它是阻塞**：这不是排版问题。用户据此判断"400 项还是 691 项"决定的是能不能信这个项目的验证强度；而 `q1-teaching-rewrite.md` 的"已测试 403 项全绿"、"新增 25 项；既有 378 项一条未改"里，**"378 一条未改"是真的**（我逐文件复跑确认），**"403"是假的**。真假混在一句里，比全假更难发现。

**复现**：

```powershell
cd D:\9_Code_Workspace\obsidian-video-live-notes
npm run test:core          # 看 ℹ tests / ℹ pass 两行（12:24 = Node 638；12:47 = Node 693）
node -e "const j=require('./package.json');console.log(j.scripts['test:core'].match(/test\/[a-z0-9-]+\.test\.cjs/g).length)"  # 12:47 = 48
```

---

### 阻塞 4 — Golden Set 的 6 条 `real-note` 证据原文在库里查不到，等于 24/24 构造样本

**规范依据**：§2.8「至少准备 **24 个真实课程片段**」；§2.8「这些指标必须通过实际样本评估，不允许仅靠提示词自测证明」。

**证据**（`%TEMP%\vm_review\final_probe.cjs` + `provenance.cjs`）：
把 `D:\10_Study\0-Obsidian\Video Notes` 下两篇真实笔记全文**去掉所有空白**后，对 6 条 `real-note` 样本的 60 条字幕逐句做子串匹配：

```
em-gauss-dielectric      cues= 8 命中=0
em-boundary-conditions   cues= 7 命中=0
em-line-charge-field     cues= 8 命中=0
em-line-charge-gauss     cues= 8 命中=0
em-current-density       cues= 8 命中=0
em-continuity-equation   cues= 6 命中=0
```

我进一步搜了整个 vault（`*.md`+`*.json`）与宽松关键词：`那么在电介质当中`(0)、`极化电荷的体密度可以通过极化强度`(0)、`轴向分量一定会被对称位置`(0)、`用散度定理换成微分形式`(0)、`线电荷密度是rho l`(0)。同时确认两篇笔记里**不存在任何口语句式**（`呢？|呢。|我们来看|接下来看` 命中 0），它们本身就是 AI 生成的书面正文。

**结论**：这 6 条的"字幕"是**按笔记主题重写的口语化文本**，不是真实课堂字幕。`ai/golden-set.js:20-23` 的注释写：

```
* provenance 三档：
*   real-note     来自用户本机已生成的真实笔记（证据原文可查）
```

`docs/q1-teaching-rewrite.md:130` 写"证据原文取自本机真实笔记 `D:\10_Study\0-Obsidian\Video Notes` 里已生成的电磁场 P3/P4 两篇"。

**"证据原文可查"是假的。** 真实笔记里没有字幕，只有生成后的正文；从正文无法"取"出字幕原文，只能"编"。

**附带发现（同一模块的数据缺陷）**：

- `em-line-charge-gauss`：`range = {startMs:1012100, endMs:1014100}`（**2 秒**），但 8 条字幕 `cues(..., 1012100, 8500)` 覆盖 1012100–1079900（**68 秒**）。2 秒的窗口装 68 秒的字幕，这是不可能的证据包。
- `ca-thevenin`：`range` 到 180000，字幕到 184300，同样溢出。
- `em-gauss-dielectric` 等 4 条的 `range` 与真实笔记里的 `vm-segment` 标记也对不上（如 P3 首段标记 `-6720-7202` = 672000–720200 ms，样本写 671000–720000）。

**为什么它是阻塞**：规范 §2.8 的门槛是"真实课程片段"，18 条构造已经自认；现在 6 条"真实"也不成立于字面。**实际达标数 = 0/24**，而不是文档给人的"6 真实 + 18 构造"。同时 §10-15"如实报告"在这里也破了。

**注**：文档 §4.1 确实写了"这达不到规范 24 个真实课程片段的字面要求""报告里不把构造样本说成真实课堂"。**这句话本身是诚实的，但它与 `provenance: 'real-note'` + "证据原文可查"直接冲突**——诚实段落被上游的标签抵消了。

---

### 重要 5 — 跨段图片去重失效（bridge 不传 `existingMarkdown`）

`note/visual-embedder.js:236-251` 的 `embedVisuals` 支持 `existingMarkdown` 用于跨段去重，且模块自己写了"去重的兜底必须在这里做，不能指望调用方记得传入"。
但 `application/visual-pipeline-bridge.js:125-129` 传给 `embedVisuals` 的 options **只有 `exists`**（实测 `captured = {"exists":null}`）。

后果：`embedVisuals` 内的 `existingAssetIdsIn()` 只扫**本段** markdown，跨段同一张图会被重复插入。实测：

```
不传 existingMarkdown → 插入数 = 1
传 existingMarkdown   → 插入数 = 0
```

规范 §5.3 要求"图片不重复插入"。当前注释里承诺的兜底在真实调用路径上是死代码（因为 bridge 不传，且它扫的文本里本来就没有历史图）。

---

### 重要 6 — `stateErrors` 无人读取，违反 §6.2-8"不允许静默吞错"

`application/pipeline-coordinator.js` 中 `stateErrors` 出现 8 处，全部是 `= []` / `push` / `shift`；**没有任何读取**。`onStateError` 只在构造函数里赋值（:143），装配层 `adapters/obsidian-pipeline.js:326-354` 未传。

因此 `enrichVisuals` 的 catch（:896-897）把视觉异常塞进一个没人看的数组：**图片没生成、异常没人知道、正文里也不一定有标记**。

补充实测（`final_probe.cjs` 第 3 段）：**空正文 + 有 `visualRequests`** 时——

```
outcome = failed | inserted = 0
正文 = ""
正文里有没有"待补充图示"标记 : false
```

即"这一段本该有图但没生成"这件事在正文与日志里**双零痕迹**。这与 §6.2-9"不允许把未完成的图片处理任务伪装成成功"相邻——它没伪装成成功（`outcome:failed`），但也没让任何人看见。

---

### 重要 7 — 两条 §3.2 完整性检查被文档虚报为已实现

`docs/q2-visual-extraction.md:61-62`：

```
| 4. 图片中的标注是否保留 | ✅ | 标注块包含性检查 |
| 5. 坐标轴/箭头/方向是否保留 | ✅（有限） | 同上 |
```

对 `ai/visual-completeness.js` grep `标注|坐标轴|箭头|annotat|label|arrow|axis`：**只有 `normalizeBoxes(list, label)` 的参数名命中**，无任何标注/坐标轴/箭头逻辑。实际 7 个 check 里没有这两项。

规范 §3.2 第四阶段明列 8 项，实现 7 项。文档用"同上"把 8 项映射到 7 项并全部打 ✅。

---

### 重要 8 — `ARCHITECTURE.md` §1.4 把未装配的模块勾成"已接线 ✅"，与 `ACCEPTANCE.md` 自相矛盾

`ARCHITECTURE.md:106-113`：

```
| ai | ai/visual-region-planner.js | ... | ✅ | ✅ | ✅（经 bridge） |
| note | note/visual-embedder.js | ... | ✅ | ✅ | ✅ |
| application | application/visual-pipeline-bridge.js | ... | ✅ | ✅ | ✅ |
```

事实（我在 §三-第六部分已给证据）：`visualBridge` 在装配层**从未被赋值**，`createVisualPipelineBridge` 在非测试代码中零引用。按 `ARCHITECTURE.md:70` 自己的定义「已接线：真实运行链路调用它（`main.js` / `follow.js` 直接使用）」，这三行都应为 ❌。

同一事实，`ACCEPTANCE.md:30` 写「图文统一写入（Q4）｜ 🟡 部分接线」，`docs/q4-visual-integration.md:161` 写「真实装配里 `visualBridge` 仍为 `null`」。**两份顶层文档对同一状态给出不同判定**——这正是规范 §0 点名要消除的病，本轮原样复发。

（另：§1.4 的表头是"已实现/已测试/已接线"，而 §1.2 定义的三态是"已实现/已接线/已实机"并声明"不得合并"。两张表用同一版式承载不同列语义。）

---

### 重要 9 — 三条 `![[...]]` 相关的正文完整性缺口（模型正文侧）

除阻塞 2 的路径问题外：

- **图注破坏 Markdown 结构**：`alt='注\n\n## 伪造标题\n\n| a | b |…'` → 输出 `*注\n\n## 伪造标题\n\n| a | b |\n|---|---|\n| 1 | 2 |*`，伪造标题与表格直接进正文。实测 T8。
- **斜体未转义**：`alt='含*星号*的图注'` → `*含*星号*的图注*`，渲染错乱。实测 T9。
- **`resolveRequests` 误报**：两条需求指向同一张图时，第二条被判 unmatched，理由写成"本段没有与证据 evidence-frame-1000 对应的已落盘图片"——**图就在那里，只是被前一条消费了**。这句话会被 `pendingVisualNote` 写进正文，属于**产品向用户输出的事实错误**。实测 T1。

---

### 次要 10 — 边界与一致性

| 项 | 证据 |
|---|---|
| `ARCHITECTURE.md:10` Git 基线假陈述 | 写 `0effa36…（与 origin/main 一致）`，实际落后 22 个 commit；`origin/main` = `2491564` |
| `contracts.js` 无 `ExternalImageSource` | §6.3 列了该概念，`grep ExternalImageSource` 在 contracts.js 零命中（外部图来源信息散落在 `provenance` 里） |
| `ui/` 目录不存在 | §6.1 分层图与 §1.2 表都列了 `ui/`，实际无此目录，UI 仍在 `main.js`（文档已注明"待建"，故次要） |
| `docs/acceptance-log.md` 未追加本轮 | mtime 12-04，全文无 Q0–Q4；改用新文件。规范 §7 指定的是 `docs/acceptance-log.md` |
| `docs/quality/` 不存在 | §7 要求的样本/评价/失败样本目录缺失 |
| §11 A–J 缺 A/D/G/J | `docs/acceptance-2026-12-08.md` 缺"本次目标""架构检查""质量对比""下一步建议" |
| 视觉 Golden Set 未建 | §8.4 要求，文档自认 |

---

## 五、诚实性审查结论

### 5.1 做得好的部分（必须承认，否则评估本身失真）

这份交付物在"分档"上**明显高于一般水平**：

1. **五档表格是真的分开了**。`docs/acceptance-2026-12-08.md:82-95` 用九行五列表逐能力标注，其中"已实机""已验收"两列**整列都是 ❌**，没有一处含糊。
2. **主动列出"未做的验收"**（:97-104）四条，且把"没有真实裁切图可抽检"这种**对自己不利**的事实写出来。
3. **`docs/q4-visual-integration.md` §4.1 主动标 ⚠️**（视觉状态未持久化），并说明"这是有意的取舍，不是遗漏"，还写了"如果要覆盖需要补"。
4. **`docs/q2-visual-extraction.md` §4.2「诚实标注的能力上限」** 承认"电路图拓扑完整性只做到部分"，并解释为什么回退整帧。
5. **`docs/q1-teaching-rewrite.md` §5.2 主动记录自己犯过的错**（把提示词示例误当成真实笔记缺陷），并说明为什么会犯。这条尤其难得。
6. **`q1` §4.1 明写"这达不到规范 24 个真实课程片段的字面要求"**。
7. **既有测试 0 改动**（378 项逐文件复跑吻合），符合 §10-9。

这些都要算进评价。**问题不在"全盘吹牛"，在于三类具体的失真点被夹在这些诚实段落之间，而诚实段落反而降低了读者警惕。**

### 5.2 三类失真

| # | 失真类型 | 具体表现 | 为何严重 |
|---|---|---|---|
| 1 | **把子集当全集** | 34 个文件的 403 被写成 `npm run test:core` 的实测值，三份顶层文档 + q0 + q1 一致采用；q0 §1.1 表与 §1 自相矛盾（453 vs 400），且漏 14 个新测试文件 | 用户据此判断"验证强度"，而这是最容易被引用的一行；错法"三处一致"制造了"已经核对过"的错觉 |
| 2 | **把构造说成真实** | 6 条 `provenance:'real-note'` 的字幕在 vault 里 60/60 查不到；注释写"证据原文可查"；q1 写"证据原文取自本机真实笔记" | 规范 §2.8 的核心门槛就是"真实课程片段"；这个标签直接决定 Golden Set 能不能当证据用 |
| 3 | **把未实现勾成已实现** | §4.4"下载中断恢复 ✅"（无 Range/resume）；§3.2 第 4/5 项"✅ 标注/坐标轴"（无该逻辑）；§6.2-8"✅ 错误进 stateErrors"（无人读取）；§1.4"已接线 ✅（经 bridge）"（bridge 从未装配） | 四处都在"逐条对照表"里打 ✅。对照表是最强的说服格式，也是错误最贵的格式 |

### 5.3 直接回答任务书的三问

- **"有没有把测试全绿说成质量变好？"**
  **没有直接说**，而且 `docs/q0-baseline-audit.md:197` 还专门写"最需要警惕的自我欺骗：把测试全绿当成质量变好"。但 `docs/q1-teaching-rewrite.md:278`「已测试｜`test:core` 403 项全绿」放在"五档"表里，读者极易读成"Q1 已通过验证"——而 Q1 的核心（真实课程对照、4.2/5 人工评分）在同文档 §七 才说没做。**格式上分开，阅读顺序上未分开。**

- **"有没有把未接线说成已完成？"**
  **有一处明确违规**：`ARCHITECTURE.md` §1.4 的"已接线 ✅（经 bridge）"三行。其余文档（ACCEPTANCE 🟡、q2/q3/q4 自认）是诚实的。**因此这是文档间矛盾，不是全体撒谎**——但矛盾本身正是 §0 要治的病。

- **"有没有把构造样本说成真实课堂？"**
  **有**：`provenance` 标签与"证据原文可查"的注释。虽然 q1 §4.1 有一段坦白，但坦白的是"18 条构造"，**没有坦白"另外 6 条也不是原文"**。

### 5.4 一句话

**这份交付物的诚实度是"局部很高、整体失真"**：它把该说没做的事说了，却在**最容易被引用的三个数字/标签上给了错值**，并且这三处错值都出现在"看起来很严谨的对照表"里。

---

## 六、客观做不到的部分（不计为缺陷）

以下受环境限制，属"本机没有这个条件"，需要用户提供才能验证。**它们不等于实现有问题**，但**必须与"已做到"分开列**，且不能因为"做不到"就免掉"该标未做"。

| # | 做不到的事 | 客观原因（我核实过） | 正确的表述方式 |
|---|---|---|---|
| 1 | §2.8 双提示词对照 + 4.2/5 人工评分 | `data.json` 的 `apiKey` 为空串（我读了 `D:\10_Study\0-Obsidian\.obsidian\plugins\video-margin\data.json`）；24×2=48 次付费调用需用户授权 | "评估基础设施已建，评分未跑" ✅ 文档已这样写 |
| 2 | §8.5 Obsidian 实机 11 项 | 需真实 Obsidian 会话 + 真实 B 站播放 + 会改动用户正式库 | "一项未做" ✅ 文档已这样写 |
| 3 | §3 真实裁切图与视觉 Golden Set | 裁剪器 `crop({buffer,rect,mime})` 需 canvas/sharp，Node 侧无实现；版面线索（OCR/连通域/UI 遮挡）需 Electron 侧 | "无真实裁切图可抽检" ✅ 文档已这样写 |
| 4 | §8.4 自动采纳样本人工抽检 | 依赖 #3 | 同上 |
| 5 | Q4 "以完整真实课程端到端测试" | 依赖 #1 #2 | "未做" ✅ 文档已这样写 |
| 6 | Q3 真实图源 | 接哪家、用谁密钥是产品决策。**复核期间新增了 `adapters/deepseek-image-search.js`（12:43）**，说明已在推进；但 12:48 时它仍不在任何装配路径，`docs/q3-external-image.md` 也未同步提及 | 新模块的文档同步**尚未完成**（q3 文档 mtime 12:20，早于模块 12:43） |
| 7 | 跨帧去重策略 | 产品判断（同一板书在不同时间讲，可能确实要各插一次），文档已说明留给产品决定 | 合理 |
| 8 | 视觉状态持久化 | 规范 §6.3 禁止二进制进 JobStore，派生物可重建 | 合理，且已标 ⚠️ |

**注意一条界线**：上表第 1–5 项"做不到"是**真做不到**；但**"做不到"不能解释 §2.8 的 6 条被标成 real-note**——那不需要 API Key，只需要诚实命名（`reconstructed-from-note`）。同理，"没有真实服务"不能解释"下载中断恢复 ✅"。

---

## 附：本报告所有实测命令

```powershell
cd D:\9_Code_Workspace\obsidian-video-live-notes

# 数字
npm run test:core                     # Node 638（12:24，合计 691）→ Node 693（12:47，合计 746）
npm test                              # core + future(28)
npm run check:catch                   # ✅ 11 项自测 + 扫 36 文件
npm run check:stats                   # ✅ 表格自洽
npm run build                         # dist.main.js 397.4kb / 406982 B
node -e "..."                         # 逐文件 test 计数，见 %TEMP%\vm_review\counts.cjs / repro.cjs

# SSRF（自写，不依赖对方测试）
node %TEMP%\vm_review\ssrf.cjs        # 30 条 URL
node %TEMP%\vm_review\dns_ssrf.cjs    # DNS → 内网 + fetch 真实调用记录

# 视觉嵌入 / 路径
node %TEMP%\vm_review\embed.cjs       # T1–T9 对抗输入
node %TEMP%\vm_review\embed_inject2.cjs   # 组装器是否拦模型自写的 ![[...]]
node %TEMP%\vm_review\dedupe.cjs      # 跨段去重
node %TEMP%\vm_review\store.cjs       # AssetStore 幂等/配额/mime
node %TEMP%\vm_review\final_probe.cjs # provenance 逐句比对 + 空正文

# 装配与 provenance
Select-String -Path adapters/obsidian-pipeline.js -Pattern "visual"
Get-ChildItem -Recurse -Include *.js | Select-String -Pattern "createVisualPipelineBridge"
git merge-base --is-ancestor 0effa36 HEAD; git rev-list --count 0effa36..HEAD   # 22
```

临时脚本全部位于 `%TEMP%\vm_review\`，**未污染仓库**；`git status` 中无本报告以外的由我产生的文件。
