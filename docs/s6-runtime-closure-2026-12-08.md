# S6 · 运行时闭环与资源安全 — 验收报告

- 基线：`e0a442f`（S1–S5 收尾）
- 本轮：`5afb2a6` … `ea902ae`，5 次提交，`e0a442f → ea902ae`
- 时间：2026-12-08
- 分支：`main`，已推 `origin`，5 次 CI 全部 `success`

本报告按 A–J 分节。每节区分五种状态，措辞是判据不是修辞：

| 标记 | 含义 |
|---|---|
| **已实现** | 代码在仓库里，能指出具体文件与位置 |
| **已测试** | 有自动化用例覆盖，且在本次运行中通过 |
| **已接线** | 从真实入口（`createPipeline2` / 工具栏点击）能走到该代码 |
| **已实机** | 在本机真实 Electron + 真实 Obsidian 里跑过，有运行证据 |
| **已验收** | 上述四项齐备，且结论经过反向验证 |

**没有做到 `已验收` 的，本节会明说卡在哪一条。**

---

## A. 本轮要解决的问题

上一轮结束后提交者为"S1–S5 全部完成"，审查者复核后提出两个代码级阻断项与一项防御性缺口，并把它定为 S6。本轮按 S6-A…E 五项执行。

先记录一个判断上的分歧：审查者把 `externalImages` 注入断点定性为"Q3 未接通"。本轮实测确认——**它比这更严重**。同一处还有第二个拦截（`visualAssets !== true` 直接返回 null），两个缺陷叠加，使"只开联网搜图"这一配置在装配层就被毙掉。单修注入仍然不通。

---

## B. S6-A：Q3 依赖注入断点

**已实现**

`adapters/obsidian-pipeline.js` 的 `createVisualBridge` 现在：

1. 签名接收 `externalImages`，并透传给 `new VisualPipelineBridge`；
2. 启用判据从 `settings?.visualAssets !== true` 改为 `videoEnabled || externalEnabled`，其中 `externalEnabled` 读 `imageSearchText` / `imageSearchByImage`，与 `createExternalImageRuntime` 用同一组开关；
3. 视频裁切组件（`cropper` / `layoutExtractor` / `visualCoordinator`）只在 `videoEnabled` 时创建。

**已测试** — 新增 12 项（`pipeline-assembly` 11→17，`p1c-wiring` 14→20），分两层：

| 层 | 文件 | 守什么 |
|---|---|---|
| 装配函数 | `test/pipeline-assembly.test.cjs` | 按 `createVisualBridge({...deps, externalImages})` 调用，检查四种开关组合 |
| 真实装配链 | `test/p1c-wiring.test.cjs` | 走完整 `createPipeline2`，从 `coordinator.visualBridge` 取回实例 |

**已验收** — 反向验证：把 `externalImages` 参数与透传改回原样，5 条用例失败（含经过 `createPipeline2` 的那条）：

```
✖ 只开联网搜图：桥必须真的拿到外部协调器（S6-A 断点）
✖ 两者都开：视频与外部两个来源同时到位
✖ 只开外部搜图：不裁视频也要装配成功（上一版在这里返回 null）
✖ 只开以图搜图也算启用（与文字搜图是同一判据）
✖ 两者都开：视频优先，外部是补充
```

**已实机** — 隔离库重载后 `bridgePresent: true`、`bridgeHasVideo: true`。外部搜图受 `imageSearchText: false` 限制未开启，**这一路没有实机跑到真接口**，见 H 节。

---

## C. S6-B：图片下载的内存边界

**已实现** — `adapters/image-download.js`

上一版 `createPinnedHttpsTransport` 把 `res.on('data')` 的块全部推进数组，`end` 时才 `Buffer.concat`，再包成只 yield 一次的生成器。于是 `readBodyLimited` 的"流式超限中止"在**默认生产路径上从未生效**——限制只挡住了落盘，没挡住整包进内存。对没有 `Content-Length` 的 chunked 响应，服务端可以一直发，本进程就一直收。

改为：

- `IncomingMessage` 经一层 async generator 交出，每块到达即可消费；
- 生成器 `finally` 里确保 `res` 被销毁（提前 break 时这就是断连接的地方）；
- `arrayBuffer()` 保留但默认下载路径不再使用，与 `body` 共用同一个生成器实例；
- `cancel()` 直接 destroy，不读空未知长度的响应体；
- `readBodyLimited` 在超限 / 取消 / `Content-Length` 提前拒绝三处都主动 `abortResponse()`；超限时先清空已读 chunks（整段放弃，不是截断保留）。

**已测试** — `image-download` 48→52，新增 4 项，全部落在**默认传输层 + 真实 TLS socket**：

| 用例 | 断言 |
|---|---|
| 无 Content-Length 的 4 MiB chunked，上限 64 KiB | 返回 `TOO_LARGE`；服务端不得发完；中止后连接必须断开 |
| 传输层 body 可增量消费 | 首块到手时服务端仍在发，且能连续读第二块 |
| 下载器拒绝本机地址 | `127.0.0.1` / `localhost` / `[::1]` 均 `BLOCKED_HOST` |

测试资产 `test/fixtures/tls-{cert,key}.pem`：自签名，SAN 含 `localhost` / `rdr.invalid` / `chunked.invalid`，2026-12-08 生成，仅测试用。

**已验收** — 反向验证：换成 `e0a442f` 的旧实现后：

```
✖ 无 Content-Length 的 chunked 响应超限时立即中止
  断言失败：服务端不该被允许发完 4 MiB（实际已发 4194304 字节）
✖ 传输层交出的 body 是可增量消费的流
  直接超时（整包缓冲等了 8s 未返回）
```

这两条正是旧行为的指纹：**4 MiB 全进了内存**，且**拿到 response 时数据已经收完**。

**需要说明的取舍**：下载器的 SSRF 防护按设计拒绝本机地址，所以下载器层永远连不到本机测试服务。为了跑通测试而放宽白名单，等于拿安全边界换覆盖率。因此超限与流式两条落在传输层 + 读取层（那正是缺陷所在），另加一条用例钉住"本地地址确实被拒"，三条合起来才完整。

---

## D. S6-C：安全过滤的依赖约束

**已实现** — `application/pipeline-coordinator.js`

上一版 `sanitizeDraftEmbeds` 有三条降级路径会放行未经校验的草稿：没注入 `embedSanitizer` 直接返回原草稿；有 sanitizer 但没有 `stripEmbeds` 且 `sanitizeEmbeds` 抛错时记录后返回原草稿；未装配 `assetStore`。生产装配碰巧总会传全，放行分支从未暴露。

改为：`PipelineCoordinator` 构造时校验 `embedSanitizer` 与 `stripEmbeds`，缺失即抛，与其余九个必需依赖同级；运行时若被判空则抛错而不是返回原草稿，由调用方 catch 成可重试失败；删掉"无兜底剥离能力时 return draft"分支。

**已测试** — 两条新用例（缺 `embedSanitizer` 抛错、缺 `stripEmbeds` 抛错），并同步修正五处构造 coordinator 的测试文件。

**顺带修掉一处被掩盖的测试缺陷**：`visual-wiring` 的 `makeCoordinator` 没有 `assetStore`，过滤器无法证明资产存在而移除图片。上一版因为过滤器压根没执行，"图片进正文"那条用例是**假通过**。现在默认提供 `assetStore.has`。

**已验收** — 反向验证：删掉构造校验后两条用例失败；改为运行时抛错后，原有 16 项行为用例全部保持通过（说明没有把正常路径一并打死）。

**未实机验证**：这是构造期约束，生产装配必然满足，实机上无法构造"缺依赖"的插件实例而不改源码。如实记为**已实现 + 已测试 + 已接线**，`已验收` 的依据是反向验证而非运行证据。

---

## E. S6-D：真实工具栏完整跟随

这是本轮的重点，也是唯一一次**从用户点击开始**的验证。前两轮的所有"端到端"都是探针直接调 `coordinator.enrichVisuals` / `commitDraft`，恰好绕过了"模型会不会主动提需求"这一环。

### E.1 第一次跑：链路通，但一张图都没有

用探针 `tools/s6d-toolbar-follow-probe.cjs` 点真实 `.vm-rec` 按钮：

- `followStarted: enabled=true, phase=armed`
- `jobQueued` 45.1s → `jobCommitted` 10.0s
- 笔记 63 → 393 字节，手写基线保留
- **`embedCount: 0`**

查桥日志：`outcome: skipped-no-request, requests: 0`。不是接线坏，是**模型没有提出视觉需求**。

### E.2 查出系统性缺陷：79 个任务，0 次请求

扫任务账本：

```
按课程分组：6 门课（含 B 站板书课）、79 个任务
hasVisual: 0         ← draft 里出现过 visualRequests 的任务数
```

其中 `bilibili:BV1Jc6TYoEzQ#p7` 有 14 个任务、全部带截图证据，`hasVisual` 仍是 0。

**根因在提示词**：全篇把画面当**文字来源**讲（"只写看得清的部分""板书不清待核对"），从没说过"板书/图表的形状本身承载信息，可以请求裁成图"。模型于是只从画面里抄文字，不会想到还可以要一张图。

**这不是阈值问题，是缺口问题。**探针是手工构造 draft 传进 `enrichVisuals` 的，完美避开了被修的那一环。

### E.3 修复与真实模型验证

提示词补一段可自检的判据（该写/不该写/单段上限，判据是"读者只看文字能否还原这段信息"），`PROMPT_VERSION 3.0.0 → 3.1.0`。

用 `tools/visual-request-live.cjs`（真实 DeepSeek + 真实课程截图）验证：

| | 改前 | 改后 |
|---|---|---|
| 触发率 | 0/79 任务 | 2/4 次运行 |

请求内容质量可查（run 2）：

```
purpose: 保留整页板书：积分形式的完整等式链、微分形式公式、
         以及"介质不连续失效""散度只与该点体电荷密度有关"两条适用说明
alt:     投影页面标题为"2.2 电场的高斯定律"……
```

其中两次 `finish_reason=length`（`max_tokens=3000` 偏小）导致 JSON 截断解析失败，被误记为"没请求"。提到 8000 后正常。**这是测量口径问题，已修正并记录在脚本注释里**——截断与"没请求"混成同一个假结论，正是这类验证最容易翻车的地方。

### E.4 第二次跑：完整闭环

同一个探针，改到 B 站板书课 P7：

```
clickToolbar      clicked=true  label=跟随笔记开关
followStarted     enabled=true  phase=armed
jobQueued         21.1s  → job:seg:bilibili:BV1Jc6TYoEzQ#p7:46419-66843
jobCommitted      10.0s  → status=committed, attempts=1, lastError=null
                  draftHasVisualRequests=true
noteAfter         bytes=1430, embedCount=1
                  embeds=[Video Notes/_assets/bilibili_BV1Jc6TYoEzQ_p7/sha256-f850b332c1d2892b.png]
                  embedFiles=[{exists: true}]
```

**人眼确认**了那张图：1174×642，整页 PPT 从标题「5.3.1 直角坐标系下的分离变量法」到三个本征方程完整保留，无播放器 UI 残留、无横幅、无裁切残缺。

### E.5 又抓出一个真实缺陷：正确公式被判成补全

对着图读代码，发现笔记里三处公式被替换成 `\cdots`，并追加一句：

> 待核对：板书中的 dz、dx、dy 在证据里找不到，已按保守写法保留缺口，待核对。

而图上的 PPT 明明白白印着 `∂²f/∂x² + ∂²g/∂y² + ∂²h/∂z²`，三个微元一个不少。

**根因** `ai/formula-guard.js`：判据只用字幕文本对照。这一段字幕是"利用正交性确定积分常数""直角坐标系下的拉普拉斯方程"——老师根本没念公式。字幕是语音、公式是画面，本来就是两条证据通道；用"语音念没念"核对"画面写没写"，结论必然把正确内容判成编造。

修复：有截图证据时跳过这条判据（`skipped=true` 并给出原因），交由提示词约束忠实抄写。这与既有的"无字幕时跳过"是同一条原则：**无法核对，不等于核对不符**。

**已验收** — 两条测试钉住取舍：有截图时跳过；同一段**无截图时仍判补全**。反向验证：移除 frames 分支后前者失败、后者仍通过——证明判据只是缩小了适用面，没有被整体放松。

### E.6 重启复查

真实进程 `Stop-Process -Force` 后重新拉起：

```
note        bytes=2286, hasHandwritten=true, embedCount=1
embeds      [sha256-f850b332c1d2892b.png]   exists=true
resumed     resumable 2, blocked 0, unbound 0, committed 80, failed 1, errors []
bridge      present=true, enabled=true
```

笔记与资产完好，恢复无错误，已提交任务未重复入队。

**E 节结论：已验收**（已实现 + 已测试 + 已接线 + 已实机 + 反向验证）。

---

## F. S6-E：旧资产保护性迁移

**已实现** — `tools/asset-migrator.cjs`（plan / apply / verify）+ `tools/migrate-legacy-assets.cjs`（CLI）

旧缺陷留下了两类孤儿目录：

- `bilibili_BV1Jc6TYoEzQ#p7` — `#` 在 wiki 链接里是**标题锚点**语法，`![[.../bilibili_X#p7/a.png]]` 会被解析成"文件 bilibili_X，锚点 p7/a.png"，图片永远显示不出来；
- `vault_.mp4` — `vault:课程/无字幕语音课.mp4` 的冒号换成下划线后，`/` 又被当成路径分隔符层层 mkdir，真正的文件名被吃掉只剩扩展名。**这个名字里已经不含原文件名**，纯字符串推导只能猜。

设计上守四条：dry-run 默认；复制→逐文件 sha256 比对→全一致才删源（不是 mv）；引用与文件同批迁；账本是否改写由"有没有引用"自决（不靠调用方记得）。

**开发中被测试抓到的两个自身缺陷**（记在这里，因为它们同类）：

1. 引用匹配写成 `![[<dir>/`，只有目录名紧跟 `![[` 才命中。真实引用是 `![[Video Notes/_assets/<dir>/a.png]]`，**一条都匹配不到**——会把目录搬走、笔记留旧路径，正好造出死链接。改为匹配路径中段 `/<dir>/`。
2. `plan` 返回值漏带 `assetsDir`，`apply` 报 `path must be of type string`。

**已测试** — `test/asset-migrator.test.cjs` 10 项，守四条不可逆失败 + 账本反查 + 目标已存在只补缺 + 冲突不覆盖 + verify 能发现坏链接 + 用"复制函数写坏内容"模拟校验失败。

**已实机** — 隔离库真实执行：

| | 迁移前 | 迁移后 |
|---|---|---|
| 旧目录 | 4 个（47 文件） | 0 |
| `p7` 文件数 | 6（+#p7 的 22） | 28 |
| `vault_课程_无字幕语音课.mp4` | 7（+vault_.mp4 的 8） | 15 |
| 账本引用 | 123 处含旧路径 | `#` 路径归零 |
| verify | — | 7 目录 / 145 文件 / 0 坏链接 |

Obsidian 重载后逐条核对：**161 条资产路径全部存在，含 `#` 的归零**，`resume()` 报 `errors []`。再跑 dry-run 输出"没有需要迁移的旧目录"（幂等成立）。回滚依据落盘 13,706 字节，记录 47 个文件的源/目标/哈希/字节数。

**未覆盖**：隔离库里这批账本任务的 `courseAssetKey` 字段为 `null`（迁移前的历史数据），所以走的是"从 sourceKey 现推"这条路。**没有验证过"账本已带 courseAssetKey"的形态**，见 H 节。

**F 节结论：已验收**（仅限隔离库；正式库未执行，也不需要执行——正式库从未被 2.0 写入）。

---

## G. 与上一轮结论的对账

| 上一轮说法 | 本轮核实 |
|---|---|
| "Q3 联网搜图链路已闭合" | **不成立**。注入断点 + 启用判据双缺陷，只开搜图时桥根本造不出来。已修。 |
| "S1 嵌入过滤已修，仅剩防御性缺口" | 缺口属实（依赖缺失即放行）。已改为必需依赖。 |
| "Q2 视觉核心链路已实机验证" | **部分不成立**。验证靠探针手工构造 draft，从未验证"模型会不会自己提需求"。实测 79 任务 0 请求。已修提示词并实测 2/4。 |
| "图片下载有流式字节限制" | 限制代码存在，但在默认路径上**不生效**（数据先整包进内存）。已改为真流式。 |
| "旧资产目录迁移未完成" | 已完成（隔离库），工具与回滚依据齐备。 |

---

## H. 本轮**没有**做到的事（逐条列出，不含糊）

1. **外部搜图真实接口未联调**。S6-A 修的是注入与启用条件，测试用替身协调器。真实 DeepSeek 搜图 → 下载 → 许可判定 → 落盘 → 进正文这条完整链**没有跑过**。理由是隔离库 `imageSearchText: false`，且这会产生真实计费。

2. **S6-C 无实机证据**。构造期约束，无法在真实插件里构造缺依赖实例而不改源码。结论依据是反向验证。

3. **迁移工具只在隔离库跑过**。正式库 `D:\10_Study\0-Obsidian` 全程未写、未扫（除只读确认库名）。迁移工具对"账本已带 courseAssetKey"的形态未验证。

4. **只验证了本地视频与 B 站 P7 两条来源**。工具栏跟随没有在"无字幕 + 需 ASR"路径上跑（本地语音课那段是纯转写，模型据新判据判断不需要配图——这是**合理行为**，但也意味着那条路径下的视觉触发未被验证）。

5. **笔记质量未做人工评分**。Golden Set 上一轮是 24/24 解析通过、8/24 有 `formula-without-derivation` 警告；本轮改了提示词，**没有重跑 Golden Set**，提示词改动对整体写作质量的影响未测量。

6. **端到端耗时只有单次样本**：`jobQueued` 21.1s / 45.1s，`jobCommitted` 10.0s。不是统计值，不能当 P95 用。

7. **`vault_.mp4` 的推导依赖账本**。若某个旧目录在任何账本任务里都没留下证据路径，工具会报 warning 而不猜——这是刻意的，但也意味着那类目录需要人工。

---

## I. 本轮共交付

| 提交 | 内容 |
|---|---|
| `5afb2a6` | S6-A 修复 externalImages 注入断点，拆分两个来源的启用条件 |
| `e4233c0` | S6-C 嵌入过滤器改为必需依赖 |
| `c3dede2` | S6-B 图片下载默认传输层改为真流式 |
| `71b37fc` | S6-D 补提示词配图判据，修正截图段公式被误判为补全 |
| `ea902ae` | S6-E 旧资产保护性迁移工具 |

自动化测试：`test:core` **940** 项（逻辑 53 + Node 887），`test:future` 28 项，全通过。
空 catch 检查：43 个文件无命中。构建：`dist.main.js` 631.2 kB。

新增文件：

- `tools/asset-migrator.cjs`、`tools/migrate-legacy-assets.cjs`
- `tools/s6d-toolbar-follow-probe.cjs`（工具栏完整跟随探针）
- `tools/visual-request-live.cjs`（真实模型配图需求验证）
- `test/asset-migrator.test.cjs`、`test/fixtures/tls-{cert,key}.pem`

---

## J. 下一阶段建议（不自行开工）

按证据缺口排序，只列**已知未验证**的部分：

1. **外部搜图真实联调**（H-1）。这是 Q3 唯一的空白，且会产生计费，需要明确授权。
2. **重跑 Golden Set**（H-5）。提示词从 3.0.0 到 3.1.0 是实质改动，写作质量的影响必须有数据。
3. **"无字幕 + 需 ASR + 有板书"路径的视觉触发验证**（H-4）。这是 B 站本地缓存课最常见的形态。
4. **账本已带 `courseAssetKey` 的迁移形态**（H-3），以及是否需要给迁移工具加 `--rollback`。
5. **多任务并发恢复**与端到端耗时统计（H-6）。

---

## 附：本轮的方法论教训

上一轮记过一条：「模块对但数据流断在字段名上」。本轮把同类错误又遇到两次，形态不同、根因相同：

- **`externalImages` 注入了但签名不接** —— 调用方与实现方的接缝；
- **视觉能力已接线，但模型从不请求** —— 链路与触发条件的接缝；
- **`readBodyLimited` 有流式限制，但上游先整包缓冲** —— 限制与数据源的接缝。

三次都是"被验证的每一段自身正确，断在两段之间"。因此本轮把测试层次固定为：单元 → 模块集成 → **装配（真实工厂的依赖注入）** → 运行时 → 端到端 → 恢复。S6-A 的反向验证特意落在装配层而不是单元层，就是因为单元层已经证明过一次"看起来对"。

另一条：**验证工具本身也会骗人**。`max_tokens=3000` 导致 JSON 截断，被记成"模型没请求配图"，差点得出"提示词修了也没用"的错误结论。测量口径必须先自证，再据此下结论。
