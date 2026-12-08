# G0 基线对账（2026-12-08）

> 本文件是 v2 优化方案（`video_margin_global_optimization_v2_2026-12-08.docx`）
> 第 7 节风险清单的**逐条源码核实结果**。它的作用是给后续 issue 与 PR 提供
> 唯一事实来源：哪些说法成立、哪些不成立、哪些部分成立。
>
> 核实方式：在本机真实工作树（`D:\9_Code_Workspace\obsidian-video-live-notes`）
> 上执行 `git`、`node tools/test-counts.cjs`、`npm run test:core`、`grep`/文件读取。
> 未执行的部分在最后一节明确列出，不冒充已核实。

## 0. 锁定基线

| 项 | 值 |
|---|---|
| 分支 | `main`，与 `origin/main` 一致（`git rev-list --left-right --count` = `0 0`） |
| HEAD | `1ea4db8` docs(S6): A-J 十节验收报告 |
| 工作树 | 干净（`git status --porcelain` 0 行） |
| 版本 | `package.json` version `0.4.12` |
| 插件主文件 | `main.js` 3348 行 |
| 测试口径 | `node tools/test-counts.cjs`：逻辑 53 + Node 887 = **940 项**；`test:future` 28 项 |

`dist.main.js` 被 `.gitignore` 忽略，不是受版本控制的产物——审查 `main.js` 时
不能把 `dist.main.js` 的命中当源码事实。

## 1. 测试数与文档口径

`tools/test-counts.cjs` 实测（2026-12-08T06:38:48Z）：

```
逻辑测试（test/logic.test.cjs）  53 项  通过 53  失败 0
Node 测试（node --test）         887 项  通过 887  失败 0
npm run test:core 合计           940 项
npm run test:future              28 项  通过 28  失败 0
测试文件：脚本引用 59 个 / 磁盘 59 个  ✅ 一致
```

`npm run test:core` 独立跑过一遍，`tests 887 / pass 887 / fail 0`，退出码 0。

**三份文档全部落后于真实值**，且落后的是同一个旧数字：

| 文件 | 行 | 当前写的 | 真实值 |
|---|---|---|---|
| `README.md` | 87 | 核心 831 项（逻辑 53 + Node 778） | 940 项（53 + 887） |
| `ARCHITECTURE.md` | 14 | 831 项（逻辑 53 + Node 778） | 940 项（53 + 887） |
| `ACCEPTANCE.md` | 57 | 831 项 | 940 项（53 + 887） |

结论：**该说法成立**。而且这不是"抄错一次"，是同一个数字被抄进三份文件后
再没有随测试增长更新过。修法不应是手抄新数字（下次还会漂移），而是让 CI
在文档数字与 `tools/test-counts.cjs` 输出不一致时失败。

## 2. F-01 正文占位语

**该说法成立**，且比文档描述更具体——占位语是提示词里的**显式指令**，
不是模型自发行为：

| 位置 | 内容 |
|---|---|
| `ai/prompts/follow-note.js:35` | `证据看不清时写"（此处板书不清，待核对）"，不要猜。` |
| `ai/prompts/follow-note.js:44` | `拿不准的一律进 uncertainClaims，并在正文对应位置写待核对。` |
| `ai/prompts/follow-note.js:57` | `宁可给出半条公式加"待核对"` |
| `ai/prompts/follow-note.js:158` | 视觉请求的反例里同样写这句 |
| `ai/prompts/follow-note.js:187` | `buildUserMessage` 的 speechGap 分支再要求一次 |

补充事实（文档未提，但影响改法）：

- `uncertainClaims` 目前**只有形状校验**：`contracts.js:518` 只检查它是数组，
  不校验元素字段；`ai/response-parser.js:96/123` 原样透传或置空。
- `note/markdown-assembler.js` 里**完全没有** `uncertainClaims` 的引用——
  即现在这个字段既不进正文、也没有渲染出口。
- 因此"把占位语改成结构化对象"不是改提示词就完事：解析器、契约、UI 展示位
  三处都缺，必须一起做，否则只是把污染从正文搬到没人看的数组。

## 3. F-02 用户偏好未进入生产请求

**该说法成立**，位置精确：

- `ai/prompts/follow-note.js:166` 定义 `buildSystemPrompt({ customPrompt = '' } = {})`
  ——支持注入。
- `application/pipeline-coordinator.js:1145` 调用的是
  `this.prompt.buildSystemPrompt({})` ——**传空对象**。
- 对照 `ai/golden-set-runner.js:74` 传的是 `buildSystemPrompt({ customPrompt })`
  ——评测链路传了，生产链路没传。这是典型的"评测比生产更宽松"。

结论：设置页保存的 `settings.prompt` 对 2.0 生产链路**不生效**。
`main.js:986` 的旧 `ModelAdapter.generate` 里是生效的
（`buildNotePrompt(s.prompt === DEFAULT_PROMPT ? '' : s.prompt)`），
但旧链路已不是唯一写入口。

## 4. F-03 max_tokens 口径

**部分成立，文档结论需要修正。**

真实分布：

| 位置 | 值 | 归属 |
|---|---|---|
| `adapters/obsidian-pipeline.js:367` | 4000 | **2.0 生产链路**（唯一写入口） |
| `main.js:989` | 1200 | 旧 `ModelAdapter.generate` |
| `main.js:2657` | 4000 | 整理笔记（tidy）链路 |

文档说"生产 modelAdapter max_tokens=1200"是**错的**：2.0 生产适配器已经是 4000，
1200 属于旧链路。`adapters/obsidian-pipeline.js:362-366` 的注释还留着这段历史
（1200 触顶过，改成 4000）。

但文档的**方向对**：三处硬编码常量、没有单一来源、Golden Set 另建一套。
该修的是一致性与单一配置工厂，不是"把 1200 调大"。

## 5. F-04 视觉请求只接受 video_crop

**该说法成立**：`ai/prompts/follow-note.js:151` 明确
`kind 取 video_crop；需要外部补充图的场景留待后续阶段，本字段暂不接受`。

补充：`ai/image-need-planner.js` 已实现"要不要联网搜图"的判定（含 `COVERED_RATIO = 0.6`
依据），`application/visual-pipeline-bridge.js` 已有 `externalImages` 接入点。
所以缺的不是能力，是**把 prompt 的 visualRequests 与 planner/bridge 打通**。

## 6. F-05 外部图 Provider 真实服务未联调

**该说法部分成立，需修正表述**：

- `adapters/obsidian-pipeline.js:615` 真实创建了
  `createExternalImageRuntime({ settings, getModel, assetStore, onState: null })`
  并注入视觉桥（`:658`）与 coordinator（`:661`）。
- 即**装配已接线**，不存在"传了 null 就静默跳过"。
- 未做的部分是：真实 Provider 请求未跑通、许可检查与流式下载未在真实网络下验证。
  这一点 `docs/q0-q4-remediation-2026-12-08.md:230` 已自认。

结论：不改"未接线"的说法，改"未联调"的说法。UI 不得显示"搜图已启用"仍成立。

## 7. F-06 设置页与唯一链路矛盾

**该说法成立**，这是本轮最该先修的**可见矛盾**：

- `main.js:1183-1191` `setupPipeline2()` 首次装配时强制把
  `settings.pipeline2 = true` 并落盘，注释写明"产品只有一条链路"。
- `main.js:3029-3046` 设置页仍然提供开关，文案是
  `新架构：…默认关闭，旧链路不受影响。` / `关闭时完全走旧链路；开启后新架构接管…`。
- 更要紧的是 `:3043-3046`：关闭开关会 `pipeline2.dispose(); this.pipeline2 = null;`，
  而写入口 `main.js:2118-2123` 的注释说旧链路分支已删、只剩 `ingestIntoSegment`。

即：用户在设置页关掉开关后，**跟随不再有写入口**，但界面告诉用户"回到旧链路"。
这是"设置界面承诺了一件代码里不存在的事"。

## 8. F-07 ASR 未注入

**该说法不成立。**

- `adapters/obsidian-pipeline.js:622` 真实注入：
  `transcriber: speechAdapter(getModel, obsidianReadBytes(app))`。
- `application/pipeline-coordinator.js:722` 按 `this.transcriber.transcribe` 判定可用，
  `:741` 真实调用。

所以"Coordinator 无 transcriber 时会跳过转写"只是防御分支，不是当前装配状态。
真实缺口不是"没注入"，而是**没有在"无字幕 + 有音频"的真实片段上验证过会走这条路径**
（`docs/s6-runtime-closure-2026-12-08.md:272` 自认只验了本地视频与 B 站 P7）。

## 9. F-08 ARCHITECTURE 章节编号

**该说法成立，且比"六层 vs 七编号"更具体——是 1.x 子节编号乱序重复**：

```
18: ## 1. 六层架构
40: ### 1.1 三条硬边界
65: ### 1.2 已落地模块
97: ### 1.4 多模态素材层（Q2/Q3/Q4，2026-12-08）   ← 1.4 出现在 1.3 之前
150: ### 1.3 存储归属（不可混淆）                  ← 1.3 在 1.4 之后
179: ### 1.3.1 提交认账
213: ### 1.4 资产 ID 与证据事件 ID 必须分离        ← 第二个 1.4
```

两个 `1.4`、`1.3` 在 `1.4` 之后。这是插入新节时没重排编号留下的痕迹。
标题本身"六层"与内容层数是一致的，文档的"六层 vs 七编号"表述不准。

## 10. F-09 main.js 死代码

**部分成立，需要精确化——本轮不能按文档原话删。**

- `main.js` 3348 行、7 个顶层 class，确实是最大的单文件。
- `ModelAdapter`（`main.js:931`）实例化为 `this.model`（`:1147`）。
  其**仍在被调用**的方法：`key()`（`:2071`）、`probe()`（`:2075`）、
  `post()`（`:2639`，整理笔记）、`tts()`（`:2745`）、`ping()`（`:2859`）。
- **只有 `generate()`（`:970`）是死的**：全仓 `grep model\.generate` /
  `.generate({` 在源码里零命中（唯一命中在未跟踪的 `dist.main.js`）。
- `buildNotePrompt`（`note-presentation.js:29`）仍被 `main.js:986`（死 `generate` 内）
  与 `main.js:18` `require` 引用。`generate` 删除后它就变成纯死代码。

结论：可安全删除的是 `ModelAdapter.generate` + `incompleteNote`（仅它调用）
+ `buildNotePrompt` 及其 require。**不能**按文档写的那样"删旧 ModelAdapter"整个类，
`post/key/tts/ping/probe` 都在真实链路上。

## 11. F-10 Golden Set 无真实像素

**该说法成立**：`ai/golden-set-runner.js:57` 自己就写
`样本内的截图只有路径占位，没有真实像素；本消息不含图片内容`。
`docs/q4-visual-integration.md:150` 也已自认"没有视觉样本集，也没有人工抽检过任何一张裁切图"。

## 12. F-11 旧资产迁移

**部分成立**：`tools/asset-migrator.cjs` 与 `tools/migrate-legacy-assets.cjs` 已存在，
`test/asset-migrator.test.cjs` 有测试，S6-E 提交 `ea902ae` 已落地。
缺的是**在真实库上跑一次 dry-run 并留下映射结果**，不是缺工具。

## 13. F-12 完整跟随未端到端

**该说法成立**：`tools/s6d-toolbar-follow-probe.cjs` 存在但
`docs/s6-runtime-closure-2026-12-08.md:258` 自认"靠探针手工构造 draft，
从未验证模型会不会自己提需求"。完整工具栏跟随→写入→重启恢复未跑通。

## 14. 核实结论汇总

| 编号 | 文档说法 | 核实结果 | 本轮可执行性 |
|---|---|---|---|
| F-01 | 提示词要求写占位语 | ✅ 成立，5 处 | 可修（含解析器/契约/出口） |
| F-02 | 偏好未注入生产 | ✅ 成立，精确到行 | 可修 |
| F-03 | 生产 max_tokens=1200 | ⚠️ **不成立**（生产是 4000，1200 属旧链路），但"无单一来源"成立 | 可修方向修正后 |
| F-04 | 视觉只接受 video_crop | ✅ 成立 | G2，本轮只立 issue |
| F-05 | 外部图未联调 | ⚠️ 装配已接，未联调成立；"未接线"不成立 | 需真实网络，本轮不修 |
| F-06 | 设置页与唯一链路矛盾 | ✅ 成立，且关闭后无写入口 | **优先修** |
| F-07 | transcriber 未注入 | ❌ **不成立**（`:622` 已注入） | 改为立"实机验证"issue |
| F-08 | 架构编号不一致 | ✅ 成立，是 1.3/1.4 乱序重复 | 可修 |
| F-09 | main.js 死代码 | ⚠️ 部分成立，只有 `generate` 一系可删 | 可修（按精确范围） |
| F-10 | Golden Set 无真实像素 | ✅ 成立，runner 自认 | 需真实样本，本轮立 issue |
| F-11 | 旧资产未迁移 | ⚠️ 工具已在，缺真实 dry-run | 需真实库，本轮立 issue |
| F-12 | 完整跟随未跑通 | ✅ 成立 | 需真机，本轮立 issue |

## 15. 本轮未做（不冒充已核实）

- 未读完 `main.js` 3348 行全文，只读了与 12 条风险相关的区段。
- 未在真实 Obsidian Desktop 里跑任何探针（`tools/*probe.cjs`），
  所有"实机"结论均引自 `docs/` 中既有记录，不是本轮观察。
- 未跑真实模型请求，未消耗 API 额度。
- 未验证 Windows 打包产物（`package-release.ps1`）。
- `docs/` 下 35 个文件只做了针对性检索，未逐篇校对。

## 16. 由此得出的执行顺序

1. **F-06** 先修：用户能看见的谎言（设置页承诺旧链路，实际没有）。
2. **F-02** 接着修：用户能感知的功能失效（改了偏好不生效）。
3. **F-01** 再修：输出质量硬伤，但涉及解析器/契约/出口三处，改动面最大。
4. **F-03 的单一来源**：抽配置工厂，为上面三项提供可测的参数快照。
5. **F-08 + F-09**：低风险整理，紧跟在有测试覆盖的改动之后做，避免大面积
   diff 干扰审查。
6. 文档口径（第 1 节）与 CI 门禁：等代码稳定后一次到位，避免二次漂移。

F-04/F-05/F-10/F-11/F-12 需要真实帧、真实网络、真实库或真机，本轮只建 issue。
