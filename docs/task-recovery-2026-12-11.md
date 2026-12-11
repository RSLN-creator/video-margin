# 阻塞/失败任务的人工恢复入口（2026-12-11）

## 问题

`PipelineCoordinator.requeue()` 已实现、已有集成测试，但生产代码**零调用**：
`main.js` / `ui/` / `adapters/` 里没有入口，`ui/` 也没有任务队列界面。结果是
`BLOCKED` / `FAILED` 的任务永远停在账本里——用户能看到“阻塞 N”，却没有任何
可操作路径；这与 #117「blocked 片段可恢复」和冻结门禁的 recovery 退出项冲突。

真实《模电》Vault 的 job-store 里当前有 2 个 blocked 片段（131744–147244、
147244–162744），原因都是「输出被截断」，此前无法从 UI 恢复。

## 做法

只加一个**显式人工入口**，不自动重试、不后台扫描、不改状态机：

| 文件 | 职责 |
| --- | --- |
| `ui/task-recovery.js` | 纯映射：jobs → 可操作行；`requeue` / `bind-target` / `none`；恢复原因与时间格式 |
| `ui/task-recovery-modal.js` | Obsidian Modal：列出 blocked/failed、按钮触发恢复；目标缺失时复用笔记选择器 |
| `main.js` | 命令「2.0：处理阻塞/失败片段」；注入 `requeue` / `bindTarget` / `drain` |
| `test/task-recovery.test.cjs` | 纯函数 + 动作顺序：成功才 drain、失败不 drain、needsTarget 透出 |

行为边界：

- 只处理 `blocked` / `failed`；`committed` / `cancelled` 不可操作。
- `target-missing` 或无 `targetPath` → 先选笔记，`bindTarget` 会直接回 `queued`。
- `requeue` 成功后才调用既有 `drainPipeline2()`；失败只提示原因，不排空。
- `requeue` 不会缩短单段、不会改提示词、不会保证下一次生成成功；截断原因仍在时，
  用户需要先调整单段时长/输出预算再重排。

## 证据

本机只读真实 Vault 的 job-store，`buildRecoveryView()` 返回：

```text
total 2 · blocked 2 · failed 0
02:27–02:43  【模电…】   requeue  输出被截断，需缩短单段或调整输出设置后重排
02:12–02:27  【模电…】   requeue  输出被截断，需缩短单段或调整输出设置后重排
```

与 issue #117 记录的 2 个 blocked 片段一致。

## 未验证

- 未在真实 Obsidian 里点击命令与 Modal；没有真实按钮点击证据。
- 未验证 requeue 后模型一定成功；网络、额度、截断原因仍可能导致再次阻塞。
- 未改任务为何阻塞，也不减少阻塞数量。
- 未包含自动重试或后台轮询。

## 回退

删除命令与两个 `ui/` 文件即可回到“只能看计数、不能恢复”的行为；
`requeue()` 与账本格式未改动，无数据迁移。
