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
| P1-C | 装配、开关、生命周期、权限隔离 | ✅ | `aef9a25`，`test/p1c-wiring.test.cjs` |
| P1-D | 实机试运行：播放生命周期、插件重载、错误归因 | ✅ | `78355ce`、`6d6b762`，`docs/p1d-runtime.md` |
| P1-E | 采集接线，首个真实端到端闭环 | ✅ | `e226695`，`docs/p1e-e2e.md` |

> **P1-C 的口径修正**：`aef9a25` 当时只做到装配与生命周期，采集事件未进入新 Pipeline
> （`main.js` 里 `.ingest(` 零调用）。这一点在 P1-E 才真正补上，
> 详见 `docs/p1e-e2e.md` 开头。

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

## P1-D：实机试运行

用 CDP 直连渲染进程跑，不靠 UI 点击（焦点被抢、标签切换会重置时钟、窗口遮挡会改变
`visibilityState`，这些都让点击结果不可判）。详见 `docs/p1d-runtime.md`。

| 组 | 项 | 结果 |
| --- | --- | --- |
| 播放生命周期 | 基线、连续播放、暂停、跳播、2 倍速、播放到结尾、切源、切回 | **8/8 PASS** |
| 插件重载 | 卸载、重载、重载后账本可读、应用未崩溃 | **5/5 PASS** |
| 长时间运行 | 10 秒连续播放单调推进、账本可读、暂停停住 | **5/5 PASS** |

关键读数：暂停 `drift=0`；2 倍速 2 秒推进 4.00s；`ended` 事件触发在 `t=30 d=30`；
切源 30s→20s；重载后 `counts.total=1`（证明任务真落盘）。

### P1-D 跑出的真实缺陷：多播放器时读错媒体时钟

`playerSnapshot` 原规则 `find(有画面 && 未暂停) || videos[0]`，在两个播放器都暂停时
会取 `videos[0]`——可能是隐藏的残留标签页。真机对比（3 个 video：2 隐藏 30s、1 可见 20s）：

| | 选中 | 时长 | 可见 |
| --- | --- | --- | --- |
| 修复前 | 测试视频.mp4 | 30s | ❌（时钟 0） |
| 修复后 | 测试视频B.mp4 | 20s | ✅ |

后果是时间戳与截图错位，界面上看不出来。改为按可见性优先选择，
新增 `test/capture-clock.test.cjs` 7 项守住（该函数此前零覆盖）。

### 另一个 P1-D 缺陷：错误归因（`78355ce`）

`error.kind` 大小写与契约枚举不一致、HTTP 状态码从未解析、`modelAdapter` 入参形状不匹配，
三处都让用户看到互不相关的错误提示。详见下节。

## 错误归因矩阵

| 输入 | 收敛 |
| --- | --- |
| 无密钥 / HTTP 401 | `BLOCKED` / `auth` |
| HTTP 500 / 断网 | `BLOCKED` / `retry-exhausted` |
| HTTP 400 | `FAILED` |

真机复核：`blocked`/`auth`，笔记 SHA256 前后一致，未创建附件目录。

## 验证结果

| 项 | 结果 |
| --- | --- |
| `npm run test:core` | 242 项（logic 53 + Node 189），fail 0 |
| `npm run test:future` | 28 项，fail 0 |
| `npm run check:catch` | 自测 11 项 + 扫描 18 文件无命中 |
| `npm run build` | `dist.main.js` 309.2kb |
| GitHub Actions `verify` | success（209 → 213 → 220 → 242，逐轮通过） |
| `git diff --check` | exit 0 |

## P1-E：首个真实端到端闭环

`docs/p1e-e2e.md` 有完整读数。要点：

- 桥接是纯函数（`adapters/capture-bridge.js`），转换规则可离线穷举
- `main.js` 唯一分岔点决定走新链路还是旧链路，两条互斥
- 真实 DeepSeek 调用：`attempts: 1`，3 条字幕 + 2 张截图，range 0–24000ms
- 笔记 68 → 181 字符，手写内容原样保留，内容确实来自字幕
- 重载后再次投递同一段：`err=null`，正文长度不变，任务数 1 → 1

## 环境状态（已还原）

- 隔离库实例已关闭
- `%APPDATA%\obsidian\obsidian.json` 已还原为原始内容（只剩正式库），备份已清理
- 正式库 `D:\10_Study\0-Obsidian` 全程未写入：插件目录时间戳仍是 2026-12-01，
  无 `pipeline2/` 目录，`main.js` 仍是原版 169037 字节

## 仍未验证（不得写成已通过）

| 项 | 说明 |
| --- | --- |
| **真实播放触发的自动采集** | P1-E 用构造片段直接调 `ingestIntoSegment`，未走"播放到间隔自动 settle"的完整时序 |
| **真实视频帧截图** | P1-E 的截图是 canvas 生成的测试图，不是从视频里截的 |
| **B 站字幕 / ASR / 音频** | 本轮字幕是注入的固定文本 |
| 真实课程连续 60 分钟 | 未做 |
| Electron 内 kill 进程后的恢复 | 已验插件卸载/重载，未用 kill 方式 |
| 旧链路逐项功能回归 | B 站、Media Extended、玻璃 UI 均未回归 |
| 明暗主题、285px 窄栏 | 未验证 |
| 正式库开启后的行为 | 按要求未做；全程未写入（时间戳仍是 2026-12-01） |

## 下一步（P2-A 之前必须先做的）

打开一节真实课程、让**真实播放**触发采集，走完
`播放 → 自动 settle → ingest → 生成 → 写入`，而不是手工构造片段。
这是"2.0 能用于真实课程"的最后一道未验证环节。

## 下一个该验的

按依赖顺序，最该先做的是**成功路径**：配一个有效密钥，在隔离库里让一段真实视频
走完 `采集 → 生成 → 写入`，然后用 P1-A 的崩溃注入手法在 Electron 内验证进程被杀后的恢复。
这一步过了，才有资格谈"2.0 可以用于真实课程"。
