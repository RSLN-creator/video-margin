# 分支整合与远端收敛（2026-12-12）

## 结果

- 起点：49 个远端分支（含 main）、0 个开放 PR。
- 删除 45 个已合并 PR 的源分支；这些分支的 squash 内容已由 main 的合并提交覆盖，且没有 worktree 占用。
- 剩余 3 个无 PR 分支逐项对账：
  - `work/r9-media-diagnostic-redaction`：脱敏思路已进入 main，`debugDump`、媒体诊断和测试均可追溯。
  - `work/r7-image-need-planner-runtime`：隐藏来源标记和跨重启视觉索引仍是产品决策，转 issue #229。
  - `fix/cheese-sampling-cache-and-capture-fallback`：完整采样安全组合未在当前 main 重新验收，拆解要求转 issue #230。
- 对账后删除上述 3 个历史分支。
- 最终远端只保留 `main`。

## 证据

- 删除前重新核对：PR 状态、当前 main、worktree 占用和远端 ref。
- 删除后 `git fetch --prune origin`，`git branch -r` 只有 `origin/main`。
- #229：重启后可重建的视觉来源与 visual slot 去重。
- #230：Cheese 采样安全门与截图失败诊断遗留。

## 边界

删除远端分支不删除 PR 合并记录，也不删除本地证据文件。需要追溯旧实现时从对应 PR/merge commit 恢复。
