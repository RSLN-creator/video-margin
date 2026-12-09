# 2026-12-09 真机验收补证（隔离库）

> 环境：Obsidian 1.15.1，隔离库 `_work/vm-isolated-vault`，插件 0.4.12 当前构建。
> 构建自 `1fd75d5`，`dist.main.js` 892,627 bytes；验收记录在 `829a5d7` 前提交。
> 2026-12-09 后续 P1 修复（`3dfd23f`）改了卡片/时间轴/85% 门槛，均有单测，但**没有重跑这轮 30s 真机回放**；
> 98.33% 在 85% 门槛下仍应成立，这是推断，不当作已复跑证据。
> 只写隔离库；正式库 `D:\10_Study\0-Obsidian` 未触碰。以下结果来自真实 Electron 进程与真实 Obsidian API，
> 不是单测桩。

## 1. Home「待复习」读取 `review_due`

操作：在隔离库创建两篇临时笔记，`review_due` 分别为昨天与明天；打开 Home；删除后重渲染。

实测：

```json
{
  "due": {
    "visible": true,
    "text": "待复习 · 1按到期日排序__due_probe2026-12-08",
    "buttons": ["__due_probe2026-12-08"]
  },
  "futureExcluded": true,
  "hiddenAfterDelete": true
}
```

结论：到期的课程显示在 Home 首屏，未来日期不出现，删除后**手动重渲染**隐藏。
这证明 `review_due` 有真实读取方，不再只是写进 frontmatter 的死字段。
（探针没有等待 vault 事件防抖，因此不声称“删除事件自动刷新”；自动刷新由 Home 的 150ms 防抖单测覆盖。）

## 2. 完成链路：真实 TFile + processFrontMatter

操作：

1. 在隔离库创建 `课程/__completion_runtime_probe.md`，已有 `tags: [课程]` 与 `custom: keep-me`；
2. 从真实账本克隆一条 committed 任务，目标改为该笔记，时间轴为 30s、覆盖率 100%、`naturallyEnded: true`；
3. 调用真实插件实例的 `handleFollowEnded(follow, timeline)`；
4. 读回 Markdown。

实测 frontmatter：

```yaml
---
tags:
  - 课程
  - 已完成
custom: keep-me
course_status: completed
watch_status: complete
watch_coverage: 100
notes_status: complete
learning_status: not-reviewed
started_at: 2026-12-09
completed_at: 2026-12-09
review_due: 2026-12-10
review_plan: 1,3,7,14
---
```

结论：自然结束回调、任务状态/覆盖率判定、frontmatter 写入、用户属性保留、下次复习日期在真实 Obsidian 中成立。
临时笔记与任务事后已删除：清理脚本输出 `{"remaining":83}`（账本恢复原有 83 条），隔离实例已关闭，残留进程数 0。

## 3. 完整播放链路（P1，2026-12-09）

操作：隔离库 `课程/测试视频.mp4`（30s），绑定临时笔记，播放器静音，从 0 播放到自然结束；不手动调用完成方法。

实测：

- `video.ended === true`，`currentTime === 30`，时长 30s。
- 账本出现两条 committed 任务：`165–20664ms`、`20664–30000ms`，Prompt 3.5.0；模型调用真实发生。
- 笔记 frontmatter：`watch_coverage: 98.33`、`course_status: completed`、`review_due: 2026-12-10`、`tags` 含「已完成」、`custom: keep-me` 保留。
- 负向：从 28.5s 拖到结尾再播完，`video.ended === true`，但笔记没有 `course_status`，没有被标完成。
- 测试视频是纯色渐变画面，模型正文是“待补充”，**不能据此评价笔记质量**；本轮验证的是完成闭环，不是内容质量。
- 清理：任务从账本删除（剩余 83 条）、临时笔记删除、原笔记按备份逐字恢复、key 清空、隔离实例关闭。

探针：`_diag/iso-playback-existing-note.cjs`、`_diag/iso-playback-negative.cjs`、`_diag/iso-capture-playback.cjs`。

## 4. 证据边界

- **已验证**：真实 Obsidian 进程、真实 `TFile`、真实 `processFrontMatter`、真实 Home DOM、真实账本读取。
- **已验证（P1 补测，2026-12-09）**：30s 本地视频从 0 真实播放到自然结束，不手动调用任何方法；`FollowSession` 产生两段任务（165–20664ms、20664–30000ms），均以 Prompt 3.5.0 提交；`watch_coverage: 98.33`，自动写入 `course_status: completed` + `review_due`。
- **已验证（负向）**：同一视频从 28.5s 拖到结尾再播完，`video.ended` 为 true，但笔记**没有**写入 `course_status`；说明“拖到结尾”不会被当成自然完成。
- **未验证**：真实课程内容质量（本轮测试视频是纯渐变画面，模型只能写“待补充”，不能据此评价笔记质量）；正式库写入（按约束未执行）；真实课程的题图对齐。
- **未验证**：负向路径的 Notice 文案没有被探针捕获；`completionBlockedReason` 的原因文案由单测覆盖，不把“捕获不到 Notice”说成已验证。

因此本文不能表述为“任意真实课程的笔记质量已验收”；准确表述是“真实播放到自然结束的完成闭环已验收；测试视频无讲课内容，质量评价留待真实课程”。
