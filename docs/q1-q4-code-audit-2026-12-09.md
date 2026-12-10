# Q1–Q4 真实代码核对（2026-12-09）

本文件回答一个具体问题：**每个模块实现了什么、接通了什么、测试了什么**。

基线：`work/ui-design-system-pass1`（下称 dev 线），不是 `main`。理由见 §0。

---

## 0. 基线校正：进度表基于 main 会严重低估

`main` 停在 `5744825`，落后 dev 线 **55 个提交 / 46 个文件 / 5,125 行新增**。

`main` 上**不存在**的模块（抽取验证）：

- `application/completion-service.js`（课程完成判定）
- `test/completion-service.test.cjs`
- 第 16/17 轮的全部修复（持久化屏障、解盲完整性、复习日期 DST）
- 复习卡闭环、课程完成写入、Home 首屏重做

因此在 `main` 上评估会得出"这些还没做"的错误结论，并导致重复开发。**本文件所有数据取自 dev 线。**

---

## 1. 各模块：代码量 / 测试 / 接线状态

测试数为本次实测（`node --test` 逐文件跑）。

| 模块 | 核心文件 | 测试项 | 接线 |
|---|---|---|---|
| Q1 笔记生成 | `ai/prompts/follow-note.js`、`ai/pipeline`、`ai/note-quality-rubric.js` | 108 | 已接线：设置 → coordinator → 请求 → Job 记录，四段链路有端到端用例 |
| Q2 画面裁切 | `adapters/frame-layout.js`(700)、`adapters/frame-cropper.js`(329)、`ai/visual-region-planner.js`(671)、`ai/visual-completeness.js`(593)、`domain/visual-attempt-budget.js`(157) | 115 | 已接线：画面采样 → 区域规划 → 裁切 → 落盘 |
| Q3 联网搜图 | `adapters/deepseek-image-search.js`、`deepseek-text-image-search.js`、`image-search-provider.js`、`domain/image-license.js` | 166 | 已接线：视觉请求 → 搜索 → 许可筛选 → 下载 |
| Q4 多模态整合 | `note/visual-embedder.js`、`application/visual-pipeline-bridge.js`、`application/visual-asset-coordinator.js`、`note/embed-sanitizer.js` | 147 | 已接线：资产 → embed → sanitizer → 提交 |
| UI | `views/home-view.js`、`ui/settings-tab.js`、`glass.js`、`ui/home-model.js` | 68 | 已接线：Home 首屏、工具栏、设置页 |
| 课程完成 / 复习 | `application/completion-service.js`、`domain/completion-policy.js`、`note/cards.js`、`note/study-units.js`、`domain/course-context.js` | 157 | 已接线：完成判定 → frontmatter；笔记 → 单元 → 卡文件 |

合计非重叠测试约 761 项（模块间有共享测试，全库 1256）。

Q2 的五个模块合计 2,450 行、测试 1,394 行——**不是空架子**，算法与测试都在。

---

## 2. 与进度表的差异

原判断 | 实测 | 依据
---|---|---
Q2 70%"代码和管线已经存在，缺少真实场景验收" | **一致** | 2,450 行实现 + 115 项测试都在；缺的是真实课程像素验收
Q3 60%"真实服务能力待验证" | **一致** | 166 项测试覆盖搜索/下载/许可/优先级，但都是假 adapter
Q4 45%"已进入提交链路，体验与实机验证不足" | **一致** | 147 项测试覆盖资产→embed→sanitizer；缺真实笔记落盘验收
Q1 75%"真实课程质量未验证" | **一致** | Golden Set 24 条全 constructed，真实课堂逐句样本 0
工程基础设施 95% | **偏低** | dev 线另有 55 个提交未合并，含完成判定、复习闭环等整块能力

结论：**原进度表的方向判断正确**（差在真实运行而非代码缺失），但基线用错会导致低估。

---

## 3. 真实缺口（按代码证据，不按印象）

### 3.1 付费课程不支持（本轮已修，见 `docs/bilibili-cheese-support.md`）

用户已购买 `ss136679049`。修复前 `videoKey()` 不识别 `/cheese/play/`，
产出无 `bilibili:` 前缀的身份 → 被判成本地文件 → 字幕链路整条不走 →
静默表现为"这门课没有字幕"。

已修，但**分集校正未完成**：cheese 页面的 `__INITIAL_STATE__` 结构未真机读取，
整季页目前退回第一集。真机验证前不能声称"支持付费课程多集"。

### 3.2 真实课程验证缺失（原判断成立）

代码能跑，但没有一次"真实课程 → 完整笔记"的端到端证据。这是 Q1–Q4 共同的缺口，
也是本轮之后最该做的。

### 3.3 文档与代码漂移（原判断成立，成因更具体）

`docs/` 下有 2026-12-08 的记录写"831 项核心测试 / 28 future"，当前实测
1,256 / 61。文档不是错的——它记录了当时的状态，只是没有随代码更新。
`tools/test-counts.cjs --check-docs` 现在能拦住手抄数字，但它检查的是
"文档里没写死数字"，不是"文档结论仍然成立"。

---

## 4. 下一步（按依赖排序）

1. **真实课程端到端**：用 `BV15d6EYSEKa`（21 分P）跑一遍完整 Follow，
   对照产出笔记核对：字幕是否完整、截图是否可读、公式是否保住上下标。
2. **付费课程真机验证**：读取 cheese 页 `__INITIAL_STATE__`，确认分集校正可行。
3. **Q3 真实服务**：用真实 DeepSeek Key 跑一次搜图，确认搜索/下载/许可全链路。
4. **UI 核心工作台**：视频与笔记联动、分屏、自动滚动不抢焦点。

前 3 项都需要真实环境与 API 额度，我无法单方面完成；第 4 项是纯前端工作，
可在没有真实课程的情况下推进。
