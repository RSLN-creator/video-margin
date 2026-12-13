# 分支整合与回归对账（2026-12-11）

这份文档回答一个问题：**过去做过的修复，还有多少没有进 main？**

背景：仓库长期用 squash merge，分支与 `main` 没有祖先关系。`git branch --merged`
与 `git cherry` 在这种历史下不可信——前者会把所有已合并分支判成"未合并"，
后者因为提交被压扁而拿不到 patch-id。于是"修过、但主干没有"的问题一直看不出。

对账方式改为**行级内容比对**（脚本：`_diag/archive/branch-audit/scan-branches.cjs`）：

1. 取每个分支与 `main` 的 merge-base，只取分支侧新增/删除的行；
2. 对 main 未大改的文件（改动行数 < 35%）做严格比对：
   - 分支新增的行在 main 找不到 → 新行为可能没进主干；
   - 分支删除的行在 main 还在 → 旧缺陷可能还在主干；
3. 对 main 已整体重写的文件做相似度过滤，避免把"旧实现"误判成"丢失"。

结论分四类：**已覆盖**、**已补回**、**延后**、**主动舍弃**。

---

## 0. 规模

| 项 | 数量 |
| --- | --- |
| 远端分支（不含 main） | 93 |
| 已合并 PR | 99 |
| 已关闭未合并 PR | 14 |
| 当前开放 PR | 2（#166、#167） |
| 从未开过 PR 的分支 | 12 |

93 个分支里，绝大多数是 2026-12-09 那批 `work/r*` 分支的后继或重做版本。
按功能族归并后，真正需要判断"是否丢失"的未合并单元只有 26 个。

---

## 1. 已并入本整合分支

| 来源 | 内容 | 证据 |
| --- | --- | --- |
| PR #166（OPEN） | 学习笔记呈现模板库、提示词 3.9.0、图片按主题锚定 | 本分支两个 merge commit 之一 |
| PR #167（OPEN） | 付费课购买态与字幕归属绑定、重试改用 aid、笔记选择器不再依赖全局类 | 第二个 merge commit |
| `work/r9-media-diagnostic-redaction` | 媒体诊断与 `debugDump` 脱敏 | commit `2e78974` |
| `work/ui-design-system-pass1` 的 `c637b7a` | 笔记选择器 `FuzzySuggestModal` 修复（与 #167 同一问题，取 #167 版本） | #167 |
| `work/ui-design-system-pass1` 的 `followScroll` | 跟随自动滚动 + 开关 + 11 项测试 | commit `08a7aaf` |
| `fix/cheese-sampling-cache-and-capture-fallback` 的调用点 | `onBeforeSample` 调 `this.media.refreshPlayedPart`（原写法调用了宿主上不存在的方法，异常被 follow 吞掉） | commit `d9eddf6` |
| `work/r7-image-need-planner-runtime` 的规划器接线 | `imageNeedPlanner` 注入 + `existingVisualsForTopic` + 不搜图的理由进诊断 | commit `b09cb71` |
| `feat/17-visual-save-diagnostics` 的 `faa82df` | 视觉诊断 `skipReasons` / `unmatchedReasons` 接线 | commit `d9eddf6` |
| 真机问题 #1（整季付费课被判"无法确认集数"） | 整季页开始播放后按地址栏 `ep…` 认集；拿不到才退回时长/续播记录并标记为猜 | commit `e4186b6` |

### 1.1 补回时做的取舍

- **图片规划器**只接"该不该搜、搜什么"。原分支还把提交时的 `courseContext`
  换成重建后的 `view`；不改的原因：`courseContext` 可能为 null，原写法会
  丢掉 coverage，让"还原率"判据产生假信任。
- **取帧失败**：原分支把污点 canvas 与 DRM 黑帧区分开。当前 main 的
  `captureFailed` 只在 `data.blank` 已为真时调用，并不存在"全部标成黑帧"，
  真正缺的只有 `captureFailureReason` 字段，属诊断增强，延后。
- **笔记选择器**：#167 的 `suggestModalBase()` 与 `c637b7a` 解决同一问题，
  取前者（多了取不到基类时的降级与 `lastError` 记录），不重复合并。

---

## 2. 已覆盖（内容在 main 有等价或更强实现）

来自 `audit-adaptive.md`、`audit-nopr.md` 与本次人工复核。

| 分支 / PR | 内容 | 等价物 |
| --- | --- | --- |
| #109 `feat/106-adaptive-media-notes` | 媒体类型适配写作 | #132 `c4d2d88` |
| #113 `feat/110-explicit-output-language` | 显式输出语言契约 | #132 |
| #116 `feat/110-media-language-integration` | 媒体 × 语言合成提示词 | #132（3.7.0 → 现在 3.9.0） |
| #112 `docs/110-adaptive-ai-architecture-adr` | 自适应工作流 ADR | #137 `305faf5` |
| #115 `feat/110-paired-blind-evaluation-v2` | 配对盲评工作流 | #133 `aa1142d` |
| #130 `feat/official-model-capabilities-and-token-budgets` | 官方模型能力与预算 | #131 `a7ac377` |
| #134 `feat/issue-125-vision-semantic-selector-prototype` | 语义选区原型 | #135 `4efc9be` + #141 `57e6dd0` |
| #139 `feat/bilibili-cheese-support-current-main` | 付费课支持 | #140 `79a2d45`（差 3 个收尾提交，见 §3） |
| `fix/issue-128-model-effort-and-retry-snapshot` | 推理级别下拉 | #143 `resolveReasoningEffort`（改名重写） |
| `feat/110-paired-blind-evaluation` | 评测 | #133 为超集 |
| `feat/media-language-output-on-latest-main` | 0 ahead，tip 即 main 祖先 | 无独有内容 |
| `feat/bilibili-cheese-support-current-main-clean` | tip 是 #138 的 squash 提交 | 无独有内容 |
| `work/r7-image-need-planner-main` | 与 runtime 分支 4 个源文件逐字节相同 | 以 runtime 分支为源 |
| 其余约 80 个 `work/r*` / `fix/*` 分支 | 已合并 PR 的源分支（#23–#165） | 对应 squash 提交 |

---

## 3. 真丢失但延后（附理由与前置条件）

| 项 | 来源 | 为什么延后 |
| --- | --- | --- |
| `captureFailureReason` | #139 的 `e211d47`/`296c6ce` | 当前 main 已重构取帧失败分支，"污点 canvas 被标黑帧"并不成立；只剩一个诊断字段，价值低于风险 |
| 提示词 OUTPUT_SCHEMA 的 15 处中文占位符 | #113 `4b3c7c4` | 只影响英文输出时的 schema 说明，需连同提示词版本一起评估；当前 3.9.0 刚落，不宜叠加 |
| 卡片答案保护判据 `hasProtectedDifference` | #90 `note/study-units.js` | 会改变卡片去重行为；必须先拿真实卡组做前后对照，属于下一轮卡片专项 |
| Cheese 其余缺口（follow 安全门、season 缓存、`cues()` 切集校验、`capturePage` 容错） | `fix/cheese-sampling-cache-and-capture-fallback` | 该分支自身 4 项测试红，不能整支合入；需按缺口拆小 PR |
| `vm-visual` 隐藏标记与视觉索引重建 | `work/r7-image-need-planner-runtime` | 隐藏注释会写进笔记源码，是产品决策，需用户确认 |
| `visualAssets` 跨重启重建 | 同上 | 依赖上面的隐藏标记，顺序在后 |

---

## 4. 主动舍弃（有明确理由）

| 内容 | 来源 | 舍弃理由 |
| --- | --- | --- |
| 「一段最多 3 个 visualRequests」硬上限 | #90 栈 `58a8842` | 数量交给预算与完整性校验，不再固定上限 |
| 候选提示词钉死 3.6.0 | #115 | 评测对象必须是当前生产提示词 |
| `estimateInputTokens` 1.5 token/汉字 | #130 | 无来源的经验值，已被官方比例 × 1.2 取代 |
| `preferredOutputTokens` 软目标 | #130 | 避免"为凑长度而写"与截断 |
| 预算提示写进 system | #130 | 会造成设置页预览 ≠ 实际请求，且破坏缓存 |
| 提交时改用重建后的 `view` | planner 分支 | `courseContext` 可能为 null，会丢 coverage |
| 把越界 `capturePage` 当作可用 | planner 分支 | Electron 越界截图会失败，保留 canvas 退回 |
| #90 的整套设置页/玻璃重做实现 | #90 | 后续 #69/#152 已用另一套实现交付同等功能，且 UI 结构已完全不同 |

---

## 5. 分支清理建议（未执行）

清理属于远端删除，需显式授权。建议顺序：

1. **可立即删除**（0 ahead，内容已全在 main）：`feat/media-language-output-on-latest-main`、
   `feat/bilibili-cheese-support-current-main-clean`；
2. **已合并 PR 的源分支**（99 个 MERGED 对应的 head，剔除仍被 worktree 引用的）：
   按"合并后删除"的常规做法处理；
3. **关闭未合并且已判定舍弃/覆盖**：`feat/106-adaptive-media-notes`、
   `feat/110-*` 5 支、`docs/110-*` 2 支、`feat/issue-125-vision-semantic-selector-prototype`、
   `feat/official-model-capabilities-and-token-budgets`、`feat/17-visual-save-diagnostics`、
   `feat/bilibili-cheese-support-current-main`、`work/ui-design-system-pass1`；
4. **暂留**：`work/r7-image-need-planner-runtime`、`work/r9-media-diagnostic-redaction`、
   `fix/cheese-sampling-cache-and-capture-fallback`（本轮已部分吸收或列入延后，
   留作证据源）。

本地 worktree 同理，需先确认没有未提交改动再移除。
