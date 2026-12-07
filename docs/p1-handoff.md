# P1 交接：可靠性闭环、隔离运行与渐进接线

本文件是 P1 四个阶段的汇总入口。每一条都能追到提交、测试或实机证据。
详细的单阶段记录见 `docs/p1b-isolated-vault.md` 与 `docs/p1c-wiring.md`。

## 一句话现状

新架构**已接入真实插件**，但**默认关闭**；正式库**默认拒写**。
崩溃与断网路径有真实文件系统与真实 Electron 证据；成功路径尚未验证（缺有效密钥）。

## 四个阶段

| 阶段 | 内容 | 状态 | 证据 |
| --- | --- | --- | --- |
| P1.0 | 两处规格收敛（targetPath 状态规则、job-store 兼容策略） | ✅ | `1c202c2` |
| P1-A | 真实文件系统崩溃注入，三个故障场景可恢复 | ✅ | `89bbdbf`，`test/p1a-crash.test.cjs` 9 项 |
| P1-B | 隔离 Vault + 库内播放器真实运行 | ✅ | `b463643`，`docs/p1b-isolated-vault.md` |
| P1-C | 新旧架构渐进接线，独立开关 | ✅ | `aef9a25`，`test/p1c-wiring.test.cjs` |
| P1-D | 实机失败路径复核与错误归因修复 | ✅ | `78355ce`，见下 |

## P1-A：三个崩溃场景

跑在 `os.tmpdir()` 下的真实目录，真实 `fs` + 真实 `JobStore`/`AssetStore`/`PipelineCoordinator`。

| 场景 | 结果 |
| --- | --- |
| ① 采集完成、任务未入账就崩溃 | 无半个 JSON；重启后笔记未被写过 |
| ② 请求已发出、响应丢失 | 不写入；`BLOCKED(retry-exhausted)`；联网后只写一次 |
| ③ 正文已落盘、`COMMITTED` 未确认就崩溃 | 凭 `expectedNoteDigest` 认账：模型 **0 次**调用，正文只出现一次 |

跑出来的两个真实缺陷：

1. **网络故障被判成终态**：4 次瞬时重试耗尽后进 `FAILED`，第二天网络恢复也无人继续，
   等于静默丢段。改为 `BLOCKED(retry-exhausted)`。
2. **恢复时重复追加正文**：`committing` 被回滚成 `queued` → 重新生成 → 再合并一次。
   章节去重把标题降级成 `continue`，所以只数标题的断言看不出来，是同时数正文才抓到的。
   现在提交前记 `expectedNoteDigest`，恢复时比对磁盘实际摘要，相等即认账。

## P1-B：隔离 Vault

- 隔离库：`D:\9_Code_Workspace\_work\vm-isolated-vault`
- 独立 user-data-dir，**不干扰**正式库实例
- 根因记录：插件目录正常但命令搜不到，真因是**受限模式**（安全模式）下第三方插件不运行；
  「信任仓库作者」对话框并不会解除它
- 实测：命令注册成功、`data.json` 持久化、库内播放器启动、媒体时钟 `0:00 → 0:12 / 0:30`

## P1-C：接线边界

```
main.js                         创建 / 释放 / 一条手动排空命令
  ↓
adapters/obsidian-pipeline.js   唯一装配点
  ↓
application/ + infrastructure/ + ai/ + note/   业务逻辑，不依赖 Obsidian
```

| 设置键 | 默认 | 作用 |
| --- | --- | --- |
| `pipeline2` | `false` | 总开关，只认严格 `true` |
| `pipeline2RealVault` | `''` | 填正式库名后该库默认拒写 |
| `pipeline2AllowRealVault` | `false` | 高风险二次授权 |

账本落 `.obsidian/plugins/video-margin/pipeline2/`，不进库根、不进课程目录。
`onLayoutReady` 后只 `resume()` 不自动 `drain()`：打开 Obsidian 不该立刻烧额度。

## P1-D：实机失败路径的三个缺陷

| 缺陷 | 后果 | 修法 |
| --- | --- | --- |
| `error.kind` 用 `'AUTH'`，契约为 `'auth'` | 无密钥被判成"不可重试失败"，提示指不到该去填密钥 | 引用 `ERROR_KIND.AUTH` |
| 从未解析 HTTP 状态码 | 401/400/500 全变成"请求参数被拒绝" | 新增 `errorFacts()` 解析 |
| `modelAdapter` 与旧 `ModelAdapter.generate` 入参形状不同 | 真实请求会带错内容 | 适配层自己组请求体，只用 `post()` 传输 |

另补一个真实缺口：coordinator 传证据 `path`，模型要 data URL，中间原本没有转换。
现在按路径读取，读不到就跳过该帧——少一张图不该让整段失败。

错误分类矩阵（已固化为 regression）：

| 输入 | 收敛 |
| --- | --- |
| 无密钥 / HTTP 401 | `BLOCKED` / `auth` |
| HTTP 500 / 断网 | `BLOCKED` / `retry-exhausted` |
| HTTP 400 | `FAILED` |

真机复核：`blocked`/`auth`，笔记 SHA256 前后一致，未创建附件目录。

## 验证结果

| 项 | 结果 |
| --- | --- |
| `npm run test:core` | 213 项（logic 53 + Node 160），fail 0 |
| `npm run test:future` | 28 项，fail 0 |
| `npm run check:catch` | 自测 11 项 + 扫描 17 文件无命中 |
| `npm run build` | `dist.main.js` 301.4kb |
| GitHub Actions `verify` | success（209→213 项两轮均通过） |
| `git diff --check` | exit 0 |

## 环境状态（已还原）

- 隔离库实例已关闭
- `%APPDATA%\obsidian\obsidian.json` 已还原为原始内容（只剩正式库），备份已清理
- 正式库 `D:\10_Study\0-Obsidian` 全程未写入：插件目录时间戳仍是 2026-12-01，
  无 `pipeline2/` 目录，`main.js` 仍是原版 169037 字节

## 仍未验证（不得写成已通过）

| 项 | 说明 |
| --- | --- |
| 2.0 成功路径（采集→生成→写入） | 需要有效 DeepSeek 密钥 |
| Electron 内进程被杀后的恢复 | P1-A 已用真实 fs 验证，但未在 Electron 内杀进程 |
| 旧链路逐项功能回归 | B 站 Web Viewer、Media Extended、字幕、截图、玻璃 UI 均未回归 |
| 截图采集与媒体时间对应 | 未验证 |
| 字幕 / ASR / 音频提取 | 未验证 |
| 60 分钟连续播放、2 倍速 | 未验证 |
| 明暗主题、285px 窄栏 | 未验证 |
| 正式库开启后的行为 | 按要求未在正式库做破坏性测试 |

## 下一个该验的

按依赖顺序，最该先做的是**成功路径**：配一个有效密钥，在隔离库里让一段真实视频
走完 `采集 → 生成 → 写入`，然后用 P1-A 的崩溃注入手法在 Electron 内验证进程被杀后的恢复。
这一步过了，才有资格谈"2.0 可以用于真实课程"。
