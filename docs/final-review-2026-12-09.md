# 收口独立审查（2026-12-09，PR #90）

> 由独立子代理完成，只读审查，未修改源码。审查基线 `829a5d7`；随后仅补充了证据表述与测试注释，
> 未改业务逻辑。结论：**可合并**；未来 3 个优先级见文末。
>
> **2026-12-09 补测**：P1（完成闭环整链）已在后续真机补测完成：30s 视频真实播完自动写完成；
> 拖到 28.5s 再播完不写。详细边界见 `docs/acceptance-2026-12-09-e2e.md`。本报告 P1 保留为审查时基线。

---
# 第 14 轮独立审查（收口）：PR #90 @ `829a5d7`

## 0. 范围

- 只读审查，未改源码、未提交、未推送；未跑全量测试。
- 重点：`2c5d473`（manifest/命令名）、`829a5d7` 与其正文 `docs/acceptance-2026-12-09-e2e.md`。
- 同时确认上一轮剩余项已在 `41b1977` 修掉：混合 kind 不再连累正文（`ai/response-parser.js:110-133` 先规范化为「保留主导 kind、外部图只留一条、最多 3 条」再校验）、blocked 早退（`main.js:1987`）、CSS 字面量 `\n` 归零（`styles.css` 实测 0 处）、`review_plan` 保留（`||`）。
- 未执行：真机端到端、真实模型调用、正式库写入。

## 1. 结论

**可以结束为「可合并」。**

代码侧没有发现新的 P0/P1；上一轮 5 个问题与 3 条剩余风险全部有对应修复与回归用例。合并前建议顺手改 3 处文案/证据（不改逻辑），见 §4：

1. `manifest.json` 描述以半角句号收尾（`笔记.`），中文文案里像错字；测试 `test/verify-deploy.test.cjs:103` 又把它锁死成 `[.!?]`。
2. 验收文档 §1 结论写「删除后自动隐藏」，但探针是手动 `view.render()` 后测的，vault 事件→防抖→刷新这条路径没有单独验证。
3. 验收文档 §2 写「任务事后已删除」，探针本身不删任务，依赖另一支 `_diag/iso-cleanup-probe.cjs`；文档没有附该步的输出。

## 2. 复核 `2c5d473`（manifest / 命令名）

- 命令改名 `打开 Video Margin 工作台` → `打开学习工作台`（`main.js:605`）：与 Home 的 H1「学习工作台」一致，去掉命令里重复插件名，**合理**。
- `manifest.json` 描述去掉「Obsidian」：符合社区审核口径，**合理**；但把收尾改成了半角 `.`（`生成 Markdown 随堂笔记.`）。中文句子应以 `。` 收尾，这条更像对英文规则的机械执行。
- 新增 `test/verify-deploy.test.cjs:93-107`：
  - `id` 不含 obsidian、不以 plugin 结尾；`name` 不含 Obsidian/Plugin —— 与官方提交要求一致。
  - `description` 10–250 字符、以 `[.!?]` 收尾、不含 Obsidian、不以插件名开头、不自指 —— 方向对，但 `[.!?]` 应放宽到中英文句号。
  - `assert.ok(!/^ob/i.test(manifest.name), 'name 不能以 ob 开头')` —— 这条规则我无法在官方提交要求里确认，疑为从「name 不能包含 Obsidian」推导出的过度约束。当前 name 是 `Video Margin` 不受影响，但建议注明出处或删除，避免以后改名的假门禁。
- `adapters/obsidian-model.js:13-18` 新增的 fetch 例外说明是**纯注释**，没有行为改动；理由（AbortSignal + multipart、与图片下载共享中断语义）与实现一致，可接受。

## 3. 复核 `829a5d7` 与验收文档的证据边界

文档结构是「操作 → 实测 JSON/YAML → 结论 → 证据边界」，这一点做得好：§3 明确写了三条「未验证」（播放器真实播完到回调的整链、真实模型、正式库写入），并自己写了「不能表述为完整真实课程自动完成已验收」。**这是准确的**，也是上一轮我要求的口径。

可核实的支撑：
- 两支探针真实存在且与文档数字对得上：`_diag/iso-home-due-probe.cjs`（创建昨天/明天两篇笔记、读 `.vm-home-due`、删除后重渲染）、`_diag/iso-completion-runtime-probe.cjs`（真实 `TFile`、从真实账本克隆 committed 任务、受控 timeline 30s/100%/naturallyEnded、调用真实插件 `handleFollowEnded`、读回 Markdown）。
- §2 的 YAML 与探针断言一致（`course_status: completed`、`review_due:`、`custom: keep-me`）。
- §1 的 JSON 字段（`due.visible/text/buttons`、`futureExcluded`、`hiddenAfterDelete`）就是探针返回结构。

需要收紧的表述（不改变结论）：
1. **「删除后自动隐藏」**：探针在删除后手动调 `view.render()`（`iso-home-due-probe.cjs` 中 `view?.render()`），没有等 vault delete → `scheduleRecentRefresh` 150ms 防抖。准确说法是「重渲染后隐藏」，另加一条「vault 事件自动刷新未单独验证」。
2. **「任务事后已删除」**：`iso-completion-runtime-probe.cjs` 只 `app.vault.delete(file)`，任务留在账本里；清理在 `_diag/iso-cleanup-probe.cjs`。文档应附该脚本输出（`remaining` 数）或写明「清理由单独脚本执行，输出 N」。
3. **「真实账本读取」**：准确，但要说清是「克隆一条 committed 任务并改写 targetPath」，避免读者以为整条任务是由这次播放产生的——§3 已部分说明，建议在 §2 操作第 2 步就点明。
4. 头部「插件 0.4.12 当前构建」缺构建来源（哪个 commit / `build.cjs` 产物哈希）。建议补一行 `dist.main.js` 对应 commit，否则「当前构建」无法复现。

以上都是**证据表述精度**问题，不是编造：三处都能在仓库里找到对应工具或代码，只是文档说得比实际强半格。

## 4. 仍然存在的非阻塞项（不影响本次合并）

| 级别 | 项 | 证据 |
|---|---|---|
| 中 | `visualAssets` 默认 true 对已存 `false` 的老用户不生效，无迁移/提示（上一轮提出，未处理） | `main.js:146` `Object.assign({}, DEFAULTS, saved)`；`ui/settings-schema.js:154-160` |
| 低 | `review_plan` 仍是无读取方的硬编码兜底；`review_due` 已有 Home 读取方 | `main.js:1958`、`ui/home-model.js:210-230` |
| 低 | Home 每次刷新 3 次全库扫描（recent / courses / due）；大库建议按 `review_due` 建一次索引 | `views/home-view.js:70-73` |
| 低 | `problemId` 通常不出现在正文，多图锚点实际靠 `relatedTopic`/`alt` 字面命中；同主题两题仍可能同段落 | `note/visual-embedder.js:234-252` |
| 低 | 快速操作「新建白板 / 新建白板」文案重复 | `ui/home-model.js:39` |

## 5. 未来 3 个优先级

### P1 完成闭环的「整链」真机验收（唯一还缺的核心承诺）
- 目标：用户真的看完一节课，什么都不点，笔记属性自动变成已完成——而不是靠受控 timeline 证明回调之后的部分。
- 最小切片：一段 10 分钟本地视频，从打开播放器开始跟随播放到自然结束，中途不手动调用任何方法；只观察 frontmatter 与一条时间线日志（ended → settle → persisted → committed → write）。
- 验收证据：隔离库中该笔记自动出现 `course_status: completed` + `review_due`；再跑一次「拖到 95% 后播到结尾」→ 不写完成，并给「覆盖率 95% 且未自然播完」；两次的 frontmatter diff + 两段日志。

### P2 真实课程的笔记质量人工评审（决定 L2 要不要动 prompt/gate）
- 目标：回答「这份笔记值不值得读」，而不是「评分器有没有报警」。
- 最小切片：电路/模电、电磁场、概念课各 1 段真实课程，各生成 1 段笔记；只按三条人工判：脱离视频能否读懂、公式的条件与单位是否齐、有没有课堂转述（老师说/接下来讲）。不做模型评分，不写新 gate。
- 验收证据：3 段笔记原文 + 一张三行评审表（每条写具体缺陷句，不写分数）；若 3 段都过，L2 的质量门维持现状；若有稳定复现缺陷，再定向下一个 gate。

### P3 题图对齐的真实课程验收（L3 的最后一块）
- 目标：一段视频里两道例题，各自配到自己的图，不是合成文本里的理想情况。
- 最小切片：找一段含两道例题的真实课程（模电优先），生成 1 段；只人工看两张图是否各自紧邻对应题，不看裁图美观。
- 验收证据：笔记截图（图与题的相对位置）+ `visualAssets` 中两条 `atMs` 分别落在两题时间窗内；若仍同段落，记录为「锚点命中不足」并按证据位置改进，而不是改验收口径。

