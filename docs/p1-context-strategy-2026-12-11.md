# P1 跟随上下文策略（2026-12-11）

本文记录 P1 第一个垂直切片的计划对账、代码落点与证据边界。它不替代
`ARCHITECTURE.md` 的架构契约，也不替代 `ACCEPTANCE.md` 的验收结论。

## 0. 基线与范围

| 项 | 值 |
| --- | --- |
| 主线 | `147ddddae5d3c05c393c55361e1c8601e5b0e0fc` |
| 工作树 | `D:\9_Code_Workspace\obsidian-video-live-notes-wt\p1-follow-context` |
| 分支 | `feat/p1-follow-context`（从 `origin/main` 新建） |
| 范围 | 上下文策略、标题树、近邻原文、设置入口、单测与接线测试 |
| 不在范围 | P2 整理、P3 输出型复习、P4 材质改造、真实模型 A/B |

本轮不碰 `main.js` 装配结构，不改提示词正文，不改采集、任务状态机与 Markdown 写入。

## 1. 计划对账（P1）

| 计划项 | 改动前 | 缺口 | 本次改动 | 证据级别 |
| --- | --- | --- | --- | --- |
| `contextStrategy` 三档（compact 2 / balanced 5 / full 全文） | 只有 `settings.contextEntries = 3`，**没有任何生产消费者** | 设置是死的；三档不存在 | 新增 `domain/follow-context.js` 定义策略与预算；设置页改为下拉；协调器每次生成现读 | 已实现、已单测、已接线测试 |
| 标题树 + 近邻原文 | `previousBody()` 已存在且有测试，但 `generateAndCommit()` 从不调用；生产只送扁平章节/概念/公式/例题清单 | 模型看不到"上一段正文"，也看不到条目属于哪一节 | `course-context.buildTitleTree/formatTitleTree`；`follow-context.selectNearContext` | 已实现、已单测、已接线测试 |
| 默认整篇 | 旧默认 3 条，且不生效 | 默认值没有产品含义 | 后续默认改为 `full`；旧 `balanced` 配置一次性迁移，之后保留用户选择 | 已实现、已单测 |
| 近邻原文按预算裁剪 | 无 | 全量注入会挤掉证据 | 三档字符预算（600/1600/8000）；从最早处裁剪并标记 | 已实现、已单测 |
| Prompt 删除重复定义许可 | 提示词已有"本段没有新增知识点时写一句极短连接说明"与"不允许过度去重"两节 | 无代码缺口 | **不改 Prompt**：再写一遍会制造版本漂移与评测分叉 | 代码审阅 |
| `max_tokens 1200 → 2400` / `finish_reason` 兜底 | 生产已是动态预算（follow 档 4000 起），截断进 `BLOCKED`，不自动二分、不部分提交 | 无代码缺口 | **不改** | 代码审阅 + 既有测试 |
| 语义分段 | 未实现 | 缺少可复现的真实证据与阈值 | 本轮不做；不发明阈值 | 明确未做 |
| 60 秒满讲不截断 | 未在当前版本实测 | 需要真实模型输出 | 未做 | 未验收 |
| 重复章节 ≤ 1 / 例子保留率 ≥ 90% | 本地有标题去重（`normalizeSection`），无当前主线的真实课程统计 | 需要真实课程与 `score` 入口 | 未做 | 未验收 |

## 2. 行为变化

1. **设置键**：`contextEntries`（0–10 的滑块）被 `contextStrategy`（compact / balanced / full）
   取代。旧 `data.json` 里的 `contextEntries` 不再读取；没有数据迁移，也不会影响笔记与账本。
2. **默认值**：`full`，回传整篇正文；只在字符或模型预算触顶时收缩。
3. **Prompt 形状**：标题树替代原来的三份扁平清单；概念/公式/例题归入所属章节。
   `## 已写入的最近正文` 区块保留原名称与"不要重写"语义，并增加本次实际段数。
   标题树预算不足时**先锁定当前章节所在的根节点**；若该根节点自身仍超预算，
   退化为"根 → 当前节点"的路径，保证模型始终知道写到哪一节。
4. **账本**：每个生成任务新增 `contextStrategy` 与 `contextPolicy`
   （`paragraphs / selectedParagraphs / totalParagraphs / truncated / chars`）。
   这是生成参数证据，不改变任务状态机。
5. **PROMPT_VERSION 不变**：提示词正文没有改动；上下文策略是独立变量，单独入账，
   避免把"上下文变了"误记成"提示词版本变了"。

## 3. 测试与证据

本机在干净工作树执行：

| 命令 | 结果 |
| --- | --- |
| `npm run test:core` | logic 52 + node 1479，全部通过 / 0 失败 |
| `npm run test:future` | 51 通过 / 0 失败 |
| `npm run check:catch` | 扫描 65 个文件，无空 catch |
| `npm run check:stats` | 表格数字自洽 |
| `npm run build` | `dist.main.js` 1,110,658 字节；代码提交 `0ddb65b` 的产物 SHA256 为 `9B584DD0A655517A…` |

新增/更新的测试：

- `test/follow-context.test.cjs`：三档段数、预算裁剪、`随堂笔记` 边界、围栏代码块、待核实 callout。
- `test/context-title-tree.test.cjs`：h3/h4 嵌套、条目归属、当前章节、未归入桶、预算裁剪。
- `test/coverage-integration.test.cjs`：真实协调器路径下，compact/balanced/full 分别让模型收到
  2 / 5 / 全部段落，并把策略与实际段数写进 Job。
- `test/model-budget-settings.test.cjs`：设置 schema 不再有死键 `contextEntries`。

**证据边界**：以上只证明"代码、单测、接线测试、构建"四档。没有真实模型调用，没有
Obsidian 实机，也没有真实课程验收；真实库未写入、未部署。

## 4. 未完成与下一步

1. 用新授权 key 跑一次真实课程，记录 60 秒满讲是否截断、重复章节数、例题保留率。
2. 用 `contextStrategy` 三档各跑同一段真实课程，人工比较"续写接得上"与"重复变少"，
   不能只用构造样本推断。
3. P1 的语义分段只有在真实课程出现"按固定时间切段导致知识被切断"的可复现证据后才做。
4. P2/P3/P4 仍未开始；本文件不构成整份改造计划完成的证据。

## 5. 回退

- 代码回退：revert 本分支提交即可；设置页会回到旧 schema（旧 `contextEntries` 值仍在
  `data.json`，但不会被读取）。
- 数据回退：没有笔记、证据或账本迁移；Job 里新增字段按 `JobStore` 的"未知字段原样保留"
  策略处理，旧版本读取不会重写或删除。
