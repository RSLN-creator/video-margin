# P1-C 新旧架构接线

## 边界：`main.js` 只做组装与生命周期

接线没有把业务逻辑搬回 `main.js`。分三层：

```
main.js                    onload 创建 / onunload 释放 / 一条手动排空命令
  ↓ 只调用
adapters/obsidian-pipeline.js   唯一装配点：Obsidian API → 2.0 依赖
  ↓ 注入
application/ + infrastructure/ + ai/ + note/   业务逻辑，不依赖 Obsidian
```

`main.js` 的净增内容：一行 require、一个 `setupPipeline2()`（创建 + resume）、
`onunload` 里一次 `dispose()`、一条 `pipeline2-drain` 命令、设置页一个分组。
没有证据采集、模型请求、Markdown 写入或状态迁移进入这个文件。

## 开关与默认值

| 设置键 | 默认 | 作用 |
| --- | --- | --- |
| `pipeline2` | `false` | 总开关。关闭时装配层直接返回 `{enabled:false}`，旧链路一字不变 |
| `pipeline2RealVault` | `''` | 填正式库名后，该库默认**拒绝** 2.0 自动写入 |
| `pipeline2AllowRealVault` | `false` | 高风险二次授权，允许在正式库写入 |

判定逻辑（`vaultAllowed`）：

- 库名 ≠ `pipeline2RealVault` → 视为隔离库，放行；
- 库名 = 正式库名且未授权 → 拒绝并说明原因；
- 库名 = 正式库名且已授权 → 放行，`scope: real`；
- `pipeline2RealVault` 为空 → 不匹配任何库，避免空串把全部库当正式库。

`pipeline2` 只认严格 `true`：字符串 `"true"`、`1`、`{}` 都不算开启（有专项用例）。

## 数据落点

| 数据 | 路径 |
| --- | --- |
| 任务账本 | `<configDir>/plugins/video-margin/pipeline2/job-store.json` |
| 迁移备份 | `<configDir>/plugins/video-margin/pipeline2/job-store.backup-<时间>.json` |
| 附件 | `Video Notes/_assets/<courseKey>/` |

账本刻意放在插件目录而不是库根：它不属于用户笔记，不该出现在文件树里。

## 生命周期

- `onLayoutReady` 之后才装配，且只做 `resume()`（整理中断状态），**不**自动 `drain()`。
  打开 Obsidian 不应该立刻消耗额度。
- 排空只由用户手动触发：命令面板「2.0：处理待记录片段」。
- `onunload` → `dispose()`：中断在途请求，任务留在账本里等下次恢复，与"用户取消"严格区分。

## 实机验证（Obsidian 1.15.1，隔离库）

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| 设置页渲染新分组 | ✅ | 「2.0 链路（实验）」+ 三个控件 |
| 默认关闭 | ✅ | 状态行「设置中未开启 2.0 链路」 |
| 开启后装配成功 | ✅ | 状态行「已启用（isolated）」 |
| 设置持久化 | ✅ | `data.json` 写入 `pipeline2: true` |
| 未启用时不建目录 | ✅ | `pipeline2/` 目录不存在（JobStore 惰性，不读不写） |
| 正式库拒绝 | ✅ | `vaultAllowed` 四例独立验证全通过 |
| 库根未被污染 | ✅ | 账本路径在插件目录下，`课程/` 未出现新文件 |

## 仍未验证（不得写成已通过）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 2.0 真实跑完一段（采集→生成→写入） | ❌ | 需要配置 DeepSeek 密钥；本轮未提供密钥，未做真实模型调用 |
| 崩溃后新链路恢复（真实 Electron） | ❌ | 崩溃注入已在 P1-A 用真实 fs 验证，但未在 Electron 内验证进程被杀 |
| 旧链路功能回归（B 站、截图、字幕、玻璃 UI） | ❌ | 本轮只验证"默认关闭时旧链路未改动"，未做逐项实机回归 |
| 正式库开启后的行为 | ❌ | 按你的要求不在正式库做破坏性测试 |

**当前结论**：接线已就位、默认关闭、正式库默认拒写。这三点有代码与实机证据。
"2.0 已在真实课程中跑通"**不是**本轮结论，需要密钥与真实课堂才能验证。
