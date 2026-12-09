# 2026-12-09 真机验收补证（隔离库）

> 环境：Obsidian 1.15.1，隔离库 `_work/vm-isolated-vault`，插件 0.4.12 当前构建。
> 构建自 `1fd75d5`，`dist.main.js` 892,627 bytes；验收记录在 `829a5d7` 前提交。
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

## 3. 证据边界

- **已验证**：真实 Obsidian 进程、真实 `TFile`、真实 `processFrontMatter`、真实 Home DOM、真实账本读取。
- **未验证**：从「播放器真实播放 30 秒到自然结束」开始的完整链路；本轮用受控 timeline + committed 任务替代，验证的是回调之后的部分。
- **未验证**：真实模型生成的完成链路（本轮未调用外部模型）。
- **未验证**：正式库写入（按约束未执行）。

因此本文不能表述为“完整真实课程自动完成已验收”；准确表述是“完成回调与写 frontmatter 的真机链路已验收，播放器到回调的整链仍待真机”。
